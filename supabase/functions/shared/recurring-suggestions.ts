// Which of a user's ordinary payments are a bill, subscription or income that
// repeats. recurring-read lists the suggestions; recurring-lifecycle detects
// again from the stored payments before it turns one into a series. Pure: the
// payments come from list_recurring_suggestion_evidence_v1.
//
// A suggestion is one payee, direction, currency and privacy, with payments
// that each have their own date on one schedule:
//
// - The payee is the resolved merchant, or an alike name when one is missing.
// - Every cadence has a date tolerance and a number of payments it needs. An
//   amount that varies (power, wages) needs more of them, closer to the dates.
//   Shopping, eating out, fuel and the like repeat by habit: they qualify only
//   with one amount, monthly or rarer, and on almost the same day. So does a
//   series between many other purchases of its payee, monthly or oftener.
// - One exception per four payments: a date nobody paid, or another payment.
// - The schedule is current: its two latest dates are paid and the next one is
//   not long overdue.
//
// The payments are read one amount at a time when the payee does not bill just
// one thing, so two subscriptions of one merchant are two suggestions. A date
// with two candidate payments links neither.

import {
  amountsClose,
  type ComparisonBudget,
  merchantKeysAlike,
} from "../save-transactions-batch/recurring-series-detection.ts";
import { isPlaceholderDescription } from "./category-colors.ts";
import { parseSupportedCurrency } from "./currency-validator.ts";

/** The most suggestions one read answers. */
const MOST_SUGGESTIONS = 20;

export function listRecurringSuggestions(
  evidence: RecurringEvidence,
): RecurringSuggestion[] {
  return detectSeries(evidence).slice(0, MOST_SUGGESTIONS).map(suggestionOf);
}

/**
 * The series the user accepted, detected from the payments stored now: the one
 * that shares most of the payments they saw, and at least half of them. It is
 * found exactly as for the card; only then are its older payments added.
 */
export function planAcceptedSeries(
  evidence: RecurringEvidence,
  transactionIds: string[],
): AcceptedSeriesPlan | null {
  const seen = new Set(transactionIds);
  const shared = (series: DetectedSeries) =>
    series.payments.filter((payment) => seen.has(payment.id)).length;
  const [found] = detectSeries(evidence).sort((a, b) => shared(b) - shared(a));
  if (!found || shared(found) < Math.max(2, seen.size / 2)) return null;
  const { schedule, payments, last } = withEarlierPayments(
    found,
    [...found.payee, ...found.older],
    linkable(found, evidence),
  );
  return {
    type: payments[0].type,
    currency: payments[0].currency,
    privacy_scope: payments[0].privacy_scope,
    category: usualCategory(payments),
    frequency: schedule.cadence.frequency,
    interval: schedule.cadence.interval,
    anchor_date: dateOf(anchorDay({ schedule, payments })),
    through_date: dateOf(slotDay(schedule, last)),
    payments: payments.map(({ id, date, amount_cents }) => ({
      id,
      date,
      amount_cents,
    })),
  };
}

const CADENCES: Cadence[] = [
  {
    frequency: "weekly",
    interval: 1,
    days: 7,
    tolerance: 1,
    steady: 5,
    varying: 6,
  },
  {
    frequency: "biweekly",
    interval: 1,
    days: 14,
    tolerance: 1,
    steady: 4,
    varying: 5,
  },
  // Prepaid plans and benefits: not monthly, and a month later each year.
  {
    frequency: "weekly",
    interval: 4,
    days: 28,
    tolerance: 2,
    steady: 4,
    varying: 5,
  },
  {
    frequency: "monthly",
    interval: 1,
    months: 1,
    tolerance: 4,
    steady: 3,
    varying: 4,
  },
  {
    frequency: "monthly",
    interval: 2,
    months: 2,
    tolerance: 5,
    steady: 3,
    varying: 4,
  },
  {
    frequency: "monthly",
    interval: 3,
    months: 3,
    tolerance: 6,
    steady: 3,
    varying: 4,
  },
  {
    frequency: "monthly",
    interval: 6,
    months: 6,
    tolerance: 7,
    steady: 3,
    varying: null,
  },
  {
    frequency: "yearly",
    interval: 1,
    months: 12,
    tolerance: 7,
    steady: 2,
    varying: null,
  },
];
const MONTHLY = CADENCES[3];

// Category keys of purchases people repeat by habit: the current catalog, then
// the older keys stored rows still have. Keys, not words in a user's text.
const HABITUAL_CATEGORIES = new Set([
  "groceries",
  "dining out",
  "coffee & snacks",
  "shopping",
  "clothing & shoes",
  "electronics & tech",
  "household",
  "furniture & appliances",
  "transportation",
  "fuel gas",
  "parking & tolls",
  "travel",
  "flights",
  "hotels",
  "pharmacy",
  "personal care",
  "pets",
  "hobbies",
  "gifts",
  "gift",
  "food & drinks",
  "restaurants",
  "takeout & delivery",
  "coffee & tea",
  "snacks",
  "bars & drinks",
  "household supplies",
  "cleaning supplies",
  "furniture",
  "appliances",
  "home decor",
  "public transport",
  "taxi & ride apps",
  "bike / scooter",
  "fuel / gas",
  "parking",
  "tolls",
  "car parts",
  "car rental",
  "travel activities",
  "luggage & travel gear",
  "supplements",
  "beauty & cosmetics",
  "spa & massage",
  "laundry / dry cleaning",
  "school supplies",
  "kids clothing",
  "toys & games",
  "baby supplies",
  "pet food",
  "pet treats",
  "pet supplies",
  "pet grooming",
  "work supplies",
  "books & study materials",
  "games & apps",
  "crafts & art",
  "concerts & events",
  "dating",
  "parties & hosting",
  "collectibles",
  "miscellaneous",
]);
/** Days a payment may be away from its date where others look alike. */
const STRICT_TOLERANCE = 2;

/** More payments than two years of weeks are no single schedule. */
const MOST_PAYMENTS = 130;
/** The largest varying bill, compared with the smallest. */
const VARYING_RATIO = 4;
/** The largest change of a fixed price. */
const PRICE_CHANGE_RATIO = 2;
/** Days between the dates of one bill the user keeps under two names. */
const OTHER_NAME_DAYS = 2;
/** How far an amount the user confirms may be from the one that was paid. */
const TYPED_AMOUNT_RATIO = 1.3;
/** Work comparing names may take: among those that start alike, and with what the user answered. */
const GROUPING_CELLS = 1_000_000;
const ANSWERED_CELLS = 20_000_000;
const DAY_MS = 86_400_000;

function detectSeries(evidence: RecurringEvidence): DetectedSeries[] {
  const budget = { cells: ANSWERED_CELLS };
  const today = dayOf(evidence.today);
  const dismissed = new Set(evidence.dismissed_payment_ids);
  const existing = evidence.series.map((series): ExistingSeries => ({
    ...series,
    payments: series.payments.map((paid) => ({
      ...paid,
      day: dayOf(paid.date),
    })),
  }));
  // What the payee really charged in the user's own series, for telling bills
  // apart. What the user confirmed may be the price it had before.
  const paidInSeries = (payments: Payment[]): Charge[] =>
    existing
      .filter(
        (series) =>
          sameKind(payments[0], series) && samePayee(payments, series, budget),
      )
      .flatMap((series) => series.payments.filter((paid) => paid.recorded));
  return payeesOf(evidence.payments)
    .flatMap((payee) => seriesOf(payee, today, paidInSeries))
    .filter(
      (series) =>
        !isDismissed(series, evidence.dismissals, dismissed, budget) &&
        !isAlreadyRecurring(series, existing, budget),
    )
    .sort(
      (a, b) =>
        b.payments.length - a.payments.length ||
        latestOf(b).amount_cents - latestOf(a).amount_cents ||
        a.payments[0].id.localeCompare(b.payments[0].id),
    );
}

function suggestionOf(series: DetectedSeries): RecurringSuggestion {
  const { payments, schedule, last, today, varies } = series;
  const latest = latestOf(series);
  const amounts = payments.map((payment) => payment.amount_cents);
  const next = slotDay(schedule, last + 1);
  return {
    id: payments[0].id,
    transaction_ids: payments.map((payment) => payment.id),
    type: latest.type,
    currency: latest.currency,
    merchant: latest.merchant ?? latest.description ?? "",
    merchant_id: latest.merchant_id,
    category: usualCategory(payments),
    amount_cents: latest.amount_cents,
    amount_varies: varies,
    min_amount_cents: varies ? Math.min(...amounts) : latest.amount_cents,
    max_amount_cents: varies ? Math.max(...amounts) : latest.amount_cents,
    frequency: schedule.cadence.frequency,
    interval: schedule.cadence.interval,
    // A date that passed without a payment is no upcoming date.
    next_date: next >= today ? dateOf(next) : null,
  };
}

/** Payments of one payee, direction, currency and privacy, oldest first. */
function payeesOf(payments: RecurringEvidencePayment[]): Payment[][] {
  interface Payee {
    merchantId: string | null;
    rows: Payment[];
  }
  const payees: Payee[] = [];
  const known = new Map<string, Payee>();
  // Names by how they start: only those are compared, so a hundred ways to
  // write "card payment" cost the other payees nothing.
  const starts = new Map<
    string,
    ComparisonBudget & { names: { key: string; payee: Payee }[] }
  >();
  // Resolved merchants first: a name without one joins the merchant it is alike.
  // Then the shortest name, which the others extend. Older payments last: they
  // join a payee and change nothing about its other payments, so an accept
  // finds what the card showed.
  const turn = (row: Payment) =>
    (row.older ? 2 : 0) + (row.merchant_id ? 0 : 1);
  const rows = payments
    .filter(
      (row) =>
        // Some old rows name a unit that is no currency: no series has one.
        parseSupportedCurrency(row.currency) &&
        // A capture without a merchant is only described as a capture.
        (row.merchant || !isPlaceholderDescription(row.description)),
    )
    .map((row) => ({ ...row, day: dayOf(row.date) }))
    .sort(
      (a, b) =>
        turn(a) - turn(b) ||
        a.merchant_key.length - b.merchant_key.length ||
        inOrder(a, b),
    );
  for (const row of rows) {
    const scope = [row.type, row.currency, row.privacy_scope].join("|");
    const byName = `${scope}|name|${row.merchant_key}`;
    const exact = row.merchant_id
      ? `${scope}|merchant|${row.merchant_id}`
      : byName;
    const byStart = `${scope}|${startOf(row.merchant_key)}`;
    const start = starts.get(byStart) ?? { names: [], cells: GROUPING_CELLS };
    starts.set(byStart, start);
    let payee = known.get(exact);
    if (!payee && (row.older || !row.merchant_id) && start.cells > 0) {
      payee = start.names.find(
        (other) =>
          !(row.merchant_id && other.payee.merchantId) &&
          merchantKeysAlike(other.key, row.merchant_key, start),
      )?.payee;
    }
    if (!payee) {
      if (row.older) continue;
      payee = { merchantId: null, rows: [] };
      payees.push(payee);
    }
    payee.merchantId ??= row.merchant_id;
    payee.rows.push(row);
    if (!known.has(byName)) {
      known.set(byName, payee);
      start.names.push({ key: row.merchant_key, payee });
    }
    known.set(exact, payee);
  }
  return payees.map((payee) => payee.rows.sort(inOrder));
}

function seriesOf(
  rows: Payment[],
  today: number,
  paidInSeries: (payments: Payment[]) => Charge[],
): DetectedSeries[] {
  const payee = rows.filter((row) => !row.older);
  const older = rows.filter((row) => row.older);
  const bills = (some: Payment[], options: FitOptions): Run | null =>
    bestRun(some, today, options);
  const seriesFrom = (runs: Run[]): DetectedSeries[] => {
    const taken = new Set(runs.flatMap((run) => run.payments));
    return runs.map((run) =>
      withEarlierPayments(
        {
          ...run,
          payee,
          older,
          taken,
          elsewhere: () => paidInSeries(run.payments),
          today,
        },
        payee,
      ),
    );
  };

  // All this payee ever bills is one thing. Next to a series the user already
  // has, an earlier price may be that one's.
  const whole = bills(payee, { onlyPayments: true });
  if (
    whole?.extra === 0 &&
    (whole.payments.every(({ amount_cents }) =>
      amountsClose(amount_cents, latestOf(whole).amount_cents),
    ) ||
      paidInSeries(whole.payments).length === 0)
  ) {
    return seriesFrom([whole]);
  }

  // Several subscriptions, or a subscription next to purchases.
  let found: Run[] = [];
  const unassigned = () => {
    const taken = new Set(found.flatMap((run) => run.payments));
    return payee.filter((row) => !taken.has(row));
  };
  for (const cluster of amountClusters(payee)) {
    const options = { crowded: unassigned().length > 2 * cluster.length };
    const run = bills(cluster, options);
    if (run) found.push(run);
    else found.push(...twiceAMonth(cluster, today, options));
  }
  // Another amount on the next date may be a new price: wait for the one after.
  const others = unassigned();
  found = found.filter(
    (run) =>
      !others.some(
        (row) =>
          slotOf(run.schedule, row.day) === run.last + 1 &&
          withinRatio(row, latestOf(run), PRICE_CHANGE_RATIO),
      ),
  );
  const varying = bills(unassigned(), {});
  if (varying) found.push(varying);
  return seriesFrom(found);
}

/** The schedule that explains the payments best, if they are enough for it. */
function bestRun(
  rows: Payment[],
  today: number,
  { crowded = false, onlyPayments = false }: FitOptions,
): Run | null {
  if (rows.length < 2 || rows.length > MOST_PAYMENTS) return null;
  const habitual = isHabitual(rows);
  let best: Run | null = null;
  for (const cadence of CADENCES) {
    // Two payments a year apart prove nothing next to other payments, and
    // among many of them some always are a quarter apart.
    if (cadence.months === 12 && !onlyPayments) continue;
    if (cadence.months && cadence.months > 1 && crowded) continue;
    const tolerance =
      habitual || crowded
        ? Math.min(cadence.tolerance, STRICT_TOLERANCE)
        : cadence.tolerance;
    const run = runOn(rows, cadence, tolerance);
    if (!run || !isCurrent(run, today)) continue;
    if (run.extra > exceptionsOf(run.payments.length)) continue;
    if (
      !best ||
      run.payments.length > best.payments.length ||
      (run.payments.length === best.payments.length &&
        run.distance < best.distance)
    ) {
      best = run;
    }
  }
  if (!best) return null;
  const needed = paymentsNeeded(best, habitual);
  return needed !== null && best.payments.length >= needed + (crowded ? 1 : 0)
    ? best
    : null;
}

function paymentsNeeded(run: Run, habitual: boolean): number | null {
  const { cadence } = run.schedule;
  if (habitual && (run.varies || !cadence.months || cadence.months === 12)) {
    return null;
  }
  if (!run.varies) return cadence.steady + (habitual ? 1 : 0);
  // Spending every week or two varies by habit; wages vary with the hours.
  if (cadence.days && run.payments[0].type !== "income") return null;
  const amounts = run.payments.map((payment) => payment.amount_cents);
  if (Math.max(...amounts) > VARYING_RATIO * Math.min(...amounts)) return null;
  // Without a steady amount the dates are the evidence.
  return run.distance * 2 <= run.payments.length * cadence.tolerance
    ? cadence.varying
    : null;
}

/** One amount paid on two days of every month, as some salaries are. */
function twiceAMonth(
  rows: Payment[],
  today: number,
  { crowded = false }: FitOptions,
): Run[] {
  if (rows.length > MOST_PAYMENTS) return [];
  if (isHabitual(rows)) return [];
  const tolerance = crowded ? STRICT_TOLERANCE : MONTHLY.tolerance;
  const first = runOn(rows, MONTHLY, tolerance);
  if (!first) return [];
  const taken = new Set(first.payments);
  const second = runOn(
    rows.filter((row) => !taken.has(row)),
    MONTHLY,
    tolerance,
  );
  if (!second) return [];
  const runs = [first, second];
  const paid = first.payments.length + second.payments.length;
  const since = Math.min(first.payments[0].day, second.payments[0].day);
  const extra = rows.filter((row) => row.day >= since).length - paid;
  return extra <= exceptionsOf(paid) &&
    runs.every(
      (run) =>
        isCurrent(run, today) &&
        run.payments.length >= MONTHLY.steady + (crowded ? 1 : 0),
    )
    ? runs
    : [];
}

/** The best day of a cadence for these payments. */
function runOn(
  rows: Payment[],
  cadence: Cadence,
  tolerance: number,
): Run | null {
  // Payments define the days to try; of equal ones the latest is the anchor.
  const anchors = new Map<string, number>();
  for (const { day } of rows) {
    const at = new Date(day * DAY_MS);
    const phase = cadence.months
      ? `${at.getUTCDate()}|${monthOf(at) % cadence.months}`
      : `${day % (cadence.days as number)}`;
    anchors.set(phase, Math.max(day, anchors.get(phase) ?? day));
  }
  let best: Run | null = null;
  for (const anchor of anchors.values()) {
    const run = runOf(rows, { cadence, anchor, tolerance });
    if (
      run &&
      (!best ||
        run.payments.length > best.payments.length ||
        (run.payments.length === best.payments.length &&
          (run.extra < best.extra ||
            (run.extra === best.extra &&
              (run.distance < best.distance ||
                (run.distance === best.distance &&
                  anchor > best.schedule.anchor))))))
    ) {
      best = run;
    }
  }
  return best;
}

/**
 * The payments of a schedule back from its latest one, across single dates
 * nobody paid while those stay exceptions. Two in a row are a break: what was
 * paid before it is another time.
 */
function runOf(rows: Payment[], schedule: CadenceSchedule): Run | null {
  const slots = new Map<number, Payment[]>();
  for (const row of rows) {
    const slot = slotOf(schedule, row.day);
    if (slot === null) continue;
    slots.set(slot, [...(slots.get(slot) ?? []), row]);
  }
  if (slots.size === 0) return null;
  const last = Math.max(...slots.keys());
  let first = last;
  let missed = 0;
  let payments: Payment[] = [];
  for (let start = last; ; start = first - 2) {
    const stretch: Payment[] = [];
    let slot = start;
    for (; slots.has(slot); slot -= 1) {
      const here = slots.get(slot) as Payment[];
      if (here.length === 1) stretch.unshift(here[0]);
    }
    const gaps = start === last ? 0 : missed + 1;
    if (slot === start) break;
    if (gaps > exceptionsOf(payments.length + stretch.length)) break;
    payments = [...stretch, ...payments];
    missed = gaps;
    first = slot + 1;
  }
  if (payments.length === 0) return null;
  const since = slotDay(schedule, first) - schedule.tolerance;
  return {
    schedule,
    payments,
    first,
    last,
    lastTwoPaid: slots.has(last - 1),
    extra:
      rows.filter((row) => row.day >= since).length -
      (last - first + 1 - missed),
    distance: payments.reduce(
      (total, { day }) =>
        total +
        Math.abs(day - slotDay(schedule, slotOf(schedule, day) as number)),
      0,
    ),
    varies: variesIn(payments),
  };
}

/** Its two latest dates are paid, and the next one is not long overdue. */
function isCurrent(run: Run, today: number): boolean {
  const grace = Math.min(30, Math.floor(daysOf(run.schedule.cadence) / 3));
  return (
    run.lastTwoPaid && today <= slotDay(run.schedule, run.last + 1) + grace
  );
}

/**
 * A series with its earlier payments among these, one per date: at the same
 * price, or at an earlier price that was itself paid twice in a row. What the
 * payee charged again later on its dates, outside the series, is another one's:
 * a price once since the series began, one of many amounts twice in a row, as
 * those meet by chance.
 */
function withEarlierPayments(
  series: DetectedSeries,
  rows: Payment[],
  isLinkable = (_row: Payment) => true,
): DetectedSeries {
  const { schedule, varies, taken } = series;
  const payments = [...series.payments];
  const own = new Set<Charge>(payments);
  let latestFirst: Charge[] | null = null;
  const isOfAnother = (price: Payment) => {
    latestFirst ??= [...rows, ...series.elsewhere()].sort(
      (a, b) => b.day - a.day,
    );
    const since = varies ? price.day : payments[0].day;
    const slots = new Set<number>();
    for (const charge of latestFirst) {
      if (charge.day <= since) break;
      if (own.has(charge)) continue;
      if (!amountsClose(charge.amount_cents, price.amount_cents)) continue;
      const slot = slotOf(schedule, charge.day);
      if (slot === null) continue;
      if (!varies || slots.has(slot - 1) || slots.has(slot + 1)) return true;
      slots.add(slot);
    }
    return false;
  };
  const earlier = new Map<number, Payment[]>();
  for (const row of rows) {
    const slot = slotOf(schedule, row.day);
    if (slot === null || slot >= series.first) continue;
    if (taken.has(row) || !isLinkable(row)) continue;
    earlier.set(slot, [...(earlier.get(slot) ?? []), row]);
  }
  const at = (slot: number, like: Payment) =>
    (earlier.get(slot) ?? []).filter((row) =>
      varies
        ? withinRatio(row, like, VARYING_RATIO) && !isOfAnother(row)
        : amountsClose(row.amount_cents, like.amount_cents),
    );
  const paidAt = (slot: number): Payment | "unclear" | null => {
    const same = at(slot, payments[0]);
    if (same.length > 0) return same.length === 1 ? same[0] : "unclear";
    const [other, another] = earlier.get(slot) ?? [];
    return !varies &&
      other &&
      !another &&
      withinRatio(other, payments[0], PRICE_CHANGE_RATIO) &&
      at(slot - 1, other).length === 1 &&
      !isOfAnother(other)
      ? other
      : null;
  };
  let { first } = series;
  let missed = 0;
  for (let slot = first - 1; ; slot -= 1) {
    let paid = paidAt(slot);
    if (paid === null) {
      if (missed + 1 > exceptionsOf(payments.length + 1)) break;
      slot -= 1;
      paid = paidAt(slot);
      if (paid === null) break;
      missed += 1;
    }
    if (paid === "unclear") continue;
    payments.unshift(paid);
    own.add(paid);
    taken.add(paid);
    first = slot;
  }
  return { ...series, payments, first };
}

/**
 * Which payments an accept may link besides those the card showed: none that
 * was dismissed, and none from before an earlier series of the payee ended.
 */
function linkable(
  { payments }: DetectedSeries,
  evidence: RecurringEvidence,
): (row: Payment) => boolean {
  const budget = { cells: ANSWERED_CELLS };
  const dismissed = new Set(evidence.dismissed_payment_ids);
  const ends = evidence.series
    .filter(
      (series) =>
        series.end_date !== null &&
        series.end_date < payments[0].date &&
        sameKind(payments[0], series) &&
        samePayee(payments, series, budget),
    )
    .map((series) => dayOf(series.end_date as string));
  return (row) => !dismissed.has(row.id) && ends.every((end) => row.day > end);
}

/** Payments within 1% of one amount, the largest group first. */
function amountClusters(rows: Payment[]): Payment[][] {
  let left = [...rows].sort((a, b) => a.amount_cents - b.amount_cents);
  const clusters: Payment[][] = [];
  while (left.length > 0) {
    let start = 0;
    let end = 0;
    let best = [0, 0];
    for (const { amount_cents: seed } of left) {
      while (!amountsClose(left[start].amount_cents, seed)) start += 1;
      while (end < left.length && amountsClose(left[end].amount_cents, seed)) {
        end += 1;
      }
      if (end - start > best[1] - best[0]) best = [start, end];
    }
    if (best[1] - best[0] < MONTHLY.steady) break;
    clusters.push(left.slice(best[0], best[1]).sort(inOrder));
    left = [...left.slice(0, best[0]), ...left.slice(best[1])];
  }
  return clusters;
}

/**
 * A dismissed series stays dismissed: any of its payments, the same payments
 * imported again, or what the payee charged after it at that amount or on that
 * day. A series that ran next to the dismissed one is another series.
 */
function isDismissed(
  series: DetectedSeries,
  dismissals: RecurringEvidenceDismissal[],
  dismissedIds: Set<string>,
  budget: ComparisonBudget,
): boolean {
  const { payments, payee, schedule } = series;
  if (payments.some((payment) => dismissedIds.has(payment.id))) return true;
  return dismissals.some((dismissal) => {
    if (!sameKind(payments[0], dismissal)) return false;
    if (!samePayee(payments, dismissal, budget)) return false;
    const last = dayOf(dismissal.last_date);
    const atItsAmount = (payment: Payment) =>
      amountsClose(payment.amount_cents, dismissal.amount_cents);
    if (
      payments.some((payment) => payment.day === last && atItsAmount(payment))
    ) {
      return true;
    }
    if (payments[0].day <= last) return false;
    if (payments.some(atItsAmount)) return true;
    if (dismissal.amount_varies && series.varies) return true;
    const stillPaid = payee.some(
      (payment) => payment.day > payments[0].day && atItsAmount(payment),
    );
    return !stillPaid && slotOf(schedule, last) !== null;
  });
}

/**
 * Whether the user already has this bill or income as a recurring series. Two
 * subscriptions of one merchant stay two: a series paid at the same time as
 * these payments is another one. Paid on a date they miss, or on their next
 * one, it is theirs. So it is with copies of these payments.
 */
function isAlreadyRecurring(
  detected: DetectedSeries,
  existing: ExistingSeries[],
  budget: ComparisonBudget,
): boolean {
  const { payments, schedule, last, varies } = detected;
  return existing.some((series) => {
    if (!sameKind(payments[0], series)) return false;
    // It ended before these payments began.
    if (series.end_date && payments[0].date > series.end_date) return false;
    const cadence = periodOf(series);
    const onItsDates = (tolerance: number) =>
      cadence !== null &&
      cadence.days === schedule.cadence.days &&
      cadence.months === schedule.cadence.months &&
      slotOf(
        { cadence, anchor: dayOf(series.anchor_date), tolerance },
        slotDay(schedule, last),
      ) !== null;
    const isNamedAlike = samePayee(payments, series, budget);
    // The user may have a name of their own for the bill these payments pay.
    if (
      !isNamedAlike &&
      !(
        amountsClose(latestOf(detected).amount_cents, series.amount_cents) &&
        onItsDates(OTHER_NAME_DAYS)
      )
    ) {
      return false;
    }
    const paidWithThese = series.payments.filter((paid) =>
      payments.some((payment) => isAtTheTimeOf(paid, payment, schedule)),
    );
    if (!isNamedAlike) return !paidWithThese.some((paid) => paid.recorded);
    const others = paidWithThese.filter((paid) => !isCopyOf(detected, paid));
    // A single one at the same price may have been paid on an unusual day.
    if (others.length > 1 || !others.every((paid) => isAbout(paid, payments))) {
      return false;
    }
    return (
      payments.some((payment) =>
        amountsClose(payment.amount_cents, series.amount_cents),
      ) ||
      ((varies || onItsDates(schedule.tolerance)) &&
        !isChargedApart(detected, series.amount_cents))
    );
  });
}

/**
 * Whether a payment of a series is one of these, recorded once more. The user
 * confirms the day and the price they expect, which may be the old one, so
 * whatever they confirmed at about this price may be.
 */
function isCopyOf(
  { payments, schedule }: DetectedSeries,
  paid: ExistingPayment,
): boolean {
  if (!paid.recorded) return isAbout(paid, payments);
  return payments.some(
    ({ day, amount_cents }) =>
      Math.abs(day - paid.day) <= schedule.tolerance &&
      amountsClose(amount_cents, paid.amount_cents),
  );
}

/** Within half a period: nearer to this payment than to the next one. */
function isAtTheTimeOf(
  paid: Charge,
  { day }: Payment,
  { cadence }: CadenceSchedule,
): boolean {
  return Math.abs(day - paid.day) <= daysOf(cadence) / 2;
}

/**
 * Whether the payee also charges this amount, next to these payments. Once, or
 * twice on one day, it may be one of theirs that was recorded otherwise.
 */
function isChargedApart(
  { payments, payee, schedule }: DetectedSeries,
  amount_cents: number,
): boolean {
  const charged = payee.filter(
    (payment) =>
      payment.day > payments[0].day &&
      amountsClose(payment.amount_cents, amount_cents),
  );
  return charged.some(
    (payment) => !isAtTheTimeOf(payment, charged[0], schedule),
  );
}

/** Whether the user may have confirmed one of these payments at this amount. */
function isAbout(paid: Charge, payments: Payment[]): boolean {
  const amounts = payments.map((payment) => payment.amount_cents);
  return (
    paid.amount_cents * TYPED_AMOUNT_RATIO >= Math.min(...amounts) &&
    paid.amount_cents <= Math.max(...amounts) * TYPED_AMOUNT_RATIO
  );
}

function periodOf(series: RecurringEvidenceSeries): Period | null {
  switch (series.frequency) {
    case "daily":
      return { days: series.interval };
    case "weekly":
      return { days: 7 * series.interval };
    case "biweekly":
      return { days: 14 };
    case "monthly":
      return { months: series.interval };
    case "yearly":
      return { months: 12 * series.interval };
    default:
      return null;
  }
}

function sameKind(
  payment: Payment,
  other: { type: string; currency: string },
): boolean {
  return payment.type === other.type && payment.currency === other.currency;
}

function samePayee(
  payments: Payment[],
  other: { merchant_id: string | null; merchant_key: string | null },
  budget: ComparisonBudget,
): boolean {
  const names = new Map(
    payments.map((row) => [`${row.merchant_id}|${row.merchant_key}`, row]),
  );
  return [...names.values()].some((row) =>
    row.merchant_id && other.merchant_id
      ? row.merchant_id === other.merchant_id
      : other.merchant_key !== null &&
        merchantKeysAlike(row.merchant_key, other.merchant_key, budget),
  );
}

/** Days from one date to the next, about. */
function daysOf({ days, months }: Period): number {
  return days ?? 30 * (months as number);
}

/** One exception per four payments. */
function exceptionsOf(payments: number): number {
  return Math.floor(payments / 4);
}

/** Whether the amount moves, rather than having changed price now and then. */
function variesIn(payments: Payment[]): boolean {
  const changes = payments.filter(
    (payment, index) =>
      index > 0 &&
      !amountsClose(payment.amount_cents, payments[index - 1].amount_cents),
  ).length;
  return changes > exceptionsOf(payments.length);
}

function withinRatio(a: Payment, b: Payment, ratio: number): boolean {
  return (
    Math.max(a.amount_cents, b.amount_cents) <=
    ratio * Math.min(a.amount_cents, b.amount_cents)
  );
}

/** Whether people buy this by habit. Some old rows have the key in other case. */
function isHabitual(payments: Payment[]): boolean {
  return HABITUAL_CATEGORIES.has(usualCategory(payments)?.toLowerCase() ?? "");
}

/** The category most of the payments have, the latest one among equals. */
function usualCategory(payments: Payment[]): string | null {
  const counts = new Map<string | null, number>();
  for (const { category } of payments) {
    const key = category?.trim() || null;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let usual: string | null = null;
  let most = 0;
  for (const { category } of payments) {
    const key = category?.trim() || null;
    if ((counts.get(key) as number) >= most) {
      usual = key;
      most = counts.get(key) as number;
    }
  }
  return usual;
}

/** The first four characters of a name, as left() counts them in the database. */
function startOf(name: string): string {
  return [...name.slice(0, 8)].slice(0, 4).join("");
}

function inOrder(a: Payment, b: Payment): number {
  return a.day - b.day || a.id.localeCompare(b.id);
}

function latestOf({ payments }: { payments: Payment[] }): Payment {
  return payments[payments.length - 1];
}

/**
 * Where the schedule starts: the date of its first payment. A schedule on the
 * 31st starts in a month that has one, or it would lose that day.
 */
function anchorDay({
  schedule,
  payments,
}: Pick<DetectedSeries, "schedule" | "payments">): number {
  let slot = slotOf(schedule, payments[0].day) as number;
  const dayOfMonth = (day: number) => new Date(day * DAY_MS).getUTCDate();
  while (
    schedule.cadence.months &&
    dayOfMonth(slotDay(schedule, slot)) !== dayOfMonth(schedule.anchor)
  ) {
    slot -= 1;
  }
  return slotDay(schedule, slot);
}

/** The day of a date of the schedule, counted from its anchor. */
function slotDay(
  { cadence, anchor }: Pick<Schedule, "cadence" | "anchor">,
  slot: number,
): number {
  if (!cadence.months) return anchor + slot * (cadence.days as number);
  const at = new Date(anchor * DAY_MS);
  const month = at.getUTCMonth() + slot * cadence.months;
  const lastDay = new Date(Date.UTC(at.getUTCFullYear(), month + 1, 0));
  return Math.round(
    Date.UTC(
      at.getUTCFullYear(),
      month,
      Math.min(at.getUTCDate(), lastDay.getUTCDate()),
    ) / DAY_MS,
  );
}

/** The date of the schedule a payment is near enough to, if any. */
function slotOf(schedule: Schedule, day: number): number | null {
  const { cadence, anchor, tolerance } = schedule;
  const estimate = cadence.months
    ? Math.round(
        (monthOf(new Date(day * DAY_MS)) - monthOf(new Date(anchor * DAY_MS))) /
          cadence.months,
      )
    : Math.round((day - anchor) / (cadence.days as number));
  for (const slot of [estimate, estimate - 1, estimate + 1]) {
    if (Math.abs(slotDay(schedule, slot) - day) <= tolerance) return slot;
  }
  return null;
}

function monthOf(at: Date): number {
  return at.getUTCFullYear() * 12 + at.getUTCMonth();
}

function dayOf(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

function dateOf(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

export interface RecurringEvidence {
  today: string;
  payments: RecurringEvidencePayment[];
  series: RecurringEvidenceSeries[];
  dismissals: RecurringEvidenceDismissal[];
  dismissed_payment_ids: string[];
}

export interface RecurringEvidencePayment {
  id: string;
  /** Calendar date, YYYY-MM-DD. */
  date: string;
  amount_cents: number;
  type: "expense" | "income";
  currency: string;
  privacy_scope: string;
  category: string | null;
  merchant_id: string | null;
  merchant: string | null;
  /** The name as normalize_import_dedupe_text compares it. */
  merchant_key: string;
  /** The words of a payment without a merchant. */
  description: string | null;
  /** Only linked, never a reason to suggest. */
  older: boolean;
}

export interface RecurringEvidenceSeries {
  type: string;
  currency: string;
  merchant_id: string | null;
  merchant_key: string | null;
  amount_cents: number;
  frequency: string;
  interval: number;
  anchor_date: string;
  end_date: string | null;
  payments: RecurringEvidenceSeriesPayment[];
}

/** A payment the series already has. */
export interface RecurringEvidenceSeriesPayment {
  date: string;
  amount_cents: number;
  /** With the day and amount it was paid, not those the user confirmed. */
  recorded: boolean;
}

export interface RecurringEvidenceDismissal {
  type: string;
  currency: string;
  merchant_id: string | null;
  merchant_key: string | null;
  amount_cents: number;
  amount_varies: boolean;
  last_date: string;
}

/** What the Recurring page shows on one card. */
export interface RecurringSuggestion {
  /** The first of its payments. */
  id: string;
  transaction_ids: string[];
  type: "expense" | "income";
  currency: string;
  merchant: string;
  merchant_id: string | null;
  category: string | null;
  /** The latest amount: what the series continues with. */
  amount_cents: number;
  amount_varies: boolean;
  min_amount_cents: number;
  max_amount_cents: number;
  frequency: string;
  interval: number;
  next_date: string | null;
}

/** p_plan of accept_recurring_suggestion_v1. */
export interface AcceptedSeriesPlan {
  type: string;
  currency: string;
  privacy_scope: string;
  category: string | null;
  frequency: string;
  interval: number;
  anchor_date: string;
  through_date: string;
  payments: { id: string; date: string; amount_cents: number }[];
}

/** The time between two dates: either days or months. */
interface Period {
  days?: number;
  months?: number;
}

interface Cadence extends Period {
  frequency: "weekly" | "biweekly" | "monthly" | "yearly";
  interval: number;
  /** Days a payment may be away from its date. */
  tolerance: number;
  /** Payments needed with a steady amount, and with a varying one. */
  steady: number;
  varying: number | null;
}

interface Schedule {
  cadence: Period;
  /** The day of slot 0. */
  anchor: number;
  tolerance: number;
}

interface CadenceSchedule extends Schedule {
  cadence: Cadence;
}

interface Charge {
  day: number;
  amount_cents: number;
}

interface Payment extends RecurringEvidencePayment, Charge {}

interface ExistingPayment extends RecurringEvidenceSeriesPayment, Charge {}

interface ExistingSeries extends RecurringEvidenceSeries {
  payments: ExistingPayment[];
}

interface FitOptions {
  /** The payee has many payments no schedule explains: one more is needed. */
  crowded?: boolean;
  /** These are all payments of the payee. */
  onlyPayments?: boolean;
}

interface Run {
  schedule: CadenceSchedule;
  /** The payments alone on their date, oldest first. */
  payments: Payment[];
  first: number;
  last: number;
  lastTwoPaid: boolean;
  /** Payments beyond one per date. */
  extra: number;
  /** Days the payments are away from their dates, in total. */
  distance: number;
  varies: boolean;
}

/** A run with the earlier payments that belong to it. */
interface DetectedSeries extends Run {
  /** All payments of the payee that a card is made from, and those before. */
  payee: Payment[];
  older: Payment[];
  /** The payments that are in any series found for the payee. */
  taken: Set<Payment>;
  /** What the payee was paid in series the user already has. */
  elsewhere: () => Charge[];
  today: number;
}
