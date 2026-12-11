// Runs a financial change at most once per operation key, for backend
// functions that do not deduplicate on a key themselves.
//
// The key is claimed before the change is sent. A second request for the
// same operation (a redelivered webhook, a retried turn, a model repeating a
// call) finds the claim and gets the first request's stored result, or is
// told the outcome is unknown; it never sends the change again.

const OPERATION_TTL_MS = 24 * 60 * 60 * 1000;
const UNCONFIRMED =
  "This change could not be confirmed. Do not send it again; tell the user to check the Moneko app.";

export type BotOperationOutcome = "persisted" | "rejected" | "uncertain";

interface GuardedResult {
  result: Record<string, unknown>;
}

export async function runBotOperationOnce<T extends GuardedResult>(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  key: string | null | undefined;
  execute: () => Promise<T>;
  outcomeOf: (value: T) => BotOperationOutcome;
}): Promise<T | GuardedResult> {
  const unknown = (): GuardedResult => ({
    result: { error: UNCONFIRMED, outcome_unknown: true },
  });
  const settle = async (value: T): Promise<T | GuardedResult> => {
    const outcome = params.outcomeOf(value);
    return outcome === "uncertain" ? unknown() : value;
  };
  if (!params.key) return settle(await params.execute());

  const table = () => params.supabase.from("idempotency_keys");
  const { error: claimError } = await table().insert({
    key: params.key,
    result: { status: "processing" },
    expires_at: new Date(Date.now() + OPERATION_TTL_MS).toISOString(),
  });
  if (claimError?.code === "23505") {
    const { data } = await table()
      .select("result")
      .eq("key", params.key)
      .maybeSingle();
    const stored = data?.result;
    // The earlier request finished: its result is this request's result.
    if (stored?.status === "done" && stored.response) {
      return { result: stored.response as Record<string, unknown> };
    }
    // The earlier request has not reported back: the change may be stored.
    return unknown();
  }
  // If the claim itself could not be written the change still runs; the
  // message-level deduplication remains in front of it.
  const claimed = !claimError;

  const value = await params.execute();
  const outcome = params.outcomeOf(value);
  if (claimed) {
    if (outcome === "persisted") {
      await table()
        .update({ result: { status: "done", response: value.result } })
        .eq("key", params.key);
    } else if (outcome === "rejected") {
      // Nothing was stored, so a corrected request may run under this key.
      await table().delete().eq("key", params.key);
    }
    // An uncertain outcome keeps the claim: the change is not sent again.
  }
  return outcome === "uncertain" ? unknown() : value;
}
