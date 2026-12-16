import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

const internal = (secret = process.env.MONEKO_LOCAL_INTERNAL_SECRET) => ({ headers: { "X-Moneko-Internal-Key": secret } });

// A token-less Plaid item stands in for a link created by Plaid; no access
// token exists, so no path below can reach the Plaid API. The runner stages
// synthetic Plaid credentials for the loopback stub (bank-sync-journeys), so
// these paths now run past the configuration check to the missing token.
async function plaidConnection(userId, { householdId = null } = {}) {
  const id = randomUUID();
  await sql(`insert into public.bank_connections (id, user_id, household_id, plaid_item_id, status, item_status, item_health_state)
    values (${literal(id)}, ${literal(userId)}, ${householdId ? literal(householdId) : "null"}, ${literal(`item-${id}`)},
      'active', 'active', 'healthy')`);
  return id;
}

const connectionState = async (id) => {
  const rows = await sqlJson(`select status, item_status, removed_at is not null as removed,
    next_manual_refresh_eligible_at, cursor, plaid_cursor from public.bank_connections where id = ${literal(id)}`);
  assert.equal(rows.length, 1, `bank connection ${id} must still exist`);
  return rows[0];
};
const bankWrites = (userId) => sqlJson(`
  select 'job' as kind, j.id::text as id from public.bank_sync_jobs j
    join public.bank_connections c on c.id = j.bank_connection_id where c.user_id = ${literal(userId)}
  union all select 'expense', id::text from public.expenses where user_id = ${literal(userId)}
`);
const syncAudits = (connectionId) => sqlJson(`select status, error_code from public.bank_sync_audit
  where bank_connection_id = ${literal(connectionId)} order by started_at`);

test("contracts: plaid-sync-transactions authenticates, scopes to the caller and fails a token-less link closed", { timeout: 120_000 }, async () => {
  const owner = await actor();
  const intruder = await actor();
  await grantPlus(owner.id);
  await grantPlus(intruder.id);
  const connectionId = await plaidConnection(owner.id);
  const before = await connectionState(connectionId);

  assert.equal((await call(owner, "plaid-sync-transactions", undefined, { method: "GET" })).status, 405);
  await refused(null, "plaid-sync-transactions", { connectionId }, 401);
  await refused(null, "plaid-sync-transactions", { connectionId }, 401, internal("wrong-secret"));
  // Another (entitled) user's request is scoped to their own links: nothing found, nothing written.
  assert.deepEqual(await refused(intruder, "plaid-sync-transactions", { connectionId }, 404), { error: "No bank connections found" });
  assert.deepEqual(await connectionState(connectionId), before);
  assert.deepEqual(await syncAudits(connectionId), []);

  for (const [caller, options] of [[owner, {}], [null, internal()]]) {
    const reply = await call(caller, "plaid-sync-transactions", { connectionId }, options);
    assert.equal(reply.status, 200, reply.text);
    assert.equal(reply.body.status, "partial_error");
    assert.deepEqual(reply.body.connections.map(({ connectionId: id, status, error, inserted }) => [id, status, error, inserted]),
      [[connectionId, "error", "Bank transaction sync failed", 0]]);
    assert.equal(/PLAID_|access token|secret/i.test(reply.text), false, "no configuration or token detail leaks");
  }
  // The missing token is recorded as a failed sync; the cursor never moves and nothing is imported.
  assert.deepEqual(await connectionState(connectionId), {
    ...before, status: "error", item_status: "degraded_unhealthy",
  });
  assert.deepEqual((await syncAudits(connectionId)).map(({ status }) => status), ["failed", "failed"]);
  assert.deepEqual(await bankWrites(owner.id), []);
});

test("regression: plaid-item-control checks the caller's role and fails closed before any Plaid call", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  // No Plus grant here: a Plus owner's invite binds the member to the
  // subscription and households-accept-invite then emails both through Resend.
  // Plaid access is never reached anyway, because its configuration is absent.
  const householdId = await sharedSpace(owner, [member]);
  // Plus is granted only after the member joined (no invite-time binding or
  // email); it lifts the free plan's one-bank-connection limit for the fixture.
  await grantPlus(owner.id);
  const personal = await plaidConnection(owner.id);
  const shared = await plaidConnection(owner.id, { householdId });
  const control = (caller, action, connectionId, options) => call(caller, "plaid-item-control", { action, connectionId }, options);

  assert.equal((await call(owner, "plaid-item-control", undefined, { method: "GET" })).status, 405);
  await refused(owner, "plaid-item-control", { action: "explode", connectionId: personal }, 400);
  assert.equal((await refused(owner, "plaid-item-control", { action: "request_refresh" }, 400)).error, "connectionId is required");
  assert.equal((await control(null, "remove_item", personal)).status, 401);
  assert.equal((await control(outsider, "remove_item", personal)).status, 404);
  assert.equal((await control(outsider, "remove_item", shared)).status, 404, "a non-member cannot see a Space bank link");
  assert.equal((await control(member, "remove_item", shared)).status, 403, "a plain member may view but not manage it");
  assert.equal((await control(member, "request_refresh", shared)).status, 403);
  const untouched = await connectionState(shared);
  assert.deepEqual([untouched.status, untouched.removed], ["active", false]);

  // A refresh claims the 24-hour slot, finds no access token, and releases
  // the slot again; update-mode completion needs its Link nonce. Neither
  // reaches Plaid or changes the link.
  for (const [caller, options] of [[owner, {}], [null, internal()]]) {
    const refresh = await control(caller, "request_refresh", personal, options);
    assert.deepEqual([refresh.status, refresh.body.error], [409, "Missing Plaid access token"], refresh.text);
    const update = await control(caller, "update_mode_complete", personal, options);
    assert.deepEqual([update.status, update.body.error], [400, "updateCompletionNonce is required"], update.text);
  }
  assert.deepEqual(await connectionState(personal), {
    status: "active", item_status: "active", removed: false, next_manual_refresh_eligible_at: null, cursor: null, plaid_cursor: null,
  });

  // Disconnecting a token-less link is purely local, and repeating it is harmless.
  const removed = await control(owner, "remove_item", personal);
  assert.deepEqual([removed.status, removed.body.success], [200, true], removed.text);
  const after = await connectionState(personal);
  assert.deepEqual([after.status, after.item_status, after.removed], ["disabled", "removed", true]);
  const again = await control(owner, "remove_item", personal);
  assert.deepEqual([again.status, again.body.alreadyRemoved], [200, true]);
  assert.deepEqual([(await connectionState(shared)).removed], [false], "removing one link leaves the other");
});

const walletRow = (accountId) => sqlJson(`select name, currency, opening_balance_cents, is_default, logo_url
  from public.accounts where id = ${literal(accountId)}`);

test("contracts: update-wallet edits only wallets the caller may manage and keeps the native currency", { timeout: 180_000 }, async () => {
  assert(process.env.MONEKO_LOCAL_INTERNAL_SECRET, "the runner provides a synthetic internal secret");
  const owner = await actor();
  const other = await actor();
  const member = await actor();
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic cash", currency: "EUR", openingBalanceCents: 1000, isDefault: true })).data;
  const second = (await ok(owner, "save-wallet", { name: "Synthetic savings", currency: "EUR", openingBalanceCents: 0 })).data;
  const foreign = (await ok(other, "save-wallet", { name: "Foreign cash", currency: "EUR", openingBalanceCents: 0, isDefault: true })).data;
  const original = await walletRow(wallet.id);

  assert.equal((await call(owner, "update-wallet", undefined, { method: "GET" })).status, 405);
  assert.equal((await refused(owner, "update-wallet", { accountId: "nope", name: "x" }, 400)).code, "VALIDATION_ERROR");
  assert.equal((await refused(null, "update-wallet", { accountId: wallet.id, name: "x" }, 401)).code, "UNAUTHORIZED");
  assert.equal((await refused(other, "update-wallet", { accountId: wallet.id, name: "Hijacked" }, 403)).code, "UNAUTHORIZED");
  assert.equal((await refused(owner, "update-wallet", { accountId: randomUUID(), name: "Ghost" }, 404)).code, "NOT_FOUND");
  assert.equal((await refused(owner, "update-wallet", { accountId: wallet.id, currency: "USD" }, 400)).error,
    "Wallet currency cannot be changed after creation");
  assert.equal((await refused(owner, "update-wallet", { accountId: wallet.id, currency: "EURO" }, 400)).code, "VALIDATION_ERROR");
  assert.equal((await refused(owner, "update-wallet", { accountId: wallet.id, excludeFromAnalytics: "yes" }, 400)).code, "VALIDATION_ERROR");
  for (const logoUrl of [
    "https://evil.example/logo.png",
    `${new URL(process.env.MONEKO_LOCAL_API).origin}/storage/v1/object/public/public/${other.id}/wallet-logos/a.png`,
  ]) {
    assert.equal((await refused(owner, "update-wallet", { accountId: wallet.id, logoUrl }, 400)).error, "Invalid logo URL");
  }
  // The internal route acts for an explicit user only.
  assert.equal((await refused(null, "update-wallet", { accountId: wallet.id, name: "x" }, 400, internal())).code, "VALIDATION_ERROR");
  await refused(null, "update-wallet", { accountId: wallet.id, userId: other.id, name: "x" }, 403, internal());
  assert.deepEqual(await walletRow(wallet.id), original, "refused edits change nothing");

  const updated = await ok(owner, "update-wallet", { accountId: wallet.id, name: "  Renamed cash ", currency: "eur", logoUrl: null });
  assert.equal(updated.data.name, "Renamed cash");
  assert.equal(updated.data.currency, "EUR");
  await ok(null, "update-wallet", { accountId: wallet.id, userId: owner.id, color: "#123456" }, internal());

  // Choosing a new default clears only the caller's other same-currency default.
  await ok(owner, "update-wallet", { accountId: second.id, isDefault: true });
  assert.deepEqual([(await walletRow(wallet.id))[0].is_default, (await walletRow(second.id))[0].is_default], [false, true]);
  assert.equal((await walletRow(foreign.id))[0].is_default, true, "another user's default is untouched");

  const householdId = await sharedSpace(owner, [member]);
  const sharedWallet = (await ok(owner, "save-wallet", { name: "Shared cash", currency: "EUR", openingBalanceCents: 0, householdId })).data;
  await ok(member, "update-wallet", { accountId: sharedWallet.id, name: "Member rename" });
  assert.equal((await walletRow(sharedWallet.id))[0].name, "Member rename");
  await refused(other, "update-wallet", { accountId: sharedWallet.id, name: "Outsider" }, 403);
  unwrap(await owner.client.from("household_members").delete().eq("household_id", householdId).eq("user_id", member.id));
  await refused(member, "update-wallet", { accountId: sharedWallet.id, name: "Removed member" }, 403);
  assert.equal((await walletRow(sharedWallet.id))[0].name, "Member rename");

  await ok(owner, "archive-wallet", { accountId: wallet.id });
  assert.equal((await refused(owner, "update-wallet", { accountId: wallet.id, name: "Archived" }, 404)).code, "NOT_FOUND");
});

// First day of the month, `monthsBack` months before today (UTC).
function monthStart(monthsBack) {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, 1)).toISOString().slice(0, 10);
}

test("contracts: list-recurring-occurrences pages the owner's slots and refuses other users", { timeout: 180_000 }, async () => {
  assert(process.env.MONEKO_LOCAL_INTERNAL_SECRET, "the runner provides a synthetic internal secret");
  const owner = await actor();
  const other = await actor();
  const anchor = monthStart(2);
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic bills", currency: "EUR", openingBalanceCents: 5000 })).data;
  const { data: series } = await ok(owner, "save-expense", {
    amount: 12.34, category: "utilities", currency: "EUR", date: anchor, accountId: wallet.id,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(), isRecurring: true,
    recurrence_rule: { frequency: "monthly", interval: 1, anchor_date: anchor },
  });
  assert.equal(series.is_recurring, true);
  const list = (caller, body, options) => call(caller, "list-recurring-occurrences", { reminderHistoryVersion: 1, ...body }, options);

  for (const body of [
    {}, { recurringId: "nope" }, { recurringId: series.id, limit: 0 }, { recurringId: series.id, limit: 101 },
    { recurringId: series.id, beforeScheduledDate: "not-a-date" },
    { recurringIds: ["nope"] }, { recurringIds: [series.id], recurringId: series.id },
    { recurringIds: Array.from({ length: 51 }, () => randomUUID()) },
  ]) {
    const reply = await refused(owner, "list-recurring-occurrences", body, 400);
    assert.equal(reply.code, "VALIDATION_ERROR", JSON.stringify(body));
  }
  assert.equal((await call(owner, "list-recurring-occurrences", undefined, { method: "GET" })).status, 405);
  assert.equal((await list(null, { recurringId: series.id })).body.code, "UNAUTHORIZED");
  assert.equal((await list(null, { recurringId: series.id })).status, 401);

  const page = async (caller, body, options) => {
    const reply = await list(caller, body, options);
    assert.equal(reply.status, 200, reply.text);
    return reply.body.data;
  };
  const due = [monthStart(0), monthStart(1), anchor];
  const all = await page(owner, { recurringId: series.id });
  assert.deepEqual(all.items.map(({ scheduled_occurrence_date }) => scheduled_occurrence_date), due);
  assert(all.items.every(({ status, amount_cents, currency }) => status === "pending" && Number(amount_cents) === 1234 && currency === "EUR"));
  assert.equal(all.has_more, false);

  await ok(owner, "confirm-recurring-occurrence", {
    recurringId: series.id, scheduledOccurrenceDate: anchor, paidDate: anchor, amount: 12.34,
    accountId: wallet.id, clientRecordId: randomUUID(), idempotencyKey: randomUUID(),
  });
  const first = await page(owner, { recurringId: series.id, limit: 2 });
  assert.deepEqual(first.items.map(({ scheduled_occurrence_date }) => scheduled_occurrence_date), due.slice(0, 2));
  assert.equal(first.has_more, true);
  assert.equal(first.next_cursor, due[1]);
  const rest = await page(owner, { recurringId: series.id, limit: 2, beforeScheduledDate: first.next_cursor });
  assert.deepEqual(rest.items.map(({ scheduled_occurrence_date, status }) => [scheduled_occurrence_date, status]), [[anchor, "confirmed"]]);
  assert.equal(rest.has_more, false);

  const foreign = await list(other, { recurringId: series.id });
  assert.deepEqual([foreign.status, foreign.body.code], [403, "OCCURRENCE_UNAUTHORIZED"]);
  assert.equal(foreign.text.includes(wallet.id), false);
  const missing = await list(owner, { recurringId: randomUUID() });
  assert.deepEqual([missing.status, missing.body.code], [400, "OCCURRENCE_NOT_FOUND"]);

  const batch = await page(other, { recurringIds: [series.id] });
  assert.deepEqual(Object.keys(batch.series), [series.id]);
  assert.equal(batch.series[series.id].code, "OCCURRENCE_UNAUTHORIZED");
  assert.equal(batch.series[series.id].data, undefined);
  const ownBatch = await page(owner, { recurringIds: [series.id, series.id] });
  assert.deepEqual(Object.keys(ownBatch.series), [series.id], "duplicate ids are read once");
  assert.equal(ownBatch.series[series.id].data.items.length, 3);

  // A scheduler acts for the user it names and nobody else.
  const current = await page(owner, { recurringId: series.id });
  assert.deepEqual(await page(null, { recurringId: series.id, userId: owner.id }, internal()), current);
  assert.equal((await list(null, { recurringId: series.id }, internal())).status, 401);
  assert.equal((await list(null, { recurringId: series.id, userId: other.id }, internal())).status, 403);
  assert.equal((await list(null, { recurringId: series.id, userId: owner.id }, internal("wrong-secret"))).status, 401);
});
