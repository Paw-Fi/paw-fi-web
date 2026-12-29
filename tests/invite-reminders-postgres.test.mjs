// Invite reminders (second review, point 12). The real reminder function, the
// real mail and push code and the whole shipped schema run in-process; only
// the mail provider, Firebase and the clock are stand-ins.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { getLocalTimeMinutes, isInQuietHours } from "../supabase/functions/shared/timezone.ts";
import { hybridSupabase, runOnPostgres } from "./e2e-harness.mjs";
import { asUser, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse("2026-12-07T12:00:00Z");
const INTERNAL = "internal-key";
const SECRET = "sb_secret_test";
const FIREBASE = JSON.stringify({
  project_id: "test",
  client_email: "push@example.test",
  private_key_id: "1",
  private_key: generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  }).privateKey,
});

async function world(t) {
  const db = await fullSchema(t);
  // The database reads the same clock.
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  await db.query(
    `insert into vault.decrypted_secrets values ('supabase_url', 'http://local'),
       ('internal_service_secret', $1), ('notification_internal_secret_key', $2)`,
    [INTERNAL, SECRET],
  );

  const w = { db, rows, mails: [], pushes: [], reports: [], refused: new Set(), firebaseDown: false, intercept: null };
  w.wait = (time) => t.mock.timers.setTime(Date.now() + time);
  w.at = (time) => t.mock.timers.setTime(time);

  const network = async (input, options = {}) => {
    const url = new URL(input);
    if (url.hostname === "api.resend.com") {
      const mail = JSON.parse(options.body);
      if (w.refused.has(mail.to)) return Response.json({ message: "no such mailbox" }, { status: 422 });
      w.mails.push(mail);
      return Response.json({ id: "mail" });
    }
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "token" });
    if (url.hostname === "fcm.googleapis.com") {
      if (w.firebaseDown) return Response.json({ error: { message: "down" } }, { status: 503 });
      w.pushes.push(JSON.parse(options.body).message);
      return Response.json({ name: "push" });
    }
    if (url.pathname.startsWith("/rest/v1/")) {
      const { select, order: _order, limit: _limit, ...where } = Object.fromEntries(url.searchParams);
      const [[column, value]] = Object.entries(where);
      return Response.json(await rows(
        `select ${select} from public.${url.pathname.slice("/rest/v1/".length)} where ${column}::text = $1`,
        [value.slice("eq.".length)],
      ));
    }
    throw new Error(`Unexpected request to ${url}`);
  };
  const supabase = hybridSupabase(db, {
    script: async (request) => {
      const answer = await w.intercept?.(request);
      if (answer !== undefined) return answer;
      // The Space of each invitation travels with it.
      const embed = /,\s*households!inner\(([^)]*)\)/.exec(request.columns ?? "");
      if (!embed) return runOnPostgres(db, request);
      const found = await runOnPostgres(db, { ...request, columns: request.columns.replace(embed[0], "") });
      for (const row of found.data ?? [])
        [row.households] = await rows(`select ${embed[1]} from public.households where id = $1`, [row.household_id]);
      return found;
    },
  });
  const load = async (name) => {
    let handler;
    await loadModule(`${name}/index.ts`, {
      env: {
        SUPABASE_URL: "http://local",
        SUPABASE_SECRET_KEYS: JSON.stringify({ default: SECRET }),
        INTERNAL_SERVICE_SECRET: INTERNAL,
        RESEND_API_KEY: "test",
        FIREBASE_PROJECT_ID: "test",
        FIREBASE_SERVICE_ACCOUNT_JSON: FIREBASE,
      },
      globals: { fetch: network, setTimeout: (run) => void setImmediate(run) },
      stubs: {
        "https://deno.land/std@0.168.0/http/server.ts": { serve: (callback) => (handler = callback) },
        "https://esm.sh/@supabase/supabase-js@2": supabase,
        [SUPABASE_JS]: supabase,
        "shared/edge-error-alert.ts": { reportEdgeFunctionError: async ({ code }) => w.reports.push(code) },
      },
    });
    return async (headers, body = {}) => {
      const response = await handler(new Request(`http://local/functions/v1/${name}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }));
      return { status: response.status, body: await response.json() };
    };
  };
  const [reminders, push, fallback] = await Promise.all([
    load("households-process-invite-reminders"),
    load("households-send-push-notification"),
    load("households-process-notifications"),
  ]);

  /** One run of the job, without the pushes it leaves to the database webhook. */
  w.job = async (body) => {
    const result = await reminders({ "X-Moneko-Internal-Key": INTERNAL }, body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  };
  /** The database webhooks of all new rows. */
  w.webhooks = async () => {
    for (const { headers, body } of await rows("delete from net.requests returning headers, body"))
      await push(headers, body);
  };
  /** The worker that sends what the webhook could not. */
  w.fallback = async () => {
    const result = await fallback({ apikey: SECRET });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  /** What has reached people since the last call; `w.last` keeps the contents. */
  w.received = () => {
    w.last = { mails: w.mails.splice(0), pushes: w.pushes.splice(0) };
    return [
      ...w.last.mails.map((mail) => `email ${mail.to}`),
      ...w.last.pushes.map((message) => `push ${message.token}`),
    ].sort();
  };
  /** One run of the job and everything people receive from it. */
  w.run = async (body) => {
    await w.job(body);
    await w.webhooks();
    return w.received();
  };

  w.person = async (name, { email = `${name}@example.test`, language = "en", zone = "UTC", devices = ["phone"] } = {}) => {
    const id = await createUser(db, email);
    await db.query("update public.users set full_name = $2, email = $3 where id = $1", [id, `Name of ${name}`, email]);
    await db.query("delete from public.user_contacts where user_id = $1", [id]);
    await db.query(
      "insert into public.user_contacts(user_id, preferred_language, preferred_timezone) values ($1, $2, $3)",
      [id, language, zone],
    );
    for (const device of devices)
      await db.query("insert into public.devices(user_id, push_token, platform) values ($1, $2, 'android')", [id, `${name} ${device}`]);
    return id;
  };
  /** An invitation sent now; `days` is how long it is valid, null for no end. */
  w.invite = async (space, host, address, { days = 14, reusable = false } = {}) => {
    const id = newId();
    await db.query(
      `insert into public.invites(id, token, household_id, inviter_id, invited_email, is_reusable, expires_at)
       values ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))`,
      [id, `token-${id}`, space, host, address, reusable, days],
    );
    return id;
  };
  /** Someone opens an invitation, stored as households-accept-invite does. */
  w.accept = async (invite, user) => {
    const [{ token, household_id, inviter_id }] = await rows("select * from public.invites where id = $1", [invite]);
    const [{ reply }] = await rows("select public.households_accept_invite_v1($1, $2) reply", [token, user]);
    assert.equal(reply.success, true, JSON.stringify(reply));
    const [event] = await rows(
      `insert into public.notification_events(household_id, user_id, event_type, payload)
       values ($1, $2, 'invite_accepted', jsonb_build_object('invite_id', $3::uuid)) returning id`,
      [household_id, inviter_id, invite],
    );
    // Its own push is not the subject here.
    await db.query("delete from net.requests where body->>'notification_event_id' = $1", [event.id]);
    await db.query("update public.notification_events set is_sent = true, sent_at = now() where id = $1", [event.id]);
  };
  w.leave = (space, user) =>
    db.query("delete from public.household_members where household_id = $1 and user_id = $2", [space, user]);
  w.reminded = async (invite) =>
    (await rows("select reminder_count from public.invites where id = $1", [invite]))[0].reminder_count;
  let serial = 0;
  /** A Space, its owner, somebody they invite, and the invitation, sent now. */
  w.invitation = async ({ host = {}, guest = {}, address, days } = {}) => {
    const n = ++serial;
    const s = { address: address ?? `guest${n}@example.test`, everyone: [`email host${n}@example.test`, `push host${n} phone`] };
    s.host = await w.person(`host${n}`, host);
    s.space = await createSpace(db, s.host, [], `Space ${n}`);
    await db.query("update public.household_members set created_at = now() - interval '1 year' where household_id = $1", [s.space]);
    if (guest) {
      s.guest = await w.person(`guest${n}`, { email: s.address, ...guest });
      for (const device of guest.devices ?? ["phone"]) s.everyone.push(`push guest${n} ${device}`);
    }
    s.everyone = [...s.everyone, `email ${s.address.trim()}`].sort();
    s.hostOnly = s.everyone.filter((line) => line.includes("host"));
    s.id = await w.invite(s.space, s.host, s.address, { days });
    return s;
  };
  w.clear = async () => {
    await db.exec("delete from public.invites; delete from public.notification_events; delete from net.requests");
  };
  return w;
}

// Who gets what

test("both sides get a push on every device and an email, at every reminder", async (t) => {
  const w = await world(t);
  const s = await w.invitation({ days: 14, guest: { devices: ["phone", "tablet"] } });
  for (const day of [3, 7, 12]) {
    w.at(START + day * DAY - HOUR);
    assert.deepEqual(await w.run(), [], `an hour before day ${day}`);
    w.at(START + day * DAY);
    assert.deepEqual(await w.run(), s.everyone, `day ${day}`);
  }
  assert.equal(await w.reminded(s.id), 3);
  assert.deepEqual(w.reports, []);
});

test("somebody without an account gets one email, the first; the inviter hears every time", async (t) => {
  const w = await world(t);
  const s = await w.invitation({ days: 14, guest: null });
  for (const [day, expected] of [[3, s.everyone], [7, s.hostOnly], [12, s.hostOnly]]) {
    w.at(START + day * DAY);
    assert.deepEqual(await w.run(), expected, `day ${day}`);
  }
});

test("everybody reads their own language, in the push and in the email", async (t) => {
  const w = await world(t);
  const s = await w.invitation({ host: { language: "ru" }, guest: { language: "ja" } });
  for (const [day, host, guest] of [
    [3, "3 дня назад", ["Name of host1さんからの招待", "Name of host1さんからSpace 1への招待が届きました"]],
    [7, "7 дней назад", ["Name of host1さんからの招待はまだ有効です", "リマインダー：Space 1への招待はまだ有効です"]],
    [12, "12 дней назад", ["招待の有効期限が近づいています", "リマインダー：Space 1への招待はまもなく期限切れになります"]],
  ]) {
    w.at(START + day * DAY);
    assert.deepEqual(await w.run(), s.everyone);
    const mail = (name) => w.last.mails.find(({ to }) => to.startsWith(name));
    const push = (name) => w.last.pushes.find(({ token }) => token.startsWith(name)).notification;
    assert.equal(mail("host").subject, `${s.address} ещё не присоединился к Space 1`);
    assert.ok(mail("host").text.includes(host), mail("host").text);
    assert.equal(push("host").title, "Ваше приглашение пока без ответа");
    assert.ok(push("host").body.startsWith(`${s.address} пока не в Пространстве Space 1`), push("host").body);
    assert.equal(push("guest").title, guest[0]);
    assert.ok(mail("guest").text.includes(guest[1]), mail("guest").text);
  }
});

test("the account is found whatever way the address was typed or stored", async (t) => {
  const w = await world(t);
  for (const [typed, stored] of [
    ["  Ana_B@Example.TEST ", "ana_b@example.test"],
    ["ana%c@example.test", "Ana%C@Example.test"],
  ]) {
    const s = await w.invitation({ address: typed, guest: { email: stored } });
    // Somebody else's address must not be taken for theirs.
    const other = await w.person("other", { email: stored.replace("_", "x").replace("%", "xx") });
    w.wait(3 * DAY);
    assert.deepEqual(await w.run(), s.everyone, typed);
    assert.equal((await w.rows("select 1 from public.notification_events where user_id = $1", [other])).length, 0);
    await w.clear();
    await w.db.query("delete from auth.users where id = $1", [other]);
  }
});

// When

test("the days: after 3 and 7 days and in the last 2, never in the first 24 hours, 72 hours apart", async (t) => {
  const w = await world(t);
  const sent = {};
  for (const days of [1, 2, 3, 7, 14, 30, null]) {
    const s = await w.invitation({ days, guest: null });
    sent[s.id] = days === null ? "no end" : `${days} days`;
  }
  w.at(START + 30 * MINUTE);
  for (let hour = 0; hour <= 32 * 24; hour++) {
    await w.job();
    w.wait(HOUR);
  }
  const reminders = Object.fromEntries(Object.values(sent).map((name) => [name, []]));
  for (const row of await w.rows(
    `select payload->>'invite_id' invite, extract(epoch from created_at) * 1000 as at
     from public.notification_events where event_type = 'invite_reminder_inviter' order by created_at`,
  )) reminders[sent[row.invite]].push(Number(row.at) - START);
  assert.deepEqual(
    Object.fromEntries(Object.entries(reminders).map(([name, times]) => [name, times.map((time) => Math.floor(time / DAY))])),
    {
      "1 days": [],
      "2 days": [1],
      "3 days": [1],
      "7 days": [3, 6],
      "14 days": [3, 7, 12],
      "30 days": [3, 7, 28],
      "no end": [3, 7],
    },
  );
  for (const times of Object.values(reminders))
    times.forEach((time, index) => index && assert.ok(time - times[index - 1] >= 72 * HOUR));
});

test("only between 8:00 and 22:00 for both", async (t) => {
  const w = await world(t);
  const s = await w.invitation({ days: null });
  const alone = await w.invitation({ days: null, guest: null });
  const zone = (user, value) =>
    w.db.query("update public.user_contacts set preferred_timezone = $2 where user_id = $1", [user, value]);
  /** Does a reminder leave at `time` (UTC)? */
  const leaves = async (time, invitation) => {
    const now = Date.parse(`2026-12-20T${time}Z`);
    w.at(now);
    await w.db.query("update public.invites set created_at = 'infinity', reminder_count = 0, last_reminder_sent_at = null");
    await w.db.query("update public.invites set created_at = now() - interval '4 days' where id = $1", [invitation.id]);
    const received = await w.run();
    if (received.length) assert.deepEqual(received, invitation.everyone);
    return received.length > 0;
  };
  for (const [host, guest, times] of [
    ["UTC", "UTC", { "07:59:59": false, "08:00:00": true, "21:59:59": true, "22:00:00": false, "00:00:00": false }],
    // Tokyo's day is 23:00 to 13:00 UTC, New York's 13:00 to 03:00.
    ["Asia/Tokyo", "America/New_York", { "22:59:59": false, "23:00:00": true, "02:59:59": true, "03:00:00": false, "13:00:00": false }],
    ["America/New_York", "Asia/Tokyo", { "22:59:59": false, "23:00:00": true, "02:59:59": true, "03:00:00": false, "13:00:00": false }],
    ["UTC", "UTC+05:30", { "07:59:59": false, "08:00:00": true, "16:29:59": true, "16:30:00": false }],
    // A side whose zone is not known counts as being where the other one is.
    ["Asia/Tokyo", null, { "22:59:59": false, "23:00:00": true, "12:59:59": true, "13:00:00": false }],
    [null, "Asia/Tokyo", { "22:59:59": false, "23:00:00": true, "12:59:59": true, "13:00:00": false }],
    [null, null, { "07:59:59": false, "08:00:00": true }],
    ["Nowhere/Unknown", "UTC", { "07:59:59": false, "08:00:00": true }],
  ]) {
    await zone(s.host, host);
    await zone(s.guest, guest);
    for (const [time, expected] of Object.entries(times))
      assert.equal(await leaves(time, s), expected, `${host} and ${guest} at ${time}`);
  }
  await zone(alone.host, "Asia/Tokyo");
  for (const [time, expected] of Object.entries({ "22:59:59": false, "23:00:00": true, "12:59:59": true, "13:00:00": false }))
    assert.equal(await leaves(time, alone), expected, `no account at ${time}`);
});

test("an hourly run finds an hour that suits both, wherever they live", () => {
  const offsets = [];
  for (let minutes = -12 * 60; minutes <= 14 * 60; minutes += 15) offsets.push(minutes);
  const zone = (minutes) => {
    const pad = (value) => String(value).padStart(2, "0");
    return `UTC${minutes < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(minutes) / 60))}:${pad(Math.abs(minutes) % 60)}`;
  };
  const awake = offsets.map((minutes) => Array.from({ length: 24 }, (_, hour) =>
    !isInQuietHours(getLocalTimeMinutes(zone(minutes), new Date(START + hour * HOUR)), 22, 8)));
  for (const [i, one] of awake.entries())
    for (const [j, other] of awake.entries())
      assert.ok(one.filter((is, hour) => is && other[hour]).length >= 2, `${zone(offsets[i])} and ${zone(offsets[j])}`);
});

// Nobody is reminded when

const QUIET = {
  "it was accepted": (w, s) => w.accept(s.id, s.guest),
  "it was revoked": (w, s) => w.db.query("update public.invites set status = 'revoked' where id = $1", [s.id]),
  "it was marked expired": (w, s) => w.db.query("update public.invites set status = 'expired' where id = $1", [s.id]),
  "its time is over": (w, s) => w.db.query("update public.invites set expires_at = now() + interval '3 days' where id = $1", [s.id]),
  "it is a general link": (w, s) => w.db.query("update public.invites set invited_email = null, is_reusable = true where id = $1", [s.id]),
  "it has no address": (w, s) => w.db.query("update public.invites set invited_email = null where id = $1", [s.id]),
  "the address is none": (w, s) => w.db.query("update public.invites set invited_email = 'Ana' where id = $1", [s.id]),
  "three reminders were sent": (w, s) => w.db.query(
    "update public.invites set reminder_count = 3, expires_at = now() + interval '5 days' where id = $1", [s.id]),
  "it is older than 30 days": (w, s) => w.db.query("update public.invites set created_at = created_at - interval '26 days 1 minute' where id = $1", [s.id]),
  "the last reminder is less than 72 hours ago": (w, s) => w.db.query(
    "update public.invites set created_at = created_at - interval '10 days', reminder_count = 1, last_reminder_sent_at = now() + interval '1 day 1 minute' where id = $1", [s.id]),
  "the person was in the Space already": async (w, s) => {
    await w.accept(await w.invite(s.space, s.host, null, { reusable: true }), s.guest);
    await w.db.query("update public.household_members set created_at = created_at - interval '1 year'");
  },
  "the person is in the Space with the account of another address": async (w, s) => {
    const other = await w.person("other");
    // Invited twice at the address they gave: the first one brought them in.
    const first = await w.invite(s.space, s.host, s.address.toUpperCase());
    await w.accept(first, other);
    await w.db.query("update public.invites set created_at = created_at - interval '9 days', accepted_at = accepted_at - interval '8 days' where id = $1", [first]);
    await w.db.query("update public.household_members set created_at = created_at - interval '8 days' where user_id = $1", [other]);
  },
  "a later invitation to the address was accepted, also by somebody who left again": async (w, s) => {
    w.wait(DAY);
    const other = await w.person("other");
    await w.accept(await w.invite(s.space, s.host, ` ${s.address.toUpperCase()}`), other);
    await w.leave(s.space, other);
  },
  "somebody joined through a general link since": async (w, s) => {
    w.wait(DAY);
    await w.accept(await w.invite(s.space, s.host, null, { reusable: true }), await w.person("other"));
  },
  "somebody joined through a general link since, and the note about it was lost": async (w, s) => {
    w.wait(DAY);
    await w.accept(await w.invite(s.space, s.host, null, { reusable: true }), await w.person("other"));
    await w.db.exec("delete from public.notification_events");
  },
  "somebody joined through a general link since and left again": async (w, s) => {
    w.wait(DAY);
    const other = await w.person("other");
    await w.accept(await w.invite(s.space, s.host, null, { reusable: true }), other);
    await w.leave(s.space, other);
  },
  "somebody joined through a link for one person since that names nobody": async (w, s) => {
    w.wait(DAY);
    await w.accept(await w.invite(s.space, s.host, null), await w.person("other"));
  },
  "there is a newer open invitation to the address": async (w, s) => {
    w.wait(3.5 * DAY);
    await w.invite(s.space, s.host, s.address.toUpperCase());
  },
  "the Space is private": (w, s) => w.db.query("update public.households set is_portfolio = true where id = $1", [s.space]),
  "the inviter is no longer owner or admin": (w, s) => w.db.query(
    "update public.household_members set role = 'member' where household_id = $1 and user_id = $2", [s.space, s.host]),
  "the inviter is no longer in the Space": (w, s) => w.leave(s.space, s.host),
};

/** Close to one of the cases above, and still a reminder for both sides. */
const REMINDED = {
  "nothing happened": () => {},
  "it is just under 30 days old": (w, s) => w.db.query("update public.invites set created_at = created_at - interval '25 days 23 hours' where id = $1", [s.id]),
  "the last reminder is 72 hours ago": (w, s) => w.db.query(
    "update public.invites set created_at = created_at - interval '10 days', reminder_count = 1, last_reminder_sent_at = now() + interval '1 day' where id = $1", [s.id]),
  "somebody joined through a general link before": async (w, s) => {
    await w.accept(await w.invite(s.space, s.host, null, { reusable: true }), await w.person("other"));
    w.wait(MINUTE);
    await w.db.query("update public.invites set created_at = now() where id = $1", [s.id]);
  },
  // Also what trying it out looks like: a new Space, only its invitation moved into the past.
  "the inviter themselves is in the Space only since then": (w, s) => w.db.query(
    "update public.household_members set created_at = now() + interval '1 day' where household_id = $1 and user_id = $2", [s.space, s.host]),
  "somebody joined since through an invitation to another address": async (w, s) => {
    w.wait(DAY);
    await w.accept(await w.invite(s.space, s.host, "colleague@example.test"), await w.person("other"));
  },
  "a newer invitation to the address was revoked": async (w, s) => {
    w.wait(DAY);
    const newer = await w.invite(s.space, s.host, s.address);
    await w.db.query("update public.invites set status = 'revoked' where id = $1", [newer]);
  },
  "a newer invitation to the address is over": async (w, s) => {
    await w.db.query("update public.invites set created_at = created_at - interval '1 hour' where id = $1", [s.id]);
    await w.invite(s.space, s.host, s.address, { days: 1 });
  },
  "the person left before they were invited again": async (w, s) => {
    const first = await w.invite(s.space, s.host, s.address);
    await w.accept(first, s.guest);
    await w.leave(s.space, s.guest);
    w.wait(MINUTE);
    await w.db.query("update public.invites set created_at = now() where id = $1", [s.id]);
  },
  "the person joined another Space": async (w, s) => {
    const host = await w.person("elsewhere", { devices: [] });
    await w.accept(await w.invite(await createSpace(w.db, host), host, s.address), s.guest);
    // Newer, open, to the same address, but for another Space.
    await w.invite(await createSpace(w.db, await w.person("third", { devices: [] })), host, s.address, { days: 1 });
  },
};

test("nobody is reminded when there is a reason not to", async (t) => {
  const w = await world(t);
  for (const [reason, happens] of Object.entries(QUIET)) {
    const s = await w.invitation({ days: null });
    const sentAt = Date.now();
    await happens(w, s);
    w.at(sentAt + 4 * DAY);
    const before = await w.reminded(s.id);
    assert.deepEqual(await w.run(), [], reason);
    assert.equal(await w.reminded(s.id), before, reason);
    await w.clear();
    await w.db.exec("delete from auth.users where email = 'other@example.test'");
  }
  assert.deepEqual(w.reports, []);
});

test("what only looks like such a reason does not stop a reminder", async (t) => {
  const w = await world(t);
  for (const [circumstance, happens] of Object.entries(REMINDED)) {
    const s = await w.invitation({ days: null });
    const sentAt = Date.now();
    await happens(w, s);
    w.at(sentAt + 4 * DAY + MINUTE);
    assert.deepEqual(await w.run(), s.everyone, circumstance);
    await w.clear();
    await w.db.exec("delete from auth.users where email in ('other@example.test', 'elsewhere@example.test', 'third@example.test')");
  }
});

test("only the newest open invitation to an address is reminded", async (t) => {
  const w = await world(t);
  const s = await w.invitation({ days: null });
  w.wait(HOUR);
  const newer = await w.invite(s.space, s.host, s.address, { days: null });
  w.wait(4 * DAY);
  assert.deepEqual(await w.run(), s.everyone);
  assert.deepEqual([await w.reminded(s.id), await w.reminded(newer)], [0, 1]);
});

// Count first, then send

test("two runs at once send one reminder", async (t) => {
  const w = await world(t);
  const s = await w.invitation();
  w.wait(3 * DAY);
  await Promise.all([w.job(), w.job(), w.job()]);
  await w.webhooks();
  assert.deepEqual(w.received(), s.everyone);
  assert.equal(await w.reminded(s.id), 1);
  assert.deepEqual(w.reports, []);
});

for (const [change, happens] of Object.entries({
  accepted: (w, s) => w.accept(s.id, s.guest),
  revoked: (w, s) => w.db.query("update public.invites set status = 'revoked' where id = $1", [s.id]),
  over: (w, s) => w.db.query("update public.invites set expires_at = now() where id = $1", [s.id]),
})) {
  test(`${change} between choosing and sending: nothing is sent`, async (t) => {
    const w = await world(t);
    const s = await w.invitation();
    w.wait(3 * DAY);
    w.intercept = async (request) => {
      if (request.name !== "invites" || request.operation === "select") return;
      w.intercept = null;
      await happens(w, s);
    };
    assert.deepEqual(await w.run(), []);
    assert.equal(w.intercept, null, "the change came in between");
    assert.equal(await w.reminded(s.id), 0);
    assert.deepEqual(w.reports, []);
  });
}

test("a refused email is reported once and not sent again; the other side still gets theirs", async (t) => {
  const w = await world(t);
  for (const side of ["email guest", "email host"]) {
    const s = await w.invitation({ days: 7 });
    w.refused.add(s.everyone.find((line) => line.startsWith(side)).slice("email ".length));
    w.wait(3 * DAY);
    assert.deepEqual(await w.run(), s.everyone.filter((line) => !line.startsWith(side)), side);
    assert.deepEqual(w.reports.splice(0), ["EMAIL_DELIVERY_FAILED"]);
    for (let hour = 0; hour < 24; hour++) {
      w.wait(HOUR);
      assert.deepEqual(await w.run(), [], side);
    }
    assert.deepEqual(w.reports, []);
    assert.equal(await w.reminded(s.id), 1);
    await w.clear();
  }
});

test("pushes that cannot be stored are reported, not repeated, and the emails still go", async (t) => {
  const w = await world(t);
  const s = await w.invitation();
  w.wait(3 * DAY);
  w.intercept = (request) =>
    request.name === "notification_events" && request.operation === "insert"
      ? { data: null, error: { message: "The database did not answer" } }
      : undefined;
  assert.deepEqual(await w.run(), s.everyone.filter((line) => line.startsWith("email")));
  assert.deepEqual(w.reports.splice(0), ["INVITE_REMINDER_FAILED"]);
  w.intercept = null;
  w.wait(HOUR);
  assert.deepEqual(await w.run(), []);
  assert.deepEqual([await w.reminded(s.id), w.reports], [1, []]);
});

test("while anything about an invitation cannot be read, nothing is sent and nothing is counted", async (t) => {
  const w = await world(t);
  const s = await w.invitation();
  w.wait(3 * DAY);
  for (const [table, among] of [["users", "email"], ["user_contacts", ""], ["household_members", "created_at"], ["invites", "accepted_at"], ["notification_events", "payload"]]) {
    let failed = 0;
    w.intercept = (request) =>
      request.name === table && request.operation === "select" && request.columns.includes(among) &&
        !(table === "users" && request.columns.includes("full_name"))
        ? (failed++, { data: null, error: { message: "The database did not answer" } })
        : undefined;
    assert.deepEqual(await w.run(), [], table);
    assert.equal(failed, 1, table);
    assert.deepEqual(w.reports.splice(0), ["INVITE_REMINDER_FAILED"], table);
    assert.equal(await w.reminded(s.id), 0, table);
  }
  w.intercept = null;
  assert.deepEqual(await w.run(), s.everyone);
});

test("invitations nobody can be reminded of do not use up a run", async (t) => {
  const w = await world(t);
  for (const reason of ["the Space is private", "the inviter is no longer in the Space", "somebody joined through a general link since"]) {
    await QUIET[reason](w, await w.invitation({ days: null }));
    await w.db.exec("delete from auth.users where email = 'other@example.test'");
  }
  w.wait(HOUR);
  const [first, second] = [await w.invitation({ days: null }), await w.invitation({ days: null })];
  w.wait(3 * DAY);
  assert.deepEqual(await w.run({ max_batch_size: 1 }), first.everyone);
  assert.deepEqual(await w.run({ max_batch_size: 1 }), second.everyone);
  assert.deepEqual(await w.run({ max_batch_size: 1 }), []);
});

// Privacy

test("the inviter reads the address they typed, never a name or whether there is an account", async (t) => {
  const w = await world(t);
  const views = [];
  for (const guest of [{ email: "somebody@example.test" }, null]) {
    const s = await w.invitation({ address: "Somebody@Example.test", days: null, guest });
    w.wait(3 * DAY);
    assert.deepEqual(await w.run(), s.everyone);
    const view = JSON.stringify({
      events: await w.rows("select household_id, payload from public.notification_events where user_id = $1", [s.host]),
      mail: w.last.mails.filter((mail) => mail.to.startsWith("host")),
      push: w.last.pushes.filter((message) => message.token.startsWith("host")),
    });
    assert.ok(view.includes("Somebody@Example.test"));
    assert.ok(!view.includes("Name of guest") && !view.includes(s.guest ?? "nobody"));
    views.push(view.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "id").replace(/(host|Space )\d+/g, "$1"));
    await w.clear();
    await w.db.query("delete from auth.users where id = $1", [s.guest ?? null]);
  }
  assert.equal(views[0], views[1]);
});

test("only the invited person can read their row, which holds the link's token", async (t) => {
  const w = await world(t);
  const member = await w.person("member");
  w.wait(DAY);
  const s = await w.invitation();
  await w.db.query(
    "insert into public.household_members(household_id, user_id, role, created_at) values ($1, $2, 'member', now() - interval '1 hour')",
    [s.space, member],
  );
  w.wait(3 * DAY);
  await w.job();
  const read = (user) => asUser(w.db, user,
    `select event_type, household_id space, payload->>'household_id' named, payload->>'invite_token' token
     from public.notification_events`);
  assert.deepEqual(await read(member), []);
  assert.deepEqual(await read(s.host), [{ event_type: "invite_reminder_inviter", space: s.space, named: s.space, token: null }]);
  assert.deepEqual(await read(s.guest), [{ event_type: "invite_reminder_invitee", space: null, named: s.space, token: `token-${s.id}` }]);
  assert.ok(!JSON.stringify(await w.rows("select payload from public.notification_events where user_id = $1", [s.host])).includes("token"));
});

// Settings people have already

test("emails switched off stop the email, notifications switched off in the Space stop the inviter's push", async (t) => {
  const w = await world(t);
  for (const [who, setting, stopped] of [
    ["host", "update public.users set unsubscribed_from_newsletter = true where id = $1", "email host"],
    ["guest", "update public.users set unsubscribed_from_newsletter = true where id = $1", "email guest"],
    ["host", "update public.sharing_prefs set enable_nudges = false where user_id = $1", "push host"],
  ]) {
    const s = await w.invitation();
    await w.db.query(setting, [s[who]]);
    w.wait(3 * DAY);
    assert.deepEqual(await w.run(), s.everyone.filter((line) => !line.startsWith(stopped)), stopped);
    await w.clear();
  }
});

// A push that is delivered later

test("a push that could not leave at once is delivered later", async (t) => {
  const w = await world(t);
  const s = await w.invitation();
  // Their settings in another Space say nothing about this one.
  await createSpace(w.db, s.guest);
  await w.db.query("update public.sharing_prefs set enable_nudges = false where user_id = $1", [s.guest]);
  w.wait(3 * DAY);
  w.firebaseDown = true;
  assert.deepEqual(await w.run(), s.everyone.filter((line) => line.startsWith("email")));
  w.firebaseDown = false;
  w.wait(11 * MINUTE);
  await w.fallback();
  assert.deepEqual(w.received(), s.everyone.filter((line) => line.startsWith("push")));
  await w.fallback();
  assert.deepEqual(w.received(), []);
});

for (const [way, deliver] of Object.entries({
  "at once": (w) => w.webhooks(),
  later: async (w) => {
    w.wait(11 * MINUTE);
    await w.fallback();
  },
})) {
  test(`delivered ${way}, a push still stays away once the invitation is closed or the person has joined`, async (t) => {
    const w = await world(t);
    for (const [change, happens] of Object.entries({
      accepted: (s) => w.accept(s.id, s.guest),
      revoked: (s) => w.db.query("update public.invites set status = 'revoked' where id = $1", [s.id]),
      over: (s) => w.db.query("update public.invites set expires_at = now() where id = $1", [s.id]),
      deleted: (s) => w.db.query("delete from public.invites where id = $1", [s.id]),
      "still open, joined through a general link": async (s) =>
        w.accept(await w.invite(s.space, s.host, null, { reusable: true }), s.guest),
    })) {
      const s = await w.invitation();
      w.wait(3 * DAY);
      await w.job();
      w.received();
      await happens(s);
      await deliver(w);
      assert.deepEqual(w.received(), [], change);
      assert.deepEqual(
        await w.rows("select count(*)::int waiting from public.notification_events where not is_sent"),
        [{ waiting: 0 }],
        change,
      );
      await w.clear();
    }
    assert.deepEqual(w.reports, []);
  });

  test(`delivered ${way}, a push waits for the morning of the one who gets it`, async (t) => {
    const w = await world(t);
    // 21:00 for both when the job runs, 22:10 for the invited person when the push is due.
    const s = await w.invitation({ host: { zone: "UTC-01:00" }, guest: { zone: "UTC" } });
    w.at(START + 3 * DAY + 9 * HOUR + 59 * MINUTE);
    await w.job();
    w.received();
    w.wait(11 * MINUTE);
    if (way === "at once") await w.webhooks();
    else await w.fallback();
    assert.deepEqual(w.received(), s.everyone.filter((line) => line.startsWith("push host")));
    w.at(START + 3 * DAY + 20 * HOUR - MINUTE);
    await w.fallback();
    assert.deepEqual(w.received(), []);
    w.at(START + 3 * DAY + 20 * HOUR);
    await w.fallback();
    assert.deepEqual(w.received(), s.everyone.filter((line) => line.startsWith("push guest")));
  });
}
