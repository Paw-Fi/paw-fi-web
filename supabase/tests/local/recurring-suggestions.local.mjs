import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { client } from "./actors.mjs";
import { overlapWrites } from "./contention.mjs";
import { actor, call, ok, refused, sharedSpace, unwrap } from "./edge-http.mjs";

// Suggested recurring series against the disposable stack: the requests both
// apps send, with real sessions, grants and row security. Detection is tested
// in supabase/functions/_tests/recurring_suggestions_test.ts, the stored rows
// in tests/recurring-suggestions-postgres.test.mjs, races of more than one
// kind in tests/recurring-suggestions-concurrency.postgres.test.mjs.
// Edge endpoints exercised (register in backend-inventory.mjs):
// "recurring-read", "recurring-lifecycle", "save-wallet", "list-wallets",
// "save-expense", "list-recurring-occurrences", "unconfirm-recurring-occurrence",
// "delete-recurring-template", "households-create-invite",
// "households-accept-invite" (via sharedSpace).

const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
/** Monthly dates, the latest three days ago. Owners without a timezone are in UTC. */
const month = (count) => {
  const latest = new Date(Date.now() - 3 * DAY);
  const last = new Date(Date.UTC(latest.getUTCFullYear(), latest.getUTCMonth() + count + 1, 0)).getUTCDate();
  return isoDay(Date.UTC(latest.getUTCFullYear(), latest.getUTCMonth() + count, Math.min(latest.getUTCDate(), last)));
};

async function pay(owner, count, overrides = {}) {
  const ids = [];
  for (let index = 1 - count; index <= 0; index += 1) {
    const { data } = await ok(owner, "save-expense", {
      amount: 15.99, category: "subscriptions", currency: "EUR", accountId: null, categoryAlreadyResolved: true,
      merchant: "Synthetic Films", date: month(index), idempotencyKey: randomUUID(), ...overrides,
    });
    ids.push(data.id);
  }
  return ids;
}
const suggestions = async (caller, householdId) =>
  (await ok(caller, "recurring-read", { operation: "listSuggestions", ...(householdId && { householdId }) })).data.items;
const answer = (operation, transactionIds, householdId) => ({
  operation, transactionIds, ...(householdId && { householdId }), idempotencyKey: `suggestion:${transactionIds[0]}`,
});
const rows = async (owner, ids) => unwrap(await owner.client.from("expenses")
  .select("id,date,amount_cents,currency,category,merchant,account_id,household_id,parent_recurring_id,recurring_confirmation_source")
  .in("id", ids).is("deleted_at", null).order("date"));
const unlinked = (list) => list.map(({ parent_recurring_id: _series, recurring_confirmation_source: _source, ...row }) => row);
const balance = async (owner, walletId) =>
  (await ok(owner, "list-wallets", { currency: "EUR" })).data.find(({ id }) => id === walletId).current_balance_cents;
const allSeries = async (caller, householdId) => (await ok(caller, "recurring-read",
  { operation: "listSeries", reminderHistoryVersion: 1, ...(householdId && { householdId }) })).data.items;

test("regression: two devices accept one suggestion at once: one series of the payments as they were, taken back by deleting it", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const phone = { ...owner, client: client() };
  unwrap(await phone.client.auth.signInWithPassword(owner));
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic wallet", currency: "EUR", openingBalanceCents: 50_000 })).data.id;
  const ids = await pay(owner, 5, { accountId: wallet });
  const before = await rows(owner, ids);
  const balanceBefore = await balance(owner, wallet);

  const [card, ...others] = await suggestions(phone);
  assert.deepEqual(others, []);
  assert.deepEqual([card.transaction_ids, card.merchant, card.amount_cents, card.currency, card.frequency, card.interval, card.next_date],
    [ids, "Synthetic Films", 1599, "EUR", "monthly", 1, month(1)]);

  const accept = answer("acceptSuggestion", card.transaction_ids);
  const replies = await overlapWrites("select id from public.expenses where id = :'fixture_id' for update;", ids[2],
    [owner, phone].map((device) => () => ok(device, "recurring-lifecycle", accept)));
  assert.deepEqual(replies.map(({ data }) => data.status).sort(), ["accepted", "already_accepted"]);
  const [series, ...more] = await allSeries(owner);
  assert.deepEqual(more, []);
  assert(replies.every(({ data }) => data.recurring_id === series.id));
  assert.deepEqual([series.has_history, series.can_delete, series.next_occurrence_date], [true, true, month(1)]);

  const linked = await rows(phone, ids);
  assert.deepEqual(unlinked(linked), unlinked(before));
  assert(linked.every((row) => row.parent_recurring_id === series.id && row.recurring_confirmation_source === "linked"));
  assert.equal(await balance(phone, wallet), balanceBefore);
  assert.deepEqual(await suggestions(phone), []);
  const { data: { items } } = await ok(phone, "list-recurring-occurrences",
    { recurringId: series.id, limit: 100, reminderHistoryVersion: 1 });
  assert.deepEqual(items.filter(({ status }) => status === "confirmed").map((item) => item.actual_transaction_id).sort(), [...ids].sort());
  assert.deepEqual(items.filter(({ status, scheduled_occurrence_date }) => status === "pending" && scheduled_occurrence_date <= month(0)), []);

  // Undo of one payment detaches it; deleting the series detaches the others.
  await ok(owner, "unconfirm-recurring-occurrence", { recurringId: series.id, scheduledOccurrenceDate: month(-4) });
  assert.deepEqual((await rows(owner, ids)).map((row) => row.parent_recurring_id), [null, ...Array(4).fill(series.id)]);
  await ok(phone, "delete-recurring-template", { recurringId: series.id });
  assert.deepEqual(await rows(owner, ids), before);
  assert.equal(await balance(owner, wallet), balanceBefore);
  assert.deepEqual([await allSeries(owner), await suggestions(owner)], [[], []]);
});

test("contracts: a dismissal holds on every device, and nobody sees or answers another user's suggestions", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const space = await sharedSpace(owner, [member]);
  const personal = await pay(owner, 3);
  const shared = await pay(owner, 3, { merchant: "Synthetic Fibre", householdId: space });

  assert.deepEqual((await suggestions(owner)).map((item) => item.transaction_ids), [personal]);
  assert.deepEqual((await suggestions(owner, space)).map((item) => item.transaction_ids), [shared]);
  assert.deepEqual([await suggestions(member), await suggestions(member, space)], [[], []]);
  for (const [ids, household] of [[personal], [shared, space]]) {
    const { code } = await refused(member, "recurring-lifecycle", answer("acceptSuggestion", ids, household), 400);
    assert.equal(code, "OCCURRENCE_SUGGESTION_UNAVAILABLE");
    await ok(member, "recurring-lifecycle", answer("dismissSuggestion", ids, household));
  }
  assert.equal((await suggestions(owner)).length, 1, "another user's dismissal changes nothing");

  await ok(owner, "recurring-lifecycle", answer("dismissSuggestion", personal));
  await ok(owner, "recurring-lifecycle", answer("dismissSuggestion", personal));
  await pay(owner, 1, { date: isoDay(Date.now()) });
  const phone = { ...owner, client: client() };
  unwrap(await phone.client.auth.signInWithPassword(owner));
  assert.deepEqual(await suggestions(phone), []);
  assert.equal((await refused(phone, "recurring-lifecycle", answer("acceptSuggestion", personal), 400)).code,
    "OCCURRENCE_SUGGESTION_UNAVAILABLE");

  // Only the Edge Functions reach the table and its functions.
  for (const attempt of [
    owner.client.from("recurring_suggestion_dismissals").select("*"),
    owner.client.from("recurring_suggestion_dismissals").delete().eq("user_id", owner.id),
    owner.client.rpc("list_recurring_suggestion_evidence_v1", { p_actor_user_id: owner.id }),
    owner.client.rpc("accept_recurring_suggestion_v1",
      { p_actor_user_id: owner.id, p_household_id: null, p_transaction_ids: personal, p_plan: null }),
    owner.client.rpc("dismiss_recurring_suggestion_v1",
      { p_actor_user_id: owner.id, p_household_id: null, p_transaction_ids: personal }),
    owner.client.rpc("bank_payments_in_own_series_v1", { p_user_id: owner.id, p_provider_transaction_ids: ["x"] }),
  ]) assert((await attempt).error);
  assert.equal((await call(null, "recurring-lifecycle", answer("dismissSuggestion", personal))).status, 401);

  // Accepted in the Space: the member sees the series. Removed, they see nothing.
  await ok(owner, "recurring-lifecycle", answer("acceptSuggestion", shared, space));
  assert.deepEqual((await allSeries(member, space)).map((series) => series.merchant), ["Synthetic Fibre"]);
  unwrap(await owner.client.from("household_members").delete().eq("household_id", space).eq("user_id", member.id));
  const removed = await call(member, "recurring-read", { operation: "listSuggestions", householdId: space });
  assert([400, 403].includes(removed.status), `${removed.status} ${removed.text}`);
});
