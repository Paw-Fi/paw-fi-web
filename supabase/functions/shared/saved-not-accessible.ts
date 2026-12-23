import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

/**
 * The 403 body for a keyed save that WAS stored, in a Space the caller can no
 * longer access. UNAUTHORIZED instead means nothing was stored: the apps offer
 * to save that elsewhere, which would record this one twice. Carries no row
 * data, because the caller may no longer read the row.
 */
export const SAVED_NOT_ACCESSIBLE = {
  success: false,
  code: "SAVED_NOT_ACCESSIBLE",
  error: "This was already saved in a Space you can no longer access.",
} as const;

/**
 * Whether an earlier attempt already stored this user's save under `key`, by
 * any endpoint: Mobile queues a save and also sends it through
 * save-transactions-batch under the same key, and a batch row has no save
 * receipt. A deleted row counts: it was stored. Throws on a failed read, which
 * is retryable, never a verdict.
 */
export async function isSaveStored(
  supabase: SupabaseClient,
  userId: string,
  key: string,
): Promise<boolean> {
  const reads = await Promise.all(
    ["idempotency_key", "import_request_key"].map((column) =>
      supabase
        .from("expenses")
        .select("id")
        .eq("user_id", userId)
        .eq(column, key)
        .limit(1)
    ),
  );
  for (const { error } of reads) if (error) throw error;
  return reads.some(({ data }) => (data?.length ?? 0) > 0);
}
