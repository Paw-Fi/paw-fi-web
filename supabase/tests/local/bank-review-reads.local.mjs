import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { anonKey, api, client } from "./actors.mjs";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sqlJson } from "./edge-http.mjs";
import { account, plaidErrors, startPlaidStub, txn } from "./plaid-stub.mjs";
import { startProviderStub } from "./provider-stub.mjs";

// What the apps read and answer about bank payments, with the exact parameters
// they send: get_bank_payment_questions_v1 and its answers
// (set_transaction_analytics_override_group_v1, join_bank_payment_v1,
// separate_bank_payment_v1), get_mobile_bank_connection_sync_snapshot and
// get_latest_bank_connection_sync_at. get_plaid_sync_review_transactions_v3 and
// get_plaid_transfer_suggestions_v1 are only read by the review page of Mobile up
// to 6.0.5: they and their scenarios go once everybody has updated. Bank rows are
// created the way bank-sync-journeys.local.mjs creates them: real Plaid Edge
// Functions against the deterministic stub in plaid-stub.mjs. Expected rows are
// written out by hand from the fixtures.
// Edge endpoints exercised (register in backend-inventory.mjs):
// "plaid-create-link-token", "plaid-exchange-public-token", "bank-sync-processor",
// "plaid-sync-transactions", "plaid-webhook", "plaid-item-control",
// "sort-bank-payments", "save-expense", "update-expense".

const internal = () => ({ headers: { "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET } });
let stub;
let ai;
before(async () => { [stub, ai] = await Promise.all([startPlaidStub(), startProviderStub()]); });
after(async () => { await Promise.all([stub?.close(), ai?.close()]); });

const day = (value) => `2026-11-${String(value).padStart(2, "0")}`;
const groceries = { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_GROCERIES", merchant: "Synthetic Market" };
const transferOut = { primary: "TRANSFER_OUT", detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER" };
const transferIn = { primary: "TRANSFER_IN", detailed: "TRANSFER_IN_ACCOUNT_TRANSFER" };
// The bank does not say what it is.
const unnamed = { primary: "OTHER", detailed: "OTHER_OTHER", confidence: "LOW" };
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
  deleted_at is not null as deleted, analytics_class as class, classification_source as source, classification_review_state as state
  from public.expenses where user_id = ${literal(userId)} and provider = 'plaid'`)).map((row) => [row.txn, row]));
const connectionRow = async (id) => (await sqlJson(`select status, item_status, relink_state,
  floor(extract(epoch from last_successful_sync_at) * 1000)::bigint as last_success,
  floor(extract(epoch from last_synced_at) * 1000)::bigint as last_synced
  from public.bank_connections where id = ${literal(id)}`))[0];

// The calls of the review page up to 6.0.5, parameter for parameter.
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
const classify = (user, expenseId, analyticsClass, { userId = user.id } = {}) =>
  user.client.rpc("set_transaction_analytics_override_group_v1", {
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
  const { item, chk, other: sav } = bankItem({ second: "savings" });
  item.page({ added: [
    spend("r1", chk, 25, day(3), { ...groceries, confidence: "LOW" }),
    spend("r2", chk, 18, day(4), unnamed),
    spend("r3", sav, 9, day(5), unnamed),
    spend("r4", chk, 12.34, day(6), { pending: true }),
    spend("r5", chk, -2000, day(1), { primary: "INCOME", detailed: "INCOME_WAGES", name: "Synthetic payroll" }),
  ] });
  const connectionId = await connect(owner, item);
  const banks = await accountIds(connectionId);
  const all = [banks[chk], banks[sav]];
  const rows = await plaidRows(owner.id);
  const id = (txnId) => rows[txnId].id;

  const full = await data(reviewPage(owner, connectionId, all));
  assert.deepEqual(full.items.map((row) => row.id), ["r3", "r2", "r4", "r1", "r5"].map(id),
    "needs-review rows first, then newest first");
  assert.deepEqual([full.has_more, full.next_cursor, full.unresolved_count], [false, null, 2]);
  assert.deepEqual(full.items.map(({ classification_review_state: state, classification_review_reason: reason }) => [state, reason]), [
    ["needs_review", "unknown_provider_intent"], ["needs_review", "unknown_provider_intent"],
    ["not_required", null], ["not_required", null], ["not_required", null],
  ]);
  for (const row of full.items) {
    for (const key of reviewFields) assert(Object.hasOwn(row, key), `review item lacks ${key}`);
  }
  const byId = Object.fromEntries(full.items.map((row) => [row.id, row]));
  const wallets = Object.fromEntries((await sqlJson(`select id, linked_bank_account_id as bank from public.accounts
    where user_id = ${literal(owner.id)}`)).map((wallet) => [wallet.bank, wallet.id]));
  assert.deepEqual(sortedIds(Object.keys(wallets)), sortedIds(all), "every account has its wallet");
  const shape = (row) => [row.amount_cents, row.currency, row.type, row.date, row.provider_pending, row.analytics_is_final,
    row.bank_account_id, row.account_id, row.household_id, row.user_id];
  const [inChecking, inSavings] = [banks[chk], banks[sav]].map((bank) => [bank, wallets[bank], null, owner.id]);
  assert.deepEqual(shape(byId[id("r1")]), [2500, "USD", "expense", day(3), false, true, ...inChecking]);
  assert.equal(byId[id("r1")].merchant, "Synthetic Market");
  assert.deepEqual(shape(byId[id("r3")]), [900, "USD", "expense", day(5), false, true, ...inSavings]);
  assert.deepEqual(shape(byId[id("r4")]), [1234, "USD", "expense", day(6), true, false, ...inChecking]);
  assert.deepEqual(shape(byId[id("r5")]), [200000, "USD", "income", day(1), false, true, ...inChecking]);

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

  // The user says r2 is a purchase: it leaves the group.
  const resolvedIds = (await data(classify(owner, id("r2"), "consumer_spend"))).updated_ids;
  assert.deepEqual(resolvedIds, [id("r2")]);
  const resolved = await data(reviewPage(owner, connectionId, all));
  assert.deepEqual(resolved.items.map((row) => row.id), ["r3", "r4", "r2", "r1", "r5"].map(id));
  assert.equal(resolved.unresolved_count, 1);
  const r2 = resolved.items.find((row) => row.id === id("r2"));
  // An answer covers the payee's payments, so it is no edit of this one.
  assert.deepEqual([r2.analytics_class, r2.classification_source, r2.classification_review_state, r2.classification_review_reason],
    ["consumer_spend", "payee_answer", "not_required", null]);
  // Another user cannot resolve the owner's rows.
  const stranger = await actor();
  await refusedRpc(classify(stranger, id("r3"), "consumer_spend", { userId: owner.id }), "42501");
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

// ── The page "Payments to check" of the apps, with the requests they send ───

const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const rpc = (user, name, args) => data(user.client.rpc(name, args));
const questionsOf = (user) => rpc(user, "get_bank_payment_questions_v1");
const listed = (entries) => entries.map(({ raw_text: text, direction, payment_count: count, totals }) =>
  [text, direction, count, ...totals.map(({ amount_cents: cents, currency }) => `${cents} ${currency}`)]);
// What every total in the apps is made of.
const counted = async (userId) => (await sqlJson(`select
  coalesce(sum(amount_cents * analytics_spending_multiplier), 0)::int as spending,
  coalesce(sum(amount_cents) filter (where analytics_counts_toward_income), 0)::int as income, count(*)::int as payments
  from public.expenses where user_id = ${literal(userId)} and deleted_at is null and is_recurring is not true`))[0];

test("integration: a connected bank sorts its payments, asks once per payee, and every answer can be taken back (\"sort-bank-payments\", \"save-expense\", \"update-expense\")", { timeout: 300_000 }, async () => {
  const [owner, stranger] = await Promise.all([actor(), actor()]);
  await grantPlus(owner.id);
  // Written down before the bank was connected: an order with the shop's name, charged
  // two days later, and a dinner in the user's own words.
  const write = async (days, amount, description, category) => (await ok(owner, "save-expense", {
    amount, category, description, currency: "USD", date: daysAgo(days), idempotencyKey: randomUUID(),
  })).data.id;
  const [bread, dinner] = [await write(12, 45, "Synthetic Bakery", "groceries"), await write(10, 52, "Dinner with friends", "dining")];
  const kiosk = `${ai.marker()} ร้านสมชาย`;
  // Money from a friend is only "Other Income" to the model. That says nothing, so it stays a question.
  const friend = "山田 花子";
  ai.model.script(kiosk.split(" ")[0], { categorize: ({ description }) => ({ [kiosk]: "groceries", [friend]: "income" })[description] });

  const { item, chk, other: sav } = bankItem({ second: "savings" });
  const from = (id, amount, name, extra = unnamed, accountId = chk) => spend(id, accountId, amount, daysAgo(10), { ...extra, name });
  const kind = (primary, detail) => ({ primary, detailed: `${primary}_${detail}` });
  const cardPayment = kind("LOAN_PAYMENTS", "CREDIT_CARD_PAYMENT");
  item.page({ added: [
    from("rent-1", 900, "Synthetic Landlord"), from("rent-2", 950, "Synthetic Landlord"),
    from("club", 25, "نادي النور"), from("kiosk-1", 6, kiosk),
    from("bread", 45, "SYNTHETIC BAKERY 0412", kind("FOOD_AND_DRINK", "GROCERIES")),
    from("dinner", 52, "SQ *KIRO 88", kind("FOOD_AND_DRINK", "RESTAURANT")),
    // The bank names one side of a transfer. Nobody of the user's has received the other one.
    from("move-out", 300, "To savings", transferOut), from("move-in", -300, "From checking", unnamed, sav),
    from("friend", 63, "Synthetic Friend", transferOut),
    from("card-out", 120, "Card payment", cardPayment), from("fee", 4.5, "Monthly fee", kind("BANK_FEES", "OTHER_BANK_FEES")),
    from("pay", -2000, "Synthetic payroll", kind("INCOME", "WAGES")), from("paid-back", -40, friend),
  ] });
  const link = await ok(owner, "plaid-exchange-public-token", exchangeBody(item, await linkNonce(owner)));
  assert(link.accounts.length === 2 && link.accounts.every(({ linkedWallet }) => linkedWallet?.id), "the wallets are there before the first sync");
  await drainJobs(link.connectionId);
  const sync = async (page) => {
    item.page(page);
    assert.equal((await syncSummary(link.connectionId)).status, "succeeded");
  };
  const row = async (txnId) => (await plaidRows(owner.id))[txnId];

  // Everything counts before anybody has answered. The dinner is there twice until the user says.
  const all = 90_000 + 95_000 + 2_500 + 600 + 4_500 + 2 * 5_200 + 450;
  assert.deepEqual(await counted(owner.id), { spending: all, income: 204_000, payments: 14 });
  assert.equal((await row("bread")).id, bread, "the bakery is one payment");
  let page = await questionsOf(owner);
  assert.deepEqual(listed(page.questions), [["Synthetic Landlord", "out", 2, "185000 USD"], [friend, "in", 1, "4000 USD"],
    ["نادي النور", "out", 1, "2500 USD"], [kiosk, "out", 1, "600 USD"]]);
  // Neither counts. The card is not connected yet, so only the user could say what its payment was for.
  const cardBill = ["Card payment", "out", 1, "12000 USD"];
  assert.deepEqual(listed(page.transfers), [cardBill, ["Synthetic Friend", "out", 1, "6300 USD"]]);
  assert.deepEqual(page.pairs.map(({ entry, payment, amount_cents: cents }) => [entry.expense_id, payment.expense_id, cents]),
    [[dinner, (await row("dinner")).id, 5_200]]);
  assert.deepEqual([page.question_count, page.transfer_count, page.has_unsorted], [4, 2, true]);
  // The Mobile client sends the literal body "null" for a function without parameters.
  const session = (await owner.client.auth.getSession()).data.session;
  const raw = await fetch(new URL("/rest/v1/rpc/get_bank_payment_questions_v1", api), {
    method: "POST", body: "null", headers: { apikey: anonKey, authorization: `Bearer ${session.access_token}`, "content-type": "application/json" },
  });
  assert.deepEqual([raw.status, await raw.json()], [200, page]);

  // Nobody else reads or answers any of it.
  assert.deepEqual(await questionsOf(stranger), { questions: [], pairs: [], transfers: [], question_count: 0, transfer_count: 0, has_unsorted: false });
  await refusedRpc(client().rpc("get_bank_payment_questions_v1"));
  const rent = (await row("rent-2")).id;
  const bankDinner = (await row("dinner")).id;
  await refusedRpc(classify(stranger, rent, "consumer_spend", { userId: owner.id }), "42501");
  await refusedRpc(classify(stranger, rent, "consumer_spend"), "P0002");
  await refusedRpc(stranger.client.rpc("join_bank_payment_v1", { p_expense_id: dinner, p_bank_expense_id: bankDinner }), "P0002");
  await refusedRpc(stranger.client.rpc("separate_bank_payment_v1", { p_expense_id: bread }), "P0002");
  for (const table of ["bank_payment_matches", "bank_payee_answers"]) await refusedRpc(owner.client.from(table).select("*"), "42501");

  // One answer covers the payee's payments, now and later, and can be taken back.
  assert.deepEqual(sortedIds((await data(classify(owner, rent, "consumer_spend"))).updated_ids), sortedIds([rent, (await row("rent-1")).id]));
  await sync({ added: [from("rent-3", 975, "Synthetic Landlord")] });
  assert.deepEqual([(await row("rent-3")).class, (await row("rent-3")).state], ["consumer_spend", "not_required"]);
  assert.equal((await questionsOf(owner)).question_count, 3);
  await data(classify(owner, rent, "provider"));
  assert.deepEqual(listed((await questionsOf(owner)).questions)[0], ["Synthetic Landlord", "out", 3, "282500 USD"]);
  await data(classify(owner, rent, "consumer_spend"));

  // The same payment, or not: both answers and both ways back.
  const pair = { p_expense_id: dinner, p_bank_expense_id: bankDinner };
  const spending = async () => (await counted(owner.id)).spending;
  await rpc(owner, "join_bank_payment_v1", pair);
  assert.deepEqual([await spending(), (await questionsOf(owner)).pairs.length], [all + 97_500 - 5_200, 0]);
  await rpc(owner, "separate_bank_payment_v1", { ...pair, p_ask_again: true });
  assert.deepEqual([await spending(), (await questionsOf(owner)).pairs.length], [all + 97_500, 1]);
  await rpc(owner, "separate_bank_payment_v1", pair);
  await sync({ modified: [from("dinner", 52, "SQ *KIRO 88 TORONTO", kind("FOOD_AND_DRINK", "RESTAURANT"))] });
  assert.deepEqual([await spending(), (await questionsOf(owner)).pairs.length], [all + 97_500, 0], "two payments stay two");

  // AI names a payee the bank did not, once; the user names what is left. Without their yes it does nothing.
  const letAi = (allowed) => rpc(owner, "set_ai_processing_choice_v1", { p_is_allowed: allowed, p_disclosure_version: "2026-12-30.v1" });
  assert.equal((await refused(owner, "sort-bank-payments", {}, 403)).code, "AI_PROCESSING_OFF");
  await letAi(false);
  assert.equal((await refused(owner, "sort-bank-payments", {}, 403)).code, "AI_PROCESSING_OFF");
  assert.deepEqual(ai.requests.filter(({ marker }) => kiosk.startsWith(marker)), []);
  await letAi(true);
  assert.deepEqual(await ok(owner, "sort-bank-payments", {}), { success: true, sorted: 1, hasMore: false });
  const asked = ai.requests.filter(({ kind: request, marker }) => request === "categorize" && kiosk.startsWith(marker)).length;
  await sync({ added: [from("kiosk-2", 7, kiosk)] });
  assert.deepEqual(await ok(owner, "sort-bank-payments", {}), { success: true, sorted: 0, hasMore: false });
  assert.equal(ai.requests.filter(({ kind: request, marker }) => request === "categorize" && kiosk.startsWith(marker)).length, asked);
  assert.deepEqual([(await row("kiosk-1")).class, (await row("kiosk-2")).class], ["consumer_spend", "consumer_spend"]);
  const edited = await ok(owner, "update-expense", { expenseId: (await row("friend")).id, updates: { analytics_class: "consumer_spend" } });
  assert.deepEqual([edited.data.analytics_class, edited.data.classification_source], ["consumer_spend", "user_override"]);
  page = await questionsOf(owner);
  assert.deepEqual([listed(page.questions), listed(page.transfers), page.has_unsorted],
    [[[friend, "in", 1, "4000 USD"], ["نادي النور", "out", 1, "2500 USD"]], [cardBill], false]);
  assert.equal(await spending(), all + 97_500 + 700 + 6_300);

  // The other side of the card payment comes with another bank, and none of it counts.
  const second = bankItem({ second: "card" });
  second.item.page({ added: [from("card-in", -120, "Thank you", cardPayment, second.other)] });
  await connect(owner, second.item);
  assert.deepEqual([(await row("card-out")).source, (await row("card-in")).source, (await row("move-in")).source], Array(3).fill("matched_transfer"));
  assert.deepEqual((await questionsOf(owner)).transfers, [], "with both sides there is nothing left to say");
  assert.deepEqual(await counted(owner.id), { spending: all + 97_500 + 700 + 6_300, income: 204_000, payments: 17 });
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
