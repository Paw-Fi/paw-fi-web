// What a push says. English is spelled out in full, so a change of the copy
// shows up here as text; every other language has to say as much, with the same
// names, days and amounts, in each of its wordings.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileImportMessage } from "../supabase/functions/shared/file-import-message.ts";
import { createNotificationCopy } from "../supabase/functions/shared/notification-copy.ts";
import { notificationCatalogs } from "../supabase/functions/shared/notification-localization.ts";
import { buildNotificationMessage } from "../supabase/functions/shared/notification-messages.ts";

const NOW = new Date("2026-12-29T09:00:00Z");
const TODAY = "2026-12-29";
const TOMORROW = "2026-12-30";
const IN_TWO_DAYS = "2026-12-31";
const YESTERDAY = "2026-12-28";
const THREE_DAYS_AGO = "2026-12-26";
const translated = Object.keys(notificationCatalogs);
const eventIds = Array.from({ length: 80 }, (_, index) => `event-${index}`);

const build = (event, details, language, id = "event") =>
  buildNotificationMessage(
    { id, household_id: null, ...event },
    { items: new Map(), space: null, person: null, settlementNote: null, ...details },
    { id: "me", language, timezone: "Europe/Berlin" },
    NOW,
  );
/** Each wording an event can get, once. */
const wordings = (event, details, language) => {
  const messages = eventIds.map((id) => build(event, details, language, id));
  return [...new Map(messages.map((message) => [`${message.title}\n${message.body}`, message])).values()];
};

const space = { name: "Flat 4", isShared: true };
const items = (name, category) => ({ items: new Map([["item", { name, category, isShared: true }]]) });
const recurring = (payload) => ({
  event_type: "recurring_reminder",
  payload: { expense_id: "item", type: "expense", amount_cents: 1299, currency: "EUR", occurrence_date: TODAY, ...payload },
});
const salary = { type: "income", amount_cents: 250000 };
const task = { is_reminder: true, reminder_label: "Renew passport", amount_cents: 0 };
const first = { occurrence_date: YESTERDAY, phase: "overdue" };
const followUp = { occurrence_date: THREE_DAYS_AGO, phase: "overdue" };
/** The push of the day about as many late payments; the last ones may have no name to show. */
const late = (count, ...names) => [
  {
    event_type: "recurring_reminder",
    payload: {
      phase: "overdue",
      payments: Array.from({ length: count }, (_, index) => ({ expense_id: `item-${index}`, occurrence_date: YESTERDAY })),
    },
  },
  { items: new Map(names.map((name, index) => [`item-${index}`, { name, category: null, isShared: true }])) },
];
const unread = (...categories) => ({
  event_type: "recurring_reminder",
  payload: {
    phase: "overdue",
    payments: categories.map((category, index) => ({ expense_id: `item-${index}`, occurrence_date: YESTERDAY, category })),
  },
});
const change = { amount_cents: 2450, currency: "EUR", category: "groceries" };
const news = (event_type, payload) => ({ household_id: "space", event_type, payload: { expense_id: "item", ...payload } });

/** [what happened, the event, what is known about it, what must be in the text, the English texts] */
const cases = [
  // Recurring payments
  ["a payment tomorrow", recurring({ occurrence_date: TOMORROW }), items("Netflix"),
    ({ amount, relativeDay }) => ["Netflix", amount(1299, "EUR"), relativeDay(1)], [
      ["Heads-up: Netflix is due tomorrow", "That’s €12.99 to keep in mind."],
      ["Netflix is coming up tomorrow", "Just a heads-up so €12.99 doesn’t catch you off guard."],
    ]],
  ["a payment in two days", recurring({ occurrence_date: IN_TWO_DAYS }), items("Netflix"),
    ({ amount, relativeDay }) => ["Netflix", amount(1299, "EUR"), relativeDay(2)], [
      ["Heads-up: Netflix is due in 2 days", "That’s €12.99 to keep in mind."],
      ["Netflix is coming up in 2 days", "Just a heads-up so €12.99 doesn’t catch you off guard."],
    ]],
  ["a payment today", recurring({}), items("Netflix"),
    ({ amount, relativeDay }) => ["Netflix", amount(1299, "EUR"), relativeDay(0)], [
      ["Netflix is due today", "A little heads-up: it’s €12.99. Already paid? Let’s confirm it."],
      ["Netflix is ready to confirm", "€12.99 is due today. Tap to confirm once it’s paid."],
      ["To tick off today: Netflix", "It’s €12.99. Tap to confirm once it’s paid."],
    ]],
  ["a payment that was due yesterday", recurring(first), items("Netflix"),
    ({ amount, relativeDay }) => ["Netflix", amount(1299, "EUR"), relativeDay(-1)], [
      ["Did Netflix go through?", "€12.99 was due yesterday. If it’s paid, tap to confirm."],
      ["Netflix needs a quick check", "€12.99 was due yesterday. Already paid? Let’s confirm it."],
    ]],
  ["a payment, asked for again", recurring(followUp), items("Netflix"),
    ({ amount, relativeDay }) => ["Netflix", amount(1299, "EUR"), relativeDay(-3)], [
      ["Netflix is still unconfirmed", "€12.99 was due 3 days ago. If it’s paid, tap to confirm."],
      ["Still to confirm: Netflix", "€12.99 was due 3 days ago. Once it’s paid, confirm it whenever suits you."],
    ]],
  ["a payment in a Space", recurring(first), { ...items("Rent"), space },
    ({ amount, relativeDay }) => ["Rent", amount(1299, "EUR"), relativeDay(-1), "Flat 4"], [
      ["Did Rent go through?", "€12.99 was due yesterday. If it’s paid, tap to confirm. Shared in Flat 4."],
      ["Rent needs a quick check", "€12.99 was due yesterday. Already paid? Let’s confirm it. Shared in Flat 4."],
    ]],
  ["a payment without a name", recurring(first), items(null, "rent"),
    ({ category, amount, relativeDay }) => [category("rent"), amount(1299, "EUR"), relativeDay(-1)], [
      ["Still to confirm: Rent", "€12.99 was due yesterday. If it’s paid, tap to confirm."],
    ]],
  ["a payment about which nothing is known", recurring({ ...first, amount_cents: null, currency: null }), {},
    ({ relativeDay }) => [relativeDay(-1)], [
      ["Still to confirm: Recurring payment", "It was due yesterday. If it’s paid, tap to confirm."],
    ]],
  // Several late ones in one push
  ["three late ones", ...late(3, "Netflix", "Rent", "Salary"),
    () => ["3", "Netflix", "Rent", "Salary"], [
      ["3 recurring items still to confirm", "Netflix, Rent, Salary\nAll from the last few days. Tap to go through them."],
      ["Let’s catch up on 3 recurring items", "Netflix, Rent, Salary\nAll from the last few days. Confirm what’s done whenever it suits you."],
    ]],
  ["more late ones than fit, two of them with the same name", ...late(6, "Netflix", "Rent", "Rent", "Salary", "Gym", "Phone"),
    () => ["6", "Netflix", "Rent ×2", "Salary", "…\n"], [
      ["6 recurring items still to confirm", "Netflix, Rent ×2, Salary…\nAll from the last few days. Tap to go through them."],
      ["Let’s catch up on 6 recurring items", "Netflix, Rent ×2, Salary…\nAll from the last few days. Confirm what’s done whenever it suits you."],
    ]],
  ["two late ones in a Space", { ...late(2)[0], household_id: "space" }, { ...late(2, "Netflix", "Rent")[1], space },
    () => ["2", "Netflix", "Rent", "Flat 4"], [
      ["2 recurring items still to confirm", "Netflix, Rent\nAll from the last few days. Tap to go through them. Shared in Flat 4."],
      ["Let’s catch up on 2 recurring items", "Netflix, Rent\nAll from the last few days. Confirm what’s done whenever it suits you. Shared in Flat 4."],
    ]],
  ["two late ones about which nothing is known", ...late(2), () => ["2"], [
    ["2 recurring items still to confirm", "All from the last few days. Tap to go through them."],
    ["Let’s catch up on 2 recurring items", "All from the last few days. Confirm what’s done whenever it suits you."],
  ]],
  // When names cannot be read, the sender still knows which are open and their categories.
  ["a late one of which only the category is known", unread("rent"), {},
    ({ category, relativeDay }) => [category("rent"), relativeDay(-1)], [
      ["Still to confirm: Rent", "This was due yesterday. All done? Tap to check it off."],
    ]],
  ["late ones of which only the categories are known", unread("rent", "utilities", "rent"), {},
    ({ category }) => ["3", `${category("rent")} ×2`, category("utilities")], [
      ["3 recurring items still to confirm", "Rent ×2, Utilities\nAll from the last few days. Tap to go through them."],
      ["Let’s catch up on 3 recurring items", "Rent ×2, Utilities\nAll from the last few days. Confirm what’s done whenever it suits you."],
    ]],
  // Recurring income
  ["income tomorrow", recurring({ ...salary, occurrence_date: TOMORROW }), items("Salary"),
    ({ amount, relativeDay }) => ["Salary", amount(250000, "EUR"), relativeDay(1)], [
      ["Expected tomorrow: Salary", "That’s €2,500 to look forward to."],
      ["Something to look forward to: Salary", "€2,500 is expected tomorrow."],
    ]],
  ["income today", recurring(salary), items("Salary"),
    ({ amount, relativeDay }) => ["Salary", amount(250000, "EUR"), relativeDay(0)], [
      ["Expected today: Salary", "It’s €2,500. Already there? Let’s confirm it."],
      ["Salary is ready to confirm", "€2,500 should arrive today. Tap to confirm once it’s there."],
    ]],
  ["income that was expected yesterday", recurring({ ...salary, ...first }), items("Salary"),
    ({ amount, relativeDay }) => ["Salary", amount(250000, "EUR"), relativeDay(-1)], [
      ["Checking in on Salary", "€2,500 was expected yesterday. If it’s there, tap to confirm."],
      ["Salary needs a quick check", "€2,500 was expected yesterday. Has it arrived? Tap to confirm."],
    ]],
  ["income, asked for again", recurring({ ...salary, ...followUp }), items("Salary"),
    ({ amount, relativeDay }) => ["Salary", amount(250000, "EUR"), relativeDay(-3)], [
      ["Still to confirm: Salary", "€2,500 was expected 3 days ago. Once it’s there, confirm it whenever suits you."],
    ]],
  // Reminders: no amount, nothing to pay
  ["a reminder tomorrow", recurring({ ...task, occurrence_date: TOMORROW }), {},
    ({ relativeDay }) => ["Renew passport", relativeDay(1)], [
      ["Renew passport", "Coming up tomorrow."],
    ]],
  ["a reminder today", recurring(task), {},
    // French also says "la liste du jour".
    ({ relativeDay, locale }) => ["Renew passport", locale === "fr" ? "jour" : relativeDay(0)], [
      ["Renew passport", "A little reminder for today. Tap to check it off when it’s done."],
      ["Renew passport", "On your list for today. All done? Tap to check it off."],
    ]],
  ["a reminder from yesterday", recurring({ ...task, ...first }), {},
    ({ relativeDay }) => ["Renew passport", relativeDay(-1)], [
      ["Renew passport", "This was due yesterday. All done? Tap to check it off."],
    ]],
  ["a reminder, asked for again", recurring({ ...task, ...followUp }), {},
    ({ relativeDay }) => ["Renew passport", relativeDay(-3)], [
      ["Renew passport", "Still on your list. It was due 3 days ago. Tap to check it off when it’s done."],
    ]],
  // Spaces
  ["an expense with a share", news("expense_added", {
    expense_data: change, recipient_split: { recipient_user_id: "me", share_cents: 1225, currency: "EUR" },
  }), { ...items("Tesco"), space, person: "Alex" },
    ({ amount }) => ["Alex", "Tesco", "Flat 4", amount(2450, "EUR"), amount(1225, "EUR")], [
      ["Alex added Tesco", "€24.50 in Flat 4. Your share is €12.25."],
      ["New in Flat 4: Tesco", "Alex added €24.50. Your share is €12.25."],
    ]],
  ["an expense whose name the reader may not see", news("expense_added", { expense_data: change }), { space },
    ({ category, amount }) => [category("groceries"), "Flat 4", amount(2450, "EUR")], [
      ["New in Flat 4: Groceries", "Someone added €24.50."],
    ]],
  ["a new recurring payment", news("expense_added", { expense_data: { ...change, is_recurring: true } }),
    { ...items("Fibernet"), space, person: "Alex" },
    ({ amount }) => ["Alex", "Fibernet", "Flat 4", amount(2450, "EUR")], [
      ["Alex added Fibernet", "€24.50 in Flat 4. It’s a recurring payment."],
      ["New in Flat 4: Fibernet", "Alex added €24.50. It’s a recurring payment."],
    ]],
  ["several expenses", news("expense_added", { batch_count: 3 }), { ...items("Tesco"), space, person: "Alex" },
    () => ["Alex", "Tesco", "…", "Flat 4", "3"], [
      ["New expenses in Flat 4: 3", "Alex added: Tesco…"],
    ]],
  ["several recurring payments", news("expense_added", { batch_count: 2, recurring_count: 2 }), { space, person: "Alex" },
    () => ["Alex", "Flat 4", "2"], [
      ["New recurring payments in Flat 4: 2", "Added by Alex."],
    ]],
  ["a changed expense", news("expense_edited", {
    expense_data: { currency: "EUR", old_amount_cents: 2450, new_amount_cents: 2990, old_category: "groceries", new_category: "restaurants" },
  }), { ...items("Tesco"), space, person: "Alex" },
    ({ category, amount }) => ["Alex", "Tesco", "Flat 4", amount(2990, "EUR"), amount(2450, "EUR"), category("restaurants")], [
      ["Alex updated Tesco in Flat 4", "It’s now €29.90 instead of €24.50. The category is now Restaurants."],
    ]],
  // "Groceries" alone could be the category or a Pocket.
  ["a changed expense without a name", news("expense_edited", {
    expense_data: { currency: "EUR", old_amount_cents: 2450, new_amount_cents: 2990, old_category: "groceries", new_category: "groceries" },
  }), { space, person: "Alex" },
    ({ category, amount }) => ["Alex", `${category("groceries")} (${amount(2450, "EUR")})`, "Flat 4", amount(2990, "EUR")], [
      ["Alex updated Groceries (€24.50) in Flat 4", "It’s now €29.90 instead of €24.50."],
    ]],
  ["an expense on another day", news("expense_edited", {
    expense_data: { old_date: TODAY, new_date: "2027-01-02" },
  }), { ...items("Tesco"), space, person: "Alex" },
    ({ day }) => ["Alex", "Tesco", "Flat 4", day("2027-01-02")], [
      ["Alex updated Tesco in Flat 4", "The date is now January 2, 2027."],
    ]],
  ["a changed note, which is not repeated", news("expense_edited", { expense_data: { old_note: "Before", new_note: "After" } }),
    { ...items("Tesco"), space, person: "Alex" },
    () => ["Alex", "Tesco", "Flat 4"], [
      ["Alex updated Tesco in Flat 4", "The note has changed."],
    ]],
  ["a removed expense", news("expense_deleted", { expense_data: change }), { ...items("Tesco"), space, person: "Alex" },
    ({ amount }) => ["Alex", "Tesco", "Flat 4", amount(2450, "EUR")], [
      ["Alex removed Tesco", "€24.50 no longer counts in Flat 4."],
    ]],
  ["a removed expense without a name", news("expense_deleted", { expense_data: change }), { space, person: "Alex" },
    ({ category, amount }) => ["Alex", `${category("groceries")} (${amount(2450, "EUR")})`, "Flat 4"], [
      ["Alex removed Groceries (€24.50)", "€24.50 no longer counts in Flat 4."],
    ]],
  ["several removed expenses", news("expense_deleted", { batch_count: 4 }), { space, person: "Alex" },
    () => ["Alex", "Flat 4", "4"], [
      ["Transactions removed from Flat 4: 4", "Removed by Alex."],
    ]],
  ["income in a Space", news("income_added", { expense_data: { ...change, amount_cents: 250000 } }),
    { ...items("Salary"), space, person: "Alex" },
    ({ amount }) => ["Alex", "Salary", "Flat 4", amount(250000, "EUR")], [
      ["Alex added income: Salary", "€2,500 in Flat 4."],
      ["New income in Flat 4: Salary", "Alex added €2,500."],
    ]],
  ["income somebody has seen", news("income_acknowledged", { expense_data: { ...change, amount_cents: 250000 } }),
    { ...items("Salary"), space, person: "Alex" },
    ({ amount }) => ["Alex", "Salary", "Flat 4", amount(250000, "EUR")], [
      ["Alex has seen your income", "Salary: €2,500 in Flat 4."],
    ]],
  ["a split", news("split_created", { amount_cents: 1225, total_amount_cents: 2450, currency: "EUR", split_group_id: "split" }),
    { ...items("Tesco"), space },
    ({ amount }) => ["Tesco", "Flat 4", amount(1225, "EUR"), amount(2450, "EUR")], [
      ["You have a new split in Flat 4", "Tesco: your share is €12.25 of €24.50."],
    ]],
  ["a settlement", news("split_settled", { from_user_id: "alex", amount_cents: 4210, currency: "EUR" }),
    { space, person: "Alex", settlementNote: "Pizza and cinema" },
    ({ amount }) => ["Alex", "Flat 4", amount(4210, "EUR"), "\nPizza and cinema"], [
      ["Alex settled €42.10 with you", "Recorded in Flat 4.\nPizza and cinema"],
    ]],
  ["a settlement without an amount", news("settlement_completed", { from_user_id: "alex" }), { space, person: "Alex" },
    () => ["Alex", "Flat 4"], [
      ["A settlement with Alex", "Recorded in Flat 4."],
    ]],
  ["a nudge from a member", news("member_reminded", { message: " " }), { space, person: "Alex" },
    () => ["Alex", "Flat 4"], [
      ["A little nudge from Alex", "A friendly reminder to keep an eye on spending in Flat 4."],
    ]],
  ["an accepted invitation", news("invite_accepted", {}), { space, person: "Alex" },
    () => ["Alex", "Flat 4"], [
      ["Alex joined Flat 4 🎉", "Your invitation was accepted."],
      ["Say hello to Alex 🎉", "Your invitation to Flat 4 was accepted."],
    ]],
  ["a new member", news("member_joined", {}), { space, person: "Alex" },
    () => ["Alex", "Flat 4"], [
      ["Alex joined Flat 4 🎉", "Now you can track shared expenses together."],
      ["Say hello to Alex 🎉", "There’s a new member in Flat 4."],
    ]],
  ["a new member without a name", news("member_joined", { member_name: "A member" }), { space },
    () => ["Flat 4"], [
      ["Someone joined Flat 4 🎉", "Now you can track shared expenses together."],
    ]],
  ["a member who is gone", news("member_left", {}), { space, person: "Alex" },
    () => ["Alex", "Flat 4"], [
      ["A change in Flat 4", "Alex is no longer a member."],
    ]],
  // Budgets, the account and imports
  ["a budget that is nearly used", news("budget_warn", { spent_cents: 85000, budget_cents: 100000, percentage_used: 85, currency: "EUR" }),
    { space },
    ({ amount, percent }) => [percent(85), amount(85000, "EUR"), amount(100000, "EUR"), "Flat 4"], [
      ["Budget: 85% used", "€850 of €1,000 spent in Flat 4."],
    ]],
  ["a budget that is exceeded", news("budget_alert", {
    budget_name: "Eating out", spent_cents: 112000, budget_cents: 100000, percentage_used: 112, currency: "EUR",
  }), { space },
    ({ amount }) => ["Eating out", amount(12000, "EUR"), amount(112000, "EUR"), amount(100000, "EUR"), "Flat 4"], [
      ["Eating out: €120 over budget", "€1,120 of €1,000 spent in Flat 4."],
    ]],
  ["a new budget cycle", { event_type: "pockets_month_review", payload: { cycle_start: TODAY } }, {}, () => [], [
    ["A fresh start for your budget ✨", "Keep what worked, adjust the rest. Your Pockets are ready for review."],
    ["Your new budget cycle is here ✨", "See how the last one went and set up your Pockets for this one."],
  ]],
  ["a payment that needs Plus", { event_type: "capture_plus_required", payload: { capture_source: "ios_wallet_shortcut" } }, {},
    () => ["Moneko Plus"], [
      ["A payment wasn’t added", "Apple Pay capture needs Moneko Plus. You can still add the payment yourself."],
    ]],
  ["captured notifications while AI is off", { event_type: "capture_ai_off", payload: {} }, {}, () => [], [
    ["Notification capture is paused",
      "Moneko reads notifications with AI, and AI is turned off. You can turn it on in Settings, or add your payments yourself."],
  ]],
  ["an import that has started", { event_type: "file_import_status", payload: { status: "processing" } }, {}, () => [], [
    ["Your file import has started", "You can close the app. Moneko will let you know when it’s done."],
  ]],
  ["an import that is done", { event_type: "file_import_status", payload: { status: "completed", imported: 32, skipped: 4 } }, {},
    () => ["32", "4"], [
      ["Your file import is done", "Transactions added: 32. Rows skipped: 4."],
    ]],
  ["an import that needs a decision", { event_type: "file_import_status", payload: {
    status: "failed", message: "Processing was interrupted. Open Import Data and retry this job.",
  } }, {}, () => [], [
    ["Your file import didn’t finish", "The import was interrupted. Open Import Data to try again."],
  ]],
];

test("the English texts", () => {
  for (const [name, event, details, , english] of cases)
    assert.deepEqual(
      wordings(event, details, "en").map(({ title, body }) => [title, body]).sort(),
      english,
      name,
    );
});

for (const language of translated)
  test(`${language}: every wording is there, translated, and names the same item, day and amount`, () => {
    const copy = createNotificationCopy(language, { timezone: "Europe/Berlin", now: NOW });
    for (const [name, event, details, facts, english] of cases) {
      const messages = wordings(event, details, language);
      const where = `${name}\n${messages.map(({ title, body }) => `${title}\n${body}`).join("\n\n")}`;
      assert.equal(messages.length, english.length, where);
      const [{ data: { notification_id: _, ...route } }] = wordings(event, details, "en");
      for (const { title, body, data: { notification_id: __, ...data } } of messages) {
        const text = `${title}\n${body}`;
        for (const fact of facts(copy))
          assert.ok(text.toLowerCase().includes(fact.toLowerCase()), `“${fact}” is missing: ${where}`);
        assert.doesNotMatch(text, /\{\d+\}|null|undefined|NaN|Invalid| {2}/, where);
        assert.ok(title && title === title.trim() && body && body === body.trim(), where);
        assert.ok(!english.some(([, original]) => original === body), `still in English: ${where}`);
        // Nothing but the text depends on the language.
        assert.deepEqual(data, route, where);
      }
    }
  });

test("the item comes first: it is in the title, so a cut-off text still says what it is about", () => {
  for (const language of ["en", ...translated])
    for (const [name, event, details] of cases) {
      const item = details.items?.get("item")?.name ?? event.payload.reminder_label;
      if (event.event_type !== "recurring_reminder" || !item) continue;
      for (const { title } of wordings(event, details, language)) assert.ok(title.includes(item), `${language} ${name}: ${title}`);
    }
});

test("the same event always reads the same; another one may be worded differently", () => {
  const [, event, details] = cases.find(([name]) => name === "a payment today");
  for (const language of ["en", ...translated]) {
    const texts = eventIds.map((id) => build(event, details, language, id).title);
    assert.deepEqual(eventIds.map((id) => build(event, details, language, id).title), texts);
    // Every wording gets its turn, none is a rare accident.
    const counts = Object.values(Object.groupBy(texts, (title) => title)).map(({ length }) => length);
    assert.ok(Math.min(...counts) > eventIds.length / 10, `${language}: ${counts}`);
  }
});

test("names are shown as written, short, on one line and in their own reading direction", () => {
  const title = (name, language = "en") => build(recurring(first), items(name), language, "event-0").title;
  const [, plain] = title("Netflix").split("Netflix");
  assert.ok(title("{0} $& {1}").includes("{0} $& {1}"));
  assert.ok(title("نتفليكس").includes("\u2068نتفليكس\u2069"));
  assert.ok(title("Netflix", "ur").includes("\u2068Netflix\u2069"));
  assert.ok(!title("Netflix").includes("\u2068"), plain);
  // A list in Urdu runs from right to left, whatever its names are written in.
  const { t, list } = createNotificationCopy("ur");
  assert.ok(t`${"Alex"} added: ${list(["Tesco", "Aldi"], true)}`.endsWith(" \u2068Tesco\u2069، \u2068Aldi\u2069…"));
  const long = build(news("member_reminded", { message: `Please\nlook ${"x".repeat(400)}` }), { space, person: "Alex" }, "en").body;
  assert.ok(long.startsWith("Please look xxx") && long.endsWith("…") && [...long].length === 240, long);
});

test("in Urdu one word is yesterday and tomorrow: the verb beside it says which", () => {
  const { relativeDay } = createNotificationCopy("ur");
  assert.deepEqual([-3, -2, -1, 1, 2, 3].map(relativeDay), ["3 دن پہلے", "پرسوں", "کل", "کل", "پرسوں", "3 دنوں میں"]);
  for (const terms of [{}, { amount_cents: null }, salary, { ...salary, amount_cents: null }, task])
    for (const [day, isPast] of [[TOMORROW, false], [YESTERDAY, true], [THREE_DAYS_AGO, true]])
      for (const { title, body } of wordings(recurring({ ...terms, occurrence_date: day, phase: isPast ? "overdue" : "upcoming" }), items("Netflix"), "ur"))
        assert.equal(["تھا", "تھی", "تھے"].some((was) => body.includes(was)), isPast, `${title}\n${body}`);
});

test("no verb goes by the amount: exactly one euro would be singular", () => {
  const plurals = {
    de: ["sind", "waren", "werden", "wurden", "sollten"],
    es: ["son", "esperan", "esperaban", "deberían"],
    it: ["sono", "erano", "dovrebbero"],
    ur: ["ہیں", "تھے", "چاہییں"],
  };
  for (const [language, verbs] of Object.entries(plurals)) {
    const euro = createNotificationCopy(language).amount(100, "EUR");
    const parts = (text, granularity) => [...new Intl.Segmenter(language, { granularity }).segment(text)].map(({ segment }) => segment);
    for (const type of ["expense", "income"])
      for (const [occurrence_date, phase] of [[TOMORROW, "upcoming"], [TODAY, "due"], [YESTERDAY, "overdue"], [THREE_DAYS_AGO, "overdue"]])
        for (const { body } of wordings(recurring({ type, amount_cents: 100, occurrence_date, phase }), items("Netflix"), language)) {
          const sentence = parts(body, "sentence").find((text) => text.includes(euro));
          assert.ok(sentence && !parts(sentence.toLowerCase(), "word").some((word) => verbs.includes(word)), `${language}: ${body}`);
        }
  }
});

test("a category somebody made keeps its own words, a known one is translated", () => {
  const { category } = createNotificationCopy("de");
  assert.equal(category("groceries"), "Lebensmittel");
  assert.equal(category("Fußball mit Jan"), "Fußball Mit Jan");
  assert.equal(category("  "), null);
});

test("every reason the importer can give is told in the reader's language", () => {
  const read = (path) => {
    const file = new URL(path, import.meta.url);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  // The app's repository is a sibling checkout, not always there.
  const worker = read("../../moneko-mobile/server/file_import/worker.dart");
  const database = read("../supabase/migrations/20261205000000_production_schema_baseline.sql");
  const reasons = [
    ...worker.matchAll(/InvalidImport\(\s*'([^']+)'/g),
    ...worker.matchAll(/'(Processing stopped[^']+)'/g),
    ...database.matchAll(/file_import_jobs set[^;]*?error_message='([^']+)'/g),
    ...database.matchAll(/coalesce\(new\.error_message,'([^']+)'\)/g),
  ].map(([, reason]) => reason);
  assert.ok(reasons.length >= (worker ? 14 : 3), reasons.join("\n"));
  for (const message of reasons) {
    const { body } = fileImportMessage({ status: "failed", message });
    assert.ok(!body.includes("job"), `our word, not the reader's: ${body}`);
  }
  for (const language of translated) {
    const told = reasons.map((message) => fileImportMessage({ status: "failed", message }, language).body);
    assert.equal(new Set(told).size, new Set(reasons).size, `${language}: a reason has no text of its own`);
    // One nobody translated yet: rather no reason than half a text in English.
    const unknown = fileImportMessage({ status: "failed", message: "A new reason." }, language).body;
    assert.ok(!unknown.includes("A new reason.") && !told.includes(unknown), unknown);
  }
});
