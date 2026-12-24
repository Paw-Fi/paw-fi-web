/**
 * A date on the import review page. A transaction's date ("2026-12-20") has
 * no time and is shown as that day everywhere; the moment an email arrived is
 * shown in the reader's time zone. `intl` is the language of the page.
 */
export function formatReviewDate(value: string, intl?: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const isDay = value.length === "YYYY-MM-DD".length;
  return new Intl.DateTimeFormat(intl, {
    year: "numeric",
    month: "short",
    day: "numeric",
    // A day alone is parsed as midnight UTC.
    ...(isDay ? { timeZone: "UTC" } : {}),
  }).format(date);
}
