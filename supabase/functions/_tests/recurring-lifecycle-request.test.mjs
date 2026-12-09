import assert from "node:assert/strict";
import { test } from "node:test";
import { recurringLifecycleRequest } from "../shared/recurring-lifecycle-request.ts";

const recurringId = "11111111-1111-4111-8111-111111111111";
const replacementId = "33333333-3333-4333-8333-333333333333";
const actor = "22222222-2222-4222-8222-222222222222";

test("lifecycle routing derives the actor from the verified session", () => {
  assert.deepEqual(
    recurringLifecycleRequest({ operation: "stop", recurringId, userId: "ignored" }, actor),
    { rpc: "stop_recurring_series_v1", args: { p_actor_user_id: actor, p_recurring_id: recurringId } },
  );
  assert.equal(recurringLifecycleRequest({ operation: "stop", recurringId: "not-a-uuid" }, actor), null);
  assert.equal(recurringLifecycleRequest({ operation: "setCount", recurringId }, actor), null);
});

test("replacement carries a client identity and at most one count choice", () => {
  const body = { operation: "replace", recurringId, replacementId, startDate: "2026-12-01",
    frequency: "weekly", interval: 2 };
  assert.deepEqual(recurringLifecycleRequest({ ...body, expectedRemainingCount: 3 }, actor)?.args, {
    p_actor_user_id: actor, p_recurring_id: recurringId, p_replacement_id: replacementId,
    p_start_date: "2026-12-01", p_frequency: "weekly", p_interval: 2, p_occurrence_count: null,
    p_expected_remaining_count: 3,
  });
  assert.equal(recurringLifecycleRequest({ ...body, occurrenceCount: 4 }, actor)?.args.p_occurrence_count, 4);
  assert.equal(recurringLifecycleRequest({ ...body, frequency: "biweekly" }, actor)?.args.p_interval, 1);
  for (const invalid of [
    { replacementId: undefined }, { startDate: "2026-02-30" }, { frequency: "hourly" }, { interval: 0 },
    { occurrenceCount: 0 }, { occurrenceCount: 1.5 }, { occurrenceCount: 2, expectedRemainingCount: 2 },
    { expectedRemainingCount: -1 },
  ]) {
    assert.equal(recurringLifecycleRequest({ ...body, ...invalid }, actor), null, JSON.stringify(invalid));
  }
});

test("reminder completion transports dates, notes and the retry identity only", () => {
  const body = { operation: "completeReminder", recurringId, scheduledOccurrenceDate: "2026-12-01",
    completionDate: "2026-12-02", notes: "確認済み", idempotencyKey: "reminder-1", amount: 100 };
  assert.deepEqual(recurringLifecycleRequest(body, actor), {
    rpc: "complete_recurring_reminder_v1",
    args: { p_actor_user_id: actor, p_recurring_id: recurringId, p_scheduled_occurrence_date: "2026-12-01",
      p_completion_date: "2026-12-02", p_notes: "確認済み", p_request_id: "reminder-1" },
  });
  assert.equal(recurringLifecycleRequest({ ...body, completionDate: "2026-02-30" }, actor), null);
  assert.equal(recurringLifecycleRequest({ ...body, idempotencyKey: " " }, actor), null);
});

test("reminder edits and undo require the completion revision", () => {
  const body = { recurringId, scheduledOccurrenceDate: "2026-12-01", idempotencyKey: "undo-1",
    expectedUpdatedAt: "2026-12-02T10:00:00.123Z" };
  assert.deepEqual(recurringLifecycleRequest({ ...body, operation: "undoReminder" }, actor)?.args, {
    p_actor_user_id: actor, p_recurring_id: recurringId, p_scheduled_occurrence_date: "2026-12-01",
    p_expected_updated_at: "2026-12-02T10:00:00.123Z", p_undo: true, p_completion_date: null,
    p_notes: null, p_request_id: "undo-1",
  });
  const edit = recurringLifecycleRequest(
    { ...body, operation: "editReminder", completionDate: "2026-12-01", notes: "late" }, actor);
  assert.equal(edit?.rpc, "revise_recurring_reminder_completion_v1");
  assert.equal(edit?.args.p_undo, false);
  assert.equal(recurringLifecycleRequest({ ...body, operation: "editReminder" }, actor), null);
  assert.equal(
    recurringLifecycleRequest({ ...body, operation: "undoReminder", expectedUpdatedAt: "soon" }, actor), null);
});
