// The scenes of the story. Each function returns null when the records do not
// support the claim; the scene is then left out. Nothing here guesses a reason
// for what someone spent.
import type { FactPocketToday, FactSeries, YearFacts } from "./facts.ts";
import { mean, median, middleOf, niceStep, quantile, roundUpTo, shareOut, sum } from "./maths.ts";
import {
  balanceOf,
  type CategoryYear,
  dayOf,
  EATING_OUT_TODAY,
  type Figures,
  isLittle,
  openWith,
  PERSONAL,
  type PlaceFigures,
  pocketsOf,
  type PocketYear,
  UNNAMED_CATEGORIES,
} from "./places.ts";
import {
  type CashFlowScene,
  type Cents,
  type ChangeScene,
  EATING_OUT,
  EVERYTHING_ELSE,
  type EverythingScene,
  type FirstMonthsScene,
  type FirstPocketScene,
  type MissingPaymentsScene,
  type Month,
  type NormalMonthScene,
  type OpenSeries,
  type PlaceId,
  type PlanHeldScene,
  type PocketMonth,
  type PocketsReadyScene,
  type PrivateKeptScene,
  type RevisitPocketScene,
  type SharedBalanceScene,
  type SpaceCostScene,
  type TopCategoryScene,
} from "./report.ts";

/** Fewer finished months than this say nothing about a year. */
const ENOUGH_MONTHS = 6;
/** Fewer expenses than this say nothing about where money goes. */
const ENOUGH_EXPENSES = 10;
/** One tap confirms at most this many payments. */
const MOST_PAYMENTS = 200;

/** Money that only moved, or that a limit cannot change. */
const NOT_A_HABIT = new Set([
  ...UNNAMED_CATEGORIES,
  "savings",
  "investments",
  "transfers",
]);
const FIXED_COSTS = new Set([
  "rent",
  "mortgage",
  "insurance",
  "health insurance",
  "life insurance",
  "home insurance",
  "renters insurance",
  "car insurance",
  "travel insurance",
  "pet insurance",
  "utilities",
  "electricity",
  "water",
  "heating & gas",
  "internet",
  "internet & phone",
  "phone bill",
  "debt payments",
  "loan payments",
  "taxes",
  "taxes and fees",
  "fees & charges",
  "bank fees",
  "fines",
  "education",
  "childcare",
]);

const about = ({ currency, isAbout }: PlaceFigures) => ({ currency, isAbout });

const isConverted = ({ withoutRate }: PlaceFigures): boolean => withoutRate.length === 0;

/** Whether a claim about everything spent in this place can be true. */
const isWholeYearKnown = (place: PlaceFigures): boolean =>
  place.isSpendingComplete && isConverted(place);

/** Categories with planned payments nobody confirmed: their months are too low. */
const openCategories = (place: PlaceFigures): Set<string> =>
  new Set(place.open.filter((s) => s.type !== "income").map((s) => s.category));

// ---------------------------------------------------------- Personal or Space

const limitsOf = (pocket: PocketYear): PocketMonth[] =>
  pocket.months.map(({ month, spent, available }) => ({ month, spent, limit: available }));

/** The same bill every month fits any limit. Keeping to that is no news. */
const isSameEveryMonth = ({ months }: PocketYear): boolean => {
  const spent = months.map((m) => m.spent).filter((cents) => cents > 0);
  return Math.max(...spent) - Math.min(...spent) <= Math.max(...spent) * 0.02;
};

const hasOnlyFixedCosts = (pocket: PocketYear): boolean =>
  pocket.categories.every((category) => FIXED_COSTS.has(category));

/** The Pocket that held best, of those that were really used. */
export function planHeld(figures: Figures, place: PlaceFigures): PlanHeldScene | null {
  // What others only share as balances counts in these Pockets. Month by month
  // their amounts could be worked out.
  if (place.source?.whole_is_known === false) return null;
  const [best] = pocketsOf(figures, place)
    .flatMap((pocket) => {
      const { months } = pocket;
      const kept = months.filter((m) => m.spent <= m.available).length;
      const used = months.filter((m) => m.spent > 0).length;
      if (months.length < ENOUGH_MONTHS || kept / months.length < 0.7 || used < months.length / 2) {
        return [];
      }
      if (isSameEveryMonth(pocket)) return [];
      const spent = sum(months.map((m) => m.spent));
      const limit = sum(months.map((m) => m.base));
      return [{
        pocket,
        kept,
        spent,
        isFixed: hasOnlyFixedCosts(pocket),
        score: (kept / months.length) * Math.min(1, 0.2 + spent / limit),
      }];
    })
    .sort((a, b) =>
      Number(a.isFixed) - Number(b.isFixed) || b.score - a.score || b.spent - a.spent
    );
  if (!best) return null;

  const { pocket, kept, spent } = best;
  const carriesOver = pocket.months.some((m) => m.available !== m.base);
  const under = sum(pocket.months.map((m) => m.base)) - spent;
  return {
    kind: "plan_held",
    place: place.id,
    currency: pocket.currency,
    isAbout: false,
    pocket: { id: pocket.id, name: pocket.name },
    months: limitsOf(pocket),
    kept,
    under: carriesOver || under <= 0 ? null : under,
    monthStartDay: figures.facts.month_start_day,
  };
}

/** Where the money went, as ten coins. */
export function topCategory(figures: Figures, place: PlaceFigures): TopCategoryScene | null {
  const { isWhole } = place;
  const expenses = isWhole ? place.expenses : place.ownExpenses;
  if (!isWholeYearKnown(place) || expenses < ENOUGH_EXPENSES) return null;
  const all = isWhole ? place.wholeCategories : place.ownCategories;
  const total = sum(isWhole ? place.whole : place.own);
  const named = all.filter((c) => c.total > 0 && !UNNAMED_CATEGORIES.has(c.category));
  if (named.length < 2 || total <= 0) return null;

  // Four parts at most. What is left over has a name when it is one category.
  const isAll = sum(named.slice(0, 4).map((c) => c.total)) === total;
  const shown = named.slice(0, isAll ? 4 : 3)
    .map((c) => ({ category: c.category, cents: c.total }));
  const rest = total - sum(shown.map((c) => c.cents));
  if (rest < 0) return null;
  const parts = rest > 0 ? [...shown, { category: EVERYTHING_ELSE, cents: rest }] : shown;
  const coins = shareOut(parts.map((c) => c.cents), 10);
  // Hardly anything stands out, or there is hardly anything else.
  if (coins[0]! < 2 || coins[0]! > 9) return null;
  return {
    kind: "top_category",
    place: place.id,
    ...about(place),
    categories: parts.map((c, i) => ({ ...c, coins: coins[i]! })),
    total,
    expenses,
    isWhole,
    isShare: place.source?.kind === "shared" && !isWhole && !isAlone(place),
    joinedOn: place.source ? null : figures.joinedOn,
  };
}

// ------------------------------------------------------------------ Personal

const openSeries = (series: FactSeries, place: PlaceId): OpenSeries => ({
  id: series.id,
  place,
  title: series.title,
  category: series.category,
  isIncome: series.type === "income",
  currency: series.currency,
  cents: series.cents,
  dates: series.dates,
});

/** Planned payments in Personal and private Spaces, the largest first. */
function askable({ facts, places, convert }: Figures): OpenSeries[] {
  let left = MOST_PAYMENTS;
  return places
    // Confirming in a shared Space would create debts between its members.
    .filter((place) => place.source?.kind !== "shared")
    .flatMap((place) =>
      place.open.filter((series) => series.can_confirm).map((series) => ({ place, series }))
    )
    .map(({ place, series }) => ({
      weight: (convert(series.cents, series.currency, facts.currency) ?? series.cents) *
        series.dates.length,
      open: openSeries(series, place.id),
    }))
    .sort((a, b) => b.weight - a.weight || a.open.id.localeCompare(b.open.id))
    .flatMap(({ open }) => {
      if (open.dates.length > left) return [];
      left -= open.dates.length;
      return [open];
    });
}

/** The question, or what became of it once the user has answered. */
export function missingPayments(figures: Figures): MissingPaymentsScene | null {
  const inTheirPlace = (series: FactSeries) => openSeries(series, series.place ?? PERSONAL);
  const added = figures.facts.done.payments.map(inTheirPlace);
  const notPaid = figures.notPaid.map(inTheirPlace);
  const matters = figures.monthStates.includes("open") ||
    figures.places.some((place) =>
      place.source?.kind !== "shared" && (!place.isSpendingComplete || place.hasOpenIncome)
    );
  const series = added.length || notPaid.length ? added : matters ? askable(figures) : [];
  const all = [...series, ...notPaid];
  if (!all.length) return null;
  return {
    kind: "missing_payments",
    place: all.every((s) => s.place === all[0]!.place) ? all[0]!.place : null,
    currency: figures.facts.currency,
    isAbout: false,
    series,
    notPaid,
  };
}

export function normalMonth(figures: Figures): NormalMonthScene | null {
  const { personal, completeMonths, facts, convert } = figures;
  if (!isWholeYearKnown(personal) || completeMonths.length < ENOUGH_MONTHS) return null;
  const rough = median(completeMonths.map((month) => personal.own[month]!));
  if (rough <= 0) return null;

  const large = facts.data.largest
    .flatMap((purchase) => {
      const cents = convert(purchase.cents, purchase.currency, personal.currency);
      const isOneOff = cents !== null && cents > rough * 0.15 && purchase.again === 0 &&
        purchase.refunds === 0 && completeMonths.includes(purchase.month);
      return isOneOff
        ? [{ month: purchase.month, title: purchase.title, category: purchase.category, cents }]
        : [];
    })
    .sort((a, b) => a.month - b.month || b.cents - a.cents);
  // Five large purchases are not an exception any more.
  const oneOffs = large.length <= 4 ? large : [];

  const months = completeMonths.map((month) => ({
    month,
    spent: personal.own[month]!,
    oneOff: sum(oneOffs.filter((o) => o.month === month).map((o) => o.cents)),
  }));
  const without = months.map((m) => m.spent - m.oneOff);
  const normal = Math.round(median(without));
  if (normal <= 0) return null;
  const spread = Math.max(...without.map((cents) => Math.abs(cents - normal)));
  return {
    kind: "normal_month",
    place: PERSONAL,
    ...about(personal),
    months,
    oneOffs,
    normal,
    spread,
    ...middleOf(without),
    isSteady: spread <= normal * 0.35,
  };
}

export function cashFlow({ personal, completeMonths }: Figures): CashFlowScene | null {
  if (!isWholeYearKnown(personal) || personal.hasOpenIncome) return null;
  const months = completeMonths
    .map((month) => ({ month, income: personal.income[month]!, spent: personal.own[month]! }))
    .filter((m) => m.income > 0);
  if (months.length < ENOUGH_MONTHS) return null;
  const income = sum(months.map((m) => m.income));
  const spent = sum(months.map((m) => m.spent));
  const left = months.map((m) => m.income - m.spent);
  const positive = left.filter((cents) => cents > 0).length;
  // Less income than spending usually means that income is not recorded.
  if (positive * 2 < months.length || income <= spent) return null;
  return {
    kind: "cash_flow",
    place: PERSONAL,
    ...about(personal),
    months,
    positive,
    income,
    spent,
    coin: niceStep(Math.max(...left) / 8),
  };
}

/** One category that moved to another level and stayed there for months. */
export function change(figures: Figures): ChangeScene | null {
  const { personal, recordedMonths } = figures;
  if (recordedMonths.length < 8 || !isConverted(personal)) return null;
  const open = openCategories(personal);
  const typical = median(recordedMonths.map((month) => personal.own[month]!));

  const changes = personal.ownCategories
    .filter((c) => !NOT_A_HABIT.has(c.category) && !c.stored.some((key) => open.has(key)))
    .flatMap((category) => {
      const amounts = recordedMonths.map((month) => category.months[month]!);
      return amounts.flatMap((_, split) => {
        const earlier = amounts.slice(0, split);
        const later = amounts.slice(split);
        if (earlier.length < 3 || later.length < 3) return [];
        const before = mean(earlier);
        const after = mean(later);
        const isUp = Math.min(...later) > Math.max(...earlier) && after >= before * 1.25;
        const isDown = Math.max(...later) < Math.min(...earlier) && after <= before * 0.75;
        // From nothing, or to nothing, is rather another category name.
        const isUsed = earlier.filter((cents) => cents > 0).length >= 2 &&
          later.filter((cents) => cents > 0).length >= later.length / 2;
        if (!(isUp || isDown) || !isUsed || Math.abs(after - before) < typical * 0.02) return [];
        return [{
          category,
          split,
          before,
          after,
          effect: Math.abs(after - before) * later.length,
        }];
      });
    })
    .sort((a, b) => b.effect - a.effect || a.split - b.split);
  const [found] = changes;
  if (!found) return null;
  return {
    kind: "change",
    place: PERSONAL,
    ...about(personal),
    category: found.category.category,
    months: recordedMonths.map((month) => ({ month, spent: found.category.months[month]! })),
    since: recordedMonths[found.split]!,
    before: Math.round(found.before),
    after: Math.round(found.after),
  };
}

/** Two to five finished months: enough to show, too few for a normal month. */
export function firstMonths(figures: Figures): FirstMonthsScene | null {
  const { personal, completeMonths, joinedOn, monthStates } = figures;
  if (
    !isWholeYearKnown(personal) || completeMonths.length < 2 ||
    completeMonths.length >= ENOUGH_MONTHS
  ) return null;
  const months = personal.active
    .filter((month) => monthStates[month] !== "unfinished")
    .map((month) => ({
      month,
      spent: personal.own[month]!,
      isComplete: completeMonths.includes(month),
    }));
  const complete = months.filter((m) => m.isComplete).map((m) => m.spent);
  if (complete.length < 2 || Math.min(...complete) <= 0) return null;
  return {
    kind: "first_months",
    place: PERSONAL,
    ...about(personal),
    joinedOn,
    months,
    low: Math.min(...complete),
    high: Math.max(...complete),
  };
}

// -------------------------------------------------------------------- Spaces

/** What the whole year cost. For someone with money in several places. */
export function everything({ facts, places, convert }: Figures): EverythingScene | null {
  const counted = places.filter((place) => !place.isWhole);
  const parts = counted
    // Nothing was spent in the others, whatever the currency.
    .filter((place) => sum(place.own) !== 0 || !isConverted(place))
    .map((place) => ({ place, cents: convert(sum(place.own), place.currency, facts.currency) }));
  // Without one of its parts it would be no total.
  if (parts.length < 2 || parts.some(({ place, cents }) => cents === null || !isConverted(place))) {
    return null;
  }
  const total = sum(parts.map(({ cents }) => cents!));
  if (total <= 0) return null;
  const open = sum(
    counted.map((place) => convert(sum(place.openSpending), place.currency, facts.currency) ?? 0),
  );
  return {
    kind: "everything",
    place: null,
    currency: facts.currency,
    isAbout: parts.some(({ place }) => place.isAbout || place.currency !== facts.currency),
    total,
    places: parts
      .map(({ place, cents }) => ({ place: place.id, cents: cents!, months: place.active }))
      // Personal, then the largest: a small screen sums up the last ones.
      .sort((a, b) =>
        Number(b.place === PERSONAL) - Number(a.place === PERSONAL) || b.cents - a.cents
      ),
    leftOut: places.filter((place) => place.isWhole).map((place) => place.id),
    missing: isLittle(open, total) ? [] : counted.flatMap(openSpendingIn),
  };
}

/** The strongest thing the records of a Space support. */
export function spaceScene(
  figures: Figures,
  place: PlaceFigures,
): SharedBalanceScene | SpaceCostScene | PrivateKeptScene | TopCategoryScene | null {
  const strongest = isAlone(place)
    // Where money came in, that says more than what it went to.
    ? sum(place.income) > 0 ? privateKept(place) : topCategory(figures, place)
    : place.isWhole
    ? topCategory(figures, place)
    : sharedBalance(place);
  return strongest ?? spaceCost(figures, place);
}

/** A private Space, or a shared one that nobody else has ever used. */
const isAlone = (place: PlaceFigures): boolean =>
  place.source?.kind === "private" ||
  (place.source?.others.length === 0 && place.split === 0 && wholeOf(place) === sum(place.own));

/** What everyone spent there together. Null when the user cannot know it. */
function wholeOf({ source, own, whole, isWhole }: PlaceFigures): Cents | null {
  const [all, part] = [sum(whole), sum(own)];
  const isLarger = isWhole || Math.abs(all) >= Math.abs(part);
  return source?.whole_is_known !== false && isLarger ? all : null;
}

function sharedBalance(place: PlaceFigures): SharedBalanceScene | null {
  const { source, currency, pairs } = place;
  const [pair] = pairs;
  if (!source || !pair?.name || pairs.length > 1 || source.others.length !== 1 || !pair.is_member) {
    return null;
  }
  // An older balance, or parts this year does not explain: another picture.
  if (!pair.is_explained || pair.opening !== 0 || pair.currency !== currency) return null;
  const difference = pair.for_other - pair.for_you;
  const owes = difference > 0 ? "other" : "you";
  const paidBack = owes === "other" ? pair.other_paid_back : pair.you_paid_back;
  const paidTheOtherWay = owes === "other" ? pair.you_paid_back : pair.other_paid_back;
  const open = Math.abs(difference) - paidBack;
  // Less than one whole unit is even.
  if (open < 100 || paidTheOtherWay !== 0) return null;
  const isExact = !place.isAbout && isConverted(place);
  return {
    kind: "shared_balance",
    place: place.id,
    currency,
    isAbout: false,
    other: pair.name,
    forOther: pair.for_other,
    forYou: pair.for_you,
    paidBack,
    open,
    owes,
    share: isExact ? sum(place.own) : null,
    whole: isExact ? wholeOf(place) : null,
    missing: missingIn(place),
  };
}

/** What it cost. This can be said of every Space that was used. */
function spaceCost({ facts, until }: Figures, place: PlaceFigures): SpaceCostScene | null {
  const { source, pairs } = place;
  if (!source || !(place.active.length || place.open.length)) return null;
  const share = place.isWhole ? null : sum(place.own);
  const whole = wholeOf(place);
  const people = source.others.length + 1;
  // Equal parts differ by a cent per expense at most.
  const isEqual = share !== null && share > 0 && whole !== null && people > 1 &&
    Math.abs(share * people - whole) <= place.expenses * people;

  const parts = pairs.map(openWith);
  const isClear = balanceOf(place) !== null &&
    (parts.every((cents) => cents >= 0) || parts.every((cents) => cents <= 0));
  const joinedOn = source.joined_on;
  return {
    kind: "space_cost",
    place: place.id,
    ...about(place),
    share,
    whole,
    isSplit: place.split > 0,
    people: isEqual ? people : null,
    open: isClear ? sum(parts) : null,
    expenses: whole === null ? place.ownExpenses : place.expenses,
    joinedOn: joinedOn && joinedOn > dayOf(facts.year, 0, 1) && joinedOn <= until ? joinedOn : null,
    alone: isAlone(place) ? { months: flowOf(place), largest: largestIn(place) } : null,
    missing: missingIn(place),
  };
}

const openSpendingIn = (place: PlaceFigures): OpenSeries[] =>
  place.open
    .filter((series) => series.type !== "income")
    .map((series) => openSeries(series, place.id));

/** Planned payments that would change what is said about a Space. */
function missingIn(place: PlaceFigures): OpenSeries[] {
  if (isAlone(place) && place.hasOpenIncome) {
    return place.open.map((series) => openSeries(series, place.id));
  }
  return place.isSpendingComplete ? [] : openSpendingIn(place);
}

const flowOf = (place: PlaceFigures) =>
  place.active.map((month) => ({
    month,
    income: place.income[month]!,
    spent: place.own[month]!,
  }));

/** Null when the largest part has no category. */
function largestIn({ ownCategories: [largest] }: PlaceFigures) {
  return largest && largest.total > 0 && !UNNAMED_CATEGORIES.has(largest.category)
    ? { category: largest.category, cents: largest.total }
    : null;
}

function privateKept(place: PlaceFigures): PrivateKeptScene | null {
  const income = sum(place.income);
  const costs = sum(place.own);
  const kept = income - costs;
  const missing = missingIn(place);
  if (!isConverted(place) || kept <= 0 || (costs > 0 && missing.length > 0)) return null;
  // All of it only where there were no costs at all.
  const keptOfTen = Math.min(costs > 0 ? 9 : 10, Math.round((kept / income) * 10));
  if (keptOfTen < 1) return null;
  return {
    kind: "private_kept",
    place: place.id,
    ...about(place),
    months: flowOf(place),
    income,
    costs,
    kept,
    keptOfTen,
    largest: largestIn(place),
    missing,
  };
}

// ----------------------------------------------------------- The closing step

/** A limit that would have covered these months, and how many of them. */
function limitFor(spent: Cents[], step: Cents): { suggested: Cents; covered: number } {
  const typical = median(spent);
  const highest = Math.max(...spent);
  // One extreme month should not set the limit for all the others.
  const target = highest <= typical * 1.5 ? highest : Math.max(typical, quantile(spent, 0.75));
  const suggested = roundUpTo(target, step);
  return { suggested, covered: spent.filter((cents) => cents <= suggested).length };
}

/**
 * The Personal Pockets of today, as they were before a tap in this review. So
 * the scene of that tap stays, with its Undo.
 */
function pocketsToday({ now, done }: YearFacts): FactPocketToday[] {
  const { raised, created } = done;
  return now.pockets
    .filter((pocket) => pocket.id !== created?.id)
    .map((pocket) =>
      pocket.id === raised?.id && pocket.currency === raised.currency &&
        pocket.base === raised.after
        ? { ...pocket, base: raised.before }
        : pocket
    );
}

/** The last months in a row in which it ran over, without a gap until today. */
function runOf({ months, last }: PocketYear): PocketYear["months"] {
  let first = months.length;
  while (first > 0) {
    const { month, spent, available } = months[first - 1]!;
    if (spent <= available || month !== last - (months.length - first)) break;
    first -= 1;
  }
  return months.slice(first);
}

/** The Pocket that ran over most often and is still there. */
export function revisitPocket(
  figures: Figures,
  heldPocketId: string | null,
): RevisitPocketScene | null {
  const today = pocketsToday(figures.facts);
  const [found] = pocketsOf(figures, figures.personal)
    .flatMap((pocket) => {
      const now = today.find((p) => p.id === pocket.id && p.currency === pocket.currency);
      const over = pocket.months.filter((m) => m.spent > m.available);
      const isRecent = pocket.months.slice(-6).filter((m) => m.spent > m.available).length >= 3 ||
        over.at(-1) === pocket.months.at(-1);
      if (!now || now.base <= 0 || pocket.id === heldPocketId || over.length < 3 || !isRecent) {
        return [];
      }

      const run = runOf(pocket);
      const basis = (run.length >= 3 ? run : over).map((m) => m.spent);
      const { suggested, covered } = limitFor(basis, niceStep(now.base / 20));
      // Raised in the meantime, only just passed, or so far away that a limit
      // would not help.
      if (median(basis) < now.base * 1.05 || suggested > now.base * 3) return [];
      return [{ pocket, now, over, run, basis, suggested, covered }];
    })
    .sort((a, b) =>
      b.over.length - a.over.length || b.suggested / b.now.base - a.suggested / a.now.base
    );
  if (!found) return null;
  const { pocket, now, over, run, basis, suggested, covered } = found;
  return {
    kind: "revisit_pocket",
    place: PERSONAL,
    currency: pocket.currency,
    isAbout: false,
    pocket: { id: pocket.id, name: now.name },
    months: limitsOf(pocket),
    limit: now.base,
    typical: Math.round(median(basis)),
    suggested,
    covered,
    over: (run.length >= 3 ? run : over).map((m) => m.month),
    since: run.length >= 3 ? run[0]!.month : null,
  };
}

/** For someone without Pockets: the everyday category they spend most on. */
export function firstPocket({ facts, personal, recordedMonths }: Figures): FirstPocketScene | null {
  const hasPockets = pocketsToday(facts).length > 0 ||
    facts.data.pockets.some((pocket) =>
      pocket.place === null && pocket.id !== facts.done.created?.id
    );
  const recent = recordedMonths.slice(-6);
  if (hasPockets || recent.length < 2 || !isConverted(personal)) return null;
  const open = openCategories(personal);
  const found = personal.ownCategories.find((c: CategoryYear) =>
    !NOT_A_HABIT.has(c.category) && !FIXED_COSTS.has(c.category) &&
    !c.stored.some((key) => open.has(key)) &&
    recent.every((month) => c.months[month]! > 0)
  );
  if (!found) return null;
  const months = recent.map((month) => ({ month, spent: found.months[month]! }));
  const spent = months.map((m) => m.spent);
  const { suggested } = limitFor(spent, niceStep(Math.max(...spent) / 20));
  if (suggested <= 0) return null;
  return {
    kind: "first_pocket",
    place: PERSONAL,
    ...about(personal),
    category: found.category,
    categories: found.category === EATING_OUT
      ? [...new Set([...EATING_OUT_TODAY, ...found.stored])]
      : found.stored,
    months,
    suggested,
  };
}

export function pocketsReady({ facts, personal }: Figures): PocketsReadyScene | null {
  const own = facts.now.pockets.filter((pocket) => pocket.base > 0);
  const currency = own.some((p) => p.currency === personal.currency)
    ? personal.currency
    : own[0]?.currency;
  const pockets = own.filter((pocket) => pocket.currency === currency)
    .sort((a, b) => b.base - a.base || a.name.localeCompare(b.name));
  if (!currency || !pockets.length) return null;
  return {
    kind: "pockets_ready",
    place: PERSONAL,
    currency,
    isAbout: false,
    pockets: pockets.map(({ id, name, base }) => ({ id, name, limit: base })),
  };
}

export type { Month };
