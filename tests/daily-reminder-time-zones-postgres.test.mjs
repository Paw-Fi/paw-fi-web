// The daily "log an expense" reminder follows the user's clock, also when the
// stored time zone is an offset such as "UTC+07:00" (release audit S-B10).
// The real function runs against the whole shipped schema in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hybridSupabase, runOnPostgres } from "./e2e-harness.mjs";
import { createUser, fullSchema } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const KEY = "test-server-key";

test("a reminder goes out at the user's own hour and day, whatever way the zone is stored", async (t) => {
  const db = await fullSchema(t);
  const names = {};
  /** A user who last logged something at `last`, 14 days before the reminder. */
  const user = async (zone, last) => {
    const id = await createUser(db);
    names[id] = zone;
    await db.query("insert into public.user_contacts (user_id, preferred_timezone) values ($1, $2)", [id, zone]);
    await db.query(
      `insert into public.expenses (user_id, amount_cents, currency, category, date, created_at)
       values ($1, 1200, 'EUR', 'groceries', $2::timestamptz::date, $2)`,
      [id, last],
    );
  };
  await user("UTC+07:00", "2026-12-10T02:30:00Z"); // 09:30 there
  await user("Asia/Bangkok", "2026-12-10T02:30:00Z"); // the same clock by name
  await user("UTC-05:00", "2026-12-10T00:30:00Z"); // 19:30 the day before
  await user("UTC+05:30", "2026-12-10T05:00:00Z"); // 10:30

  const supabase = hybridSupabase(db, {
    sessions: {},
    // The stand-in sends lists as JSON; these functions take a uuid[].
    script: (request) => runOnPostgres(db, Array.isArray(request.args?.p_user_ids)
      ? { ...request, args: { ...request.args, p_user_ids: `{${request.args.p_user_ids}}` } }
      : request),
  });
  const reports = [];
  const loaded = await loadModule("expense-daily-nudges/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: KEY, INTERNAL_SERVICE_SECRET: KEY },
    stubs: {
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async ({ code }) => reports.push(code) },
      [SUPABASE_JS]: supabase,
    },
  });
  t.mock.timers.enable({ apis: ["Date"] });
  /** The reminders one run at `time` creates, as { zone: local date }. */
  const runAt = async (time) => {
    t.mock.timers.setTime(Date.parse(time));
    const response = await loaded.handler(new Request("https://example.invalid/expense-daily-nudges", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${KEY}`,
        apikey: KEY,
        "X-Moneko-Internal-Key": KEY,
        "X-Internal-Service-Secret": KEY,
      },
      body: "{}",
    }));
    const answer = await response.json();
    assert.deepEqual([response.status, answer.scanned, reports], [200, 4, []]);
    const { rows } = await db.query(
      `delete from public.notification_events where event_type = 'log_expense_reminder'
       returning user_id, local_date::text as day`,
    );
    return Object.fromEntries(rows.map((row) => [names[row.user_id], row.day]));
  };

  assert.deepEqual(await runAt("2026-12-24T00:40:00Z"), { "UTC-05:00": "2026-12-23" });
  assert.deepEqual(await runAt("2026-12-24T02:40:00Z"), { "UTC+07:00": "2026-12-24", "Asia/Bangkok": "2026-12-24" });
  assert.deepEqual(await runAt("2026-12-24T05:10:00Z"), { "UTC+05:30": "2026-12-24" });
  // 09:40 UTC is 16:40 in Bangkok and 04:40 in New York: nobody's hour.
  assert.deepEqual(await runAt("2026-12-24T09:40:00Z"), {});
});
