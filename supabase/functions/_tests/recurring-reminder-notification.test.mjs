import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRecurringReminderNotification } from "../shared/recurring-reminder-notification.ts";

const base = {
  expense_id: "11111111-1111-4111-8111-111111111111",
  occurrence_date: "2026-03-15",
};
const now = new Date("2026-03-14T00:00:00Z");

test("nonfinancial reminders never mention an amount", () => {
  const labelled = buildRecurringReminderNotification(
    { ...base, is_reminder: true, reminder_label: " Water plants ", amount_cents: 0 },
    now,
    "de",
  );
  assert.equal(labelled.title, "Water plants");
  assert.equal(labelled.body, "Öffne Moneko, um deine Erinnerung abzuhaken.");
  assert.equal(labelled.data.deep_link, `moneko://recurring/${base.expense_id}?occurrence_date=2026-03-15`);
  const unlabelled = buildRecurringReminderNotification({ ...base, is_reminder: true }, now, "ja");
  assert.equal(unlabelled.title, "定期リマインダー");
});

test("financial reminders keep their existing copy", () => {
  const message = buildRecurringReminderNotification(
    { ...base, amount_cents: 1000, currency: "EUR", category: "rent" },
    now,
    "en",
  );
  assert.match(message.body, /€10\.00/);
});
