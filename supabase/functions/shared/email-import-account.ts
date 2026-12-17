import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

import { assertAccountInScope } from "./accounts.ts";

/**
 * The import wallet could not be read. Retryable: the import must not save
 * the email's transactions without their wallet, nor drop them.
 */
export class EmailImportAccountLookupError extends Error {}

export function createEmailImportAccountResolver(params: {
  supabase: SupabaseClient;
  userId: string;
  householdId: string | null;
  accountId: string | null;
}): (currency: unknown) => Promise<string | null> {
  const resolvedAccountIds = new Map<string, string | null>();

  return async (currency: unknown): Promise<string | null> => {
    if (!params.accountId || typeof currency !== "string") return null;

    const normalizedCurrency = currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(normalizedCurrency)) return null;

    if (resolvedAccountIds.has(normalizedCurrency)) {
      return resolvedAccountIds.get(normalizedCurrency) ?? null;
    }

    let inScope: boolean;
    try {
      inScope = await assertAccountInScope(
        params.supabase,
        params.accountId,
        {
          userId: params.userId,
          householdId: params.householdId,
          currency: normalizedCurrency,
        },
      );
    } catch (error) {
      throw new EmailImportAccountLookupError(
        error instanceof Error ? error.message : "Failed to load the wallet",
      );
    }
    const accountId = inScope ? params.accountId : null;
    resolvedAccountIds.set(normalizedCurrency, accountId);
    return accountId;
  };
}
