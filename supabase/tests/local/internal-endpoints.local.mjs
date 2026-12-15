import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, literal, ok, sqlJson, unwrap } from "./edge-http.mjs";

// Scheduled jobs, webhooks and service-only routes. A signed-in user's JWT
// passes the gateway, so these checks reach each function's own guard; routes
// deployed without gateway JWT verification are also called with no token.
const serviceOnly = [
  { endpoint: "file-import-maintenance", status: 403, body: {} },
  { endpoint: "reset-financial-storage-cleanup", status: 401, body: { userId: "{victim}" } },
  { endpoint: "plaid-user-offboarding-cleanup", status: 401, body: { userId: "{victim}" } },
  { endpoint: "merchant-resolution-worker", status: 401, body: {} },
  { endpoint: "process-subscription-followup-emails", status: 401, body: {} },
  { endpoint: "send-email", status: 401, body: { type: "direct", to: "victim@example.test", subject: "x", html: "<b>x</b>" } },
  { endpoint: "expense-daily-nudges", status: 401, body: {}, noGatewayJwt: true },
  { endpoint: "pockets-month-review-notifications", status: 401, body: {}, noGatewayJwt: true },
  { endpoint: "households-process-notifications", status: 401, body: {}, noGatewayJwt: true },
  { endpoint: "households-send-push-notification", status: 401, body: { user_id: "{victim}", title: "x", body: "y" }, noGatewayJwt: true },
  { endpoint: "households-send-nudge", status: 401, body: {}, noGatewayJwt: true },
  { endpoint: "households-process-invite-reminders", status: 401, body: {} },
];

const sideEffects = (userId) => sqlJson(`
  select 'notification' as kind, event_type::text as detail from public.notification_events where user_id = ${literal(userId)}
  union all select 'subscription', status from public.subscriptions where user_id = ${literal(userId)}
  union all select 'expense', id::text from public.expenses where user_id = ${literal(userId)}
  union all select 'wallet', id::text from public.accounts where user_id = ${literal(userId)}
`);

test("contracts: service-only jobs refuse signed-in users and unsigned requests without side effects", { timeout: 240_000 }, async () => {
  const attacker = await actor();
  const victim = await actor();
  const before = await sideEffects(victim.id);
  for (const { endpoint, status, body, noGatewayJwt } of serviceOnly) {
    const payload = JSON.parse(JSON.stringify(body).replaceAll("{victim}", victim.id));
    const asUser = await call(attacker, endpoint, payload);
    assert.equal(asUser.status, status, `${endpoint} as a user: ${asUser.status} ${asUser.text.slice(0, 200)}`);
    assert.notEqual(asUser.body?.success, true, endpoint);
    if (noGatewayJwt) {
      const unsigned = await call(null, endpoint, payload, { token: "not-a-jwt" });
      assert.equal(unsigned.status, status, `${endpoint} unsigned: ${unsigned.status}`);
    }
  }
  assert.deepEqual(await sideEffects(victim.id), before);
});

test("contracts: retired secret-dump route returns 410 and no configuration", { timeout: 60_000 }, async () => {
  const user = await actor();
  for (const caller of [user, null]) {
    const reply = await call(caller, "log-dev-env-values", {});
    assert.equal(reply.status, 410);
    assert.deepEqual(reply.body, { error: "This endpoint is no longer available", code: "FEATURE_RETIRED" });
  }
});

// stripe-webhook validates its Stripe configuration at module load, and
// resend-inbound-webhook / app-store-notifications fail the committed deno.lock
// integrity check; booting any of them stops the shared local runtime. They
// are covered by isolated handler tests instead (see AUDIT.md).
test("contracts: the Plaid webhook rejects unauthenticated deliveries before any write", { timeout: 60_000 }, async () => {
  const user = await actor();
  const before = await sideEffects(user.id);
  for (const caller of [user, null]) {
    const plaid = await call(caller, "plaid-webhook", { webhook_type: "TRANSACTIONS", item_id: "forged" });
    assert.equal(plaid.status, 401, plaid.text);
  }
  const wrongKey = await call(user, "plaid-webhook", { webhook_type: "TRANSACTIONS", item_id: "forged" },
    { headers: { "X-Moneko-Internal-Key": "wrong" } });
  assert.equal(wrongKey.status, 401);
  assert.deepEqual(await sideEffects(user.id), before);
});

test("contracts: email import review inspection requires the exact review token", { timeout: 60_000 }, async () => {
  // email-import-review-submit is not booted here: its esm.sh dependency fails
  // the committed deno.lock integrity check (see AUDIT.md), which stops the
  // local runtime for every later request.
  for (const endpoint of ["email-import-review-inspect"]) {
    for (const body of [{}, { reviewId: "nope", token: "x" }, { reviewId: randomUUID(), token: "short" }]) {
      const reply = await call(null, endpoint, body, { token: "not-a-jwt" });
      assert(reply.status >= 400 && reply.status < 500, `${endpoint} ${JSON.stringify(body)}: ${reply.status}`);
      assert.notEqual(reply.body?.success, true);
    }
  }
});

const internal = () => ({ "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET });

test("regression: a financial reset removes only the caller's data and its storage cleanup runs once", { timeout: 180_000 }, async () => {
  assert(process.env.MONEKO_LOCAL_INTERNAL_SECRET, "the runner provides a synthetic internal secret");
  const user = await actor();
  const bystander = await actor();
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR+4AAAAASUVORK5CYII=", "base64");
  const receipts = (who) => who.client.storage.from("expense-receipts");
  for (const who of [user, bystander]) {
    unwrap(await receipts(who).upload(`receipts/${who.id}/synthetic.png`, image, { contentType: "image/png" }));
    await ok(who, "save-expense", {
      amount: 5, category: "groceries", currency: "EUR", date: new Date().toISOString().slice(0, 10),
      accountId: null, categoryAlreadyResolved: true, idempotencyKey: crypto.randomUUID(),
    });
  }
  const expenses = (who) => sqlJson(`select id from public.expenses where user_id = ${literal(who.id)} and deleted_at is null`);
  assert.equal((await expenses(bystander)).length, 1);

  // Ordinary callers cannot run the cleanup for anyone.
  await call(user, "reset-financial-storage-cleanup", { userId: user.id }).then(({ status }) => assert.equal(status, 401));
  await call(user, "reset-financial-storage-cleanup", { userId: user.id }, { headers: { "X-Moneko-Internal-Key": "wrong" } })
    .then(({ status }) => assert.equal(status, 401));

  const reset = unwrap(await user.client.rpc("reset_user_financial_data"));
  assert.notEqual(reset?.success, false, JSON.stringify(reset));
  assert.deepEqual(await expenses(user), []);
  assert.equal((await expenses(bystander)).length, 1, "another user's transactions survive");
  assert.deepEqual(await sqlJson(`select status from public.financial_storage_cleanup_jobs where user_id = ${literal(user.id)}`),
    [{ status: "pending" }]);

  const cleaned = await ok(null, "reset-financial-storage-cleanup", { userId: user.id }, { headers: internal() });
  assert.deepEqual(cleaned, { success: true, removed: 1 });
  assert.deepEqual(unwrap(await receipts(user).list(`receipts/${user.id}`)), []);
  assert.deepEqual(unwrap(await receipts(bystander).list(`receipts/${bystander.id}`)).map(({ name }) => name), ["synthetic.png"]);
  const replay = await call(null, "reset-financial-storage-cleanup", { userId: user.id }, { headers: internal() });
  assert.notEqual(replay.status, 200, "a completed job is not claimed again");
  assert.deepEqual(await sqlJson(`select status, removed_object_count from public.financial_storage_cleanup_jobs
    where user_id = ${literal(user.id)}`), [{ status: "completed", removed_object_count: 1 }]);
});
