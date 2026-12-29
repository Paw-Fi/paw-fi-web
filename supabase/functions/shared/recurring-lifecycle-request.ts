import { normalizeCalendarDateString } from "./date-normalization.ts";
import { withoutSemiMonthly } from "./semi-monthly-recurrence.ts";

// Durable recurring lifecycle commands queued by Mobile and Desktop.
// Each command maps to one database function; the database authorizes the
// actor, validates the schedule and makes retries idempotent.
export interface RecurringLifecycleOperation {
  rpc:
    | "stop_recurring_series_v1"
    | "replace_recurring_schedule_v1"
    | "complete_recurring_reminder_v1"
    | "revise_recurring_reminder_completion_v1"
    | "accept_recurring_suggestion_v1"
    | "dismiss_recurring_suggestion_v1";
  args: Record<string, unknown>;
}

const FREQUENCIES = new Set([
  "daily",
  "weekly",
  "biweekly",
  "monthly",
  "yearly",
]);

// A suggestion shows at most the last year or so, weekly.
const MOST_SUGGESTION_PAYMENTS = 200;

// The user a lifecycle command acts for. A signed-in app acts for its own
// user; a body userId is ignored. The chat bots call with the internal key
// and name their linked user, and may only stop a series (as the app's Stop
// schedule); every other command needs the user's own session. The database
// function then authorizes that user exactly as for the app.
export function recurringLifecycleActor(
  auth: { success: boolean; userId?: string; isInternalService?: boolean },
  input: unknown,
): string | null {
  if (!auth.success) return null;
  if (!auth.isInternalService) return uuid(auth.userId);
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const body = input as Record<string, unknown>;
  return body.operation === "stop" ? uuid(body.userId) : null;
}

export function recurringLifecycleRequest(
  input: unknown,
  actor: string,
): RecurringLifecycleOperation | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const body = withoutSemiMonthly(input as Record<string, unknown>);
  switch (body.operation) {
    // There is no series yet: these name the payments the suggestion showed.
    case "acceptSuggestion":
    case "dismissSuggestion": {
      const space = body.householdId == null ? null : uuid(body.householdId);
      const payments = Array.isArray(body.transactionIds)
        ? body.transactionIds.map(uuid)
        : [];
      if (
        (body.householdId != null && !space) ||
        payments.length < 1 ||
        payments.length > MOST_SUGGESTION_PAYMENTS ||
        payments.includes(null)
      ) {
        return null;
      }
      return {
        rpc: body.operation === "acceptSuggestion"
          ? "accept_recurring_suggestion_v1"
          : "dismiss_recurring_suggestion_v1",
        args: {
          p_actor_user_id: actor,
          p_household_id: space,
          p_transaction_ids: payments,
        },
      };
    }
  }
  const series = uuid(body.recurringId);
  if (!series) return null;

  switch (body.operation) {
    case "stop":
      return {
        rpc: "stop_recurring_series_v1",
        args: { p_actor_user_id: actor, p_recurring_id: series },
      };
    case "replace": {
      const replacementId = uuid(body.replacementId);
      const startDate = calendarDate(body.startDate);
      const interval = positiveInteger(body.interval, 1000);
      const count = optionalPositiveInteger(body.occurrenceCount, 10000);
      const expected = optionalCount(body.expectedRemainingCount);
      if (
        !replacementId ||
        !startDate ||
        typeof body.frequency !== "string" ||
        !FREQUENCIES.has(body.frequency) ||
        interval === null ||
        count === undefined ||
        expected === undefined ||
        (count !== null && expected !== null)
      ) {
        return null;
      }
      return {
        rpc: "replace_recurring_schedule_v1",
        args: {
          p_actor_user_id: actor,
          p_recurring_id: series,
          p_replacement_id: replacementId,
          p_start_date: startDate,
          p_frequency: body.frequency,
          p_interval: body.frequency === "biweekly" ? 1 : interval,
          p_occurrence_count: count,
          p_expected_remaining_count: expected,
        },
      };
    }
    case "completeReminder":
    case "editReminder":
    case "undoReminder": {
      const scheduled = calendarDate(body.scheduledOccurrenceDate);
      const requestId = body.idempotencyKey;
      const notes = body.notes ?? "";
      const undo = body.operation === "undoReminder";
      const completion = undo ? null : calendarDate(body.completionDate);
      if (
        !scheduled ||
        (!undo && !completion) ||
        typeof notes !== "string" ||
        notes.length > 4000 ||
        typeof requestId !== "string" ||
        !requestId.trim() ||
        requestId.length > 128
      ) {
        return null;
      }
      if (body.operation === "completeReminder") {
        return {
          rpc: "complete_recurring_reminder_v1",
          args: {
            p_actor_user_id: actor,
            p_recurring_id: series,
            p_scheduled_occurrence_date: scheduled,
            p_completion_date: completion,
            p_notes: notes,
            p_request_id: requestId,
          },
        };
      }
      const revision = body.expectedUpdatedAt;
      if (
        typeof revision !== "string" ||
        !Number.isFinite(Date.parse(revision))
      ) {
        return null;
      }
      return {
        rpc: "revise_recurring_reminder_completion_v1",
        args: {
          p_actor_user_id: actor,
          p_recurring_id: series,
          p_scheduled_occurrence_date: scheduled,
          p_expected_updated_at: revision,
          p_undo: undo,
          p_completion_date: completion,
          p_notes: undo ? null : notes,
          p_request_id: requestId,
        },
      };
    }
    default:
      return null;
  }
}

function uuid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized.length !== 36) return null;
  const hex = normalized.replaceAll("-", "");
  const groups = normalized.split("-").map((part) => part.length);
  return hex.length === 32 &&
    [...hex].every((character) => "0123456789abcdef".includes(character)) &&
    groups.join(",") === "8,4,4,4,12"
    ? normalized
    : null;
}

function calendarDate(value: unknown): string | null {
  return typeof value === "string" && value.length === 10
    ? normalizeCalendarDateString(value)
    : null;
}

function positiveInteger(value: unknown, max: number): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= max
    ? value
    : null;
}

// undefined = invalid; null = omitted.
function optionalPositiveInteger(value: unknown, max: number) {
  if (value == null) return null;
  return positiveInteger(value, max) ?? undefined;
}

function optionalCount(value: unknown) {
  if (value == null) return null;
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}
