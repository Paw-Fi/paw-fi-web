import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function sanitizeUuid(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

export interface ScopeContext {
  userId: string | null;
  householdId: string | null;
  currency?: string | null;
}

function normalizeCurrency(value?: string | null): string | null {
  const normalized = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

export async function assertScopeAccess(
  supabase: SupabaseClient,
  userId: string,
  householdId: string | null,
): Promise<boolean> {
  if (!householdId) {
    return true;
  }

  const { data, error } = await supabase
    .from("household_members")
    .select("id")
    .eq("household_id", householdId)
    .eq("user_id", userId)
    .maybeSingle();

  // A failed read is not "no access": a 403 is final for queued client
  // writes, while the caller's 500 is retried (and reported).
  if (error) {
    console.error("[accounts] Failed to verify household membership", error);
    throw new Error("Failed to verify Space membership");
  }

  return !!data;
}

/**
 * Like assertScopeAccess, but a failed membership read throws instead of
 * reading as "no access": a 403 is final for queued client writes, while the
 * caller's 500 is retried.
 */
export async function assertScopeAccessStrict(
  supabase: SupabaseClient,
  userId: string,
  householdId: string | null,
): Promise<boolean> {
  if (!householdId) return true;
  const { data, error } = await supabase
    .from("household_members")
    .select("id")
    .eq("household_id", householdId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return !!data;
}

export async function resolveDefaultAccountId(
  supabase: SupabaseClient,
  context: ScopeContext,
): Promise<string | null> {
  const { userId, householdId } = context;
  if (!userId) return null;
  const { data, error } = await supabase.rpc("resolve_default_account", {
    p_user_id: userId,
    p_household_id: householdId,
    p_currency: context.currency ?? null,
  });

  // A failed lookup is not "no default wallet": saving unassigned would
  // silently leave the wallet balance wrong. Callers answer 500 and retry.
  if (error) {
    console.error("[accounts] resolve_default_account failed", error);
    throw new Error("Failed to resolve the default wallet");
  }

  return typeof data === "string" ? data : null;
}

export async function resolveDefaultAccountIdStrict(
  supabase: SupabaseClient,
  context: ScopeContext,
): Promise<string | null> {
  const { userId, householdId } = context;
  if (!userId) return null;
  const { data, error } = await supabase.rpc("resolve_default_account", {
    p_user_id: userId,
    p_household_id: householdId,
    p_currency: context.currency ?? null,
  });
  if (error) throw error;
  return typeof data === "string" ? data : null;
}

/**
 * Machine reason of a refused edit that would put a transaction into a wallet
 * that is archived, or gone since it was checked. Final: clients never retry
 * it and never read the message. A row that already is in an archived wallet
 * keeps it.
 */
export const WALLET_UNAVAILABLE_REASON = "WALLET_UNAVAILABLE";
export const WALLET_UNAVAILABLE_MESSAGE =
  "This wallet is archived or no longer exists. Choose another wallet.";

/** The refusal of the split writers and of ensure_expense_account_id. */
export function isWalletUnavailableError(
  error: { message?: string } | null | undefined,
): boolean {
  const message = String(error?.message ?? "");
  return (
    message === "Expense account is not available" ||
    message.endsWith(": target account is not available")
  );
}

interface AccountScope {
  user_id: string | null;
  household_id: string | null;
  currency: string | null;
  is_archived: boolean | null;
}

/** What `isAccountInScope` decides on; null when the wallet does not exist. */
export async function readAccountScope(
  supabase: SupabaseClient,
  accountId: string,
): Promise<AccountScope | null> {
  const { data, error } = await supabase
    .from("accounts")
    .select("id, user_id, household_id, currency, is_archived")
    .eq("id", accountId)
    .maybeSingle();

  if (error) {
    console.error("[accounts] Failed to load account scope", error);
    throw new Error("Failed to load the wallet");
  }
  return data;
}

/**
 * Whether the wallet belongs to the scope and currency. A wallet of a Space is
 * in scope for its members only: the caller checks the membership itself.
 */
export function isAccountInScope(
  account: AccountScope | null,
  context: ScopeContext,
  options: { includeArchived?: boolean } = {},
): boolean {
  if (!context.userId || !account) return false;
  if (account.is_archived && !options.includeArchived) {
    return false;
  }

  const expectedCurrency = normalizeCurrency(context.currency);
  if (context.currency != null && account.currency !== expectedCurrency) {
    return false;
  }

  return context.householdId == null
    ? account.household_id == null && account.user_id === context.userId
    : account.household_id === context.householdId;
}

export async function assertAccountInScope(
  supabase: SupabaseClient,
  accountId: string,
  context: ScopeContext,
  options: { includeArchived?: boolean } = {},
): Promise<boolean> {
  if (!context.userId) return false;
  const account = await readAccountScope(supabase, accountId);
  return isAccountInScope(account, context, options) &&
    (context.householdId == null ||
      await assertScopeAccess(supabase, context.userId, context.householdId));
}

export async function getAccountOrNull(
  supabase: SupabaseClient,
  accountId: string,
) {
  const { data, error } = await supabase
    .from("accounts")
    .select(
      "id, user_id, household_id, name, icon, color, logo_url, currency, opening_balance_cents, goal_amount_cents, is_default, is_system, is_archived, linked_bank_account_id",
    )
    .eq("id", accountId)
    .maybeSingle();

  // A failed read is not a missing wallet: answering 404 would make clients
  // undo a queued change that a retry would save. Callers answer 500.
  if (error) {
    console.error("[accounts] Failed to load account", error);
    throw new Error("Failed to load the wallet");
  }

  return data;
}
