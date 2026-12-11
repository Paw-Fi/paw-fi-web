// Runs a change at most once per operation, for changes whose backend
// function does not deduplicate on a key itself (everything except
// transaction saves).
//
// The operation is claimed in the idempotency_keys table before the change
// is sent, and the claim is the only thing that allows it to run:
// - claimed now: the change runs, and its confirmed result is stored;
// - already done with the same content: the stored result is returned;
// - already done with different content: refused as a conflict;
// - claimed by a request that has not reported back: outcome unknown;
// - the claim could not be written or read: the change does not run.
// A second request for the same operation (a redelivered webhook, a
// retried turn, another process, a model repeating a call) therefore never
// sends the change again.

import { isWriteMutationToolName } from "./mutation-claim-guard.ts";
import type { BotOperationKeys } from "./operation-key.ts";

const OPERATION_TTL_MS = 24 * 60 * 60 * 1000;

type ToolResult = Record<string, unknown>;

const UNCONFIRMED: ToolResult = {
  error:
    "This change could not be confirmed. Do not send it again; tell the user to check the Moneko app.",
  outcome_unknown: true,
};
const CONFLICT: ToolResult = {
  error:
    "A different change was already made for this part of the user's message. Nothing new was changed. Do not send it again; tell the user to check the Moneko app.",
  outcome_unknown: true,
  operation_conflict: true,
};
// Certain: this request changed nothing, so asking again is safe.
const NOT_STARTED: ToolResult = {
  error:
    "This change could not be started safely, so nothing was changed. Tell the user nothing was changed and that they can ask again in a moment.",
  not_executed: true,
};

export interface BotOperationClaim {
  /** False when the change must not run; `result` is then its outcome. */
  run: boolean;
  result?: ToolResult;
  /** The operation's key, for a backend function that deduplicates on one. */
  key?: string;
  /** Records what the change did and returns the result to report. */
  settle(result: ToolResult, uncertain: boolean): Promise<ToolResult>;
}

// Reads change nothing, and saves report their own outcome from the
// persistence function, so neither is reinterpreted here.
const UNGUARDED: BotOperationClaim = {
  run: true,
  settle: (result) => Promise.resolve(result),
};

export async function claimBotOperation(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  key: string;
  fingerprint: string;
}): Promise<BotOperationClaim> {
  const table = () => params.supabase.from("idempotency_keys");
  let claimError: { code?: string } | null;
  try {
    ({ error: claimError } = await table().insert({
      key: params.key,
      result: { status: "processing", fingerprint: params.fingerprint },
      expires_at: new Date(Date.now() + OPERATION_TTL_MS).toISOString(),
    }));
  } catch {
    claimError = {};
  }
  if (claimError?.code === "23505") {
    let stored: Record<string, unknown> | null = null;
    try {
      const { data, error } = await table()
        .select("result")
        .eq("key", params.key)
        .maybeSingle();
      // A claim exists but cannot be read: the change may be stored.
      if (error) return { ...UNGUARDED, run: false, result: UNCONFIRMED };
      stored = data?.result ?? null;
    } catch {
      return { ...UNGUARDED, run: false, result: UNCONFIRMED };
    }
    if (stored?.fingerprint !== params.fingerprint) {
      return { ...UNGUARDED, run: false, result: CONFLICT };
    }
    return {
      ...UNGUARDED,
      run: false,
      // The earlier request finished: its result is this request's result.
      // One that has not reported back may or may not have stored it.
      result: stored.status === "done" && stored.response
        ? (stored.response as ToolResult)
        : UNCONFIRMED,
    };
  }
  // Any other failure means the claim is not held. Without it the change
  // would be unprotected, so it does not run.
  if (claimError) return { ...UNGUARDED, run: false, result: NOT_STARTED };

  return {
    run: true,
    key: params.key,
    async settle(result, uncertain) {
      const persisted = result.success === true;
      try {
        if (persisted) {
          await table()
            .update({
              result: {
                status: "done",
                fingerprint: params.fingerprint,
                response: result,
              },
            })
            .eq("key", params.key);
        } else if (!uncertain && result.outcome_unknown !== true) {
          // Nothing was stored, so a corrected request may run under this
          // identity.
          await table().delete().eq("key", params.key);
        }
        // An uncertain outcome keeps the claim: the change is not sent again.
      } catch {
        // The claim stays as it is, which only ever blocks a repeat.
      }
      return !persisted && uncertain
        ? { ...result, ...UNCONFIRMED }
        : result;
    },
  };
}

// Transaction saves are deduplicated by the persistence function under the
// operation key they carry, so they need no separate claim.
function savesUnderItsOwnKey(tool: string, args: ToolResult | null): boolean {
  return tool === "add_transaction" || tool === "add_transactions_batch" ||
    (tool === "manage_recurring" && args?.action === "add");
}

// The claim for one tool call of a bot turn. Calls that change nothing, and
// saves, run without one.
export async function claimBotToolCall(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  operationKeys: BotOperationKeys;
  call: { name?: unknown; args?: ToolResult | null };
}): Promise<BotOperationClaim> {
  const tool = typeof params.call.name === "string" ? params.call.name : "";
  const args = params.call.args ?? null;
  if (
    // manage_recurring is read-only for its listing actions.
    !isWriteMutationToolName(tool, args) || savesUnderItsOwnKey(tool, args)
  ) return UNGUARDED;
  const identity = await params.operationKeys.changeIdentity(tool, args);
  return await claimBotOperation({ supabase: params.supabase, ...identity });
}
