import { SPACE_ROLE_REQUIRED_CODE } from "./space-expense-permissions.ts";

interface OccurrenceDatabaseError {
  code?: string;
  message?: string;
}

// The role refusal of the occurrence and lifecycle endpoints. Installed
// mobile builds keep these writes queued until a 400/403 answer carries
// VALIDATION_ERROR or an OCCURRENCE_ code, so the database's
// SPACE_ROLE_REQUIRED is answered under that prefix to stay final for them.
// delete-recurring-template and update-expense keep SPACE_ROLE_REQUIRED.
export const OCCURRENCE_SPACE_ROLE_REQUIRED_CODE =
  "OCCURRENCE_SPACE_ROLE_REQUIRED" as const;

export const SPACE_RECURRING_CHANGE_FORBIDDEN_MESSAGE =
  "Only the person who added this recurring payment, the Space owner or a Space admin can change it";

export function recurringOccurrenceDatabaseFailure(
  error: OccurrenceDatabaseError,
) {
  // Another member's Shared-Space series: only its creator, the Space owner
  // or a Space admin stops or replaces it or sets a new future amount while
  // recording a payment (recurring_series_manage_authorize_v1).
  if (error.code === "P0001" && error.message === SPACE_ROLE_REQUIRED_CODE) {
    return {
      status: 403,
      body: {
        success: false,
        code: OCCURRENCE_SPACE_ROLE_REQUIRED_CODE,
        error: SPACE_RECURRING_CHANGE_FORBIDDEN_MESSAGE,
      },
    };
  }
  // Only the RPC's explicit domain exceptions authorize cancelling a local mutation.
  const domainCode = error.code === "P0001"
    ? error.message?.match(/^OCCURRENCE_[A-Z_]+$/)?.[0]
    : null;
  if (domainCode && domainCode !== "OCCURRENCE_FAILED") {
    return {
      status: domainCode === "OCCURRENCE_UNAUTHORIZED" ? 403 : 400,
      body: { success: false, code: domainCode, error: error.message },
    };
  }
  return {
    status: 503,
    body: {
      success: false,
      code: "SERVER_ERROR",
      error: "Temporary recurring occurrence failure",
    },
  };
}

// Recording a payment inserts its transaction. A unique violation there (a
// client record id or key that a stored row already holds) repeats on every
// retry of the same request, so it is a terminal rejection, not the retryable
// 503 that kept clients retrying it forever. It is answered like the RPC's own
// domain rejections, 400 with an OCCURRENCE_ code: released mobile builds
// treat only 400/403 with such a code as final, and desktop retries every 409.
export function recurringOccurrenceRecordFailure(
  error: OccurrenceDatabaseError,
) {
  if (error.code === "23505") {
    return {
      status: 400,
      body: {
        success: false,
        code: "OCCURRENCE_DUPLICATE_RECORD",
        error: "This payment conflicts with a transaction that is already recorded.",
      },
    };
  }
  return recurringOccurrenceDatabaseFailure(error);
}

export function isRecurringOccurrenceRequestBody(
  value: unknown,
): value is Record<string, unknown> & {
  userId?: string;
  recurringId?: string;
  scheduledOccurrenceDate?: string;
} {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const body = value as Record<string, unknown>;
  const fields = [
    "userId",
    "recurringId",
    "scheduledOccurrenceDate",
    "paidDate",
    "accountId",
    "merchant",
    "description",
    "payerUserId",
    "clientRecordId",
    "clientMutationId",
    "idempotencyKey",
    "source",
    "category",
    "currency",
  ];
  return fields.every((field) =>
    body[field] == null || typeof body[field] === "string"
  ) &&
    (body.amount === undefined ||
      (typeof body.amount === "number" && Number.isFinite(body.amount))) &&
    (body.updateFutureAmount === undefined ||
      typeof body.updateFutureAmount === "boolean");
}

// Domain rejections raised by guard_recurring_series_v1 when a series row is
// written through the ordinary save/update functions. They are terminal: the
// request can never succeed as sent. `code` stays VALIDATION_ERROR so released
// clients classify it as before; `reason` identifies the rule for new clients.
const RECURRING_SERIES_GUARD_MESSAGES: Record<string, string> = {
  OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED:
    "This schedule already has due or recorded occurrences. Replace the schedule to change its start date, frequency or interval.",
  OCCURRENCE_LIMIT_BELOW_HISTORY:
    "The new end would remove occurrences that are already due or recorded.",
  OCCURRENCE_COUNT_RULE_CHANGE:
    "This schedule ends after a number of occurrences. Update Moneko to change how it ends.",
  RECURRING_STOPPED_RULE_CHANGE: "A stopped schedule cannot be changed.",
  RECURRING_SERVER_FIELD_CHANGE: "This schedule field is managed by Moneko.",
  OCCURRENCE_INVALID_REMINDER:
    "This schedule is a recurring reminder, which has no amount, wallet or split. Reopen it to edit, or update Moneko.",
  OCCURRENCE_CONVERSION_NOT_ELIGIBLE:
    "Split, bank-generated and stopped schedules cannot switch between reminder and transaction.",
  OCCURRENCE_INVALID_INPUT: "The recurring schedule is invalid.",
  RECURRING_FREQUENCY_UNSUPPORTED:
    "Occurrence limits and reminders need a daily, weekly, every-2-weeks, monthly or yearly schedule.",
  RECURRING_HAS_HISTORY:
    "A recurring series with history cannot be deleted. Stop it instead.",
};

export function recurringSeriesGuardFailure(
  error: OccurrenceDatabaseError | null | undefined,
): { status: number; reason: string; message: string } | null {
  if (error?.code !== "P0001" || !error.message) return null;
  const message = RECURRING_SERIES_GUARD_MESSAGES[error.message];
  return message
    ? { status: error.message === "RECURRING_HAS_HISTORY" ? 403 : 400, reason: error.message, message }
    : null;
}
