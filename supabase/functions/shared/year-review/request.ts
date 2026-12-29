// What the apps may ask of the `year-review` function. Everything else is
// refused before the database is asked.
import { isUuid } from "../edge-error-request-scope.ts";
import type { Cents, Day, DaysBySeries } from "./report.ts";

export type YearReviewEvent =
  | "opened"
  | "completed"
  | "followed"
  | "dismissed";

export type YearReviewRequest =
  & { year: number }
  & (
    | { action: "read" }
    /** A new report if something in that year has changed since, else null. */
    | { action: "refresh" }
    /** A new report in any case. */
    | { action: "update" }
    | { action: "mark"; event: YearReviewEvent; source: string | null }
    | { action: "confirm_payments"; paid: DaysBySeries; notPaid: DaysBySeries }
    | { action: "raise_pocket"; limit: Cents }
    | {
      action: "create_pocket";
      limit: Cents;
      name: string;
      icon: string | null;
      color: string | null;
    }
    | { action: "undo"; actionId: string }
    /** On Dev: see one's own review before everyone else, or get the email. */
    | { action: "test"; step: "on" | "off" | "email"; language: string | null }
  );

const EVENTS = new Set<unknown>([
  "opened",
  "completed",
  "followed",
  "dismissed",
]);
const SOURCES = new Set<unknown>(["email", "home", "insights", "settings", "link"]);
/** One tap confirms at most this many payments. */
const MOST_DAYS = 200;

/** Null: not a valid request. */
export function yearReviewRequest(input: unknown): YearReviewRequest | null {
  if (!isRecord(input)) return null;
  const { action, year } = input;
  if (typeof year !== "number" || !Number.isInteger(year) || year < 2020 || year > 2200) {
    return null;
  }
  switch (action) {
    case "read":
    case "refresh":
    case "update":
      return { action, year };
    case "mark": {
      if (!EVENTS.has(input.event)) return null;
      return {
        action,
        year,
        event: input.event as YearReviewEvent,
        source: SOURCES.has(input.source) ? input.source as string : null,
      };
    }
    case "confirm_payments": {
      const paid = daysBySeries(input.paid);
      const notPaid = daysBySeries(input.notPaid ?? {});
      if (!paid || !notPaid || !daysIn(paid) && !daysIn(notPaid)) return null;
      return { action, year, paid, notPaid };
    }
    case "raise_pocket":
      return isAmount(input.limit) ? { action, year, limit: input.limit } : null;
    case "create_pocket": {
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!isAmount(input.limit) || !name || name.length > 80) return null;
      return {
        action,
        year,
        limit: input.limit,
        name,
        icon: shortText(input.icon),
        color: shortText(input.color),
      };
    }
    case "undo":
      return isUuid(input.actionId) ? { action, year, actionId: input.actionId } : null;
    case "test":
      return input.step === "on" || input.step === "off" || input.step === "email"
        ? { action, year, step: input.step, language: shortText(input.language) }
        : null;
    default:
      return null;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isAmount = (value: unknown): value is Cents =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const shortText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() && value.length <= 40 ? value.trim() : null;

function isDay(value: unknown): value is Day {
  if (typeof value !== "string" || value.length !== 10) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

function daysBySeries(value: unknown): DaysBySeries | null {
  if (!isRecord(value)) return null;
  const isValid = Object.entries(value)
    .every(([id, days]) => isUuid(id) && Array.isArray(days) && days.every(isDay));
  if (!isValid) return null;
  const days = value as DaysBySeries;
  return daysIn(days) <= MOST_DAYS ? days : null;
}

const daysIn = (days: DaysBySeries): number => Object.values(days).flat().length;
