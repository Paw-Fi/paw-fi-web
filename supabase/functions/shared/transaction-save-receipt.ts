import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders } from "./cors.ts";
import { reportEdgeFunctionErrorInBackground } from "./edge-error-alert.ts";
import { recurringSeriesGuardFailure } from "./recurring-occurrence-errors.ts";
import type {
  SplitGroupRecord,
  SplitLineRecord,
} from "./household-auto-split.ts";

// Only the stable financial inputs identify a create. Foreground and outbox requests
// can legitimately differ in receipt upload URLs, merchant enrichment and timestamps.
export interface TransactionSaveIntent {
  kind: "expense" | "income";
  amount_cents: number;
  currency: string;
  date: string;
  household_id: string | null;
  account_id: string | null;
  is_recurring: boolean;
  // Pockets V2: present only when the save explicitly selects a Pocket, so
  // every other save keeps its existing intent (and receipt hash).
  pocket_id?: string;
}

interface SaveRequest {
  actor: string;
  key: string;
  intent: TransactionSaveIntent;
}

export function buildSaveReceiptRequest(
  actor: string,
  key: string | null,
  core: Pick<
    TransactionSaveIntent,
    "kind" | "amount_cents" | "currency" | "date" | "household_id"
  >,
  body: { accountId?: string; account_id?: unknown; isRecurring?: boolean },
  pocketId: string | null = null,
): SaveRequest | null {
  if (!key) return null;
  const wallet = Object.hasOwn(body, "accountId")
    ? body.accountId
    : body.account_id;
  return {
    actor,
    key,
    intent: {
      ...core,
      household_id: core.household_id?.toLowerCase() ?? null,
      account_id: typeof wallet === "string"
        ? wallet.trim().toLowerCase() || null
        : null,
      is_recurring: body.isRecurring === true,
      ...(pocketId ? { pocket_id: pocketId.toLowerCase() } : {}),
    },
  };
}

/** The confirmed explicit Pocket inclusion of a stored keyed save. */
export interface ConfirmedPocketAssignment {
  expenseId: string;
  pocketId: string;
  state: string;
  revision?: number;
  updatedAt?: string | null;
}

async function storedPocketAssignment(
  supabase: SupabaseClient,
  expenseId: unknown,
  pocketId: string | undefined,
): Promise<ConfirmedPocketAssignment | null> {
  if (!pocketId || typeof expenseId !== "string") return null;
  const { data, error } = await supabase
    .from("pocket_transaction_assignments")
    .select("expense_id, pocket_id, state, revision, updated_at")
    .eq("expense_id", expenseId)
    .eq("pocket_id", pocketId)
    .maybeSingle();
  if (error || !data) return null;
  return {
    expenseId: String(data.expense_id),
    pocketId: String(data.pocket_id),
    state: String(data.state),
    revision: Number(data.revision),
    updatedAt: data.updated_at ?? null,
  };
}

interface PreparedCreate {
  expense: Record<string, unknown>;
  split: { group: SplitGroupRecord; lines: SplitLineRecord[] } | null;
  // Pockets V2: stable Pocket id the expense is explicitly added to, in the
  // same database transaction as the expense, split and receipt.
  pocketId?: string | null;
}

const POCKET_REJECTION_CODES: Record<string, string> = {
  FEATURE_NOT_ACTIVE: "POCKET_FEATURE_NOT_ACTIVE",
  CLIENT_UPGRADE_REQUIRED: "POCKET_CLIENT_UPGRADE_REQUIRED",
  POCKET_NOT_FOUND: "POCKET_NOT_FOUND",
  NOT_FOUND: "POCKET_NOT_FOUND",
  INELIGIBLE: "POCKET_INELIGIBLE",
};

/** Client-facing code for a rejected explicit Pocket inclusion. */
export function pocketRejectionCode(detail: unknown): string {
  return POCKET_REJECTION_CODES[String(detail ?? "")] ??
    "POCKET_ASSIGNMENT_FAILED";
}

function reply(status: number, body: Record<string, unknown>) {
  return Response.json(body, { status, headers: corsHeaders });
}

export async function transactionSaveReceipt(
  supabase: SupabaseClient,
  request: SaveRequest,
  create?: PreparedCreate,
): Promise<{
  expense?: Record<string, unknown>;
  pocketAssignment?: ConfirmedPocketAssignment | null;
  response?: Response;
}> {
  const args = {
    p_actor: request.actor,
    p_key: request.key,
    p_intent: request.intent,
  };
  const { data, error } = create?.pocketId
    ? await supabase.rpc("create_transaction_save_with_pocket_v1", {
      ...args,
      p_expense: create.expense,
      p_group: create.split?.group ?? null,
      p_lines: create.split?.lines ?? null,
      p_pocket_id: create.pocketId,
    })
    : create
    ? await supabase.rpc("create_transaction_save_v1", {
      ...args,
      p_expense: create.expense,
      p_group: create.split?.group ?? null,
      p_lines: create.split?.lines ?? null,
    })
    : await supabase.rpc("lookup_transaction_save_v1", args);
  if (
    error?.code === "P0001" && error.message === "POCKET_ASSIGNMENT_REJECTED"
  ) {
    // Nothing was saved: the whole transaction rolled back.
    return {
      response: reply(409, {
        success: false,
        code: pocketRejectionCode(error.details),
        error: "The selected Pocket could not accept this expense.",
      }),
    };
  }
  // A recurring template the series guard refuses (an invalid occurrence
  // limit or frequency) can never be saved as sent: a final 400 like the
  // unkeyed insert, not a retryable 500 the outbox would resend forever.
  const guardFailure = create ? recurringSeriesGuardFailure(error) : null;
  if (guardFailure) {
    reportEdgeFunctionErrorInBackground({
      functionName: `save-${request.intent.kind}`,
      error: new Error(guardFailure.reason),
      severity: "expected",
      code: guardFailure.reason,
      phase: "create_transaction_save",
      retryable: false,
      persistence: "not_persisted",
      userId: request.actor,
    });
    return {
      response: reply(guardFailure.status, {
        success: false,
        code: "VALIDATION_ERROR",
        reason: guardFailure.reason,
        error: guardFailure.message,
      }),
    };
  }
  if (error?.code === "42501") {
    return {
      response: reply(403, {
        success: false,
        code: "UNAUTHORIZED",
        error: "Requested Space is unavailable",
      }),
    };
  }
  if (error) throw error;
  switch (data?.outcome) {
    case "missing":
      if (!create) return {};
      break;
    case "created":
      if (create && data.expense?.id) {
        return {
          expense: data.expense,
          pocketAssignment: data.pocket_assignment ?? null,
        };
      }
      break;
    case "duplicate":
      if (data.expense?.id) {
        // A replay reports the inclusion it committed, as it stands now.
        const pocketAssignment = data.pocket_assignment ??
          await storedPocketAssignment(
            supabase,
            data.expense.id,
            request.intent.pocket_id,
          );
        return {
          response: reply(200, {
            success: true,
            data: data.expense,
            ...(pocketAssignment ? { pocketAssignment } : {}),
            duplicate: true,
          }),
        };
      }
      break;
    case "deleted":
      return {
        response: reply(410, {
          success: false,
          code: "TRANSACTION_DELETED",
          error: "This transaction was already saved and subsequently deleted.",
        }),
      };
    case "unavailable":
      return {
        response: reply(403, {
          success: false,
          code: "UNAUTHORIZED",
          error: "This transaction is no longer accessible.",
        }),
      };
    case "unverified_legacy":
      return {
        response: reply(409, {
          success: false,
          code: "UNVERIFIED_LEGACY_SAVE",
          error:
            "The historical transaction cannot be verified against this save.",
        }),
      };
    case "ambiguous":
      return {
        response: reply(409, {
          success: false,
          code: "AMBIGUOUS_SAVE_KEY",
          error: "Multiple historical transactions share this save key.",
        }),
      };
    case "conflict":
      return {
        response: reply(409, {
          success: false,
          code: "VALIDATION_ERROR",
          // Lets a caller tell "this operation already stored something
          // else" from an ordinary validation error.
          saveKeyConflict: true,
          error: "This save key was already used for a different transaction.",
        }),
      };
  }
  throw new Error("Incomplete transaction save acknowledgement");
}
