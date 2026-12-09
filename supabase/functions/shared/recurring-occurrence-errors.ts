interface OccurrenceDatabaseError {
  code?: string;
  message?: string;
}

export function recurringOccurrenceDatabaseFailure(
  error: OccurrenceDatabaseError,
) {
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
