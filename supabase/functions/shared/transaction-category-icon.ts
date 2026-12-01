export function isTransactionCategoryIcon(
  value: unknown,
): value is string | null {
  return (
    value === null ||
    (typeof value === "string" && /^[a-z0-9_]{1,32}$/.test(value))
  );
}
