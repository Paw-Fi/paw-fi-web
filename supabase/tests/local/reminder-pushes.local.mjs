import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { actor, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";
import { startProviderStub } from "./provider-stub.mjs";

// The whole way of a push: the scheduled jobs, the database webhook on
// notification_events, both senders, and the check right before sending. Only
// Firebase is a stand-in (provider-stub.mjs), which says what it accepted; whether
// a phone shows it is not tested here. Every rule on its own, with a clock that can
// be moved, is in tests/logging-reminders-postgres.test.mjs,
// tests/recurring-confirm-push-postgres.test.mjs and
// tests/push-queue-postgres.test.mjs. Here the clock is the real one:
// what has to be long ago is moved there, and people live where it is ten past nine.
// Endpoints invoked without naming them below: "households-send-push-notification"
// (by the database webhook), "households-create-invite", "households-accept-invite"
// (via sharedSpace).

const SECRET = process.env.MONEKO_LOCAL_SECRET_KEY;
const asJob = { headers: { apikey: SECRET } };

let stub;
before(async () => {
  stub = await startProviderStub();
  // The worker takes a hundred at a time: what other suites left unsent would have
  // its turn before the events of this one.
  await sql("update public.notification_events set fallback_eligible_at = null where not is_sent");
});
after(() => stub?.close());

const ids = (people) => people.map(({ id }) => literal(id)).join(",");

// The Vault entries that tell the database where its webhooks go. They would also
// send a new subscription to a Stripe function, which must not start here: people
// are set up while the webhooks are off, and what that has queued for them is not
// part of the test.
const webhooksOff = () => sql("delete from vault.secrets where name in ('supabase_url', 'notification_internal_secret_key')");
const webhooksOn = async (people) => {
  await sql(`delete from public.notification_events where user_id in (${ids(people)})`);
  await sql(`select vault.create_secret('http://kong:8000', 'supabase_url'),
    vault.create_secret(${literal(SECRET)}, 'notification_internal_secret_key')`);
};
beforeEach(async (t) => {
  await webhooksOff();
  stub.firebase.isDown = false;
  stub.firebase.sent.length = 0;
  t.after(webhooksOff);
});

/** Somebody with a phone, named by its token. */
async function person(name, { platform = "ios", language, timezone } = {}) {
  const who = Object.assign(await actor(), { name, phone: `${name}-${randomUUID()}` });
  await ok(who, "households-register-device", { push_token: who.phone, platform });
  if (language) await ok(who, "update-preferred-language", { language });
  if (timezone) await ok(who, "update-preferred-timezone", { timezone });
  return who;
}

/** All that these people recorded and opened so far was eight days ago. */
const eightDaysPass = (people) => sql(`begin; set local session_replication_role = replica;
  update public.expenses set date = date - 8, created_at = created_at - interval '8 days',
    updated_at = updated_at - interval '8 days', inserted_at = inserted_at - interval '8 days'
  where user_id in (${ids(people)});
  delete from public.daily_app_activity where user_id in (${ids(people)});
  commit;`);

const lunch = (who, fields = {}) => ok(who, "save-expense", {
  amount: 12.34, currency: "EUR", category: "restaurants", categoryAlreadyResolved: true, accountId: null,
  description: "Private lunch", date: new Date().toISOString().slice(0, 10), idempotencyKey: randomUUID(), ...fields,
});

const eventsOf = (people) => sqlJson(`select user_id, event_type::text as type, is_sent, went_out, delivery_error
  from public.notification_events where user_id in (${ids(people)}) order by created_at, id`);

/** Waits until the webhook has dealt with every event of these people. */
async function settled(people, isDone = ({ is_sent }) => is_sent) {
  for (let round = 0; round < 120; round++) {
    const events = await eventsOf(people);
    if (events.length && events.every(isDone)) return;
    await delay(500);
  }
  assert.fail(`still waiting: ${JSON.stringify(await eventsOf(people))}`);
}
const undelivered = ({ is_sent, delivery_error }) => !is_sent && delivery_error === "Sent to 0/1 devices";
/** How it ended: { name: delivery_error }. */
const outcome = async (people) => Object.fromEntries((await eventsOf(people)).map(({ user_id, is_sent, delivery_error }) =>
  [people.find(({ id }) => id === user_id).name, is_sent ? delivery_error : "waiting"]));

/** What arrived since the last call: { name: [message] }. */
function received(people) {
  const messages = {};
  for (const message of stub.firebase.sent.splice(0)) {
    const who = people.find(({ phone }) => phone === message.token);
    assert(who, `a push for somebody else: ${JSON.stringify(message)}`);
    (messages[who.name] ??= []).push(message);
  }
  return messages;
}
const titles = (messages) => Object.fromEntries(Object.entries(messages)
  .map(([name, list]) => [name, list.map(({ notification, data }) => (notification ?? data).title)]));

/** The worker that sends what the webhook could not, ten minutes later. */
async function worker(people) {
  await sql(`update public.notification_events set fallback_eligible_at = fallback_eligible_at - interval '11 minutes'
    where user_id in (${ids(people)})`);
  return ok(null, "households-process-notifications", {}, asJob);
}

test("journey: the job reminds everybody whose entries are missing, the webhook delivers it, and nobody else hears anything", { timeout: 300_000 }, async () => {
  const people = {
    quiet: await person("quiet", { language: "de" }),
    "switched off": await person("switched off"),
    busy: await person("busy"),
    bank: await person("bank", { platform: "android" }),
    mail: await person("mail", { platform: "web" }),
  };
  const everybody = Object.values(people);
  for (const name of ["quiet", "switched off", "busy"]) await lunch(people[name]);
  await eightDaysPass(everybody);
  await lunch(people.busy);

  // The switch, as both apps read and write it.
  const settings = (who) => who.client.from("user_contacts").select("logging_reminders_enabled").eq("user_id", who.id).single();
  assert.deepEqual(unwrap(await settings(people.quiet)), { logging_reminders_enabled: true });
  assert.equal(unwrap(await people["switched off"].client.rpc("set_logging_reminders_enabled_v1", { p_enabled: false })), false);
  assert.deepEqual(unwrap(await settings(people["switched off"])), { logging_reminders_enabled: false });
  assert.deepEqual(unwrap(await settings(people.quiet)), { logging_reminders_enabled: true });

  await grantPlus(people.bank.id);
  await sql(`insert into public.bank_connections (user_id, plaid_item_id, status, created_at)
    values (${literal(people.bank.id)}, ${literal(randomUUID())}, 'needs_reauth', now() - interval '8 days')`);
  const [event, review] = [randomUUID(), randomUUID()];
  await sql(`insert into public.email_import_events (id, provider_email_id, sender_email, normalized_sender_email, user_id, status)
    values (${literal(event)}, ${literal(event)}, 'a@example.test', 'a@example.test', ${literal(people.mail.id)}, 'awaiting_review')`);
  await sql(`insert into public.email_import_reviews (id, email_import_event_id, user_id, token_hash, status, created_at, expires_at)
    values (${literal(review)}, ${literal(event)}, ${literal(people.mail.id)}, repeat('a', 64), 'pending',
      now() - interval '48 hours 1 minute', now() + interval '23 hours 59 minutes')`);

  await webhooksOn(everybody);
  await refused(people.quiet, "expense-daily-nudges", {}, 401);
  // Two runs at once, as when one takes longer than the pause between them.
  const runs = await Promise.all([1, 2].map(() => ok(null, "expense-daily-nudges", {}, asJob)));
  for (const kind of ["logExpense", "bankSignIn", "emailImportReview"]) {
    assert.equal(runs[0].queued[kind] + runs[1].queued[kind], 1, kind);
  }
  await settled(everybody);
  const messages = received(everybody);
  assert.deepEqual(titles(messages), {
    quiet: ["Noch etwas einzutragen?"],
    bank: ["Reconnect your bank"],
    mail: ["Transactions waiting for your review"],
  });
  assert.deepEqual((await eventsOf(everybody)).map(({ went_out }) => went_out), [true, true, true]);
  const [[quiet], [bank], [mail]] = [messages.quiet, messages.bank, messages.mail];
  assert.equal(quiet.data.deep_link, "moneko://expenses/log");
  assert.match(bank.data.deep_link, /^moneko:\/\/bank-connections\?connection_id=[0-9a-f-]{36}$/);
  assert.equal(mail.data.deep_link, `moneko://import-review/${review}`);
  assert.doesNotMatch(JSON.stringify(messages), /Private lunch|12[.,]34|1234|example\.test/);
  // The review of the push opens for its owner, without the secret of the email.
  assert.equal((await ok(people.mail, "email-import-review-inspect", { reviewId: review })).status, "pending");
  await refused(people.busy, "email-import-review-inspect", { reviewId: review }, 404);

  // Nothing new a quarter of an hour later, and no second delivery by the worker.
  assert.deepEqual((await ok(null, "expense-daily-nudges", {}, asJob)).queued, { logExpense: 0, bankSignIn: 0, emailImportReview: 0 });
  await worker(everybody);
  assert.deepEqual(received(everybody), {});
});

test("regression: a reminder that has waited is not sent to somebody who has acted in between", { timeout: 300_000 }, async () => {
  const [logged, switchedOff, waiting] = [await person("logged"), await person("switched off"), await person("waiting")];
  const people = [logged, switchedOff, waiting];
  for (const who of people) await lunch(who);
  await eightDaysPass(people);
  // Firebase does not answer: the webhook fails and leaves all three to the worker.
  stub.firebase.isDown = true;
  await webhooksOn(people);
  assert.equal((await ok(null, "expense-daily-nudges", {}, asJob)).queued.logExpense, 3);
  await settled(people, undelivered);

  await lunch(logged);
  unwrap(await switchedOff.client.rpc("set_logging_reminders_enabled_v1", { p_enabled: false }));
  stub.firebase.isDown = false;
  await worker(people);
  assert.deepEqual(titles(received(people)), { waiting: ["Anything to add?"] });
  const { logged: afterLogging, "switched off": afterSwitching } = await outcome(people);
  assert.deepEqual([afterLogging, afterSwitching], Array(2).fill("Withdrawn: no longer needed"));
});

test("journey: a member who switches off what the others enter in a Space hears nothing of it, the others do", { timeout: 300_000 }, async () => {
  const people = [await person("host"), await person("calm"), await person("guest")];
  const [host, calm, guest] = people;
  const space = await sharedSpace(host, [calm, guest]);
  // As both apps read and write it.
  const choose = (who, userId, notify_transactions) => who.client.from("sharing_prefs")
    .upsert({ user_id: userId, household_id: space, notify_transactions }, { onConflict: "user_id,household_id" });
  const read = (who) => who.client.from("sharing_prefs").select("user_id, notify_transactions").eq("household_id", space);
  unwrap(await choose(calm, calm.id, false));
  assert.equal((await choose(calm, guest.id, false)).error?.code, "42501");
  assert.deepEqual(unwrap(await read(calm)), [{ user_id: calm.id, notify_transactions: false }]);
  assert.deepEqual(unwrap(await read(guest)), [{ user_id: guest.id, notify_transactions: true }]);

  await webhooksOn(people);
  await lunch(host, { householdId: space });
  await settled(people);
  assert.deepEqual(Object.keys(received(people)), ["guest"]);
  assert.equal((await outcome([calm])).calm, "Withdrawn: switched off");
  assert.deepEqual((await eventsOf([calm])).map(({ went_out }) => went_out), [false]);
  unwrap(await choose(calm, calm.id, true));
  await lunch(guest, { householdId: space });
  await settled(people);
  assert.deepEqual(Object.keys(received(people)).sort(), ["calm", "host"]);
});

// The offset at which it is 09:10 now, and yesterday there.
const pad = (value) => String(value).padStart(2, "0");
function tenPastNine() {
  const now = new Date();
  const offset = (9 * 60 + 10 - now.getUTCHours() * 60 - now.getUTCMinutes() + 36 * 60) % 1440 - 12 * 60;
  const size = Math.abs(offset);
  const day = (ago) => new Date(now.getTime() + offset * 60_000 - ago * 86_400_000).toISOString().slice(0, 10);
  return { timezone: `UTC${offset < 0 ? "-" : "+"}${pad(Math.floor(size / 60))}:${pad(size % 60)}`, day };
}

/** A monthly payment whose first one is due on this day and not confirmed. */
async function recurring(who, description, day, fields = {}) {
  const { data } = await ok(who, "save-expense", {
    amount: 50, currency: "EUR", category: "housing", categoryAlreadyResolved: true, accountId: null, description,
    date: day, isRecurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day },
    idempotencyKey: randomUUID(), ...fields,
  });
  assert.equal(data.is_recurring, true);
  return data.id;
}
const confirm = (who, recurringId, day) => ok(who, "confirm-recurring-occurrence", {
  recurringId, scheduledOccurrenceDate: day, paidDate: day, amount: 50, accountId: null,
  clientRecordId: randomUUID(), idempotencyKey: randomUUID(),
});
const askAboutLatePayments = () => sql("select public.enqueue_recurring_overdue_confirmation_nudges_v1()");
/** The payments a push names, in its title or its text: "Synthetic rent", but not the "Synthetic Space". */
const named = ({ notification, data }) => {
  const { title, body } = notification ?? data;
  return `${title}\n${body}`.match(/Synthetic [a-z]+/g).join(", ");
};

test("journey: late payments reach each person as one push a day per Space", { timeout: 300_000 }, async () => {
  const { timezone, day } = tenPastNine();
  const [owner, member] = [
    await person("owner", { timezone, language: "ur" }),
    await person("member", { timezone, platform: "web" }),
  ];
  const space = await sharedSpace(owner, [member]);
  await recurring(owner, "Synthetic rent", day(1));
  await recurring(owner, "Synthetic gym", day(3), { currency: "JPY" });
  await recurring(owner, "Synthetic streaming", day(2)); // Neither one nor three days late.
  const shared = await recurring(owner, "Synthetic internet", day(1), { householdId: space });

  await webhooksOn([owner, member]);
  await Promise.all([askAboutLatePayments(), askAboutLatePayments()]);
  await settled([owner, member]);
  const messages = received([owner, member]);
  const seen = (list) => list.map((push) => [named(push), push.data.household_id, push.data.deep_link]).sort();
  const internet = ["Synthetic internet", space, `moneko://recurring/${shared}?occurrence_date=${day(1)}`];
  assert.deepEqual(seen(messages.owner), [internet, ["Synthetic rent, Synthetic gym", "", "moneko://recurring"]]);
  assert.deepEqual(seen(messages.member), [internet]);
  for (const { notification } of messages.owner) assert.match(`${notification.title}\n${notification.body}`, /تصدیق/);
  // The apps read the list by currency: in those of the push, both payments are in it.
  const { currencies } = messages.owner.find(({ data }) => data.deep_link === "moneko://recurring").data;
  assert.deepEqual(currencies.split(",").sort(), ["EUR", "JPY"]);
  const list = await ok(owner, "recurring-read", { operation: "listSeries", currencies: currencies.split(","), reminderHistoryVersion: 1 });
  const open = list.data.items.filter(({ actionable_count }) => actionable_count > 0).map(({ raw_text }) => raw_text);
  assert.deepEqual(open.sort(), ["Synthetic gym", "Synthetic rent", "Synthetic streaming"]);
  await askAboutLatePayments();
  assert.equal((await eventsOf([owner, member])).length, 3, "once a day");
});

test("journey: before the due date, day and amount are written as each language does", { timeout: 300_000 }, async () => {
  const { timezone, day } = tenPastNine();
  const texts = {
    de: ["in 3 Tagen", "1.234,50 €"],
    ja: ["3日後", "€1,234.50"],
    ru: ["через 3 дня", "1 234,50 €"],
    th: ["ในอีก 3 วัน", "€1,234.50"],
    ur: ["3 دنوں میں", "€1,234.50"],
    zh: ["3天后", "€1,234.50"],
    "zh-TW": ["3天後", "€1,234.50"],
  };
  const people = [];
  for (const language of Object.keys(texts)) {
    const who = await person(language, { language, timezone });
    await recurring(who, "Synthetic rent", day(-3), {
      amount: 1234.5,
      recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day(-3), reminder: { enabled: true, value: 3, unit: "days" } },
    });
    people.push(who);
  }
  await webhooksOn(people);
  await sql("select public.check_recurring_reminders(now())");
  await settled(people);
  const seen = Object.entries(received(people));
  assert.equal(seen.length, people.length);
  for (const [language, [{ notification }]] of seen) {
    const text = `${notification.title}\n${notification.body}`.replaceAll("\u00a0", " ");
    for (const fact of ["Synthetic rent", ...texts[language]]) assert.ok(text.includes(fact), `${language}, “${fact}”: ${text}`);
  }
});

test("regression: a push about late payments that had to wait names what is still open, for those still in the Space", { timeout: 300_000 }, async () => {
  const { timezone, day } = tenPastNine();
  const people = [];
  for (const name of ["host", "guest", "payer", "waiting"]) people.push(await person(name, { timezone }));
  const [host, guest, payer, waiting] = people;
  const space = await sharedSpace(host, [guest]);
  await recurring(host, "Synthetic internet", day(1), { householdId: space });
  const rent = await recurring(payer, "Synthetic rent", day(1));
  await recurring(payer, "Synthetic gym", day(3));
  await recurring(waiting, "Synthetic streaming", day(1));

  stub.firebase.isDown = true;
  await webhooksOn(people);
  await askAboutLatePayments();
  await settled(people, undelivered);
  await confirm(payer, rent, day(1)); // The first of the two it is about.
  unwrap(await host.client.from("household_members").delete().eq("household_id", space).eq("user_id", guest.id));
  stub.firebase.isDown = false;
  await worker(people);
  const asked = Object.entries(received(people)).map(([name, [push]]) => [name, named(push)]);
  assert.deepEqual(asked.sort(), [
    ["host", "Synthetic internet"], ["payer", "Synthetic gym"], ["waiting", "Synthetic streaming"],
  ]);
  assert.equal((await outcome([guest])).guest, "Withdrawn: no longer needed");
});

test("regression: a hundred pushes that have to wait do not keep the next one from going out", { timeout: 300_000 }, async () => {
  const people = [await person("asleep"), await person("awake")];
  const [asleep, awake] = people;
  const space = await sharedSpace(asleep);
  const quietHours = (from, until) => sql(`insert into public.sharing_prefs
      (user_id, household_id, nudge_quiet_hours_start, nudge_quiet_hours_end)
    values (${literal(asleep.id)}, ${literal(space)}, ${from}, ${until})
    on conflict (user_id, household_id) do update set
      nudge_quiet_hours_start = excluded.nudge_quiet_hours_start, nudge_quiet_hours_end = excluded.nudge_quiet_hours_end`);
  /** Events the webhook did not get to: it is off here. */
  const left = (who, count, minutesAgo, household) => sql(`insert into public.notification_events
      (user_id, household_id, event_type, payload, created_at, fallback_eligible_at)
    select ${literal(who.id)}, ${household}, 'member_joined', '{}', made, made
    from generate_series(now() - interval '${minutesAgo} minutes',
      now() - interval '${minutesAgo} minutes' + interval '${count - 1} seconds', interval '1 second') made`);
  /** One run of the worker, and how many pushes each of them gets from it. */
  const run = async () => {
    const { processed } = await ok(null, "households-process-notifications", {}, asJob);
    const pushes = Object.entries(received(people)).map(([name, list]) => [name, list.length]);
    return { processed, ...Object.fromEntries(pushes) };
  };

  await quietHours("'00:00'", "'23:59'");
  await left(asleep, 100, 120, literal(space));
  await left(awake, 1, 20, "null");
  assert.deepEqual(await run(), { processed: 100 });
  assert.deepEqual(await run(), { processed: 100, awake: 1 });
  // None is lost: they go out with the first run once they may.
  assert.equal((await eventsOf([asleep])).filter(({ is_sent }) => !is_sent).length, 100);
  await quietHours("null", "null");
  assert.deepEqual(await run(), { processed: 100, asleep: 100 });
  assert.deepEqual(await run(), { processed: 0 });
});
