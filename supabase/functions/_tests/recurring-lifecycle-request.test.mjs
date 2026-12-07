import assert from "node:assert/strict";
import { test } from "node:test";
import { recurringLifecycleRequest } from "../shared/recurring-lifecycle-request.ts";

const recurringId = "11111111-1111-4111-8111-111111111111";
const actor = "22222222-2222-4222-8222-222222222222";

test("lifecycle routing derives the actor from the verified session", () => {
  assert.deepEqual(recurringLifecycleRequest({ operation: "stop", recurringId, userId: "ignored" }, actor), {
    name: "stop_recurring_series_v1",
    args: { p_actor_user_id: actor, p_recurring_id: recurringId },
  });
});

test("count updates require a positive integer and an expected revision", () => {
  const body = { operation: "setCount", recurringId, expectedUpdatedAt: "2026-12-01T10:00:00Z" };
  for (const count of [0, -1, 1.5, 2147483648, "2"]) {
    assert.equal(recurringLifecycleRequest({ ...body, count }, actor), null);
  }
  assert.equal(recurringLifecycleRequest({ ...body, count: 2, expectedUpdatedAt: null }, actor), null);
  assert.equal(recurringLifecycleRequest({ ...body, count: 2 }, actor)?.args.p_count, 2);
});

test("reminder completion transports dates, notes and the retry identity only", () => {
  const body = { operation: "completeReminder", recurringId, scheduledOccurrenceDate: "2026-12-01",
    completionDate: "2026-12-02", notes: "確認済み", idempotencyKey: "reminder-1", amount: 100 };
  assert.deepEqual(recurringLifecycleRequest(body, actor)?.args, {
    p_actor: actor, p_series: recurringId, p_scheduled: "2026-12-01", p_completion_date: "2026-12-02",
    p_notes: "確認済み", p_request_id: "reminder-1",
  });
  assert.equal(recurringLifecycleRequest({ ...body, completionDate: "2026-02-30" }, actor), null);
  assert.equal(recurringLifecycleRequest({ ...body, idempotencyKey: " " }, actor), null);
});
