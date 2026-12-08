import { normalizeCalendarDateString } from "./date-normalization.ts";

export function recurringLifecycleRequest(input: unknown, actor: string) {
  if (!input || typeof input !== "object") return null;
  const body = input as Record<string, unknown>;
  const series = body.recurringId;
  if (
    typeof series !== "string" ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(series)
  )
    return null;
  if (body.operation === "stop") {
    return {
      name: "stop_recurring_series_v1",
      args: { p_actor_user_id: actor, p_recurring_id: series },
    };
  }
  if (body.operation === "stopAndReplace") {
    const {
      startDate,
      frequency,
      interval,
      expectedUpdatedAt,
      idempotencyKey,
    } = body;
    if (
      typeof startDate !== "string" ||
      normalizeCalendarDateString(startDate) !== startDate ||
      typeof frequency !== "string" ||
      ![
        "daily",
        "weekly",
        "biweekly",
        "semi_monthly",
        "monthly",
        "yearly",
      ].includes(frequency) ||
      typeof interval !== "number" ||
      !Number.isInteger(interval) ||
      interval < 1 ||
      interval > 2147483647 ||
      typeof expectedUpdatedAt !== "string" ||
      !Number.isFinite(Date.parse(expectedUpdatedAt)) ||
      typeof idempotencyKey !== "string" ||
      !idempotencyKey.trim() ||
      idempotencyKey.length > 128
    )
      return null;
    return {
      name: "replace_recurring_schedule_v1",
      args: {
        p_actor: actor,
        p_series: series,
        p_start: startDate,
        p_frequency: frequency,
        p_interval: interval,
        p_expected_updated_at: expectedUpdatedAt,
        p_request_id: idempotencyKey,
      },
    };
  }
  if (body.operation === "convertReminder") {
    const { isReminder, amountCents, expectedUpdatedAt, idempotencyKey } = body;
    const category =
      typeof body.category === "string" ? body.category.trim() : "";
    const currency =
      typeof body.currency === "string"
        ? body.currency.trim().toUpperCase()
        : "";
    const accountId = body.accountId ?? null;
    if (
      typeof isReminder !== "boolean" ||
      typeof amountCents !== "number" ||
      !Number.isSafeInteger(amountCents) ||
      (isReminder ? amountCents !== 0 : amountCents <= 0) ||
      typeof expectedUpdatedAt !== "string" ||
      !Number.isFinite(Date.parse(expectedUpdatedAt)) ||
      typeof idempotencyKey !== "string" ||
      !idempotencyKey.trim() ||
      idempotencyKey.length > 128 ||
      (!isReminder &&
        (!category ||
          category.length > 255 ||
          currency.length !== 3 ||
          (accountId !== null && typeof accountId !== "string")))
    )
      return null;
    return {
      name: "convert_recurring_reminder_v1",
      args: {
        p_actor: actor,
        p_series: series,
        p_reminder: isReminder,
        p_cents: amountCents,
        p_expected_updated_at: expectedUpdatedAt,
        p_request_id: idempotencyKey,
        p_financial_terms: isReminder
          ? null
          : { category, currency, account_id: accountId },
      },
    };
  }
  if (body.operation === "setCount") {
    const count = body.count;
    const revision = body.expectedUpdatedAt;
    if (
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 2147483647 ||
      typeof revision !== "string" ||
      !Number.isFinite(Date.parse(revision))
    )
      return null;
    return {
      name: "set_recurring_count_v1",
      args: {
        p_actor: actor,
        p_series: series,
        p_count: count,
        p_expected_updated_at: revision,
      },
    };
  }
  const undo = body.operation === "undoReminder";
  const edit = body.operation === "editReminder";
  if (body.operation !== "completeReminder" && !undo && !edit) return null;
  const date = (value: unknown) =>
    typeof value === "string" && value.length === 10
      ? normalizeCalendarDateString(value)
      : null;
  const scheduled = date(body.scheduledOccurrenceDate);
  const completed = date(body.completionDate);
  const notes = body.notes ?? "";
  const key = body.idempotencyKey;
  if (
    !scheduled ||
    (!undo && !completed) ||
    typeof notes !== "string" ||
    notes.length > 4000 ||
    typeof key !== "string" ||
    !key.trim() ||
    key.length > 128
  )
    return null;
  const revision = body.expectedUpdatedAt;
  if (
    (edit || undo) &&
    (typeof revision !== "string" || !Number.isFinite(Date.parse(revision)))
  )
    return null;
  return {
    name:
      edit || undo
        ? "revise_recurring_reminder_completion_v1"
        : "complete_recurring_reminder_v1",
    args: {
      p_actor: actor,
      p_series: series,
      p_scheduled: scheduled,
      p_completion_date: completed,
      p_notes: notes,
      p_request_id: key,
      ...(edit || undo
        ? { p_expected_updated_at: revision, p_undo: undo }
        : {}),
    },
  };
}
