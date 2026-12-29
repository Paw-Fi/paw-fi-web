// The Year in Review report as the server makes it and the apps show it.
// No sentences: keys, dates and integer cents. The apps write the text in the
// user's language.
//
// moneko-desktop/src/features/year-review/domain/report.ts is a copy of this
// file; tests/year-in-review-contract.test.mjs compares the two.

/** Raise it when stored reports should be made again. */
export const REPORT_VERSION = 1;

/** Integer cents. The currency is the one of the scene or place around it. */
export type Cents = number;

/** 0 is January. */
export type Month = number;

/** "personal", or the id of a Space. */
export type PlaceId = string;

/** A day as "2026-03-01". */
export type Day = string;

/**
 * A category as it is stored, or one of two groups: "eating out" is
 * restaurants, cafés and takeaway together, "everything else" is what did not
 * fit in the list.
 */
export type CategoryName = string;
export const EATING_OUT = "eating out";
export const EVERYTHING_ELSE = "everything else";

/** Why a month is not compared with others. */
export type MonthState =
  | "complete"
  /** Not over yet when the report was made. */
  | "unfinished"
  /** The user was not there yet for all of it. */
  | "joined"
  /** More than ten days in a row without any entry. */
  | "gap"
  /** Planned payments nobody confirmed, more than a tenth of the month. */
  | "open"
  /** Bank payments that wait for an answer, or a bank that stopped sending. */
  | "bank";

interface SceneBase {
  place: PlaceId | null;
  currency: string;
  /** Something was converted: the amounts are approximate. */
  isAbout: boolean;
}

export interface PocketRef {
  id: string;
  name: string;
}

export interface PocketMonth {
  month: Month;
  spent: Cents;
  /** With what was carried over. */
  limit: Cents;
}

export interface PlanHeldScene extends SceneBase {
  kind: "plan_held";
  pocket: PocketRef;
  /** Finished months with a limit and enough records. */
  months: PocketMonth[];
  kept: number;
  /** Limits minus spending. Null when carrying over makes it meaningless. */
  under: Cents | null;
  /** The first day of the user's months. 1 for calendar months. */
  monthStartDay: number;
}

/** One planned payment and the days nobody confirmed. */
export interface OpenSeries {
  id: string;
  place: PlaceId;
  /** As the user wrote it. Null: only the category says what it is. */
  title: string | null;
  category: CategoryName;
  isIncome: boolean;
  currency: string;
  cents: Cents;
  dates: Day[];
}

export interface MissingPaymentsScene extends SceneBase {
  kind: "missing_payments";
  /** What is asked. Once it is answered: the payments that were added. */
  series: OpenSeries[];
  /** Once it is answered: the payments the user did not make. */
  notPaid: OpenSeries[];
}

export interface OneOff {
  month: Month;
  title: string;
  category: CategoryName;
  cents: Cents;
}

export interface NormalMonthScene extends SceneBase {
  kind: "normal_month";
  /** Complete months only. */
  months: { month: Month; spent: Cents; oneOff: Cents }[];
  oneOffs: OneOff[];
  normal: Cents;
  /** No month was further away from `normal` than this. */
  spread: Cents;
  /** At least half of the months lie between these two. */
  low: Cents;
  high: Cents;
  isSteady: boolean;
}

export interface CashFlowScene extends SceneBase {
  kind: "cash_flow";
  /** Complete months with recorded income. */
  months: { month: Month; income: Cents; spent: Cents }[];
  positive: number;
  income: Cents;
  spent: Cents;
  /** What one coin in the picture stands for. */
  coin: Cents;
}

export interface ChangeScene extends SceneBase {
  kind: "change";
  category: CategoryName;
  /** Complete months only. */
  months: { month: Month; spent: Cents }[];
  /** The first month of the new level. */
  since: Month;
  before: Cents;
  after: Cents;
}

export interface EverythingScene extends SceneBase {
  kind: "everything";
  total: Cents;
  places: { place: PlaceId; cents: Cents; months: Month[] }[];
  /** Shared Spaces where nothing is split. Nobody's own part is known there. */
  leftOut: PlaceId[];
  /** Planned payments nobody confirmed, so they are not in the total. */
  missing: OpenSeries[];
}

export interface SharedBalanceScene extends SceneBase {
  kind: "shared_balance";
  other: string;
  /** The other one's part of what the user paid. */
  forOther: Cents;
  /** The user's part of what the other one paid. */
  forYou: Cents;
  /** By whoever owed. */
  paidBack: Cents;
  /** Still open at the end of the year. */
  open: Cents;
  owes: "you" | "other";
  /**
   * The user's part of everything spent there. Null: something is in another
   * currency.
   */
  share: Cents | null;
  /** What everyone spent together. Null as well when the user cannot know it. */
  whole: Cents | null;
  /** Planned payments nobody confirmed, so they are in no figure. */
  missing: OpenSeries[];
}

/** What a Space cost, when its records say nothing stronger. */
export interface SpaceCostScene extends SceneBase {
  kind: "space_cost";
  /**
   * The user's part. Null: nothing is split there, so it is not known. It can
   * be nothing, or less than that after refunds.
   */
  share: Cents | null;
  /** What everyone spent together. Null when the user cannot know it. */
  whole: Cents | null;
  /** Without any split the user's part is what they added themselves. */
  isSplit: boolean;
  /** Set when everyone has the same part. */
  people: number | null;
  /** Comes back to the user (positive) or is still theirs to pay. */
  open: Cents | null;
  expenses: number;
  joinedOn: Day | null;
  /** Set where all of it is the user's own. Then the income is known as well. */
  alone: {
    months: { month: Month; income: Cents; spent: Cents }[];
    largest: { category: CategoryName; cents: Cents } | null;
  } | null;
  /** Planned payments nobody confirmed, so they are not in the amount. */
  missing: OpenSeries[];
}

export interface PrivateKeptScene extends SceneBase {
  kind: "private_kept";
  months: { month: Month; income: Cents; spent: Cents }[];
  income: Cents;
  /** Less than nothing when more was refunded than spent. */
  costs: Cents;
  kept: Cents;
  /** Of ten equal parts of the income, how many stayed. Ten: without any costs. */
  keptOfTen: number;
  largest: { category: CategoryName; cents: Cents } | null;
  /** Only without any costs: planned payments nobody confirmed. */
  missing: OpenSeries[];
}

export interface TopCategoryScene extends SceneBase {
  kind: "top_category";
  /** Largest first. The coins add up to ten. */
  categories: { category: CategoryName; cents: Cents; coins: number }[];
  total: Cents;
  expenses: number;
  /** Everything in the Space, not only the user's part. */
  isWhole: boolean;
  /** Only the user's part of a Space where others have theirs. */
  isShare: boolean;
  /** Set when the user joined during the year. */
  joinedOn: Day | null;
}

export interface FirstMonthsScene extends SceneBase {
  kind: "first_months";
  joinedOn: Day | null;
  months: { month: Month; spent: Cents; isComplete: boolean }[];
  low: Cents;
  high: Cents;
}

export interface RevisitPocketScene extends SceneBase {
  kind: "revisit_pocket";
  pocket: PocketRef;
  months: PocketMonth[];
  /** The limit it has today. */
  limit: Cents;
  typical: Cents;
  suggested: Cents;
  /** Of the months it ran over, how many the suggestion would have covered. */
  covered: number;
  /** The months it ran over. */
  over: Month[];
  /** Set when it ran over in every month from there on. */
  since: Month | null;
}

export interface FirstPocketScene extends SceneBase {
  kind: "first_pocket";
  category: CategoryName;
  /** What the new Pocket counts, as stored. */
  categories: CategoryName[];
  months: { month: Month; spent: Cents }[];
  suggested: Cents;
}

/** The last scene for someone whose Pockets need nothing. */
export interface PocketsReadyScene extends SceneBase {
  kind: "pockets_ready";
  pockets: (PocketRef & { limit: Cents })[];
}

export type Scene =
  | PlanHeldScene
  | MissingPaymentsScene
  | NormalMonthScene
  | CashFlowScene
  | ChangeScene
  | EverythingScene
  | SharedBalanceScene
  | SpaceCostScene
  | PrivateKeptScene
  | TopCategoryScene
  | FirstMonthsScene
  | RevisitPocketScene
  | FirstPocketScene
  | PocketsReadyScene;

/** Personal or one Space. */
export interface Place {
  id: PlaceId;
  kind: "personal" | "shared" | "private";
  /** Empty for Personal: the apps name it. */
  name: string;
  /** Everyone else in it. Null: a member without a name. */
  others: (string | null)[];
  currency: string;
  /** Something was converted, so `income` is approximate. */
  isAbout: boolean;
  /** Currencies without a rate. What is in them is in no figure. */
  withoutRate: string[];
  /** What the user recorded there as income. */
  income: Cents;
  /**
   * Shared Spaces: who paid what for whom, until the end of the year. Null
   * when this year alone does not explain it.
   */
  balance: {
    /** The other person. Null when there are several, or without a name. */
    other: string | null;
    forOthers: Cents;
    forYou: Cents;
    othersPaidBack: Cents;
    youPaidBack: Cents;
    /** From before this year. */
    opening: Cents;
    /** Still to come back to the user at the end of the year. */
    toYou: Cents;
    /** Still theirs to pay. With several others there can be both. */
    toPay: Cents;
  } | null;
}

export interface YearReport {
  version: number;
  year: number;
  /** Categories the user made. They are shown as they are, not translated. */
  ownCategories: CategoryName[];
  /** Personal, month by month. January first. */
  monthStates: MonthState[];
  /** Every place a scene can be about. */
  places: Place[];
  /** The story, in this order. It is all there is to see. */
  scenes: Scene[];
}

export type ActionKind = "confirm_payments" | "raise_pocket" | "create_pocket";

/** What the user did with one tap and can still undo. */
export interface DoneAction {
  id: string;
  kind: ActionKind;
  /** Payments that were added. */
  count: number;
  /** The limit the Pocket has since then. */
  limit: Cents | null;
  /** The month's whole budget, when it had to grow for that. */
  total: Cents | null;
}

/** The answer of the `year-review` function. */
export type YearReviewAnswer =
  | { state: "ready"; report: YearReport; actions: DoneAction[] }
  /** Too little was recorded in that year. */
  | { state: "empty" }
  /** The year is not over, or there are no reports for it yet. */
  | { state: "not_yet" };

/** Planned payments the user did not make: `{ "<series id>": [days] }`. */
export type DaysBySeries = Record<string, Day[]>;
