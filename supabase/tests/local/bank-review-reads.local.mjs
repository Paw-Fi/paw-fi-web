import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { client } from "./actors.mjs";
import { actor, call, grantPlus, literal, ok, sharedSpace, sqlJson } from "./edge-http.mjs";
import { account, plaidErrors, startPlaidStub, txn } from "./plaid-stub.mjs";

// The bank-sync review reads of Mobile (core/plaid/widgets/plaid_sync_review_page.dart
// and core/navigation/main_menu_screen.dart), with the exact parameters it sends:
// get_plaid_sync_review_transactions_v3, get_plaid_transfer_suggestions_v1,
// get_mobile_bank_connection_sync_snapshot, get_latest_bank_connection_sync_at.
// Desktop calls none of them. Bank rows are created the way
// bank-sync-journeys.local.mjs creates them: real Plaid Edge Functions against
// the deterministic stub in plaid-stub.mjs. Expected rows are written out by
// hand from the fixtures.
// Edge endpoints exercised (register in backend-inventory.mjs):
// "plaid-create-link-token", "plaid-exchange-public-token", "bank-sync-processor",
// "plaid-sync-transactions", "plaid-webhook", "plaid-item-control".
// Review resolution uses the page's own RPCs: set_transaction_analytics_override_group_v1.

const internal = () => ({ headers: { "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET } });
let stub;
before(async () => { stub = await startPlaidStub(); });
after(async () => { await stub?.close(); });

const day = (value) => `2026-11-${String(value).padStart(2, "0")}`;
const groceries = { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_GROCERIES", merchant: "Synthetic Market" };
const transferOut = { primary: "TRANSFER_OUT", detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER" };
const transferIn = { primary: "TRANSFER_IN", detailed: "TRANSFER_IN_ACCOUNT_TRANSFER" };
const spend = (id, accountId, amount, date, extra = {}) => txn({ id, accountId, amount, date, ...extra });

// A Plaid item; `second` adds a credit card ("card") or a savings account ("savings").
function bankItem({ second = "card" } = {}) {
  const tag = randomUUID().slice(0, 8);
  const mask = () => String(randomInt(1000, 9999));
  const accounts = [account({ id: `${tag}-chk`, name: "Synthetic checking", current: 1500, mask: mask() })];
  if (second === "card") {
    accounts.push(account({ id: `${tag}-card`, name: "Synthetic card", type: "credit", subtype: "credit card",
      current: 320, available: null, limit: 2000, mask: mask() }));
  } else if (second === "savings") {
    accounts.push(account({ id: `${tag}-sav`, name: "Synthetic savings", subtype: "savings", current: 5000, mask: mask() }));
  }
  const item = stub.item({ accounts, institutionId: `ins_${tag}` });
  return { item, chk: accounts[0].account_id, other: accounts[1]?.account_id };
}

async function linkNonce(user) {
  const link = await ok(user, "plaid-create-link-token", { platform: "ios", countryCode: "US" });
  assert(link.linkCompletionNonce);
  return link.linkCompletionNonce;
}
const exchangeBody = (item, nonce) => ({
  publicToken: item.publicToken, linkCompletionNonce: nonce, countryCode: "US",
  institutionId: item.institutionId, institutionName: "Synthetic Bank",
  selectedAccounts: item.accounts.map(({ account_id: id }) => ({ id })),
});
async function connect(user, item) {
  const reply = await ok(user, "plaid-exchange-public-token", exchangeBody(item, await linkNonce(user)));
  assert.equal(reply.success, true);
  assert.equal(reply.initialSyncQueued, true);
  await drainJobs(reply.connectionId);
  return reply.connectionId;
}
async function drainJobs(connectionId) {
  for (let round = 0; round < 8; round += 1) {
    const [{ queued }] = await sqlJson(`select count(*)::int as queued from public.bank_sync_jobs
      where bank_connection_id = ${literal(connectionId)}
        and (status = 'processing' or (status = 'pending' and (next_attempt_at is null or next_attempt_at <= now())))`);
    if (queued === 0) return;
    await ok(null, "bank-sync-processor", {}, internal());
  }
  assert.fail(`sync jobs for ${connectionId} did not drain`);
}
async function syncSummary(connectionId) {
  const reply = await call(null, "plaid-sync-transactions", { connectionId }, internal());
  assert.equal(reply.status, 200, reply.text);
  return reply.body.connections[0];
}
async function deliverUpdate(item) {
  const signed = stub.webhook({
    webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: item.itemId,
    initial_update_complete: true, historical_update_complete: true, environment: "sandbox",
  });
  const reply = await call(null, "plaid-webhook", signed.body, { headers: signed.headers });
  assert.equal(reply.status, 200, reply.text);
}

// Bank account ids keyed by Plaid account id (the app gets them from its bank account list).
const accountIds = async (connectionId) => Object.fromEntries((await sqlJson(`select id, provider_account_id
  from public.bank_accounts where bank_connection_id = ${literal(connectionId)}`)).map(({ id, provider_account_id: p }) => [p, id]));
// Expense ids keyed by Plaid transaction id, plus review state, read back from the table.
const plaidRows = async (userId) => Object.fromEntries((await sqlJson(`select id, provider_transaction_id as txn,
  deleted_at is not null as deleted, classification_review_state as state, classification_review_reason as reason
  from public.expenses where user_id = ${literal(userId)} and provider = 'plaid'`)).map((row) => [row.txn, row]));
const connectionRow = async (id) => (await sqlJson(`select status, item_status, relink_state,
  floor(extract(epoch from last_successful_sync_at) * 1000)::bigint as last_success,
  floor(extract(epoch from last_synced_at) * 1000)::bigint as last_synced
  from public.bank_connections where id = ${literal(id)}`))[0];

// The review page's calls, parameter for parameter.
const reviewPage = (user, connectionId, bankAccountIds, { cursor = null, limit = 200, householdId = null, userId = user.id } = {}) =>
  user.client.rpc("get_plaid_sync_review_transactions_v3", {
    p_user_id: userId, p_bank_connection_id: connectionId, p_bank_account_ids: bankAccountIds,
    p_household_id: householdId, p_cursor_review_priority: cursor?.review_priority ?? null,
    p_cursor_date: cursor?.date ?? null, p_cursor_created_at: cursor?.created_at ?? null,
    p_cursor_id: cursor?.id ?? null, p_limit: limit,
  });
const transferSuggestions = (user, connectionId, bankAccountIds, { householdId = null, userId = user.id } = {}) =>
  user.client.rpc("get_plaid_transfer_suggestions_v1", {
    p_user_id: userId, p_bank_connection_id: connectionId, p_bank_account_ids: bankAccountIds, p_household_id: householdId,
  });
// The review page resolves a row needing review with the group RPC, any other row with the single one.
const classify = (user, expenseId, analyticsClass, { group = false, userId = user.id } = {}) =>
  user.client.rpc(group ? "set_transaction_analytics_override_group_v1" : "set_transaction_analytics_override_v1", {
    p_user_id: userId, p_expense_id: expenseId, p_analytics_class: analyticsClass,
  });
const syncSnapshot = (user, connectionId) =>
  user.client.rpc("get_mobile_bank_connection_sync_snapshot", { p_connection_id: connectionId });
const latestSync = (user) => user.client.rpc("get_latest_bank_connection_sync_at");

async function data(request) {
  const { data: value, error } = await request;
  assert.ifError(error);
  return value;
}
async function refusedRpc(request, code) {
  const { data: value, error } = await request;
  assert(error, `expected an error, got ${JSON.stringify(value)}`);
  if (code) assert.equal(error.code, code, JSON.stringify(error));
}
const ms = (value) => (value === null ? null : Date.parse(value));
const sortedIds = (values) => [...values].sort();

// Every field the review page reads (ExpenseEntry.fromJson and _parseSyncedTransactionRows).
const reviewFields = ["id", "user_id", "contact_id", "household_id", "date", "amount_cents", "currency", "category", "created_at",
  "updated_at", "raw_text", "merchant", "bank_account_id", "account_id", "type", "provider_pending", "analytics_is_final",
  "is_recurring", "recurrence_rule", "analytics_class", "classification_source", "classification_review_state",
  "classification_review_reason", "provider_pfc_confidence", "merchant_id", "merchant_logo_url", "category_icon_key"];

test("bank-review: the review list holds every imported row of the chosen accounts, rows needing review first, and pages without gaps", { timeout: 180_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, other: card } = bankItem({ second: "card" });
  item.page({ added: [
    spend("r1", chk, 25, day(3), groceries),
    spend("r2", chk, 18, day(4), { ...groceries, confidence: "LOW" }),
    spend("r3", card, 9, day(5), { primary: "OTHER", detailed: "OTHER_OTHER" }),
    spend("r4", chk, 12.34, day(6), { pending: true }),
    spend("r5", chk, -2000, day(1), { primary: "INCOME", detailed: "INCOME_WAGES", name: "Synthetic payroll" }),
  ] });
  const connectionId = await connect(owner, item);
  const banks = await accountIds(connectionId);
  const all = [banks[chk], banks[card]];
  const rows = await plaidRows(owner.id);
  const id = (txnId) => rows[txnId].id;

  const full = await data(reviewPage(owner, connectionId, all));
  assert.deepEqual(full.items.map((row) => row.id), ["r3", "r2", "r4", "r1", "r5"].map(id),
    "needs-review rows first, then newest first");
  assert.deepEqual([full.has_more, full.next_cursor, full.unresolved_count], [false, null, 2]);
  assert.deepEqual(full.items.map(({ classification_review_state: state, classification_review_reason: reason }) => [state, reason]), [
    ["needs_review", "unknown_provider_intent"], ["needs_review", "low_provider_confidence"],
    ["not_required", null], ["not_required", null], ["not_required", null],
  ]);
  for (const row of full.items) {
    for (const key of reviewFields) assert(Object.hasOwn(row, key), `review item lacks ${key}`);
  }
  const byId = Object.fromEntries(full.items.map((row) => [row.id, row]));
  const shape = (row) => [row.amount_cents, row.currency, row.type, row.date, row.provider_pending, row.analytics_is_final,
    row.bank_account_id, row.account_id, row.household_id, row.user_id];
  assert.deepEqual(shape(byId[id("r1")]), [2500, "USD", "expense", day(3), false, true, banks[chk], null, null, owner.id]);
  assert.equal(byId[id("r1")].merchant, "Synthetic Market");
  assert.deepEqual(shape(byId[id("r3")]), [900, "USD", "expense", day(5), false, true, banks[card], null, null, owner.id]);
  assert.deepEqual(shape(byId[id("r4")]), [1234, "USD", "expense", day(6), true, false, banks[chk], null, null, owner.id]);
  assert.deepEqual(shape(byId[id("r5")]), [200000, "USD", "income", day(1), false, true, banks[chk], null, null, owner.id]);

  // Account scope: only the checking account's rows and its unresolved count.
  const checking = await data(reviewPage(owner, connectionId, [banks[chk]]));
  assert.deepEqual([checking.items.map((row) => row.id), checking.unresolved_count], [["r2", "r4", "r1", "r5"].map(id), 1]);
  assert.deepEqual(await data(reviewPage(owner, connectionId, [])),
    { items: [], has_more: false, next_cursor: null, unresolved_count: 0 });

  // Paging by two, as "load more" does with next_cursor.
  const pages = [];
  let cursor = null;
  do {
    const page = await data(reviewPage(owner, connectionId, all, { cursor, limit: 2 }));
    pages.push(page.items.map((row) => row.id));
    assert.equal(page.unresolved_count, 2);
    if (page.has_more) {
      assert.notDeepEqual(page.next_cursor, cursor, "pagination advances");
      assert.equal(page.next_cursor.id, page.items.at(-1).id);
    }
    cursor = page.has_more ? page.next_cursor : null;
  } while (cursor);
  assert.deepEqual(pages, [["r3", "r2"].map(id), ["r4", "r1"].map(id), ["r5"].map(id)]);

  // The user resolves r2 as a purchase (the review page's call for a row needing review): it leaves the group.
  const resolvedIds = (await data(classify(owner, id("r2"), "consumer_spend", { group: true }))).updated_ids;
  assert.deepEqual(resolvedIds, [id("r2")]);
  const resolved = await data(reviewPage(owner, connectionId, all));
  assert.deepEqual(resolved.items.map((row) => row.id), ["r3", "r4", "r2", "r1", "r5"].map(id));
  assert.equal(resolved.unresolved_count, 1);
  const r2 = resolved.items.find((row) => row.id === id("r2"));
  assert.deepEqual([r2.analytics_class, r2.classification_source, r2.classification_review_state, r2.classification_review_reason],
    ["consumer_spend", "user_override", "user_override", null]);
  // Another user cannot resolve the owner's rows.
  const stranger = await actor();
  await refusedRpc(classify(stranger, id("r3"), "consumer_spend", { group: true, userId: owner.id }), "42501");
  assert.equal((await data(reviewPage(owner, connectionId, all))).unresolved_count, 1);
});

test("bank-review: a pending charge keeps its review row when it posts, removals leave the list, and the snapshot follows the sync", { timeout: 180_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem({ second: null });
  item.page({ added: [spend("p1", chk, 12.34, day(5), { ...groceries, pending: true }), spend("p2", chk, 7, day(7), groceries)] });
  const connectionId = await connect(owner, item);
  const banks = [(await accountIds(connectionId))[chk]];
  const before = await plaidRows(owner.id);
  const firstSync = await connectionRow(connectionId);
  assert(firstSync.last_success, "the initial import is a successful sync");

  let list = await data(reviewPage(owner, connectionId, banks));
  assert.deepEqual(list.items.map(({ id, provider_pending: pending, analytics_is_final: final, amount_cents: cents }) =>
    [id, pending, final, cents]), [[before.p2.id, false, true, 700], [before.p1.id, true, false, 1234]]);

  item.page({ added: [spend("p1-posted", chk, 12.5, day(5), { ...groceries, pendingId: "p1" })], removed: ["p1", "p2"] });
  await deliverUpdate(item);
  await drainJobs(connectionId);
  list = await data(reviewPage(owner, connectionId, banks));
  assert.deepEqual(list.items.map(({ id, provider_pending: pending, analytics_is_final: final, amount_cents: cents }) =>
    [id, pending, final, cents]), [[before.p1.id, false, true, 1250]], "same row id, posted; the removed row is gone");
  assert.equal(list.unresolved_count, 0);
  const after = await plaidRows(owner.id);
  assert.deepEqual([after.p2.deleted, after["p1-posted"].id], [true, before.p1.id]);

  const secondSync = await connectionRow(connectionId);
  assert(secondSync.last_success >= firstSync.last_success);
  const [snapshot] = await data(syncSnapshot(owner, connectionId));
  assert.deepEqual([snapshot.status, snapshot.item_status, snapshot.relink_state, ms(snapshot.last_successful_sync_at)],
    ["active", "active", null, secondSync.last_success]);
  assert.equal(ms(await data(latestSync(owner))), secondSync.last_synced);
});

test("bank-review: transfer suggestions pair opposite-sign posted rows across the user's own accounts of one link, never across links or users", { timeout: 180_000 }, async () => {
  const [owner, stranger] = await Promise.all([actor(), actor()]);
  await Promise.all([grantPlus(owner.id), grantPlus(stranger.id)]);
  const { item, chk, other: sav } = bankItem({ second: "savings" });
  const otherIncome = { primary: "INCOME", detailed: "INCOME_OTHER_INCOME" };
  item.page({ added: [
    // A transfer Plaid itself labels (TRANSFER_OUT_*/TRANSFER_IN_*), and an unlabelled same-amount pair.
    spend("t-out", chk, 300, day(10), transferOut), spend("t-in", sav, -300, day(11), transferIn),
    spend("u-out", chk, 120, day(15), { primary: "GENERAL_SERVICES", detailed: "GENERAL_SERVICES_OTHER_GENERAL_SERVICES" }),
    spend("u-in", sav, -120, day(16), otherIncome),
    // Not transfers: same direction, too far apart, pending, different amount, same account.
    spend("n-same-dir-a", chk, 45, day(10)), spend("n-same-dir-b", sav, 45, day(10)),
    spend("n-far-out", chk, 70, day(1)), spend("n-far-in", sav, -70, day(9), otherIncome),
    spend("n-pending-out", chk, 55, day(12), { pending: true }), spend("n-pending-in", sav, -55, day(12), otherIncome),
    spend("n-amount-out", chk, 80, day(12)), spend("n-amount-in", sav, -80.01, day(12), otherIncome),
    spend("n-same-acct-out", chk, 33, day(5)), spend("n-same-acct-in", chk, -33, day(5), otherIncome),
  ] });
  const connectionId = await connect(owner, item);
  const banks = await accountIds(connectionId);
  const both = [banks[chk], banks[sav]];
  let rows = await plaidRows(owner.id);
  const labelled = sortedIds([rows["t-out"].id, rows["t-in"].id]);
  const unlabelled = sortedIds([rows["u-out"].id, rows["u-in"].id]);
  const pairs = sortedIds([...labelled, ...unlabelled]);

  assert.deepEqual(sortedIds(await data(transferSuggestions(owner, connectionId, both))), pairs);
  // The sync flags only the unlabelled pair for review; Plaid's own transfer labels need none
  // (trigger zy_apply_correlated_plaid_classification_v1 keeps the provider classification).
  const flagged = Object.values(rows).filter(({ reason }) => reason === "possible_transfer_match").map(({ id }) => id);
  assert.deepEqual(sortedIds(flagged), unlabelled);
  assert.deepEqual([rows["t-out"].state, rows["t-in"].state], ["not_required", "not_required"]);
  const review = await data(reviewPage(owner, connectionId, both));
  assert.deepEqual(sortedIds(review.items.slice(0, 2).map(({ id }) => id)), unlabelled, "the flagged pair leads the review list");
  assert.deepEqual(review.items.slice(0, 2).map(({ analytics_class: c, classification_review_reason: r }) => [c, r]),
    [["unknown", "possible_transfer_match"], ["unknown", "possible_transfer_match"]]);
  assert.equal(review.unresolved_count, 2);
  // One side out of scope: nothing to pair.
  assert.deepEqual(await data(transferSuggestions(owner, connectionId, [banks[chk]])), []);
  assert.deepEqual(await data(transferSuggestions(owner, connectionId, [])), []);

  // A matching row on the owner's other bank link is never paired with this link's rows.
  const second = bankItem({ second: null });
  second.item.page({ added: [spend("x-in", second.chk, -300, day(10), transferIn)] });
  const secondConnection = await connect(owner, second.item);
  const secondBanks = [(await accountIds(secondConnection))[second.chk]];
  assert.deepEqual(await data(transferSuggestions(owner, secondConnection, secondBanks)), []);
  assert.deepEqual(sortedIds(await data(transferSuggestions(owner, connectionId, both))), pairs);
  await refusedRpc(transferSuggestions(owner, connectionId, [...both, ...secondBanks]), "42501");

  // Another user with a mirror-image pair gets only their own rows; the owner's list is unchanged.
  const mirror = bankItem({ second: "savings" });
  mirror.item.page({ added: [spend("s-out", mirror.chk, 300, day(10), transferOut), spend("s-in", mirror.other, -300, day(11), transferIn)] });
  const strangerConnection = await connect(stranger, mirror.item);
  const strangerBanks = Object.values(await accountIds(strangerConnection));
  const strangerRows = await plaidRows(stranger.id);
  assert.deepEqual(sortedIds(await data(transferSuggestions(stranger, strangerConnection, strangerBanks))),
    sortedIds([strangerRows["s-out"].id, strangerRows["s-in"].id]));
  assert.deepEqual(sortedIds(await data(transferSuggestions(owner, connectionId, both))), pairs);
  await refusedRpc(transferSuggestions(stranger, connectionId, both, { userId: owner.id }), "42501");
  await refusedRpc(transferSuggestions(stranger, connectionId, both), "P0002");
  await refusedRpc(transferSuggestions(stranger, strangerConnection, both), "42501");
  await refusedRpc(transferSuggestions(owner, connectionId, both, { householdId: await sharedSpace(stranger) }), "42501");
  assert.deepEqual(await data(transferSuggestions(owner, connectionId, both, { householdId: await sharedSpace(owner) })), [],
    "a Space the user belongs to holds none of these personal rows");

  // The user confirms the flagged pair one side at a time: suggested until both sides are the user's choice.
  for (const [txnId, analyticsClass, expected] of [["u-out", "transfer_out", pairs], ["u-in", "transfer_in", labelled]]) {
    assert.deepEqual((await data(classify(owner, rows[txnId].id, analyticsClass, { group: true }))).updated_ids, [rows[txnId].id]);
    assert.deepEqual(sortedIds(await data(transferSuggestions(owner, connectionId, both))), expected, `after ${txnId}`);
  }
  rows = await plaidRows(owner.id);
  assert.deepEqual([rows["u-out"].state, rows["u-in"].state], ["user_override", "user_override"]);
  assert.equal((await data(reviewPage(owner, connectionId, both))).unresolved_count, 0);
});

test("bank-review: sync snapshots and the latest sync time cover only the caller's live links", { timeout: 180_000 }, async () => {
  const [owner, stranger] = await Promise.all([actor(), actor()]);
  await grantPlus(owner.id);
  assert.equal(await data(latestSync(owner)), null, "no links yet");

  const first = bankItem({ second: null });
  first.item.page({ added: [spend("l1", first.chk, 15, day(2))] });
  const firstConnection = await connect(owner, first.item);
  let firstRow = await connectionRow(firstConnection);
  let [snapshot] = await data(syncSnapshot(owner, firstConnection));
  assert.deepEqual(Object.keys(snapshot).sort(), ["item_status", "last_successful_sync_at", "metadata", "relink_state", "status"]);
  assert.deepEqual([snapshot.status, snapshot.item_status, snapshot.relink_state, ms(snapshot.last_successful_sync_at)],
    ["active", "active", null, firstRow.last_success]);
  const allowed = ["institution_id", "institution_name", "institution_logo", "institution_logo_url", "plaid_sync_status"];
  assert.deepEqual(Object.keys(snapshot.metadata).filter((key) => !allowed.includes(key)), [], "only sanitized metadata");
  assert.equal(snapshot.metadata.institution_id, first.item.institutionId);
  assert.equal(typeof snapshot.metadata.plaid_sync_status, "object");
  assert(!JSON.stringify(snapshot).includes(first.item.accessToken));
  assert.equal(ms(await data(latestSync(owner))), firstRow.last_synced);

  // Another user, or nobody signed in, gets nothing.
  assert.deepEqual(await data(syncSnapshot(stranger, firstConnection)), []);
  assert.equal(await data(latestSync(stranger)), null);
  const anon = client();
  const anonSnapshot = await anon.rpc("get_mobile_bank_connection_sync_snapshot", { p_connection_id: firstConnection });
  assert(anonSnapshot.error || anonSnapshot.data.length === 0, JSON.stringify(anonSnapshot));
  const anonLatest = await anon.rpc("get_latest_bank_connection_sync_at");
  assert(anonLatest.error || anonLatest.data === null, JSON.stringify(anonLatest));
  assert.deepEqual(await data(syncSnapshot(owner, randomUUID())), []);

  // A login-required failure is what the review page shows as "reconnect"; the last success stays put.
  first.item.page({ added: [spend("l2", first.chk, 16, day(3))] });
  first.item.fail("/transactions/sync", { cursor: first.item.cursorAt(1), response: plaidErrors.itemLoginRequired() });
  assert.equal((await syncSummary(firstConnection)).errorCode, "ITEM_LOGIN_REQUIRED");
  [snapshot] = await data(syncSnapshot(owner, firstConnection));
  assert.deepEqual([snapshot.status, snapshot.item_status, typeof snapshot.relink_state, ms(snapshot.last_successful_sync_at)],
    ["needs_reauth", "pending_relink", "string", firstRow.last_success]);
  assert.equal(ms(await data(latestSync(owner))), firstRow.last_synced);

  // A second link syncs later: the latest time is the newest of the live links.
  const second = bankItem({ second: null });
  const secondConnection = await connect(owner, second.item);
  const secondRow = await connectionRow(secondConnection);
  assert(secondRow.last_synced >= firstRow.last_synced);
  assert.equal(ms(await data(latestSync(owner))), secondRow.last_synced);

  // Disconnecting it removes its snapshot and its sync time from the latest.
  assert.equal((await ok(owner, "plaid-item-control", { action: "remove_item", connectionId: secondConnection })).success, true);
  assert.deepEqual(await data(syncSnapshot(owner, secondConnection)), []);
  firstRow = await connectionRow(firstConnection);
  assert.equal(ms(await data(latestSync(owner))), firstRow.last_synced);

  // The stranger's review reads of the owner's link are refused outright.
  const ownerBanks = Object.values(await accountIds(firstConnection));
  await refusedRpc(reviewPage(stranger, firstConnection, ownerBanks, { userId: owner.id }), "42501");
  await refusedRpc(reviewPage(stranger, firstConnection, ownerBanks), "P0002");
  await refusedRpc(reviewPage(owner, firstConnection, ownerBanks, { householdId: await sharedSpace(stranger) }), "42501");
  assert.equal((await data(reviewPage(owner, firstConnection, ownerBanks))).items.length, 1);
});
