import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, ok, unwrap } from "./edge-http.mjs";

// Mixed versions on one account: the installed Mobile build 5.1.0+280
// (moneko-mobile commit cda780cd) keeps writing with its own request shapes
// while a new client on the same account makes Pocket choices. Every request
// body below is copied from 5.1.0 (file:line in comments) and sent to the new
// Edge Functions; the outcome is read back from the rows.
// Edge endpoints exercised (register in backend-inventory.mjs): "save-wallet",
// "save-expense", "update-expense", "delete-expense", "list-wallets",
// "create-wallet-transfer", "delete-wallet-transfer".

const month = "2026-10-01";
const rpc = async (user, name, args) => unwrap(await user.client.rpc(name, args));
const pocketMonth = (user) => rpc(user, "get_pockets_month_v4", {
  p_user_id: user.id, p_scope: "personal", p_budget_month: month, p_household_id: null,
  p_currency: "EUR", p_include_projected_recurring: false,
});
const spentOf = (plan) => Object.fromEntries(plan.envelopes.map((e) => [e.name, e.spent_cents]));
const row = async (user, id) => unwrap(await user.client.from("expenses")
  .select("amount_cents,currency,category,category_icon_key,merchant,raw_text,account_id,date,deleted_at")
  .eq("id", id).maybeSingle());
async function balances(user) {
  const reply = await ok(user, "list-wallets", { currency: "EUR" });
  return Object.fromEntries(reply.data.map((w) => [w.id, w.current_balance_cents]));
}
// lib/features/home/presentation/state/ai_quick_log.dart:32 and :44 (5.1.0).
const createMetadata = () => {
  const key = `mobile:optimistic_${Date.now() * 1000}_${Math.floor(Math.random() * 1000)}`;
  return { clientRecordId: key.slice("mobile:".length), clientMutationId: key, idempotencyKey: key };
};
const recordMetadata = (id, operation) => {
  const key = `mobile:${operation}_${id}_${Date.now() * 1000}_1`;
  return { clientRecordId: id, clientMutationId: key, idempotencyKey: key };
};

test("regression: installed Mobile 5.1.0 saves, edits, moves money and deletes next to a new client's Pocket choice", { timeout: 180_000 }, async () => {
  const user = await actor();
  const wallet = (await ok(user, "save-wallet", { name: "Wallet 5.1.0", currency: "EUR", openingBalanceCents: 50000 })).data;
  const savings = (await ok(user, "save-wallet", { name: "Savings 5.1.0", currency: "EUR", openingBalanceCents: 0 })).data;
  const dining = randomUUID();
  const treats = randomUUID();
  const saved = await rpc(user, "save_pockets_month_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: month, p_currency: "EUR",
    p_expected_revision: 0, p_mutation_id: randomUUID(), p_snapshot: {
      totalBudgetCents: 15000, pockets: [
        { name: "Dining", rolloverGroupId: dining, budgetAmountCents: 10000, categories: ["restaurants"] },
        { name: "Treats", rolloverGroupId: treats, budgetAmountCents: 5000, categories: ["entertainment"] },
      ],
    },
  });
  assert.equal(saved.success, true, JSON.stringify(saved));

  // Manual entry (unified_transaction_sheet.dart:3398): a full ISO date-time.
  const create = createMetadata();
  const created = await ok(user, "save-expense", {
    ...create,
    userId: user.id,
    amount: 18.4,
    category: "restaurants",
    categoryAlreadyResolved: true,
    currency: "EUR",
    date: "2026-10-07T00:00:00.000",
    clientCreatedAt: "2026-10-07T11:30:00.000Z",
    description: "점심 비빔밥",
    merchant: "본죽",
    accountId: wallet.id,
  });
  assert.equal(created.success, true);
  const id = created.data.id;
  assert.deepEqual(await row(user, id), {
    amount_cents: 1840, currency: "EUR", category: "restaurants", category_icon_key: null, merchant: "본죽",
    raw_text: "점심 비빔밥", account_id: wallet.id, date: "2026-10-07", deleted_at: null,
  });
  const replay = await ok(user, "save-expense", {
    ...create, userId: user.id, amount: 18.4, category: "restaurants", categoryAlreadyResolved: true,
    currency: "EUR", date: "2026-10-07T00:00:00.000", description: "점심 비빔밥", merchant: "본죽", accountId: wallet.id,
  });
  assert.equal(replay.data.id, id, "an outbox replay of the same key is the same row");
  assert.deepEqual(spentOf(await pocketMonth(user)), { Dining: 1840, Treats: 0 });

  // The new client moves it into Treats (an explicit, single Pocket).
  const moved = await rpc(user, "set_pocket_transaction_assignments_v1", {
    p_user_id: user.id, p_mutation_id: randomUUID(), p_changes: [{ expenseId: id, pocketId: treats, state: "include" }],
  });
  assert.equal(moved.success, true, JSON.stringify(moved));
  assert.deepEqual(spentOf(await pocketMonth(user)), { Dining: 0, Treats: 1840 });

  // 5.1.0 edits it from the transaction sheet (unified_transaction_sheet.dart:4311-4377,
  // sent by mobile_outbox_sync_provider.dart:502 without a baseline).
  const edited = await ok(user, "update-expense", {
    ...recordMetadata(id, "update_transaction"),
    userId: user.id,
    expenseId: id,
    updates: {
      amount_cents: 1990,
      category: "restaurants",
      category_icon_key: null,
      raw_text: "점심 비빔밥 곱빼기",
      merchant: "본죽",
      merchant_id: null,
      merchant_structured_name: null,
      account_id: wallet.id,
      date: "2026-10-07",
      created_at: "2026-10-07T11:30:00.000Z",
    },
    clientTimezoneOffsetMinutes: 540,
  });
  assert.equal(edited.success, true, JSON.stringify(edited));
  assert.deepEqual(await row(user, id), {
    amount_cents: 1990, currency: "EUR", category: "restaurants", category_icon_key: null, merchant: "본죽",
    raw_text: "점심 비빔밥 곱빼기", account_id: wallet.id, date: "2026-10-07", deleted_at: null,
  });
  const plan = await pocketMonth(user);
  assert.deepEqual(spentOf(plan), { Dining: 0, Treats: 1990 }, "an old client's edit keeps the new client's Pocket choice");
  assert.deepEqual(plan.pocket_membership_policies.map((p) => [p.expense_id, p.mode]), [[id, "explicit"]]);

  // A version 1 transfer (wallet_providers.dart:1062), then its delete (:1330).
  const transfer = await ok(user, "create-wallet-transfer", {
    fromAccountId: wallet.id, toAccountId: savings.id, amountCents: 10000, currency: "EUR",
    date: "2026-10-08", time: "08:00:00", note: "적금",
  });
  assert.equal(transfer.success, true, JSON.stringify(transfer));
  const transferId = transfer.data?.id ?? transfer.data?.transfer?.id;
  assert(transferId, JSON.stringify(transfer));
  assert.deepEqual(await balances(user), { [wallet.id]: 50000 - 1990 - 10000, [savings.id]: 10000 });
  assert.deepEqual(spentOf(await pocketMonth(user)), { Dining: 0, Treats: 1990 }, "a transfer is not spending");
  assert.equal((await ok(user, "delete-wallet-transfer", { transferId })).success, true);
  assert.deepEqual(await balances(user), { [wallet.id]: 50000 - 1990, [savings.id]: 0 });

  // Delete (mobile_outbox_sync_provider.dart:569).
  const deleted = await ok(user, "delete-expense", {
    ...recordMetadata(id, "delete_transaction"), userId: user.id, expenseIds: id,
  });
  assert.equal(deleted.success, true, JSON.stringify(deleted));
  const gone = await row(user, id);
  assert(gone === null || gone.deleted_at !== null);
  assert.deepEqual(spentOf(await pocketMonth(user)), { Dining: 0, Treats: 0 });
  assert.deepEqual(await balances(user), { [wallet.id]: 50000, [savings.id]: 0 });
});

test("regression: installed Mobile 5.1.0 links a category to a Pocket the new way the month counts it", { timeout: 120_000 }, async () => {
  const user = await actor();
  const food = randomUUID();
  const saved = await rpc(user, "save_pockets_month_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: month, p_currency: "EUR",
    p_expected_revision: 0, p_mutation_id: randomUUID(), p_snapshot: {
      totalBudgetCents: 10000, pockets: [{ name: "Food", rolloverGroupId: food, budgetAmountCents: 10000, categories: ["groceries"] }],
    },
  });
  assert.equal(saved.success, true, JSON.stringify(saved));
  const spend = (category, amount) => ok(user, "save-expense", {
    ...createMetadata(), userId: user.id, amount, category, categoryAlreadyResolved: true, currency: "EUR",
    date: "2026-10-09", accountId: null,
  });
  await spend("groceries", 10);
  await spend("restaurants", 7.5);
  let plan = await pocketMonth(user);
  assert.deepEqual(spentOf(plan), { Food: 1000 });
  const envelope = plan.envelopes.find((e) => e.name === "Food");

  // The "assign_pocket_category" outbox write of 5.1.0
  // (mobile_outbox_sync_provider.dart:1354): a direct upsert of the link.
  unwrap(await user.client.from("envelope_category_links").upsert(
    { envelope_id: envelope.id, category: "restaurants", created_at: new Date().toISOString() },
    { onConflict: "envelope_id,category" },
  ));
  plan = await pocketMonth(user);
  assert.deepEqual(spentOf(plan), { Food: 1750 }, "the linked category counts in the month both apps read");
  assert.deepEqual(plan.uncategorized_totals, []);
  const desktop = await rpc(user, "get_pockets_month_v3", {
    p_user_id: user.id, p_scope: "personal", p_budget_month: month, p_household_id: null,
    p_currency: "EUR", p_include_projected_recurring: false,
  });
  assert.deepEqual(spentOf(desktop), { Food: 1750 }, "Desktop reads the same");
});
