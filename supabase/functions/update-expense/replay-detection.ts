// Recognizes a request whose every requested field already holds the
// requested value, such as a client retry after the response to a committed
// edit was lost. Only side effects are skipped; the write itself is unchanged.

const COMPARABLE_FIELDS = new Set([
  "amount_cents",
  "currency",
  "raw_text",
  "category",
  "date",
  "created_at",
  "account_id",
  "household_id",
]);

function sameInstant(left: unknown, right: unknown): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftTime = Date.parse(left);
  const rightTime = Date.parse(right);
  return Number.isFinite(leftTime) && leftTime === rightTime;
}

function sameValue(field: string, requested: unknown, stored: unknown) {
  if (requested === undefined) return false;
  switch (field) {
    case "amount_cents":
      return typeof requested === "number" && requested === Number(stored);
    case "currency":
      return (
        typeof requested === "string" &&
        typeof stored === "string" &&
        requested.trim().toUpperCase() === stored.trim().toUpperCase()
      );
    case "date":
      return (
        typeof requested === "string" &&
        typeof stored === "string" &&
        requested.slice(0, 10) === stored.slice(0, 10)
      );
    case "created_at":
      return sameInstant(requested, stored);
    default:
      return (requested ?? null) === (stored ?? null);
  }
}

/**
 * True only when the request changes nothing that can be compared.
 *
 * Any split or payer intent, any field outside the comparable set, an empty
 * patch, or any difference returns false, so a genuine edit is never treated
 * as a replay.
 */
export function isUnchangedReplay(params: {
  updates: Record<string, unknown>;
  stored: Record<string, unknown>;
  hasStructuralIntent: boolean;
}): boolean {
  if (params.hasStructuralIntent) return false;
  const fields = Object.keys(params.updates);
  if (fields.length === 0) return false;
  return fields.every(
    (field) =>
      COMPARABLE_FIELDS.has(field) &&
      sameValue(field, params.updates[field], params.stored[field]),
  );
}
