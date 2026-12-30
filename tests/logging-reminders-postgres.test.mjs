// Notifications about entries that are missing: a reminder to log, a bank to
// reconnect, an email import to finish.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  queueCaptureAiOffNotification, queueCapturePlusRequiredNotification,
} from "../supabase/functions/shared/capture-plus-notification.ts";
import { asUser, createSpace, grantPlus, newId } from "./full-schema-postgres.mjs";
import { DAY, HOUR, MINUTE, SECRET, START, world } from "./push-world.mjs";

const LAPSED = ["Anything to add?", "Ready for a quick update?", "Pick up where you left off"];
const FIRST = ["Start with one expense", "Want to give it a try?"];

// The reminder to log: how often

test("somebody who stopped logging is reminded three times and then left alone until they log again", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  await w.log(ana);
  assert.deepEqual(await w.over(45), {
    ana: [[7, "10:30", LAPSED[0]], [14, "10:30", LAPSED[1]], [28, "10:30", LAPSED[2]]],
  });
  // Back after 45 days: the count starts over, at their new hour, and not before
  // a month, because a long pause is nothing unusual for them.
  await w.log(ana);
  assert.deepEqual(await w.over(40), { ana: [[31, "11:45", LAPSED[0]], [38, "11:45", LAPSED[1]]] });
  assert.deepEqual(w.reports, []);
});

test("a new account without an entry gets two reminders of its own, an old one none", async (t) => {
  const w = await world(t);
  await w.person("old");
  w.wait(12 * DAY);
  const zoe = await w.person("zoe");
  await w.rows("update auth.users set created_at = now() - interval '22 days' where id <> $1", [zoe]);
  assert.deepEqual(await w.over(30), { zoe: [[3, "10:30", FIRST[0]], [10, "10:30", FIRST[1]]] });
});

test("nobody is reminded before the longest pause they usually take", async (t) => {
  const w = await world(t);
  const habits = {
    daily: [5, 4, 3, 2, 1, 0],
    weekly: [35, 28, 21, 14, 7, 0],
    monthly: [140, 112, 84, 56, 28, 0],
    "back after two months": [64, 63, 62, 61, 60, 0],
    // Only the last six days on which they logged say what is usual.
    "holiday long ago": [60, 30, 4, 3, 2, 1, 0],
  };
  const entries = [];
  for (const [name, days] of Object.entries(habits)) {
    w.at(START - 200 * DAY);
    const id = await w.person(name);
    entries.push(...days.map((day) => [day, id]));
  }
  for (const [day, id] of entries.sort(([a], [b]) => b - a)) {
    w.at(START - day * DAY);
    await w.log(id);
  }
  const first = Object.entries(await w.over(32)).map(([name, [[day]]]) => [name, day]);
  assert.deepEqual(Object.fromEntries(first), {
    daily: 7,
    "holiday long ago": 27,
    weekly: 8,
    monthly: 29,
    "back after two months": 31,
  });
});

test("reminders that never went out do not count, those of the old job do", async (t) => {
  const w = await world(t);
  for (const [name, count, wentOut] of [["reminded three times", 3, true], ["reminded once", 1, true], ["never told", 4, false]]) {
    const user = await w.person(name);
    await w.log(user);
    await w.rows(
      `insert into public.notification_events(user_id, event_type, payload, is_sent, sent_at, created_at, went_out)
       select $1, 'log_expense_reminder', '{"inactivity_days": 9}', true, now(), now() + n * interval '1 day', $3
       from generate_series(1, $2::int) n`,
      [user, count, wentOut],
    );
  }
  await w.rows("delete from net.requests");
  assert.deepEqual(await w.over(10), {
    "reminded once": [[8, "10:30", LAPSED[1]]],
    "never told": [[7, "10:30", LAPSED[0]]],
  });
});

test("a push has gone out once Firebase took it, with either sender", async (t) => {
  const w = await world(t);
  const [ana, ben, cat] = [await w.person("ana"), await w.person("ben", { devices: [] }), await w.person("cat")];
  const space = await createSpace(w.db, ana, [ben, cat]);
  await w.rows("delete from public.household_members where household_id = $1 and user_id = $2", [space, cat]);
  const outcome = async () => (await w.rows(
    `select user_id, is_sent, went_out from public.notification_events where household_id = $1 order by array_position($2::uuid[], user_id)`,
    [space, [ana, ben, cat]])).map(({ is_sent, went_out }) => [is_sent, went_out]);
  // Cat's has waited since before the column, when every row was given true.
  const queue = () => w.rows(
    `insert into public.notification_events(household_id, user_id, event_type, went_out)
     select $1, person, 'member_joined', person = $3 from unnest($2::uuid[]) person`,
    [space, [ana, ben, cat], cat]);
  // Without a phone; no longer in the Space.
  const others = [[true, false], [true, false]];

  await queue();
  w.firebaseDown = true;
  await w.webhooks();
  assert.deepEqual(await outcome(), [[false, false], ...others]);
  w.firebaseDown = false;
  w.wait(12 * MINUTE);
  assert.deepEqual(await w.fallback(), ["ana"]);
  assert.deepEqual(await outcome(), [[true, true], ...others]);

  // Now each sender alone.
  for (const send of [w.webhooks, async () => { w.wait(12 * MINUTE); await w.fallback(); }]) {
    await w.rows("delete from public.notification_events");
    await w.rows("delete from net.requests");
    await queue();
    await send();
    assert.deepEqual(await outcome(), [[true, true], ...others]);
  }
});

// The reminder to log: who

test("only people who stopped logging, and whom it can help, are reminded", async (t) => {
  const w = await world(t);
  const db = w.db;
  const setUp = {};
  const quiet = [];
  /** Somebody who logged at START; `change` happens five days later. */
  const add = async (name, change, { reminded = false, ...options } = {}) => {
    const user = await w.person(name, options);
    if (!reminded) quiet.push(name);
    setUp[name] = [user, change];
    if (options.log !== null) await w.log(user, options.log);
    return user;
  };
  const partner = async (user, { ownEntry = true } = {}) => {
    const other = await w.person("partner", { devices: [] });
    const space = await createSpace(db, user, [other]);
    if (ownEntry) await w.log(user, { household_id: space });
    return { other, space };
  };
  const bank = async (user, fields, plus = true) => {
    if (plus) await grantPlus(db, user);
    await w.rows(
      `insert into public.bank_connections(user_id, plaid_item_id, status, item_status, household_id, removed_at, last_successful_sync_at, created_at)
       select $1, $2, r.status, r.item_status, r.household_id, r.removed_at, r.last_successful_sync_at, coalesce(r.created_at, now())
       from jsonb_populate_record(null::public.bank_connections, $3) r`,
      [user, newId(), { status: "active", ...fields }],
    );
  };
  const [linkedLongAgo, synced, stoppedSyncing] = [
    { created_at: "2026-10-01T00:00:00Z" },
    { last_successful_sync_at: "2027-01-16T00:00:00Z" },
    { last_successful_sync_at: "2027-01-09T00:00:00Z" },
  ];

  // What counts as logging: anything somebody records themselves, anywhere.
  await add("added income", (user) => w.log(user, { type: "income" }));
  await add("logged in a Space", async (user) => w.log(user, { household_id: await createSpace(db, user) }));
  await add("entered an old purchase", (user) => w.log(user, { date: "2026-11-02", created_at: "2026-11-02T09:00:00Z" }));
  await add("confirmed a recurring payment", async (user) => {
    const [{ id }] = await w.rows("select id from public.expenses where user_id = $1 and is_recurring", [user]);
    await w.rows("select public.confirm_recurring_occurrence_v1($1, $2, '2027-01-14', '2027-01-14', 3000, null, null, null, null, null, false)", [user, id]);
    const [copy] = await w.rows("select inserted_at::text, recurring_confirmed_at::text from public.expenses where user_id = $1 and not is_recurring", [user]);
    assert.ok(copy.recurring_confirmed_at > copy.inserted_at, "the payment keeps the age of its series");
  }, { log: { is_recurring: true, date: "2027-01-14", recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2027-01-14" } } });
  await add("deleted the only entry since", async (user) => {
    const id = await w.log(user);
    await w.rows("update public.expenses set deleted_at = now() where id = $1", [id]);
  }, { reminded: true });

  // They know, or another notification says it.
  await add("opened Moneko", (user) => w.open(user));
  await add("opened Moneko on a computer", (user) => w.open(user, "desktop"));
  await add("opened Moneko four days before", () => {}, { reminded: true });
  const otherPush = (when, wentOut = true) => (user) => w.rows(
    `insert into public.notification_events(user_id, event_type, is_sent, sent_at, created_at, went_out)
     values ($1, 'capture_plus_required', true, $2, $2, $3)`, [user, new Date(START + when), wentOut]);
  await add("has just had another push", otherPush(4.5 * DAY));
  await add("had another push days ago", otherPush(3.5 * DAY), { reminded: true });
  await add("was spared another push", otherPush(4.5 * DAY, false), { reminded: true });
  await add("has an email import to finish", (user) => {
    w.wait(DAY);
    return review(w, user).finally(() => w.wait(-DAY));
  });
  await add("has a linked bank", (user) => bank(user, { ...linkedLongAgo, ...synced }));
  await add("has just linked a bank", (user) => bank(user, {}));
  await add("has a bank that fails since yesterday", (user) => bank(user, { ...linkedLongAgo, ...synced, status: "error" }));
  await add("has a bank that delivers nothing any more", (user) => bank(user, { ...linkedLongAgo, ...stoppedSyncing, status: "error" }), { reminded: true });
  await add("may no longer reconnect their bank", async (user) => {
    const space = await createSpace(db, await w.person("owner", { devices: [] }), [user]);
    const become = (role) => w.rows("update public.household_members set role = $1 where household_id = $2 and user_id = $3", [role, space, user]);
    await become("admin"); // A plain member could not link one.
    await bank(user, { ...linkedLongAgo, ...stoppedSyncing, status: "needs_reauth", household_id: space });
    await become("member");
  }, { reminded: true });
  await add("has a bank but no Plus any more", (user) => bank(user, { ...linkedLongAgo, ...synced }, false), { reminded: true });
  await add("has removed their bank", (user) => bank(user, { status: "disabled", item_status: "removed", removed_at: "2027-01-15T00:00:00Z" }), { reminded: true });

  // They do not want it, or cannot receive it.
  await add("switched reminders off", (user) => w.switchReminders(user, false));
  await add("switched reminders off and on", async (user) => {
    await w.switchReminders(user, false);
    await w.switchReminders(user, true);
  }, { reminded: true });
  await add("switched a Space's nudges off", async (user) => {
    const space = await createSpace(db, user);
    await w.rows("update public.sharing_prefs set enable_nudges = false where user_id = $1 and household_id = $2", [user, space]);
  });
  await add("has no device", () => {}, { devices: [] });
  await add("signed out", (user) => w.rows("update public.devices set is_active = false where user_id = $1", [user]));
  await add("has no settings yet", (user) => w.rows("delete from public.user_contacts where user_id = $1", [user]), { reminded: true });

  // Personal, a Private Space and a Shared Space.
  const shared = {};
  for (const [name, options] of Object.entries({
    "partner keeps the shared Space": {},
    "partner only added a private entry": { reminded: true },
    "partner's entry has no scope": { reminded: true },
    "partner stopped as well": { reminded: true },
    "partner logs where they do not": { reminded: true },
    "left the Space the partner keeps": { reminded: true },
    "alone in a Private Space": { reminded: true },
  })) {
    const user = await add(name, () => {}, { log: null, ...options });
    shared[name] = await partner(user, { ownEntry: name !== "partner logs where they do not" });
    if (name === "partner logs where they do not") await w.log(user);
  }
  const partnerLogs = (name, fields) =>
    w.log(shared[name].other, { household_id: shared[name].space, privacy_scope: "full", ...fields });
  setUp["partner keeps the shared Space"][1] = () => partnerLogs("partner keeps the shared Space");
  setUp["partner only added a private entry"][1] = () => partnerLogs("partner only added a private entry", { privacy_scope: "private" });
  setUp["partner's entry has no scope"][1] = () => partnerLogs("partner's entry has no scope", { privacy_scope: null });
  setUp["partner logs where they do not"][1] = () => partnerLogs("partner logs where they do not");
  setUp["left the Space the partner keeps"][1] = async (user) => {
    await partnerLogs("left the Space the partner keeps");
    await w.rows("update public.households set owner_id = $1 where id = $2", [shared["left the Space the partner keeps"].other, shared["left the Space the partner keeps"].space]);
    await w.rows("delete from public.household_members where user_id = $1", [user]);
  };
  setUp["alone in a Private Space"][1] = async () => {
    const { space, other } = shared["alone in a Private Space"];
    await w.rows("delete from public.household_members where household_id = $1 and user_id = $2", [space, other]);
    await w.rows("update public.households set is_portfolio = true where id = $1", [space]);
  };

  // New to Moneko, invited into a Space that somebody else keeps.
  const invited = await add("new in a kept Space", () => partnerLogs("new"), { log: null });
  shared.new = await partner(invited, { ownEntry: false });

  w.at(START + 4 * DAY);
  w.wait(-HOUR);
  await w.open(setUp["opened Moneko four days before"][0]);
  w.at(START + 5 * DAY);
  for (const [user, change] of Object.values(setUp)) await change(user);
  await w.rows("delete from net.requests");

  w.at(START + 7 * DAY + 10 * MINUTE);
  assert.deepEqual(await w.run(), Object.keys(setUp).filter((name) => !quiet.includes(name)).sort());
  assert.deepEqual(w.reports, []);
});

test("a confirmed recurring payment counts for who confirmed it, not for who set it up", async (t) => {
  const w = await world(t);
  const [ana, ben] = [await w.person("ana"), await w.person("ben")];
  const [cleo, dan] = [await w.person("cleo"), await w.person("dan")];
  const day = "2027-01-14";
  const series = {};
  for (const [owner, member, lastEntry] of [[ana, ben, "Personal"], [cleo, dan, "Space"]]) {
    const space = await createSpace(w.db, owner, [member]);
    series[member] = await w.log(owner, {
      household_id: space, date: day, is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day },
    });
    w.wait(MINUTE);
    await w.log(owner, { household_id: lastEntry === "Space" ? space : null });
    await w.log(member);
  }
  w.at(START + 5 * DAY);
  for (const [member, id] of Object.entries(series))
    await w.rows("select public.confirm_recurring_occurrence_v1($1, $2, $3, $3, 3000, null, null, null, null, null, false)", [member, id, day]);
  const authors = await w.rows("select distinct user_id from public.expenses where parent_recurring_id is not null");
  assert.deepEqual(authors.map((row) => row.user_id).sort(), [ana, cleo].sort(), "the payments stay with their series");
  await w.rows("delete from public.notification_events"); // What the confirmation tells the other one.
  await w.rows("delete from net.requests");
  const first = Object.entries(await w.over(8)).map(([name, [[day]]]) => [name, day]);
  assert.deepEqual(Object.fromEntries(first), {
    ana: 2, // Seven days after her own last entry.
    ben: 7, // Seven days after he confirmed.
    cleo: 7, // Until then, Dan kept the Space up to date in which she logged last.
    dan: 7,
  });
});

test("whoever gave up more than two months ago is left alone", async (t) => {
  const w = await world(t);
  const gone = await w.person("gone");
  const nearly = await w.person("nearly");
  await w.log(gone);
  w.wait(3 * DAY);
  await w.log(nearly);
  w.wait(58 * DAY);
  assert.deepEqual(await w.run(), ["nearly"]);
});

// The reminder to log: when

test("the reminder comes once, at the hour somebody usually logs, in daytime on their own clock", async (t) => {
  const w = await world(t);
  for (const [name, zone, logged] of [
    ["India", "Asia/Kolkata", "05:00"], // 10:30 there
    ["an offset", "UTC+07:00", "02:30"], // 09:30 there
    ["New York at 23:30", "America/New_York", "04:30"], // 20:00 there is 01:00
    ["Paris at 05:10", "Europe/Paris", "04:10"], // 09:00 there is 08:00
    ["no time zone", null, "23:50"], // they were up then
  ]) {
    w.at(Date.parse(`2027-01-12T${logged}:00Z`));
    await w.log(await w.person(name, { zone }));
  }
  w.at(Date.parse("2027-01-19T00:00:00Z"));
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  const at = Object.entries(await w.over(2, hours)).map(([name, pushes]) => [name, pushes.map(([day, time]) => `${day} ${time}`)]);
  assert.deepEqual(Object.fromEntries(at), {
    India: ["0 05:00"],
    "an offset": ["0 02:30"],
    "New York at 23:30": ["1 01:00"],
    "Paris at 05:10": ["0 08:00"],
    "no time zone": ["1 00:00"],
  });
  const days = await w.rows(`select payload->>'step' step, local_date::text from public.notification_events order by created_at`);
  assert.deepEqual(days.map((row) => row.local_date), ["2027-01-19", "2027-01-19", "2027-01-19", "2027-01-19", "2027-01-19"],
    "the day it belongs to is the day of their hour, also after midnight");
});

test("two runs at the same moment remind nobody twice", async (t) => {
  const w = await world(t);
  await w.log(await w.person("ana"));
  w.at(START + 7 * DAY);
  await Promise.all([w.job(), w.job()]);
  await w.job();
  await w.webhooks();
  await w.webhooks();
  assert.deepEqual(w.received(), ["ana"]);
});

// What is waiting is checked again

test("a reminder that is waiting is not sent once its reason has gone", async (t) => {
  const w = await world(t);
  const changes = {
    "nothing changed": () => {},
    "logged something": (user) => w.log(user),
    // Entered without a connection two days before, on the server now.
    "synced an older entry": (user) => w.log(user, { date: "2027-01-16", created_at: "2027-01-16T08:00:00Z" }),
    "opened Moneko": (user) => w.open(user),
    "switched reminders off": (user) => w.switchReminders(user, false),
  };
  const people = {};
  for (const name of Object.keys(changes)) await w.log((people[name] = await w.person(name)));
  w.at(START + 7 * DAY);
  w.firebaseDown = true;
  assert.deepEqual(await w.run(), []);
  assert.equal((await w.events("log_expense_reminder")).filter((row) => !row.is_sent).length, 5);
  w.firebaseDown = false;
  w.wait(12 * MINUTE);
  for (const [name, change] of Object.entries(changes)) await change(people[name]);
  assert.deepEqual(await w.fallback(), ["nothing changed"]);
  const [{ notification }] = w.last;
  assert.equal(notification.title, LAPSED[0], "the retry says the same");
  w.wait(12 * MINUTE);
  assert.deepEqual(await w.fallback(), []);
  const withdrawn = (await w.events("log_expense_reminder")).filter((row) => row.delivery_error?.startsWith("Withdrawn"));
  assert.deepEqual(withdrawn.map((row) => [row.is_sent, row.delivery_error]), Array(4).fill([true, "Withdrawn: no longer needed"]));
});

test("somebody who logs between the job and the push gets nothing", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  await w.log(ana);
  w.at(START + 7 * DAY);
  await w.job();
  await w.log(ana);
  await w.webhooks();
  assert.deepEqual(w.received(), []);
});

test("a reminder that could not be sent within its hour is dropped, and comes the next day", async (t) => {
  const w = await world(t);
  await w.log(await w.person("ana"));
  w.at(START + 7 * DAY);
  w.firebaseDown = true;
  await w.run();
  w.firebaseDown = false;
  w.wait(61 * MINUTE);
  assert.deepEqual(await w.fallback(), []);
  assert.equal((await w.events("log_expense_reminder"))[0].delivery_error, "Withdrawn: too late");
  w.at(START + 8 * DAY);
  assert.deepEqual(await w.run(), ["ana"]);
  assert.equal(w.last[0].notification.title, LAPSED[0], "it was not one of the three");
});

// What reaches the phone

test("the push names nothing they once logged, expires within the hour, and opens the entry", async (t) => {
  const w = await world(t);
  for (const [name, options] of [
    ["phone", { devices: ["ios"], language: "fr" }],
    ["computer", { devices: ["web"] }],
  ]) await w.log(await w.person(name, options));
  const check = (messages) => {
    const [computer, phone] = messages.sort((a, b) => a.token.localeCompare(b.token));
    assert.deepEqual(phone.notification, {
      title: "Quelque chose à ajouter ?",
      body: "Ajoutez vos dépenses récentes pour garder un suivi à jour.",
    });
    assert.equal(phone.android.ttl, "3600s");
    assert.equal(phone.apns.headers["apns-expiration"], String(Math.floor(Date.now() / 1000) + 3600));
    assert.equal(computer.notification, undefined);
    assert.equal(computer.data.title, LAPSED[0]);
    assert.deepEqual(computer.webpush.headers, { TTL: "3600" });
    for (const message of messages) {
      assert.equal(message.data.event_type, "log_expense_reminder");
      assert.equal(message.data.deep_link, "moneko://expenses/log");
      assert.equal(message.apns.payload.deep_link, "moneko://expenses/log");
      assert.doesNotMatch(JSON.stringify(message), /clinic|Example|1234|health|EUR/);
    }
  };
  w.at(START + 7 * DAY);
  await w.run();
  check(w.last);
  // The other sender.
  w.at(START + 14 * DAY - HOUR);
  await w.rows("delete from public.notification_events");
  w.at(START + 14 * DAY);
  w.firebaseDown = true;
  await w.run();
  w.firebaseDown = false;
  w.wait(12 * MINUTE);
  await w.fallback();
  check(w.last);
});

test("other pushes keep waiting for a phone as before", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  const ben = await w.person("ben");
  const space = await createSpace(w.db, ana, [ben]);
  await w.rows("insert into public.notification_events(household_id, user_id, event_type) values ($1, $2, 'member_joined')", [space, ana]);
  await w.webhooks();
  const [message] = w.pushes;
  assert.equal(message.android.ttl, undefined);
  assert.equal(message.apns.headers["apns-expiration"], undefined);
});

// Spaces

test("news from a Space does not reach somebody who has left it, a settlement does", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  const ben = await w.person("ben");
  const space = await createSpace(w.db, ana, [ben]);
  const queue = (type, user) => w.rows(
    `insert into public.notification_events(household_id, user_id, event_type, payload)
     values ($1, $2, $3::text::public.notification_event_type, '{"expense_data": {"amount_cents": 1234, "currency": "EUR"}}')`,
    [space, user, type],
  );
  const news = [
    "expense_added", "expense_edited", "expense_deleted", "income_added", "income_edited", "income_acknowledged",
    "split_created", "member_reminded", "member_joined", "invite_accepted",
  ];
  const kept = ["split_settled", "member_removed"];
  for (const type of [...news, ...kept]) for (const user of [ana, ben]) await queue(type, user);
  await w.rows("delete from public.household_members where household_id = $1 and user_id = $2", [space, ben]);
  await w.webhooks();
  const received = (name) => w.pushes.filter(({ token }) => token === name).map(({ data }) => data.event_type).sort();
  assert.deepEqual(received("ana"), [...news, ...kept].sort());
  assert.deepEqual(received("ben"), [...kept].sort());
  const [{ count }] = await w.rows(
    "select count(*)::int from public.notification_events where user_id = $1 and delivery_error = 'Withdrawn: recipient left the Space'", [ben]);
  assert.equal(count, news.length);
});

test("each member switches off what the others enter in one Space, and nothing else", async (t) => {
  const w = await world(t);
  const [ana, ben, cleo] = [await w.person("ana"), await w.person("ben"), await w.person("cleo")];
  const [trip, home] = [await createSpace(w.db, ana, [ben, cleo]), await createSpace(w.db, ben, [ana])];
  const transactions = [
    "expense_added", "expense_edited", "expense_deleted", "income_added", "income_edited", "income_acknowledged", "split_created",
  ];
  const others = ["member_reminded", "member_joined", "invite_accepted", "split_settled"];
  // As both apps save it. Ben has no row yet: he joined before they existed.
  await w.rows("delete from public.sharing_prefs where user_id = $1", [ben]);
  const choose = (actor, user, enabled) => asUser(w.db, actor,
    `insert into public.sharing_prefs(user_id, household_id, notify_transactions) values ($1, $2, $3)
     on conflict (user_id, household_id) do update set notify_transactions = excluded.notify_transactions`, [user, trip, enabled]);
  await choose(ben, ben, true);
  await choose(ben, ben, false);
  await assert.rejects(choose(ben, cleo, false), /row-level security/);

  const received = async (space) => {
    for (const type of [...transactions, ...others]) for (const user of space === trip ? [ben, cleo] : [ben])
      await w.rows(
        `insert into public.notification_events(household_id, user_id, event_type, payload)
         values ($1, $2, $3::text::public.notification_event_type, '{"expense_data": {"amount_cents": 1234, "currency": "EUR"}}')`,
        [space, user, type]);
    await w.webhooks();
    const seen = {};
    for (const { token, data } of w.pushes.splice(0)) (seen[token] ??= []).push(data.event_type);
    return Object.fromEntries(Object.entries(seen).map(([name, types]) => [name, types.sort()]));
  };
  const all = [...transactions, ...others].sort();
  assert.deepEqual(await received(trip), { ben: [...others].sort(), cleo: all });
  assert.deepEqual(await received(home), { ben: all });
  const [{ count }] = await w.rows(
    "select count(*)::int from public.notification_events where user_id = $1 and delivery_error = 'Withdrawn: switched off'", [ben]);
  assert.equal(count, transactions.length);
  await choose(ben, ben, true);
  assert.deepEqual(await received(trip), { ben: all, cleo: all });
});

test("what somebody set for one Space does not decide about pushes that belong to no Space", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  const space = await createSpace(w.db, ana);
  await w.rows("update public.sharing_prefs set enable_nudges = false where user_id = $1", [ana]);
  await w.rows("insert into public.notification_events(user_id, event_type) values ($1, 'capture_plus_required')", [ana]);
  await w.rows("insert into public.notification_events(user_id, household_id, event_type, payload) values ($1, $2, 'member_reminded', '{}')", [ana, space]);
  await w.rows("delete from net.requests");
  w.wait(12 * MINUTE);
  await w.fallback();
  assert.deepEqual(w.last.map(({ data }) => data.event_type), ["capture_plus_required"]);
});

// Banks

test("a bank that must be reconnected is told to the person who linked it, twice at most", async (t) => {
  const w = await world(t);
  const linked = {};
  const link = async (name, fields = {}, { plus = true, ...options } = {}) => {
    const user = await w.person(name, options);
    if (plus) await grantPlus(w.db, user);
    linked[name] = { user, bank: newId() };
    await w.rows(
      `insert into public.bank_connections(id, user_id, plaid_item_id, status, item_status, relink_state, removed_at)
       select $1, $2, $3, coalesce(r.status, 'active'), r.item_status, r.relink_state, r.removed_at
       from jsonb_populate_record(null::public.bank_connections, $4) r`,
      [linked[name].bank, user, newId(), fields],
    );
    return user;
  };
  await link("fine");
  await link("signed out by the bank", { status: "needs_reauth" });
  await link("expired", { status: "needs_reauth", item_status: "pending_relink" });
  await link("about to expire", { relink_state: "required" });
  await link("removed", { status: "disabled", item_status: "removed", removed_at: "2027-01-01T00:00:00Z" });
  await link("no phone", { status: "needs_reauth" }, { devices: [] });
  await link("Plus has ended", { status: "needs_reauth" }, { plus: false }); // The server would refuse them.
  const admin = await w.person("owner", { devices: [] });
  await grantPlus(w.db, admin);
  for (const role of ["admin", "member"]) {
    const user = await link(role, { status: "needs_reauth" });
    const space = await createSpace(w.db, admin, [user]);
    await w.rows("update public.household_members set role = $3 where household_id = $1 and user_id = $2", [space, user, role]);
    await w.rows("update public.bank_connections set household_id = $2 where user_id = $1", [user, space]);
  }
  const waiting = ["about to expire", "admin", "expired", "signed out by the bank"];
  await w.rows(
    "insert into public.bank_connections(user_id, plaid_item_id, status) values ($1, $2, 'needs_reauth')",
    [linked.expired.user, newId()],
  );

  assert.deepEqual(await w.run(), waiting, "one push, however many banks wait");
  const message = w.last.find(({ token }) => token === "about to expire");
  assert.deepEqual(message.notification, {
    title: "Reconnect your bank",
    body: "The connection needs to be renewed so your transactions stay up to date.",
  });
  assert.equal(message.data.deep_link, `moneko://bank-connections?connection_id=${linked["about to expire"].bank}`);
  assert.equal(message.data.household_id, "");
  assert.equal(message.android.ttl, "28800s");

  // One of them reconnects before the second push.
  await w.rows("update public.bank_connections set relink_state = null where user_id = $1", [linked["about to expire"].user]);
  await w.rows("update public.subscriptions set current_period_end = now() + interval '1 year'");
  const seen = Object.entries(await w.over(100))
    .map(([name, pushes]) => [name, pushes.filter(([, , title]) => title === "Reconnect your bank").map(([day]) => day)])
    .filter(([, days]) => days.length);
  // After two months, a bank that still waits is worth another mention.
  assert.deepEqual(Object.fromEntries(seen), {
    admin: [7, 60, 67], expired: [7, 60, 67], "signed out by the bank": [7, 60, 67],
  });
});

test("a bank push that is waiting is dropped once the bank is connected again", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  await grantPlus(w.db, ana);
  await w.rows("insert into public.bank_connections(user_id, plaid_item_id, status) values ($1, 'item', 'needs_reauth')", [ana]);
  await w.job();
  await w.rows("update public.bank_connections set status = 'active' where user_id = $1", [ana]);
  await w.webhooks();
  assert.deepEqual(w.received(), []);
  assert.equal((await w.events("bank_sign_in_required"))[0].delivery_error, "Withdrawn: no longer needed");
});

// Email imports

/** A review as resend-inbound-webhook stores it, open for 72 hours from now. */
async function review(w, user, { status = "pending", secret = newId() } = {}) {
  const [event, id] = [newId(), newId()];
  await w.rows(
    `insert into public.email_import_events(id, provider_email_id, sender_email, normalized_sender_email, user_id, status)
     values ($1::uuid, $1::text, 'a@example.test', 'a@example.test', $2, 'awaiting_review')`,
    [event, user],
  );
  await w.rows(
    `insert into public.email_import_reviews(id, email_import_event_id, user_id, token_hash, status, expires_at)
     values ($1, $2, $3, $4, $5, now() + interval '72 hours')`,
    [id, event, user, createHash("sha256").update(secret).digest("hex"), status],
  );
  return id;
}

test("an email import that still waits is mentioned once more on its last day", async (t) => {
  const w = await world(t);
  const people = {};
  for (const [name, options] of Object.entries({
    waiting: {},
    "night in New York": { zone: "America/New_York" }, // 05:20 there
    "no time zone": { zone: null },
    done: {},
    "no phone": { devices: [] },
  })) people[name] = await w.person(name, options);
  w.wait(30 * DAY); // Not new any more: no reminder to log a first expense.
  for (const [name, user] of Object.entries(people)) await review(w, user, { status: name === "done" ? "completed" : "pending" });
  const hours = Array.from({ length: 24 }, (_, hour) => hour);
  const seen = await w.over(4, hours);
  assert.deepEqual(
    Object.fromEntries(Object.entries(seen).map(([name, pushes]) => [name, pushes.map(([day, time]) => `${day} ${time}`)])),
    { waiting: ["2 10:30"], "night in New York": ["2 14:00"], "no time zone": ["2 10:30"] },
  );
});

test("a new account that starts with an email import is not asked for a first expense at the same time", async (t) => {
  const w = await world(t);
  await review(w, await w.person("ana"));
  assert.deepEqual(await w.over(7), {
    ana: [[2, "10:30", "Transactions waiting for your review"], [5, "10:30", FIRST[0]]],
  });
});

test("the reminder of an email import opens it, says when it ends, and is dropped once it is done", async (t) => {
  const w = await world(t);
  const [first, second] = [await review(w, await w.person("ana")), await review(w, await w.person("ben"))];
  w.wait(50 * HOUR);
  await w.job();
  await w.rows("update public.email_import_reviews set status = 'completed' where id = $1", [second]);
  await w.webhooks();
  assert.deepEqual(w.received(), ["ana"]);
  const [message] = w.last;
  assert.equal(message.notification.title, "Transactions waiting for your review");
  assert.equal(message.data.deep_link, `moneko://import-review/${first}`);
  assert.equal(message.android.ttl, `${22 * 3600}s`, "a phone that is off until then hears nothing");
  assert.doesNotMatch(JSON.stringify(message), /token_hash|@example/);
});

test("a review opens from the push for its signed-in owner, for others only with the secret of the email", async (t) => {
  const w = await world(t);
  const [ana, ben] = [await w.person("ana"), await w.person("ben")];
  Object.assign(w.sessions, { ana, ben });
  const secret = "s".repeat(43);
  const id = await review(w, ana, { secret });
  const inspect = await w.load("email-import-review-inspect");
  const open = async (session, token) => {
    const headers = { "content-type": "application/json", ...(session ? { Authorization: `Bearer ${session}` } : {}) };
    const { status, body } = await inspect(headers, { reviewId: id, token });
    return [status, body.status];
  };
  assert.deepEqual(await open("ana"), [200, "pending"]);
  assert.deepEqual(await open("ben"), [404, "invalid"]);
  assert.deepEqual(await open(null), [401, "invalid"]);
  assert.deepEqual(await open("ended"), [401, "invalid"]);
  assert.deepEqual(await open(null, secret), [200, "pending"]);
  assert.deepEqual(await open("ana", "x".repeat(43)), [404, "invalid"]);
  assert.deepEqual(w.reports, []);
});

// Captured payments that need Plus

test("a captured payment that needs Plus is explained once a week, not at every payment", async (t) => {
  const w = await world(t);
  const [ana, ben] = [await w.person("ana"), await w.person("ben")];
  const pay = (userId) => queueCapturePlusRequiredNotification({
    supabase: w.supabase, userId, captureSource: "android_notification",
  });
  for (const user of [ana, ana, ben]) await pay(user);
  w.wait(6 * DAY);
  await pay(ana);
  await w.webhooks();
  assert.deepEqual(w.received(), ["ana", "ben"]);
  w.wait(DAY + MINUTE);
  await pay(ana);
  await w.webhooks();
  assert.deepEqual(w.received(), ["ana"]);
});

test("who has turned AI off hears once a week that captured notifications are not read", async (t) => {
  const w = await world(t);
  const [ana, ben] = [await w.person("ana"), await w.person("ben")];
  const capture = (userId) => queueCaptureAiOffNotification({ supabase: w.supabase, userId });
  // Another reason they were given lately does not hide this one.
  await queueCapturePlusRequiredNotification({ supabase: w.supabase, userId: ana, captureSource: "android_notification" });
  await w.webhooks();
  w.received();
  for (const user of [ana, ana, ben]) await capture(user);
  w.wait(6 * DAY);
  await capture(ana);
  await w.webhooks();
  assert.deepEqual(w.received(), ["ana", "ben"]);
  assert.deepEqual([...new Set(w.last.map(({ data }) => data.event_type))], ["capture_ai_off"]);
  w.wait(DAY + MINUTE);
  await capture(ana);
  await w.webhooks();
  assert.deepEqual(w.received(), ["ana"]);
});

// The switch

test("everybody switches their own reminders, also without a settings row, and nobody else's", async (t) => {
  const w = await world(t);
  const ana = await w.person("ana");
  const ben = await w.person("ben");
  const read = (reader) => asUser(w.db, reader, "select user_id, logging_reminders_enabled enabled from public.user_contacts");
  assert.deepEqual(await read(ana), [{ user_id: ana, enabled: true }]);
  assert.deepEqual(await w.switchReminders(ana, false), [{ enabled: false }]);
  assert.deepEqual(await read(ana), [{ user_id: ana, enabled: false }]);
  assert.deepEqual(await read(ben), [{ user_id: ben, enabled: true }]);
  await asUser(w.db, ana, "update public.user_contacts set logging_reminders_enabled = true").catch(() => {});
  assert.deepEqual(await read(ana), [{ user_id: ana, enabled: false }], "only through the function");

  await w.rows("delete from public.user_contacts where user_id = $1", [ben]);
  await w.switchReminders(ben, false);
  assert.deepEqual(await read(ben), [{ user_id: ben, enabled: false }]);

  await assert.rejects(w.switchReminders(ana, null), { code: "22004" });
  await assert.rejects(w.db.exec("set role anon; select public.set_logging_reminders_enabled_v1(false)"), { code: "42501" });
  await w.db.exec("reset role");
  for (const call of [
    "enqueue_log_expense_reminders_v1()", "enqueue_bank_sign_in_reminders_v1()", "enqueue_email_import_review_reminders_v1()",
    `log_expense_reminder_need_v1('${ben}', now())`, `recorded_entries_v1('${ben}', now())`, `bank_sign_in_needed_v1('${ben}')`,
    `is_decent_hour_v1('${ben}', now(), now())`,
  ]) await assert.rejects(asUser(w.db, ana, `select public.${call}`), { code: "42501" }, call);
});

test("linking WhatsApp or Telegram does not switch the reminders on again", async (t) => {
  const w = await world(t);
  for (const [app, chat, merged] of [[false, true, false], [true, false, false], [true, true, true]]) {
    const user = await w.person("ana");
    await w.rows("update public.user_contacts set logging_reminders_enabled = $2 where user_id = $1", [user, app]);
    const [{ id: other }] = await w.rows(
      "insert into public.user_contacts(telegram_user_id, logging_reminders_enabled) values ($1, $2) returning id",
      [newId(), chat],
    );
    const [{ id }] = await w.rows("select id from public.user_contacts where user_id = $1", [user]);
    const [{ reply }] = await w.rows("select public.merge_user_contacts($1, $2) reply", [id, other]);
    assert.equal(reply.success, true, JSON.stringify(reply));
    assert.deepEqual(await w.rows("select logging_reminders_enabled enabled from public.user_contacts where user_id = $1", [user]), [{ enabled: merged }]);
  }
});

// The job

test("one kind of reminder that fails is reported and does not hold up the others", async (t) => {
  const w = await world(t);
  await review(w, await w.person("ana"));
  w.wait(50 * HOUR);
  w.intercept = ({ name }) => name === "enqueue_log_expense_reminders_v1"
    ? { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } }
    : undefined;
  const failed = await w.call({ apikey: SECRET });
  assert.deepEqual([failed.status, failed.body], [500, { ok: false, queued: { logExpense: null, bankSignIn: 0, emailImportReview: 1 } }]);
  assert.deepEqual(w.reports, ["LOG_REMINDERS_NOT_QUEUED"]);
  assert.equal((await w.call({})).status, 401);
  assert.equal((await w.call({ apikey: "sb_secret_other" })).status, 401);
});
