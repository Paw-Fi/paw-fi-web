// Recurring payments: one push a day about everything that still has to be
// confirmed (20261229080200), and the reminder before the due date.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asUser, createSpace, grantPlus, newId } from "./full-schema-postgres.mjs";
import { DAY, HOUR, MINUTE, world } from "./push-world.mjs";

const MONDAY = Date.parse("2027-01-11T00:00:00Z");
const NINE = MONDAY + 9 * HOUR + 5000;
const day = (offset) => new Date(MONDAY + offset * DAY).toISOString().slice(0, 10);

/** What a push is about: several are listed in its text, a single one is named in the title. */
const about = ({ notification, data }) => {
  const { title, body } = notification ?? data;
  const [, list] = body.match(/^(.+)\nAll from the last few days\./) ?? [];
  const [, name] = title.match(/^(?:Did |Checking in on |Still to confirm: )?(.+?)(?: go through\?| needs a quick check| is still unconfirmed)?$/);
  return list ?? name;
};

/** People with recurring payments. Monday is day 0; the clock starts on Friday. */
async function payments(t) {
  const w = await world(t);
  w.at(MONDAY - 3 * DAY);
  /** A series of which one payment is due on `due`. */
  w.series = (user, name, due, { rule = {}, ...fields } = {}) =>
    w.log(user, {
      raw_text: name, category: "subscriptions", is_recurring: true, date: day(due),
      recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day(due), ...rule }, ...fields,
    });
  w.confirm = (user, id, due) => w.rows(
    "select public.confirm_recurring_occurrence_v1($1, $2, $3::date, $3::date, 1234, null, null, null, null, null, false)", [user, id, day(due)]);
  w.skip = (user, id, due) => w.rows("select public.skip_recurring_occurrence_v1($1, $2, $3::date)", [user, id, day(due)]);
  /** The database job that runs every ten minutes. */
  w.enqueue = async () =>
    (await w.rows("select public.enqueue_recurring_overdue_confirmation_nudges_v1() as queued"))[0].queued;
  /** One run of it, and what the pushes people get from it are about: [[name, payments]]. */
  w.ask = async () => {
    await w.enqueue();
    await w.webhooks();
    w.received();
    return w.last.map((push) => [push.token, about(push)]).sort();
  };
  /** The same at nine on each of these days: { day: [[name, payments]] }. */
  w.askOn = async (...days) => {
    const asked = {};
    for (const offset of days) {
      w.at(NINE + offset * DAY);
      asked[offset] = await w.ask();
    }
    return asked;
  };
  return w;
}

// What is asked, and when

test("everything one or three days late is one push at nine, not one each", async (t) => {
  const w = await payments(t);
  const ana = await w.person("ana");
  await w.series(ana, "Netflix", -1);
  await w.series(ana, "Rent", -3, { amount_cents: 90000 });
  await w.series(ana, "Salary", -1, { type: "income", amount_cents: 200000 });
  await w.series(ana, "Water plants", -1, { amount_cents: 0, rule: { is_reminder: true } });
  // Not today: two days late, due today, due tomorrow.
  await w.series(ana, "Gym", -2);
  await w.series(ana, "Phone", 0);
  await w.series(ana, "Insurance", 1);
  // Not any more: ended before, taken out of the schedule, deleted.
  await w.series(ana, "Old lease", -31, { rule: { end_date: day(-5) } });
  await w.series(ana, "Left out", -1, { rule: { excluded_dates: [day(-1)] } });
  const deleted = await w.series(ana, "Deleted", -1);
  await w.rows("update public.expenses set deleted_at = now() where id = $1", [deleted]);

  const seen = [];
  for (let minute = 0; minute < 24 * 60; minute += 10) {
    w.at(MONDAY + minute * MINUTE + 5000);
    await w.ask();
    for (const push of w.last) seen.push([minute / 60, about(push), push.notification.title.match(/\d+ recurring items/)[0]]);
  }
  assert.deepEqual(seen, [[9, "Salary, Netflix, Water plants, Rent", "4 recurring items"]]);
  assert.deepEqual(w.reports, []);
});

test("nine is nine on everybody's own clock, and UTC without one", async (t) => {
  const w = await payments(t);
  for (const [name, zone] of Object.entries({
    Kolkata: "Asia/Kolkata", Auckland: "Pacific/Auckland", "New York": "America/New_York", offset: "UTC-03:30", none: null, unknown: "Mars/Base",
  })) {
    const user = await w.person(name, { zone });
    // Late by one day on Monday morning there, whichever day it is in UTC.
    await w.series(user, name, -1);
  }
  const at = {};
  for (let minute = -24 * 60; minute < 24 * 60; minute += 10) {
    w.at(MONDAY + minute * MINUTE + 5000);
    for (const [name] of await w.ask()) (at[name] ??= []).push(new Date().toISOString().slice(5, 16));
  }
  assert.deepEqual(at, {
    Auckland: ["01-10T20:00"], Kolkata: ["01-11T03:30"], none: ["01-11T09:00"], unknown: ["01-11T09:00"],
    offset: ["01-11T12:30"], "New York": ["01-11T14:00"],
  });
});

test("a daily payment is asked about the next morning, once", async (t) => {
  const w = await payments(t);
  const ana = await w.person("ana");
  const coffee = await w.series(ana, "Coffee", -2, { rule: { frequency: "daily", due_time: "18:00:00" } });
  assert.deepEqual(await w.askOn(-2, -1), { "-2": [], "-1": [["ana", "Coffee"]] });
  await w.confirm(ana, coffee, -1);
  // Two of its days are open on Tuesday. It still has one name, and the tap opens the latest.
  assert.deepEqual(await w.askOn(1), { 1: [["ana", "Coffee"]] });
  assert.equal(w.last[0].data.deep_link, `moneko://recurring/${coffee}?occurrence_date=${day(0)}`);
  w.at(NINE + DAY + 20 * MINUTE);
  assert.deepEqual(await w.ask(), []);
});

test("a payment that a bank usually confirms is asked about on the third day only", async (t) => {
  const w = await payments(t);
  const ana = await w.person("ana");
  const fromBank = { provider_fields: { source: "plaid_recurring_template" } };
  await w.series(ana, "Spotify", -1, { merchant: "Spotify", ...fromBank });
  const seen = await w.series(ana, "Electricity", -1, { merchant: "Electricity", ...fromBank });
  await w.series(ana, "Rent", -1, { amount_cents: 90000 });
  assert.deepEqual(await w.askOn(0), { 0: [["ana", "Rent"]] });
  await w.confirm(ana, seen, -1); // The bank did.
  assert.deepEqual(await w.askOn(1, 2, 3), { 1: [], 2: [["ana", "Rent, Spotify"]], 3: [] });
});

test("after three pushes without an answer there are no more until the next answer in that Space", async (t) => {
  const w = await payments(t);
  const [ana, ben] = [await w.person("ana"), await w.person("ben")];
  const space = await createSpace(w.db, ana, [ben]);
  const mine = await w.series(ana, "Mine", -1, { rule: { frequency: "daily" } });
  const shared = await w.series(ana, "Ours", -1, { household_id: space, rule: { frequency: "daily" } });
  const both = [["ana", "Mine"], ["ana", "Ours"], ["ben", "Ours"]];
  // Ben answers on the second day, for a payment that is not asked about any more.
  assert.deepEqual(await w.askOn(0, 1), { 0: both, 1: both });
  await w.confirm(ben, shared, -1);
  assert.deepEqual(await w.askOn(2, 3, 4, 5), {
    2: both, 3: [["ben", "Ours"]], 4: [["ben", "Ours"]], 5: [],
  });
  // An answer in one Space says nothing about another. A skipped payment is one, too.
  await w.skip(ana, mine, 4);
  assert.deepEqual(await w.askOn(6, 7, 8, 9), {
    6: [["ana", "Mine"]], 7: [["ana", "Mine"]], 8: [["ana", "Mine"]], 9: [],
  });
});

test("pushes that never went out are no unanswered ones", async (t) => {
  const w = await payments(t);
  const ana = await w.person("ana");
  await w.series(ana, "Coffee", -3, { rule: { frequency: "daily" } });
  const earlier = (count, { wentOut = true, payload } = {}) => w.rows(
    `insert into public.notification_events(user_id, event_type, payload, is_sent, sent_at, created_at, went_out)
     select $1, 'recurring_reminder', $2, true, now(), now() - n * interval '1 day', $3 from generate_series(1, $4::int) n`,
    [ana, { expense_id: newId(), occurrence_date: day(-9), phase: "overdue", payments: [{}], ...payload }, wentOut, count]);
  await earlier(2);
  await earlier(9, { wentOut: false });
  // The pushes from before did not say what they were about.
  await earlier(9, { payload: { payments: undefined, stage: 1 } });
  await w.rows("delete from net.requests");
  assert.deepEqual(await w.askOn(0, 1), { 0: [["ana", "Coffee"]], 1: [] });
});

// Who

test("Personal, a Private Space and a Shared Space each have their own push, for those it concerns", async (t) => {
  const w = await payments(t);
  const people = {};
  for (const name of ["ana", "ben", "cat", "gone"]) people[name] = await w.person(name);
  const noPhone = await w.person("no phone", { devices: [] });
  const { ana, ben, cat, gone } = people;
  await grantPlus(w.db, ana); // For more than one Space.
  const shared = await createSpace(w.db, ana, [ben, cat, gone, noPhone]);
  const own = await createSpace(w.db, ana);
  await w.rows("update public.households set is_portfolio = true where id = $1", [own]);
  await w.series(ana, "Ana's gym", -1);
  await w.series(ana, "Ana's flat", -1, { household_id: own });
  await w.series(ben, "Shared rent", -1, { household_id: shared, privacy_scope: "full" });
  await w.series(ben, "Ben's secret", -3, { household_id: shared, privacy_scope: "private" });
  await w.series(ben, "Ben's balance", -3, { household_id: shared, privacy_scope: "balances_only", amount_cents: 900 });
  // No scope is not shared, as everywhere else.
  await w.series(ben, "Ben's old one", -3, { household_id: shared, privacy_scope: null, amount_cents: 800 });
  await w.series(gone, "Left behind", -1, { household_id: shared, privacy_scope: "private" });
  await asUser(w.db, gone, "delete from public.household_members where household_id = $1 and user_id = $2", [shared, gone]);
  await w.rows("delete from net.requests");
  w.at(NINE);
  assert.deepEqual(await w.ask(), [
    ["ana", "Ana's flat"], ["ana", "Ana's gym"], ["ana", "Shared rent"],
    ["ben", "Shared rent, Ben's secret, Ben's balance, Ben's old one"], ["cat", "Shared rent"],
  ]);
  const spaces = w.last.map((push) => [about(push), push.data.household_id]).sort();
  assert.deepEqual(spaces.filter(([name]) => name.startsWith("Ana")), [["Ana's flat", own], ["Ana's gym", ""]]);
  // Only what the others see as well is called shared.
  const shares = ({ notification }) => notification.body.includes("Shared in");
  assert.deepEqual(w.last.filter(shares).map((push) => [push.token, about(push)]).sort(), [["ana", "Shared rent"], ["cat", "Shared rent"]]);
});

// The check right before it is sent

test("a push that had to wait says what is still open when it is sent", async (t) => {
  const w = await payments(t);
  const remove = (id) => w.rows("update public.expenses set deleted_at = now() where id = $1", [id]);
  const changes = {
    "nothing": () => {},
    "renamed the first": (user, [first]) => w.rows("update public.expenses set raw_text = 'Renamed' where id = $1", [first]),
    "confirmed the second": (user, [, second]) => w.confirm(user, second, -3),
    "skipped the first": (user, [first]) => w.skip(user, first, -1),
    "deleted the second series": (user, [, second]) => remove(second),
    "took the first day out": (user, [first]) => w.rows(
      "update public.expenses set recurrence_rule = recurrence_rule || $2 where id = $1", [first, { excluded_dates: [day(-1)] }]),
    "settled both": async (user, [first, second]) => {
      await w.confirm(user, first, -1);
      await w.skip(user, second, -3);
    },
  };
  const people = {};
  for (const name of Object.keys(changes)) {
    const user = await w.person(name);
    people[name] = [user, [await w.series(user, "First", -1), await w.series(user, "Second", -3)]];
  }
  w.at(NINE);
  w.firebaseDown = true;
  await w.ask();
  w.wait(10 * MINUTE);
  await w.ask(); // It is queued already, also when it could not be sent.
  assert.equal((await w.events("recurring_reminder")).length, 7);
  for (const [name, change] of Object.entries(changes)) await change(...people[name]);
  w.firebaseDown = false;
  w.wait(2 * MINUTE);
  await w.fallback();
  assert.deepEqual(Object.fromEntries(w.last.map((push) => [push.token, about(push)])), {
    "nothing": "First, Second",
    "renamed the first": "Renamed, Second",
    "confirmed the second": "First",
    "skipped the first": "Second",
    "deleted the second series": "First",
    "took the first day out": "Second",
  });
  // What is left is one payment, so the tap opens that one.
  const [, [, second]] = people["skipped the first"];
  assert.equal(w.last.find(({ token }) => token === "skipped the first").data.deep_link,
    `moneko://recurring/${second}?occurrence_date=${day(-3)}`);
  const closed = async (reason) =>
    (await w.events("recurring_reminder")).filter(({ delivery_error }) => delivery_error === `Withdrawn: ${reason}`).length;
  assert.equal(await closed("no longer needed"), 1);

  // Twelve hours later nobody wants to hear about the morning.
  await w.rows("update public.notification_events set is_sent = false, sent_at = null where user_id = $1", [people["nothing"][0]]);
  w.at(NINE + 12 * HOUR + 11 * MINUTE);
  assert.deepEqual(await w.fallback(), []);
  assert.equal(await closed("too late"), 1);
});

test("what is stored says which payments, not what they are: that would outlive them", async (t) => {
  const w = await payments(t);
  const [ana, ben] = [await w.person("ana"), await w.person("ben")];
  const space = await createSpace(w.db, ana, [ben]);
  const rent = await w.series(ana, "Old name", -1, { household_id: space });
  await w.series(ana, "Water plants", -1, { amount_cents: 0, rule: { is_reminder: true } });
  // The day that is already due keeps the terms of before: the push says what the apps ask to confirm.
  w.at(NINE - HOUR);
  await w.rows("update public.expenses set amount_cents = 2222 where id = $1", [rent]);
  await w.rows("update public.expenses set raw_text = 'New name' where id = $1", [rent]);
  w.at(NINE);
  assert.deepEqual(await w.ask(), [["ana", "Old name"], ["ana", "Water plants"], ["ben", "Old name"]]);
  for (const { notification, data } of w.last) if (data.expense_id === rent) assert.match(notification.body, /^€12\.34 was due yesterday\./);
  for (const { payload } of await w.events("recurring_reminder")) {
    assert.deepEqual(Object.keys(payload).sort(), ["expires_at", "payments", "phase"]);
    assert.deepEqual(payload.payments.map((payment) => Object.keys(payment).sort()), [["expense_id", "occurrence_date"]]);
  }
});

test("a payment settled while its push is on the way is not named either", async (t) => {
  const w = await payments(t);
  const settle = [];
  // Between claiming the event and asking what to say.
  w.intercept = async ({ name }) => {
    if (name === "recurring_reminder_payments_v1")
      await w.rows(
        `insert into public.recurring_occurrences(recurring_id, scheduled_occurrence_date, status)
         select id, $2, 'skipped' from unnest($1::uuid[]) id`, [settle.splice(0), day(-1)]);
  };
  w.at(NINE);
  const told = {};
  for (const sender of ["first", "second"])
    for (const names of [["Gym", "Phone"], ["Rent"]]) {
      const user = await w.person(`${sender}: ${names}`);
      const ids = [];
      for (const [index, name] of names.entries()) ids.push(await w.series(user, name, -1, { amount_cents: 1000 - index }));
      if (sender === "second") {
        w.firebaseDown = true;
        await w.ask();
        w.firebaseDown = false;
        w.wait(11 * MINUTE);
      }
      settle.push(ids[0]);
      if (sender === "first") await w.ask();
      else await w.fallback();
      told[`${sender}: ${names}`] = w.last.map(about);
    }
  assert.deepEqual(told, {
    "first: Gym,Phone": ["Phone"], "first: Rent": [], "second: Gym,Phone": ["Phone"], "second: Rent": [],
  });
  assert.deepEqual(w.reports.filter((code) => code !== "FCM_DELIVERY_FAILED"), []);
  assert.deepEqual(await w.fallback(), [], "nothing is left to be sent");
});

test("somebody who has left the Space is not asked about its payments any more", async (t) => {
  const w = await payments(t);
  const [ana, ben] = [await w.person("ana"), await w.person("ben")];
  const space = await createSpace(w.db, ana, [ben]);
  await w.series(ana, "Rent", -1, { household_id: space });
  w.at(NINE);
  await w.enqueue();
  await asUser(w.db, ben, "delete from public.household_members where household_id = $1 and user_id = $2", [space, ben]);
  await w.webhooks();
  assert.deepEqual(w.received(), ["ana"]);
});

test("a push queued by the previous version is still checked and sent", async (t) => {
  const w = await payments(t);
  const ana = await w.person("ana");
  const [open, paid] = [await w.series(ana, "Netflix", -1), await w.series(ana, "Rent", -1)];
  const old = (id) => w.rows(
    `insert into public.notification_events(user_id, event_type, payload) values ($1, 'recurring_reminder', $2)`,
    [ana, { expense_id: id, occurrence_date: day(-1), phase: "overdue", stage: 1, category: "rent", expires_at: new Date(NINE + DAY) }]);
  w.at(NINE);
  await old(paid);
  await old(open);
  // As a confirmation leaves it if the event is already being sent.
  await w.rows("insert into public.recurring_occurrences(recurring_id, scheduled_occurrence_date, status) values ($1, $2, 'skipped')", [paid, day(-1)]);
  await w.webhooks();
  assert.deepEqual(w.pushes.map(about), ["Netflix"]);
});

// What reaches the phone

test("the names are what the apps show, and the tap opens the payment or the list of its Space", async (t) => {
  const w = await payments(t);
  const own = {};
  for (const [name, platform] of [["phone", "ios"], ["computer", "web"]]) {
    const user = await w.person(name, { language: "de", devices: [platform] });
    const space = await createSpace(w.db, user);
    own[name] = { space, single: await w.series(user, "  Netflix  ", -1) };
    for (const [index, fields] of [
      { raw_text: "Hausratversicherung für die Wohnung am Bahnhof" }, { raw_text: "Miete" }, { raw_text: "Miete" },
      { raw_text: null, merchant: "Vodafone" }, { raw_text: null, category: "groceries" }, { raw_text: "", category: "groceries" },
    ].entries()) await w.series(user, null, -1, { household_id: space, amount_cents: 1000 - index, ...fields });
  }
  const check = (messages) => {
    assert.equal(messages.length, 4);
    for (const message of messages) {
      const { space, single } = own[message.token];
      const { title, body } = message.token === "phone" ? message.notification : message.data;
      const { deep_link, household_id, expense_id, occurrence_date, currencies } = message.data;
      assert.equal(currencies, household_id ? "EUR" : undefined);
      if (household_id) {
        assert.match(title, /6 wiederkehrende Einträge/);
        assert.equal(body.split("\n")[0], "Hausratversicherung für die Wohnung am…, Miete ×2, Vodafone, Lebensmittel ×2");
        // With an id, older apps would open only that one.
        assert.deepEqual([household_id, deep_link, expense_id, occurrence_date], [space, "moneko://recurring", undefined, undefined]);
      } else {
        assert.match(title, /Netflix/);
        assert.match(body, /^Der Betrag von 12,34\u00a0€ war gestern fällig\./);
        assert.deepEqual([deep_link, expense_id, occurrence_date],
          [`moneko://recurring/${single}?occurrence_date=${day(-1)}`, single, day(-1)]);
      }
      assert.equal(message.data.event_type, "recurring_reminder");
      assert.doesNotMatch(JSON.stringify(message).replaceAll('"currencies":"EUR"', ""), /1234|1000|EUR|payments/);
      if (message.token === "phone") assert.equal(message.android.ttl, "43200s");
      else assert.deepEqual(message.webpush.headers, { TTL: "43200" });
    }
  };
  w.at(NINE);
  await w.ask();
  check(w.last);
  // The other sender says the same.
  await w.rows("delete from public.notification_events");
  w.firebaseDown = true;
  await w.ask();
  w.firebaseDown = false;
  w.wait(12 * MINUTE);
  await w.fallback();
  check(w.last);
});

test("a push about several payments names the currencies they are listed under", async (t) => {
  const w = await payments(t);
  const ana = await w.person("ana");
  const series = [];
  for (const [index, currency] of ["USD", "JPY", "USD", "CHF", "EUR"].entries())
    series.push(await w.series(ana, `Payment ${index}`, -1, { currency, amount_cents: 1000 - index }));
  const change = (index, currency) => w.rows("update public.expenses set currency = $2 where id = $1", [series[index], currency]);
  // The late payment stays in francs, but the apps list its series by the currency it has now.
  w.at(NINE - HOUR);
  await change(3, "GBP");
  const [former] = await w.rows("select terms from public.recurring_series_terms where series_id = $1", [series[3]]);
  assert.equal(former.terms.currency, "CHF");
  // Older rows can hold what is no currency. The apps cannot ask for it.
  await w.rows("set session_replication_role = replica");
  await change(4, "xx$");
  await w.rows("set session_replication_role = default");
  w.at(NINE);
  await w.ask();
  const [{ notification, data }] = w.last;
  assert.match(notification.title, /5 recurring items/);
  assert.equal(data.currencies, "USD,JPY,GBP");
});

test("two runs at the same moment ask nobody twice", async (t) => {
  const w = await payments(t);
  await w.series(await w.person("ana"), "Netflix", -1);
  w.at(NINE);
  assert.deepEqual((await Promise.all([w.enqueue(), w.enqueue()])).sort(), [0, 1]);
});

// Before the due date

test("the reminder before the due date says what, when and how much", async (t) => {
  const w = await payments(t);
  const soon = (value) => ({ reminder: { enabled: true, value, unit: "days" } });
  const [ana, fleur] = [await w.person("ana"), await w.person("fleur", { language: "fr" })];
  await w.series(ana, "Netflix", 1, { rule: soon(1) });
  await w.series(ana, "Salary", 3, { type: "income", amount_cents: 200000, rule: soon(3) });
  await w.series(ana, "Renew passport", 0, { amount_cents: 0, rule: { ...soon(0), is_reminder: true } });
  await w.series(fleur, null, 3, { category: "groceries", rule: soon(3) });
  const off = await w.series(ana, "Switched off since", 1, { rule: soon(1) });
  w.at(NINE);
  await w.rows("select public.check_recurring_reminders(now())");
  await w.rows("update public.expenses set recurrence_rule = recurrence_rule || $2 where id = $1", [off, { reminder: { enabled: false } }]);
  await w.webhooks();
  assert.equal(w.pushes.length, 4);
  const named = (name) => w.pushes.find(({ notification }) => notification.title.includes(name));
  for (const [name, ...facts] of [
    ["Courses", "dans 3 jours", "12,34\u00a0€"],
    ["Netflix", "tomorrow", "€12.34"],
    ["Renew passport", "today"],
    ["Salary", "expected in 3 days", "€2,000"],
  ]) {
    const { title, body } = named(name).notification;
    for (const fact of facts) assert.ok(`${title}\n${body}`.toLowerCase().includes(fact.toLowerCase()), `${fact}: ${title}\n${body}`);
  }
  assert.doesNotMatch(named("Renew passport").notification.body, /€|\d/);
  const netflix = named("Netflix");
  assert.match(netflix.data.deep_link, new RegExp(`^moneko://recurring/${netflix.data.expense_id}\\?occurrence_date=${day(1)}$`));
  assert.equal(netflix.android.ttl, "43200s");
});

test("the job is not open to clients", async (t) => {
  const w = await payments(t);
  const ana = await w.person("ana");
  await assert.rejects(asUser(w.db, ana, "select public.enqueue_recurring_overdue_confirmation_nudges_v1()"), /permission denied/);
  await assert.rejects(asUser(w.db, ana, "select public.recurring_series_for_v1($1)", [ana]), /permission denied/);
});
