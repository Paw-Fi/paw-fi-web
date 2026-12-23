import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRecurringReminderNotification } from "../shared/recurring-reminder-notification.ts";
import { getLocalDate, getLocalTimeMinutes } from "../shared/timezone.ts";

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

test("the day is counted on the recipient's calendar", () => {
  for (const [zone, instant, day, expected] of [
    // Berlin, 09:00 and just after midnight on the 24th.
    ["Europe/Berlin", "2026-12-24T08:00:00Z", "2026-12-25", "tomorrow"],
    ["Europe/Berlin", "2026-12-23T23:10:00Z", "2026-12-25", "tomorrow"],
    ["Europe/Berlin", "2026-12-23T08:00:00Z", "2026-12-25", "in 2 days"],
    ["Europe/Berlin", "2026-12-25T08:00:00Z", "2026-12-25", "today"],
    ["Pacific/Auckland", "2026-12-23T20:00:00Z", "2026-12-25", "tomorrow"],
    ["America/Los_Angeles", "2026-12-24T17:00:00Z", "2026-12-25", "tomorrow"],
    // Delivered late, after quiet hours: already the 25th in UTC.
    ["America/Los_Angeles", "2026-12-25T02:00:00Z", "2026-12-25", "tomorrow"],
    ["UTC+05:30", "2026-12-23T19:00:00Z", "2026-12-25", "tomorrow"],
    // Days with 23 and 25 hours.
    ["Europe/Berlin", "2027-03-27T08:00:00Z", "2027-03-29", "in 2 days"],
    ["Europe/Berlin", "2026-10-24T07:00:00Z", "2026-10-26", "in 2 days"],
    [null, "2026-12-24T09:00:00Z", "2026-12-25", "tomorrow"],
    ["Not/AZone", "2026-12-24T09:00:00Z", "2026-12-25", "tomorrow"],
  ]) {
    const { body } = buildRecurringReminderNotification(
      { ...base, occurrence_date: day, amount_cents: 1000, currency: "EUR" },
      new Date(instant),
      "en",
      zone,
    );
    assert.ok(body.includes(` is due ${expected}.`), `${zone} ${instant}: ${body}`);
  }
});

test("a fixed offset is read like the database does, also for quiet hours", () => {
  const instant = new Date("2026-12-23T23:00:00Z");
  assert.equal(getLocalDate("UTC+10:00", instant), "2026-12-24");
  assert.equal(getLocalTimeMinutes("UTC+10:00", instant), 9 * 60);
  assert.equal(getLocalDate("UTC-05:00", new Date("2026-12-24T01:00:00Z")), "2026-12-23");
});
