import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRecurringReminderNotification } from "../shared/recurring-reminder-notification.ts";
import { getLocalDate, getLocalTimeMinutes } from "../shared/timezone.ts";

const base = {
  expense_id: "11111111-1111-4111-8111-111111111111",
  occurrence_date: "2026-03-15",
};
const now = new Date("2026-03-14T00:00:00Z");
/** Every language has its own space before or in an amount. */
const plain = (text) => text.replaceAll("\u00a0", " ").replaceAll("\u202f", " ");

test("nonfinancial reminders never mention an amount", () => {
  const labelled = buildRecurringReminderNotification(
    { ...base, is_reminder: true, amount_cents: 0, payments: [{ ...base, name: " Water plants " }] },
    now,
    "de",
  );
  assert.equal(labelled.title, "Water plants");
  assert.equal(labelled.body, "Fällig morgen");
  assert.equal(labelled.data.deep_link, `moneko://recurring/${base.expense_id}?occurrence_date=2026-03-15`);
  const unlabelled = buildRecurringReminderNotification({ ...base, is_reminder: true }, now, "ja");
  assert.equal(unlabelled.title, "定期リマインダー");
});

test("a payment is called what the apps call it", () => {
  const text = ({ name, ...fields }) => {
    const { title, body } = buildRecurringReminderNotification(
      { ...base, amount_cents: 1000, currency: "EUR", ...fields, payments: [{ ...base, name }] },
      now,
      "es",
    );
    return [title, plain(body)];
  };
  assert.deepEqual(text({ category: "rent", name: "Piso" }), ["Piso", "Vence mañana · 10 €"]);
  assert.deepEqual(text({ category: "my own things" }), ["My own things", "Vence mañana · 10 €"]);
  assert.deepEqual(text({ type: "income", category: "salary" }), ["Salario", "Previsto: mañana · 10 €"]);
  assert.deepEqual(text({}), ["Gasto", "Vence mañana · 10 €"]);
});

test("an amount looks as it does in the apps", () => {
  for (const [cents, currency, language, expected] of [
    [1299, "USD", "en", "$12.99"],
    [1299, "CAD", "fr", "12,99 C$"],
    [150000, "JPY", "ja", "¥1,500"],
    [15000000, "VND", "vi", "150.000 ₫"],
    [15000050, "PKR", "ur", "₨ 150,000.50"],
    [350, "KWD", "de", "3,500 KWD"],
    [120000000000, "IDR", "nl", "Rp 1.200.000.000"],
    // Old rows: no ISO code, or none at all. Never a dollar.
    [1299, "RMB", "zh", "12.99 RMB"],
    [1299, null, "it", "12,99"],
  ]) {
    const { body } = buildRecurringReminderNotification({ ...base, amount_cents: cents, currency }, now, language);
    assert.equal(plain(body).split(" · ")[1], expected);
  }
});

test("every language has its own way to say the day and to list the payments", () => {
  const names = ["Netflix", "Spotify", "Gym", "Rent", "Phone"];
  // Five digits: whether four are grouped too depends on the runtime's version.
  for (const [language, late, due, income] of [
    ["en", "Netflix, Spotify, Gym, and 2 more", "Due in 3 days · €12,345.50", "Expected tomorrow · €20,000"],
    ["de", "Netflix, Spotify, Gym und 2 weitere", "Fällig in 3 Tagen · 12.345,50 €", "Erwartet: morgen · 20.000 €"],
    ["es", "Netflix, Spotify, Gym y 2 más", "Vence dentro de 3 días · 12.345,50 €", "Previsto: mañana · 20.000 €"],
    ["fr", "Netflix, Spotify, Gym et 2 autres", "Échéance dans 3 jours · 12 345,50 €", "Attendu demain · 20 000 €"],
    ["it", "Netflix, Spotify, Gym e altri 2", "Scade tra 3 giorni · 12.345,50 €", "Previsto domani · 20.000 €"],
    ["ja", "Netflix、Spotify、Gym、ほか2件", "期限は3 日後 · €12,345.50", "明日入金予定 · €20,000"],
    ["ko", "Netflix, Spotify, Gym 및 2건 더", "3일 후 예정 · €12,345.50", "내일 입금 예정 · €20,000"],
    ["nl", "Netflix, Spotify, Gym en nog 2", "Gepland: over 3 dagen · € 12.345,50", "Verwacht: morgen · € 20.000"],
    ["ru", "Netflix, Spotify, Gym и ещё 2", "Срок: через 3 дня · 12 345,50 €", "Ожидается завтра · 20 000 €"],
    ["th", "Netflix Spotify Gym และอีก 2 รายการ", "ครบกำหนดในอีก 3 วัน · €12,345.50", "คาดว่าจะเข้าพรุ่งนี้ · €20,000"],
    ["uk", "Netflix, Spotify, Gym і ще 2", "Термін: через 3 дні · 12 345,50 €", "Очікується завтра · 20 000 €"],
    ["ur", "Netflix، Spotify، Gym، اور 2 مزید", "مقررہ تاریخ: 3 دنوں میں · €12,345.50", "متوقع: آئندہ کل · €20,000"],
    ["vi", "Netflix, Spotify, Gym và 2 khoản khác", "Đến hạn: sau 3 ngày nữa · 12.345,50 €", "Dự kiến nhận: Ngày mai · 20.000 €"],
    ["zh", "Netflix、Spotify、Gym和另外2笔", "3天后到期 · €12,345.50", "预计明天到账 · €20,000"],
    ["zh-TW", "Netflix、Spotify、Gym和另外 2 筆", "3 天後到期 · €12,345.50", "預計明天入帳 · €20,000"],
  ]) {
    const body = (fields) => plain(buildRecurringReminderNotification({ ...base, currency: "EUR", ...fields }, now, language).body);
    assert.equal(body({ phase: "overdue", payments: names.map((name) => ({ ...base, name })) }), late);
    assert.equal(body({ occurrence_date: "2026-03-17", amount_cents: 1234550 }), due);
    assert.equal(body({ type: "income", amount_cents: 2000000 }), income);
  }
});

test("payments to confirm are listed once each, four at most, without amounts", () => {
  const list = (names) =>
    buildRecurringReminderNotification({
      phase: "overdue",
      payments: names.map((name) => ({ ...base, name, category: null })),
    }).body;
  assert.equal(list(["Rent"]), "Rent");
  assert.equal(list(["Rent", "Gym", "Rent"]), "Rent and Gym");
  // Never "and 1 more": its name fits in the same place.
  assert.equal(list(["Rent", "Gym", "Phone", "Water"]), "Rent, Gym, Phone, and Water");
  assert.equal(list(["Rent", "Gym", "Phone", "Water", "Power"]), "Rent, Gym, Phone, and 2 more");
  // A long name is cut between letters, not in the middle of one.
  for (const letter of ["🏠", "👩‍👩‍👧", "ที่", "किं"]) {
    assert.equal(list([letter.repeat(40)]), letter.repeat(40));
    assert.equal(list([letter.repeat(41), "Gym"]), `${letter.repeat(39)}… and Gym`);
  }
  assert.equal(list([null]), "Recurring reminder");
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
    const { body } = buildRecurringReminderNotification(
      { ...base, occurrence_date: day, amount_cents: 1000, currency: "EUR" },
      new Date(instant),
      "en",
      zone,
    );
    assert.equal(body, `Due ${expected} · €10`, `${zone} ${instant}`);
  }
});

test("a fixed offset is read like the database does, also for quiet hours", () => {
  const instant = new Date("2026-12-23T23:00:00Z");
  assert.equal(getLocalDate("UTC+10:00", instant), "2026-12-24");
  assert.equal(getLocalTimeMinutes("UTC+10:00", instant), 9 * 60);
  assert.equal(getLocalDate("UTC-05:00", new Date("2026-12-24T01:00:00Z")), "2026-12-23");
});
