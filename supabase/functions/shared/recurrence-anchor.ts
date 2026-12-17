// A recurring template's anchor_date moves only when the user moves its start
// date (the template row `date`). Editors of app 6.0.0 rebuilt anchor_date
// from `date` on every save, so an amount-only edit of a template whose stored
// anchor differed from its date read as a schedule change, which the series
// guard (guard_recurring_series_v1) refuses once the series has history.
// Dates are compared as calendar dates, without any timezone conversion.

import { canonicalCalendarDate } from "./date-normalization.ts";

export interface RecurrenceAnchorStoredRow {
  date?: unknown;
  is_recurring?: unknown;
  recurrence_rule?: unknown;
}

export interface RecurrenceAnchorUpdates {
  date?: unknown;
  is_recurring?: unknown;
  recurrence_rule?: unknown;
}

function ruleRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The recurrence_rule an edit of an existing row writes, or undefined when
 * the edit's recurrence_rule (or its absence) stays as requested.
 *
 * For a stored recurring template with a stored anchor_date:
 * - a requested rule keeps the stored anchor_date, unless the requested date
 *   differs from the stored date, in which case the anchor is the new date;
 * - a changed date without a requested rule writes the stored rule with the
 *   new date as its anchor.
 * Frequency, interval and every other field never move the anchor. A new
 * template, a conversion to recurring and an edit that ends the recurrence
 * stay as requested.
 */
export function resolveRecurrenceAnchorUpdate(
  stored: RecurrenceAnchorStoredRow,
  updates: RecurrenceAnchorUpdates,
): Record<string, unknown> | undefined {
  if (stored.is_recurring !== true || updates.is_recurring === false) {
    return undefined;
  }
  const storedRule = ruleRecord(stored.recurrence_rule);
  const storedAnchor = canonicalCalendarDate(storedRule?.anchor_date);
  if (!storedRule || !storedAnchor) return undefined;

  const requestedDate =
    updates.date === undefined ? null : canonicalCalendarDate(updates.date);
  const startDateMoved =
    requestedDate != null &&
    requestedDate !== canonicalCalendarDate(stored.date);
  const anchor = startDateMoved ? requestedDate : storedAnchor;

  if (Object.hasOwn(updates, "recurrence_rule")) {
    const requestedRule = ruleRecord(updates.recurrence_rule);
    if (!requestedRule) return undefined;
    return { ...requestedRule, anchor_date: anchor };
  }
  if (!startDateMoved) return undefined;
  return { ...storedRule, anchor_date: anchor };
}
