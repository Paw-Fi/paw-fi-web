import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { hybridSupabase, runOnPostgres } from "./e2e-harness.mjs";
import { asUser, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const START = Date.parse("2027-01-11T10:20:00Z");
export const SECRET = "sb_secret_test";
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

/**
 * People with phones, and the pushes that reach them. The real job, both real
 * senders and the whole shipped schema run in-process; only Firebase and the
 * clock are stand-ins.
 */
export async function world(t) {
  const db = await fullSchema(t);
  // The database reads the same clock.
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  await db.query(
    "insert into vault.decrypted_secrets values ('supabase_url', 'http://local'), ('notification_internal_secret_key', $1)",
    [SECRET],
  );
  const w = { db, rows, pushes: [], reports: [], firebaseDown: false, intercept: null, sessions: {} };
  w.at = (time) => t.mock.timers.setTime(time);
  w.wait = (time) => w.at(Date.now() + time);

  const network = async (input, options = {}) => {
    const url = new URL(input);
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "token" });
    if (url.hostname === "fcm.googleapis.com") {
      if (w.firebaseDown) return Response.json({ error: { message: "down" } }, { status: 503 });
      w.pushes.push(JSON.parse(options.body).message);
      return Response.json({ name: "push" });
    }
    throw new Error(`Unexpected request to ${url}`);
  };
  const supabase = hybridSupabase(db, {
    sessions: w.sessions, // bearer token => user id
    script: async (request) => (await w.intercept?.(request)) ?? runOnPostgres(db, request),
  });
  w.supabase = supabase.createClient("http://local", SECRET);
  const load = w.load = async (name) => {
    let handler;
    const loaded = await loadModule(`${name}/index.ts`, {
      env: {
        SUPABASE_URL: "http://local",
        SUPABASE_SECRET_KEYS: JSON.stringify({ default: SECRET }),
        FIREBASE_PROJECT_ID: "test",
        FIREBASE_SERVICE_ACCOUNT_JSON: FIREBASE,
      },
      globals: { fetch: network },
      stubs: {
        "https://deno.land/std@0.168.0/http/server.ts": { serve: (callback) => (handler = callback) },
        "https://deno.land/std@0.224.0/http/server.ts": { serve: (callback) => (handler = callback) },
        "https://esm.sh/@supabase/supabase-js@2": supabase,
        [SUPABASE_JS]: supabase,
        "shared/edge-error-alert.ts": { reportEdgeFunctionError: async ({ code }) => w.reports.push(code) },
      },
    });
    handler ??= loaded.handler;
    return async (headers, body = {}) => {
      const response = await handler(new Request(`http://local/functions/v1/${name}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }));
      return { status: response.status, body: await response.json() };
    };
  };
  const [job, push, fallback] = await Promise.all([
    load("expense-daily-nudges"),
    load("households-send-push-notification"),
    load("households-process-notifications"),
  ]);
  w.call = job;
  /** One run of the job, without the pushes it leaves to the database webhook. */
  w.job = async () => {
    const result = await job({ apikey: SECRET });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.queued;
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
    return w.received();
  };
  /** Who was reached since the last call; `w.last` keeps the messages. */
  w.received = () => {
    w.last = w.pushes.splice(0);
    return w.last.map(({ token }) => token).sort();
  };
  /** One run of the job and everything people receive from it. */
  w.run = async () => {
    await w.job();
    await w.webhooks();
    return w.received();
  };
  /**
   * What each person receives from today on, as { name: [[day, "HH:MM", title]] }.
   * The job runs every quarter of the given hours.
   */
  w.over = async (days, hours = [10, 11]) => {
    const seen = {};
    const from = Date.now();
    const midnight = from - (from % DAY);
    for (let day = 0; day <= days; day++)
      for (const hour of hours)
        for (let quarter = 0; quarter < 4; quarter++) {
          const time = midnight + day * DAY + hour * HOUR + quarter * 15 * MINUTE + 5000;
          if (time < from) continue;
          w.at(time);
          await w.run();
          for (const { token, notification } of w.last)
            (seen[token] ??= []).push([
              day,
              new Date(time).toISOString().slice(11, 16),
              notification.title,
            ]);
        }
    return seen;
  };

  w.person = async (name, { zone = "UTC", language = "en", devices = ["ios"] } = {}) => {
    const id = await createUser(db);
    await db.query("delete from public.user_contacts where user_id = $1", [id]);
    await db.query(
      "insert into public.user_contacts(user_id, preferred_language, preferred_timezone) values ($1, $2, $3)",
      [id, language, zone],
    );
    for (const platform of devices)
      await db.query("insert into public.devices(user_id, push_token, platform) values ($1, $2, $3)", [id, name, platform]);
    return id;
  };
  /** An entry stored now, as the save functions do. */
  w.log = async (user, fields = {}) => {
    const row = {
      id: newId(), user_id: user, amount_cents: 1234, currency: "EUR", category: "health",
      date: new Date().toISOString().slice(0, 10), raw_text: "Private clinic", source: "Dr. Example", type: "expense",
      ...fields,
    };
    const keys = Object.keys(row);
    await db.query(
      `insert into public.expenses(${keys.join(", ")}) values (${keys.map((_, index) => `$${index + 1}`).join(", ")})`,
      Object.values(row),
    );
    return row.id;
  };
  w.open = (user, platform = "mobile") =>
    asUser(db, user, "select public.record_daily_app_activity($1, $2)", [platform, user]);
  w.switchReminders = (user, enabled) =>
    asUser(db, user, "select public.set_logging_reminders_enabled_v1($1) enabled", [enabled]);
  w.events = (type) => rows(
    `select is_sent, delivery_error, payload from public.notification_events
     where event_type::text = $1 order by created_at, id`,
    [type],
  );
  return w;
}
