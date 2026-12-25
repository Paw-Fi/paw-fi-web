// A follow-up email whose run was cut off is sent by a later run (release audit
// S-B9). The real function runs against the whole shipped schema in-process;
// only the email service is a stand-in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hybridSupabase, runOnPostgres } from "./e2e-harness.mjs";
import { createUser, fullSchema } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const KEY = "test-server-key";

async function world(t) {
  const db = await fullSchema(t);
  const user = await createUser(db);
  const emails = [];
  const reports = [];
  const supabase = hybridSupabase(db, { sessions: {}, script: (request) => runOnPostgres(db, request) });
  let handler;
  await loadModule("process-subscription-followup-emails/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: KEY, INTERNAL_SERVICE_SECRET: KEY },
    stubs: {
      "https://deno.land/std@0.177.0/http/server.ts": { serve: (callback) => { handler = callback; } },
      "shared/edge-error-alert.ts": {
        reportEdgeFunctionErrorInBackground: ({ code }) => reports.push(code),
      },
      "shared/email-service.ts": {
        sendEmail: async ({ subject, idempotencyKey }) => {
          emails.push([subject, idempotencyKey]);
          return { success: true };
        },
      },
      [SUPABASE_JS]: supabase,
      "https://esm.sh/@supabase/supabase-js@2.49.4": supabase,
    },
  });
  const run = async () => {
    const response = await handler(new Request("https://example.invalid/process-subscription-followup-emails", {
      method: "POST",
      headers: { "X-Moneko-Internal-Key": KEY, "X-Internal-Service-Secret": KEY },
      body: "{}",
    }));
    assert.equal(response.status, 200);
    return emails.splice(0);
  };
  /** Queues one email; `claimed` is how many minutes ago a run took it. */
  const queue = async (subject, { status = "pending", attempts = 0, claimed = null } = {}) =>
    (await db.query(
      `insert into public.subscription_followup_email_queue
         (user_id, event_type, recipient_email, subject, body_text, send_after, status, dedupe_key, attempt_count, last_attempt_at)
       values ($1, 'subscription_welcome', 'ana@example.test', $2, 'Hello', now() - interval '1 day', $3, $2, $4,
         now() - make_interval(mins => $5)) returning id`,
      [user, subject, status, attempts, claimed],
    )).rows[0].id;
  const states = async () => Object.fromEntries((await db.query(
    "select subject, status, attempt_count from public.subscription_followup_email_queue",
  )).rows.map((row) => [row.subject, `${row.status} ${row.attempt_count}`]));
  return { queue, run, states, reports };
}

test("an email whose run was cut off is sent by a later run, and never twice", async (t) => {
  const { queue, run, states } = await world(t);
  const cut = await queue("cut off", { status: "processing", attempts: 1, claimed: 31 });
  const due = await queue("due");
  await queue("in another run", { status: "processing", attempts: 1, claimed: 5 });

  // The key lets the email provider drop it if the first run did send it.
  assert.deepEqual((await run()).sort(), [
    ["cut off", `subscription-followup/${cut}`],
    ["due", `subscription-followup/${due}`],
  ]);
  assert.deepEqual(await states(), {
    "cut off": "sent 2",
    due: "sent 1",
    "in another run": "processing 1",
  });
  assert.deepEqual(await run(), []);
});

test("an email cut off at its last attempt is given up on and reported", async (t) => {
  const { queue, run, states, reports } = await world(t);
  await queue("cut off five times", { status: "processing", attempts: 5, claimed: 31 });
  assert.deepEqual(await run(), []);
  assert.match((await states())["cut off five times"], /^failed/);
  assert.deepEqual(reports, ["FOLLOWUP_EMAIL_FAILED"]);
});
