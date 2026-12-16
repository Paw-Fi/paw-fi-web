import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, literal, ok, sqlJson, unwrap } from "./edge-http.mjs";

// Category catalog compatibility. The December catalog replaced the broad
// defaults "taxes and fees" and "gifts and donations" (now "taxes",
// "fees & charges", "gifts", "charity") and added narrower keys, while stored
// rows, Pocket links and installed apps keep the earlier keys. Owner rule: a
// user's existing legacy or custom category is never refused, hidden or
// rewritten. Edge calls in this file: "save-expense", "save-income",
// "save-transactions-batch", "update-expense", "update-transactions-batch".
// No model or provider key is configured, so no classifier runs here.

const day = "2026-11-12";
const month = "2026-11-01";
const internal = () => ({ "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET });

const entry = (overrides = {}) => ({
  amount: 12.34, currency: "EUR", date: day, accountId: null,
  categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});

const categoryOf = async (id) =>
  (await sqlJson(`select category from public.expenses where id = ${literal(id)}`)).at(0)?.category;

async function planPockets(user, pockets) {
  unwrap(await user.client.rpc("register_pocket_client_capability_v1", { p_capability: 2, p_platform: "desktop" }));
  const saved = unwrap(await user.client.rpc("save_pockets_month_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: month,
    p_currency: "EUR", p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: {
      totalBudgetCents: pockets.length * 10_000,
      pockets: pockets.map(([name, categories]) => ({
        name, budgetAmountCents: 10_000, rolloverGroupId: randomUUID(), categories, currencyTracking: "all",
      })),
    },
  }));
  assert.equal(saved.success, true);
}

const pocketSpend = async (user) => Object.fromEntries(unwrap(await user.client.rpc("get_pockets_month_v3", {
  p_user_id: user.id, p_scope: "personal", p_budget_month: month, p_currency: "EUR",
  p_include_projected_recurring: false,
})).envelopes.map(({ name, spent_cents }) => [name, spent_cents]));

test("contracts: an installed app's saves, edits and queued batches keep legacy, retired-default and custom categories as written", { timeout: 180_000 }, async () => {
  const user = await actor();

  // Single saves the way an app released before the new catalog sends them:
  // resolved by the app, and (older builds) without categoryAlreadyResolved.
  const resolved = (await ok(user, "save-expense", entry({ category: "taxes and fees" }))).data;
  const unresolved = (await ok(user, "save-expense", entry({
    category: "restaurants", categoryAlreadyResolved: undefined, description: "Synthetic bistro",
  }))).data;
  const userPicked = (await ok(user, "save-expense", entry({ category: "coffee & tea", categorySource: "user" }))).data;
  const income = (await ok(user, "save-income", entry({ category: "interest income" }))).data;
  assert.equal(await categoryOf(resolved.id), "taxes and fees");
  assert.equal(await categoryOf(unresolved.id), "restaurants");
  assert.equal(await categoryOf(userPicked.id), "coffee & tea");
  assert.equal(await categoryOf(income.id), "interest income");

  // An outbox replay of a queued multi-item save (signed-in caller).
  const batch = await ok(user, "save-transactions-batch", { transactions: [
    { type: "expense", amount: 4, currency: "EUR", date: day, category: "gifts and donations", idempotencyKey: randomUUID() },
    { type: "expense", amount: 5, currency: "EUR", date: day, category: "coffee & tea", categoryAlreadyResolved: true, idempotencyKey: randomUUID() },
    { type: "expense", amount: 6, currency: "EUR", date: day, category: "synthetic allotment", categorySource: "user", idempotencyKey: randomUUID() },
  ] });
  assert.deepEqual(batch.summary, { total: 3, succeeded: 3, failed: 0 });
  assert.deepEqual(
    await Promise.all(batch.results.map(({ id }) => categoryOf(id))),
    ["gifts and donations", "coffee & tea", "synthetic allotment"],
  );

  // Edits back to retired and legacy keys, single and bulk.
  const edited = await ok(user, "update-expense", { expenseId: resolved.id, updates: { category: "gifts and donations" } });
  assert.notEqual(edited.applied, false);
  assert.equal(await categoryOf(resolved.id), "gifts and donations");
  const bulk = await call(user, "update-transactions-batch", {
    transactionIds: [unresolved.id, userPicked.id], currencies: ["EUR"], updates: { category: "taxes and fees" },
  });
  assert.equal(bulk.status, 200, bulk.text.slice(0, 400));
  assert.equal(await categoryOf(unresolved.id), "taxes and fees");
  assert.equal(await categoryOf(userPicked.id), "taxes and fees");
});

test("regression: Pockets keep counting spend stored under legacy and retired-default category keys", { timeout: 180_000 }, async () => {
  const user = await actor();
  await planPockets(user, [
    ["Fees", ["taxes and fees"]],
    ["Eating", ["restaurants", "coffee & tea"]],
    ["Giving", ["gifts and donations", "charity"]],
  ]);
  for (const [amount, category] of [[10, "taxes and fees"], [20, "restaurants"], [3, "coffee & tea"], [7, "gifts and donations"], [5, "charity"]]) {
    await ok(user, "save-expense", entry({ amount, category }));
  }
  assert.deepEqual(await pocketSpend(user), { Fees: 1_000, Eating: 2_300, Giving: 1_200 });
});

test("regression: a bot or assistant save keeps a legacy or custom category the user already uses", { timeout: 180_000 }, async () => {
  assert(process.env.MONEKO_LOCAL_INTERNAL_SECRET, "the runner provides a synthetic internal secret");
  const user = await actor();
  // The user already files under these keys from the app.
  for (const category of ["taxes and fees", "gifts and donations", "restaurants"]) {
    await ok(user, "save-expense", entry({ category }));
  }
  await ok(user, "save-expense", entry({ category: "synthetic allotment", categorySource: "user" }));

  // The bots call save-expense with the internal key and the user's id, without
  // categorySource (shared/bot/transaction-tool.ts invokeTransactionSave).
  const single = async (category) => {
    const reply = await call(null, "save-expense", entry({
      userId: user.id, category, categoryAlreadyResolved: undefined,
      clientCreatedAt: new Date().toISOString(),
    }), { headers: internal() });
    assert.equal(reply.status, 200, reply.text.slice(0, 400));
    return categoryOf(reply.body.data.id);
  };
  assert.equal(await single("synthetic allotment"), "synthetic allotment");
  assert.equal(await single("taxes and fees"), "taxes and fees");
  assert.equal(await single("restaurants"), "restaurants");

  // The bots' add_transactions_batch path (shared/bot/bot-turn.ts).
  const batch = await call(null, "save-transactions-batch", {
    userId: user.id,
    transactions: [
      { type: "expense", amount: 4, currency: "EUR", date: day, category: "gifts and donations", idempotencyKey: randomUUID() },
      { type: "expense", amount: 5, currency: "EUR", date: day, category: "taxes and fees", categoryAlreadyResolved: true, idempotencyKey: randomUUID() },
    ],
  }, { headers: internal() });
  assert.equal(batch.status, 200, batch.text.slice(0, 400));
  assert.deepEqual(
    await Promise.all(batch.body.results.map(({ id }) => categoryOf(id))),
    ["gifts and donations", "taxes and fees"],
  );
});
