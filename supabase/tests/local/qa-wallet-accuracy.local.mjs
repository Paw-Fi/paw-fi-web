import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sqlJson, unwrap } from "./edge-http.mjs";

// Wallet and transfer accuracy (release QA): outcomes that end in a wrong
// stored balance or amount without any error. Every scenario writes through
// the real Edge Functions as a signed-in user and checks the stored rows with
// values computed by hand.

const dayOf = (offsetHours) => new Date(Date.now() + offsetHours * 3_600_000).toISOString().slice(0, 10);

// A preferred time zone whose calendar date differs from UTC's right now:
// UTC+14 (a day ahead) from 10:00 UTC, UTC-12 (a day behind) before 10:00
// UTC. Two hours separate the choice from each zone's next date change.
function zoneWithAnotherDate() {
  const ahead = new Date().getUTCHours() >= 10;
  return ahead
    ? { timezone: "UTC+14:00", ahead, userToday: dayOf(14) }
    : { timezone: "UTC-12:00", ahead, userToday: dayOf(-12) };
}

const opening = async (walletId) => (await sqlJson(
  `select opening_balance_cents::int as cents from public.accounts where id = ${literal(walletId)}`))[0].cents;

// A wallet's balance as Mobile and Desktop rebuild it on the Wallets page:
// opening balance plus the wallet's rows and transfer legs dated up to the
// user's own today.
async function balanceOnUsersToday(walletId, userToday) {
  const [row] = await sqlJson(`select
      a.opening_balance_cents
      + coalesce((select sum(case when e.type::text = 'income' then e.amount_cents else -e.amount_cents end)
          from public.expenses e where e.account_id = a.id and e.deleted_at is null
            and e.is_recurring = false and e.date <= ${literal(userToday)}::date), 0)
      + coalesce((select sum(t.to_amount_cents) from public.account_transfers t
          where t.to_account_id = a.id and t.date <= ${literal(userToday)}::date), 0)
      - coalesce((select sum(t.amount_cents) from public.account_transfers t
          where t.from_account_id = a.id and t.date <= ${literal(userToday)}::date), 0) as cents
    from public.accounts a where a.id = ${literal(walletId)}`);
  return Number(row.cents);
}

async function listed(user, walletId, currency = "EUR") {
  const { data } = await ok(user, "list-wallets", { currency });
  return data.find(({ id }) => id === walletId).current_balance_cents;
}

test("regression: setting a wallet balance counts the rows of the user's own today, not the server's UTC date", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const { timezone, ahead, userToday } = zoneWithAnotherDate();
  await ok(owner, "update-preferred-timezone", { timezone });
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic 지갑", currency: "EUR", openingBalanceCents: 100_000 })).data;
  const utcToday = dayOf(0);
  assert.notEqual(userToday, utcToday);

  // Ahead of UTC: breakfast logged this morning, dated the user's today
  // (UTC's tomorrow). Behind UTC: rent logged in advance for the user's
  // tomorrow (UTC's today).
  const rowDate = ahead ? userToday : utcToday;
  const saved = (await ok(owner, "save-expense", {
    amount: 25, category: "groceries", currency: "EUR", date: rowDate, accountId: wallet.id,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), description: "아침 식사",
  })).data;
  assert.equal(saved.account_id, wallet.id);
  const countsToday = rowDate <= userToday;
  assert.equal(await balanceOnUsersToday(wallet.id, userToday), countsToday ? 97_500 : 100_000);

  // The user reads 900.00 in their bank and sets it.
  await ok(owner, "update-wallet-balance", { accountId: wallet.id, targetBalanceCents: 90_000 });
  assert.equal(await opening(wallet.id), countsToday ? 92_500 : 90_000,
    "opening balance + the user's rows through their today = the balance they set");
  assert.equal(await balanceOnUsersToday(wallet.id, userToday), 90_000, "the Wallets page shows what was set");
  assert.equal(await listed(owner, wallet.id), 90_000, "list-wallets agrees on the user's today");
  const { data: overview } = await ok(owner, "wallets-overview", {
    selectedCurrency: "EUR", currentMonthStart: `${userToday.slice(0, 8)}01`, monthStarts: [`${userToday.slice(0, 8)}01`],
  });
  assert.equal(overview.wallets.find(({ id }) => id === wallet.id).current_balance_cents, 90_000,
    "wallets-overview agrees on the user's today");
});

test("regression: a create replayed after its transfer was deleted does not bring the transfer back", { timeout: 180_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const euros = (await ok(owner, "save-wallet", { name: "Synthetic euros", currency: "EUR", openingBalanceCents: 100_000 })).data;
  const won = (await ok(owner, "save-wallet", { name: "Synthetic 원화", currency: "KRW", openingBalanceCents: 0 })).data;
  const today = dayOf(0);
  // EUR 100.00 at 1,452.5 → KRW 145,250.00 (cents scale), fee EUR 2.00.
  const request = {
    fromAccountId: euros.id, toAccountId: won.id, amountCents: 10_000, currency: "EUR",
    toAmountCents: 14_525_000, toCurrency: "KRW", exchangeRate: "1452.5", feeAmountCents: 200,
    transferContractVersion: 2, date: today, time: "07:15:00", note: "환전", clientRecordId: randomUUID(),
  };
  const { data: created } = await ok(owner, "create-wallet-transfer", request);
  assert.equal(await listed(owner, euros.id), 100_000 - 10_000 - 200);
  assert.equal(await listed(owner, won.id, "KRW"), 14_525_000);

  // Another device deletes it; then the first device's create, whose reply
  // was lost, is sent again unchanged.
  await ok(owner, "delete-wallet-transfer", { transferId: created.id });
  const replay = await call(owner, "create-wallet-transfer", request);
  assert.notEqual(replay.status, 200, `a deleted transfer was created again: ${replay.text.slice(0, 300)}`);
  // Final for Mobile and Desktop (Desktop retries 409), so the queued create
  // is dropped.
  assert.equal(replay.status, 410, replay.text.slice(0, 300));
  assert.equal(replay.body.code, "TRANSFER_DELETED");
  // A replay with other values under the same key is refused the same way.
  assert.equal((await refused(owner, "create-wallet-transfer", { ...request, time: "07:16:00" }, 410)).code, "TRANSFER_DELETED");

  assert.deepEqual(await sqlJson(`select id from public.account_transfers where created_by_user_id = ${literal(owner.id)}`), []);
  assert.deepEqual(await sqlJson(`select id from public.expenses where user_id = ${literal(owner.id)} and deleted_at is null`), [],
    "no live fee");
  assert.equal(await listed(owner, euros.id), 100_000);
  assert.equal(await listed(owner, won.id, "KRW"), 0);

  // A different clientRecordId is a different transfer and is created.
  const { data: again } = await ok(owner, "create-wallet-transfer", { ...request, clientRecordId: randomUUID() });
  assert.notEqual(again.id, created.id);
  assert.equal(await listed(owner, euros.id), 100_000 - 10_000 - 200);
});

test("regression: a transfer whose fee was split and settled cannot be deleted or lose its fee, and says so finally", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [member]);
  const from = (await ok(owner, "save-wallet", { name: "Shared 生活费", currency: "EUR", householdId, openingBalanceCents: 50_000 })).data;
  const to = (await ok(owner, "save-wallet", { name: "Shared savings", currency: "EUR", householdId, openingBalanceCents: 0 })).data;
  const today = dayOf(0);
  const body = {
    fromAccountId: from.id, toAccountId: to.id, amountCents: 10_000, currency: "EUR",
    toAmountCents: 10_000, toCurrency: "EUR", exchangeRate: "1", feeAmountCents: 300,
    transferContractVersion: 2, date: today,
  };
  const { data: transfer } = await ok(owner, "create-wallet-transfer", { ...body, clientRecordId: randomUUID() });
  const feeId = transfer.fee_expense_id;
  assert(feeId);

  // The bank fee is shared equally and the member pays their half.
  await ok(owner, "households-compute-splits", {
    expense_id: feeId, household_id: householdId, payer_user_id: owner.id, split_type: "equal",
    currency: "EUR", total_amount_cents: 300, splits: [{ user_id: owner.id }, { user_id: member.id }],
  });
  const calculation = unwrap(await member.client.rpc("households_get_settlement_calculation_v3",
    { p_household_id: householdId, p_member_user_id: owner.id, p_currency: "EUR" }));
  assert.equal(calculation.net_cents, 150);
  const paid = unwrap(await member.client.rpc("households_settle_amount_and_notify_v2", {
    p_household_id: householdId, p_member_user_id: owner.id, p_currency: "EUR", p_mode: "to_member",
    p_amount_cents: 150, p_expected_snapshot_token: calculation.snapshot_token, p_client_mutation_id: randomUUID(),
  }));
  assert.equal(paid.status, "applied");

  const state = async () => ({
    transfer: await sqlJson(`select amount_cents::int, fee_amount_cents::int, fee_expense_id from public.account_transfers
      where id = ${literal(transfer.id)}`),
    fee: await sqlJson(`select amount_cents::int, deleted_at is null as live, account_id from public.expenses
      where id = ${literal(feeId)}`),
    from: (await ok(owner, "list-wallets", { householdId, currency: "EUR" })).data
      .map(({ id, current_balance_cents }) => [id, current_balance_cents]).sort(),
  });
  const before = await state();
  assert.deepEqual(before.transfer, [{ amount_cents: 10_000, fee_amount_cents: 300, fee_expense_id: feeId }]);
  assert.deepEqual(before.fee, [{ amount_cents: 300, live: true, account_id: from.id }]);

  const deletion = await call(owner, "delete-wallet-transfer", { transferId: transfer.id });
  assert.equal(deletion.status, 422, `delete: ${deletion.status} ${deletion.text.slice(0, 300)}`);
  assert.equal(deletion.body.code, "SETTLED_EXPENSE_LOCKED");
  const feeRemoved = await call(owner, "update-wallet-transfer", {
    transferId: transfer.id, ...body, feeAmountCents: 0,
  });
  assert.equal(feeRemoved.status, 422, `fee removal: ${feeRemoved.status} ${feeRemoved.text.slice(0, 300)}`);
  assert.equal(feeRemoved.body.code, "SETTLED_EXPENSE_LOCKED");
  const walletDeletion = await call(owner, "delete-wallet", { accountId: to.id, confirmDestructiveDelete: true });
  assert.equal(walletDeletion.status, 422, `wallet: ${walletDeletion.status} ${walletDeletion.text.slice(0, 300)}`);
  assert.deepEqual(await state(), before, "nothing changed");

  // An edit that keeps the fee still applies.
  const { data: edited } = await ok(owner, "update-wallet-transfer", { transferId: transfer.id, ...body, amountCents: 12_000, toAmountCents: 12_000 });
  assert.equal(edited.amount_cents, 12_000);
  assert.deepEqual((await state()).fee, before.fee);
});

test("regression: editing or deleting a transfer whose fee is split (not yet settled) ends in one consistent outcome, never a retryable failure", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [member]);
  const from = (await ok(owner, "save-wallet", { name: "Shared 家用", currency: "EUR", householdId, openingBalanceCents: 50_000 })).data;
  const to = (await ok(owner, "save-wallet", { name: "Shared reserve", currency: "EUR", householdId, openingBalanceCents: 0 })).data;
  const body = {
    fromAccountId: from.id, toAccountId: to.id, amountCents: 10_000, currency: "EUR",
    toAmountCents: 10_000, toCurrency: "EUR", exchangeRate: "1", feeAmountCents: 300,
    transferContractVersion: 2, date: dayOf(0),
  };
  const { data: transfer } = await ok(owner, "create-wallet-transfer", { ...body, clientRecordId: randomUUID() });
  const feeId = transfer.fee_expense_id;
  await ok(owner, "households-compute-splits", {
    expense_id: feeId, household_id: householdId, payer_user_id: owner.id, split_type: "equal",
    currency: "EUR", total_amount_cents: 300, splits: [{ user_id: owner.id }, { user_id: member.id }],
  });
  const owed = async () => Number(unwrap(await member.client.rpc("households_get_settlement_calculation_v3",
    { p_household_id: householdId, p_member_user_id: owner.id, p_currency: "EUR" })).net_cents);
  assert.equal(await owed(), 150);
  const stored = async () => ({
    transferFee: (await sqlJson(`select fee_amount_cents::int as cents from public.account_transfers where id = ${literal(transfer.id)}`))[0]?.cents ?? null,
    fee: (await sqlJson(`select amount_cents::int as cents, deleted_at is null as live from public.expenses where id = ${literal(feeId)}`))[0],
    splitTotal: (await sqlJson(`select coalesce(sum(l.amount_cents), 0)::int as cents from public.expense_split_lines l
      join public.expense_split_groups g on g.id = l.split_group_id
      join public.expenses e on e.split_group_id = g.id and e.id = g.expense_id
      where e.id = ${literal(feeId)}`))[0].cents,
  });

  // The fee goes up from 3.00 to 5.00. The split owns the fee's amount (the
  // Space guard refuses another amount outside a split write), so the edit is
  // refused finally and nothing changes; it was a retryable 500 before.
  const edit = await call(owner, "update-wallet-transfer", { transferId: transfer.id, ...body, feeAmountCents: 500 });
  assert.equal(edit.status, 422, `fee edit: ${edit.status} ${edit.text.slice(0, 300)}`);
  assert.equal(edit.body.code, "TRANSFER_FEE_SPLIT");
  assert.deepEqual(await stored(), { transferFee: 300, fee: { cents: 300, live: true }, splitTotal: 300 }, "nothing changed");
  assert.equal(await owed(), 150);

  // Deleting the transfer removes the fee and the member's share of it.
  await ok(owner, "delete-wallet-transfer", { transferId: transfer.id });
  const gone = await stored();
  assert.equal(gone.transferFee, null);
  assert.equal(gone.fee.live, false);
  assert.equal(await owed(), 0, "a deleted fee is no longer owed");
  const { data } = await ok(owner, "list-wallets", { householdId, currency: "EUR" });
  assert.deepEqual(data.map(({ id, current_balance_cents }) => [id, current_balance_cents]).sort(),
    [[from.id, 50_000], [to.id, 0]].sort());
});
