// Shared-Space privacy of the mobile delta and transaction page reads, run as
// production SQL against real PostgreSQL (PGlite).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  as,
  database,
  delta,
  ids,
  migration,
  page,
  productionFunction,
  row,
} from "./support/mobile-sync-postgres.mjs";

const privacy = await migration("20261212120000_mobile_read_privacy_parity.sql");

const idsOf = (items) => items.map((item) => item.id).sort();

// The dashboard and by-id reads as production has them today: invoker bodies
// behind SECURITY DEFINER wrappers.
const dashboardSource = await migration("20260716230000_plaid_analytics_classification.sql");
const wrapperSource = await migration("20260915130000_merchant_identity_resolution.sql");
const byIdSource = await migration("20260417201500_add_merchant_to_transactions_and_dashboard_rpcs.sql");
const byIdWrapperSource = await migration("20260916130003_enrich_remaining_transaction_reads.sql");

async function withDashboardReads(db) {
  for (const [source, name] of [
    [dashboardSource, "get_dashboard_recent_transactions_v1"],
    [dashboardSource, "get_dashboard_calendar_transactions_v1"],
    [wrapperSource, "get_dashboard_recent_transactions_v2"],
    [wrapperSource, "get_dashboard_calendar_transactions_v2"],
    [byIdSource, "get_user_expense_by_id_v1"],
    [byIdWrapperSource, "get_user_expense_by_id_v2"],
  ]) {
    await db.exec(productionFunction(source, name));
  }
  await db.exec("grant execute on all functions in schema public to authenticated;");
}

const recent = async (db, userId) => (await as(
  db, userId,
  "select public.get_dashboard_recent_transactions_v2($1, $2, null, 20) as items",
  [userId, ids.shared],
))[0].items;
const calendar = async (db, userId) => (await as(
  db, userId,
  "select public.get_dashboard_calendar_transactions_v2($1, $2) as items",
  [userId, ids.shared],
))[0].items;
const byId = async (db, userId, id) => (await as(
  db, userId,
  "select public.get_user_expense_by_id_v2($1, $2) as item",
  [userId, id],
))[0].item;

test("before the fix a member reads another member's restricted rows", async (t) => {
  const db = await database(t);

  // The row policy itself hides them from a direct read.
  const direct = await as(
    db,
    ids.bob,
    "select id from public.expenses where household_id = $1",
    [ids.shared],
  );
  assert.ok(!idsOf(direct).includes(row.aliceSharedPrivate));
  assert.ok(!idsOf(direct).includes(row.aliceSharedBalances));

  const leakedDelta = (await delta(db, "v6", ids.bob)).transactions;
  const privateRow = leakedDelta.find((item) => item.id === row.aliceSharedPrivate);
  assert.equal(privateRow?.raw_text, "private gift");
  assert.equal(
    leakedDelta.find((item) => item.id === row.aliceSharedBalances)?.raw_text,
    "salary detail",
  );

  const leakedPage = await page(db, ids.bob, ids.shared);
  assert.equal(
    leakedPage.find((item) => item.id === row.aliceSharedPrivate)?.raw_text,
    "private gift",
  );
});

test("after the fix restricted rows are hidden and reported as removed", async (t) => {
  const db = await database(t);
  await db.exec(privacy);

  for (const version of ["v2", "v6"]) {
    const payload = await delta(db, version, ids.bob);
    const visible = idsOf(payload.transactions);
    assert.ok(!visible.includes(row.aliceSharedPrivate), version);
    assert.ok(!visible.includes(row.aliceSharedBalances), version);
    assert.ok(visible.includes(row.aliceSharedFull), version);
    assert.ok(payload.deletedTransactionIds.includes(row.aliceSharedPrivate), version);
    assert.ok(payload.deletedTransactionIds.includes(row.aliceSharedBalances), version);
    assert.ok(!JSON.stringify(payload).includes("private gift"), version);
    assert.ok(!JSON.stringify(payload).includes("salary detail"), version);
  }

  // The owner keeps every one of their own rows.
  const own = idsOf((await delta(db, "v6", ids.alice)).transactions);
  assert.ok(own.includes(row.aliceSharedPrivate));
  assert.ok(own.includes(row.aliceSharedBalances));
  assert.ok(!own.includes(row.bobSharedPrivate));

  const bobPage = idsOf(await page(db, ids.bob, ids.shared));
  assert.ok(!bobPage.includes(row.aliceSharedPrivate));
  assert.ok(!bobPage.includes(row.aliceSharedBalances));
  assert.ok(bobPage.includes(row.aliceSharedFull));
  assert.ok(bobPage.includes(row.bobSharedPrivate));
  const alicePage = idsOf(await page(db, ids.alice, ids.shared));
  assert.ok(alicePage.includes(row.aliceSharedPrivate));
  assert.ok(!alicePage.includes(row.bobSharedPrivate));
});

test("dashboard and by-id reads leaked restricted rows and no longer do", async (t) => {
  const db = await database(t);
  await withDashboardReads(db);

  // Before: 'private' rows of another member, in full.
  for (const read of [recent, calendar]) {
    const leaked = await read(db, ids.bob);
    assert.equal(leaked.find((item) => item.id === row.aliceSharedPrivate)?.raw_text, "private gift");
  }
  assert.equal((await byId(db, ids.bob, row.aliceSharedPrivate))?.raw_text, "private gift");
  assert.equal((await byId(db, ids.bob, row.aliceSharedBalances))?.raw_text, "salary detail");
  assert.ok(await byId(db, ids.alice, row.bobSharedDeleted));

  await db.exec(privacy);
  for (const read of [recent, calendar]) {
    const visible = idsOf(await read(db, ids.bob));
    assert.ok(!visible.includes(row.aliceSharedPrivate));
    assert.ok(!visible.includes(row.aliceSharedBalances));
    assert.ok(visible.includes(row.aliceSharedFull));
    assert.ok(visible.includes(row.bobSharedPrivate));
    // The owner still sees her own.
    assert.ok(idsOf(await read(db, ids.alice)).includes(row.aliceSharedPrivate));
  }
  assert.equal(await byId(db, ids.bob, row.aliceSharedPrivate), null);
  assert.equal(await byId(db, ids.bob, row.aliceSharedBalances), null);
  assert.equal(await byId(db, ids.alice, row.bobSharedDeleted), null);
  assert.equal(await byId(db, ids.bob, "not-a-record-id"), null);
  assert.equal((await byId(db, ids.bob, row.aliceSharedFull))?.id, row.aliceSharedFull);
  assert.equal((await byId(db, ids.alice, row.aliceSharedPrivate))?.raw_text, "private gift");
  assert.equal((await byId(db, ids.alice, row.aliceContactPersonal))?.id, row.aliceContactPersonal);
  assert.equal(await byId(db, ids.carol, row.alicePersonal), null);
});

test("Home's currency summaries count only the Space rows Home lists, never another member's restricted row", async (t) => {
  // Owner decision 2026-12-22 (20261222161000). Row level security also shows
  // a row through the reader's contact; Home's calendar leaves another
  // member's restricted row out, so it must not add a currency or a count.
  const db = await database(t);
  await withDashboardReads(db);
  await db.exec(privacy);
  await db.exec(productionFunction(dashboardSource, "get_dashboard_currency_summaries_v1"));
  await db.exec(productionFunction(
    await migration("20261222161000_transactions_summary_space_privacy.sql"),
    "get_dashboard_currency_summaries_v1",
  ));
  await db.exec("grant execute on all functions in schema public to authenticated;");
  for (const [n, privacyScope] of [[300, "balances_only"], [301, "private"]]) {
    await db.query(
      `insert into public.expenses(id, contact_id, user_id, household_id, privacy_scope, date,
         amount_cents, currency, category, created_at, updated_at)
       values ($1, $2, $3, $4, $5, '2026-11-01', 5000, 'JPY', 'food', now(), now())`,
      [`00000000-0000-4000-8000-000000000${n}`, ids.bobContact, ids.alice, ids.shared, privacyScope],
    );
  }
  const currencies = async (userId) => (await as(
    db, userId,
    "select public.get_dashboard_currency_summaries_v1($1, $2) as items",
    [userId, ids.shared],
  ))[0].items.map(({ currency, transaction_count }) => [currency, transaction_count]);
  const listed = async (userId) => {
    const counts = {};
    for (const { currency } of await calendar(db, userId)) counts[currency] = (counts[currency] ?? 0) + 1;
    return Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
  };
  for (const userId of [ids.alice, ids.bob]) {
    assert.deepEqual(await currencies(userId), await listed(userId), userId);
  }
  assert.ok(!(await currencies(ids.bob)).some(([currency]) => currency === "JPY"));
  assert.deepEqual((await currencies(ids.alice)).find(([currency]) => currency === "JPY"), ["JPY", 2]);
});
