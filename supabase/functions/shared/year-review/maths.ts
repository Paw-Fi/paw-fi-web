export const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);

export const mean = (values: readonly number[]): number =>
  values.length ? sum(values) / values.length : 0;

/** The value at `share` (0 to 1) of the sorted list, between two neighbours. */
export function quantile(values: readonly number[], share: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * share;
  const low = Math.floor(position);
  const rest = position - low;
  return sorted[low]! + rest * ((sorted[low + 1] ?? sorted[low]!) - sorted[low]!);
}

export const median = (values: readonly number[]): number => quantile(values, 0.5);

/** The middle of the list, at least half of it: its lowest and highest value. */
export function middleOf(values: readonly number[]): { low: number; high: number } {
  const sorted = [...values].sort((a, b) => a - b);
  const last = sorted.length - 1;
  return { low: sorted[Math.floor(last * 0.25)]!, high: sorted[Math.ceil(last * 0.75)]! };
}

export const roundUpTo = (value: number, step: number): number =>
  Math.ceil(value / step - 1e-9) * step;

/** Splits `parts` whole pieces by size, so that they always add up. */
export function shareOut(amounts: readonly number[], parts: number): number[] {
  const total = sum(amounts);
  if (total <= 0) return amounts.map(() => 0);
  const exact = amounts.map((amount) => (amount / total) * parts);
  const whole = exact.map(Math.floor);
  const byRemainder = exact
    .map((value, i) => ({ i, rest: value - Math.floor(value) }))
    .sort((a, b) => b.rest - a.rest || a.i - b.i);
  const extra = new Set(
    byRemainder.slice(0, parts - sum(whole)).map((item) => item.i),
  );
  return whole.map((value, i) => value + (extra.has(i) ? 1 : 0));
}

/** Of an amount in cents, for "about": 1,234 becomes 1,200. */
export function twoDigits(cents: number): number {
  const units = cents / 100;
  if (units < 10) return cents;
  const step = 10 ** (Math.floor(Math.log10(units)) - 1);
  return Math.round(units / step) * step * 100;
}

/** 1, 2 or 5 times a power of ten: the largest of them up to `value`. */
export function niceStep(value: number): number {
  if (!(value > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  const lead = value / power;
  return (lead >= 5 ? 5 : lead >= 2 ? 2 : 1) * power;
}
