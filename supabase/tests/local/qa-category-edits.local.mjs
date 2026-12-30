import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { actor, call, grantPlus, literal, ok, sqlJson, unwrap } from "./edge-http.mjs";
import { account, startPlaidStub, txn } from "./plaid-stub.mjs";

// Manual category corrections (final release QA, agent 2). Customer report on
// 5.1.0+280: a PHP 8,000 withdrawal saved as "savings" was changed to "taxes"
// and later showed "savings" again, as did other corrected rows. Assertions
// read the stored rows and the Mobile sync pull, not only the replies.
// No model or provider key is configured, so no classifier runs here.
// Edge endpoints exercised (register in backend-inventory.mjs):
// "save-wallet", "save-expense", "update-expense", "manage-user-categories", "list-wallets",
// "update-transactions-batch", "plaid-create-link-token",
// "plaid-exchange-public-token", "bank-sync-processor", "plaid-sync-transactions",
// "save-recurring-occurrence-override".

const internal = () => ({ headers: { "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET } });
const month = "2026-11-01";
const day = (value) => `2026-11-${String(value).padStart(2, "0")}`;

let stub;
before(async () => { stub = await startPlaidStub(); });
after(async () => { await stub?.close(); });

const rowOf = async (id) => (await sqlJson(`select category, category_icon_key, amount_cents::int as cents,
  currency, account_id, sync_revision::bigint as revision, user_overrides, deleted_at is not null as deleted
  from public.expenses where id = ${literal(id)}`)).at(0);
const categoriesOf = async (ids) => Object.fromEntries((await sqlJson(`select id, category from public.expenses
  where id in (${ids.map(literal).join(",")})`)).map(({ id, category }) => [id, category]));

const pull = async (user, cursor = 0) => unwrap(await user.client.rpc("mobile_sync_pull_v1", {
  p_user_id: user.id, p_cursor: cursor, p_verify: true,
}));

async function planPockets(user, currency, pockets) {
  unwrap(await user.client.rpc("register_pocket_client_capability_v1", { p_capability: 2, p_platform: "desktop" }));
  const saved = unwrap(await user.client.rpc("save_pockets_month_v1", {
    p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: month,
    p_currency: currency, p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: {
      totalBudgetCents: pockets.length * 2_000_000,
      pockets: pockets.map(([name, categories]) => ({
        name, budgetAmountCents: 2_000_000, rolloverGroupId: randomUUID(), categories, currencyTracking: "all",
      })),
    },
  }));
  assert.equal(saved.success, true);
}

const pocketSpend = async (user, currency) => Object.fromEntries(unwrap(await user.client.rpc("get_pockets_month_v3", {
  p_user_id: user.id, p_scope: "personal", p_budget_month: month, p_currency: currency,
  p_include_projected_recurring: false,
})).envelopes.map(({ name, spent_cents }) => [name, spent_cents]));

const walletBalance = async (user, id) => (await ok(user, "list-wallets", { currency: "PHP" }))
  .data.find((wallet) => wallet.id === id)?.current_balance_cents;

test("regression: an installed 5.1.0 app's category correction is stored, survives replays and sync, and recategorises nothing else", { timeout: 240_000 }, async () => {
  const user = await actor();
  const wallet = (await ok(user, "save-wallet", {
    name: "Synthetic GCash", currency: "PHP", openingBalanceCents: 5_000_000,
  })).data;
  await planPockets(user, "PHP", [["Savings", ["savings"]], ["Taxes", ["taxes"]]]);
  const save = (overrides) => ({
    amount: 8000, currency: "PHP", date: day(10), accountId: wallet.id, category: "savings",
    categoryAlreadyResolved: true, description: "Withdrawal", idempotencyKey: randomUUID(), ...overrides,
  });

  // History the correction must not touch: the same description saved
  // earlier, and rows in Korean, Chinese and English.
  const history = [];
  for (const body of [
    save({ amount: 500, date: day(2) }),
    save({ amount: 300, date: day(3), description: "적금 이체" }),
    save({ amount: 200, date: day(4), description: "储蓄转账" }),
    save({ amount: 100, date: day(5), description: "Savings top-up", accountId: null }),
  ]) history.push((await ok(user, "save-expense", body)).data.id);

  // The withdrawal as the app's AI save sends it (keyed, already resolved).
  const create = save({});
  const created = (await ok(user, "save-expense", create)).data;
  assert.equal((await rowOf(created.id)).category, "savings");
  const firstPull = await pull(user);
  const before = firstPull.transactions.find(({ id }) => id === created.id);
  assert.equal(before.category, "savings");
  assert.deepEqual(await pocketSpend(user, "PHP"), { Savings: 910_000, Taxes: 0 });
  const balanceBefore = await walletBalance(user, wallet.id);
  assert.equal(balanceBefore, 5_000_000 - 900_000, "PHP 500 + 300 + 200 + 8,000 from the wallet");

  // update_transaction exactly as 5.1.0+280 dispatches it from its outbox
  // (TransactionEditNotifier + unified_transaction_sheet): the icon key is
  // always sent with a category change, no baseline. Before the release the
  // allow-list refused it (400 "Unsupported update field: category_icon_key"),
  // the outbox retried and finally restored "savings" on the device.
  const legacyEdit = {
    clientMutationId: randomUUID(), idempotencyKey: randomUUID(), userId: user.id,
    expenseId: created.id, updates: { category: "taxes", category_icon_key: null },
    clientTimezoneOffsetMinutes: 480,
  };
  const edited = await ok(user, "update-expense", legacyEdit);
  assert.equal(edited.data.category, "taxes");
  let stored = await rowOf(created.id);
  assert.equal(stored.category, "taxes");
  assert(Number(stored.revision) > Number(before.sync_revision ?? 0), "the edit advances the sync revision");
  const editedRevision = Number(stored.revision);

  // A lost reply re-sends the same edit; the create's lost reply re-sends the
  // AI save. Neither brings back "savings".
  assert.equal((await ok(user, "update-expense", legacyEdit)).data.category, "taxes");
  const replayedCreate = await ok(user, "save-expense", create);
  assert.equal(replayedCreate.duplicate, true);
  assert.equal(replayedCreate.data.category, "taxes", "the save replay reports the row as it is now");
  stored = await rowOf(created.id);
  assert.deepEqual([stored.category, stored.cents, stored.account_id], ["taxes", 800_000, wallet.id]);

  // Mobile pull from the earlier cursor and a full pull both carry the edit.
  for (const cursor of [firstPull.horizon, 0]) {
    const page = await pull(user, cursor);
    const row = page.transactions.find(({ id }) => id === created.id);
    assert.equal(row?.category, "taxes", `pull from ${cursor}`);
    assert(Number(row.sync_revision ?? editedRevision) >= editedRevision);
  }

  // "Remember this category" (Mobile set_preference after the edit synced).
  const remembered = await ok(user, "manage-user-categories", { action: "set_preference", expenseId: created.id, category: "taxes" });
  assert.equal(remembered.success, true);

  // Pocket and wallet follow the edit; nothing else was recategorised.
  assert.deepEqual(await pocketSpend(user, "PHP"), { Savings: 110_000, Taxes: 800_000 });
  assert.equal(await walletBalance(user, wallet.id), balanceBefore, "a category edit moves no money");
  assert.deepEqual(Object.values(await categoriesOf(history)), ["savings", "savings", "savings", "savings"]);

  // A later explicit choice by the user is stored as chosen.
  const explicit = (await ok(user, "save-expense", save({ amount: 50, date: day(12), categorySource: "user" }))).data;
  assert.equal((await rowOf(explicit.id)).category, "savings");
  assert.equal((await rowOf(created.id)).category, "taxes");
});

test("regression: a replayed \"save-recurring-occurrence-override\" keeps a category the user changed after the payment was recorded", { timeout: 180_000 }, async () => {
  const user = await actor();
  const wallet = (await ok(user, "save-wallet", { name: "Synthetic PHP wallet", currency: "PHP", openingBalanceCents: 5_000_000 })).data;
  const series = (await ok(user, "save-expense", {
    amount: 8000, currency: "PHP", date: "2026-09-10", accountId: wallet.id, category: "savings",
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), description: "Monthly withdrawal",
    isRecurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2026-09-10", end_date: "2026-11-30" },
  })).data;
  assert.equal(series.is_recurring, true);

  // Mobile records the October payment with its terms (category included);
  // the reply is lost, so the device keeps the request queued.
  const override = {
    recurringId: series.id, scheduledOccurrenceDate: "2026-10-10", paidDate: "2026-10-10", amount: 8000,
    accountId: wallet.id, category: "savings", currency: "PHP", idempotencyKey: randomUUID(),
  };
  const paid = (await ok(user, "save-recurring-occurrence-override", override)).data.transaction;
  assert.equal(paid.category, "savings");

  // Meanwhile the user corrects the payment's category on another device.
  const edited = await ok(user, "update-expense", {
    expenseId: paid.id, updates: { category: "taxes" }, baseline: { category: "savings" },
  });
  assert.equal(edited.data.category, "taxes");

  // The queued request is retried (idempotent replay of the recorded payment).
  const replay = (await ok(user, "save-recurring-occurrence-override", override)).data;
  assert.equal(replay.duplicate, true);
  assert.equal(replay.transaction.id, paid.id);
  assert.equal((await rowOf(paid.id)).category, "taxes", "a replay must not restore the recorded payment's earlier category");
});

// --- Bank rows -------------------------------------------------------------

async function drainJobs(connectionId) {
  for (let round = 0; round < 60; round += 1) {
    const [{ queued }] = await sqlJson(`select count(*)::int as queued from public.bank_sync_jobs
      where bank_connection_id = ${literal(connectionId)}
        and (status = 'processing' or (status = 'pending' and (next_attempt_at is null or next_attempt_at <= now())))`);
    if (queued === 0) return;
    await ok(null, "bank-sync-processor", {}, internal());
    await delay(200); // The first import can still be running since the exchange has started it.
  }
  assert.fail(`sync jobs for ${connectionId} did not drain`);
}

async function connectBank(user) {
  const tag = randomUUID().slice(0, 8);
  const chk = `${tag}-chk`;
  const item = stub.item({
    accounts: [account({ id: chk, name: "Synthetic checking", current: 900, mask: String(randomInt(1000, 9999)) })],
    institutionId: `ins_${tag}`,
  });
  const groceries = { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_GROCERIES", merchant: "Synthetic Market" };
  item.page({ added: [
    txn({ id: `${tag}-a`, accountId: chk, amount: 25, date: day(3), ...groceries }),
    txn({ id: `${tag}-b`, accountId: chk, amount: 12, date: day(4), ...groceries }),
  ] });
  const link = await ok(user, "plaid-create-link-token", { platform: "ios", countryCode: "US" });
  const exchanged = await ok(user, "plaid-exchange-public-token", {
    publicToken: item.publicToken, linkCompletionNonce: link.linkCompletionNonce, countryCode: "US",
    institutionId: item.institutionId, institutionName: "Synthetic Bank", selectedAccounts: [{ id: chk }],
  });
  await drainJobs(exchanged.connectionId);
  return { item, chk, tag, groceries, connectionId: exchanged.connectionId };
}

const bankRows = async (userId) => Object.fromEntries((await sqlJson(`select id, provider_transaction_id as txn,
  amount_cents::int as cents, category, merchant, user_overrides from public.expenses
  where user_id = ${literal(userId)} and provider = 'plaid' and deleted_at is null`)).map((row) => [row.txn, row]));

test("regression: a batch edit of bank rows (category, merchant rename) survives the bank's next update of those rows", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, tag, groceries, connectionId } = await connectBank(owner);
  let rows = await bankRows(owner.id);
  const a = rows[`${tag}-a`];
  const b = rows[`${tag}-b`];
  assert(a && b);
  assert.notEqual(a.category, "taxes");

  // Desktop/Mobile batch edits go through update-transactions-batch: a
  // category change and Mobile's merchant bulk rename (custom text).
  await ok(owner, "update-transactions-batch", {
    transactionIds: [a.id, b.id], currencies: ["USD"], updates: { category: "taxes" },
  });
  await ok(owner, "update-transactions-batch", {
    transactionIds: [a.id, b.id], currencies: ["USD"],
    updates: { merchant: "Corner shop (mine)", merchant_id: null, merchant_structured_name: null },
  });
  rows = await bankRows(owner.id);
  assert.deepEqual([rows[`${tag}-a`].category, rows[`${tag}-a`].merchant], ["taxes", "Corner shop (mine)"]);
  assert.deepEqual(
    Object.keys(rows[`${tag}-a`].user_overrides ?? {}).filter((key) => ["category", "merchant"].includes(key)).sort(),
    ["category", "merchant"],
    "recorded as the user's values, as update-expense does",
  );

  // A batch edit of a non-bank row leaves its overrides as they were.
  const manual = (await ok(owner, "save-expense", {
    amount: 9, currency: "USD", date: day(6), accountId: null, category: "groceries",
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).data;
  const manualRow = () => sqlJson(`select category, user_overrides from public.expenses where id = ${literal(manual.id)}`);
  const [beforeBatch] = await manualRow();
  await ok(owner, "update-transactions-batch", {
    transactionIds: [manual.id], currencies: ["USD"], updates: { category: "taxes" },
  });
  assert.deepEqual(await manualRow(), [{ category: "taxes", user_overrides: beforeBatch.user_overrides }]);

  // The bank later corrects the amount of both rows (Plaid "modified").
  item.page({ modified: [
    txn({ id: `${tag}-a`, accountId: chk, amount: 26, date: day(3), ...groceries }),
    txn({ id: `${tag}-b`, accountId: chk, amount: 13, date: day(4), ...groceries }),
  ] });
  const synced = await call(null, "plaid-sync-transactions", { connectionId }, internal());
  assert.equal(synced.status, 200, synced.text);
  rows = await bankRows(owner.id);
  for (const id of [`${tag}-a`, `${tag}-b`]) {
    assert.deepEqual(
      [rows[id].category, rows[id].merchant],
      ["taxes", "Corner shop (mine)"],
      `${id}: the user's batch edit is kept (provider amount ${rows[id].cents})`,
    );
  }
  assert.deepEqual([rows[`${tag}-a`].cents, rows[`${tag}-b`].cents], [2600, 1300], "provider amounts still apply");
});
