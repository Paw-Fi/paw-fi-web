import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, grantPlus, ok, refused, sharedSpace, sql, sqlJson, literal, unwrap } from "./edge-http.mjs";

const anchor = "2026-10-04";
const entry = (overrides = {}) => ({
  amount: 12.34, category: "groceries", currency: "EUR", date: anchor,
  accountId: null, categoryAlreadyResolved: true, idempotencyKey: randomUUID(), ...overrides,
});

async function recurringTemplate(owner, overrides = {}) {
  const { data } = await ok(owner, "save-expense", entry({
    isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor },
    ...overrides,
  }));
  assert.equal(data.is_recurring, true);
  return data;
}

const walletBalance = async (owner, walletId) => {
  const { data } = await ok(owner, "list-wallets", { currency: "EUR" });
  return data.find((wallet) => wallet.id === walletId)?.current_balance_cents;
};

test("contracts: recurring-read validates input, scopes reads to the owner and filters by currency", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const template = await recurringTemplate(owner);

  for (const body of [
    { operation: "unknown" },
    { operation: "getSeries" },
    { operation: "getOccurrence", occurrenceId: "not-a-uuid" },
    { operation: "listSeries", limit: 101 },
    { operation: "listSeries", currencies: [] },
    { operation: "listSeries", currencies: ["EURO"] },
    { operation: "listSeries", afterId: randomUUID() },
  ]) {
    const reply = await refused(owner, "recurring-read", body, 400);
    assert.equal(reply.code, "VALIDATION_ERROR", JSON.stringify(body));
  }
  assert.equal((await refused(null, "recurring-read", { operation: "badge" }, 401)).code, "UNAUTHORIZED");
  assert.equal((await call(owner, "recurring-read", undefined, { method: "GET" })).status, 405);

  const list = async (caller, currencies) =>
    (await ok(caller, "recurring-read", { operation: "listSeries", currencies, reminderHistoryVersion: 1 })).data;
  const eur = await list(owner, ["EUR"]);
  assert.deepEqual(eur.items.map(({ id }) => id), [template.id]);
  assert.equal(eur.items[0].currency, "EUR");
  assert.equal(Number(eur.items[0].amount_cents), 1234);
  assert.deepEqual((await list(owner, ["USD"])).items, []);
  assert.deepEqual((await list(other, ["EUR"])).items, [], "another user's series must not be listed");

  const detail = (await ok(owner, "recurring-read", { operation: "getSeries", recurringId: template.id })).data;
  assert.equal(detail.id, template.id);
  assert.equal(detail.currency, "EUR");
  const foreign = await call(other, "recurring-read", { operation: "getSeries", recurringId: template.id });
  assert(foreign.status === 403 || foreign.status === 404, `foreign detail returned ${foreign.status}`);
  assert.equal(foreign.body.success, false);
  assert.equal(JSON.stringify(foreign.body).includes(String(template.amount_cents)), false);

  // Three monthly slots are due on or before today's date (2026-12-15).
  const badge = (await ok(owner, "recurring-read", { operation: "badge", currencies: ["EUR"] })).data;
  assert.equal(badge, true);
  assert.equal((await ok(other, "recurring-read", { operation: "badge", currencies: ["EUR"] })).data, false);
});

test("contracts: recurring-lifecycle stop is owner-only, idempotent, and keeps only already-due slots", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const template = await recurringTemplate(owner);
  const projectedDates = async () => unwrap(await owner.client.rpc("pocket_period_rows_v1", {
    p_user_id: owner.id, p_scope: "personal", p_household_id: null,
    p_range_start: anchor, p_range_end: "2027-03-31", p_currencies: ["EUR"], p_include_projected: true,
  })).filter(({ recurring_id }) => recurring_id === template.id).map(({ row_date }) => row_date).sort();
  assert.deepEqual(await projectedDates(),
    ["2026-10-04", "2026-11-04", "2026-12-04", "2027-01-04", "2027-02-04", "2027-03-04"]);

  assert.equal((await refused(owner, "recurring-lifecycle", { operation: "stop" }, 400)).code, "VALIDATION_ERROR");
  assert.equal((await refused(owner, "recurring-lifecycle", { operation: "explode", recurringId: template.id }, 400)).code,
    "VALIDATION_ERROR");
  assert.equal((await refused(null, "recurring-lifecycle", { operation: "stop", recurringId: template.id }, 401)).code,
    "UNAUTHORIZED");
  assert.equal((await refused(other, "recurring-lifecycle", { operation: "stop", recurringId: template.id }, 403)).code,
    "OCCURRENCE_UNAUTHORIZED");
  const [{ recurrence_rule: untouched }] = await sqlJson(`select recurrence_rule from public.expenses where id = ${literal(template.id)}`);
  assert.equal(untouched.stopped_at, undefined, "a refused stop must not change the series");

  const stopped = (await ok(owner, "recurring-lifecycle", { operation: "stop", recurringId: template.id })).data;
  assert.equal(stopped.stopped, true);
  // Slots already due on 2026-12-15 stay available to record; later ones end.
  assert.equal(stopped.recurrence_rule.end_date, "2026-12-04");
  assert(stopped.recurrence_rule.stopped_at);
  const replay = (await ok(owner, "recurring-lifecycle", { operation: "stop", recurringId: template.id })).data;
  assert.deepEqual(replay.recurrence_rule, stopped.recurrence_rule, "replay keeps the first stop");
  assert.deepEqual(await projectedDates(), ["2026-10-04", "2026-11-04", "2026-12-04"]);
});

test("regression: delete-recurring-template refuses foreign and historical series, then deletes an unused one once", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic recurring wallet", currency: "EUR", openingBalanceCents: 5000,
  })).data;
  const used = await recurringTemplate(owner, { accountId: wallet.id });
  // Slots that are already due count as history, so the unused series starts later.
  const unused = await recurringTemplate(owner, {
    amount: 3, category: "dining", date: "2027-02-04",
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: "2027-02-04" },
  });

  assert.equal((await refused(owner, "delete-recurring-template", { recurringId: "x" }, 400)).code, "VALIDATION_ERROR");
  assert.equal((await refused(null, "delete-recurring-template", { recurringId: unused.id }, 401)).code, "UNAUTHORIZED");
  assert.equal((await refused(other, "delete-recurring-template", { recurringId: unused.id }, 403)).code, "UNAUTHORIZED");

  const confirmation = {
    recurringId: used.id, scheduledOccurrenceDate: anchor, paidDate: anchor, amount: 12.34,
    accountId: wallet.id, clientRecordId: randomUUID(), idempotencyKey: randomUUID(),
  };
  await ok(owner, "confirm-recurring-occurrence", confirmation);
  assert.equal(await walletBalance(owner, wallet.id), 3766);
  const historical = await refused(owner, "delete-recurring-template", { recurringId: used.id }, 403);
  assert.equal(historical.code, "RECURRING_HAS_HISTORY");
  assert.deepEqual(unwrap(await owner.client.from("expenses").select("id,deleted_at")
    .in("id", [used.id, confirmation.clientRecordId]).order("id")).map(({ deleted_at }) => deleted_at), [null, null]);
  assert.equal(await walletBalance(owner, wallet.id), 3766, "a refused delete keeps the paid occurrence");

  const deleted = await ok(owner, "delete-recurring-template", { recurringId: unused.id });
  assert.deepEqual(deleted, { success: true, deleted: true, deletedOccurrenceTransactionCount: 0 });
  assert.equal((await refused(owner, "delete-recurring-template", { recurringId: unused.id }, 404)).code, "NOT_FOUND");
  const listed = (await ok(owner, "recurring-read", { operation: "listSeries", currencies: ["EUR"] })).data.items;
  assert.deepEqual(listed.map(({ id }) => id), [used.id]);
});

test("regression: update-wallet-balance moves only the opening balance and respects ownership and bank links", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const other = await actor();
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic cash", currency: "EUR", openingBalanceCents: 10_000,
  })).data;
  const expense = (await ok(owner, "save-expense", entry({ accountId: wallet.id }))).data;
  assert.equal(await walletBalance(owner, wallet.id), 8766);

  assert.equal((await refused(owner, "update-wallet-balance", { accountId: "nope", targetBalanceCents: 1 }, 400)).code,
    "VALIDATION_ERROR");
  assert.equal((await refused(owner, "update-wallet-balance", { accountId: wallet.id, targetBalanceCents: "abc" }, 400)).code,
    "VALIDATION_ERROR");
  assert.equal((await refused(null, "update-wallet-balance", { accountId: wallet.id, targetBalanceCents: 1 }, 401)).code,
    "UNAUTHORIZED");
  assert.equal((await refused(other, "update-wallet-balance", { accountId: wallet.id, targetBalanceCents: 1 }, 403)).code,
    "UNAUTHORIZED");
  assert.equal((await refused(owner, "update-wallet-balance", { accountId: randomUUID(), targetBalanceCents: 1 }, 404)).code,
    "NOT_FOUND");

  const adjusted = await ok(owner, "update-wallet-balance", { accountId: wallet.id, targetBalanceCents: 20_000, note: " cash count " });
  assert.deepEqual(adjusted.meta, {
    previous_balance_cents: 8766, target_balance_cents: 20_000, opening_balance_delta_cents: 11_234, note: "cash count",
  });
  assert.equal(Number(adjusted.data.opening_balance_cents), 21_234);
  assert.equal(await walletBalance(owner, wallet.id), 20_000);
  const [row] = unwrap(await owner.client.from("expenses").select("amount_cents,account_id,deleted_at").eq("id", expense.id));
  assert.deepEqual(row, { amount_cents: 1234, account_id: wallet.id, deleted_at: null }, "transactions are never rewritten");
  // A negative target is a valid overdraft.
  await ok(owner, "update-wallet-balance", { accountId: wallet.id, targetBalanceCents: -50 });
  assert.equal(await walletBalance(owner, wallet.id), -50);

  // Bank-linked balances belong to the bank sync.
  const bankAccountId = randomUUID();
  const connectionId = randomUUID();
  await sql(`
    insert into public.bank_connections (id, user_id, plaid_item_id, status)
    values (${literal(connectionId)}, ${literal(owner.id)}, ${literal(`item-${connectionId}`)}, 'active');
    insert into public.bank_accounts (id, user_id, bank_connection_id, plaid_account_id, name, currency)
    values (${literal(bankAccountId)}, ${literal(owner.id)}, ${literal(connectionId)}, ${literal(`acct-${bankAccountId}`)}, 'Synthetic bank', 'EUR');
    update public.accounts set linked_bank_account_id = ${literal(bankAccountId)} where id = ${literal(wallet.id)};
  `);
  assert.equal((await refused(owner, "update-wallet-balance", { accountId: wallet.id, targetBalanceCents: 1 }, 409)).code,
    "BANK_LINKED_BALANCE_MANAGED");
});

test("contracts: a Space member may correct a shared wallet; a removed member may not", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic shared cash", currency: "EUR", openingBalanceCents: 1000, householdId,
  })).data;
  await ok(member, "update-wallet-balance", { accountId: wallet.id, targetBalanceCents: 2500 });
  const [{ opening_balance_cents: opening }] = await sqlJson(
    `select opening_balance_cents from public.accounts where id = ${literal(wallet.id)}`);
  assert.equal(Number(opening), 2500);
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  assert.equal((await refused(member, "update-wallet-balance", { accountId: wallet.id, targetBalanceCents: 1 }, 403)).code,
    "UNAUTHORIZED");
});

test("contracts: wallet capture can be disabled by anyone but enabled only with Plus", { timeout: 120_000 }, async () => {
  const user = await actor();
  const read = async () => unwrap(await user.client.from("user_contacts").select("wallet_capture_enabled").eq("user_id", user.id));
  assert.equal((await refused(user, "update-wallet-capture-setting", { enabled: "yes" }, 400)).error, "'enabled' must be a boolean");
  assert.equal((await call(null, "update-wallet-capture-setting", { enabled: false })).status, 401);
  const free = await refused(user, "update-wallet-capture-setting", { enabled: true }, 403);
  assert.equal(free.code, "SUBSCRIPTION_REQUIRED");
  assert.deepEqual(await read(), [], "a refused enable writes nothing");

  const disabled = await ok(user, "update-wallet-capture-setting", { enabled: false });
  assert.deepEqual({ ok: disabled.ok, enabled: disabled.enabled }, { ok: true, enabled: false });
  assert.deepEqual(await read(), [{ wallet_capture_enabled: false }]);

  // A user cannot grant themselves an entitlement through the API.
  const forged = await user.client.from("subscriptions").insert({
    user_id: user.id, plan: "plus", status: "active", billing_interval: "monthly", payment_interval: "monthly",
    current_period_end: new Date(Date.now() + 86_400_000).toISOString(),
  });
  assert(forged.error, "direct subscription insert must be refused");
  assert.equal((await refused(user, "update-wallet-capture-setting", { enabled: true }, 403)).code, "SUBSCRIPTION_REQUIRED");

  await grantPlus(user.id);
  const enabled = await ok(user, "update-wallet-capture-setting", { enabled: true });
  assert.equal(enabled.contactId, disabled.contactId, "the same contact row is updated");
  assert.deepEqual(await read(), [{ wallet_capture_enabled: true }]);
  await sql(`update public.subscriptions set status = 'canceled' where user_id = ${literal(user.id)}`);
  assert.equal((await refused(user, "update-wallet-capture-setting", { enabled: true }, 403)).code, "SUBSCRIPTION_REQUIRED");
  await ok(user, "update-wallet-capture-setting", { enabled: false });
  assert.deepEqual(await read(), [{ wallet_capture_enabled: false }]);
});

