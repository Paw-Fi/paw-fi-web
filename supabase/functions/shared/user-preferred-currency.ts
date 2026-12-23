import { parseSupportedCurrency, validateCurrency } from "./currency-validator.ts";

type PreferredCurrencyClient = {
  from: (table: string) => any;
};

export function normalizePreferredCurrency(
  currency?: string | null,
  fallbackCurrency: string = "USD",
): string {
  const fallback = validateCurrency(fallbackCurrency || "USD");
  const normalized = typeof currency === "string" ? currency.trim() : "";
  return validateCurrency(normalized || fallback);
}

/**
 * The currency of an entry that names none: the one chosen for it, else the
 * one the user saved, else a default. `isFallback` marks that default: nobody
 * chose it, so it must never be stored as the user's preference.
 */
export async function loadUserCurrency(params: {
  supabase: PreferredCurrencyClient;
  userId?: string | null;
  chosenCurrency?: unknown;
  fallbackCurrency?: string | null;
  onError?: (error: unknown) => void;
}): Promise<{ currency: string; isFallback: boolean }> {
  const known = parseSupportedCurrency(params.chosenCurrency) ??
    parseSupportedCurrency(await findStoredPreferredCurrency(params));
  return known
    ? { currency: known, isFallback: false }
    : {
      currency: normalizePreferredCurrency(null, params.fallbackCurrency ?? "USD"),
      isFallback: true,
    };
}

/**
 * The currency an import is read in: the one chosen for it, else the one the
 * user saved, else null. Null is never replaced by a default, also when the
 * saved one cannot be read: its rows then ask the user.
 */
export async function findImportCurrency(params: {
  supabase: PreferredCurrencyClient;
  userId: string;
  chosenCurrency?: unknown;
  onError?: (error: unknown) => void;
}): Promise<string | null> {
  return parseSupportedCurrency(params.chosenCurrency) ??
    parseSupportedCurrency(await findStoredPreferredCurrency(params));
}

async function findStoredPreferredCurrency(params: {
  supabase: PreferredCurrencyClient;
  userId?: string | null;
  onError?: (error: unknown) => void;
}): Promise<string | null> {
  const userId = typeof params.userId === "string" ? params.userId.trim() : "";
  if (!userId) return null;

  try {
    const { data, error } = await params.supabase
      .from("user_contacts")
      .select("preferred_currency")
      .eq("user_id", userId)
      .not("preferred_currency", "is", null)
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      params.onError?.(error);
      return null;
    }

    return data?.preferred_currency ?? null;
  } catch (error) {
    params.onError?.(error);
    return null;
  }
}
