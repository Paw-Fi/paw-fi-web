import assert from "node:assert/strict";
import { test } from "node:test";
import { createNotificationCopy } from "../shared/notification-copy.ts";
import {
  buildOpenRecurringNotification,
  buildRecurringReminderNotification,
} from "../shared/recurring-reminder-notification.ts";
import { getLocalDate, getLocalTimeMinutes } from "../shared/timezone.ts";

const base = {
  expense_id: "11111111-1111-4111-8111-111111111111",
  occurrence_date: "2026-03-15",
};
const now = new Date("2026-03-14T00:00:00Z");
/** Every language has its own space before or in an amount. */
const plain = (text) => text.replaceAll("\u00a0", " ").replaceAll("\u202f", " ").replaceAll(/[\u2068\u2069]/g, "");
const build = (payload, item, { language = "en", at = now, timezone } = {}) =>
  buildRecurringReminderNotification(payload, createNotificationCopy(language, { now: at, timezone }), item);

test("nonfinancial reminders never mention an amount", () => {
  const reminder = { ...base, is_reminder: true, amount_cents: 0, currency: "EUR" };
  const labelled = build(reminder, { name: "Water plants" }, { language: "de" });
  assert.equal(labelled.title, "Water plants");
  assert.equal(labelled.body, "Steht morgen an.");
  assert.equal(labelled.data.deep_link, `moneko://recurring/${base.expense_id}?occurrence_date=2026-03-15`);
  const unlabelled = build(reminder, {}, { language: "ja" });
  assert.equal(unlabelled.title, "リマインダーがあります");
  for (const at of ["2026-03-14", "2026-03-15", "2026-03-16", "2026-03-18"]) {
    const { title, body } = build(reminder, { name: "Water plants" }, { at: new Date(`${at}T09:00:00Z`) });
    assert.doesNotMatch(title + body, /€|0\.00|paid|confirm/i, body);
  }
});

test("an amount is written as the reader's language does, with the symbol of the apps", () => {
  for (const [cents, currency, language, expected] of [
    [1299, "USD", "en", "$12.99"],
    [1299, "CAD", "fr", "12,99 C$"],
    [1000, "EUR", "de", "10 €"],
    [150000, "JPY", "ja", "¥1,500"],
    // Half of a split can be a fraction of a yen.
    [5050, "JPY", "en", "¥50.50"],
    [15000000, "VND", "vi", "150.000 ₫"],
    [15000050, "PKR", "ur", "₨ 150,000.50"],
    [350, "KWD", "de", "3,500 KWD"],
    [120000000000, "IDR", "nl", "Rp 1.200.000.000"],
    // Old rows: no ISO code.
    [1299, "RMB", "zh", "12.99 RMB"],
  ]) {
    const { body } = build({ ...base, type: "expense", amount_cents: cents, currency }, { name: "Rent" }, { language });
    assert.ok(plain(body).includes(expected), `${expected}: ${body}`);
  }
  // Or none at all: then no amount, and never a dollar.
  const { title, body } = build({ ...base, type: "expense", amount_cents: 1299, currency: null }, { name: "Rent" });
  assert.doesNotMatch(title + body, /\$|12|null/);
});

test("every language has its own way to say the day and to list the payments", () => {
  const names = ["Netflix", "Spotify", "Gym", "Rent", "Phone"];
  // Five digits: whether four are grouped too depends on the runtime's version.
  for (const [language, late, inThreeDays, amount, tomorrow, income] of [
    ["en", "Netflix, Spotify, Gym…", "in 3 days", "€12,345.50", "tomorrow", "€20,000"],
    ["de", "Netflix, Spotify, Gym…", "in 3 Tagen", "12.345,50 €", "morgen", "20.000 €"],
    ["es", "Netflix, Spotify, Gym…", "dentro de 3 días", "12.345,50 €", "mañana", "20.000 €"],
    ["fr", "Netflix, Spotify, Gym…", "dans 3 jours", "12 345,50 €", "demain", "20 000 €"],
    ["it", "Netflix, Spotify, Gym…", "tra 3 giorni", "12.345,50 €", "domani", "20.000 €"],
    ["ja", "Netflix、Spotify、Gym…", "3日後", "€12,345.50", "明日", "€20,000"],
    ["ko", "Netflix, Spotify, Gym…", "3일 후", "€12,345.50", "내일", "€20,000"],
    ["nl", "Netflix, Spotify, Gym…", "over 3 dagen", "€ 12.345,50", "morgen", "€ 20.000"],
    ["ru", "Netflix, Spotify, Gym…", "через 3 дня", "12 345,50 €", "завтра", "20 000 €"],
    ["th", "Netflix, Spotify, Gym…", "ในอีก 3 วัน", "€12,345.50", "พรุ่งนี้", "€20,000"],
    ["uk", "Netflix, Spotify, Gym…", "через 3 дні", "12 345,50 €", "завтра", "20 000 €"],
    ["ur", "Netflix، Spotify، Gym…", "3 دنوں میں", "€12,345.50", "کل", "€20,000"],
    ["vi", "Netflix, Spotify, Gym…", "sau 3 ngày nữa", "12.345,50 €", "ngày mai", "20.000 €"],
    ["zh", "Netflix、Spotify、Gym…", "3天后", "€12,345.50", "明天", "€20,000"],
    ["zh-TW", "Netflix、Spotify、Gym…", "3天後", "€12,345.50", "明天", "€20,000"],
  ]) {
    const list = buildOpenRecurringNotification(names.length, names, createNotificationCopy(language)).body.split("\n")[0];
    assert.equal(plain(list), late);
    const says = (fields, ...facts) => {
      const { title, body } = build({ ...base, type: "expense", currency: "EUR", ...fields }, { name: "Netflix" }, { language });
      for (const fact of facts) assert.ok(plain(`${title}\n${body}`).includes(fact), `${language}, “${fact}”: ${title}\n${body}`);
    };
    says({ occurrence_date: "2026-03-17", amount_cents: 1234550 }, inThreeDays, amount);
    says({ type: "income", amount_cents: 2000000 }, tomorrow, income);
  }
});

test("a payment goes by its name, else by its category, else by what it is", () => {
  const title = (fields, item) => build({ ...base, type: "expense", amount_cents: 1000, currency: "EUR", ...fields }, item, { language: "es" }).title;
  assert.match(title({}, { name: "Piso", category: "Alquiler" }), /Piso/);
  assert.equal(title({}, { category: "My own things" }), "Pago mañana: My own things");
  assert.equal(title({ type: "income" }, { category: "Salario" }), "Previsto para mañana: Salario");
  assert.equal(title({}, {}), "Pago mañana: Pago recurrente");
});

test("payments to confirm are listed by name, four at most, without amounts", () => {
  const push = (names, count = names.length) => buildOpenRecurringNotification(count, names, createNotificationCopy("en"));
  const list = (names, count) => push(names, count).body.split("\n")[0];
  assert.equal(push(["Rent", "Gym"]).title, "2 recurring items still to confirm");
  // Two of the same name are still two.
  assert.equal(list(["Rent", "Gym", "Rent"]), "Rent ×2, Gym");
  // Never "…" for only one more: its name fits in the same place.
  assert.equal(list(["Rent", "Gym", "Phone", "Water"]), "Rent, Gym, Phone, Water");
  assert.equal(list(["Rent", "Gym", "Phone", "Water", "Power"]), "Rent, Gym, Phone…");
  // One has neither a name nor a category.
  assert.equal(list(["Rent", "Gym"], 3), "Rent, Gym…");
  // A long name is cut between letters, not in the middle of one.
  for (const letter of ["🏠", "👩‍👩‍👧", "ที่", "किं"]) {
    assert.equal(list([letter.repeat(60), "Gym"]), `${letter.repeat(60)}, Gym`);
    assert.equal(list([letter.repeat(61), "Gym"]), `${letter.repeat(59)}…, Gym`);
  }
  assert.equal(push([], 2).body, "All from the last few days. Tap to go through them.");
  assert.deepEqual(push(["Rent", "Gym"]).data, { deep_link: "moneko://recurring" });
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
    ["Europe/Berlin", "2026-12-26T07:00:00Z", "2026-12-25", "yesterday"],
    ["UTC+05:30", "2026-12-23T19:00:00Z", "2026-12-25", "tomorrow"],
    // Days with 23 and 25 hours.
    ["Europe/Berlin", "2027-03-27T08:00:00Z", "2027-03-29", "in 2 days"],
    ["Europe/Berlin", "2026-10-24T07:00:00Z", "2026-10-26", "in 2 days"],
    [null, "2026-12-24T09:00:00Z", "2026-12-25", "tomorrow"],
    ["Not/AZone", "2026-12-24T09:00:00Z", "2026-12-25", "tomorrow"],
  ]) {
    const { title, body } = build(
      { ...base, occurrence_date: day, type: "expense", amount_cents: 1000, currency: "EUR" },
      { name: "Rent" },
      { at: new Date(instant), timezone: zone },
    );
    assert.ok(`${title}\n${body}`.includes(` due ${expected}`), `${zone} ${instant}: ${title}\n${body}`);
  }
});

test("a fixed offset is read like the database does, also for quiet hours", () => {
  const instant = new Date("2026-12-23T23:00:00Z");
  assert.equal(getLocalDate("UTC+10:00", instant), "2026-12-24");
  assert.equal(getLocalTimeMinutes("UTC+10:00", instant), 9 * 60);
  assert.equal(getLocalDate("UTC-05:00", new Date("2026-12-24T01:00:00Z")), "2026-12-23");
});
