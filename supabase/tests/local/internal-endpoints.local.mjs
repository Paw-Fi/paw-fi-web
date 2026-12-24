import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, contactOf, insertLegacyExpense, legacyRow, literal, ok, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Scheduled jobs, webhooks and service-only routes. A signed-in user's JWT
// passes the gateway, so these checks reach each function's own guard; routes
// deployed without gateway JWT verification are also called with no token.
const serviceOnly = [
  { endpoint: "file-import-maintenance", status: 403, body: {} },
  { endpoint: "reset-financial-storage-cleanup", status: 401, body: { userId: "{victim}" } },
  { endpoint: "plaid-user-offboarding-cleanup", status: 401, body: { userId: "{victim}" } },
  { endpoint: "stripe-user-offboarding-cleanup", status: 401, body: {}, noGatewayJwt: true },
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

// Production has owner-less contact rows with a stored currency that was never
// a valid code (migration 20261218130000). One bound to the user's personal
// wallet made the reset fail (the wallet could not be deleted under it), and so
// account deletion too.
const personalWallet = async (who, name) =>
  (await ok(who, "save-wallet", { name, currency: "EUR", openingBalanceCents: 0 })).data.id;
const personalWallets = (who) => sqlJson(`select id from public.accounts
  where user_id = ${literal(who.id)} and household_id is null`);

test("regression: a financial reset removes the caller's legacy owner-less rows, and only rows that are unambiguously theirs", { timeout: 180_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const [userContact, otherContact] = [await contactOf(user.id), await contactOf(other.id)];
  const userWallet = await personalWallet(user, "Synthetic legacy wallet");
  const otherWallet = await personalWallet(other, "Synthetic other wallet");
  const space = unwrap(await user.client.from("households").insert({
    name: "Synthetic legacy Space", owner_id: user.id, currency: "EUR",
  }).select("id").single()).id;
  const mine = await insertLegacyExpense({ contactId: userContact, accountId: userWallet });
  const mineUnbound = await insertLegacyExpense({ contactId: userContact });
  const others = await insertLegacyExpense({ contactId: otherContact, accountId: otherWallet });
  const mineOnOthersWallet = await insertLegacyExpense({ contactId: userContact, accountId: otherWallet });
  const mineInSpace = await insertLegacyExpense({ contactId: userContact, householdId: space });
  const kept = [others, mineOnOthersWallet, mineInSpace];
  const before = await Promise.all(kept.map(legacyRow));
  // Learned categories (20261209135000). The user's choice sits on a row the
  // reset keeps, so only the explicit learning cleanup can remove it.
  const learn = (who, expenseId, householdId) => sql(`
    insert into public.user_category_choices (user_id, expense_id, household_id, transaction_type, category_name, source)
    values (${literal(who.id)}, ${literal(expenseId)}, ${householdId ? literal(householdId) : "null"}, 'expense', 'groceries', 'correction');
    insert into public.user_classification_preferences (user_id, transaction_type, anchor_kind, anchor_key, label, category_name)
    values (${literal(who.id)}, 'expense', 'description', 'synthetic market', 'Synthetic market', 'groceries');`);
  await learn(user, mineInSpace, space);
  await learn(other, others, null);
  const learned = async (who) => (await sqlJson(`
    select (select count(*) from public.user_category_choices where user_id = ${literal(who.id)})::int as choices,
           (select count(*) from public.user_classification_preferences where user_id = ${literal(who.id)})::int as preferences`))[0];
  assert.deepEqual(await learned(user), { choices: 1, preferences: 1 });

  const reset = unwrap(await user.client.rpc("reset_user_financial_data"));
  assert.equal(reset?.success, true, JSON.stringify(reset));
  assert.equal(await legacyRow(mine), undefined, "the user's legacy row on their wallet is removed");
  assert.equal(await legacyRow(mineUnbound), undefined, "the user's unbound personal legacy row is removed");
  assert.deepEqual(await personalWallets(user), [], "the user's personal wallets are removed");
  assert.deepEqual(await Promise.all(kept.map(legacyRow)), before,
    "another user's row, a row on another user's wallet and Shared Space rows are untouched");
  assert.deepEqual(await personalWallets(other), [{ id: otherWallet }]);
  assert.deepEqual(await learned(user), { choices: 0, preferences: 0 }, "the user's learned categories are cleared");
  assert.deepEqual(await learned(other), { choices: 1, preferences: 1 }, "another user's learned categories remain");
});

test("regression: account deletion succeeds with a legacy owner-less row on the user's wallet", { timeout: 180_000 }, async () => {
  const user = await actor();
  const bystander = await actor();
  const wallet = await personalWallet(user, "Synthetic deleted account wallet");
  const legacy = await insertLegacyExpense({ contactId: await contactOf(user.id), accountId: wallet });
  const bystanderWallet = await personalWallet(bystander, "Synthetic bystander wallet");
  const bystanderRow = await insertLegacyExpense({ contactId: await contactOf(bystander.id), accountId: bystanderWallet });
  const bystanderBefore = await legacyRow(bystanderRow);

  const deleted = unwrap(await user.client.rpc("delete_user_account"));
  assert.equal(deleted?.success, true, JSON.stringify(deleted));
  assert.deepEqual(await sqlJson(`select id from auth.users where id = ${literal(user.id)}`), []);
  assert.equal(await legacyRow(legacy), undefined);
  assert.deepEqual(await personalWallets(user), []);
  assert.deepEqual(await legacyRow(bystanderRow), bystanderBefore, "another user's legacy row is untouched");
});
