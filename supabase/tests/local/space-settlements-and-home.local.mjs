import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { client } from "./actors.mjs";
import { actor, call, grantPlus, literal, ok, sqlJson, unwrap } from "./edge-http.mjs";

// Shared Space reads and actions the apps call with no other live coverage:
// "Settle all" (households_settle_all_debts_and_notify), the per-pair
// settlement breakdown, the settlement events snapshot and the Space home
// member and split-group reads. Every call uses the parameters Mobile
// (household_service.dart) and Desktop (household-settlements-api.ts,
// transaction-mutation-api.ts) send. Expected values are derived by hand from
// the split amounts below. Pair nets are seen from the caller: positive means
// the caller owes the other member.

const today = new Date().toISOString().slice(0, 10);

async function space(owner, joiners, name = "Synthetic settlement Space") {
  const household = unwrap(await owner.client.from("households").insert({
    name, owner_id: owner.id, currency: "EUR",
  }).select("id").single());
  for (const { who, role = "member" } of joiners) {
    const invite = await ok(owner, "households-create-invite", { household_id: household.id, invited_role: role });
    assert.equal((await ok(who, "households-accept-invite", { token: invite.token })).success, true);
  }
  return household.id;
}

// A Space expense saved by `who` (its payer) with explicit shares in cents.
async function saveShared(who, householdId, currency, cents, shares, extra = {}) {
  const { data } = await ok(who, "save-expense", {
    amount: cents / 100, category: "groceries", currency, date: today, accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), householdId,
    customSplits: { splitType: "amount", memberSplits: shares.map(([member, share]) => ({ userId: member.id, amount: share / 100 })) },
    ...extra,
  });
  assert.equal(data.amount_cents, cents);
  const [row] = await sqlJson(`select split_group_id from public.expenses where id = ${literal(data.id)}`);
  assert(row.split_group_id, "the Space expense was split");
  return { id: data.id, group: row.split_group_id };
}

// O, A and B; EUR and USD expenses. Hand-derived pair obligations:
// EUR  E1 O paid 90.00 (O 30, A 30, B 30)  -> A owes O 3000, B owes O 3000
//      E2 A paid 40.00 (O 10, A 20, B 10)  -> O owes A 1000, B owes A 1000
//      E3 B paid 12.00 (O 6, A 6, B 0)     -> O owes B 600,  A owes B 600
// USD  U1 O paid 50.00 (O 25, A 25, B 0)  -> A owes O 2500
//      U2 A paid 8.00  (O 4, A 4, B 0)    -> O owes A 400
// EUR nets: A->O +2000, A->B -400, B->O +2400. USD: A->O +2100, B has none.
async function seedLedger(name) {
  const [O, A, B] = await Promise.all([actor(), actor(), actor()]);
  const householdId = await space(O, [{ who: A }, { who: B }], name);
  const E1 = await saveShared(O, householdId, "EUR", 9000, [[O, 3000], [A, 3000], [B, 3000]], { description: "Supermarché d'été" });
  const E2 = await saveShared(A, householdId, "EUR", 4000, [[O, 1000], [A, 2000], [B, 1000]], { description: "東京の夕食" });
  const E3 = await saveShared(B, householdId, "EUR", 1200, [[O, 600], [A, 600], [B, 0]], { description: "Café ☕" });
  const U1 = await saveShared(O, householdId, "USD", 5000, [[O, 2500], [A, 2500], [B, 0]]);
  const U2 = await saveShared(A, householdId, "USD", 800, [[O, 400], [A, 400], [B, 0]]);
  return { O, A, B, householdId, E1, E2, E3, U1, U2 };
}

// Mobile getSettlementCalculationV3 / getSettlementBreakdownRowsV2: p_currency only when known.
const withCurrency = (currency) => (currency ? { p_currency: currency.trim().toUpperCase() } : {});
const calculation = async (viewer, householdId, other, currency) => unwrap(await viewer.client.rpc(
  "households_get_settlement_calculation_v3",
  { p_household_id: householdId, p_member_user_id: other.id, ...withCurrency(currency) },
));
const breakdownReply = (viewer, householdId, other, currency) => viewer.client.rpc(
  "households_get_settlement_breakdown_v2",
  { p_household_id: householdId, p_other_user_id: other.id, ...withCurrency(currency) },
);
const breakdown = async (...args) => unwrap(await breakdownReply(...args));

// Mobile settleAllDebtsToMemberAndNotify / FromMember / BetweenUsers.
function settleAll(viewer, householdId, other, mode, { owe = 0, owed = 0, currency, note } = {}) {
  return viewer.client.rpc("households_settle_all_debts_and_notify", {
    p_household_id: householdId,
    p_member_user_id: other.id,
    p_mode: mode,
    p_you_owe_cents_before: owe,
    p_you_are_owed_cents_before: owed,
    ...(currency ? { p_currency: currency.toUpperCase() } : {}),
    ...(note ? { p_settlement_note: note } : {}),
  });
}

const eventsSnapshotReply = (viewer, householdId) => viewer.client.rpc(
  "households_get_settlement_events_snapshot_v1", { p_household_id: householdId },
);
// The completeness checks both apps apply before using the snapshot.
async function eventsSnapshot(viewer, householdId) {
  const snapshot = unwrap(await eventsSnapshotReply(viewer, householdId));
  assert.equal(snapshot.household_id, householdId);
  assert.equal(snapshot.actor_user_id, viewer.id);
  assert(Number.isSafeInteger(snapshot.event_count));
  assert.equal(snapshot.events.length, snapshot.event_count);
  assert.equal(new Set(snapshot.events.map(({ id }) => id)).size, snapshot.events.length);
  for (const row of snapshot.events) {
    assert.equal(row.household_id, householdId);
    assert(row.payer_user_id === viewer.id || row.participant_user_id === viewer.id, "only the caller's own pairs");
  }
  return snapshot;
}
const eventShape = ({ payer_user_id, participant_user_id, actor_user_id, amount_cents, currency, is_express_netting, settlement_note, client_mutation_id }) =>
  ({ payer: payer_user_id, participant: participant_user_id, actor: actor_user_id, cents: Number(amount_cents), currency,
    netting: is_express_netting, note: settlement_note, mutation: client_mutation_id });

const homeMembersReply = (viewer, householdId) => viewer.client.rpc(
  "get_household_home_members_v1", { p_household_id: householdId },
);
const splitGroupsReply = (viewer, householdId, ids) => viewer.client.rpc(
  "get_household_home_split_groups_v1", { p_household_id: householdId, p_split_group_ids: ids },
);

const byJson = (left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right));
const rowsShape = (rows) => rows.map((row) => [row.expense_id, row.direction, Number(row.remaining_amount_cents), Number(row.total_amount_cents)])
  .sort(byJson);
const storedEvents = (householdId) => sqlJson(`select id, payer_user_id, participant_user_id, actor_user_id, amount_cents::int as cents,
  currency, mode, is_express_netting as netting, settlement_note as note, cleared_pair_balance as cleared
  from public.household_settlement_events where household_id = ${literal(householdId)} order by created_at, id`);
const settledNotices = (householdId) => sqlJson(`select user_id, payload from public.notification_events
  where household_id = ${literal(householdId)} and event_type = 'split_settled' order by created_at, id`);
const storedGroup = async (groupId) => (await sqlJson(`select g.id, g.expense_id, g.household_id, g.payer_user_id, g.currency,
  g.split_type::text as split_type, g.total_amount_cents::int as total, g.description,
  (select json_agg(json_build_object('user_id', l.user_id, 'cents', l.amount_cents::int, 'settled', l.is_settled) order by l.user_id)
    from public.expense_split_lines l where l.split_group_id = g.id) as lines
  from public.expense_split_groups g where g.id = ${literal(groupId)}`))[0];
const lockedAmong = async (viewer, ids) => unwrap(await viewer.client.rpc("expenses_with_settlement_activity_v1", { p_expense_ids: ids }));

test("space-settlements: the breakdown of every pair and currency matches the settlement calculation and the hand-derived shares", { timeout: 180_000 }, async () => {
  const { O, A, B, householdId, E1, E2, E3, U1, U2 } = await seedLedger("Synthetic breakdown Space");
  const cases = [
    // viewer, other, currency sent, net, rows [expense, direction, share, parent total]
    [A, O, "EUR", 2000, [[E1.id, "you_owe", 3000, 9000], [E2.id, "they_owe_you", 1000, 4000]]],
    [O, A, "EUR", -2000, [[E1.id, "they_owe_you", 3000, 9000], [E2.id, "you_owe", 1000, 4000]]],
    // No currency sent: the Space currency (EUR) applies, as when Mobile passes null.
    [A, B, null, -400, [[E2.id, "they_owe_you", 1000, 4000], [E3.id, "you_owe", 600, 1200]]],
    [B, A, "eur", 400, [[E2.id, "you_owe", 1000, 4000], [E3.id, "they_owe_you", 600, 1200]]],
    [B, O, "EUR", 2400, [[E1.id, "you_owe", 3000, 9000], [E3.id, "they_owe_you", 600, 1200]]],
    [A, O, "USD", 2100, [[U1.id, "you_owe", 2500, 5000], [U2.id, "they_owe_you", 400, 800]]],
    [O, A, "USD", -2100, [[U1.id, "they_owe_you", 2500, 5000], [U2.id, "you_owe", 400, 800]]],
    // B's zero USD shares are no obligation.
    [B, O, "USD", 0, []],
    [B, A, "USD", 0, []],
  ];
  for (const [viewer, other, currency, net, expected] of cases) {
    const label = `${viewer === O ? "O" : viewer === A ? "A" : "B"} vs ${other === O ? "O" : other === A ? "A" : "B"} ${currency ?? "(Space currency)"}`;
    const rows = await breakdown(viewer, householdId, other, currency);
    assert.deepEqual(rowsShape(rows), expected.sort(byJson), `${label}: breakdown rows`);
    const signed = rows.reduce((sum, row) => sum + (row.direction === "you_owe" ? 1 : -1) * Number(row.remaining_amount_cents), 0);
    assert.equal(signed, net, `${label}: rows add up to the pair net`);
    const snapshot = await calculation(viewer, householdId, other, currency);
    assert.equal(snapshot.net_cents, net, `${label}: calculation net`);
    assert.equal(snapshot.currency, (currency ?? "EUR").toUpperCase());
    assert.deepEqual(rowsShape(snapshot.rows), rowsShape(rows), `${label}: the calculation shows the same rows`);
    assert.match(snapshot.snapshot_token, /^v1:[0-9a-f]{64}$/);
  }

  // A row of a transaction the viewer can read carries its metadata.
  const [e1Row] = (await breakdown(A, householdId, O, "EUR")).filter(({ expense_id }) => expense_id === E1.id);
  const stored = await storedGroup(E1.group);
  assert.deepEqual([e1Row.split_group_id, e1Row.expense_description, e1Row.expense_category, e1Row.expense_type],
    [E1.group, stored.description, "groceries", "expense"]);
  assert(e1Row.split_line_id, "the row names the viewer's split line");
  const totals = await calculation(A, householdId, O, "EUR");
  assert.deepEqual([totals.split_to_cents, totals.split_from_cents, totals.paid_to_cents, totals.paid_from_cents], [3000, 1000, 0, 0]);

  // The pair list the settle screen opens from agrees.
  const pairwise = Object.fromEntries(unwrap(await A.client.rpc("households_get_pairwise_settlement_balances_v2", {
    p_household_id: householdId, p_currency: "EUR",
  })).map(({ other_user_id, net_cents }) => [other_user_id, Number(net_cents)]));
  assert.deepEqual(pairwise, { [O.id]: 2000, [B.id]: -400 });

  const self = await breakdownReply(A, householdId, A, "EUR");
  assert.match(self.error?.message ?? "", /other member must differ/);
});

test("space-settlements: Settle all clears only the caller's pair in one currency, records one event and one notice, and a retry records nothing", { timeout: 240_000 }, async () => {
  const { O, A, B, householdId } = await seedLedger("Synthetic settle-all Space");
  const net = async (viewer, other, currency) => (await calculation(viewer, householdId, other, currency)).net_cents;

  // The direction with no balance settles nothing: B owes O, so O has nothing to pay B.
  assert.equal(unwrap(await settleAll(O, householdId, B, "to_member", { owe: 0, currency: "EUR" })), 0);
  assert.equal(unwrap(await settleAll(A, householdId, O, "from_member", { owed: 0, currency: "EUR" })), 0, "O owes A nothing net");
  assert.deepEqual(await storedEvents(householdId), []);
  assert.deepEqual(await settledNotices(householdId), []);

  // A pays everything A owes O in EUR.
  assert.equal(unwrap(await settleAll(A, householdId, O, "to_member", { owe: 2000, currency: "EUR" })), 1);
  const [first] = await storedEvents(householdId);
  assert.deepEqual({ ...first, id: undefined }, {
    id: undefined, payer_user_id: O.id, participant_user_id: A.id, actor_user_id: A.id, cents: 2000, currency: "EUR",
    mode: "to_member", netting: false, note: null, cleared: true,
  });
  assert.deepEqual(await settledNotices(householdId), [{ user_id: O.id, payload: {
    from_user_id: A.id, to_user_id: O.id, amount_cents: 2000, line_count: 1, actor_name: null, currency: "EUR",
  } }]);
  assert.equal(await net(A, O, "EUR"), 0);
  assert.equal(await net(O, A, "EUR"), 0);
  assert.deepEqual(await breakdown(A, householdId, O, "EUR"), [], "a cleared pair has nothing left to show");
  assert.equal(await net(A, O, "USD"), 2100, "the other currency is untouched");
  assert.equal(await net(A, B, "EUR"), -400, "the caller's other pair is untouched");
  assert.equal(await net(B, O, "EUR"), 2400, "other members' pairs are untouched");

  // A retry of the same request (for example after a lost reply) pays nothing more.
  assert.equal(unwrap(await settleAll(A, householdId, O, "to_member", { owe: 2000, currency: "EUR" })), 0);
  assert.equal((await storedEvents(householdId)).length, 1);
  assert.equal((await settledNotices(householdId)).length, 1);

  // The amount the app believed (here stale) is only notification context; the server settles the whole balance.
  assert.equal(unwrap(await settleAll(A, householdId, B, "from_member", { owed: 1, currency: "EUR" })), 1);
  // Netting both directions, with a note in another script.
  assert.equal(unwrap(await settleAll(O, householdId, B, "both", { owe: 0, owed: 2400, currency: "EUR", note: "Paiement 精算" })), 1);
  // Two devices sending the same USD "Settle all" at once: one payment.
  const usd = await Promise.all([
    settleAll(A, householdId, O, "both", { owe: 2100, owed: 0, currency: "USD" }),
    settleAll(A, householdId, O, "both", { owe: 2100, owed: 0, currency: "USD" }),
  ]);
  assert.deepEqual(usd.map((reply) => unwrap(reply)).sort(), [0, 1]);

  const events = await storedEvents(householdId);
  assert.deepEqual(events.map(({ payer_user_id, participant_user_id, actor_user_id, cents, currency, mode, netting, note, cleared }) =>
    [payer_user_id, participant_user_id, actor_user_id, cents, currency, mode, netting, note, cleared]), [
    [O.id, A.id, A.id, 2000, "EUR", "to_member", false, null, true],
    [A.id, B.id, A.id, 400, "EUR", "from_member", false, null, true],
    [O.id, B.id, O.id, 2400, "EUR", "both", true, "Paiement 精算", true],
    [O.id, A.id, A.id, 2100, "USD", "both", true, null, true],
  ]);
  const notices = await settledNotices(householdId);
  assert.deepEqual(notices.slice(1).map(({ user_id, payload }) => [user_id, payload]), [
    [B.id, { from_user_id: A.id, to_user_id: B.id, amount_cents: 400, line_count: 1, actor_name: null, currency: "EUR" }],
    [B.id, { from_user_id: O.id, to_user_id: B.id, lines_settled_current_user_owes: 0, lines_settled_member_owes: 0,
      amounts_before: { you_owe_cents: 0, you_are_owed_cents: 2400, net_pay_cents: 2400 }, actor_name: null, currency: "EUR" }],
    [O.id, { from_user_id: A.id, to_user_id: O.id, lines_settled_current_user_owes: 0, lines_settled_member_owes: 0,
      amounts_before: { you_owe_cents: 2100, you_are_owed_cents: 0, net_pay_cents: 2100 }, actor_name: null, currency: "USD" }],
  ], "each payment notifies only its counterparty, once");
  for (const [viewer, other] of [[A, O], [A, B], [B, O]]) {
    for (const currency of ["EUR", "USD"]) assert.equal(await net(viewer, other, currency), 0, `${currency} pair cleared`);
  }

  // The events snapshot shows each member their own pairs only, newest first.
  const [eurAO, eurAB, eurOB, usdAO] = events.map(({ id }) => id);
  const ids = async (viewer) => (await eventsSnapshot(viewer, householdId)).events.map(({ id }) => id);
  assert.deepEqual(await ids(A), [usdAO, eurAB, eurAO]);
  assert.deepEqual(await ids(O), [usdAO, eurOB, eurAO]);
  assert.deepEqual(await ids(B), [eurOB, eurAB]);
  const forB = await eventsSnapshot(B, householdId);
  assert.deepEqual(forB.events.map(eventShape), [
    { payer: O.id, participant: B.id, actor: O.id, cents: 2400, currency: "EUR", netting: true, note: "Paiement 精算", mutation: null },
    { payer: A.id, participant: B.id, actor: A.id, cents: 400, currency: "EUR", netting: false, note: null, mutation: null },
  ]);

  // Refused inputs record nothing.
  assert.match((await settleAll(A, householdId, O, "everything", { currency: "EUR" })).error?.message ?? "", /invalid mode/);
  assert.match((await settleAll(A, householdId, A, "both", { currency: "EUR" })).error?.message ?? "", /member must be another user/);
  assert.equal((await storedEvents(householdId)).length, 4);
});

test("space-settlements: after Settle all the paid expenses are locked, unpaid ones are not, and the payment is kept", { timeout: 240_000 }, async () => {
  const { O, A, B, householdId, E1, E2, E3, U1, U2 } = await seedLedger("Synthetic settled-lock Space");
  const all = [E1, E2, E3, U1, U2].map(({ id }) => id);
  assert.deepEqual(await lockedAmong(O, all), []);

  assert.equal(unwrap(await settleAll(A, householdId, O, "to_member", { owe: 2000, currency: "EUR" })), 1);
  // Only the expenses that carried the A-O EUR obligations are settled.
  assert.deepEqual(await lockedAmong(O, all), [E1.id, E2.id].sort());
  const events = await storedEvents(householdId);
  const allocations = () => sqlJson(`select settlement_event_id, expense_id, allocated_amount_cents::int as cents
    from public.household_settlement_event_allocations_v2 where household_id = ${literal(householdId)} order by id`);
  const allocated = await allocations();
  const e1Group = await storedGroup(E1.group);
  const e2Group = await storedGroup(E2.group);

  for (const [who, expense] of [[O, E1], [A, E2], [O, E2]]) {
    const removal = await call(who, "delete-expense", { expenseId: expense.id });
    assert.equal(removal.status, 422, removal.text);
    assert.equal(removal.body.code, "SETTLED_EXPENSE_LOCKED");
  }
  assert.deepEqual(await sqlJson(`select id from public.expenses where id in (${literal(E1.id)}, ${literal(E2.id)}) and deleted_at is null order by id`),
    [E1.id, E2.id].sort().map((id) => ({ id })));
  assert.deepEqual(await storedEvents(householdId), events, "the payment is never erased");
  assert.deepEqual(await allocations(), allocated);
  assert.deepEqual(await storedGroup(E1.group), e1Group);
  assert.deepEqual(await storedGroup(E2.group), e2Group);
  assert.equal((await calculation(A, householdId, O, "EUR")).net_cents, 0);

  // E3 (B paid) carried no A-O obligation: B can still delete it, which removes its shares.
  const removed = await call(B, "delete-expense", { expenseId: E3.id });
  assert.equal(removed.status, 200, removed.text);
  assert.equal((await calculation(A, householdId, B, "EUR")).net_cents, -1000, "B still owes A for E2");
  assert.equal((await calculation(O, householdId, B, "EUR")).net_cents, -3000, "B still owes O for E1");

  // A new expense after the payment is open until it is paid.
  const E5 = await saveShared(O, householdId, "EUR", 500, [[O, 250], [A, 250], [B, 0]]);
  assert.equal((await calculation(A, householdId, O, "EUR")).net_cents, 250);
  assert.deepEqual(await lockedAmong(O, [E5.id]), []);
  const reopened = await call(O, "delete-expense", { expenseId: E5.id });
  assert.equal(reopened.status, 200, reopened.text);
  assert.equal((await calculation(A, householdId, O, "EUR")).net_cents, 0);
  assert.deepEqual(await storedEvents(householdId), events);
});

test("space-settlements: a removed member keeps only pair settlement and a stranger gets nothing from any of these reads or Settle all", { timeout: 240_000 }, async () => {
  const [O, A, B, S] = await Promise.all([actor(), actor(), actor(), actor()]);
  const name = "Synthetic former-member Space";
  const householdId = await space(O, [{ who: A }, { who: B }], name);
  const E1 = await saveShared(O, householdId, "EUR", 900, [[O, 300], [A, 300], [B, 300]]);
  unwrap(await O.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", B.id).select("user_id"));
  const counts = async () => [(await storedEvents(householdId)).length,
    (await sqlJson(`select count(*)::int as n from public.notification_events where household_id = ${literal(householdId)}
      and event_type = 'split_settled'`))[0].n];
  const before = await counts();

  const former = unwrap(await B.client.rpc("households_get_former_space_balances_v1"));
  assert.deepEqual(former.map(({ household_id, household_name, other_user_id, currency, net_cents }) =>
    [household_id, household_name, other_user_id, currency, Number(net_cents)]), [[householdId, name, O.id, "EUR", 300]]);

  // Settle all, the breakdown and every Space read stay closed to the former member and to a stranger.
  for (const [label, outsider] of [["removed member", B], ["stranger", S]]) {
    assert.match((await settleAll(outsider, householdId, O, "both", { owe: 300, currency: "EUR" })).error?.message ?? "",
      /actor not member of household/, `${label}: Settle all`);
    assert.match((await breakdownReply(outsider, householdId, O, "EUR")).error?.message ?? "",
      /actor not member of household/, `${label}: breakdown`);
    const events = await eventsSnapshotReply(outsider, householdId);
    assert.equal(events.error?.code, "42501", `${label}: events snapshot ${JSON.stringify(events)}`);
    const members = await homeMembersReply(outsider, householdId);
    assert.equal(members.error?.code, "42501", `${label}: members ${JSON.stringify(members)}`);
    const groups = await splitGroupsReply(outsider, householdId, [E1.group]);
    assert.equal(groups.error?.code, "42501", `${label}: split groups ${JSON.stringify(groups)}`);
    assert.deepEqual(unwrap(await outsider.client.from("expense_split_groups").select("id").eq("id", E1.group)), []);
  }
  assert.deepEqual(unwrap(await S.client.rpc("households_get_former_space_balances_v1")), []);
  // A member cannot name an outsider as the counterparty either.
  assert.match((await settleAll(A, householdId, S, "both", { currency: "EUR" })).error?.message ?? "", /member not member of household/);
  assert.match((await breakdownReply(A, householdId, S, "EUR")).error?.message ?? "", /other member not in household/);
  // Settle all is a members-only path: the remaining owner settles with a former member through the pair-scoped v2 write.
  assert.match((await settleAll(O, householdId, B, "from_member", { owed: 300, currency: "EUR" })).error?.message ?? "",
    /member not member of household/);
  assert.match((await breakdownReply(O, householdId, B, "EUR")).error?.message ?? "", /other member not in household/);
  // Signed-out callers.
  const anonymous = { client: client() };
  for (const reply of [await eventsSnapshotReply(anonymous, householdId), await homeMembersReply(anonymous, householdId),
    await splitGroupsReply(anonymous, householdId, [E1.group])]) {
    assert(reply.error, `a signed-out call was answered: ${JSON.stringify(reply.data)}`);
  }
  assert.deepEqual(await counts(), before, "no refused call recorded a payment or a notice");

  // The former pair settles through the path the Mobile former-balances section uses.
  const mutationId = randomUUID();
  const [balance] = former;
  const paid = unwrap(await B.client.rpc("households_settle_amount_and_notify_v2", {
    p_household_id: householdId, p_member_user_id: O.id, p_mode: "both", p_amount_cents: 300, p_currency: "EUR",
    p_expected_snapshot_token: balance.snapshot_token, p_client_mutation_id: mutationId, p_settlement_note: null,
  }));
  assert.equal(paid.status, "applied");
  assert.deepEqual(unwrap(await B.client.rpc("households_get_former_space_balances_v1")), []);
  const ownerView = await eventsSnapshot(O, householdId);
  assert.deepEqual(ownerView.events.map(eventShape), [
    { payer: O.id, participant: B.id, actor: B.id, cents: 300, currency: "EUR", netting: true, note: null, mutation: mutationId },
  ]);
  assert.deepEqual((await eventsSnapshot(A, householdId)).events, [], "A was not part of that pair");
  assert.equal((await eventsSnapshotReply(B, householdId)).error?.code, "42501", "settling gave the former member no Space read");
  assert.equal((await calculation(A, householdId, O, "EUR")).net_cents, 300, "A's own debt is untouched");
});

test("space-settlements: the home member list shows exactly the Space's members with roles and display data", { timeout: 180_000 }, async () => {
  const [O, A, B, S] = await Promise.all([actor(), actor(), actor(), actor()]);
  // Display names saved the way Mobile's username sheet saves them.
  const rename = async (who, name) => {
    unwrap(await who.client.auth.updateUser({ data: { full_name: name, name } }));
    unwrap(await who.client.from("users").update({ full_name: name, updated_at: new Date().toISOString() }).eq("id", who.id));
  };
  await rename(O, "Ōtsuka Hana");
  await rename(A, "Ana María Núñez");
  const householdId = await space(O, [{ who: A, role: "admin" }, { who: B }], "Synthetic home members Space");
  const otherSpace = await space(S, [], "Synthetic stranger Space");
  const profile = async (who) => (await sqlJson(`select id, email, nullif(btrim(coalesce(full_name, '')), '') as full_name, avatar_url
    from public.users where id = ${literal(who.id)}`))[0];
  const expected = async (people) => (await Promise.all(people.map(async ([who, role]) => ({
    household_id: householdId, user_id: who.id, role, users: await profile(who),
  })))).sort((left, right) => left.user_id.localeCompare(right.user_id));
  const listed = async (viewer) => unwrap(await homeMembersReply(viewer, householdId))
    .map(({ household_id, user_id, role, users }) => ({ household_id, user_id, role, users }))
    .sort((left, right) => left.user_id.localeCompare(right.user_id));

  const everyone = await expected([[O, "owner"], [A, "admin"], [B, "member"]]);
  assert.deepEqual(everyone.find(({ user_id }) => user_id === O.id).users, { id: O.id, email: O.email, full_name: "Ōtsuka Hana", avatar_url: null });
  assert.equal(everyone.find(({ user_id }) => user_id === A.id).users.full_name, "Ana María Núñez");
  assert.equal(everyone.find(({ user_id }) => user_id === B.id).users.email, B.email);
  for (const viewer of [O, A, B]) {
    const rows = unwrap(await homeMembersReply(viewer, householdId));
    assert.deepEqual(await listed(viewer), everyone);
    for (const row of rows) assert(row.id && row.joined_at && row.created_at, "membership row fields the apps keep");
    const text = JSON.stringify(rows);
    assert(!text.includes(S.id) && !text.includes(S.email), "nothing about a non-member");
  }
  assert.deepEqual(unwrap(await homeMembersReply(S, otherSpace)).map(({ user_id }) => user_id), [S.id], "each Space lists only its own members");

  // A renamed member shows the new name; a removed member disappears and loses the read.
  await rename(B, "Βασιλική");
  assert.equal((await listed(A)).find(({ user_id }) => user_id === B.id).users.full_name, "Βασιλική");
  unwrap(await O.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", B.id).select("user_id"));
  const remaining = await expected([[O, "owner"], [A, "admin"]]);
  assert.deepEqual(await listed(O), remaining);
  assert.deepEqual(await listed(A), remaining);
  assert.equal((await homeMembersReply(B, householdId)).error?.code, "42501");

  // A non-member cannot read a member's profile row directly (20261221091000).
  assert.deepEqual(unwrap(await S.client.from("users").select("id,email,full_name").eq("id", O.id)), []);
});

test("space-settlements: home split groups return the stored splits of the requested Space only", { timeout: 180_000 }, async () => {
  const [O, A, B] = await Promise.all([actor(), actor(), actor()]);
  const householdId = await space(O, [{ who: A }, { who: B }], "Synthetic split groups Space");
  // O and B also share a second Space that A is not part of (a second Space needs Moneko Plus).
  await grantPlus(O.id);
  const elsewhere = await space(O, [{ who: B }], "Synthetic second Space");
  const E1 = await saveShared(O, householdId, "EUR", 9000, [[O, 3000], [A, 3000], [B, 3000]], { description: "Marché" });
  const E2 = await saveShared(A, householdId, "EUR", 4000, [[O, 1000], [A, 2000], [B, 1000]]);
  const U1 = await saveShared(O, householdId, "USD", 5000, [[O, 2500], [A, 2500], [B, 0]]);
  const foreign = await saveShared(O, elsewhere, "EUR", 700, [[O, 350], [B, 350]]);
  const foreignGroup = foreign.group;

  const shape = (group) => ({
    id: group.id, expense_id: group.expense_id, household_id: group.household_id, payer_user_id: group.payer_user_id,
    currency: group.currency, split_type: group.split_type, total: Number(group.total_amount_cents),
    lines: group.expense_split_lines.map(({ user_id, amount_cents, is_settled }) => ({ user_id, cents: Number(amount_cents), settled: is_settled }))
      .sort((left, right) => left.user_id.localeCompare(right.user_id)),
  });
  // save-expense stores equal amount shares as an "equal" split, so the type is the stored one.
  const expectedGroup = async (expense, payer, currency, total, shares) => ({
    id: expense.group, expense_id: expense.id, household_id: householdId, payer_user_id: payer.id, currency,
    split_type: (await storedGroup(expense.group)).split_type, total,
    lines: shares.map(([who, cents]) => ({ user_id: who.id, cents, settled: false })).sort((left, right) => left.user_id.localeCompare(right.user_id)),
  });
  const read = async (viewer, ids) => unwrap(await splitGroupsReply(viewer, householdId, ids)).map(shape);
  const wanted = [
    await expectedGroup(U1, O, "USD", 5000, [[O, 2500], [A, 2500], [B, 0]]),
    await expectedGroup(E2, A, "EUR", 4000, [[O, 1000], [A, 2000], [B, 1000]]),
    await expectedGroup(E1, O, "EUR", 9000, [[O, 3000], [A, 3000], [B, 3000]]),
  ];
  assert.deepEqual(wanted.map(({ split_type }) => split_type), ["amount", "amount", "equal"]);
  for (const viewer of [O, A, B]) {
    // Newest first, as the RPC orders them.
    assert.deepEqual(await read(viewer, [E1.group, E2.group, U1.group]), wanted);
  }
  for (const expense of [E1, E2, U1]) {
    const stored = await storedGroup(expense.group);
    const [returned] = unwrap(await splitGroupsReply(A, householdId, [expense.group]));
    assert.equal(returned.description ?? null, stored.description ?? null);
    assert.deepEqual(shape(returned).lines, stored.lines.map(({ user_id, cents, settled }) => ({ user_id, cents, settled })));
  }
  assert.deepEqual(unwrap(await splitGroupsReply(A, householdId, [])), []);
  // Ids of another Space, or unknown ids, are not returned through this Space.
  const strays = [randomUUID(), foreignGroup];
  assert.deepEqual(await read(O, [E1.group, ...strays]), [wanted[2]]);
  assert.deepEqual(await read(A, strays), []);
  assert.equal(unwrap(await splitGroupsReply(B, elsewhere, [foreignGroup])).length, 1, "the group is returned through its own Space");

  // A payment does not rewrite the splits; a deleted expense's split is no longer returned.
  assert.equal(unwrap(await settleAll(A, householdId, O, "to_member", { owe: 2000, currency: "EUR" })), 1);
  assert.deepEqual(await read(B, [E1.group, E2.group, U1.group]), wanted);
  const removal = await call(O, "delete-expense", { expenseId: U1.id });
  assert.equal(removal.status, 200, removal.text);
  assert.deepEqual(await read(A, [E1.group, E2.group, U1.group]), wanted.slice(1));
});

test("space-settlements: home split groups never show another member's private split to a member outside it", { timeout: 180_000 }, async () => {
  const [O, A, B] = await Promise.all([actor(), actor(), actor()]);
  const householdId = await space(O, [{ who: A }, { who: B }], "Synthetic private split Space");
  const secret = `Synthetic private ${randomUUID()}`;
  const P = await saveShared(O, householdId, "EUR", 777, [[O, 377], [A, 400], [B, 0]], { description: secret });
  // The owner makes the transaction private (settlement privacy, 20261212122000).
  unwrap(await O.client.from("expenses").update({ privacy_scope: "private" }).eq("id", P.id).select("id"));
  assert.deepEqual(unwrap(await B.client.from("expenses").select("id").eq("id", P.id)), [], "B cannot see the private row");

  // The privacy-filtered snapshot the home screen also reads leaves B out of it.
  const snapshot = unwrap(await B.client.rpc("households_get_split_groups_snapshot_v1", { p_household_id: householdId }));
  assert.deepEqual(snapshot.splits.map(({ id }) => id), [], "B owes nothing on the private transaction");

  const home = await splitGroupsReply(B, householdId, [P.group]);
  const direct = await B.client.from("expense_split_groups").select("id,total_amount_cents,description").eq("id", P.group);
  console.log("space-settlements: private split read by a member outside it:",
    JSON.stringify({ rpc: home.data ?? home.error, table: direct.data ?? direct.error }));
  assert.deepEqual(unwrap(home), [],
    "get_household_home_split_groups_v1 returns another member's private split (total and description) to a member who owes nothing on it");
});
