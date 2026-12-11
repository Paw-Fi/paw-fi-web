import { analyzedMerchantSaveFields } from "../merchant-auto-resolution-policy.ts";

/**
 * Merchant identity the bot's analysis tool already verified against the
 * ORIGINAL input (text, photo or voice note), kept briefly so that saving the
 * same transaction in the same conversation does not verify the merchant a
 * second time against the chat message. For a photo or voice note that
 * message does not even contain the evidence the first check read.
 *
 * Entries are per user and exact merchant text, short lived and bounded. They
 * hold only what the server's own pipeline decided (an identity or an
 * abstention); nothing the chat model supplies is ever stored or trusted.
 */
export type AnalyzedMerchantFields = ReturnType<
  typeof analyzedMerchantSaveFields
>;

const TTL_MS = 90_000;
const MAX_ENTRIES = 500;

const memo = new Map<
  string,
  { fields: AnalyzedMerchantFields; expiresAt: number }
>();

function keyOf(userId: string, merchant: string): string {
  return JSON.stringify([userId, merchant.normalize("NFC").trim()]);
}

export function rememberAnalyzedMerchants(
  userId: string,
  items: readonly unknown[],
  now = Date.now(),
): void {
  for (const [key, entry] of memo) {
    if (entry.expiresAt <= now) memo.delete(key);
  }
  const decided = new Map<string, AnalyzedMerchantFields | null>();
  for (const value of items) {
    if (!value || typeof value !== "object") continue;
    const item = value as Record<string, unknown>;
    const merchant = typeof item.merchant === "string"
      ? item.merchant.trim()
      : "";
    if (!merchant) continue;
    const fields = analyzedMerchantSaveFields(item);
    // Only a decision is worth keeping: an identity or an abstention.
    if (!fields.merchantId && fields.merchantAutoResolutionBlocked !== true) {
      continue;
    }
    const key = keyOf(userId, merchant);
    const earlier = decided.get(key);
    // The same text decided two ways in one analysis is not reusable.
    decided.set(
      key,
      earlier === undefined ||
        (earlier !== null && JSON.stringify(earlier) === JSON.stringify(fields))
        ? fields
        : null,
    );
  }
  for (const [key, fields] of decided) {
    memo.delete(key);
    if (fields) memo.set(key, { fields, expiresAt: now + TTL_MS });
  }
  while (memo.size > MAX_ENTRIES) {
    memo.delete(memo.keys().next().value as string);
  }
}

export function recallAnalyzedMerchant(
  userId: string,
  merchant: string,
  now = Date.now(),
): AnalyzedMerchantFields | undefined {
  const key = keyOf(userId, merchant);
  const entry = memo.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    memo.delete(key);
    return undefined;
  }
  return { ...entry.fields };
}

/** Test isolation only. */
export function clearAnalyzedMerchantMemo(): void {
  memo.clear();
}
