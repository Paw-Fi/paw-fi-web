// What year_review_facts_v1 returns (20261231100000_year_in_review.sql).
// Integer cents in the currency they were recorded in; month 0 is January;
// place null is Personal.
import type { Cents, Day, DaysBySeries, Month } from "./report.ts";

export interface FactPlace {
  id: string;
  kind: "shared" | "private";
  name: string;
  currency: string;
  joined_on: Day | null;
  /** When it was made, or when the user joined it. */
  began_on: Day | null;
  others: (string | null)[];
  /** Shared Spaces: false when a total for everyone cannot be given. */
  whole_is_known?: boolean;
}

export interface FactMonth {
  place: string | null;
  month: Month;
  currency: string;
  /** The user's own part. */
  own: Cents;
  /** Everything the user can see. */
  whole: Cents;
  income: Cents;
  /** Bank payments that wait for an answer. They count as nothing yet. */
  waiting: Cents;
  expenses: number;
  split: number;
  unsplit_by_others: number;
  own_entries: number;
}

export interface FactCategory {
  place: string | null;
  category: string;
  month: Month;
  currency: string;
  own: Cents;
  whole: Cents;
  expenses: number;
}

export interface FactPurchase {
  month: Month;
  date: Day;
  currency: string;
  cents: Cents;
  title: string;
  category: string;
  /** Other purchases from the same place, from a year before until the year's end. */
  again: number;
  refunds: number;
}

export interface FactSeries {
  place: string | null;
  id: string;
  title: string | null;
  category: string;
  type: string;
  currency: string;
  cents: Cents;
  dates: Day[];
  /** False: these days are no longer in the plan, so the app refuses them. */
  can_confirm: boolean;
}

export interface FactPocket {
  place: string | null;
  id: string;
  name: string;
  currency: string;
  categories: string[];
  months: {
    month: Month;
    from: Day;
    until: Day;
    base: Cents;
    available: Cents;
    spent: Cents;
    is_known: boolean;
  }[];
}

export interface FactPocketToday {
  id: string;
  currency: string;
  name: string;
  base: Cents;
}

export interface FactPair {
  place: string;
  currency: string;
  name: string | null;
  is_member: boolean;
  for_other: Cents;
  for_you: Cents;
  other_paid_back: Cents;
  you_paid_back: Cents;
  /** Open when the year began. Positive: the other person owed the user. */
  opening: Cents;
  is_explained: boolean;
}

export interface YearFacts {
  version: number;
  year: number;
  today: Day;
  joined_on: Day | null;
  currency: string;
  language: string | null;
  month_start_day: number;
  /** Categories the user made, in lower case. */
  own_categories: string[];
  places: FactPlace[];
  /** Changes with what the user may see: Spaces, their members, hidden expenses. */
  places_key: string;
  /** When the user last deleted all their data. */
  reset_at: string | null;
  /** Units of the report's currency for one unit. Null: no rate is stored. */
  rates: Record<string, { rate: number; on: Day } | null>;
  now: {
    pockets: FactPocketToday[];
    bank_gap_from: Day | null;
  };
  /** What the user did in this review with one tap and has not taken back. */
  done: {
    payments: FactSeries[];
    raised: { id: string; currency: string; before: Cents; after: Cents } | null;
    created: { id: string; currency: string } | null;
  };
  /** Planned payments the user said they did not make. */
  not_paid: DaysBySeries;
  /** When the database read all of this. */
  read_at: string;
  /** Of `data` and `not_paid`. */
  digest: string;
  data: {
    months: FactMonth[];
    categories: FactCategory[];
    largest: FactPurchase[];
    /** Days of the year (1 to 366) with an entry by the user, in any place. */
    entry_days: number[];
    open: FactSeries[];
    pockets: FactPocket[];
    pairs: FactPair[];
  };
}
