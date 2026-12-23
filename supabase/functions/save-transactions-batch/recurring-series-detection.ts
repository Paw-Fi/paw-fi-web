// Recurring series detection for file imports (owner decisions OD5/OD10/Q6).
// The one implementation both apps and the import worker use, through the
// planning read of save-transactions-batch.
//
// The algorithm is Mobile's (moneko-mobile
// lib/core/recurring/recurring_transaction_inference.dart): rows of one
// wallet, type and currency whose merchant keys are alike form a group; the
// group's largest cluster of amounts within 1% is a series when the gaps
// between its dates follow a cadence. Two changes: the merchant key comes from
// the database (normalize_import_dedupe_text: every script's letters and
// digits kept, no English word lists), and a cadence must explain at least
// half of the gaps, so a few same-week payments in a monthly series no longer
// read as a daily series.
//
// Rows that match a series the user already has (same type and currency, a
// compatible wallet, an alike merchant key and an amount within 1% of its
// amount, dated before its end) belong to that series instead. Rows after an
// end that an import set continue that series when they keep its schedule: from
// its last slot on, at least half of the gaps are one period long, the measure
// a cadence is detected by. A user's own end always holds.
//
// Exact keys are grouped by lookup; inexact comparisons are bounded, so a
// large statement full of unique references cannot exhaust the request.

export const RECURRING_AMOUNT_RELATIVE_TOLERANCE = 0.01;
const NAME_EDIT_TOLERANCE = 0.1;
const PREFIX_MIN_LENGTH = 6;
const DAY_MS = 86_400_000;

export interface DetectionRow {
  index: number;
  /** Calendar date, YYYY-MM-DD. */
  date: string;
  amountCents: number;
  currency: string;
  type: "expense" | "income";
  accountId: string | null;
  merchantKey: string | null;
}

export interface DetectionTemplate {
  id: string;
  type: string;
  currency: string;
  accountId: string | null;
  amountCents: number;
  merchantKey: string | null;
  anchorDate: string;
  endDate: string | null;
  frequency?: string;
  interval?: number;
  /** The end was set by an import and nobody changed the series since. */
  importEnded?: boolean;
  /** The user may edit the series, so may continue it past that end. */
  canContinue?: boolean;
}

export interface DetectedSeries {
  rowIndexes: number[];
  frequency: "daily" | "weekly" | "biweekly" | "monthly" | "yearly" | null;
  interval: number | null;
  firstDate: string;
  lastDate: string;
  existingRecurringId: string | null;
}

interface Cadence {
  frequency: "daily" | "weekly" | "biweekly" | "monthly" | "yearly";
  interval: number;
  min: number;
  max: number;
  needsGaps: number;
}

// Mobile's candidates, in its order.
const CADENCES: Cadence[] = [
  { frequency: "daily", interval: 1, min: 1, max: 2, needsGaps: 2 },
  { frequency: "weekly", interval: 1, min: 4, max: 10, needsGaps: 2 },
  { frequency: "biweekly", interval: 1, min: 11, max: 17, needsGaps: 2 },
  { frequency: "monthly", interval: 1, min: 24, max: 37, needsGaps: 2 },
  { frequency: "monthly", interval: 3, min: 81, max: 101, needsGaps: 1 },
  { frequency: "monthly", interval: 6, min: 172, max: 193, needsGaps: 1 },
  { frequency: "yearly", interval: 1, min: 347, max: 383, needsGaps: 1 },
];

function codePoints(value: string): string[] {
  return Array.from(value);
}

/** Work one detection may spend on inexact name comparisons. */
export interface ComparisonBudget {
  cells: number;
}
const COMPARISON_CELLS = 20_000_000;

/** Whether the edit distance is at most `allowed` (only that band is read). */
function withinEditDistance(
  left: string[],
  right: string[],
  allowed: number,
  budget: ComparisonBudget,
): boolean {
  if (Math.abs(left.length - right.length) > allowed) return false;
  const beyond = allowed + 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) =>
    Math.min(index, beyond),
  );
  for (let i = 1; i <= left.length; i += 1) {
    const from = Math.max(1, i - allowed);
    const to = Math.min(right.length, i + allowed);
    budget.cells -= right.length;
    const current = new Array<number>(right.length + 1).fill(beyond);
    if (i <= allowed) current[0] = i;
    let best = current[0];
    for (let j = from; j <= to; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (left[i - 1] === right[j - 1] ? 0 : 1),
        beyond,
      );
      best = Math.min(best, current[j]);
    }
    if (best > allowed) return false;
    previous = current;
  }
  return previous[right.length] <= allowed;
}

function pointsAlike(
  a: string[],
  b: string[],
  budget: ComparisonBudget,
): boolean {
  const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];
  if (
    shorter.length >= PREFIX_MIN_LENGTH &&
    shorter.every((point, index) => longer[index] === point)
  ) {
    return true;
  }
  if (longer.length < PREFIX_MIN_LENGTH || budget.cells <= 0) return false;
  const allowed = Math.max(1, Math.round(longer.length * NAME_EDIT_TOLERANCE));
  return withinEditDistance(a, b, allowed, budget);
}

/** Whether two database merchant keys name the same merchant. */
export function merchantKeysAlike(
  left: string,
  right: string,
  budget: ComparisonBudget = { cells: COMPARISON_CELLS },
): boolean {
  return (
    left === right || pointsAlike(codePoints(left), codePoints(right), budget)
  );
}

export function amountsClose(a: number, b: number): boolean {
  const larger = Math.max(Math.abs(a), Math.abs(b), 1);
  const tolerance = Math.max(
    1,
    Math.round(larger * RECURRING_AMOUNT_RELATIVE_TOLERANCE),
  );
  return Math.abs(a - b) <= tolerance;
}

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

function usableKey(key: string | null): key is string {
  return typeof key === "string" && key.length > 0;
}

function largestAmountCluster(rows: DetectionRow[]): DetectionRow[] {
  const sorted = [...rows].sort(
    (a, b) => a.amountCents - b.amountCents || a.index - b.index,
  );
  // Amounts close to a seed are neighbours of it in the sorted list.
  let start = 0;
  let end = 0;
  let best = [0, 0];
  for (const seed of sorted) {
    while (!amountsClose(sorted[start].amountCents, seed.amountCents)) start++;
    while (
      end < sorted.length &&
      amountsClose(sorted[end].amountCents, seed.amountCents)
    ) {
      end++;
    }
    if (end - start > best[1] - best[0]) best = [start, end];
  }
  return sorted.slice(best[0], best[1]);
}

/** Days between consecutive distinct dates. */
function gapsOf(dates: string[]): number[] {
  const days = [...new Set(dates.map(dayNumber))].sort((a, b) => a - b);
  return days.slice(1).map((day, index) => day - days[index]);
}

function periodsIn(gaps: number[], cadence: Cadence): number {
  return gaps.filter((gap) => gap >= cadence.min && gap <= cadence.max).length;
}

function detectCadence(rows: DetectionRow[]): Cadence | null {
  const gaps = gapsOf(rows.map((row) => row.date));
  for (const cadence of CADENCES) {
    const matches = periodsIn(gaps, cadence);
    if (matches >= cadence.needsGaps && matches * 2 >= gaps.length)
      return cadence;
  }
  return null;
}

/** Whether payments after an ended series' last slot keep its schedule. */
function keepsSchedule(
  template: DetectionTemplate,
  rows: DetectionRow[],
): boolean {
  const cadence = CADENCES.find(
    ({ frequency, interval }) =>
      frequency === template.frequency && interval === (template.interval ?? 1),
  );
  if (!cadence || !template.endDate || rows.length === 0) return false;
  const end = dayNumber(template.endDate);
  const later = rows
    .map((row) => row.date)
    .filter((date) => dayNumber(date) - end >= cadence.min);
  // Nothing a period later: only the last slot's own payment, made late and
  // sent again. A purchase nearer to the next slot is not that one's payment.
  if (later.length === 0) {
    return rows.every(
      (row) => dayNumber(row.date) - end < (cadence.min + cadence.max) / 4,
    );
  }
  const gaps = gapsOf([template.endDate, ...later]);
  return periodsIn(gaps, cadence) * 2 >= gaps.length;
}

function byDate(rows: DetectionRow[]): DetectionRow[] {
  return [...rows].sort(
    (a, b) => a.date.localeCompare(b.date) || a.index - b.index,
  );
}

function series(
  rows: DetectionRow[],
  cadence: Cadence | null,
  existingRecurringId: string | null,
): DetectedSeries {
  const ordered = byDate(rows);
  return {
    rowIndexes: ordered.map((row) => row.index),
    frequency: cadence?.frequency ?? null,
    interval: cadence ? cadence.interval : null,
    firstDate: ordered[0].date,
    lastDate: ordered[ordered.length - 1].date,
    existingRecurringId,
  };
}

export function detectRecurringSeries(
  rows: DetectionRow[],
  templates: DetectionTemplate[],
): DetectedSeries[] {
  interface Group {
    accountId: string;
    type: string;
    currency: string;
    key: string;
    points: string[];
    rows: DetectionRow[];
  }
  const budget: ComparisonBudget = { cells: COMPARISON_CELLS };
  const groups: Group[] = [];
  // Groups that may take a row, and the group each exact key already joined.
  const groupsOf = new Map<string, Group[]>();
  const groupOfKey = new Map<string, Group>();
  for (const row of [...rows].sort((a, b) => a.index - b.index)) {
    if (!usableKey(row.merchantKey) || !(row.amountCents > 0) || !row.date)
      continue;
    const accountId = row.accountId ?? "";
    const currency = row.currency.toUpperCase();
    const bucketKey = [accountId, row.type, currency].join("|");
    const exactKey = `${bucketKey}|${row.merchantKey}`;
    let group = groupOfKey.get(exactKey);
    if (!group) {
      const points = codePoints(row.merchantKey);
      const bucket = groupsOf.get(bucketKey) ?? [];
      group = bucket.find((candidate) =>
        pointsAlike(candidate.points, points, budget),
      );
      if (!group) {
        group = {
          accountId,
          type: row.type,
          currency,
          key: row.merchantKey,
          points,
          rows: [],
        };
        groups.push(group);
        bucket.push(group);
        groupsOf.set(bucketKey, bucket);
      }
      groupOfKey.set(exactKey, group);
    }
    group.rows.push(row);
  }

  const usableTemplates = templates.filter((template) =>
    usableKey(template.merchantKey),
  );
  const detected: DetectedSeries[] = [];
  for (const group of groups) {
    // Rows of a series the user already has.
    const attached = new Map<string, DetectionRow[]>();
    const remaining: DetectionRow[] = [];
    const groupTemplates = usableTemplates.filter(
      (template) =>
        template.type.toLowerCase() === group.type &&
        template.currency.toUpperCase() === group.currency &&
        (template.accountId === null ||
          template.accountId === (group.accountId || null)) &&
        merchantKeysAlike(template.merchantKey as string, group.key, budget),
    );
    const unendedFor = (row: DetectionRow) =>
      groupTemplates.filter(
        (template) =>
          amountsClose(template.amountCents, row.amountCents) &&
          (template.endDate === null || row.date <= template.endDate),
      );
    // Series an import ended that the rows after their end continue.
    const beyondEnd = groupTemplates.some((template) => template.importEnded)
      ? group.rows.filter((row) => unendedFor(row).length === 0)
      : [];
    const continued = groupTemplates.filter(
      (template) =>
        template.importEnded === true &&
        keepsSchedule(
          template,
          beyondEnd.filter((row) =>
            amountsClose(template.amountCents, row.amountCents),
          ),
        ),
    );
    for (const row of group.rows) {
      const current = unendedFor(row);
      const unended =
        current.length > 0
          ? current
          : continued.filter((template) =>
              amountsClose(template.amountCents, row.amountCents),
            );
      // Rows before a series' start are its earlier payments, never a second
      // series: the planning read keeps the ones with a slot (paid just before
      // the first one) and leaves the others ordinary.
      const started = unended.filter(
        (template) => row.date >= template.anchorDate,
      );
      const matches = started.length > 0 ? started : unended;
      if (matches.length === 1) {
        // Payments of an ended series the user may not edit stay ordinary.
        if (current.length === 0 && matches[0].canContinue !== true) continue;
        const list = attached.get(matches[0].id) ?? [];
        list.push(row);
        attached.set(matches[0].id, list);
      } else if (matches.length === 0) {
        remaining.push(row);
      }
      // A row alike to several of the user's series belongs to none: it stays
      // an ordinary transaction.
    }
    for (const [templateId, templateRows] of attached) {
      detected.push(series(templateRows, null, templateId));
    }
    if (remaining.length < 2) continue;
    const cluster = largestAmountCluster(remaining);
    const cadence = detectCadence(cluster);
    if (!cadence) continue;
    detected.push(series(cluster, cadence, null));
  }
  return detected.sort((a, b) => a.rowIndexes[0] - b.rowIndexes[0]);
}
