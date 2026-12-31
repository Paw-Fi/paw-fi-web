import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, grantPlus, literal, ok, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Space deletion, the financial-data reset and split finalization with real
// rows written through the Edge Functions and RPCs the apps call, as
// signed-in users:
// - Space deletion: delete_household (Mobile household_service.dart,
//   Desktop dashboard-spaces.ts), as the owner, an admin, a member and a
//   stranger, on a Space with wallets, a transfer with a fee, split and
//   settled expenses, a split recurring template, Pockets and an invite.
// - Mobile's reset: request_financial_data_reset / get_financial_data_reset
//   (financial_reset.dart), processed by process_financial_data_reset_job run
//   the way the 'process-financial-data-reset' cron job runs it (the database
//   owner, statement_timeout 0). Desktop's synchronous reset_user_financial_data
//   (account-settings.ts) runs against the same data. A reset clears Personal
//   and Spaces nobody else is in, except entries of a debt with someone who
//   left, and removes the wallets of a Private Space too; everything in a
//   shared Space stays.
// - Every split-creating write leaves its split group finalized, so the
//   settlement reads never raise settlement_data_incomplete_split_group.

const today = new Date().toISOString().slice(0, 10);
const monthStart = `${today.slice(0, 8)}01`;

async function space(owner, joiners, name, currency = "EUR") {
  const household = unwrap(await owner.client.from("households").insert({
    name, owner_id: owner.id, currency,
  }).select("id").single());
  for (const { who, role = "member" } of joiners) {
    const invite = await ok(owner, "households-create-invite", { household_id: household.id, invited_role: role });
    assert.equal((await ok(who, "households-accept-invite", { token: invite.token })).success, true);
  }
  return household.id;
}

const wallet = async (who, body) =>
  (await ok(who, "save-wallet", { currency: "EUR", openingBalanceCents: 0, ...body })).data;

const entry = (overrides = {}) => ({
  amount: 10, category: "groceries", currency: "EUR", date: today, accountId: null,
  categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});

const amounts = (shares) => ({ splitType: "amount", memberSplits: shares.map(([who, cents]) => ({ userId: who.id, amount: cents / 100 })) });
const equal = (people) => ({ splitType: "equal", memberSplits: people.map(({ id }) => ({ userId: id })) });

async function saveShared(who, householdId, cents, customSplits, extra = {}) {
  const { data } = await ok(who, "save-expense", entry({ amount: cents / 100, householdId, customSplits, ...extra }));
  assert.equal(data.amount_cents, cents);
  return data.id;
}

// A split monthly template in the Space and its first, already due slot.
async function splitSeries(who, householdId, cents, people, extra = {}) {
  const { data } = await ok(who, "save-expense", entry({
    amount: cents / 100, category: "utilities", date: monthStart, householdId, customSplits: equal(people),
    isRecurring: true, recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: monthStart }, ...extra,
  }));
  assert.equal(data.is_recurring, true);
  return data.id;
}

const confirmation = (recurringId, cents, overrides = {}) => ({
  recurringId, scheduledOccurrenceDate: monthStart, paidDate: monthStart, amount: cents / 100, accountId: null,
  clientRecordId: randomUUID(), idempotencyKey: randomUUID(), ...overrides,
});

async function planPockets(who, householdId, name) {
  unwrap(await who.client.rpc("register_pocket_client_capability_v1", { p_capability: 2, p_platform: "desktop" }));
  const plan = unwrap(await who.client.rpc("save_pockets_month_v1", {
    p_user_id: who.id, p_scope: householdId ? "household" : "personal", p_household_id: householdId,
    p_period_month: monthStart, p_currency: "EUR", p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: { totalBudgetCents: 20_000, pockets: [
      { name, budgetAmountCents: 20_000, categories: ["groceries", "utilities"], rolloverGroupId: randomUUID(), currencyTracking: "all" },
    ] },
  }));
  assert.equal(plan.success, true, JSON.stringify(plan));
}

const calculation = async (viewer, householdId, other) => unwrap(await viewer.client.rpc(
  "households_get_settlement_calculation_v3", { p_household_id: householdId, p_member_user_id: other.id, p_currency: "EUR" },
));

async function settleAmount(viewer, householdId, other, mode, cents) {
  const { snapshot_token: token } = await calculation(viewer, householdId, other);
  const reply = unwrap(await viewer.client.rpc("households_settle_amount_and_notify_v2", {
    p_household_id: householdId, p_member_user_id: other.id, p_currency: "EUR", p_mode: mode,
    p_amount_cents: cents, p_expected_snapshot_token: token, p_client_mutation_id: randomUUID(),
  }));
  assert.equal(reply.status, "applied", JSON.stringify(reply));
}

const settleAll = (viewer, householdId, other, mode, { owe = 0, owed = 0 } = {}) => viewer.client.rpc("households_settle_all_debts_and_notify", {
  p_household_id: householdId, p_member_user_id: other.id, p_mode: mode,
  p_you_owe_cents_before: owe, p_you_are_owed_cents_before: owed, p_currency: "EUR",
});

// The settlement reads the settle screens open with (Mobile and Desktop).
async function settlementReads(viewer, householdId, others) {
  const pairwise = await viewer.client.rpc("households_get_pairwise_settlement_balances_v2", {
    p_household_id: householdId, p_currency: "EUR",
  });
  assert.ifError(pairwise.error);
  const nets = Object.fromEntries(pairwise.data.map(({ other_user_id, net_cents }) => [other_user_id, Number(net_cents)]));
  for (const other of others) {
    const breakdown = await viewer.client.rpc("households_get_settlement_breakdown_v2", {
      p_household_id: householdId, p_other_user_id: other.id, p_currency: "EUR",
    });
    assert.ifError(breakdown.error);
    const signed = breakdown.data.reduce((sum, row) =>
      sum + (row.direction === "you_owe" ? 1 : -1) * Number(row.remaining_amount_cents), 0);
    assert.equal(signed, nets[other.id] ?? 0, "the breakdown adds up to the pair balance");
    assert.equal((await calculation(viewer, householdId, other)).net_cents, nets[other.id] ?? 0);
  }
  assert.ifError((await viewer.client.rpc("households_get_split_groups_snapshot_v1", { p_household_id: householdId })).error);
  return nets;
}

// Live, non-template split groups of a Space with no finalized row: any one
// of them makes every settlement read of the Space raise
// settlement_data_incomplete_split_group.
const unfinalized = (householdId) => sqlJson(`select g.id, g.expense_id from public.expense_split_groups g
  join public.expenses e on e.id = g.expense_id and e.deleted_at is null
  where g.household_id = ${literal(householdId)} and g.is_recurring_template is false
    and not exists (select 1 from public.household_settlement_finalized_split_groups f where f.split_group_id = g.id)`);

// Every row of a public table whose uuid column names the Space (household_id
// or *_household_id), with or without a foreign key. Sync tombstones are
// meant to keep the Space id: they tell former members' devices to drop the
// rows that left it, and are pruned after 90 days (20261212130000).
async function rowsNaming(householdId) {
  const columns = await sqlJson(`select c.table_name, c.column_name from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.data_type = 'uuid'
      and (c.column_name = 'household_id' or c.column_name like '%\\_household\\_id' escape '\\')
      and c.table_name <> 'expense_sync_tombstones'
    order by 1, 2`);
  const counts = await sqlJson(columns.map(({ table_name, column_name }) =>
    `select '${table_name}.${column_name}' as source, count(*)::int as n from public."${table_name}" where "${column_name}" = ${literal(householdId)}`)
    .join(" union all "));
  return Object.fromEntries(counts.filter(({ n }) => n > 0).map(({ source, n }) => [source, n]));
}

const expenseRows = (ids) => sqlJson(`select id, user_id, household_id, account_id, split_group_id,
    deleted_at is not null as deleted, amount_cents::int as cents, currency
  from public.expenses where id in (${ids.map(literal).join(", ")}) order by id`);
const personalWalletIds = async (who) => (await sqlJson(`select id from public.accounts
  where user_id = ${literal(who.id)} and household_id is null`)).map(({ id }) => id);

// ---------------------------------------------------------------------------
// A. Space deletion

// O (owner, with a personal EUR wallet and EUR as preferred currency), A
// (admin) and B (member). Hand-derived EUR shares:
//   E1 O paid 90.00 on the Space wallet (O 30, A 30, B 30)
//   E2 A paid 40.00 on the Space wallet (O 10, A 20, B 10)
//   E3 B paid 12.00, no wallet         (O 6,  A 6,  B 0)
//   R1 O's split template, its first slot confirmed by O (O 15, A 15, B 0)
// A pays O 10.00 of their balance; B settles everything with O ("Settle all").
async function seedPopulatedSpace(label) {
  const [O, A, B, S] = await Promise.all([actor(), actor(), actor(), actor()]);
  await grantPlus(O.id);
  await ok(O, "update-preferred-currency", { currency: "eur" });
  const personal = await wallet(O, { name: "Synthetic owner personal", openingBalanceCents: 10_000 });
  assert.equal(personal.is_default, true);
  const householdId = await space(O, [{ who: A, role: "admin" }, { who: B }], `Synthetic ${label} Space`);
  const shared = await wallet(O, { name: "Synthetic Space wallet", householdId, openingBalanceCents: 50_000 });
  const savings = await wallet(O, { name: "Synthetic Space savings", householdId });
  const transfer = (await ok(O, "create-wallet-transfer", {
    fromAccountId: shared.id, toAccountId: savings.id, amountCents: 2000, currency: "EUR", toAmountCents: 2000,
    toCurrency: "EUR", exchangeRate: "1", feeAmountCents: 150, transferContractVersion: 2, date: today,
    clientRecordId: randomUUID(),
  })).data;
  assert(transfer.fee_expense_id, "the transfer has a fee expense");

  const E1 = await saveShared(O, householdId, 9000, amounts([[O, 3000], [A, 3000], [B, 3000]]), { accountId: shared.id });
  const E2 = await saveShared(A, householdId, 4000, amounts([[O, 1000], [A, 2000], [B, 1000]]), { accountId: shared.id });
  const E3 = await saveShared(B, householdId, 1200, amounts([[O, 600], [A, 600], [B, 0]]));
  const R1 = await splitSeries(O, householdId, 3000, [O, A]);
  const paid = (await ok(O, "confirm-recurring-occurrence", confirmation(R1, 3000, { customSplits: equal([O, A]) }))).data;
  assert(paid.split_group_id, "the confirmed payment is split");
  await planPockets(O, householdId, "Synthetic Space groceries");
  const invite = await ok(O, "households-create-invite", { household_id: householdId, invited_role: "member" });
  assert(invite.token, "a pending invite");

  // A owes O 30 + 15 - 10 = 35.00; A pays 10.00 of it.
  assert.equal((await calculation(A, householdId, O)).net_cents, 3500);
  await settleAmount(A, householdId, O, "to_member", 1000);
  // B owes O 30 - 6 = 24.00 and settles all of it.
  assert.equal(unwrap(await settleAll(B, householdId, O, "to_member", { owe: 2400 })), 1);
  assert.deepEqual(await settlementReads(O, householdId, [A, B]), { [A.id]: -2500, [B.id]: 0 });
  assert.deepEqual(await unfinalized(householdId), []);
  const locked = unwrap(await O.client.rpc("expenses_with_settlement_activity_v1", { p_expense_ids: [E1, E2, E3] }));
  assert(locked.includes(E1), "E1 carries recorded settlement activity");
  return {
    O, A, B, S, householdId, personal, shared, savings, transfer, E1, E2, E3, R1,
    occurrence: paid.transaction.id, fee: transfer.fee_expense_id,
  };
}

const deleteSpace = (who, householdId) => who.client.rpc("delete_household", { p_household_id: householdId });

test("space-lifecycle: only the owner can delete a populated Space; admins, members and strangers are refused and nothing changes", { timeout: 300_000 }, async () => {
  const world = await seedPopulatedSpace("refusal");
  const { O, A, B, S, householdId } = world;
  const before = await rowsNaming(householdId);
  for (const [label, who] of [["admin", A], ["member", B], ["stranger", S]]) {
    const reply = await deleteSpace(who, householdId);
    assert.equal(reply.error?.code, "42501", `${label}: ${JSON.stringify(reply.error)}`);
    assert.match(reply.error.message, /Only the space owner can delete this space/);
  }
  assert.deepEqual(await rowsNaming(householdId), before, "a refused deletion changes nothing");
  assert.deepEqual(await settlementReads(O, householdId, [A, B]), { [A.id]: -2500, [B.id]: 0 });
  const missing = await deleteSpace(O, randomUUID());
  assert.equal(missing.error?.code, "P0002", JSON.stringify(missing.error));
});

test("space-lifecycle: the owner deletes a Space with wallets, a transfer fee, settled and open splits, a split recurring series, Pockets and an invite", { timeout: 300_000 }, async () => {
  const world = await seedPopulatedSpace("deleted");
  const { O, A, B, householdId, personal, shared, savings, transfer, E1, E2, E3, R1, occurrence, fee } = world;
  const expenses = [E1, E2, E3, R1, occurrence, fee];
  const groupsBefore = await sqlJson(`select id from public.expense_split_groups where household_id = ${literal(householdId)}`);
  assert(groupsBefore.length >= 5, "the Space has split groups (four expenses and the template)");

  const reply = await deleteSpace(O, householdId);
  assert.ifError(reply.error);

  // The Space and everything that belongs only to it are gone, with no row
  // left naming it (including tables without a foreign key).
  assert.deepEqual(await sqlJson(`select id from public.households where id = ${literal(householdId)}`), []);
  assert.deepEqual(await rowsNaming(householdId), {}, "no row still names the deleted Space");
  assert.deepEqual(await sqlJson(`select id from public.accounts where id in (${literal(shared.id)}, ${literal(savings.id)})`), []);
  assert.deepEqual(await sqlJson(`select id from public.account_transfers where id = ${literal(transfer.id)}`), []);
  assert.deepEqual(await sqlJson(`select id from public.expense_split_groups where id in (${groupsBefore.map(({ id }) => literal(id)).join(", ")})
    or expense_id in (${expenses.map(literal).join(", ")})`), []);

  // Every transaction goes back to the member who recorded it, in their
  // Personal scope, unsplit. A wallet binding moves only to that member's own
  // default Personal wallet of the same currency; otherwise it is cleared.
  const rows = Object.fromEntries((await expenseRows(expenses)).map((row) => [row.id, row]));
  assert.deepEqual(Object.keys(rows).sort(), [...expenses].sort(), "no transaction is removed");
  const owner = { [E1]: O, [E2]: A, [E3]: B, [R1]: O, [occurrence]: O, [fee]: O };
  for (const id of expenses) {
    const row = rows[id];
    assert.equal(row.user_id, owner[id].id, `${id}: recorded by`);
    assert.equal(row.household_id, null, `${id}: Personal`);
    assert.equal(row.split_group_id, null, `${id}: unsplit`);
    if (row.account_id !== null) {
      assert.deepEqual(await sqlJson(`select user_id, household_id, currency from public.accounts where id = ${literal(row.account_id)}`),
        [{ user_id: owner[id].id, household_id: null, currency: row.currency }], `${id}: bound only to its recorder's own wallet`);
    }
  }
  assert.equal(rows[fee].deleted, true, "the transfer fee went with its transfer");
  assert.deepEqual(expenses.filter((id) => id !== fee && rows[id].deleted), [], "nothing else is deleted");
  console.log("space-lifecycle: wallet bindings after deletion:", JSON.stringify(Object.fromEntries(expenses.map((id) => [
    id === E1 ? "E1" : id === E2 ? "E2" : id === E3 ? "E3" : id === R1 ? "R1" : id === occurrence ? "occurrence" : "fee",
    rows[id].account_id === personal.id ? "owner personal wallet" : rows[id].account_id,
  ]))));
  assert.deepEqual(await sqlJson(`select status, split_group_id, actual_transaction_id from public.recurring_occurrences
    where recurring_id = ${literal(R1)} and scheduled_occurrence_date = ${literal(monthStart)}`),
  [{ status: "confirmed", split_group_id: null, actual_transaction_id: occurrence }]);

  // Former members read nothing of the Space or of each other's former rows.
  for (const who of [A, B]) {
    assert.deepEqual(unwrap(await who.client.from("households").select("id").eq("id", householdId)), []);
    assert(( await who.client.rpc("get_household_home_members_v1", { p_household_id: householdId })).error, "members read refused");
    assert.deepEqual(unwrap(await who.client.from("expenses").select("id").in("id", [E1, R1, occurrence])), []);
    assert.deepEqual(unwrap(await who.client.rpc("households_get_former_space_balances_v1"))
      .filter(({ household_id }) => household_id === householdId), []);
  }
  assert.deepEqual(unwrap(await A.client.from("expenses").select("id").eq("id", E2)), [{ id: E2 }], "A keeps their own row");
  assert.deepEqual(unwrap(await B.client.from("expenses").select("id").in("id", [E2, E3])), [{ id: E3 }]);
  assert.deepEqual(unwrap(await O.client.from("expenses").select("id").in("id", [E2, E3])), []);
  assert.equal((await deleteSpace(O, householdId)).error?.code, "P0002", "a repeated delete finds nothing");
});

// The owner's Personal default wallet is EUR; the Space also has a USD wallet
// holding transactions of the owner and of a member.
test("space-lifecycle: deleting a Space whose transactions sit on wallets of another currency than the owner's default succeeds", { timeout: 240_000 }, async () => {
  const [O, A] = await Promise.all([actor(), actor()]);
  await grantPlus(O.id);
  await ok(O, "update-preferred-currency", { currency: "eur" });
  const personal = await wallet(O, { name: "Synthetic owner euros", openingBalanceCents: 5000 });
  const householdId = await space(O, [{ who: A }], "Synthetic multi-currency Space");
  const euros = await wallet(O, { name: "Synthetic Space euros", householdId });
  const dollars = await wallet(O, { name: "Synthetic Space dollars", householdId, currency: "USD" });
  const ownerDollars = await saveShared(O, householdId, 2000, equal([O, A]), { currency: "USD", accountId: dollars.id });
  const memberDollars = await saveShared(A, householdId, 800, equal([O, A]), { currency: "USD", accountId: dollars.id });
  const ownerEuros = await saveShared(O, householdId, 500, equal([O, A]), { accountId: euros.id });

  const reply = await deleteSpace(O, householdId);
  assert.ifError(reply.error);
  const rows = Object.fromEntries((await expenseRows([ownerDollars, memberDollars, ownerEuros])).map((row) => [row.id, row]));
  assert.deepEqual([rows[ownerDollars].account_id, rows[ownerDollars].currency], [null, "USD"],
    "a USD transaction is never bound to a EUR wallet");
  assert.deepEqual([rows[memberDollars].user_id, rows[memberDollars].account_id], [A.id, null]);
  assert(rows[ownerEuros].account_id === null || rows[ownerEuros].account_id === personal.id);
  assert.deepEqual(await rowsNaming(householdId), {});
});

test("space-lifecycle: Free converts a private Space to shared only while it owns no other shared one", { timeout: 120_000 }, async () => {
  const owner = await actor();
  const first = await space(owner, [], "Synthetic first shared Space");
  const own = unwrap(await owner.client.from("households").insert({
    name: "Synthetic private Space", owner_id: owner.id, currency: "EUR", is_portfolio: true,
  }).select("id").single());
  const convert = () => owner.client.from("households").update({ is_portfolio: false }).eq("id", own.id).select("id");

  const refused = await convert();
  assert.equal(refused.error?.code, "P0001");
  assert.equal(refused.error.message, "Moneko Plus is required to create more than one shared space.");
  assert.deepEqual(unwrap(await owner.client.from("households").update({ name: "Synthetic renamed" }).eq("id", first).select("name")),
    [{ name: "Synthetic renamed" }]);

  await grantPlus(owner.id);
  assert.deepEqual(unwrap(await convert()), [{ id: own.id }]);
});

// ---------------------------------------------------------------------------
// B. Financial-data reset

// U (resets) and M (Space owner). U has Personal data of every kind, a Private
// Space, a Space M has left with a debt, and is a member of M's Space with
// split, settled and open expenses, plus a Space transfer. M's own rows and
// all of the shared Space are the bystanders.
async function seedResetWorld(label) {
  const [U, M] = await Promise.all([actor(), actor()]);
  await Promise.all([grantPlus(U.id), grantPlus(M.id)]);
  // Personal: two wallets, a transfer with a fee, an expense, income, a
  // recurring series with a confirmed slot, Pockets and a category rule.
  const main = await wallet(U, { name: "Synthetic reset main", openingBalanceCents: 10_000 });
  const side = await wallet(U, { name: "Synthetic reset side" });
  const personalTransfer = (await ok(U, "create-wallet-transfer", {
    fromAccountId: main.id, toAccountId: side.id, amountCents: 2000, currency: "EUR", toAmountCents: 2000,
    toCurrency: "EUR", exchangeRate: "1", feeAmountCents: 100, transferContractVersion: 2, date: today,
    clientRecordId: randomUUID(),
  })).data;
  const groceries = (await ok(U, "save-expense", entry({ amount: 25, accountId: main.id }))).data.id;
  const salary = (await ok(U, "save-income", entry({ amount: 100, category: "salary", accountId: main.id }))).data.id;
  const rent = (await ok(U, "save-expense", entry({
    amount: 50, category: "housing", date: monthStart, isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: monthStart },
  }))).data.id;
  await ok(U, "confirm-recurring-occurrence", confirmation(rent, 5000));
  await planPockets(U, null, `Synthetic ${label} personal`);
  assert.equal((await ok(U, "manage-user-categories", {
    action: "save_rule", transactionType: "expense", fromCategory: "groceries", toCategory: "dining",
  })).success, true);

  const privateSpace = await space(U, [], `Synthetic ${label} private Space`);
  await sql(`update public.households set is_portfolio = true where id = ${literal(privateSpace)}`);
  const privateWallet = await wallet(U, { name: "Synthetic reset private wallet", householdId: privateSpace, openingBalanceCents: 5000 });
  const alone = (await ok(U, "save-expense", entry({ amount: 9, householdId: privateSpace, isPortfolio: true, accountId: privateWallet.id }))).data.id;
  await planPockets(U, privateSpace, `Synthetic ${label} private`);

  // M's part of the 20.00 U paid is 10.00; M pays 4.00 of it and leaves. The
  // other entry is only U's.
  const formerSpace = await space(U, [{ who: M }], `Synthetic ${label} left Space`);
  const formerWallet = await wallet(U, { name: "Synthetic reset left wallet", householdId: formerSpace });
  const owed = await saveShared(U, formerSpace, 2000, equal([U, M]), { accountId: formerWallet.id });
  await saveShared(U, formerSpace, 500, amounts([[U, 500], [M, 0]]));
  await settleAmount(M, formerSpace, U, "to_member", 400);
  assert.ifError((await M.client.from("household_members").delete().eq("household_id", formerSpace).eq("user_id", M.id)).error);

  // M's Space. Hand-derived EUR shares:
  //   M1 M paid 60.00 on the Space wallet (M 30, U 30)
  //   U1 U paid 100.00 on the Space wallet (M 50, U 50)
  //   U2 U paid 10.00, no wallet           (M 5,  U 5)
  // M owes U 50 + 5 - 30 = 25.00 and pays 10.00 of it.
  const householdId = await space(M, [{ who: U }], `Synthetic ${label} reset Space`);
  const spaceWallet = await wallet(M, { name: "Synthetic reset Space wallet", householdId, openingBalanceCents: 30_000 });
  const spaceSavings = await wallet(M, { name: "Synthetic reset Space savings", householdId });
  const M1 = await saveShared(M, householdId, 6000, equal([M, U]), { accountId: spaceWallet.id });
  const U1 = await saveShared(U, householdId, 10_000, equal([M, U]), { accountId: spaceWallet.id });
  const U2 = await saveShared(U, householdId, 1000, equal([M, U]));
  const spaceTransfer = (await ok(U, "create-wallet-transfer", {
    fromAccountId: spaceWallet.id, toAccountId: spaceSavings.id, amountCents: 1000, currency: "EUR", toAmountCents: 1000,
    toCurrency: "EUR", exchangeRate: "1", feeAmountCents: 50, transferContractVersion: 2, date: today,
    clientRecordId: randomUUID(),
  })).data;
  // U saved the Space's Pocket plan; M has a Personal plan.
  await planPockets(U, householdId, `Synthetic ${label} Space`);
  await planPockets(M, null, `Synthetic ${label} bystander`);
  assert.equal((await calculation(M, householdId, U)).net_cents, 2500);
  await settleAmount(M, householdId, U, "to_member", 1000);
  assert.deepEqual(await settlementReads(M, householdId, [U]), { [U.id]: 1500 });
  assert.deepEqual(await unfinalized(householdId), []);
  return { U, M, householdId, privateSpace, formerSpace, privateWallet, formerWallet, owed, alone, main, side, personalTransfer, groceries, salary, rent, spaceWallet, spaceSavings, spaceTransfer, M1, U1, U2 };
}

// Everything of M (the bystander) and all of M's Space, also what U recorded.
const bystanderState = async ({ M, householdId, spaceWallet, spaceSavings }) => ({
  expenses: await sqlJson(`select id, household_id, account_id, amount_cents::int as cents, deleted_at is not null as deleted
    from public.expenses where user_id = ${literal(M.id)} or household_id = ${literal(householdId)} order by id`),
  lines: await sqlJson(`select l.id, l.user_id, l.amount_cents::int as cents from public.expense_split_lines l
    join public.expense_split_groups g on g.id = l.split_group_id where g.household_id = ${literal(householdId)} order by l.id`),
  transfers: await sqlJson(`select id from public.account_transfers where household_id = ${literal(householdId)} order by id`),
  wallets: await sqlJson(`select id, name from public.accounts where id in (${literal(spaceWallet.id)}, ${literal(spaceSavings.id)}) order by id`),
  budgets: await sqlJson(`select id, household_id from public.budgets
    where user_id = ${literal(M.id)} or household_id = ${literal(householdId)} order by id`),
  settlements: await sqlJson(`select id, amount_cents::int as cents from public.household_settlement_events
    where household_id = ${literal(householdId)} order by id`),
  members: await sqlJson(`select user_id, role from public.household_members where household_id = ${literal(householdId)} order by user_id`),
});

// What the reset removes: what U recorded in Personal and in Spaces nobody
// else is in, except what M still owes a part of, and U's wallets in Personal
// and in the Private Space.
async function assertReset(world, label) {
  const { U, M, householdId, formerSpace, privateWallet, formerWallet, owed, main, side, personalTransfer, rent } = world;
  assert.deepEqual(await sqlJson(`select id, account_id from public.expenses where user_id = ${literal(U.id)}
    and household_id is distinct from ${literal(householdId)}`), [{ id: owed, account_id: formerWallet.id }], `${label}: U's own transactions`);
  assert.deepEqual(unwrap(await M.client.rpc("households_get_former_space_balances_v1"))
    .map(({ household_id, other_user_id, net_cents }) => ({ household_id, other_user_id, net_cents: Number(net_cents) })),
  [{ household_id: formerSpace, other_user_id: U.id, net_cents: 600 }], `${label}: M still owes U 6.00 in the Space M left`);
  assert.deepEqual(await personalWalletIds(U), [], `${label}: U's Personal wallets`);
  assert.deepEqual(await sqlJson(`select id from public.accounts where id in (${literal(main.id)}, ${literal(side.id)},
    ${literal(privateWallet.id)}, ${literal(formerWallet.id)})`), [{ id: formerWallet.id }], `${label}: only the wallet of the Space M left stays`);
  assert.deepEqual(await sqlJson(`select id from public.account_transfers
    where id = ${literal(personalTransfer.id)}`), []);
  assert.deepEqual(await sqlJson(`select id from public.recurring_occurrences where recurring_id = ${literal(rent)}`), []);
  assert.deepEqual(await sqlJson(`select id from public.budgets where user_id = ${literal(U.id)}
    and household_id is distinct from ${literal(householdId)}`), [], `${label}: U's own Pockets`);
  // U stays a member of M's Space; the Space's reads keep working for both.
  assert.deepEqual(await sqlJson(`select role from public.household_members where household_id = ${literal(householdId)}
    and user_id = ${literal(U.id)}`), [{ role: "member" }]);
  assert.deepEqual(await unfinalized(householdId), []);
  const fromM = await settlementReads(world.M, householdId, [U]);
  const fromU = await settlementReads(U, householdId, [world.M]);
  assert.equal((fromM[U.id] ?? 0) + (fromU[world.M.id] ?? 0), 0, `${label}: both members see the same pair balance`);
  return fromM[U.id] ?? 0;
}

const rule = (who) => sqlJson(`select from_category_name as from, to_category_name as to from public.user_category_remaps
  where user_id = ${literal(who.id)} order by from_category_name`);

const resetJob = async (who, requestId) => unwrap(await who.client.rpc("get_financial_data_reset", {
  p_request_id: requestId, p_expected_user_id: who.id,
}));

// The 'process-financial-data-reset' cron command, run as the database owner
// (pg_cron runs it as the job's owner). One job per call.
async function runResetWorker(jobId) {
  for (let attempt = 0; attempt < 10; attempt++) {
    await sql("begin; set local statement_timeout = 0; select public.process_financial_data_reset_job(); commit;");
    const [job] = await sqlJson(`select status, failure_detail from public.financial_reset_jobs where id = ${literal(jobId)}`);
    if (job.status !== "pending") return job;
  }
  assert.fail("the reset job stayed pending");
}

test("space-lifecycle: Mobile's queued financial reset completes through the worker, keeps shared Spaces and is idempotent", { timeout: 360_000 }, async () => {
  const world = await seedResetWorld("queued");
  const { U, M, householdId } = world;
  const bystander = await bystanderState(world);
  const mRule = await ok(M, "manage-user-categories", {
    action: "save_rule", transactionType: "expense", fromCategory: "groceries", toCategory: "shopping",
  });
  assert.equal(mRule.success, true);

  // Mobile's request (financial_reset.dart): a client-chosen ID, the expected account.
  const requestId = randomUUID();
  const request = (who, id, expected = who.id) => who.client.rpc("request_financial_data_reset", {
    p_request_id: id, p_expected_user_id: expected,
  });
  assert.deepEqual(unwrap(await request(U, requestId)), { id: requestId, status: "pending" });
  assert.deepEqual(unwrap(await request(U, requestId)), { id: requestId, status: "pending" }, "a resent request is the same job");
  const second = randomUUID();
  assert.deepEqual(unwrap(await request(U, second)), { id: requestId, status: "pending" }, "a second request joins the pending job");
  assert.equal((await request(M, randomUUID(), U.id)).error?.code, "42501", "nobody queues a reset for another account");
  assert.equal(unwrap(await M.client.rpc("get_financial_data_reset", { p_request_id: requestId, p_expected_user_id: M.id })), null,
    "another account cannot read the job");
  assert.deepEqual(await sqlJson(`select count(*)::int as n from public.financial_reset_jobs where user_id = ${literal(U.id)}`), [{ n: 1 }]);
  // Nothing is removed before the worker runs.
  assert.equal((await sqlJson(`select id from public.expenses where user_id = ${literal(U.id)}`)).length > 0, true);

  const job = await runResetWorker(requestId);
  assert.deepEqual(job, { status: "completed", failure_detail: null }, `the worker completed the job: ${JSON.stringify(job)}`);
  const cleared = { status: "completed", clearedSpaceIds: [world.privateSpace, world.formerSpace].sort() };
  assert.deepEqual(await resetJob(U, requestId), { id: requestId, ...cleared });
  assert.deepEqual(await resetJob(U, second), { id: second, ...cleared });
  assert.equal(await assertReset(world, "queued reset"), 1500, "M still owes U 15.00");
  assert.deepEqual(await bystanderState(world), bystander, "M's rows and everything in the shared Space are untouched");
  assert.deepEqual(await rule(M), [{ from: "groceries", to: "shopping" }]);
  console.log("space-lifecycle: U's category rules after the reset:", JSON.stringify(await rule(U)));
  assert.deepEqual(await sqlJson(`select status from public.financial_storage_cleanup_jobs where user_id = ${literal(U.id)}`),
    [{ status: "pending" }]);

  // Running the worker again, or resetting again, removes nothing more.
  await sql("begin; set local statement_timeout = 0; select public.process_financial_data_reset_job(); commit;");
  const again = randomUUID();
  assert.deepEqual(unwrap(await request(U, again)), { id: again, status: "pending" }, "a later reset is a new job");
  assert.deepEqual(await runResetWorker(again), { status: "completed", failure_detail: null });
  assert.equal(await assertReset(world, "second reset"), 1500);
  assert.deepEqual(await bystanderState(world), bystander);
  assert.deepEqual(await resetJob(U, requestId), { id: requestId, ...cleared }, "the first job keeps its status");

  // The account keeps working after a reset.
  const fresh = (await ok(U, "save-expense", entry({ amount: 3, householdId, customSplits: equal([M, U]) }))).data.id;
  assert(fresh);
  assert.deepEqual(await unfinalized(householdId), []);
  await settlementReads(U, householdId, [M]);
});

test("space-lifecycle: Desktop's synchronous financial reset completes with the same data within its statement timeout", { timeout: 300_000 }, async () => {
  const world = await seedResetWorld("synchronous");
  const { U } = world;
  const bystander = await bystanderState(world);
  const started = Date.now();
  const reset = unwrap(await U.client.rpc("reset_user_financial_data"));
  const elapsed = Date.now() - started;
  assert.equal(reset?.success, true, JSON.stringify(reset));
  assert(elapsed < 30_000, `the reset finished within its 30 s statement_timeout (${elapsed} ms)`);
  assert.equal(await assertReset(world, "synchronous reset"), 1500);
  assert.deepEqual(await bystanderState(world), bystander);
  const again = unwrap(await U.client.rpc("reset_user_financial_data"));
  assert.equal(again?.success, true, JSON.stringify(again));
  assert.deepEqual(await bystanderState(world), bystander);
});

// ---------------------------------------------------------------------------
// C. Split finalization

test("space-lifecycle: every split-creating write finalizes its split group and both members' settlement reads keep working", { timeout: 360_000 }, async () => {
  const [O, A] = await Promise.all([actor(), actor()]);
  await grantPlus(O.id);
  const householdId = await space(O, [{ who: A }], "Synthetic finalization Space");
  const shared = await wallet(O, { name: "Synthetic finalization wallet", householdId, openingBalanceCents: 50_000 });
  const step = async (label) => {
    assert.deepEqual(await unfinalized(householdId), [], `${label}: every live split group is finalized`);
    const fromO = await settlementReads(O, householdId, [A]);
    const fromA = await settlementReads(A, householdId, [O]);
    assert.equal((fromO[A.id] ?? 0) + (fromA[O.id] ?? 0), 0, `${label}: both members agree`);
    return fromA[O.id] ?? 0;
  };

  // save-expense with an explicit split and with the Space's default split.
  const explicit = await saveShared(O, householdId, 3000, amounts([[O, 1000], [A, 2000]]), { accountId: shared.id });
  const automatic = (await ok(A, "save-expense", entry({ amount: 8, householdId }))).data.id;
  assert.equal(await step("save-expense"), 2000 - 400);

  // save-transactions-batch with splits (Mobile's AI save).
  const batch = await ok(A, "save-transactions-batch", { householdId, transactions: [
    { ...entry({ amount: 12, customSplits: equal([O, A]) }), type: "expense" },
    { ...entry({ amount: 7, customSplits: amounts([[O, 700], [A, 0]]) }), type: "expense" },
  ] });
  assert.deepEqual(batch.results.map(({ success }) => success), [true, true]);
  const [batchEqual] = batch.results.map(({ data }) => data.id);
  assert.equal(await step("save-transactions-batch"), 1600 - 600 - 700);

  // A split recurring template and its first slot confirmed with the split.
  const series = await splitSeries(O, householdId, 4000, [O, A]);
  assert.equal(await step("split template"), 300, "a template split owes nothing");
  await ok(O, "confirm-recurring-occurrence", confirmation(series, 4000, { customSplits: equal([O, A]) }));
  assert.equal(await step("confirmed split occurrence"), 300 + 2000);

  // update-expense: a re-split, an amount change that re-allocates the split,
  // and a Personal expense moved into the Space.
  await ok(O, "update-expense", { expenseId: explicit, updates: {}, reSplitRequested: true,
    splitUpdate: { splitType: "amount", memberSplits: [{ userId: O.id, amount: 15 }, { userId: A.id, amount: 15 }] } });
  assert.equal(await step("re-split"), 2300 - 500);
  await ok(A, "update-expense", { expenseId: batchEqual, updates: { amount_cents: 1400 } });
  assert.equal(await step("amount change"), 1800 - 100);
  const moved = (await ok(O, "save-expense", entry({ amount: 6 }))).data.id;
  await ok(O, "update-expense", { expenseId: moved, updates: { household_id: householdId, account_id: shared.id } });
  const movedNet = await step("moved into the Space");
  assert.equal(movedNet, 1700 + 300);

  // The first split of an unsplit, wallet-bound Space row written directly.
  const direct = unwrap(await O.client.from("expenses").insert({
    user_id: O.id, household_id: householdId, account_id: shared.id, date: today, amount_cents: 900, currency: "EUR",
    privacy_scope: "full", category: "groceries", type: "expense",
  }).select("id").single()).id;
  await ok(O, "update-expense", { expenseId: direct, householdId, updates: {}, payerUserId: O.id, customSplits: equal([O, A]) });
  assert.equal(await step("first split"), movedNet + 450);

  // A partial payment, then Settle all.
  await settleAmount(A, householdId, O, "to_member", 500);
  assert.equal(await step("partial payment"), movedNet + 450 - 500);
  assert.equal(unwrap(await settleAll(A, householdId, O, "to_member", { owe: movedNet - 50 })), 1);
  assert.equal(await step("Settle all"), 0);

  // Expenses recorded after the payment are part of the next balance, not hidden by it.
  const later = await saveShared(O, householdId, 2000, equal([O, A]));
  await ok(O, "update-expense", { expenseId: automatic, updates: { category: "dining" } });
  assert.equal(await step("after Settle all"), 1000);
  await ok(O, "delete-expense", { expenseId: later });
  assert.equal(await step("after a delete"), 0);
});

// ---------------------------------------------------------------------------
// Account deletion of a Space owner

// Each person's plan and whose Plus they have it through.
const plusOf = (people) => Promise.all(people.map(async ({ id }) => {
  const [row] = await sqlJson(`select plan, bound_to_user_id as via from public.subscriptions where user_id = ${literal(id)}`);
  return [row.plan, row.via];
}));

test("space-lifecycle: when the owner deletes their account the longest-standing member owns the Space and keeps its wallets, Pockets and debts", { timeout: 360_000 }, async () => {
  const [O, A, B] = await Promise.all([actor(), actor(), actor()]);
  await grantPlus(O.id);
  // B joined before A, who is an admin: seniority decides, not the role.
  const householdId = await space(O, [{ who: B }, { who: A, role: "admin" }], "Synthetic kept Space");
  const alone = await space(O, [], "Synthetic private Space");
  const shared = await wallet(O, { name: "Synthetic Space wallet", householdId, openingBalanceCents: 50_000 });
  // Spaces created before 2026-07-23 have an automatic wallet that nothing else may reassign.
  const automatic = randomUUID();
  await sql(`insert into public.accounts (id, user_id, household_id, name, icon, color, currency, is_system, is_default)
    values (${literal(automatic)}, ${literal(O.id)}, ${literal(householdId)}, 'Spending', 'wallet', '#7458FF', 'EUR', true, false),
      (gen_random_uuid(), ${literal(O.id)}, ${literal(alone)}, 'Spending', 'wallet', '#7458FF', 'EUR', true, false)`);
  const own = await saveShared(O, householdId, 9000, amounts([[O, 3000], [A, 3000], [B, 3000]]), { accountId: shared.id });
  const kept = await saveShared(A, householdId, 4000, amounts([[O, 1000], [A, 1500], [B, 1500]]), { accountId: shared.id });
  await saveShared(B, householdId, 3000, amounts([[O, 0], [A, 1000], [B, 2000]]));
  await planPockets(O, householdId, "Synthetic Space groceries");
  await planPockets(O, null, "Synthetic own groceries");
  assert.deepEqual(await plusOf([A, B]), [["plus", O.id], ["plus", O.id]]);
  const pockets = () => sqlJson(`select p.name, p.budget_amount_cents::int as cents, p.user_id, b.user_id as budget_user,
      (select jsonb_agg(l.category order by l.category) from public.envelope_category_links l where l.envelope_id = p.id) as categories
    from public.budget_envelopes p join public.budgets b on b.id = p.budget_id where p.household_id = ${literal(householdId)}`);
  const [planned] = await pockets();
  assert.deepEqual([planned.user_id, planned.budget_user], [O.id, O.id]);

  assert.deepEqual(unwrap(await O.client.rpc("delete_user_account")).success, true);

  assert.deepEqual(await sqlJson(`select id, owner_id from public.households where id in (${literal(householdId)}, ${literal(alone)})`),
    [{ id: householdId, owner_id: B.id }], "the private Space goes with the account");
  assert.deepEqual(await plusOf([A, B]), [["free", null], ["free", null]], "the deleted owner's Plus ends for the members");
  assert.deepEqual(await sqlJson(`select user_id, role::text as role from public.household_members where household_id = ${literal(householdId)}
    order by role::text`), [{ user_id: A.id, role: "admin" }, { user_id: B.id, role: "owner" }]);
  assert.deepEqual(await pockets(), [{ ...planned, user_id: B.id, budget_user: B.id }]);
  assert.deepEqual(await sqlJson(`select id, user_id from public.accounts where household_id = ${literal(householdId)} order by is_system`),
    [{ id: shared.id, user_id: B.id }, { id: automatic, user_id: B.id }]);
  assert.deepEqual(await sqlJson(`select id from public.expenses where id in (${literal(own)}, ${literal(kept)})`), [{ id: kept }]);
  const listed = (await ok(A, "list-wallets", { householdId, currency: "EUR" })).data.find(({ id }) => id === shared.id);
  assert.equal(listed.current_balance_cents, 50_000 - 4000);
  // B owes A 15.00 and is owed 10.00; what they shared with the deleted owner is gone.
  assert.deepEqual(await settlementReads(B, householdId, [A]), { [A.id]: 500 });
  assert.deepEqual(await unfinalized(householdId), []);

  // The new owner has the owner's rights: they manage the wallet and may delete the Space.
  await ok(B, "update-wallet", { accountId: shared.id, name: "Renamed by the new owner" });
  assert.deepEqual(await sqlJson(`select name from public.accounts where id = ${literal(shared.id)}`), [{ name: "Renamed by the new owner" }]);
  assert.equal((await deleteSpace(A, householdId)).error?.code, "42501");
  // An ordinary member's account deletion keeps the settle screens of the others working too,
  // and a wallet of theirs that others used; an unused one still goes with the account.
  // Wallets beyond the free ones need Plus.
  await sql(`update public.subscriptions set plan = 'plus', current_period_end = now() + interval '30 days' where user_id = ${literal(A.id)}`);
  const used = await wallet(A, { name: "Synthetic member wallet", householdId });
  await wallet(A, { name: "Synthetic unused wallet", householdId });
  const paidFrom = await saveShared(B, householdId, 700, amounts([[B, 700]]), { accountId: used.id });
  assert.equal(unwrap(await A.client.rpc("delete_user_account")).success, true);
  assert.deepEqual(await settlementReads(B, householdId, []), {});
  assert.deepEqual(await sqlJson(`select a.id, a.user_id, e.id as expense from public.accounts a left join public.expenses e on e.account_id = a.id
    where a.household_id = ${literal(householdId)} and not a.is_system and a.id <> ${literal(shared.id)}`),
    [{ id: used.id, user_id: B.id, expense: paidFrom }]);
  assert.deepEqual(await sqlJson(`select owner_id from public.households where id = ${literal(householdId)}`), [{ owner_id: B.id }]);
  assert.ifError((await deleteSpace(B, householdId)).error);
});

test("space-lifecycle: members keep Plus when the Space's new owner pays for it", { timeout: 240_000 }, async () => {
  const [O, A, B] = await Promise.all([actor(), actor(), actor()]);
  await grantPlus(O.id);
  await grantPlus(B.id);
  await space(O, [{ who: B }, { who: A }], "Synthetic Plus Space");
  assert.deepEqual(await plusOf([A, B]), [["plus", O.id], ["plus", null]]);
  assert.equal(unwrap(await O.client.rpc("delete_user_account")).success, true);
  assert.deepEqual(await plusOf([A, B]), [["plus", B.id], ["plus", null]]);
});

// The member joined through an invite and has Plus through the owner: each alone also refused the deletion.
test("space-lifecycle: an unused automatic Space wallet never blocks its owner's account deletion", { timeout: 240_000 }, async () => {
  const [O, B] = await Promise.all([actor(), actor()]);
  await grantPlus(O.id);
  const householdId = await space(O, [{ who: B }], "Synthetic Space");
  const automatic = (who, id) => sql(`insert into public.accounts (user_id, household_id, name, icon, color, currency, is_system)
    values (${literal(who.id)}, ${literal(id)}, 'Spending', 'wallet', '#7458FF', 'EUR', true)`);
  await automatic(B, householdId);
  assert.equal(unwrap(await B.client.rpc("delete_user_account")).success, true);
  // The owner is now alone: the Space and its wallet go with the account.
  await automatic(O, householdId);
  assert.equal(unwrap(await O.client.rpc("delete_user_account")).success, true);
  assert.deepEqual(await sqlJson(`select id from public.households where id = ${literal(householdId)}`), []);
});

test("space-lifecycle: a member's Pocket plan of a Space stays when they delete their account, also after leaving", { timeout: 240_000 }, async () => {
  const [O, A, B] = await Promise.all([actor(), actor(), actor()]);
  await grantPlus(O.id);
  for (const [who, leaves] of [[A, false], [B, true]]) {
    const householdId = await space(O, [{ who }], "Synthetic planned Space");
    await planPockets(who, householdId, "Synthetic Space groceries");
    if (leaves) assert.ifError((await who.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", who.id)).error);
    const plan = () => sqlJson(`select b.id, b.user_id, p.id as pocket, p.user_id as pocket_user from public.budgets b
      join public.budget_envelopes p on p.budget_id = b.id where b.household_id = ${literal(householdId)}`);
    const [saved] = await plan();
    assert.equal(saved.user_id, who.id);
    assert.equal(unwrap(await who.client.rpc("delete_user_account")).success, true);
    assert.deepEqual(await plan(), [{ ...saved, user_id: O.id, pocket_user: O.id }]);
  }
});

test("space-lifecycle: an account deletion that cannot finish leaves the owner and the Space as they were", { timeout: 240_000 }, async () => {
  const [O, B] = await Promise.all([actor(), actor()]);
  await grantPlus(O.id);
  const householdId = await space(O, [{ who: B }], "Synthetic undone Space");
  await planPockets(O, householdId, "Synthetic Space groceries");
  await sql(`create function public.qa_block_reset() returns trigger language plpgsql as $f$ begin
      if old.user_id = ${literal(O.id)} then raise exception 'qa_blocked'; end if; return old; end $f$;
    create trigger qa_block_reset before delete on public.expenses for each row execute function public.qa_block_reset();`);
  try {
    await ok(O, "save-expense", entry());
    assert.equal(unwrap(await O.client.rpc("delete_user_account")).success, false);
  } finally {
    await sql("drop trigger qa_block_reset on public.expenses; drop function public.qa_block_reset();");
  }
  assert.deepEqual(await sqlJson(`select h.owner_id, (select array_agg(m.role::text order by m.role::text) from public.household_members m
      where m.household_id = h.id) as roles, (select b.user_id from public.budgets b where b.household_id = h.id) as budget_user
    from public.households h where h.id = ${literal(householdId)}`), [{ owner_id: O.id, roles: ["member", "owner"], budget_user: O.id }]);
});
