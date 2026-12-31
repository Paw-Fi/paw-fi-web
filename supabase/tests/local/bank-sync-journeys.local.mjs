import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { client } from "./actors.mjs";
import { overlapWrites, withOpenFixtureTransaction } from "./contention.mjs";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";
import { account, plaidErrors, startPlaidStub, txn } from "./plaid-stub.mjs";

// Bank sync journeys against the real Plaid Edge Functions, RPCs, triggers and
// RLS of the disposable stack. Only the Plaid HTTP API is replaced: the runner
// stages synthetic Plaid credentials and points shared/plaid-client.ts at the
// loopback stub in plaid-stub.mjs, which serves scripted accounts, paginated
// /transactions/sync pages, faults and held requests, and signs webhooks with
// its own ES256 key (verification stays on). Expected amounts are written out
// by hand from the fixtures; assertions read the persisted rows.
// Edge endpoints exercised (register in backend-inventory.mjs):
// "plaid-create-link-token", "plaid-exchange-public-token", "bank-sync-processor",
// "plaid-sync-transactions", "plaid-webhook", "plaid-item-control",
// "plaid-user-offboarding-cleanup", "save-wallet", "update-wallet", "list-wallets", "update-expense", "delete-wallet",
// "save-expense", "save-transactions-batch", "confirm-recurring-occurrence".

const internal = () => ({ headers: { "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET } });
let stub;
before(async () => { stub = await startPlaidStub(); });
after(async () => { await stub?.close(); });

const MONTH = "2026-11-01";
const day = (value) => `2026-11-${String(value).padStart(2, "0")}`;

// A Plaid item with a checking account and, optionally, a credit card.
function bankItem({ checking = 1500.25, card = null } = {}) {
  const tag = randomUUID().slice(0, 8);
  const mask = () => String(randomInt(1000, 9999));
  const accounts = [account({ id: `${tag}-chk`, name: "Synthetic checking", current: checking, mask: mask() })];
  if (card !== null) {
    accounts.push(account({
      id: `${tag}-card`, name: "Synthetic card", type: "credit", subtype: "credit card",
      current: card, available: null, limit: 2000, mask: mask(),
    }));
  }
  const item = stub.item({ accounts, institutionId: `ins_${tag}` });
  return { item, chk: accounts[0].account_id, card: accounts[1]?.account_id };
}

const spend = (id, accountId, amount, date, extra = {}) => txn({ id, accountId, amount, date, ...extra });
const groceries = { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_GROCERIES", merchant: "Synthetic Market" };

async function linkNonce(user, space = {}) {
  const link = await ok(user, "plaid-create-link-token", { platform: "ios", countryCode: "US", ...space });
  assert.equal(link.modeUsed, "new");
  assert(link.linkCompletionNonce);
  return link.linkCompletionNonce;
}
const exchangeBody = (item, nonce, accountIds = item.accounts.map(({ account_id: id }) => id)) => ({
  publicToken: item.publicToken, linkCompletionNonce: nonce, countryCode: "US",
  institutionId: item.institutionId, institutionName: "Synthetic Bank",
  selectedAccounts: accountIds.map((id) => ({ id })),
});
// Plaid Link as the apps complete it, then the queued initial sync.
async function connect(user, item, space = {}) {
  const reply = await ok(user, "plaid-exchange-public-token", { ...exchangeBody(item, await linkNonce(user, space)), ...space });
  assert.equal(reply.success, true);
  assert.equal(reply.initialSyncQueued, true);
  await drainJobs(reply.connectionId);
  return reply;
}

// Runs the scheduler (bank-sync-processor) until this connection has no job it may claim now.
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

const syncNow = (connectionId) => call(null, "plaid-sync-transactions", { connectionId }, internal());
async function syncSummary(connectionId) {
  const reply = await syncNow(connectionId);
  assert.equal(reply.status, 200, reply.text);
  assert.equal(reply.body.connections.length, 1);
  return reply.body.connections[0];
}

async function deliver(payload, options) {
  const signed = stub.webhook(payload, options);
  return call(null, "plaid-webhook", signed.body, { headers: signed.headers });
}
const transactionsWebhook = (item, extra = {}) => ({
  webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: item.itemId,
  initial_update_complete: true, historical_update_complete: true, environment: "sandbox", ...extra,
});

const connectionRow = async (id) => (await sqlJson(`select status, item_status, item_health_state, relink_state, error_code,
  cursor, plaid_cursor, cursor_generation, needs_resync, removed_at is not null as removed,
  access_token_encrypted, last_webhook_received_at,
  metadata -> 'plaid_sync_status' ->> 'historical_update_complete' as historical
  from public.bank_connections where id = ${literal(id)}`))[0];
const plaidRows = (userId) => sqlJson(`select id, provider_transaction_id as txn, amount_cents::int as cents, currency,
  type, category, merchant, account_id, bank_account_id, provider_pending as pending,
  provider_posted_from_pending_transaction_id as from_pending, analytics_is_final as final,
  analytics_spending_multiplier::int as multiplier, deleted_at is not null as deleted, deleted_reason, user_overrides
  from public.expenses where user_id = ${literal(userId)} and provider = 'plaid' order by provider_transaction_id`);
const byTxn = (rows) => Object.fromEntries(rows.map((row) => [row.txn, row]));
const visibleTxns = (rows) => rows.filter(({ deleted }) => !deleted).map(({ txn: id }) => id).sort();
const bankAccounts = (connectionId) => sqlJson(`select id, provider_account_id, currency, type, status,
  provider_balance_current_cents::int as current_cents from public.bank_accounts
  where bank_connection_id = ${literal(connectionId)} order by provider_account_id`);
const jobs = (connectionId) => sqlJson(`select status, trigger_source, job_type from public.bank_sync_jobs
  where bank_connection_id = ${literal(connectionId)} order by created_at, id`);
const webhookEvents = (item) => sqlJson(`select processed_at is not null as processed, recovery_status, event_code
  from public.bank_webhook_events where provider_item_id = ${literal(item.itemId)} order by received_at, id`);
const syncCursors = (item) => item.calls("/transactions/sync").map(({ cursor }) => cursor);

test("integration: Plaid Link connects only entitled users and the initial import pages to a cursor after the last row", { timeout: 300_000 }, async () => {
  // Free users never reach Plaid.
  const free = await actor();
  const { item: freeItem } = bankItem();
  assert.equal((await refused(free, "plaid-create-link-token", { platform: "ios" }, 403)).errorCode, "plaid_subscription_required");
  assert.equal((await refused(free, "plaid-exchange-public-token", exchangeBody(freeItem, randomUUID()), 403)).errorCode,
    "plaid_subscription_required");
  assert.equal(freeItem.calls("/item/public_token/exchange").length, 0);
  assert.deepEqual(await sqlJson(`select id from public.bank_connections where user_id = ${literal(free.id)}`), []);

  // A trial keeps one bank link: the second completed Link is removed at Plaid and never stored.
  const trial = await actor();
  await grantPlus(trial.id, { status: "trialing" });
  const first = bankItem();
  const second = bankItem();
  const [firstNonce, secondNonce] = [await linkNonce(trial), await linkNonce(trial)];
  const kept = await ok(trial, "plaid-exchange-public-token", exchangeBody(first.item, firstNonce));
  await drainJobs(kept.connectionId);
  assert.equal((await refused(trial, "plaid-create-link-token", { platform: "ios" }, 403)).errorCode, "plaid_connection_limit_reached");
  await refused(trial, "plaid-exchange-public-token", exchangeBody(second.item, secondNonce), 403);
  assert.equal(second.item.calls("/item/remove").length, 1, "the refused Item is removed at Plaid");
  assert.equal(first.item.calls("/item/remove").length, 0);
  assert.deepEqual((await sqlJson(`select id from public.bank_connections where user_id = ${literal(trial.id)}`))
    .map(({ id }) => id), [kept.connectionId]);

  // A Plus user's initial import: three /transactions/sync pages, applied as one batch.
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, card } = bankItem({ checking: 1500.25, card: 320.1 });
  item.page({ added: [spend("a1", chk, 25, day(3)), spend("a2", card, 40.5, day(4))] });
  item.page({ added: [spend("a3", chk, 12.34, day(5), { pending: true }),
    spend("a4", chk, -2000, day(1), { primary: "INCOME", detailed: "INCOME_WAGES", name: "Synthetic payroll" })] });
  item.page({ added: [spend("a5", card, 9.99, day(6))] });
  const claimable = async () => (await sqlJson(`select count(*)::int as queued from public.bank_sync_jobs
    where status = 'processing' or (status = 'pending' and (next_attempt_at is null or next_attempt_at <= now()))`))[0].queued;
  const idleScheduler = await claimable() === 0;
  const linked = await ok(owner, "plaid-exchange-public-token", exchangeBody(item, await linkNonce(owner)));
  if (idleScheduler) {
    // The exchange answers at once and starts bank-sync-processor itself (through
    // the JWT-verifying local gateway), so the import needs no scheduler.
    const states = async () => (await jobs(linked.connectionId)).map(({ status }) => status);
    for (let wait = 0; wait < 100 && (await states()).some((status) => status !== "completed"); wait += 1) await delay(200);
    assert.deepEqual(await states(), ["completed"]);
  }
  await drainJobs(linked.connectionId);
  assert.equal(linked.accounts.length, 2);

  const connection = await connectionRow(linked.connectionId);
  assert.deepEqual(
    [connection.status, connection.item_status, connection.item_health_state, connection.cursor, connection.plaid_cursor,
      connection.cursor_generation, connection.error_code],
    ["active", "active", "healthy", item.cursorAt(3), item.cursorAt(3), 1, null],
  );
  assert(connection.access_token_encrypted && !connection.access_token_encrypted.includes(item.accessToken),
    "the access token is stored encrypted only");
  assert.deepEqual(await sqlJson(`select token_type from public.bank_connection_tokens
    where bank_connection_id = ${literal(linked.connectionId)}`), [{ token_type: "access" }]);
  const accounts = await bankAccounts(linked.connectionId);
  assert.deepEqual(accounts.map(({ provider_account_id: id, currency, type, status, current_cents: cents }) =>
    [id, currency, type, status, cents]), [[card, "USD", "credit", "active", 32010], [chk, "USD", "depository", "active", 150025]]);
  const [cardAccount, chkAccount] = accounts.map(({ id }) => id);
  // Every account has its wallet when the connection answers, the everyday one as the default.
  const walletOf = Object.fromEntries(linked.accounts.map(({ id, linkedWallet }) => [id, linkedWallet?.id]));
  assert.deepEqual((await ok(owner, "list-wallets", { currency: "USD" })).data.map((wallet) =>
    [wallet.id, wallet.name, wallet.is_default]).sort(), [
    [walletOf[chkAccount], "Synthetic checking", true], [walletOf[cardAccount], "Synthetic card", false],
  ].sort());

  const rows = byTxn(await plaidRows(owner.id));
  assert.deepEqual(Object.keys(rows).sort(), ["a1", "a2", "a3", "a4", "a5"]);
  assert.deepEqual(Object.values(rows).map(({ txn: id, cents, currency, type, pending, final, deleted, account_id: wallet, bank_account_id: bank }) =>
    [id, cents, currency, type, pending, final, deleted, wallet, bank]), [
    ["a1", 2500, "USD", "expense", false, true, false, walletOf[chkAccount], chkAccount],
    ["a2", 4050, "USD", "expense", false, true, false, walletOf[cardAccount], cardAccount],
    ["a3", 1234, "USD", "expense", true, false, false, walletOf[chkAccount], chkAccount],
    ["a4", 200000, "USD", "income", false, true, false, walletOf[chkAccount], chkAccount],
    ["a5", 999, "USD", "expense", false, true, false, walletOf[cardAccount], cardAccount],
  ]);
  assert.equal(rows.a3.multiplier, 0, "a pending charge never counts as spending");
  assert.deepEqual(syncCursors(item), [item.cursorAt(0), item.cursorAt(1), item.cursorAt(2)], "each page fetched once");
  assert.deepEqual((await jobs(linked.connectionId)).map(({ status }) => status), ["completed"]);

  // A lost-response retry of the same Link completion returns the same link
  // without exchanging the single-use public token again or importing twice.
  const retried = await ok(owner, "plaid-exchange-public-token", exchangeBody(item, (await sqlJson(`
    select metadata ->> 'plaid_link_completion_nonce' as nonce from public.bank_connections
    where id = ${literal(linked.connectionId)}`))[0].nonce));
  assert.deepEqual([retried.connectionId, retried.idempotent], [linked.connectionId, true]);
  assert.equal(item.calls("/item/public_token/exchange").length, 1);
  await drainJobs(linked.connectionId);
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["a1", "a2", "a3", "a4", "a5"]);
  assert.equal((await connectionRow(linked.connectionId)).cursor, item.cursorAt(3));
});

test("regression: webhook syncs post pending charges in place, apply edits and removals once, and ignore replays", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem();
  item.page({ added: [spend("b1", chk, 25, day(3)), spend("b2", chk, 12.34, day(5), { pending: true }), spend("b3", chk, 8, day(6))] });
  const { connectionId } = await connect(owner, item);
  const before = byTxn(await plaidRows(owner.id));
  const device = client();
  unwrap(await device.auth.signInWithPassword({ email: owner.email, password: owner.password }));
  const pull = async (cursor) => unwrap(await device.rpc("mobile_sync_pull_v1", { p_user_id: owner.id, p_cursor: cursor, p_verify: false }));
  const { horizon } = await pull(0);

  item.page({
    added: [spend("b2-posted", chk, 12.5, day(5), { pendingId: "b2" })],
    modified: [spend("b1", chk, 26, day(3), { name: "Synthetic b1 corrected" })],
    // Plaid also lists the superseded pending id as removed in the same update.
    removed: ["b3", "b2"],
  });
  const update = stub.webhook(transactionsWebhook(item));
  const send = (signed) => call(null, "plaid-webhook", signed.body, { headers: signed.headers });
  assert.deepEqual((await send(update)).body, { received: true });
  assert.deepEqual((await send(update)).body, { received: true, duplicate: true }, "the identical delivery is a replay");
  // Plaid may re-sign a retried delivery: a new event, but the queued sync job is reused.
  assert.equal((await deliver(transactionsWebhook(item))).status, 200);
  // Forged or stale signatures never reach the queue.
  assert.equal((await deliver(transactionsWebhook(item), { tamper: true })).status, 401);
  assert.equal((await deliver(transactionsWebhook(item), { iatOffsetSeconds: -600 })).status, 401);
  assert.equal((await webhookEvents(item)).length, 2);
  assert.deepEqual((await jobs(connectionId)).map(({ status, trigger_source: source }) => [status, source]),
    [["completed", "initial_sync"], ["pending", "plaid_transactions_webhook"]]);
  assert.equal((await connectionRow(connectionId)).needs_resync, false, "the job that has not begun sees this news too");

  await drainJobs(connectionId);
  const after = await plaidRows(owner.id);
  const rows = byTxn(after);
  assert.deepEqual(visibleTxns(after), ["b1", "b2-posted"], "no duplicate for the posted charge");
  assert.equal(rows.b2, undefined, "the pending row became the posted row");
  assert.deepEqual([rows["b2-posted"].id, rows["b2-posted"].cents, rows["b2-posted"].pending, rows["b2-posted"].from_pending,
    rows["b2-posted"].final, rows["b2-posted"].multiplier], [before.b2.id, 1250, false, "b2", true, 1]);
  assert.deepEqual([rows.b1.id, rows.b1.cents], [before.b1.id, 2600]);
  assert.deepEqual([rows.b3.id, rows.b3.deleted, rows.b3.deleted_reason], [before.b3.id, true, "provider_removed"]);
  const connection = await connectionRow(connectionId);
  // One batch for the three deliveries, and nothing left to do.
  assert.deepEqual([connection.cursor, connection.cursor_generation, connection.needs_resync], [item.cursorAt(2), 2, false]);
  assert.deepEqual((await jobs(connectionId)).map(({ status, trigger_source: source }) => [status, source]), [
    ["completed", "initial_sync"], ["completed", "plaid_transactions_webhook"],
  ]);
  assert.deepEqual((await webhookEvents(item)).map(({ processed }) => processed), [true, true]);

  // Devices pulling deltas get the edited and posted rows and the removal.
  const delta = await pull(horizon);
  const changed = Object.fromEntries(delta.transactions.map(({ id, amount_cents: cents }) => [id, cents]));
  assert.equal(changed[before.b1.id], 2600);
  assert.equal(changed[before.b2.id], 1250);
  assert.deepEqual(delta.removedTransactionIds, [before.b3.id]);

  // A late webhook from an earlier stage neither regresses the sync status nor changes rows.
  assert.equal((await deliver(transactionsWebhook(item, {
    webhook_code: "INITIAL_UPDATE", initial_update_complete: true, historical_update_complete: false,
  }))).status, 200);
  await drainJobs(connectionId);
  assert.equal((await connectionRow(connectionId)).historical, "true");
  assert.deepEqual(await plaidRows(owner.id), after);
});

test("regression: news that arrives while a link syncs leads to one more sync, and a link without news is left alone", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, connectionId } = await linkedRows(owner, ["q1"]);
  const reads = () => item.calls("/transactions/sync").length;
  const scheduler = async () => {
    await ok(null, "bank-sync-processor", {}, internal());
    await drainJobs(connectionId);
  };
  const states = async () => (await jobs(connectionId)).map(({ status, trigger_source: source }) => [status, source]);

  // q2 is stored and the job still runs when Plaid reports q3.
  item.page({ added: [spend("q2", chk, 12, day(4), groceries)] });
  assert.equal((await deliver(transactionsWebhook(item))).status, 200);
  const before = reads();
  const gate = item.hold("/transactions/recurring/get");
  const running = drainJobs(connectionId);
  await gate.reached;
  try {
    assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["q1", "q2"]);
    item.page({ added: [spend("q3", chk, 13, day(5), groceries)] });
    assert.equal((await deliver(transactionsWebhook(item))).status, 200);
    assert.equal((await connectionRow(connectionId)).needs_resync, true);
  } finally {
    gate.release();
  }
  await running;
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["q1", "q2", "q3"]);
  assert.deepEqual(await states(), [
    ["completed", "initial_sync"], ["completed", "plaid_transactions_webhook"], ["completed", "post_processing_resync"],
  ]);
  assert.equal((await connectionRow(connectionId)).needs_resync, false);
  assert.equal(reads(), before + 2);

  // The scheduler leaves the link alone until Plaid reports something ...
  for (let run = 0; run < 3; run += 1) await scheduler();
  assert.equal(reads(), before + 2);

  // ... or it was not read for a day, because a notice can get lost.
  item.page({ added: [spend("q4", chk, 14, day(6), groceries)] });
  await sql(`update public.bank_connections set last_successful_sync_at = now() - interval '25 hours' where id = ${literal(connectionId)}`);
  await scheduler();
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["q1", "q2", "q3", "q4"]);
  assert.deepEqual((await states()).at(-1), ["completed", "scheduled_recovery"]);
  await scheduler();
  assert.equal(reads(), before + 3);

  // The notice that met the running job is worked off by itself.
  await sql(`update public.bank_webhook_events set next_attempt_at = now()
    where provider_item_id = ${literal(item.itemId)} and processed_at is null`);
  await scheduler();
  assert.deepEqual((await webhookEvents(item)).map(({ processed }) => processed), [true, true]);
  assert.equal((await connectionRow(connectionId)).needs_resync, false);
});

test("regression: an interrupted Plaid pagination persists nothing and a retry converges exactly once", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem();
  const { connectionId } = await connect(owner, item);
  assert.deepEqual([(await connectionRow(connectionId)).cursor, (await connectionRow(connectionId)).cursor_generation],
    [item.cursorAt(0), 1], "an empty history still stores Plaid's cursor");

  item.page({ added: [spend("d1", chk, 10, day(2)), spend("d2", chk, 20, day(3))] });
  item.page({ added: [spend("d3", chk, 30, day(4))] });
  item.page({ added: [spend("d4", chk, 40, day(5))], modified: [spend("d1", chk, 11, day(2))] });
  // Page 2 keeps failing through every client retry.
  item.fail("/transactions/sync", { cursor: item.cursorAt(1), response: plaidErrors.internal(), times: 4 });
  const failed = await syncSummary(connectionId);
  assert.deepEqual([failed.status, failed.errorCode, failed.inserted], ["error", "INTERNAL_SERVER_ERROR", 0]);
  assert.deepEqual(syncCursors(item).slice(-5), [item.cursorAt(0), ...Array(4).fill(item.cursorAt(1))]);
  let connection = await connectionRow(connectionId);
  assert.deepEqual([connection.cursor, connection.cursor_generation, connection.status, connection.item_status],
    [item.cursorAt(0), 1, "error", "degraded_unhealthy"], "the cursor never passes unpersisted pages");
  assert.deepEqual(await plaidRows(owner.id), [], "page 1 was not persisted on its own");

  const retried = await syncSummary(connectionId);
  assert.deepEqual([retried.status, retried.inserted], ["succeeded", 4]);
  let rows = byTxn(await plaidRows(owner.id));
  assert.deepEqual(Object.values(rows).map(({ txn: id, cents, deleted }) => [id, cents, deleted]),
    [["d1", 1100, false], ["d2", 2000, false], ["d3", 3000, false], ["d4", 4000, false]]);
  connection = await connectionRow(connectionId);
  assert.deepEqual([connection.cursor, connection.cursor_generation, connection.status, connection.item_status, connection.item_health_state, connection.error_code],
    [item.cursorAt(3), 2, "active", "active", "healthy", null], "\"Sync now\" is offered again after the good sync");

  // Plaid reports a mutation while paginating: the batch restarts from the stored cursor within the same run.
  item.page({ added: [spend("e1", chk, 5, day(6))] });
  item.page({ added: [spend("e2", chk, 6, day(7))] });
  item.fail("/transactions/sync", { cursor: item.cursorAt(4), response: plaidErrors.mutationDuringPagination() });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  assert.deepEqual(syncCursors(item).slice(-4), [item.cursorAt(3), item.cursorAt(4), item.cursorAt(3), item.cursorAt(4)]);
  assert.deepEqual(await sqlJson(`select count(*)::int as restarts from public.plaid_sync_events
    where bank_connection_id = ${literal(connectionId)} and event_type = 'pagination_restarted'`), [{ restarts: 1 }]);

  // Rate limiting is retried with backoff inside the same run.
  item.page({ added: [spend("f1", chk, 7, day(8))] });
  item.fail("/transactions/sync", { cursor: item.cursorAt(5), response: plaidErrors.rateLimit(), times: 2 });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");

  // A malformed Plaid body fails the run without persisting; the next run imports the page once.
  item.page({ added: [spend("g1", chk, 8, day(9))] });
  item.fail("/transactions/sync", { cursor: item.cursorAt(6), status: 200, raw: "<html>upstream</html>" });
  assert.equal((await syncSummary(connectionId)).status, "error");
  assert.equal((await connectionRow(connectionId)).cursor, item.cursorAt(6));
  assert.equal(byTxn(await plaidRows(owner.id)).g1, undefined);
  assert.equal((await syncSummary(connectionId)).status, "succeeded");

  rows = await plaidRows(owner.id);
  assert.deepEqual(visibleTxns(rows), ["d1", "d2", "d3", "d4", "e1", "e2", "f1", "g1"]);
  assert.equal(rows.length, 8, "every Plaid transaction is stored exactly once");
  connection = await connectionRow(connectionId);
  assert.deepEqual([connection.cursor, connection.status], [item.cursorAt(7), "active"]);
});

test("regression: concurrent syncs of one Item apply its batch once and keep a user's edit made mid-sync", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem();
  item.page({ added: [spend("h1", chk, 25, day(3), groceries)] });
  const { connectionId } = await connect(owner, item);
  const [h1] = await plaidRows(owner.id);
  assert.notEqual(h1.category, "entertainment");

  item.page({
    added: [spend("h2", chk, 5, day(4))],
    modified: [spend("h1", chk, 27, day(3), { ...groceries, merchant: "SYNTHETIC MARKET #2" })],
  });
  // Sync A holds the Item's sync lock while Plaid answers page 2.
  const gate = item.hold("/transactions/sync", { cursor: item.cursorAt(1) });
  const first = syncNow(connectionId);
  await gate.reached;
  let concurrent;
  try {
    concurrent = await syncSummary(connectionId);
    // The user recategorises and renames the row while A has it in memory.
    const edited = await call(owner, "update-expense", {
      expenseId: h1.id, updates: { category: "entertainment", merchant: "Corner shop (mine)" },
    });
    assert.equal(edited.status, 200, edited.text);
  } finally {
    gate.release();
  }
  const winner = await first;
  assert.equal(winner.status, 200, winner.text);
  assert.deepEqual([concurrent.status, concurrent.errorCode, concurrent.inserted], ["error", "SYNC_IN_PROGRESS", 0]);
  assert.deepEqual(winner.body.connections.map(({ status, inserted, updated }) => [status, inserted, updated]), [["succeeded", 1, 1]]);
  assert.equal(syncCursors(item).filter((cursor) => cursor === item.cursorAt(1)).length, 1, "only A paged Plaid");

  let rows = byTxn(await plaidRows(owner.id));
  assert.deepEqual(visibleTxns(Object.values(rows)), ["h1", "h2"]);
  assert.deepEqual([rows.h1.id, rows.h1.cents, rows.h1.category, rows.h1.merchant],
    [h1.id, 2700, "entertainment", "Corner shop (mine)"], "provider amount, user's category and merchant");
  assert.deepEqual(Object.keys(rows.h1.user_overrides).filter((key) => ["category", "merchant"].includes(key)).sort(),
    ["category", "merchant"]);
  const connection = await connectionRow(connectionId);
  assert.deepEqual([connection.cursor, connection.cursor_generation], [item.cursorAt(2), 2]);
  assert.deepEqual(await sqlJson(`select count(*)::int as batches from public.plaid_sync_events
    where bank_connection_id = ${literal(connectionId)} and event_type = 'batch_applied'`), [{ batches: 2 }]);
  assert.deepEqual(await sqlJson(`select status, error_code from public.bank_sync_audit
    where bank_connection_id = ${literal(connectionId)} and error_code is not null`),
  [{ status: "failed", error_code: "SYNC_IN_PROGRESS" }]);

  // Later provider modifications still keep the user's choices.
  item.page({ modified: [spend("h1", chk, 28, day(3), { primary: "GENERAL_MERCHANDISE", detailed: "GENERAL_MERCHANDISE_SUPERSTORES" })] });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  rows = byTxn(await plaidRows(owner.id));
  assert.deepEqual([rows.h1.cents, rows.h1.category, rows.h1.merchant], [2800, "entertainment", "Corner shop (mine)"]);

  // A cleared merchant is the user's choice too: the bank's next update of the row keeps it empty.
  item.page({ added: [spend("h3", chk, 9, day(5), groceries)] });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  const h3 = byTxn(await plaidRows(owner.id)).h3;
  assert.ok(h3.merchant, "the bank names a merchant");
  const cleared = await call(owner, "update-expense", { expenseId: h3.id, updates: { merchant: null } });
  assert.equal(cleared.status, 200, cleared.text);
  item.page({ modified: [spend("h3", chk, 10, day(5), groceries)] });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  rows = byTxn(await plaidRows(owner.id));
  assert.deepEqual([rows.h3.cents, rows.h3.merchant], [1000, null], "the bank's amount, no merchant");
});

test("regression: a login-required Item keeps its rows and cursor, is skipped by the scheduler and recovers after repair", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem();
  item.page({ added: [spend("j1", chk, 15, day(2))] });
  const { connectionId } = await connect(owner, item);

  item.page({ added: [spend("j2", chk, 16, day(3))] });
  item.fail("/transactions/sync", { cursor: item.cursorAt(1), response: plaidErrors.itemLoginRequired() });
  const failed = await syncSummary(connectionId);
  assert.deepEqual([failed.status, failed.errorCode, failed.error], ["error", "ITEM_LOGIN_REQUIRED", "Bank re-authentication is required"]);
  let connection = await connectionRow(connectionId);
  assert.deepEqual([connection.status, connection.item_status, connection.item_health_state, connection.error_code,
    connection.cursor, connection.cursor_generation], ["needs_reauth", "pending_relink", "unhealthy", "ITEM_LOGIN_REQUIRED", item.cursorAt(1), 1]);
  assert.equal(typeof connection.relink_state, "string");
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["j1"]);
  assert.equal((await call(owner, "plaid-item-control", { action: "request_refresh", connectionId })).status, 409);

  // The scheduler skips a link that needs the user, without calling Plaid.
  const syncCalls = item.calls("/transactions/sync").length;
  assert.equal((await deliver(transactionsWebhook(item))).status, 200);
  await drainJobs(connectionId);
  assert.equal(item.calls("/transactions/sync").length, syncCalls);
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["j1"]);

  // Plaid reports the login repaired: the Item is healthy again and the queued pages arrive once.
  assert.equal((await deliver({ webhook_type: "ITEM", webhook_code: "LOGIN_REPAIRED", item_id: item.itemId })).status, 200);
  await drainJobs(connectionId);
  connection = await connectionRow(connectionId);
  assert.deepEqual([connection.status, connection.item_status, connection.item_health_state, connection.relink_state,
    connection.error_code, connection.cursor], ["active", "active", "healthy", null, null, item.cursorAt(2)]);
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["j1", "j2"]);

  // An ITEM error webhook marks the link for reconnect without queueing a sync.
  const before = (await jobs(connectionId)).length;
  assert.equal((await deliver({ webhook_type: "ITEM", webhook_code: "ERROR", item_id: item.itemId,
    error: { error_code: "ITEM_LOGIN_REQUIRED", error_type: "ITEM_ERROR", error_message: "synthetic" } })).status, 200);
  connection = await connectionRow(connectionId);
  assert.deepEqual([connection.status, connection.item_status, connection.error_code], ["needs_reauth", "pending_relink", "ITEM_LOGIN_REQUIRED"]);
  assert.equal((await jobs(connectionId)).length, before);
});

test("regression: a bank's seven-day notice keeps the link syncing and the request to sign in again", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, connectionId } = await linkedRows(owner, ["n1"]);
  assert.equal((await deliver({ webhook_type: "ITEM", webhook_code: "PENDING_DISCONNECT", item_id: item.itemId })).status, 200);
  const state = async () => {
    const { status, item_status, item_health_state, relink_state, error_code } = await connectionRow(connectionId);
    return [status, item_status, item_health_state, relink_state, error_code];
  };
  const noticed = ["active", "active", "healthy", "required", "PENDING_DISCONNECT"];
  assert.deepEqual(await state(), noticed);
  item.page({ added: [spend("n2", chk, 12, day(5), groceries)] });
  assert.equal((await deliver(transactionsWebhook(item))).status, 200);
  await drainJobs(connectionId);
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["n1", "n2"]);
  assert.deepEqual(await state(), noticed, "a good sync does not clear the bank's notice");

  const link = await ok(owner, "plaid-create-link-token", { platform: "ios", countryCode: "US", mode: "reconnect", connectionId });
  await ok(owner, "plaid-item-control", {
    action: "update_mode_complete", connectionId, mode: link.modeUsed, updateCompletionNonce: link.updateCompletionNonce,
  });
  await drainJobs(connectionId);
  assert.deepEqual(await state(), ["active", "active", "healthy", null, null]);
});

test("regression: after a new bank sign-in the account of a deleted wallet stays off and is not offered to the apps", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, card } = bankItem({ card: 80 });
  item.page({ added: [spend("o1", chk, 10, day(3), groceries), spend("o2", card, 20, day(3), groceries)] });
  const { connectionId } = await connect(owner, item);
  const ids = Object.fromEntries((await bankAccounts(connectionId)).map((row) => [row.provider_account_id, row.id]));
  const wallet = async (name, linkedBankAccountId) => (await ok(owner, "save-wallet", {
    name, currency: "USD", openingBalanceCents: 0, linkedBankAccountId,
  })).data.id;
  const checking = await wallet("Synthetic checking", ids[chk]);
  await ok(owner, "delete-wallet", { accountId: await wallet("Synthetic card", ids[card]), confirmDestructiveDelete: true });
  const states = async () => Object.fromEntries((await bankAccounts(connectionId)).map((row) => [row.provider_account_id, row.status]));
  assert.deepEqual(await states(), { [chk]: "active", [card]: "disabled" });

  // The bank asks for a sign-in; the app reports every account Plaid Link names.
  assert.equal((await deliver({ webhook_type: "ITEM", webhook_code: "ERROR", item_id: item.itemId,
    error: { error_code: "ITEM_LOGIN_REQUIRED", error_type: "ITEM_ERROR", error_message: "synthetic" } })).status, 200);
  const link = await ok(owner, "plaid-create-link-token", { platform: "ios", countryCode: "US", mode: "reconnect", connectionId });
  const done = await ok(owner, "plaid-item-control", {
    action: "update_mode_complete", connectionId, mode: link.modeUsed, updateCompletionNonce: link.updateCompletionNonce,
    selectedAccounts: [{ id: chk }, { id: card }],
  });
  assert.deepEqual(done.accounts.map(({ id, linkedWallet }) => [id, linkedWallet?.id ?? null]), [[ids[chk], checking]]);
  await drainJobs(connectionId);
  assert.deepEqual(await states(), { [chk]: "active", [card]: "disabled" });
  assert.equal((await connectionRow(connectionId)).status, "active");
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["o1"]);
});

// Pocket spend as both app readers report it (Desktop v3, Mobile v4).
async function pocketSpend(user, name) {
  const args = { p_user_id: user.id, p_scope: "personal", p_budget_month: MONTH, p_household_id: null, p_currency: "USD",
    p_include_projected_recurring: false };
  const [desktop, mobile] = await Promise.all(["get_pockets_month_v3", "get_pockets_month_v4"]
    .map(async (rpc) => unwrap(await user.client.rpc(rpc, args))));
  const spent = (snapshot) => snapshot.envelopes.find((envelope) => envelope.name === name)?.spent_cents;
  assert.equal(spent(desktop), spent(mobile), "Desktop and Mobile month reads agree");
  return spent(mobile);
}
const walletBalance = async (user, walletId) => {
  const wallet = (await ok(user, "list-wallets", { currency: "USD" })).data.find(({ id }) => id === walletId);
  return wallet && [wallet.current_balance_cents, wallet.has_provider_balance];
};

test("regression: a bank-linked wallet follows the provider balance, Pockets count posted bank rows once, and wallet deletion hides later rows", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, card } = bankItem({ checking: 1500.25, card: 320.1 });
  item.page({ added: [
    spend("k1", chk, 25, day(3), groceries),
    spend("k2", chk, 12.34, day(5), { ...groceries, pending: true }),
    spend("k3", card, 40, day(4), groceries),
    spend("k4", chk, -2000, day(1), { primary: "INCOME", detailed: "INCOME_WAGES", name: "Synthetic payroll" }),
  ] });
  const { connectionId } = await connect(owner, item);
  const [cardAccount, chkAccount] = (await bankAccounts(connectionId)).map(({ id }) => id);
  const category = byTxn(await plaidRows(owner.id)).k1.category;
  assert.equal(byTxn(await plaidRows(owner.id)).k3.category, category);

  // Each account's rows are in the wallet the connection made for it. An older
  // app that still asks for a wallet of its own gets that one.
  await ok(owner, "save-wallet", { name: "Synthetic cash", currency: "USD", openingBalanceCents: 0, isDefault: true });
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic checking", currency: "USD", openingBalanceCents: 0, linkedBankAccountId: chkAccount,
  })).data;
  const [cardWallet] = await sqlJson(`select id from public.accounts where linked_bank_account_id = ${literal(cardAccount)}`);
  let rows = byTxn(await plaidRows(owner.id));
  assert.deepEqual(["k1", "k2", "k3", "k4"].map((id) => rows[id].account_id), [wallet.id, wallet.id, cardWallet.id, wallet.id]);
  assert.deepEqual(await walletBalance(owner, wallet.id), [150_025, true]);

  const plan = unwrap(await owner.client.rpc("save_pockets_month_v1", {
    p_user_id: owner.id, p_scope: "personal", p_household_id: null, p_period_month: MONTH, p_currency: "USD",
    p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: { totalBudgetCents: 20_000, pockets: [{ id: "optimistic-bank", name: "Bank spend", budgetAmountCents: 20_000, categories: [category] }] },
  }));
  assert.equal(plan.success, true, JSON.stringify(plan));
  // k1 25.00 + k3 40.00; the pending k2 is not spending yet.
  assert.equal(await pocketSpend(owner, "Bank spend"), 6500);

  // Next sync: k2 posts at 12.50, k3 is corrected to 41.00, k1 is removed, the balance drops.
  item.accounts[0].balances.current = 1462.75;
  item.page({
    added: [spend("k2-posted", chk, 12.5, day(5), { ...groceries, pendingId: "k2" })],
    modified: [spend("k3", card, 41, day(4), groceries)],
    removed: ["k1"],
  });
  assert.equal((await deliver(transactionsWebhook(item))).status, 200);
  await drainJobs(connectionId);
  rows = byTxn(await plaidRows(owner.id));
  assert.deepEqual(visibleTxns(Object.values(rows)), ["k2-posted", "k3", "k4"]);
  assert.equal(rows["k2-posted"].account_id, wallet.id, "the posted row keeps its wallet");
  // k2 12.50 + k3 41.00; the removed k1 and the earlier pending amount are gone.
  assert.equal(await pocketSpend(owner, "Bank spend"), 5350);
  assert.deepEqual(await walletBalance(owner, wallet.id), [146_275, true]);

  // Deleting the wallet disables its bank account but keeps the card's link alive.
  const { data: deleted } = await ok(owner, "delete-wallet", { accountId: wallet.id, confirmDestructiveDelete: true });
  assert.deepEqual([deleted.bank.linkedBankAccountId, deleted.bank.bankAccountStatus, deleted.bank.bankConnectionStatus],
    [chkAccount, "disabled", "kept_shared_connection"]);
  assert.equal(item.calls("/item/remove").length, 0);
  const afterDelete = byTxn(await plaidRows(owner.id));
  assert.deepEqual(visibleTxns(Object.values(afterDelete)), ["k3"], "the wallet's transactions went with it");
  assert.equal(await pocketSpend(owner, "Bank spend"), 4100);

  // Later syncs keep the disabled account's rows hidden, never resurrect deleted ones, and continue for the card.
  item.page({
    added: [spend("k5", chk, 7, day(7), groceries), spend("k6", card, 3, day(7), groceries)],
    modified: [spend("k2-posted", chk, 12.6, day(5), { ...groceries, pendingId: "k2" })],
  });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  rows = byTxn(await plaidRows(owner.id));
  assert.deepEqual(visibleTxns(Object.values(rows)), ["k3", "k6"]);
  assert.deepEqual([rows.k5.deleted, rows.k5.deleted_reason], [true, "bank_account_inactive"]);
  assert.equal(rows["k2-posted"].deleted, true);
  assert.equal(await pocketSpend(owner, "Bank spend"), 4400);
  const accountStates = Object.fromEntries((await bankAccounts(connectionId)).map(({ id, status }) => [id, status]));
  assert.deepEqual([accountStates[chkAccount], accountStates[cardAccount]], ["disabled", "active"]);
  assert.equal((await connectionRow(connectionId)).status, "active");
});

test("regression: \"No wallet\" on bank rows and generated series survives the next sync", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem();
  item.page({ added: ["w1", "w2", "w3", "w6"].map((id, index) => spend(id, chk, 10 + index, day(3), groceries)) });
  const { connectionId } = await connect(owner, item);
  const [{ id: chkAccount }] = await bankAccounts(connectionId);
  const linked = (await ok(owner, "save-wallet", {
    name: "Synthetic checking", currency: "USD", openingBalanceCents: 0, linkedBankAccountId: chkAccount,
  })).data.id;
  const wallets = async (...ids) => {
    const rows = byTxn(await plaidRows(owner.id));
    return ids.map((id) => rows[id].account_id);
  };
  item.page({ added: ["w4", "w5"].map((id) => spend(id, chk, 20, day(4), groceries)) });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  assert.deepEqual(await wallets("w1", "w2", "w3", "w4", "w5"), Array(5).fill(linked));
  const seriesId = randomUUID();
  await sql(`insert into public.expenses (id, user_id, account_id, date, amount_cents, currency, type, category, merchant,
    is_recurring, recurrence_rule, provider_fields, idempotency_key) values (${literal(seriesId)}, ${literal(owner.id)},
    ${literal(linked)}, '2027-02-01', 1500, 'USD', 'expense', 'utilities', 'Synthetic Telecom', true,
    '{"frequency":"monthly","interval":1,"anchor_date":"2027-02-01"}'::jsonb,
    ${literal(JSON.stringify({ source: "plaid_recurring_template", provider: "plaid", bank_account_id: chkAccount }))}::jsonb,
    ${literal(`bank-recurring:v1:plaid:${chkAccount}:synthetic`)})`);

  const ids = byTxn(await plaidRows(owner.id));
  await ok(owner, "update-expense", { expenseId: ids.w1.id, updates: { account_id: null } });
  await ok(owner, "update-expense", { expenseId: ids.w4.id, updates: { account_id: null } });
  await ok(owner, "update-transactions-batch", { transactionIds: [ids.w2.id, ids.w5.id], currencies: ["USD"], updates: { account_id: null } });
  await ok(owner, "update-expense", { expenseId: seriesId, updates: { account_id: null } });
  // The dollar wallet cannot hold euros and there is no euro wallet: the row
  // is left without one, and the sync must neither fail nor put it back.
  await ok(owner, "update-expense", { expenseId: ids.w6.id, updates: { currency: "EUR" } });
  assert.deepEqual(await wallets("w6"), [null]);
  // A later edit of something else keeps the choice.
  await ok(owner, "update-expense", { expenseId: ids.w1.id, updates: { raw_text: "Synthetic note" } });
  assert.deepEqual(await wallets("w1", "w2", "w3", "w4", "w5"), [null, null, linked, null, null]);

  item.page({ modified: ["w1", "w2", "w3", "w4", "w5", "w6"].map((id) => spend(id, chk, 30, day(5), groceries)) });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  assert.equal(byTxn(await plaidRows(owner.id)).w1.cents, 3000, "the sync did update the rows");
  assert.deepEqual(await wallets("w6"), [null]);
  assert.deepEqual(await wallets("w1", "w2", "w3", "w4", "w5"), [null, null, linked, null, null]);
  assert.deepEqual(await sqlJson(`select account_id, deleted_at from public.expenses where id = ${literal(seriesId)}`),
    [{ account_id: null, deleted_at: null }]);

  // Choosing the wallet again also holds.
  await ok(owner, "update-expense", { expenseId: ids.w1.id, updates: { account_id: linked } });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  assert.deepEqual(await wallets("w1"), [linked]);
});

// Rows of one checking account and its linked wallet, with a sync that changes them all.
async function linkedRows(owner, ids, extra = () => groceries, date = () => day(3), householdId = null) {
  const { item, chk } = bankItem();
  const page = (kind, amount) => item.page({ [kind]: ids.map((id, index) => spend(id, chk, amount, date(index), extra(id))) });
  page("added", 20);
  const { connectionId } = await connect(owner, item, householdId ? { targetHouseholdId: householdId } : {});
  const [{ id: bankAccountId }] = await bankAccounts(connectionId);
  const linked = (await ok(owner, "save-wallet", {
    name: "Synthetic checking", currency: "USD", openingBalanceCents: 0, linkedBankAccountId: bankAccountId,
    ...(householdId && { householdId }),
  })).data.id;
  const change = async (amount) => {
    page("modified", amount);
    return (await syncSummary(connectionId)).status;
  };
  const rows = async () => byTxn(await plaidRows(owner.id));
  return { item, chk, connectionId, linked, change, rows };
}

test("regression: bank rows moved to another wallet stay there and never stop the sync", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { linked, change, rows } = await linkedRows(owner, ["m1", "m2", "m3"]);
  const other = (await ok(owner, "save-wallet", { name: "Synthetic cash", currency: "USD", openingBalanceCents: 0 })).data.id;
  const before = await rows();
  await ok(owner, "update-expense", { expenseId: before.m1.id, updates: { account_id: other } });
  await ok(owner, "update-transactions-batch", { transactionIds: [before.m2.id], currencies: ["USD"], updates: { account_id: other } });
  for (const amount of [30, 31]) {
    assert.equal(await change(amount), "succeeded");
    const after = await rows();
    assert.deepEqual(["m1", "m2", "m3"].map((id) => [after[id].account_id, after[id].cents]),
      [[other, amount * 100], [other, amount * 100], [linked, amount * 100]]);
  }
});

test("regression: a bank row moved to a Space stays there and never stops the sync", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [member]);
  const { change, rows } = await linkedRows(owner, ["s1", "s2"]);
  await ok(owner, "update-expense", { expenseId: (await rows()).s1.id, updates: { household_id: householdId } });
  const scope = async () => (await sqlJson(`select household_id, account_id from public.expenses where user_id = ${literal(owner.id)}
    and provider_transaction_id = 's1'`))[0];
  const moved = await scope();
  assert.equal(moved.household_id, householdId);
  assert.equal(await change(30), "succeeded");
  assert.deepEqual(await scope(), moved);
  assert.equal((await rows()).s2.cents, 3000);
});

const scopes = async (owner, ...ids) => {
  const rows = byTxn(await sqlJson(`select provider_transaction_id as txn, household_id, account_id, amount_cents::int as cents
    from public.expenses where user_id = ${literal(owner.id)} and provider = 'plaid'`));
  return ids.map((id) => [rows[id].household_id, rows[id].account_id, rows[id].cents]);
};

test("regression: a Space's bank row moved to Personal stays there and never stops the sync", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const householdId = await sharedSpace(owner, [await actor()]);
  const { linked, change, rows } = await linkedRows(owner, ["p1", "p2", "p3"], undefined, undefined, householdId);
  const cash = (await ok(owner, "save-wallet", { name: "Synthetic cash", currency: "USD", openingBalanceCents: 0 })).data.id;
  const { p1, p2 } = await rows();
  await ok(owner, "update-expense", { expenseId: p1.id, updates: { household_id: null, account_id: null } });
  await ok(owner, "update-expense", { expenseId: p2.id, updates: { household_id: null, account_id: cash } });
  for (const amount of [30, 31]) {
    assert.equal(await change(amount), "succeeded");
    assert.deepEqual(await scopes(owner, "p1", "p2", "p3"),
      [[null, null, amount * 100], [null, cash, amount * 100], [householdId, linked, amount * 100]]);
  }
});

test("regression: the bank link of somebody who left the Space is disconnected; its wallet and entries stay there", { timeout: 300_000 }, async () => {
  const owner = await actor();
  const banker = await actor();
  const householdId = await sharedSpace(owner, [banker]);
  // Only an owner or admin may connect a bank in a Space.
  await sql(`update public.household_members set role = 'admin'
    where household_id = ${literal(householdId)} and user_id = ${literal(banker.id)}`);
  await grantPlus(banker.id);
  const { item, chk, connectionId, linked } = await linkedRows(banker, ["l1", "l2"], undefined, undefined, householdId);
  assert.equal((await connectionRow(connectionId)).removed, false);

  // Leaving is the app's own delete of the membership; then the bank reports more.
  unwrap(await banker.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", banker.id).select("id"));
  item.page({ added: [spend("l3", chk, 40, day(4), groceries)] });
  assert.equal((await deliver(transactionsWebhook(item))).status, 200);
  await drainJobs(connectionId);

  const link = await connectionRow(connectionId);
  assert.deepEqual([link.removed, link.status, link.access_token_encrypted], [true, "disabled", null]);
  assert.equal(item.calls("/item/remove").length, 1);
  assert.deepEqual(await sqlJson(`select household_id, linked_bank_account_id, is_archived from public.accounts where id = ${literal(linked)}`),
    [{ household_id: householdId, linked_bank_account_id: null, is_archived: false }]);
  assert.deepEqual(visibleTxns(await plaidRows(banker.id)), ["l1", "l2"]);
});

test("regression: a bank row moved to a Space before its account had a wallet is not pulled into the wallet linked later", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const shared = await sharedSpace(owner, [await actor()]);
  // Nothing is split in a private Space, so only the recorded move marks the row.
  const own = await sharedSpace(owner, [], { name: "Synthetic private Space" });
  await sql(`update public.households set is_portfolio = true where id = ${literal(own)}`);
  const ids = ["l1", "l2", "l3"];
  const { item, chk } = bankItem();
  const page = (kind, amount) => item.page({ [kind]: ids.map((id) => spend(id, chk, amount, day(3), groceries)) });
  page("added", 20);
  const { connectionId } = await connect(owner, item);
  // Up to 6.0.5 an account had no wallet when the user left before its review page made one.
  const [{ id: linkedBankAccountId }] = await bankAccounts(connectionId);
  await sql(`update public.expenses set account_id = null where user_id = ${literal(owner.id)};
    delete from public.accounts where linked_bank_account_id = ${literal(linkedBankAccountId)};`);
  const before = byTxn(await plaidRows(owner.id));
  await ok(owner, "update-expense", { expenseId: before.l1.id, updates: { household_id: own } });
  await ok(owner, "update-expense", { expenseId: before.l2.id, updates: { household_id: shared } });
  const expected = (wallet, amount) => [[own, null, amount], [shared, null, amount], [null, wallet, amount]];
  const shares = async () => (await sqlJson(`select line.amount_cents::int as cents from public.expense_split_lines line
    join public.expenses e on e.split_group_id = line.split_group_id where e.id = ${literal(before.l2.id)}`)).map(({ cents }) => cents);
  assert.deepEqual(await scopes(owner, ...ids), expected(null, 2000));
  assert.deepEqual(await shares(), [1000, 1000]);
  // The next sync makes the wallet.
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  const [{ id: linked }] = await sqlJson(`select id from public.accounts where linked_bank_account_id = ${literal(linkedBankAccountId)}`);
  assert.deepEqual(await scopes(owner, ...ids), expected(linked, 2000));
  page("modified", 30);
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  assert.deepEqual(await scopes(owner, ...ids), expected(linked, 3000));
  assert.deepEqual(await shares(), [1500, 1500], "nothing is settled yet, so the shares follow the bank's amount");
});

const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
const gym = { primary: "PERSONAL_CARE", detailed: "PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS", merchant: "Synthetic Gym" };

test("regression: archiving a bank-linked wallet does not stop the refresh of its detected recurring series", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, connectionId, linked } = await linkedRows(owner, ["g1", "g2", "g3", "g4"], () => gym, (index) => daysAgo(95 - 30 * index));
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  const series = () => sqlJson(`select id, account_id, deleted_reason, idempotency_key as key from public.expenses where user_id = ${literal(owner.id)}
    and is_recurring and idempotency_key like 'bank-recurring:v1:pattern:%'`);
  const pending = async () => (await sqlJson(`select plaid_recurring_refresh_pending as pending from public.bank_connections
    where id = ${literal(connectionId)}`))[0].pending;
  const [detected, ...more] = await series();
  assert.deepEqual([more.length, detected?.account_id, detected?.deleted_reason, await pending()], [0, linked, null, false]);
  assert(detected.key.includes("|fitness & gym|"), "the key names the category of the bank's code, as in every release before");
  await ok(owner, "archive-wallet", { accountId: linked });
  item.page({ added: [spend("g5", chk, 12, daysAgo(1), groceries)] });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  assert.deepEqual([await pending(), await series()], [false, [{ ...detected, account_id: null }]]);
});

test("regression: a detected series in another currency than the linked wallet's does not stop the refresh", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { connectionId } = await linkedRows(owner, ["e1", "e2", "e3", "e4"], () => ({ ...gym, currency: "EUR" }), (index) => daysAgo(95 - 30 * index));
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  assert.deepEqual(await sqlJson(`select account_id, currency from public.expenses where user_id = ${literal(owner.id)}
    and is_recurring and deleted_at is null and idempotency_key like 'bank-recurring:v1:pattern:%'`), [{ account_id: null, currency: "EUR" }]);
  assert.deepEqual(await sqlJson(`select plaid_recurring_refresh_pending as pending from public.bank_connections
    where id = ${literal(connectionId)}`), [{ pending: false }]);
});

test("regression: bank rows in an archived wallet keep it when the bank changes them", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, connectionId, linked, change, rows } = await linkedRows(owner, ["a1"]);
  await ok(owner, "archive-wallet", { accountId: linked });
  assert.equal(await change(30), "succeeded");
  const { a1 } = await rows();
  assert.deepEqual([a1.cents, a1.account_id], [3000, linked]);
  // Reported in another currency since, it cannot stay in that wallet.
  item.page({ modified: [spend("a1", chk, 27, day(3), { ...groceries, currency: "EUR" })] });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  const { a1: euros } = await rows();
  assert.deepEqual([euros.cents, euros.currency, euros.account_id], [2700, "EUR", null]);
});

test("regression: deleting a bank-linked wallet while a sync is in flight leaves its account disabled and its new rows hidden", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk, card } = bankItem({ checking: 900, card: 50 });
  item.page({ added: [spend("q1", chk, 11, day(2)), spend("q0", card, 4, day(2))] });
  const { connectionId } = await connect(owner, item);
  const [, chkAccount] = (await bankAccounts(connectionId)).map(({ id }) => id);
  await ok(owner, "save-wallet", { name: "Synthetic cash", currency: "USD", openingBalanceCents: 0, isDefault: true });
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic checking", currency: "USD", openingBalanceCents: 0, linkedBankAccountId: chkAccount,
  })).data;

  item.page({ added: [spend("q3", card, 6, day(3))] });
  // The sync has read the accounts and linked wallets and is waiting on Plaid's page.
  const gate = item.hold("/transactions/sync", { cursor: item.cursorAt(1) });
  const inFlight = syncNow(connectionId);
  await gate.reached;
  let deleted;
  try {
    deleted = (await ok(owner, "delete-wallet", { accountId: wallet.id, confirmDestructiveDelete: true })).data;
  } finally {
    gate.release();
  }
  assert.deepEqual([deleted.bank.bankAccountStatus, deleted.bank.bankConnectionStatus], ["disabled", "kept_shared_connection"]);
  const reply = await inFlight;
  assert.equal(reply.status, 200, reply.text);

  // Whatever the in-flight sync did, the user's deletion stands.
  const accountStates = Object.fromEntries((await bankAccounts(connectionId)).map(({ id, status }) => [id, status]));
  assert.equal(accountStates[chkAccount], "disabled", "the in-flight sync must not re-enable the account");
  item.page({ added: [spend("q4", chk, 5, day(4)), spend("q5", card, 7, day(4))] });
  await syncSummary(connectionId);
  const rows = byTxn(await plaidRows(owner.id));
  assert.deepEqual(visibleTxns(Object.values(rows)), ["q0", "q3", "q5"], "the card keeps syncing; the deleted wallet's account stays hidden");
  assert.deepEqual([rows.q4.deleted, rows.q4.deleted_reason], [true, "bank_account_inactive"]);
  assert.equal(rows.q1.deleted, true, "the wallet's own row went with it");
  assert.equal((await connectionRow(connectionId)).cursor, item.cursorAt(3));
});

test("integration: offboarding cleanup removes only the named user's Items at Plaid and clears their secrets", { timeout: 300_000 }, async () => {
  const [leaving, other] = [await actor(), await actor()];
  await Promise.all([grantPlus(leaving.id), grantPlus(other.id)]);
  const mine = bankItem();
  const theirs = bankItem();
  mine.item.page({ added: [spend("o1", mine.chk, 9, day(2))] });
  const linkMine = (await connect(leaving, mine.item)).connectionId;
  const linkTheirs = (await connect(other, theirs.item)).connectionId;
  const theirsBefore = await connectionRow(linkTheirs);

  const reply = await ok(null, "plaid-user-offboarding-cleanup", {
    userId: leaving.id, connections: [{ connectionId: linkMine }, { connectionId: linkTheirs }],
  }, internal());
  assert.equal(reply.success, true);
  assert.deepEqual([mine.item.calls("/item/remove").length, theirs.item.calls("/item/remove").length], [1, 0]);
  const removed = await connectionRow(linkMine);
  assert.deepEqual([removed.status, removed.item_status, removed.removed, removed.access_token_encrypted],
    ["disabled", "removed", true, null]);
  // Every Link completion leaves a completed, token-free exchange escrow; only the
  // named user's link gets an offboarding job.
  assert.deepEqual(await sqlJson(`select connection_id = ${literal(linkMine)} as mine, reason, status,
      access_token_encrypted is null and plaid_access_token_encrypted is null as sanitized
    from public.plaid_offboarding_jobs where connection_id in (${literal(linkMine)}, ${literal(linkTheirs)})
    order by mine, reason`), [
    { mine: false, reason: "orphan_exchange_escrow", status: "completed", sanitized: true },
    { mine: true, reason: "offboarding_cleanup_request", status: "completed", sanitized: true },
    { mine: true, reason: "orphan_exchange_escrow", status: "completed", sanitized: true },
  ], "another user's link is never queued");
  assert.deepEqual(await connectionRow(linkTheirs), theirsBefore);
  // The leaving user's history stays readable, detached from the removed bank account.
  assert.deepEqual((await plaidRows(leaving.id)).map(({ txn: id, deleted, bank_account_id: bank }) => [id, deleted, bank]),
    [["o1", false, null]]);
});

test("integration: users cannot reach another user's bank link, and a disconnect removes the Item once and ignores later webhooks", { timeout: 300_000 }, async () => {
  const [ownerA, ownerB] = [await actor(), await actor()];
  await Promise.all([grantPlus(ownerA.id), grantPlus(ownerB.id)]);
  const a = bankItem();
  const b = bankItem();
  a.item.page({ added: [spend("m1", a.chk, 30, day(2))] });
  b.item.page({ added: [spend("n1", b.chk, 31, day(2))] });
  const linkA = (await connect(ownerA, a.item)).connectionId;
  const linkB = (await connect(ownerB, b.item)).connectionId;
  const [accountA] = await bankAccounts(linkA);
  const [rowA] = await plaidRows(ownerA.id);
  const snapshotB = async () => ({ connection: await connectionRow(linkB), rows: await plaidRows(ownerB.id), jobs: await jobs(linkB) });
  const beforeB = await snapshotB();

  // B can neither trigger, manage nor read A's link, accounts or rows.
  assert.deepEqual(await refused(ownerB, "plaid-sync-transactions", { connectionId: linkA }, 404), { error: "No bank connections found" });
  assert.deepEqual(await refused(ownerB, "plaid-sync-transactions", { bankAccountId: accountA.id }, 404), { error: "Bank account not found" });
  for (const action of ["remove_item", "request_refresh"]) {
    assert.equal((await call(ownerB, "plaid-item-control", { action, connectionId: linkA })).status, 404, action);
  }
  // Direct reads are refused outright or filtered by RLS.
  for (const [table, id] of [["bank_connections", linkA], ["bank_accounts", accountA.id], ["expenses", rowA.id]]) {
    const { data, error } = await ownerB.client.from(table).select("id").eq("id", id);
    assert(error?.code === "42501" || (error === null && data.length === 0), `${table}: ${JSON.stringify({ data, error })}`);
  }
  const hijack = await call(ownerB, "update-expense", { expenseId: rowA.id, updates: { amount_cents: 1 } });
  assert.notEqual(hijack.status, 200, hijack.text);
  // A direct table write is refused or matches nothing under RLS.
  await ownerB.client.from("bank_connections").update({ cursor: "hijacked" }).eq("id", linkA);
  await ownerB.client.from("expenses").update({ amount_cents: 1 }).eq("id", rowA.id);
  assert.equal((await connectionRow(linkA)).cursor, a.item.cursorAt(1));
  assert.deepEqual(await plaidRows(ownerA.id), [rowA], "A's row is unchanged");
  assert.equal(a.item.calls("/transactions/sync").length, 1, "nothing B did reached A's Item");

  // A webhook for A's Item queues work for A only.
  a.item.page({ added: [spend("m2", a.chk, 32, day(3))] });
  assert.equal((await deliver(transactionsWebhook(a.item))).status, 200);
  assert.deepEqual((await jobs(linkA)).map(({ status }) => status), ["completed", "pending"]);
  assert.deepEqual(await snapshotB(), beforeB);

  // Disconnect: Plaid removes the Item once; history stays, the link and its secrets go.
  const removed = await ok(ownerA, "plaid-item-control", { action: "remove_item", connectionId: linkA });
  assert.equal(removed.success, true);
  assert.equal(a.item.calls("/item/remove").length, 1);
  const connection = await connectionRow(linkA);
  assert.deepEqual([connection.status, connection.item_status, connection.removed, connection.access_token_encrypted],
    ["disabled", "removed", true, null]);
  assert.deepEqual(await sqlJson(`select token_type from public.bank_connection_tokens where bank_connection_id = ${literal(linkA)}`), []);
  assert.deepEqual(await bankAccounts(linkA), []);
  assert.deepEqual((await jobs(linkA)).map(({ status }) => status), ["completed", "failed"], "the queued sync is cancelled");
  const kept = await plaidRows(ownerA.id);
  assert.deepEqual(kept.map(({ txn: id, cents, deleted, bank_account_id: bank }) => [id, cents, deleted, bank]), [["m1", 3000, false, null]]);

  assert.deepEqual((await ok(ownerA, "plaid-item-control", { action: "remove_item", connectionId: linkA })).alreadyRemoved, true);
  assert.equal(a.item.calls("/item/remove").length, 1);
  assert.deepEqual((await deliver(transactionsWebhook(a.item))).body, { received: true, ignored: true });
  assert.deepEqual((await jobs(linkA)).map(({ status }) => status), ["completed", "failed"]);
  assert.deepEqual(await refused(ownerA, "plaid-sync-transactions", { connectionId: linkA }, 404), { error: "No bank connections found" });
  assert.equal(a.item.calls("/transactions/sync").length, 1);
  assert.deepEqual(await plaidRows(ownerA.id), kept);
  assert.deepEqual(await snapshotB(), beforeB, "B's link never changed");
});

test("regression: a removed bank payment frees its recurring slot; a replacement, a re-report and a hand-recorded payment (\"confirm-recurring-occurrence\") each pay it once", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem();
  item.page({ added: [spend("rent-1", chk, 40, day(5))] });
  const { connectionId } = await connect(owner, item);
  const [bank] = await bankAccounts(connectionId);
  const [first] = await plaidRows(owner.id);
  // The series as the recurring refresh stores one for this account.
  const series = (await ok(owner, "save-expense", {
    amount: 40, category: "housing", currency: "USD", accountId: null, categoryAlreadyResolved: true,
    idempotencyKey: randomUUID(), date: day(5), isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day(5) },
  })).data;
  await sql(`update public.expenses set provider_fields = jsonb_build_object('source', 'plaid_recurring_template',
    'bank_account_id', ${literal(bank.id)}, 'transaction_ids', '["rent-1", "rent-2"]'::jsonb) where id = ${literal(series.id)}`);
  const slot = async () => (await sqlJson(`select status, actual_transaction_id as payment, amount_cents::int as cents
    from public.recurring_occurrences where recurring_id = ${literal(series.id)} and scheduled_occurrence_date = ${literal(day(5))}`))[0];
  const linked = async () => (await sqlJson(`select id from public.expenses
    where parent_recurring_id = ${literal(series.id)} and deleted_at is null`)).map(({ id }) => id);
  const sync = async (page) => { item.page(page); await syncSummary(connectionId); };
  const paidBy = async (id, cents, label) => {
    assert.deepEqual(await slot(), { status: "confirmed", payment: id, cents }, label);
    assert.deepEqual(await linked(), [id], `${label}: one live payment`);
  };

  await sync({ added: [spend("other-1", chk, 7, day(20))] });
  await paidBy(first.id, 4000, "the bank payment pays the slot");

  // Removed and replaced in one sync: the replacement pays the slot at once.
  await sync({ removed: ["rent-1"], added: [spend("rent-2", chk, 41, day(6))] });
  const second = byTxn(await plaidRows(owner.id))["rent-2"];
  await paidBy(second.id, 4100, "the replacement");

  // Removed without a replacement: unpaid, and paid again when it is re-reported.
  await sync({ removed: ["rent-2"] });
  assert.deepEqual([await slot(), await linked()], [{ status: "pending", payment: null, cents: null }, []]);
  await sync({ added: [spend("rent-2", chk, 41, day(6))] });
  await paidBy(second.id, 4100, "the re-reported payment");

  // Recorded by hand after a removal, then re-reported: still one payment.
  await sync({ removed: ["rent-2"] });
  const id = randomUUID();
  await ok(owner, "confirm-recurring-occurrence", { recurringId: series.id, scheduledOccurrenceDate: day(5), paidDate: day(6),
    amount: 41, accountId: second.account_id, clientRecordId: id, idempotencyKey: randomUUID() });
  await paidBy(id, 4100, "the hand-recorded payment");
  await sync({ added: [spend("rent-2", chk, 41, day(6))] });
  await paidBy(id, 4100, "the hand-recorded payment after the re-report");
  assert.deepEqual((await sqlJson(`select amount_cents::int as cents from public.expenses where user_id = ${literal(owner.id)}
    and is_recurring is not true and deleted_at is null order by 1`)).map(({ cents }) => cents), [700, 4100], "nothing is counted twice");
});

test("regression: a stranger's row cannot stop the bank sync of the series it names; beside an older such row every payment arrives, and the bill is paid by itself once the row is unlinked (\"bank-sync-processor\")", { timeout: 300_000 }, async () => {
  const stranger = await actor();
  // A connected bank whose next sync pays a tracked series and brings one more payment.
  const setup = async () => {
    const owner = await actor();
    await grantPlus(owner.id);
    const { item, chk } = bankItem();
    item.page({ added: [spend("rent-1", chk, 40, day(5))] });
    const { connectionId } = await connect(owner, item);
    const [bank] = await bankAccounts(connectionId);
    const series = (await ok(owner, "save-expense", {
      amount: 40, category: "housing", currency: "USD", accountId: null, categoryAlreadyResolved: true,
      idempotencyKey: randomUUID(), date: day(5), isRecurring: true,
      recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: day(5) },
    })).data;
    await sql(`update public.expenses set provider_fields = jsonb_build_object('source', 'plaid_recurring_template',
      'bank_account_id', ${literal(bank.id)}, 'transaction_ids', '["rent-1"]'::jsonb) where id = ${literal(series.id)}`);
    item.page({ added: [spend("other-1", chk, 7, day(20))] });
    return { owner, connectionId, series };
  };
  const state = async ({ owner, connectionId, series }) => {
    const { status, item_health_state: health, error_code: error } = await connectionRow(connectionId);
    const [slot] = await sqlJson(`select status from public.recurring_occurrences where recurring_id = ${literal(series.id)}
      and scheduled_occurrence_date = ${literal(day(5))}`);
    return { status, health, error, rows: visibleTxns(await plaidRows(owner.id)), slot: slot?.status ?? null };
  };
  const synced = { status: "active", health: "healthy", error: null, rows: ["other-1", "rent-1"], slot: "confirmed" };

  const guarded = await setup();
  const attack = await stranger.client.from("expenses").insert({
    id: randomUUID(), user_id: stranger.id, date: day(5), amount_cents: 1, currency: "USD", category: "groceries",
    type: "expense", is_recurring: false, parent_recurring_id: guarded.series.id, scheduled_occurrence_date: day(5),
  });
  await syncNow(guarded.connectionId);
  assert.deepEqual({ attack: attack.error?.code ?? "accepted", ...await state(guarded) }, { attack: "42501", ...synced });

  // Such a row stored before the guard existed: only the bill waits.
  const stopped = await setup();
  const id = randomUUID();
  await sql(`begin; set local session_replication_role = replica;
    insert into public.expenses (id, user_id, date, amount_cents, currency, category, type, is_recurring,
      parent_recurring_id, scheduled_occurrence_date)
    values (${literal(id)}, ${literal(stranger.id)}, ${literal(day(5))}, 1, 'USD', 'groceries', 'expense', false,
      ${literal(stopped.series.id)}, ${literal(day(5))}); commit;`);
  for (const attempt of ["first", "second"]) {
    await syncNow(stopped.connectionId);
    assert.deepEqual(await state(stopped), { ...synced, slot: null }, `${attempt} sync`);
  }
  // Unlinked by an operator; the scheduler's daily sync then pays the bill with no other help.
  await sql(`update public.expenses set parent_recurring_id = null, scheduled_occurrence_date = null where id = ${literal(id)}`);
  await sql(`update public.bank_connections set last_successful_sync_at = now() - interval '25 hours' where id = ${literal(stopped.connectionId)}`);
  for (let round = 0; round < 6 && (await state(stopped)).slot === null; round += 1) {
    await ok(null, "bank-sync-processor", {}, internal());
  }
  assert.deepEqual(await state(stopped), synced);
});

test("regression: a disconnected bank keeps its wallet's balance; reconnecting it uses that wallet and imports only newer transactions (\"plaid-item-control\")", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const institutionId = `ins_${randomUUID().slice(0, 8)}`;
  const link = (current, extra = {}) => {
    const chk = `${randomUUID().slice(0, 8)}-chk`;
    return { chk, item: stub.item({ institutionId, accounts: [account({ id: chk, name: "Synthetic checking", mask: "4321", current, ...extra })] }) };
  };
  const first = link(2500);
  first.item.page({ added: [
    spend("n1", first.chk, 100, day(1), groceries),
    spend("n2", first.chk, 30, day(18), groceries),
    spend("n3", first.chk, 7, day(19), groceries),
    spend("n4", first.chk, 7, day(19), groceries),
    spend("n5", first.chk, 12, day(20), { ...groceries, pending: true }),
  ] });
  const { connectionId, accounts: [{ linkedWallet: wallet }] } = await connect(owner, first.item);
  assert.deepEqual(await walletBalance(owner, wallet.id), [250_000, true]);
  const before = byTxn(await plaidRows(owner.id));
  // The user's own changes: the wallet's name, a deleted row and a corrected amount.
  await ok(owner, "update-wallet", { accountId: wallet.id, name: "My checking" });
  await ok(owner, "delete-expense", { expenseId: before.n2.id });
  await ok(owner, "update-expense", { expenseId: before.n3.id, updates: { amount_cents: 650 } });
  const counted = async () => (await plaidRows(owner.id)).map(({ txn, pending, final, multiplier }) => [txn, pending, final, multiplier]);
  const countedBefore = await counted();
  assert.deepEqual(countedBefore.find(([txn]) => txn === "n1"), ["n1", false, true, 1]);

  await ok(owner, "plaid-item-control", { action: "remove_item", connectionId });
  assert.deepEqual(await walletBalance(owner, wallet.id), [250_000, false], "the last bank balance stays");
  assert.deepEqual(await counted(), countedBefore, "past spending still counts");

  // The same bank account under new ids: all of its history, one late row, the posted charge and one new payment.
  const second = link(2400);
  second.item.page({ added: [
    spend("p1", second.chk, 100, day(1), groceries),
    spend("p2", second.chk, 30, day(18), groceries),
    spend("p3", second.chk, 7, day(19), groceries),
    spend("p4", second.chk, 7, day(19), groceries),
    spend("p5", second.chk, 12, day(22), groceries),
    spend("p6", second.chk, 9, day(17), groceries),
    spend("p7", second.chk, 45, day(23), groceries),
    spend("p8", second.chk, 7, day(24), groceries),
  ] });
  const reply = await connect(owner, second.item);
  assert.equal(reply.accounts[0].linkedWallet?.id, wallet.id, JSON.stringify(reply.accounts));
  const [reconnected] = await bankAccounts(reply.connectionId);
  assert.deepEqual(await sqlJson(`select id, linked_bank_account_id as bank, name from public.accounts
    where user_id = ${literal(owner.id)}`), [{ id: wallet.id, bank: reconnected.id, name: "My checking" }]);
  assert.deepEqual(await walletBalance(owner, wallet.id), [240_000, true]);
  assert.equal((await ok(owner, "list-wallets", { currency: "USD" })).data[0].bank_history_start, day(1),
    "past balances reach back to the first entry of the earlier link");

  const after = await plaidRows(owner.id);
  const rows = byTxn(after);
  assert.equal(rows.p1, undefined, "older history is not imported again");
  assert.deepEqual([rows.n1.id, rows.n1.deleted], [before.n1.id, false]);
  assert.deepEqual([rows.p2.id, rows.p2.deleted_reason], [before.n2.id, "user_deleted"], "a deleted row stays deleted");
  assert.deepEqual([rows.p3.id, rows.p4.id].sort(), [before.n3.id, before.n4.id].sort());
  assert.deepEqual([rows.p3.cents, rows.p4.cents].sort((a, b) => a - b), [650, 700], "the corrected amount stays");
  assert.deepEqual([rows.p5.id, rows.p5.pending, rows.p5.cents], [before.n5.id, false, 1200], "the pending charge posts in place");
  assert.deepEqual(visibleTxns(after), ["n1", "p3", "p4", "p5", "p6", "p7", "p8"]);
  assert.equal(after.filter(({ deleted }) => !deleted).reduce((sum, { cents }) => sum + cents, 0), 10_000 + 650 + 700 + 1200 + 900 + 4500 + 700);

  // A later change of an old, left-out transaction does not bring it in.
  second.item.page({ modified: [spend("p1", second.chk, 101, day(1), groceries)], added: [spend("p9", second.chk, 3, day(25), groceries)] });
  assert.equal((await syncSummary(reply.connectionId)).status, "succeeded");
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["n1", "p3", "p4", "p5", "p6", "p7", "p8", "p9"]);

  // Twice disconnected: still one wallet and one copy of the history.
  await ok(owner, "plaid-item-control", { action: "remove_item", connectionId: reply.connectionId });
  const third = link(2300);
  third.item.page({ added: [spend("q1", third.chk, 100, day(1), groceries), spend("q7", third.chk, 45, day(23), groceries),
    spend("q10", third.chk, 5, day(26), groceries)] });
  await connect(owner, third.item);
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["n1", "p3", "p4", "p5", "p6", "p8", "p9", "q10", "q7"]);
  assert.deepEqual(await sqlJson(`select id from public.accounts where user_id = ${literal(owner.id)}`), [{ id: wallet.id }]);

  // Another account of the same bank is not that wallet.
  const other = link(50, { mask: "9999" });
  other.item.page({ added: [spend("r1", other.chk, 100, day(1), groceries)] });
  const separate = await connect(owner, other.item);
  assert(separate.accounts[0].linkedWallet?.id && separate.accounts[0].linkedWallet.id !== wallet.id, "it gets its own");
  assert(visibleTxns(await plaidRows(owner.id)).includes("r1"));
});

test("regression: an account added to a reconnected bank later uses its old wallet without importing its history again", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const institutionId = `ins_${randomUUID().slice(0, 8)}`;
  const link = () => {
    const tag = randomUUID().slice(0, 8);
    const [chk, sav] = [`${tag}-chk`, `${tag}-sav`];
    return { chk, sav, accounts: [account({ id: chk, name: "Synthetic checking", mask: "4321", current: 900 }),
      account({ id: sav, name: "Synthetic second", mask: "8765", current: 400 })] };
  };
  const first = link();
  const firstItem = stub.item({ institutionId, accounts: first.accounts });
  firstItem.page({ added: [spend("s1", first.sav, 20, day(1), groceries), spend("s2", first.sav, 30, day(20), groceries)] });
  const { connectionId } = await connect(owner, firstItem);
  const savings = (await bankAccounts(connectionId)).find((row) => row.provider_account_id === first.sav);
  const wallet = (await ok(owner, "save-wallet", {
    name: "My second", currency: "USD", openingBalanceCents: 0, linkedBankAccountId: savings.id,
  })).data;
  const kept = byTxn(await plaidRows(owner.id)).s2.id;
  await ok(owner, "plaid-item-control", { action: "remove_item", connectionId });

  // Only the checking account is reconnected; the second one appears in a later background sync.
  const second = link();
  const item = stub.item({ institutionId, accounts: [second.accounts[0]] });
  const reply = await connect(owner, item);
  item.accounts.push(second.accounts[1]);
  item.page({ added: [spend("t1", second.sav, 20, day(1), groceries), spend("t2", second.sav, 30, day(20), groceries),
    spend("t3", second.sav, 5, day(24), groceries)] });
  assert.equal((await syncSummary(reply.connectionId)).status, "succeeded");
  assert.deepEqual(visibleTxns(await plaidRows(owner.id)), ["s1", "t2", "t3"]);
  assert.equal(byTxn(await plaidRows(owner.id)).t2.id, kept);
  assert.deepEqual(await walletBalance(owner, wallet.id), [40_000, true]);
});

test("regression: a disconnected credit card keeps the amount owed as its balance", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, card } = bankItem({ card: 320.1 });
  item.page({ added: [spend("c1", card, 40, day(4), groceries)] });
  const { connectionId } = await connect(owner, item);
  const cardAccount = (await bankAccounts(connectionId)).find(({ type }) => type === "credit").id;
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic card", currency: "USD", openingBalanceCents: 0, linkedBankAccountId: cardAccount,
  })).data;
  assert.deepEqual(await walletBalance(owner, wallet.id), [-32_010, true]);
  await ok(owner, "plaid-item-control", { action: "remove_item", connectionId });
  assert.deepEqual(await walletBalance(owner, wallet.id), [-32_010, false]);
});

test("regression: an overpaid credit card is money in the user's favour, also after a disconnect", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, card } = bankItem({ card: -50 });
  item.page({ added: [spend("c1", card, 40, day(4), groceries)] });
  const { connectionId } = await connect(owner, item);
  const cardAccount = (await bankAccounts(connectionId)).find(({ type }) => type === "credit").id;
  const wallet = (await ok(owner, "save-wallet", {
    name: "Synthetic card", currency: "USD", openingBalanceCents: 0, linkedBankAccountId: cardAccount,
  })).data;
  assert.deepEqual(await walletBalance(owner, wallet.id), [5_000, true]);
  await ok(owner, "plaid-item-control", { action: "remove_item", connectionId });
  assert.deepEqual(await walletBalance(owner, wallet.id), [5_000, false]);
});

// ── One payment, saved here and sent by the bank, at the same moment ────────

const deadlocks = async () => (await sqlJson("select deadlocks::int as count from pg_stat_database where datname = current_database()"))[0].count;
// Every live payment of the user with whether it is an entry of theirs, a bank payment, or both.
const kindsOf = async (userId) => (await sqlJson(`select e.provider is null as is_own, exists (
    select 1 from public.bank_payment_matches held where held.expense_id = e.id and held.separated_at is null
  ) as is_both, count(*)::int as count, sum(e.amount_cents)::int as cents
  from public.expenses e where e.user_id = ${literal(userId)} and e.deleted_at is null and e.is_recurring is not true
  group by 1, 2 order by 1, 2`)).map(({ is_own: own, is_both: both, count, cents }) => [both ? "both" : own ? "own" : "bank", count, cents]);
const sum = (values) => values.reduce((total, value) => total + value, 0);

test("regression: an import (\"save-transactions-batch\") and entries saved beside it are one with the bank's payments, also when somebody else is at them", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem();
  const paid = (first, count) => Array.from({ length: count }, (_, index) => ({ id: `i${first + index}`, amount: first + index, date: daysAgo(60 + first + index) }));
  const [imported, typed, late] = [paid(10, 40), paid(60, 6), paid(80, 4)];
  item.page({ added: [...imported, ...typed].map(({ id, amount, date }) => spend(id, chk, amount, date, groceries)) });
  const { connectionId } = await connect(owner, item);
  const batch = (payments) => ok(owner, "save-transactions-batch", { transactions: payments.map(({ amount, date }) => ({
    type: "expense", amount, currency: "USD", date, category: "groceries", merchant: "Synthetic Market", description: "Synthetic Market",
  })) });
  const type = ({ amount, date }) => ok(owner, "save-expense", {
    amount, category: "groceries", description: "Synthetic Market", currency: "USD", date, idempotencyKey: randomUUID(),
  });

  // The import saves eight rows at a time, each in a transaction of its own, while entries are typed in.
  const before = await deadlocks();
  const [reply] = await Promise.all([batch(imported), ...typed.map(type)]);
  assert.equal(reply.results.filter(({ success }) => success).length, imported.length);
  const cents = (payments) => sum(payments.map(({ amount }) => amount * 100));
  const settled = async (label, payments) => {
    // What several looked for at once can be left to the next sync, wherever it is in the history.
    assert.equal((await syncSummary(connectionId)).status, "succeeded");
    assert.deepEqual(await kindsOf(owner.id), [["both", payments.length, cents(payments)]], label);
  };
  const known = [...imported, ...typed];
  assert.equal((await kindsOf(owner.id)).find(([kind]) => kind === "both")[1] >= imported.length, true, "the import finds its own at once");
  await settled("everything saved at once", known);

  // Somebody else is at the user's payments for longer than an import waits. Saving goes on all the same.
  item.page({ added: late.map(({ id, amount, date }) => spend(id, chk, amount, date, groceries)) });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  const hold = `select :'fixture_id' from pg_advisory_xact_lock(hashtextextended('bank_payments:' || :'fixture_id', 0));`;
  await withOpenFixtureTransaction(hold, owner.id, async (finish) => {
    await type(late[0]);
    await batch(late.slice(1));
    assert.deepEqual(await kindsOf(owner.id), [["bank", late.length, cents(late)], ["both", known.length, cents(known)], ["own", late.length, cents(late)]]);
    await finish("commit");
  });
  await settled("saved while a sync was at it", [...known, ...late]);
  assert.equal(await deadlocks(), before, "nobody waits for each other in a circle");
});

test("regression: what the user saves, edits and answers during a sync stands, and nothing is missing or there twice", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem();
  const unnamed = { primary: "OTHER", detailed: "OTHER_OTHER", confidence: "LOW", name: "Synthetic Landlord" };
  const old = Array.from({ length: 120 }, (_, index) => ({ id: `o${index}`, amount: 5 + index, date: daysAgo(20 + index) }));
  const rent = Array.from({ length: 6 }, (_, index) => ({ id: `r${index}`, amount: 800 + index, date: daysAgo(20 + 30 * index) }));
  const fresh = Array.from({ length: 80 }, (_, index) => ({ id: `n${index}`, amount: 300 + index, date: daysAgo(3 + index % 10) }));
  const say = (payments, extra, more = 0) => payments.map(({ id, amount, date }) => spend(id, chk, amount + more, date, extra));
  item.page({ added: [...say(old, groceries), ...say(rent, unnamed)] });
  const { connectionId } = await connect(owner, item);
  const rows = byTxn(await plaidRows(owner.id));

  // The bank corrects every old payment and sends eighty new ones, while the user is at both.
  item.page({ added: say(fresh, groceries), modified: [...say(old, groceries, 0.5), ...say(rent, unnamed, 1)] });
  const before = await deadlocks();
  const edits = old.slice(0, 12);
  const [reply, ...answers] = await Promise.all([
    syncNow(connectionId),
    ...edits.map(({ id }) => call(owner, "update-expense", { expenseId: rows[id].id, updates: { category: "entertainment", merchant: `Mine ${id}` } })),
    ...fresh.slice(0, 12).map(({ amount, date }) => call(owner, "save-expense", {
      amount, category: "gifts", description: "Synthetic Market", currency: "USD", date, idempotencyKey: randomUUID(),
    })),
    owner.client.rpc("set_transaction_analytics_override_group_v1", {
      p_user_id: owner.id, p_expense_id: rows.r0.id, p_analytics_class: "consumer_spend",
    }),
  ]);
  assert.equal(reply.status, 200, reply.text);
  for (const answer of answers) assert.equal(answer.status, 200, JSON.stringify(answer.error ?? answer.text));
  // The bank's own call, repeated by the scheduler when something was in its way.
  assert.equal((await syncSummary(connectionId)).status, "succeeded");

  assert.equal(await deadlocks(), before, "nobody waits for each other in a circle");
  const cents = (payments, more) => sum(payments.map(({ amount }) => Math.round((amount + more) * 100)));
  const total = cents(old, 0.5) + cents(rent, 1) + cents(fresh, 0);
  const kinds = await kindsOf(owner.id);
  assert.deepEqual([kinds.map(([kind, count]) => [kind, count]), sum(kinds.map(([, , value]) => value))],
    [[["bank", old.length + rent.length + fresh.length - 12], ["both", 12]], total]);
  const after = byTxn((await plaidRows(owner.id)).filter(({ deleted }) => !deleted));
  assert.deepEqual(edits.map(({ id }) => [after[id].category, after[id].merchant, after[id].cents]),
    edits.map(({ id, amount }) => ["entertainment", `Mine ${id}`, amount * 100 + 50]), "the user's words, the bank's amount");
  assert.deepEqual(fresh.slice(0, 12).map(({ id }) => after[id].category), Array(12).fill("gifts"));
  assert.deepEqual(await sqlJson(`select analytics_class as class, classification_source as source, count(*)::int as count from public.expenses
    where user_id = ${literal(owner.id)} and raw_text = 'Synthetic Landlord' and is_recurring is not true group by 1, 2 order by 3`),
  [{ class: "consumer_spend", source: "payee_answer", count: rent.length }]);
});

test("regression: an answer taken back while a sync gives its payment another name is gone for both names", { timeout: 300_000 }, async () => {
  const owner = await actor();
  await grantPlus(owner.id);
  const { item, chk } = bankItem();
  const club = (id, name, amount) => spend(id, chk, amount, daysAgo(5), { primary: "OTHER", detailed: "OTHER_OTHER", confidence: "LOW", name });
  item.page({ added: [club("c1", "Synthetic Club", 40)] });
  const { connectionId } = await connect(owner, item);
  const [{ id }] = await plaidRows(owner.id);
  const say = async (value) => {
    const { error } = await owner.client.rpc("set_transaction_analytics_override_group_v1", {
      p_user_id: owner.id, p_expense_id: id, p_analytics_class: value,
    });
    assert.equal(error, null, JSON.stringify(error));
  };
  const counted = async () => (await sqlJson(`select provider_transaction_id as txn, analytics_spending_multiplier::int as multiplier,
    classification_source = 'payee_answer' as is_answered from public.expenses
    where user_id = ${literal(owner.id)} and deleted_at is null order by 1`)).map(({ txn: name, multiplier, is_answered: isAnswered }) => [name, multiplier, isAnswered]);
  await say("unknown");
  assert.deepEqual(await counted(), [["c1", 0, true]]);

  // What a sync does with a new name, held open until the user's request waits for it.
  const before = await deadlocks();
  await overlapWrites(`
    with running as materialized (
      select id, pg_advisory_xact_lock(hashtextextended('bank_payments:' || user_id, 0))
      from public.expenses where id = :'fixture_id'
    )
    update public.expenses e
    set raw_text = 'Synthetic Club Two', provider_fields = e.provider_fields || '{"raw_text": "Synthetic Club Two"}'
    from running where e.id = running.id
    returning e.id;
    select public.apply_payee_answers_v1(user_id, array[id], true) from public.expenses where id = :'fixture_id';
  `, id, [() => say("provider")]);
  assert.equal(await deadlocks(), before);
  assert.deepEqual(await counted(), [["c1", 1, false]]);
  item.page({ added: [club("c2", "Synthetic Club", 41), club("c3", "Synthetic Club Two", 42)], modified: [club("c1", "Synthetic Club Two", 40)] });
  assert.equal((await syncSummary(connectionId)).status, "succeeded");
  assert.deepEqual(await counted(), [["c1", 1, false], ["c2", 1, false], ["c3", 1, false]]);
});
