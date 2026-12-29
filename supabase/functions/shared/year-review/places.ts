// The figures of Personal and of each Space, in one currency per place.
import type { FactMonth, FactPair, FactPlace, FactSeries, YearFacts } from "./facts.ts";
import { sum } from "./maths.ts";
import {
  type CategoryName,
  type Cents,
  type Day,
  EATING_OUT,
  EVERYTHING_ELSE,
  type Month,
  type MonthState,
  type Place,
  type PlaceId,
} from "./report.ts";

export const PERSONAL = "personal";
const MONTHS: Month[] = Array.from({ length: 12 }, (_, month) => month);

/** Days in a row without any entry that a complete month may have. */
const LONGEST_GAP = 10;
/** Of a month's spending: more than this open or waiting, and it is not complete. */
const OPEN_SHARE = 0.1;
/** Of a year's spending: this little open does not change a total. */
const NEGLIGIBLE_SHARE = 0.02;

/** Restaurants, cafés and takeaway, under today's and former category keys. */
const EATING_OUT_CATEGORIES = new Set([
  "dining out",
  "coffee & snacks",
  "food & drinks",
  "restaurants",
  "takeout & delivery",
  "coffee & tea",
  "snacks",
  "bars & drinks",
]);
/** What to count from now on in a new "eating out" Pocket. */
export const EATING_OUT_TODAY = ["dining out", "coffee & snacks"];
export const UNNAMED_CATEGORIES = new Set([
  "uncategorized",
  "other",
  "miscellaneous",
  EVERYTHING_ELSE,
]);

const groupOf = (category: string): CategoryName =>
  EATING_OUT_CATEGORIES.has(category) ? EATING_OUT : category;

export const daysIn = (year: number, month: Month): number =>
  new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

const pad = (value: number): string => String(value).padStart(2, "0");
export const dayOf = (year: number, month: Month, day: number): Day =>
  `${year}-${pad(month + 1)}-${pad(day)}`;
const monthOf = (day: Day): Month => Number(day.slice(5, 7)) - 1;

/** 1 for 1 January. */
const dayOfYear = (day: Day): number =>
  (Date.parse(`${day}T00:00:00Z`) - Date.parse(`${day.slice(0, 4)}-01-01T00:00:00Z`)) /
    86_400_000 +
  1;

/** A category's amounts, January first. */
export interface CategoryYear {
  category: CategoryName;
  /** The keys as they are stored. */
  stored: string[];
  months: Cents[];
  total: Cents;
  expenses: number;
}

export interface PlaceFigures {
  id: PlaceId;
  source: FactPlace | null;
  currency: string;
  isAbout: boolean;
  own: Cents[];
  whole: Cents[];
  income: Cents[];
  waiting: Cents[];
  active: Month[];
  expenses: number;
  /** Those the user has a part in. */
  ownExpenses: number;
  split: number;
  /**
   * Nothing is split there, so nobody's own part is known: it can only be told
   * about as a whole. Not when others keep some of it to themselves.
   */
  isWhole: boolean;
  ownCategories: CategoryYear[];
  wholeCategories: CategoryYear[];
  /** Planned payments nobody confirmed. */
  open: FactSeries[];
  /** What is open, per month: spending only. */
  openSpending: Cents[];
  hasOpenIncome: boolean;
  /** So little is open, if anything, that the year's total stands. */
  isSpendingComplete: boolean;
  /** Currencies without a rate. What is in them is in no figure. */
  withoutRate: string[];
  pairs: FactPair[];
}

export interface Figures {
  facts: YearFacts;
  until: Day;
  /** Set when the user joined this year and recorded nothing from before. */
  joinedOn: Day | null;
  monthStates: MonthState[];
  /** Months whose total can be compared. */
  completeMonths: Month[];
  /**
   * Months in which one category can be compared: a rent nobody confirmed does
   * not change what eating out cost.
   */
  recordedMonths: Month[];
  /** Whether enough was written down in these days to judge a limit. */
  isRecorded: (place: PlaceFigures, first: Day, last: Day) => boolean;
  places: PlaceFigures[];
  personal: PlaceFigures;
  /** Planned payments the user said they did not make. */
  notPaid: FactSeries[];
  /** Null: there is no rate for one of the two currencies. */
  convert: (cents: Cents, from: string, to: string) => Cents | null;
}

export function figuresOf(facts: YearFacts): Figures {
  const { year } = facts;
  const lastDay = dayOf(year, 11, 31);
  const until = facts.today < lastDay ? facts.today : lastDay;

  const rateOf = (currency: string): number | null =>
    currency === facts.currency ? 1 : (facts.rates[currency]?.rate ?? null);
  const convert: Figures["convert"] = (cents, from, to) => {
    if (from === to) return cents;
    const fromRate = rateOf(from);
    const toRate = rateOf(to);
    return fromRate && toRate ? Math.round((cents * fromRate) / toRate) : null;
  };

  // Who joined during the year has no figures before that, unless they brought
  // older ones along (a bank or a file import).
  const joined = facts.joined_on && facts.joined_on > dayOf(year, 0, 1) && facts.joined_on <= until
    ? facts.joined_on
    : null;
  const daysBefore = joined
    ? facts.data.entry_days.filter((day) => day < dayOfYear(joined)).length
    : 0;
  const startsOn = daysBefore >= 5 ? null : joined;

  const openWhere = (matches: (day: Day, isPaid: boolean) => boolean): FactSeries[] =>
    facts.data.open.flatMap((series) => {
      const dismissed = new Set(facts.not_paid[series.id] ?? []);
      const dates = series.dates.filter((day) => matches(day, !dismissed.has(day)));
      return dates.length ? [{ ...series, dates }] : [];
    });
  const open = openWhere((day, isPaid) => isPaid && day <= until && (!startsOn || day >= startsOn));

  const places = [null, ...facts.places]
    .map((source) =>
      placeFigures(facts, source, open.filter((s) => s.place === (source?.id ?? null)), convert)
    )
    .filter(({ source, active, pairs }) =>
      !source?.began_on || source.began_on <= until || active.length > 0 || pairs.length > 0
    );
  const personal = places[0]!;

  /** Why these days say too little, or null. */
  const doubtIn = (first: Day, last: Day): MonthState | null => {
    if (last > until) return "unfinished";
    if (startsOn && first < startsOn) return "joined";
    if (longestGap(facts.data.entry_days, first, last, year) > LONGEST_GAP) return "gap";
    const gapFrom = facts.now.bank_gap_from;
    return gapFrom && last >= gapFrom ? "bank" : null;
  };
  const monthStates = MONTHS.map((month): MonthState => {
    const doubt = doubtIn(dayOf(year, month, 1), dayOf(year, month, daysIn(year, month)));
    if (doubt) return doubt;
    const spent = personal.own[month]!;
    if (isMuch(personal.waiting[month]!, spent + personal.income[month]!)) return "bank";
    return isMuch(personal.openSpending[month]!, spent) ? "open" : "complete";
  });

  return {
    facts,
    until,
    joinedOn: daysBefore ? null : joined,
    monthStates,
    completeMonths: MONTHS.filter((month) => monthStates[month] === "complete"),
    recordedMonths: MONTHS.filter((month) => ["complete", "open"].includes(monthStates[month]!)),
    isRecorded: (place, first, last) => {
      const months = MONTHS.filter((month) =>
        dayOf(year, month, 1) <= last && dayOf(year, month, daysIn(year, month)) >= first
      );
      return months.some((month) => place.active.includes(month)) &&
        // In a shared Space the others write things down as well.
        (place.source?.kind === "shared" ||
          doubtIn(first, last) === null && !months.some((month) => monthStates[month] === "bank"));
    },
    places,
    personal,
    notPaid: openWhere((_, isPaid) => !isPaid),
    convert,
  };
}

function placeFigures(
  facts: YearFacts,
  source: FactPlace | null,
  open: FactSeries[],
  convert: Figures["convert"],
): PlaceFigures {
  const id = source?.id ?? null;
  const rows = facts.data.months.filter((row) => row.place === id);
  const counted = rows.filter((row) => row.own || row.whole || row.income);
  const waiting = rows.filter((row) => row.waiting);
  const used = new Set(counted.map((row) => row.currency));
  // One currency stays as it is. Several become the place's own.
  const currency = used.size === 1 ? [...used][0]! : (source?.currency ?? facts.currency);

  const byMonth = (pick: (row: FactMonth) => Cents): Cents[] =>
    MONTHS.map((month) =>
      sum(
        rows
          .filter((row) => row.month === month)
          .map((row) => convert(pick(row), row.currency, currency) ?? 0),
      )
    );

  const own = byMonth((row) => row.own);
  const whole = byMonth((row) => row.whole);
  const openSpending = MONTHS.map((month) =>
    sum(
      open
        .filter((series) => series.type !== "income")
        .map((series) =>
          series.dates.filter((day) => monthOf(day) === month).length *
          (convert(series.cents, series.currency, currency) ?? 0)
        ),
    )
  );
  const expenses = sum(rows.map((row) => row.expenses));
  const split = sum(rows.map((row) => row.split));
  const isWhole = source?.kind === "shared" && source.others.length > 0 &&
    source.whole_is_known === true && expenses > 0 && split === 0;
  const hasRate = (other: string) => convert(0, other, currency) !== null;
  const recorded = [...used, ...[...waiting, ...open].map((row) => row.currency)];

  return {
    id: id ?? PERSONAL,
    source,
    currency,
    // Amounts without a rate are left out, not converted.
    isAbout: [...used].some((other) => other !== currency && hasRate(other)),
    own,
    whole,
    income: byMonth((row) => row.income),
    waiting: byMonth((row) => row.waiting),
    active: MONTHS.filter((month) =>
      rows.some((row) => row.month === month && (row.expenses > 0 || row.own_entries > 0))
    ),
    expenses,
    ownExpenses: sum(
      facts.data.categories.filter((row) => row.place === id).map((row) => row.expenses),
    ),
    split,
    isWhole,
    ownCategories: categoriesOf(facts, id, currency, "own", convert),
    wholeCategories: categoriesOf(facts, id, currency, "whole", convert),
    open,
    openSpending,
    hasOpenIncome: open.some((series) => series.type === "income"),
    isSpendingComplete: isLittle(sum(openSpending), sum(isWhole ? whole : own)),
    withoutRate: [...new Set(recorded)].filter((other) => !hasRate(other)).sort(),
    pairs: facts.data.pairs.filter((pair) => pair.place === id),
  };
}

const isMuch = (extra: Cents, spent: Cents): boolean =>
  extra > (Math.max(0, spent) + extra) * OPEN_SHARE;

export const isLittle = (extra: Cents, spent: Cents): boolean =>
  extra <= (Math.max(0, spent) + extra) * NEGLIGIBLE_SHARE;

function categoriesOf(
  facts: YearFacts,
  place: string | null,
  currency: string,
  part: "own" | "whole",
  convert: Figures["convert"],
): CategoryYear[] {
  const found = new Map<CategoryName, CategoryYear>();
  for (const row of facts.data.categories) {
    if (row.place !== place) continue;
    const cents = convert(row[part], row.currency, currency);
    if (!cents) continue;
    const category = groupOf(row.category);
    const entry = found.get(category) ??
      { category, stored: [], months: MONTHS.map(() => 0), total: 0, expenses: 0 };
    if (!entry.stored.includes(row.category)) entry.stored.push(row.category);
    entry.months[row.month]! += cents;
    entry.total += cents;
    entry.expenses += row.expenses;
    found.set(category, entry);
  }
  return [...found.values()].sort(
    (a, b) => b.total - a.total || a.category.localeCompare(b.category),
  );
}

/** The most days in a row without an entry, of those within the year. */
function longestGap(days: number[], from: Day, until: Day, year: number): number {
  const first = from < dayOf(year, 0, 1) ? 1 : dayOfYear(from);
  const last = dayOfYear(until);
  const inside = days.filter((day) => day >= first && day <= last).sort((a, b) => a - b);
  let gap = 0;
  let previous = first - 1;
  for (const day of [...inside, last + 1]) {
    gap = Math.max(gap, day - previous - 1);
    previous = day;
  }
  return gap;
}

/** Personal or a Space, as the story names it. */
export function placeOf(place: PlaceFigures): Place {
  const { id, source, currency, isAbout, withoutRate } = place;
  return {
    id,
    kind: source?.kind ?? "personal",
    name: source?.name ?? "",
    others: source?.others ?? [],
    currency,
    isAbout,
    withoutRate,
    income: sum(place.income),
    balance: balanceOf(place),
  };
}

export interface PocketYear {
  id: string;
  name: string;
  currency: string;
  categories: string[];
  /**
   * Finished months with a limit and enough records: a month in which nothing
   * was written down, or a planned payment nobody confirmed, stays within every
   * limit.
   */
  months: { month: Month; base: Cents; available: Cents; spent: Cents }[];
  /** The last finished month, whether it is one of `months` or not. */
  last: Month;
}

/**
 * The Pockets of a place. A Pocket that was made anew with the same name goes
 * on as the same one.
 */
export function pocketsOf(figures: Figures, place: PlaceFigures): PocketYear[] {
  const { facts, until, isRecorded } = figures;
  const found: PocketYear[] = [];
  for (const pocket of facts.data.pockets) {
    if ((pocket.place ?? PERSONAL) !== place.id) continue;
    const finished = pocket.months.filter((m) => m.until <= until);
    const last = Math.max(...finished.map((m) => m.month));
    const openDays = place.open
      .filter((series) => series.type !== "income" && pocket.categories.includes(series.category))
      .flatMap((series) => series.dates);
    const months = finished
      .filter((m) => m.base > 0 && m.is_known && isRecorded(place, m.from, m.until))
      .filter((m) =>
        m.spent > m.available || !openDays.some((day) => day >= m.from && day <= m.until)
      )
      .map(({ month, base, available, spent }) => ({ month, base, available, spent }));
    if (!months.length) continue;
    const same = found.find((other) =>
      other.currency === pocket.currency &&
      other.name.toLowerCase() === pocket.name.toLowerCase() &&
      !other.months.some((m) => months.some((n) => n.month === m.month))
    );
    if (same) {
      const isLater = months.at(-1)!.month > same.months.at(-1)!.month;
      if (isLater) {
        Object.assign(same, {
          id: pocket.id,
          name: pocket.name,
          categories: pocket.categories,
          last,
        });
      }
      same.months = [...same.months, ...months].sort((a, b) => a.month - b.month);
    } else {
      found.push({
        id: pocket.id,
        name: pocket.name,
        currency: pocket.currency,
        categories: pocket.categories,
        months,
        last,
      });
    }
  }
  return found;
}

/**
 * Who paid what for whom. Null when this year does not explain it, or when some
 * of it is in another currency than the Space is told in.
 */
export function balanceOf({ source, currency, pairs }: PlaceFigures): Place["balance"] {
  if (source?.kind !== "shared" || !pairs.length) return null;
  if (pairs.some((pair) => !pair.is_explained || pair.currency !== currency)) return null;
  const total = (pick: (pair: FactPair) => Cents) => sum(pairs.map(pick));
  // Not one against the other: Alex may still owe the user, and the user Bo.
  const open = pairs.map(openWith);
  return {
    other: pairs.length === 1 ? pairs[0]!.name : null,
    forOthers: total((pair) => pair.for_other),
    forYou: total((pair) => pair.for_you),
    othersPaidBack: total((pair) => pair.other_paid_back),
    youPaidBack: total((pair) => pair.you_paid_back),
    opening: total((pair) => pair.opening),
    toYou: sum(open.filter((cents) => cents > 0)),
    toPay: -sum(open.filter((cents) => cents < 0)),
  };
}

/** Comes back to the user (positive) or is still theirs to pay. */
export const openWith = (pair: FactPair): Cents =>
  pair.opening + pair.for_other - pair.for_you - pair.other_paid_back + pair.you_paid_back;
