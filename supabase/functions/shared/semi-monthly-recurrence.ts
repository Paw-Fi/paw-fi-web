// "Every 15 days" is daily with an interval of 15. It used to be a frequency of
// its own, semi_monthly. The database converts every series it stores
// (20261226070000_recurring_every_15_days_is_daily.sql); this is the same
// conversion for a rule that is checked or compared before it is stored. A
// device can still hold a queued request, or an old copy, with semi_monthly.
export function withoutSemiMonthly<T>(rule: T): T {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return rule;
  const { frequency, interval } = rule as Record<string, unknown>;
  if (
    typeof frequency !== "string" ||
    frequency.trim().toLowerCase() !== "semi_monthly"
  ) {
    return rule;
  }
  const steps = Number.isInteger(interval) ? Math.max(1, Number(interval)) : 1;
  return { ...rule, frequency: "daily", interval: 15 * steps };
}
