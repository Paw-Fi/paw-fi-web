import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

const today = new Date().toISOString().slice(0, 10);

// A Space expense recorded without a split (for example before members joined).
async function unsplitExpense(owner, householdId, accountId, cents) {
  const row = unwrap(await owner.client.from("expenses").insert({
    user_id: owner.id, household_id: householdId, account_id: accountId, date: today,
    amount_cents: cents, currency: "EUR", privacy_scope: "full", category: "groceries", type: "expense",
  }).select("id,split_group_id").single());
  assert.equal(row.split_group_id, null);
  return row;
}

test("contracts: households-summary counts shared rows, hides other members' private rows and refuses outsiders", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await sharedSpace(owner, [member]);
  unwrap(await owner.client.from("expenses").insert([
    { user_id: owner.id, household_id: householdId, date: today, amount_cents: 1000, currency: "EUR", privacy_scope: "full", category: "groceries" },
    { user_id: owner.id, household_id: householdId, date: today, amount_cents: 700, currency: "EUR", privacy_scope: "private", category: "health" },
    { user_id: owner.id, household_id: householdId, date: today, amount_cents: 5000, currency: "USD", privacy_scope: "full", category: "travel" },
  ]));
  // Each member writes only their own rows.
  const forged = await owner.client.from("expenses").insert({
    user_id: member.id, household_id: householdId, date: today, amount_cents: 1, currency: "EUR", privacy_scope: "full",
  });
  assert.equal(forged.error?.code, "42501");
  unwrap(await member.client.from("expenses").insert({
    user_id: member.id, household_id: householdId, date: today, amount_cents: 300, currency: "EUR", privacy_scope: "full", category: "dining",
  }));
  const request = { household_id: householdId, currency: "EUR", start_date: today, end_date: today };
  const asOwner = await ok(owner, "households-summary", request);
  const asMember = await ok(member, "households-summary", request);
  assert.equal(asOwner.totals.total_expenses_cents, 2000, "the owner sees their own private row");
  assert.equal(asMember.totals.total_expenses_cents, 1300, "the member never sees the owner's private row");
  assert.equal(asMember.totals.transaction_count, 2);
  assert.equal(JSON.stringify(asMember).includes("health"), false, "private categories do not leak");
  assert.equal(asOwner.currency, "EUR");

  await refused(owner, "households-summary", { currency: "EUR" }, 400);
  await refused(outsider, "households-summary", request, 403);
  await refused(null, "households-summary", request, 401);
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  await refused(member, "households-summary", request, 403);
});

test("regression: households-compute-splits validates the parent, writes one split, and refuses a second", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic shared wallet", currency: "EUR", openingBalanceCents: 0, householdId,
  })).data;
  const expense = await unsplitExpense(owner, householdId, wallet.id, 1001);
  const request = {
    expense_id: expense.id, household_id: householdId, payer_user_id: owner.id,
    split_type: "equal", currency: "eur", total_amount_cents: 1001,
    splits: [{ user_id: owner.id }, { user_id: member.id }],
  };

  await refused(owner, "households-compute-splits", { ...request, splits: [] }, 400);
  await refused(owner, "households-compute-splits", { ...request, total_amount_cents: -1 }, 400);
  await refused(owner, "households-compute-splits", { ...request, currency: "EURO" }, 400);
  await refused(owner, "households-compute-splits", { ...request, split_type: "mystery" }, 400);
  await refused(owner, "households-compute-splits", { ...request, splits: [{ user_id: owner.id }, { user_id: owner.id }] }, 400);
  await refused(owner, "households-compute-splits", { ...request, splits: [{ user_id: owner.id }, { user_id: outsider.id }] }, 400);
  await refused(owner, "households-compute-splits", { ...request, splits: [{ user_id: owner.id }] }, 400);
  await refused(owner, "households-compute-splits", { ...request, total_amount_cents: 1000 }, 409);
  await refused(owner, "households-compute-splits", { ...request, expense_id: randomUUID() }, 404);
  await refused(outsider, "households-compute-splits", request, 403);
  await refused(null, "households-compute-splits", request, 401);
  assert.deepEqual(unwrap(await owner.client.from("expense_split_groups").select("id").eq("expense_id", expense.id)), []);

  const created = await ok(owner, "households-compute-splits", request);
  assert.equal(created.success, true);
  const lines = created.split_lines.map(({ user_id, amount_cents }) => [user_id, Number(amount_cents)]);
  assert.deepEqual(lines.sort(), [[owner.id, 501], [member.id, 500]].sort(), "the remainder cent goes to the first participant");
  assert.equal(lines.reduce((sum, [, cents]) => sum + cents, 0), 1001);
  assert.deepEqual(created.balances, { [owner.id]: 500, [member.id]: -500 });
  const [parent] = unwrap(await member.client.from("expenses").select("amount_cents,currency,split_group_id,account_id").eq("id", expense.id));
  assert.deepEqual(parent, { amount_cents: 1001, currency: "EUR", split_group_id: created.split_group_id, account_id: wallet.id });
  const events = unwrap(await member.client.from("notification_events").select("user_id,event_type,payload")
    .eq("household_id", householdId).eq("event_type", "split_created"));
  assert.deepEqual(events.map(({ user_id, payload }) => [user_id, payload.amount_cents]), [[member.id, 500]]);

  await refused(owner, "households-compute-splits", request, 409);
  assert.equal(unwrap(await owner.client.from("expense_split_groups").select("id").eq("expense_id", expense.id)).length, 1);
});

test("regression: concurrent compute-splits requests on one expense create exactly one split", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic contested wallet", currency: "EUR", openingBalanceCents: 0, householdId,
  })).data;
  const expense = await unsplitExpense(owner, householdId, wallet.id, 900);
  const request = (payer) => ({
    expense_id: expense.id, household_id: householdId, payer_user_id: payer,
    split_type: "equal", currency: "EUR", total_amount_cents: 900,
    splits: [{ user_id: owner.id }, { user_id: member.id }],
  });
  const replies = await Promise.all([
    call(owner, "households-compute-splits", request(owner.id)),
    // The owner records the race; any member may be named as payer.
    call(owner, "households-compute-splits", request(member.id)),
    call(owner, "households-compute-splits", request(owner.id)),
  ]);
  const statuses = replies.map(({ status }) => status);
  assert.equal(statuses.filter((status) => status === 200).length, 1, JSON.stringify(replies.map(({ status, text }) => [status, text])));
  const groups = await sqlJson(`select id, payer_user_id from public.expense_split_groups where expense_id = ${literal(expense.id)}`);
  assert.equal(groups.length, 1);
  const winner = replies.find(({ status }) => status === 200).body;
  assert.equal(groups[0].id, winner.split_group_id);
  const lines = await sqlJson(`select amount_cents from public.expense_split_lines where split_group_id = ${literal(groups[0].id)}`);
  assert.equal(lines.reduce((sum, { amount_cents }) => sum + Number(amount_cents), 0), 900);
  // A lost race is a conflict the client should refresh on, not a server failure it should retry.
  assert(statuses.filter((status) => status !== 200).every((status) => status === 409),
    `losing requests returned ${statuses}`);
});

test("contracts: households-remind-member checks both memberships, rate-limits per pair and keeps the RPC private", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const body = { household_id: householdId, target_user_id: member.id, message: "  Synthetic nudge  " };

  await refused(owner, "households-remind-member", { household_id: householdId }, 400);
  await refused(owner, "households-remind-member", { ...body, message: "x".repeat(241) }, 400);
  await refused(owner, "households-remind-member", { ...body, target_user_id: owner.id }, 400);
  await refused(owner, "households-remind-member", { ...body, target_user_id: outsider.id }, 403);
  await refused(outsider, "households-remind-member", body, 403);
  await refused(null, "households-remind-member", body, 401);

  const first = await ok(owner, "households-remind-member", body);
  assert.equal(first.success, true);
  const limited = await refused(owner, "households-remind-member", body, 429);
  assert(Date.parse(limited.cooldown_ends_at) > Date.now() + 23 * 3_600_000);
  await ok(member, "households-remind-member", { household_id: householdId, target_user_id: owner.id });

  const events = await sqlJson(`select user_id, payload from public.notification_events
    where household_id = ${literal(householdId)} and event_type = 'member_reminded' order by created_at`);
  assert.deepEqual(events.map(({ user_id, payload }) => [user_id, payload.sender_id, payload.message]),
    [[member.id, owner.id, "Synthetic nudge"], [owner.id, member.id, null]]);

  // Calling the definer function directly would let anyone forge a sender.
  const forged = await outsider.client.rpc("create_member_reminder_event", {
    p_household_id: householdId, p_sender_id: owner.id, p_target_user_id: member.id, p_payload: {},
  });
  assert.equal(forged.error?.code, "42501", JSON.stringify(forged));
});

test("contracts: households-register-device moves a push token to its latest user and supports logout", { timeout: 120_000 }, async () => {
  const first = await actor();
  const second = await actor();
  const token = `synthetic-token-${randomUUID()}`;
  const devices = () => sqlJson(`select user_id, is_active, platform::text as platform from public.devices
    where push_token = ${literal(token)} order by user_id`);

  await refused(first, "households-register-device", { platform: "ios" }, 400);
  await refused(first, "households-register-device", { push_token: token }, 400);
  await refused(first, "households-register-device", { push_token: token, platform: "symbian" }, 400);
  await refused(first, "households-register-device", { push_token: "   ", platform: "ios" }, 400);
  await refused(null, "households-register-device", { push_token: token, platform: "ios" }, 401);

  const registered = await ok(first, "households-register-device", { push_token: token, platform: "ios", locale: "ja" });
  assert.equal(typeof registered.device_id, "string");
  const again = await ok(first, "households-register-device", { push_token: token, platform: "ios" });
  assert.equal(again.device_id, registered.device_id, "re-registration updates the same device");

  await ok(second, "households-register-device", { push_token: token, platform: "android" });
  const moved = await devices();
  assert.deepEqual(moved.find(({ user_id }) => user_id === first.id), { user_id: first.id, is_active: false, platform: "ios" });
  assert.deepEqual(moved.find(({ user_id }) => user_id === second.id), { user_id: second.id, is_active: true, platform: "android" });

  // The first user cannot deactivate or delete the second user's registration.
  await ok(first, "households-register-device", { push_token: token, platform: "ios", delete_device: true });
  assert.equal((await devices()).find(({ user_id }) => user_id === second.id)?.is_active, true);
  assert.deepEqual(unwrap(await first.client.from("devices").select("id").eq("push_token", token)), []);

  await ok(second, "households-register-device", { push_token: token, is_active: false });
  assert.equal((await devices()).find(({ user_id }) => user_id === second.id)?.is_active, false);
  await ok(second, "households-register-device", { push_token: token, platform: "android", delete_device: true });
  assert.deepEqual((await devices()).map(({ user_id }) => user_id), []);

});

test("regression: a settled split cannot be restructured or deleted and its settlement history survives", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const settlementDate = new Date().toISOString().slice(0, 10);
  const householdId = await sharedSpace(owner, [member]);
  const { data: expense } = await ok(owner, "save-expense", {
    amount: 12.34, category: "groceries", currency: "EUR", date: settlementDate, accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), householdId,
    customSplits: { splitType: "amount", memberSplits: [{ userId: owner.id, amount: 8 }, { userId: member.id, amount: 4.34 }] },
  });
  const scope = { p_household_id: householdId, p_member_user_id: owner.id, p_currency: "EUR" };
  const balance = async () => unwrap(await member.client.rpc("households_get_settlement_calculation_v3", scope));
  const before = await balance();
  assert.equal(before.net_cents, 434);
  const settlement = {
    ...scope, p_mode: "to_member", p_amount_cents: 434,
    p_expected_snapshot_token: before.snapshot_token, p_client_mutation_id: randomUUID(),
  };
  const applied = unwrap(await member.client.rpc("households_settle_amount_and_notify_v2", settlement));
  assert.equal(applied.status, "applied");
  assert.equal((await balance()).net_cents, 0);
  const lines = () => sqlJson(`select l.user_id, l.amount_cents from public.expense_split_lines l
    join public.expense_split_groups g on g.id = l.split_group_id where g.expense_id = ${literal(expense.id)} order by l.amount_cents`);
  const settledLines = await lines();
  const history = () => sqlJson(`select e.id, e.amount_cents, a.allocated_amount_cents from public.household_settlement_events e
    left join public.household_settlement_event_allocations_v2 a on a.settlement_event_id = e.id
    where e.household_id = ${literal(householdId)}`);
  const settledHistory = await history();
  assert.deepEqual(settledHistory.map(({ amount_cents, allocated_amount_cents }) => [Number(amount_cents), Number(allocated_amount_cents)]),
    [[434, 434]]);

  const resplit = await call(owner, "update-expense", {
    expenseId: expense.id, updates: {}, reSplitRequested: true,
    splitUpdate: { splitType: "amount", memberSplits: [{ userId: owner.id, amount: 6 }, { userId: member.id, amount: 6.34 }] },
  });
  // 400 VALIDATION_ERROR is the only refusal both Mobile and Desktop treat as
  // final; a 409 or 5xx would be retried forever.
  assert.equal(resplit.status, 400, resplit.text);
  assert.equal(resplit.body.code, "VALIDATION_ERROR");
  assert.deepEqual(await lines(), settledLines, "the settled split is unchanged");
  assert.equal((await balance()).net_cents, 0);

  // A settled expense cannot be deleted (owner decision 2026-12-15): final
  // 422, and the expense, split and payment stay as they are.
  const removal = await call(owner, "delete-expense", { expenseId: expense.id });
  assert.equal(removal.status, 422, removal.text);
  assert.equal(removal.body.code, "SETTLED_EXPENSE_LOCKED");
  assert.deepEqual(await history(), settledHistory, "a recorded payment is never erased");
  assert.deepEqual(await lines(), settledLines, "the settled split is kept");
  assert.equal((await balance()).net_cents, 0);
  assert.deepEqual(unwrap(await member.client.rpc("households_settle_amount_and_notify_v2", settlement)), { ...applied, replayed: true });
  assert.deepEqual(await history(), settledHistory, "replaying the payment adds nothing");
});

test("regression: an amount edit of a shared expense whose split has a settled line is refused finally and changes nothing (\"update-expense\")", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const { data: expense } = await ok(owner, "save-expense", {
    amount: 30, category: "groceries", currency: "EUR", date: new Date().toISOString().slice(0, 10), accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), householdId,
    customSplits: { splitType: "amount", memberSplits: [{ userId: owner.id, amount: 15 }, { userId: member.id, amount: 15 }] },
  });
  const state = async () => (await sqlJson(`select e.amount_cents, l.user_id, l.amount_cents as line_cents, l.is_settled
    from public.expenses e join public.expense_split_lines l on l.split_group_id = e.split_group_id
    where e.id = ${literal(expense.id)} order by l.user_id`)).map((row) => ({ ...row, amount_cents: Number(row.amount_cents), line_cents: Number(row.line_cents) }));
  assert.equal((await state()).length, 2, "the expense is split");
  // A settled line (legacy settlement records): the split can no longer change.
  await sql(`begin;
    select set_config('moneko.settlement_split_write_expense_id', ${literal(expense.id)}, true);
    update public.expense_split_lines set is_settled = true, settled_at = now()
    where split_group_id = (select split_group_id from public.expenses where id = ${literal(expense.id)}) and user_id = ${literal(member.id)};
    commit;`);
  const before = await state();
  assert.deepEqual(before.map(({ is_settled }) => is_settled).sort(), [false, true]);
  // 400 VALIDATION_ERROR: final in released Mobile (6.0.0+) and Desktop; a
  // 500 was retried forever.
  assert.deepEqual(await refused(owner, "update-expense", { expenseId: expense.id, updates: { amount_cents: 3300 } }, 400),
    { success: false, error: "Cannot change splits after any lines have been settled", code: "VALIDATION_ERROR",
      reason: "SPLIT_LINES_SETTLED" });
  assert.deepEqual(await state(), before);
});

test("contracts: households-summary counts every split of a Space with more rows than one database page", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  // 1,100 older bills, then this month's: 1,010 bills of 1.00 split in half.
  await sql(`with bills as (
      insert into public.expenses (user_id, household_id, date, amount_cents, currency, privacy_scope, category, type)
      select ${literal(owner.id)}, ${literal(householdId)}, case when n <= 1100 then date ${literal(today)} - 400 else date ${literal(today)} end,
        100, 'EUR', 'full', 'groceries', 'expense' from generate_series(1, 2110) n
      returning id
    ), groups as (
      insert into public.expense_split_groups (household_id, expense_id, payer_user_id, total_amount_cents, currency, split_type)
      select ${literal(householdId)}, id, ${literal(owner.id)}, 100, 'EUR', 'equal' from bills returning id
    )
    insert into public.expense_split_lines (split_group_id, user_id, amount_cents)
    select groups.id, person, 50 from groups cross join unnest(array[${literal(owner.id)}, ${literal(member.id)}]::uuid[]) person`);
  const summary = await ok(member, "households-summary", { household_id: householdId, currency: "EUR", start_date: today, end_date: today });
  assert.equal(summary.totals.total_expenses_cents, 101_000);
  assert.equal(summary.totals.transaction_count, 1010);
  const spent = Object.fromEntries(summary.member_contributions.map(({ user_id, total_spent_cents }) => [user_id, total_spent_cents]));
  assert.deepEqual(spent, { [owner.id]: 50_500, [member.id]: 50_500 });
});
