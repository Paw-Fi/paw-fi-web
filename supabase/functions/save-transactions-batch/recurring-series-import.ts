// Request contract of a file import's recurring series (owner decisions
// OD5/OD10): the planning read's request limits and the series a save names.
// The database writes a series atomically (import_recurring_series_v1,
// 20261222170000_import_recurring_series.sql).

import { sanitizeUuid } from "../shared/accounts.ts";
import { withoutSemiMonthly } from "../shared/semi-monthly-recurrence.ts";
import { normalizeBatchDateInput } from "./request-normalization.ts";

export const RECURRING_PLAN_MAX_ROWS = 5000;
export const RECURRING_SERIES_MAX_PER_REQUEST = 500;
const FREQUENCIES = new Set([
  "daily",
  "weekly",
  "biweekly",
  "monthly",
  "yearly",
]);

export interface RecurringSeriesSpec {
  seriesId: string;
  frequency: string | null;
  interval: number;
  firstDate: string;
  lastDate: string;
  existingRecurringId: string | null;
}

/** Per-row outcome of a series write, as the database reports it. */
export type RecurringRowLink =
  | "confirmed"
  | "duplicate_occurrence"
  | "plain_same_slot"
  | "plain_unscheduled"
  | "plain_future"
  | "plain_series_unavailable"
  | "linked_stored"
  | "stored_unlinked"
  | "stored_slot_taken"
  | "stored_unscheduled"
  | "stored_series_unavailable";

export interface RecurringRowResult {
  seriesId: string;
  recurringId: string | null;
  link: RecurringRowLink | "replayed";
  scheduledOccurrenceDate: string | null;
  /** The linked stored row, or the existing payment of a duplicate occurrence. */
  transactionId: string | null;
}

export interface RecurringSeriesSummary {
  seriesId: string;
  status:
    | "created"
    | "appended"
    | "attached"
    | "replayed"
    | "unavailable"
    | "failed";
  reason: string | null;
  recurringId: string | null;
  endDate: string | null;
  nextOccurrenceDate: string | null;
  counts: Record<string, number>;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && sanitizeUuid(value) !== null;
}

function calendarDate(value: unknown): string | null {
  return normalizeBatchDateInput({ value, manualImportMode: false });
}

/**
 * The series a save request names (`recurringSeries`), keyed by series id, or
 * the reason the list is refused. A file import only (manualImportMode).
 */
export function parseRecurringSeriesSpecs(
  value: unknown,
  manualImportMode: boolean,
):
  | { ok: true; specs: Map<string, RecurringSeriesSpec> }
  | { ok: false; error: string } {
  const specs = new Map<string, RecurringSeriesSpec>();
  if (value === undefined || value === null) return { ok: true, specs };
  if (!manualImportMode) {
    return {
      ok: false,
      error:
        "recurringSeries is accepted only for file imports (manualImportMode)",
    };
  }
  if (
    !Array.isArray(value) ||
    value.length > RECURRING_SERIES_MAX_PER_REQUEST
  ) {
    return {
      ok: false,
      error: `recurringSeries must be an array of at most ${RECURRING_SERIES_MAX_PER_REQUEST} series`,
    };
  }
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return {
        ok: false,
        error: "Each recurringSeries entry must be an object",
      };
    }
    const item = withoutSemiMonthly(entry as Record<string, unknown>);
    if (!isUuid(item.seriesId))
      return { ok: false, error: "recurringSeries.seriesId must be a UUID" };
    const seriesId = item.seriesId.trim().toLowerCase();
    if (specs.has(seriesId))
      return { ok: false, error: "recurringSeries.seriesId must be unique" };
    const existing = item.existingRecurringId ?? null;
    if (existing !== null && !isUuid(existing)) {
      return {
        ok: false,
        error: "recurringSeries.existingRecurringId must be a UUID or null",
      };
    }
    const firstDate = calendarDate(item.firstDate);
    const lastDate = calendarDate(item.lastDate);
    if (!firstDate || !lastDate || firstDate > lastDate) {
      return {
        ok: false,
        error:
          "recurringSeries.firstDate and lastDate must be calendar dates, first <= last",
      };
    }
    let frequency: string | null = null;
    let interval = 1;
    if (existing === null) {
      frequency =
        typeof item.frequency === "string"
          ? item.frequency.trim().toLowerCase()
          : "";
      if (!FREQUENCIES.has(frequency)) {
        return {
          ok: false,
          error:
            "recurringSeries.frequency must be daily, weekly, biweekly, monthly or yearly",
        };
      }
      const requested = item.interval ?? 1;
      if (
        typeof requested !== "number" ||
        !Number.isInteger(requested) ||
        requested < 1 ||
        requested > 366 ||
        (frequency === "biweekly" && requested !== 1)
      ) {
        return {
          ok: false,
          error:
            "recurringSeries.interval must be an integer from 1 to 366 (1 for biweekly)",
        };
      }
      interval = requested;
    }
    specs.set(seriesId, {
      seriesId,
      frequency,
      interval,
      firstDate,
      lastDate,
      existingRecurringId:
        existing === null ? null : existing.trim().toLowerCase(),
    });
  }
  return { ok: true, specs };
}

/** The series id a row names (`recurringImport.seriesId`), "" when invalid, null when none. */
export function rowSeriesId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return "";
  const seriesId = (value as Record<string, unknown>).seriesId;
  return isUuid(seriesId) ? seriesId.trim().toLowerCase() : "";
}

export function seriesKey(seriesId: string): string {
  return `import-recurring-series:v1:${seriesId}`;
}
