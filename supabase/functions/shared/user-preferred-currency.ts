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

export async function loadLatestUserPreferredCurrency(params: {
  supabase: PreferredCurrencyClient;
  userId?: string | null;
  fallbackCurrency?: string | null;
  onError?: (error: unknown) => void;
}): Promise<string> {
  const stored = await findStoredPreferredCurrency(params);
  return normalizePreferredCurrency(stored, params.fallbackCurrency ?? "USD");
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
