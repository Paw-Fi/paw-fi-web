// "Reset my data" clears Personal and private Spaces only, and deleting an
// account leaves the Space its Pocket plans and ends every bank connection.
// The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asUser, createSpace, createUser, fullSchema, grantPlus, newId } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const one = async (db, sql, params) => (await rows(db, sql, params))[0];
const count = async (db, table, ids) =>
  Number((await one(db, `select count(*) n from public.${table} where id = any($1)`, [ids])).n);

async function insert(db, table, values) {
  const id = values.id ?? newId();
  const row = { id, ...values };
  const keys = Object.keys(row);
  await db.query(`insert into public.${table}(${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")})`,
    Object.values(row));
  return id;
}

const wallet = (db, user, household, extra = {}) => insert(db, "accounts", {
  user_id: user, household_id: household, name: "Wallet", icon: "wallet", color: "#000", currency: "EUR", ...extra,
});
const expense = (db, user, household, extra = {}) => insert(db, "expenses", {
  user_id: user, household_id: household, date: "2026-12-10", amount_cents: 3000, currency: "EUR", category: "groceries", ...extra,
});
const transfer = (db, user, household, from, to) => insert(db, "account_transfers", {
  created_by_user_id: user, household_id: household, from_account_id: from, to_account_id: to,
  amount_cents: 500, currency: "EUR", date: "2026-12-10",
});

async function plan(db, user, household, month = "2026-12-01", extra = {}) {
  const budget = await insert(db, "budgets", {
    user_id: user, household_id: household, period_month: month, currency: "EUR", total_budget_cents: 20000, ...extra,
  });
  const pocket = await insert(db, "budget_envelopes", {
    budget_id: budget, user_id: user, household_id: household, name: "Groceries", budget_percentage: 100,
    budget_amount_cents: 20000, currency: "EUR",
  });
  await insert(db, "envelope_category_links", { envelope_id: pocket, category: "groceries" });
  return { budget, pocket };
}

async function bank(db, user, household) {
  const connection = newId();
  await db.query(`insert into public.bank_connections(id, user_id, household_id, provider, plaid_item_id, provider_item_id,
      access_token_encrypted, status) values ($1, $2, $3, 'plaid', $4, $4, $5, 'active')`,
  [connection, user, household, `item-${connection}`, `secret-${connection}`]);
  return connection;
}

// U has everything in Personal, a private Space, a Space shared with M, and
// a Space of M that U has left.
async function world(t) {
  const db = await fullSchema(t);
  const [U, M] = [await createUser(db), await createUser(db)];
  for (const user of [U, M]) await grantPlus(db, user);
  const alone = await createSpace(db, U, [], "Mine");
  const shared = await createSpace(db, U, [M], "Ours");
  const left = await createSpace(db, M, [], "Left");
  const scopes = {};
  for (const [name, household] of Object.entries({ personal: null, alone, shared, left })) {
    if (name === "left") await db.query("insert into public.household_members(household_id, user_id, role) values ($1, $2, 'member')", [left, U]);
    const from = await wallet(db, U, household);
    const to = await wallet(db, U, household);
    const paid = await expense(db, U, household, { account_id: from });
    const series = await expense(db, U, household, { is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2026-12-10" } });
    const capture = await insert(db, "wallet_capture_events", {
      user_id: U, scope_key: name, household_id: household, capture_source: "apple_pay", exact_event_key: name,
      logical_fingerprint: name, transaction_type: "expense", amount_cents: 3000, currency: "EUR",
      transaction_date: "2026-12-10", notification_posted_at: "2026-12-10T10:00:00Z", status: "saved", expense_id: paid,
    });
    const classified = await insert(db, "notification_capture_classifications", {
      user_id: U, event_key: name, source_package: "bank", status: "saved", expense_id: paid,
    });
    scopes[name] = {
      household, wallets: [from, to], entries: [paid, series], transfer: await transfer(db, U, household, from, to),
      plan: await plan(db, U, household), capture, classified,
      scenario: await insert(db, "ai_scenario_history", { user_id: U, household_id: household, question: "?", answer: "!" }),
      job: await insert(db, "file_import_jobs", {
        user_id: U, fingerprint: name, file_name: "a.csv", format: "csv", byte_count: 1, household_id: household,
        is_portfolio: false, currency: "EUR", language: "en", local_date: "2026-12-10", timezone: "UTC",
        offset_minutes: 0, skip_duplicates: true, request_key: name, status: "queued",
      }),
    };
    if (name === "left") await db.query("delete from public.household_members where household_id = $1 and user_id = $2", [left, U]);
  }
  return { db, U, M, alone, shared, left, scopes };
}

const left = async (db, { entries, transfer: moved, plan: { budget, pocket }, capture, classified, scenario, job }) => ({
  entries: await count(db, "expenses", entries),
  transfer: await count(db, "account_transfers", [moved]),
  plan: await count(db, "budgets", [budget]) + await count(db, "budget_envelopes", [pocket]),
  capture: await count(db, "wallet_capture_events", [capture]),
  classified: await count(db, "notification_capture_classifications", [classified]),
  scenario: await count(db, "ai_scenario_history", [scenario]),
  job: await count(db, "file_import_jobs", [job]),
});
const nothing = { entries: 0, transfer: 0, plan: 0, capture: 0, classified: 0, scenario: 0, job: 0 };
const everything = { entries: 2, transfer: 1, plan: 2, capture: 1, classified: 1, scenario: 1, job: 1 };

test("a reset clears Personal and private Spaces and leaves shared Spaces untouched", async (t) => {
  const { db, U, alone, shared, scopes } = await world(t);
  const spaceBank = await bank(db, U, shared);
  const ownBank = await bank(db, U, null);
  // Old data: an entry of a shared Space in a Personal wallet.
  await db.exec("alter table public.expenses disable trigger user");
  await db.query("update public.expenses set account_id = $1 where id = $2", [scopes.personal.wallets[0], scopes.shared.entries[1]]);
  await db.exec("alter table public.expenses enable trigger user");

  const request = newId();
  await asUser(db, U, "select public.request_financial_data_reset($1, $2)", [request, U]);
  await db.query("select public.process_financial_data_reset_job()");
  assert.deepEqual(await rows(db, "select status, failure_detail from public.financial_reset_jobs"), [{ status: "completed", failure_detail: null }]);
  const [{ job }] = await asUser(db, U, "select public.get_financial_data_reset($1, $2) job", [request, U]);
  assert.deepEqual(job, { id: request, status: "completed", clearedSpaceIds: [alone] });

  assert.deepEqual(await left(db, scopes.personal), nothing);
  assert.deepEqual(await left(db, scopes.alone), nothing);
  assert.deepEqual(await left(db, scopes.shared), everything);
  assert.deepEqual(await left(db, scopes.left), everything);
  assert.equal(await count(db, "accounts", scopes.personal.wallets), 0);
  assert.equal(await count(db, "accounts", [scopes.alone, scopes.shared, scopes.left].flatMap(({ wallets }) => wallets)), 6);
  assert.equal((await one(db, "select account_id from public.expenses where id = $1", [scopes.shared.entries[1]])).account_id, null);
  assert.deepEqual(await rows(db, "select connection_id from public.plaid_offboarding_jobs"), [{ connection_id: ownBank }]);
  assert.equal((await one(db, "select status from public.bank_connections where id = $1", [spaceBank])).status, "active");

  // The synchronous call does the same.
  await expense(db, U, null);
  const later = await expense(db, U, shared);
  const [{ reset }] = await asUser(db, U, "select public.reset_user_financial_data() reset");
  assert.equal(reset.success, true);
  assert.deepEqual(reset.cleared_space_ids, [alone]);
  assert.equal(await count(db, "expenses", [later, ...scopes.shared.entries]), 3);
  assert.equal(Number((await one(db, "select count(*) n from public.expenses where household_id is null")).n), 0);
});

/** `payer` paid `expenseId`; each member's part is the given cents. */
async function split(db, household, expenseId, payer, shares, extra = {}) {
  const group = await insert(db, "expense_split_groups", {
    household_id: household, expense_id: expenseId, payer_user_id: payer, split_type: "amount", currency: "EUR",
    total_amount_cents: Object.values(shares).reduce((sum, cents) => sum + cents, 0), ...extra,
  });
  for (const [user, cents] of Object.entries(shares)) {
    await insert(db, "expense_split_lines", { split_group_id: group, user_id: user, amount_cents: cents, is_settled: false, settled_at: null });
  }
  await db.query("update public.expenses set split_group_id = $1 where id = $2", [group, expenseId]);
  return group;
}

/** What U and F owe each other in the Space, as each of them reads it. */
async function debt(db, household, U, F) {
  // The token also covers parts of 0.00, which a reset clears.
  const calculation = async (user, other) => {
    const [{ reply: { snapshot_token: _token, ...reply } }] = await asUser(db, user,
      "select public.households_get_settlement_calculation_v3($1, $2, 'EUR') reply", [household, other]);
    return reply;
  };
  const former = (await asUser(db, F, "select * from public.households_get_former_space_balances_v1()"))
    .filter((row) => row.household_id === household);
  return {
    former: former.map(({ other_user_id, currency, net_cents }) => ({ other_user_id, currency, net_cents: Number(net_cents) })),
    own: await asUser(db, U, "select * from public.households_get_pairwise_settlement_balances_v2($1, 'EUR')", [household]),
    ownCalculation: await calculation(U, F), formerCalculation: await calculation(F, U),
  };
}

async function settle(db, household, from, to, cents) {
  const [{ reply: { snapshot_token: token } }] = await asUser(db, from,
    "select public.households_get_settlement_calculation_v3($1, $2, 'EUR') reply", [household, to]);
  const [{ reply }] = await asUser(db, from,
    "select public.households_settle_amount_and_notify_v2($1, $2, 'to_member', $3, 'EUR', $4, $5) reply",
    [household, to, cents, token, newId()]);
  assert.equal(reply.status, "applied");
}

// Spaces that F has left, so U is alone there. In "owed" U paid 30.00 and F's
// part is 20.00; in "owes" F paid 30.00, U recorded it and U's part is 20.00.
async function formerMemberWorld(t) {
  const db = await fullSchema(t);
  const [U, F] = [await createUser(db), await createUser(db)];
  for (const user of [U, F]) await grantPlus(db, user);
  const spaces = {};
  for (const direction of ["owed", "owes"]) {
    for (const paid of [0, 500, 2000]) {
      const household = await createSpace(db, U, [F], `${direction} ${paid}`);
      const account = await wallet(db, U, household, { opening_balance_cents: 10000 });
      const [payer, debtor] = direction === "owed" ? [U, F] : [F, U];
      const shared = await expense(db, U, household, { account_id: account });
      await split(db, household, shared, payer, { [payer]: 1000, [debtor]: 2000 });
      if (paid) await settle(db, household, debtor, payer, paid);
      const alone = await expense(db, U, household, { account_id: account });
      // Only U's: like every split it names F too, with nothing to pay.
      const own = await expense(db, U, household);
      await split(db, household, own, U, { [U]: 3000, [F]: 0 });
      spaces[`${direction} ${paid}`] = { household, account, shared, cleared: [alone, own], plan: await plan(db, U, household) };
    }
  }
  const leave = () => db.query("delete from public.household_members where user_id = $1", [F]);
  return { db, U, F, spaces, leave };
}

test("a reset keeps what a debt with a former member is calculated from, and clears the rest of the Space", async (t) => {
  const { db, U, F, spaces, leave } = await formerMemberWorld(t);
  await leave();
  const before = {};
  for (const [name, { household }] of Object.entries(spaces)) before[name] = await debt(db, household, U, F);
  assert.deepEqual(Object.fromEntries(Object.entries(before).map(([name, { former }]) => [name, former.map((row) => row.net_cents)])), {
    // Seen by F: what they still owe is positive, what they are owed negative.
    "owed 0": [2000], "owed 500": [1500], "owed 2000": [],
    "owes 0": [-2000], "owes 500": [-1500], "owes 2000": [],
  });

  // Repeated: the second reset finds the same entries.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [{ reset }] = await asUser(db, U, "select public.reset_user_financial_data() reset");
    assert.equal(reset.success, true, JSON.stringify(reset));
    assert.deepEqual(reset.cleared_space_ids, Object.values(spaces).map(({ household }) => household).sort());
    for (const [name, { household, account, shared, cleared, plan: { budget, pocket } }] of Object.entries(spaces)) {
      assert.deepEqual(await debt(db, household, U, F), before[name], name);
      assert.deepEqual(await rows(db, "select id, account_id, deleted_at from public.expenses where household_id = $1", [household]),
        [{ id: shared, account_id: account, deleted_at: null }], name);
      assert.equal(await count(db, "expenses", cleared), 0, name);
      assert.equal(await count(db, "budgets", [budget]) + await count(db, "budget_envelopes", [pocket]), 0, name);
    }
  }

  // A device that dropped its copy of the Space receives them again.
  const [{ reply }] = await asUser(db, U, "select public.mobile_sync_pull_v1($1, 0, null, null, 500, true) reply", [U]);
  assert.deepEqual(reply.transactions.map((row) => row.id).sort(), Object.values(spaces).map(({ shared }) => shared).sort());
  // Both can still settle the rest.
  await settle(db, spaces["owed 500"].household, F, U, 1500);
  await settle(db, spaces["owes 500"].household, U, F, 1500);
  for (const name of ["owed 500", "owes 500"]) assert.deepEqual((await debt(db, spaces[name].household, U, F)).former, []);
});

test("a reset clears shared income nobody settled, and keeps what was settled of one", async (t) => {
  const db = await fullSchema(t);
  const [U, F] = [await createUser(db), await createUser(db)];
  for (const user of [U, F]) await grantPlus(db, user);
  const spaces = {};
  for (const paid of [0, 500]) {
    const household = await createSpace(db, U, [F], `income ${paid}`);
    const income = await expense(db, U, household, { type: paid ? "expense" : "income" });
    await split(db, household, income, U, { [U]: 1000, [F]: 2000 });
    if (paid) {
      await settle(db, household, F, U, paid);
      // As a bank corrects it.
      await db.query("update public.expenses set type = 'income' where id = $1", [income]);
    }
    // Something F does owe, so there is a debt to compare.
    const dinner = await expense(db, U, household);
    await split(db, household, dinner, U, { [U]: 2000, [F]: 1000 });
    spaces[paid] = { household, income, dinner };
  }
  await db.query("delete from public.household_members where user_id = $1", [F]);
  const before = {};
  for (const [paid, { household }] of Object.entries(spaces)) before[paid] = await debt(db, household, U, F);
  assert.deepEqual([before[0], before[500]].map(({ former }) => former.map((row) => row.net_cents)), [[1000], [1000]]);

  const [{ reset }] = await asUser(db, U, "select public.reset_user_financial_data() reset");
  assert.equal(reset.success, true, JSON.stringify(reset));
  assert.equal(await count(db, "expenses", [spaces[0].income]), 0);
  assert.equal(await count(db, "expenses", [spaces[500].income, spaces[0].dinner, spaces[500].dinner]), 3);
  for (const [paid, { household }] of Object.entries(spaces)) assert.deepEqual(await debt(db, household, U, F), before[paid], paid);
});

test("a kept entry stays when its series, its transfer or its split is cleared, with its receipt and capture", async (t) => {
  const { db, U, F, spaces: { "owed 0": { household, account, shared } }, leave } = await formerMemberWorld(t);
  const url = `https://example.test/storage/v1/object/public/expense-receipts/receipts/${U}/kept.jpg`;
  await db.query("update public.expenses set receipt_image_url = $1 where id = $2", [url, shared]);
  const capture = (key, expenseId) => insert(db, "wallet_capture_events", {
    user_id: U, scope_key: key, household_id: household, capture_source: "apple_pay", exact_event_key: key,
    logical_fingerprint: key, transaction_type: "expense", amount_cents: 3000, currency: "EUR",
    transaction_date: "2026-12-10", notification_posted_at: "2026-12-10T10:00:00Z", status: "saved", expense_id: expenseId,
  });
  const clearedEntry = await expense(db, U, household);
  const [keptCapture, clearedCapture] = [await capture("kept", shared), await capture("cleared", clearedEntry)];

  // A split series with one payment, and one that was paid without a split.
  const series = await expense(db, U, household, {
    is_recurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2026-11-10" }, date: "2026-11-10",
  });
  await split(db, household, series, U, { [U]: 1500, [F]: 1500 }, { is_recurring_template: true });
  const pay = async (date, splits) => (await one(db, `select public.confirm_recurring_occurrence_v1($1, $2, $3, $3, 3000, null, null, null,
    p_custom_splits => $4, p_payer_user_id => $1) reply`, [U, series, date, splits])).reply;
  await pay("2026-11-10", { splitType: "equal", memberSplits: [{ userId: U }, { userId: F }] });
  await pay("2026-12-10", null);
  const payments = await rows(db, "select id, split_group_id from public.expenses where parent_recurring_id = $1 order by scheduled_occurrence_date", [series]);

  // A transfer whose fee was split.
  const savings = await wallet(db, U, household);
  const { reply: { data: moved } } = await one(db, "select public.mutate_wallet_transfer_v2($1, 'create', $2) reply", [U, {
    fromAccountId: account, toAccountId: savings, amountCents: 2000, currency: "EUR", toAmountCents: 2000, toCurrency: "EUR",
    exchangeRate: "1", feeAmountCents: 150, date: "2026-12-10", clientRecordId: newId(), transferContractVersion: 2,
  }]);
  await split(db, household, moved.fee_expense_id, U, { [U]: 50, [F]: 100 });

  // Settled before payments were recorded by amount: only the mark is left.
  const settled = await expense(db, U, household);
  const settledGroup = await split(db, household, settled, U, { [U]: 3000, [F]: 0 });
  await db.exec("alter table public.expense_split_lines disable trigger user");
  await db.query("update public.expense_split_lines set is_settled = true, settled_at = now() where split_group_id = $1", [settledGroup]);
  await db.exec("alter table public.expense_split_lines enable trigger user");

  await leave();
  const before = await debt(db, household, U, F);
  const request = newId();
  await asUser(db, U, "select public.request_financial_data_reset($1, $2)", [request, U]);
  await db.query("select public.process_financial_data_reset_job()");
  assert.deepEqual(await rows(db, "select status, failure_detail from public.financial_reset_jobs"), [{ status: "completed", failure_detail: null }]);

  assert.deepEqual(await debt(db, household, U, F), before);
  const kept = await rows(db, `select id, parent_recurring_id, scheduled_occurrence_date, transfer_fee_transfer_id, deleted_at
    from public.expenses where household_id = $1 order by id`, [household]);
  assert.deepEqual(kept, [shared, payments[0].id, moved.fee_expense_id, settled].sort().map((id) => ({
    id, parent_recurring_id: null, scheduled_occurrence_date: null, transfer_fee_transfer_id: null, deleted_at: null,
  })));
  assert.equal(await count(db, "account_transfers", [moved.id]), 0);
  assert.equal(await count(db, "recurring_occurrences", (await rows(db, "select id from public.recurring_occurrences")).map(({ id }) => id)), 0);
  assert.equal(await count(db, "accounts", [account, savings]), 2);
  assert.deepEqual(await rows(db, "select id from public.wallet_capture_events where id = any($1)", [[keptCapture, clearedCapture]]), [{ id: keptCapture }]);
  assert.deepEqual((await one(db, "select public.storage_objects_in_use_v1($1) paths", [U])).paths, [`expense-receipts/receipts/${U}/kept.jpg`]);
});

// The file after them writes the reset functions once more, word for word but
// for a key (reset-cleanup-internal-key-postgres.test.mjs compares the two).
const RESET = { until: "20261228221000_reset_cleanup_calls_use_internal_key.sql" };

/** A Private Space; the apps let nobody else into one. */
async function privateSpace(db, owner, members = []) {
  const space = await createSpace(db, owner, members, "Private");
  await db.query("update public.households set is_portfolio = true where id = $1", [space]);
  return space;
}

test("a reset removes the wallets and bank connections of a Private Space too, and of no other Space", async (t) => {
  const db = await fullSchema(t, RESET);
  const [U, M] = [await createUser(db), await createUser(db)];
  for (const user of [U, M]) await grantPlus(db, user);
  const scopes = {
    personal: null, private: await privateSpace(db, U),
    alone: await createSpace(db, U, [], "Mine"), shared: await createSpace(db, U, [M], "Ours"),
  };
  const made = {};
  for (const [name, household] of Object.entries(scopes)) {
    const connection = await bank(db, U, household);
    const account = await insert(db, "bank_accounts", {
      bank_connection_id: connection, user_id: U, plaid_account_id: name, name, currency: "EUR",
    });
    const wallets = [
      await wallet(db, U, household, { linked_bank_account_id: account }),
      await wallet(db, U, household, { is_system: true, name: "Spending" }),
    ];
    await expense(db, U, household, { account_id: wallets[0], bank_account_id: account });
    await transfer(db, U, household, ...wallets);
    const raw = await insert(db, "bank_transaction_raw", { bank_connection_id: connection, bank_account_id: account, provider: "plaid", payload: {} });
    // A sign-in at the bank that was not finished: once for a new bank, once for this one.
    const signIns = [];
    for (const target of [{ target_household_id: household }, { connection_id: connection }]) signIns.push(await insert(db, "plaid_link_update_sessions", {
      user_id: U, nonce: newId(), mode: "create", expires_at: "2099-01-01T00:00:00Z", ...target,
    }));
    made[name] = { connection, account, wallets, raw, signIns };
  }

  const [{ reset }] = await asUser(db, U, "select public.reset_user_financial_data() reset");
  assert.equal(reset.success, true, JSON.stringify(reset));
  assert.deepEqual(reset.cleared_space_ids, [scopes.private, scopes.alone].sort());
  const found = {};
  for (const [name, { connection, account, wallets, raw, signIns }] of Object.entries(made)) found[name] = {
    wallets: await count(db, "accounts", wallets),
    bankAccounts: await count(db, "bank_accounts", [account]),
    bank: (await one(db, "select status from public.bank_connections where id = $1", [connection])).status,
    raw: await count(db, "bank_transaction_raw", [raw]),
    signIns: await count(db, "plaid_link_update_sessions", signIns),
    endAtPlaid: (await rows(db, "select 1 from public.plaid_offboarding_jobs where connection_id = $1 and access_token_encrypted is not null", [connection])).length,
  };
  const removed = { wallets: 0, bankAccounts: 0, bank: "disabled", raw: 0, signIns: 0, endAtPlaid: 1 };
  const kept = { wallets: 2, bankAccounts: 1, bank: "active", raw: 1, signIns: 2, endAtPlaid: 0 };
  assert.deepEqual(found, { personal: removed, private: removed, alone: kept, shared: kept });
  assert.equal(reset.removed_wallets, 4);
});

test("a wallet of a Private Space stays when something in it stays", async (t) => {
  // Old data: today nobody else can join a Private Space.
  const db = await fullSchema(t, RESET);
  const [U, F] = [await createUser(db), await createUser(db)];
  for (const user of [U, F]) await grantPlus(db, user);
  const space = await createSpace(db, U, [F], "Private");
  const names = ["own", "debt", "theirEntry", "theirTransferFrom", "theirTransferTo"];
  const wallets = {};
  for (const name of names) wallets[name] = await wallet(db, U, space, { name });
  const theirs = await wallet(db, F, space, { name: "theirs" });
  const owed = await expense(db, U, space, { account_id: wallets.debt });
  await split(db, space, owed, U, { [U]: 1000, [F]: 2000 });
  const theirEntry = await expense(db, F, space, { account_id: wallets.theirEntry });
  const theirTransfer = await transfer(db, F, space, wallets.theirTransferFrom, wallets.theirTransferTo);
  for (const name of names) await expense(db, U, space, { account_id: wallets[name] });
  await db.query("delete from public.household_members where user_id = $1", [F]);
  await db.query("update public.households set is_portfolio = true where id = $1", [space]);
  const before = await debt(db, space, U, F);

  const [{ reset }] = await asUser(db, U, "select public.reset_user_financial_data() reset");
  assert.equal(reset.success, true, JSON.stringify(reset));
  assert.deepEqual((await rows(db, "select name from public.accounts order by name")).map((row) => row.name),
    [...names.slice(1), "theirs"].sort());
  assert.deepEqual(await rows(db, "select id, account_id from public.expenses order by id"),
    [{ id: owed, account_id: wallets.debt }, { id: theirEntry, account_id: wallets.theirEntry }].sort((a, b) => a.id.localeCompare(b.id)));
  assert.equal(await count(db, "account_transfers", [theirTransfer]), 1);
  assert.equal(await count(db, "accounts", [theirs]), 1);
  assert.deepEqual(await debt(db, space, U, F), before);
});

test("a reset keeps a Personal entry whose split counts in a Space, without its wallet (F-14)", async (t) => {
  const db = await fullSchema(t, RESET);
  const [U, M] = [await createUser(db), await createUser(db)];
  for (const user of [U, M]) await grantPlus(db, user);
  const space = await createSpace(db, U, [M], "Ours");
  const [personal, spare] = [await wallet(db, U, null), await wallet(db, U, null, { is_default: true })];
  // U paid 30.00 each time. M's part is 20.00, of which M paid the first and 5.00 of the second.
  const shared = async (date, theirs, extra = {}) => {
    const id = await expense(db, U, space, { date, ...extra });
    await split(db, space, id, U, { [U]: 3000 - theirs, [M]: theirs });
    return id;
  };
  const entries = { paid: await shared("2026-12-01", 2000), partlyPaid: await shared("2026-12-02", 2000) };
  await settle(db, space, M, U, 2500);
  entries.open = await shared("2026-12-03", 2000);
  // Nobody owes a part of these two.
  entries.onlyMine = await shared("2026-12-04", 0);
  entries.income = await shared("2026-12-05", 2000, { type: "income" });
  const plain = await expense(db, U, null, { account_id: personal });
  const moved = await transfer(db, U, null, personal, spare);
  // Old data: today an entry loses its split when it moves to Personal. One
  // lost it after it was settled, one is the fee of a Personal transfer.
  const triggers = (state) => db.exec(`alter table public.expenses ${state} trigger user; alter table public.expense_split_groups ${state} trigger user`);
  await triggers("disable");
  await db.query("update public.expenses set household_id = null, account_id = $1 where id = any($2)", [personal, Object.values(entries)]);
  await db.query("delete from public.expense_split_groups where expense_id = $1", [entries.paid]);
  await db.query("update public.expenses set transfer_fee_transfer_id = $1 where id = $2", [moved, entries.open]);
  await triggers("enable");
  const before = await debt(db, space, U, M);
  assert.deepEqual(before.own.map((row) => Number(row.net_cents)), [-1500], "M owes U 15.00: 20.00 twice, less what M paid");

  // Repeated: the second reset finds the same entries.
  for (let attempt = 0; attempt < 2; attempt++) {
    const [{ reset }] = await asUser(db, U, "select public.reset_user_financial_data() reset");
    assert.equal(reset.success, true, JSON.stringify(reset));
    assert.deepEqual(reset.cleared_space_ids, []);
    assert.deepEqual(await rows(db, "select id, account_id, deleted_at from public.expenses order by id"),
      [entries.paid, entries.partlyPaid, entries.open].sort().map((id) => ({ id, account_id: null, deleted_at: null })));
    assert.equal(await count(db, "accounts", [personal, spare]) + await count(db, "account_transfers", [moved]) + await count(db, "expenses", [plain]), 0);
    assert.deepEqual(await debt(db, space, U, M), before);
  }
  await settle(db, space, M, U, 1500);
  // Deleting the account still removes them.
  const [{ deleted }] = await asUser(db, U, "select public.delete_user_account() deleted");
  assert.equal(deleted.success, true, JSON.stringify(deleted));
  assert.equal(await count(db, "expenses", Object.values(entries)), 0);
});

test("a reset looks up which entries were settled once per step, not once per entry", async (t) => {
  const db = await fullSchema(t, RESET);
  const U = await createUser(db);
  await grantPlus(db, U);
  const alone = await createSpace(db, U, [], "Mine");
  // Each names only U, so nobody owes anything, but a settlement could be recorded for it.
  for (let i = 0; i < 5; i++) await split(db, alone, await expense(db, U, alone), U, { [U]: 3000 });
  for (let i = 0; i < 20; i++) await expense(db, U, null);

  await db.exec("set track_functions = 'all'; begin");
  try {
    const [{ reset }] = await asUser(db, U, "select public.reset_user_financial_data() reset");
    assert.equal(reset.success, true, JSON.stringify(reset));
    const { calls } = await one(db, "select sum(calls) calls from pg_stat_xact_user_functions where funcname = 'expenses_with_settlement_activity_v1'");
    // The outer function and the core each ask for the entries that stay.
    assert.equal(Number(calls), 2);
  } finally {
    await db.exec("rollback; reset track_functions");
  }
});

test("deleting an account removes the user's entries also where a former member owes them", async (t) => {
  const { db, U, F, leave } = await formerMemberWorld(t);
  await leave();
  const [{ deleted }] = await asUser(db, U, "select public.delete_user_account() deleted");
  assert.equal(deleted.success, true, JSON.stringify(deleted));
  assert.deepEqual(await rows(db, "select id from public.expenses"), []);
  assert.deepEqual(await rows(db, "select id from public.expense_split_groups"), []);
  assert.deepEqual(await asUser(db, F, "select * from public.households_get_former_space_balances_v1()"), []);
});

test("clients cannot ask for the reset that account deletion uses", async (t) => {
  const { db, U } = await world(t);
  for (const call of [
    "public.reset_user_financial_data_for_actor($1, true)",
    "public.perform_user_financial_data_reset_for_actor($1, null)",
    "public.financial_reset_space_ids_v1($1)",
    "public.financial_reset_kept_expense_ids_v1($1, '{}')",
    "public.storage_objects_in_use_v1($1)",
  ]) {
    await assert.rejects(asUser(db, U, `select ${call}`, [U]), { code: "42501" }, call);
  }
});

test("deleting an account still removes the user's entries everywhere, but not the Space's Pocket plans", async (t) => {
  const { db, U, M, shared, scopes } = await world(t);
  // M is the member here: the Space of U passes to them, the left one is theirs.
  const january = await plan(db, U, shared, "2027-01-01", { continued_from_budget_id: scopes.shared.plan.budget });
  const [{ revision }] = await rows(db, `select revision from public.pocket_month_revisions where scope_id = $1 and period_month = '2027-01-01'`, [shared]);
  await db.query("update public.budgets set continued_revision = $1 where id = $2", [revision, january.budget]);
  await db.query("update public.pocket_month_revisions set revision = $1 where scope_id = $2 and period_month = '2027-01-01'", [revision, shared]);
  const revisions = await rows(db, "select scope_id, period_month, revision from public.pocket_month_revisions where scope_id = any($1) order by 1, 2",
    [[shared, scopes.left.household]]);

  const [{ deleted }] = await asUser(db, U, "select public.delete_user_account() deleted");
  assert.equal(deleted.success, true);
  assert.deepEqual(await rows(db, "select id from auth.users"), [{ id: M }]);
  const plansKept = { ...nothing, plan: 2 };
  assert.deepEqual(await left(db, scopes.personal), nothing);
  assert.deepEqual(await left(db, scopes.alone), nothing);
  assert.deepEqual(await left(db, scopes.shared), plansKept);
  assert.deepEqual(await left(db, scopes.left), plansKept, "the plan of a Space the user had left stays");
  assert.equal(await count(db, "budgets", [january.budget]), 1);
  for (const table of ["budgets", "budget_envelopes"]) {
    assert.deepEqual(await rows(db, `select distinct user_id from public.${table}`), [{ user_id: M }]);
  }
  assert.deepEqual(await rows(db, "select scope_id, period_month, revision from public.pocket_month_revisions where scope_id = any($1) order by 1, 2",
    [[shared, scopes.left.household]]), revisions, "queued edits still apply and continued months still follow");
});

test("a member's deletion keeps the plan they saved and the Pocket they added to the owner's (B-12)", async (t) => {
  const db = await fullSchema(t);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const space = await createSpace(db, ana, [ben]);
  const december = await plan(db, ben, space);
  const january = await plan(db, ana, space, "2027-01-01");
  const added = await insert(db, "budget_envelopes", {
    budget_id: january.budget, user_id: ben, household_id: space, name: "Dining", budget_percentage: 0,
    budget_amount_cents: 0, currency: "EUR",
  });
  const own = await plan(db, ben, null);
  const [{ deleted }] = await asUser(db, ben, "select public.delete_user_account() deleted");
  assert.equal(deleted.success, true);
  assert.equal(await count(db, "budgets", [december.budget, january.budget]), 2);
  assert.equal(await count(db, "budget_envelopes", [december.pocket, january.pocket, added]), 3);
  assert.equal(await count(db, "budgets", [own.budget]), 0);
  assert.deepEqual(await rows(db, "select distinct user_id from public.budget_envelopes"), [{ user_id: ana }]);
  const links = await rows(db, "select envelope_id from public.envelope_category_links");
  assert.deepEqual(links.map((row) => row.envelope_id).sort(), [december.pocket, january.pocket].sort());
});

test("deleting an account queues the removal of every connected bank, also one connected in a Space (B-26)", async (t) => {
  const { db, U, M, alone, shared } = await world(t);
  await db.query("update public.household_members set role = 'admin' where user_id = $1", [M]);
  const kept = await bank(db, M, shared);
  const own = await Promise.all([null, alone, shared].map((household) => bank(db, U, household)));
  for (const connection of [kept, own[2]]) {
    await insert(db, "bank_transaction_raw", { bank_connection_id: connection, provider: "plaid", payload: {} });
  }
  const [{ deleted }] = await asUser(db, U, "select public.delete_user_account() deleted");
  assert.equal(deleted.success, true);
  const jobs = await rows(db, "select connection_id, access_token_encrypted, status, user_id from public.plaid_offboarding_jobs order by connection_id");
  assert.deepEqual(jobs, own.sort().map((id) => ({ connection_id: id, access_token_encrypted: `secret-${id}`, status: "pending", user_id: U })));
  assert.deepEqual(await rows(db, "select id from public.bank_connections"), [{ id: kept }]);
  assert.deepEqual(await rows(db, "select bank_connection_id from public.bank_transaction_raw"), [{ bank_connection_id: kept }]);
  // The worker still gets them now that the account is gone.
  const claimed = await rows(db, "select connection_id from public.claim_pending_plaid_offboarding_jobs(20)");
  assert.equal(claimed.length, 3);
});

test("the offboarding worker ends the connection at Plaid when the account no longer exists", async () => {
  const removed = [];
  const updates = [];
  const table = (name) => {
    const query = {
      update: (values) => (updates.push([name, values]), query), delete: () => query, select: () => query,
      eq: () => query, in: () => query, is: () => query,
      then: (resolve) => resolve({ data: [], error: null }),
    };
    return query;
  };
  const { handler } = await loadModule("plaid-user-offboarding-cleanup/index.ts", {
    env: { SUPABASE_URL: "http://local", SUPABASE_SERVICE_ROLE_KEY: "key" },
    stubs: {
      [SUPABASE_JS]: { createClient: () => ({
        from: table,
        rpc: async () => ({ data: [{ id: "job", user_id: "gone", connection_id: "gone", access_token_encrypted: "secret", attempt_count: 1 }], error: null }),
      }) },
      "shared/auth.ts": { authenticateInternalSecret: async () => ({ success: true }) },
      "shared/token-encryption.ts": { decryptSecret: async (value) => `plain-${value}` },
      "shared/plaid-client.ts": { PlaidError: class extends Error {}, removePlaidItem: async (token) => (removed.push(token), {}) },
    },
  });
  const response = await handler(new Request("http://local", { method: "POST", body: JSON.stringify({ userId: "gone" }) }));
  assert.deepEqual(await response.json(), { success: true, removed: 1, failed: 0 });
  assert.deepEqual(removed, ["plain-secret"]);
  const [, job] = updates.find(([name]) => name === "plaid_offboarding_jobs");
  assert.equal(job.status, "completed");
  assert.equal(job.access_token_encrypted, null);
});

test("receipts and logos still shown in a Space are found, and the storage cleanup keeps them", async (t) => {
  const { db, U, M, shared, scopes } = await world(t);
  const url = (path) => `https://example.test/storage/v1/object/public/${path}`;
  const receipt = `expense-receipts/receipts/${U}/kept 1.jpg`;
  const pocketLogo = `public/${U}/pocket-logos/kept.png`;
  const walletLogo = `public/${U}/wallet-logos/kept.png`;
  await db.query("update public.expenses set receipt_image_url = $1 where id = $2", [url(receipt), scopes.shared.entries[0]]);
  await db.query("update public.budget_envelopes set logo_url = $1 where id = $2", [url(`${pocketLogo}?v=2`), scopes.shared.plan.pocket]);
  await db.query("update public.accounts set logo_url = $1 where id = $2", [url(walletLogo), scopes.shared.wallets[0]]);
  await db.query("update public.expenses set receipt_image_url = $1 where id = $2", [url(`expense-receipts/receipts/${M}/other.jpg`), scopes.shared.entries[1]]);
  const { inUse } = await one(db, `select public.storage_objects_in_use_v1($1) as "inUse"`, [U]);
  assert.deepEqual(inUse.sort(), [receipt, pocketLogo, walletLogo].sort());

  const objects = {
    [`expense-receipts/receipts/${U}`]: ["kept 1.jpg", "gone.jpg", "new.jpg", ...Array.from({ length: 1001 }, (_, i) => `old-${i}.jpg`)],
    [`public/${U}/wallet-logos`]: ["kept.png", "gone.png"],
    [`public/${U}/pocket-logos`]: ["kept.png"],
  };
  const removed = [];
  const { handler } = await loadModule("reset-financial-storage-cleanup/index.ts", {
    env: { SUPABASE_URL: "http://local", SUPABASE_SERVICE_ROLE_KEY: "key" },
    stubs: {
      [SUPABASE_JS]: { createClient: () => ({
        from: () => {
          const query = { select: () => query, update: () => query, eq: () => query,
            maybeSingle: async () => ({ data: { updated_at: "2026-12-23T10:00:00Z", financial_data_reset_at: "2026-12-23T10:00:01Z" }, error: null }),
            then: (resolve) => resolve({ error: null }) };
          return query;
        },
        rpc: async (name) => ({ data: name === "claim_financial_storage_cleanup_job" ? true : inUse, error: null }),
        storage: { from: (bucket) => ({
          list: async (prefix, { limit, offset }) => ({ error: null, data: (objects[`${bucket}/${prefix}`] ?? [])
            .filter((name) => !removed.includes(`${bucket}/${prefix}/${name}`)).sort().slice(offset, offset + limit)
            .map((name) => ({ name, metadata: {}, created_at: name === "new.jpg" ? "2026-12-23T10:00:05Z" : "2026-12-01T00:00:00Z" })) }),
          remove: async (paths) => (removed.push(...paths.map((path) => `${bucket}/${path}`)), { error: null }),
        }) },
      }) },
      "shared/auth.ts": { authenticateInternalSecret: async () => ({ success: true }) },
    },
  });
  const response = await handler(new Request("http://local", { method: "POST", body: JSON.stringify({ userId: U }) }));
  assert.deepEqual(await response.json(), { success: true, removed: 1003 });
  assert.equal(removed.some((path) => path.includes("kept") || path.includes("new.jpg")), false);
});
