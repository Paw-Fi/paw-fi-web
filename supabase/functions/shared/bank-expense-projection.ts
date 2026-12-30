import { reportEdgeFunctionErrorInBackground } from "./edge-error-alert.ts";

function toComparableValue(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/**
 * What the user has changed about a bank payment. No sync undoes it, also not
 * when the bank has said the same in between.
 */
export function computeBankExpenseUserOverrides(params: {
  providerFields: Record<string, unknown>;
  visibleExpense: Record<string, unknown>;
  storedOverrides: Record<string, unknown>;
}): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  const keys = new Set([
    ...Object.keys(params.providerFields),
    ...Object.keys(params.visibleExpense),
  ]);

  for (const key of keys) {
    const visibleValue = params.visibleExpense[key];
    const visible = toComparableValue(visibleValue);
    const isKept = Object.hasOwn(params.storedOverrides, key) &&
      toComparableValue(params.storedOverrides[key]) === visible;
    if (isKept || toComparableValue(params.providerFields[key]) !== visible) {
      overrides[key] = visibleValue;
    }
  }

  return overrides;
}

/**
 * After the user has changed what bank payments are: the other side of a
 * transfer follows. The edit itself is saved, and the next sync does this too,
 * so a failure is only reported.
 */
export async function settleEditedPayments(params: {
  supabase: any;
  expenseIds: string[];
  functionName: string;
  userId: string | null | undefined;
}): Promise<void> {
  const { error } = await params.supabase.rpc("settle_edited_payments_v1", {
    p_expense_ids: params.expenseIds,
  });
  if (!error) return;
  reportEdgeFunctionErrorInBackground({
    functionName: params.functionName,
    error,
    severity: "warning",
    code: "SETTLE_EDITED_PAYMENTS_FAILED",
    phase: "settle_edited_payments",
    recovery: "degraded",
    persistence: "persisted",
    userId: params.userId,
  });
}

/**
 * After several entries were saved: the bank can have sent their payments
 * before. Every entry looks for its own when it is saved, but of those saved at
 * the same moment only one does. The next sync does this too, so a failure is
 * only reported.
 */
export async function matchSavedEntries(params: {
  supabase: any;
  expenseIds: string[];
  functionName: string;
  userId: string;
}): Promise<void> {
  const { error } = await params.supabase.rpc("match_saved_entries_v1", {
    p_user_id: params.userId,
    p_expense_ids: params.expenseIds,
  });
  if (!error) return;
  reportEdgeFunctionErrorInBackground({
    functionName: params.functionName,
    error,
    severity: "warning",
    code: "MATCH_SAVED_ENTRIES_FAILED",
    phase: "match_saved_entries",
    recovery: "degraded",
    persistence: "persisted",
    userId: params.userId,
  });
}
