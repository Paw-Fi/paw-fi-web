// The single-function transaction page and the shared search rule, run as
// production SQL against real PostgreSQL (PGlite) and compared with the
// five-layer function chain they replace.
import assert from "node:assert/strict";
import { test } from "node:test";
import { as, database, dropLegacyMobileReads, ids, migration, row, uuid } from "./support/mobile-sync-postgres.mjs";
import {
  filterCases,
  readPages,
  readSummary,
  searchCases,
  seedHistory,
} from "./support/transaction-read-cases.mjs";

const privacy = await migration("20261212120000_mobile_read_privacy_parity.sql");
const sync = await migration("20261212130000_mobile_sync_revisions.sql");
const contract = await migration("20261212131000_transaction_read_contract.sql");
const summaryPrivacy = await migration("20261222161000_transactions_summary_space_privacy.sql");
const dropLegacy = await dropLegacyMobileReads();
const summarySource = await migration("20260815120000_fix_sync_job_enqueue_and_summary_analytics.sql");
const summaryStart = summarySource.indexOf("create or replace function public.get_user_transactions_summary_v2(");
const oldSummary = summarySource.slice(summaryStart, summarySource.indexOf("\n$$;", summaryStart) + 4);

async function before(t) {
  const db = await database(t);
  await db.exec(privacy);
  await db.exec(sync);
  await db.exec(oldSummary);
  await db.exec("grant execute on all functions in schema public to authenticated;");
  await seedHistory(db);
  return db;
}

// Fields the five-layer chain never returned: the sync revision, and the bank
// account and transfer wallet label the sync shape carries (pinned by "a page
// row carries every field the sync delivers for it").
const withoutRevision = (items) =>
  items.map(({
    sync_revision: _revision,
    bank_account_id: _bankAccount,
    account_name: _walletName,
    account_icon: _walletIcon,
    account_color: _walletColor,
    ...item
  }) => item);

test("the single function returns what the five-layer chain returned", async (t) => {
  const db = await before(t);
  const readers = [ids.alice, ids.bob];
  const old = {};
  for (const userId of readers) {
    for (const [name, q] of Object.entries(filterCases)) {
      for (const pageSize of [200, 7]) {
        old[`${userId} ${name} ${pageSize}`] = await readPages(db, userId, q, pageSize);
      }
      old[`${userId} ${name} summary`] = await readSummary(db, userId, q);
    }
  }
  await db.exec(contract);
  let compared = 0;
  for (const userId of readers) {
    for (const [name, q] of Object.entries(filterCases)) {
      for (const pageSize of [200, 7]) {
        const items = await readPages(db, userId, q, pageSize);
        assert.deepEqual(withoutRevision(items), old[`${userId} ${name} ${pageSize}`], `${name} (${pageSize})`);
        assert.ok(items.every((item) => Number.isInteger(Number(item.sync_revision))), name);
        compared += items.length;
      }
      assert.deepEqual(await readSummary(db, userId, q), old[`${userId} ${name} summary`], `${name} summary`);
    }
  }
  // The comparison is not vacuous, and transfers were part of it.
  assert.ok(compared > 2000, String(compared));
  const wallet = await readPages(db, ids.alice, filterCases["personal, wallet"]);
  assert.ok(wallet.some((item) => item.id.startsWith("transfer:")));
});

test("the mobile feed lists a Space's transfers as two rows; summaries never count them", async (t) => {
  const db = await before(t);
  await db.exec(contract);
  const all = filterCases["personal, all time"];
  const withTransfers = await readPages(db, ids.alice, all, 7, true);
  const without = await readPages(db, ids.alice, all, 7);
  const legs = withTransfers.filter((item) => item.id.startsWith("transfer:"));
  assert.deepEqual(legs.map((item) => item.id).sort(), [
    `transfer:${ids.transferPersonal}:in`,
    `transfer:${ids.transferPersonal}:out`,
  ]);
  assert.deepEqual(
    withTransfers.filter((item) => !item.id.startsWith("transfer:")),
    without,
  );
  const incoming = legs.find((item) => item.id.endsWith(":in"));
  assert.equal(incoming.account_id, ids.wallet2);
  assert.equal(incoming.type, "income");
  assert.equal(incoming.analytics_spending_multiplier, 0);
  assert.equal(incoming.analytics_counts_toward_income, false);
  // A wallet's feed shows only that wallet's leg, with or without the flag.
  const wallet = filterCases["personal, wallet"];
  assert.deepEqual(
    (await readPages(db, ids.alice, wallet, 200, true)).map((item) => item.id),
    (await readPages(db, ids.alice, wallet)).map((item) => item.id),
  );
  // Expense and income filters exclude transfers; a category filter keeps
  // them only for 'transfers'.
  for (const name of ["personal, expenses", "personal, income", "personal, category"]) {
    assert.ok(!(await readPages(db, ids.alice, filterCases[name], 200, true))
      .some((item) => item.id.startsWith("transfer:")), name);
  }
  // Another member's personal transfer is never listed; a Space's are.
  const shared = await readPages(db, ids.bob, filterCases["shared space, all time"], 200, true);
  assert.ok(shared.some((item) => item.id === `transfer:${ids.transferShared}:out`));
  assert.ok(!shared.some((item) => item.id.includes(ids.transferPersonal)));
  // The summary counts the same rows the feed lists without transfers.
  assert.equal((await readSummary(db, ids.alice, all)).transaction_count, without.length);
});

test("a page row carries every field the sync delivers for it", async (t) => {
  // Mobile stores page rows over synced ones: a field only the sync carries
  // would be erased (a transfer's wallet label, a bank row's account).
  const db = await before(t);
  await db.exec(contract);
  const page = await readPages(db, ids.alice, filterCases["personal, all time"], 200, true);
  const [{ payload }] = await as(db, ids.alice, "select public.mobile_sync_pull_v1($1) as payload", [ids.alice]);
  const synced = new Map([...payload.transactions, ...payload.transfers].map((item) => [item.id, item]));
  let compared = 0;
  for (const item of page) {
    const delivered = synced.get(item.id);
    if (!delivered) continue;
    compared++;
    const missing = Object.keys(delivered).filter((key) => !(key in item) && key !== "idempotency_key");
    assert.deepEqual(missing, [], item.id);
    for (const key of ["account_name", "account_icon", "account_color", "bank_account_id"]) {
      if (key in delivered) assert.deepEqual(item[key], delivered[key], `${item.id} ${key}`);
    }
  }
  assert.ok(compared > 3, `only ${compared} rows compared`);
  assert.ok(page.some((item) => item.id.startsWith("transfer:")));
});

test("search matches category, description, merchant and amount, literally and without case", async (t) => {
  const db = await before(t);
  await db.exec(contract);
  const { rows: all } = await db.query(
    `select id::text, category, raw_text, merchant, amount_cents from public.expenses
     where user_id = $1 and household_id is null and deleted_at is null and not coalesce(is_recurring, false)`,
    [ids.alice],
  );
  // The rule, written independently of the SQL.
  const matches = (item, search) => {
    const text = search.trim().toLowerCase();
    const amount = `${Math.floor(Math.abs(item.amount_cents) / 100)}.${String(Math.abs(item.amount_cents) % 100).padStart(2, "0")}`;
    return [(item.category ?? "uncategorized"), item.raw_text ?? "", item.merchant ?? ""]
      .some((field) => field.toLowerCase().includes(text)) || amount.includes(text);
  };
  for (const [name, q] of Object.entries(searchCases)) {
    if (q.householdId || q.accountId || q.currency) continue;
    const expected = all.filter((item) => matches(item, q.search)).map((item) => item.id).sort();
    const found = (await readPages(db, ids.alice, q)).map((item) => item.id).sort();
    assert.deepEqual(found, expected, name);
    const summary = await readSummary(db, ids.alice, q);
    assert.equal(summary.transaction_count, expected.length, `${name} summary`);
  }
  // Every script in the fixture is actually found.
  for (const name of [
    "search, Cyrillic in upper case", "search, accented Latin in upper case",
    "search, Greek merchant in upper case", "search, Japanese", "search, Arabic",
    "search, percent sign is literal", "search, underscore is literal",
  ]) {
    assert.ok((await readPages(db, ids.alice, searchCases[name])).length > 0, name);
  }
  assert.deepEqual(await readPages(db, ids.alice, searchCases["search, wildcard characters match nothing else"]), []);
  // A wallet's feed finds its transfers by their description.
  const transfers = await readPages(db, ids.alice, searchCases["search, with a wallet"]);
  assert.ok(transfers.length > 0 && transfers.every((item) => item.id.startsWith("transfer:")));
});

test("a page never carries another member's restricted row or a row owned by someone else", async (t) => {
  const db = await before(t);
  await db.exec(contract);
  const shared = await readPages(db, ids.bob, filterCases["shared space, all time"]);
  const sharedIds = shared.map((item) => item.id);
  assert.ok(sharedIds.includes(row.aliceSharedFull));
  assert.ok(sharedIds.includes(row.bobSharedPrivate));
  assert.ok(!sharedIds.includes(row.aliceSharedPrivate));
  assert.ok(!sharedIds.includes(row.aliceSharedBalances));
  assert.ok(!JSON.stringify(shared).includes("private gift"));
  // The save key is the caller's only.
  assert.ok(shared.every((item) => item.user_id === ids.bob || !("idempotency_key" in item)));

  // Saved through Alice's contact with no owner: hers. Once it names Carol
  // as its owner it is Carol's, and only Carol's.
  const personal = async (userId) =>
    (await readPages(db, userId, filterCases["personal, all time"])).map((item) => item.id);
  assert.ok((await personal(ids.alice)).includes(row.aliceContactPersonal));
  await db.exec(`update public.expenses set user_id = '${ids.carol}' where id = '${row.aliceContactPersonal}'`);
  assert.ok(!(await personal(ids.alice)).includes(row.aliceContactPersonal));
  assert.ok((await personal(ids.carol)).includes(row.aliceContactPersonal));

  await assert.rejects(
    as(db, ids.bob, "select public.get_user_transactions_page_v6($1)", [ids.alice]),
    /Unauthorized transaction page access/,
  );
  await assert.rejects(
    as(db, ids.carol, "select public.get_user_transactions_page_v6($1, $2)", [ids.carol, ids.shared]),
    /Unauthorized household transaction page access/,
  );
});

test("a Space summary counts exactly the rows the Space page lists", async (t) => {
  // Owner decision 2026-12-22: another member's private or balances_only
  // rows never count in my totals. Row level security also shows a row
  // through the caller's contact; the page leaves such a row out, and so
  // must the summary.
  const db = await before(t);
  await db.exec(contract);
  await db.exec(summaryPrivacy);
  await db.query(
    `insert into public.expenses(id, contact_id, user_id, household_id, privacy_scope,
       date, amount_cents, currency, category, created_at, updated_at)
     values ($1, $2, $3, $4, $5, '2026-11-02', 777777, 'EUR', 'food', now(), now()),
            ($6, $2, $3, $4, $7, '2026-11-02', 555555, 'EUR', 'food', now(), now())`,
    [uuid(200), ids.aliceContact, ids.bob, ids.shared, "balances_only", uuid(201), "private"],
  );
  let restricted = 0;
  for (const userId of [ids.alice, ids.bob]) {
    for (const name of ["shared space, all time", "shared space, one month", "shared space, wallet"]) {
      const q = filterCases[name];
      const listed = (await readPages(db, userId, q)).map((item) => item.id);
      const { rows: [expected] } = await db.query(
        `select count(*)::integer as count,
           coalesce(sum(amount_cents * analytics_spending_multiplier)
             filter (where analytics_spending_multiplier <> 0), 0)::bigint as expense,
           coalesce(sum(abs(amount_cents)) filter (where analytics_counts_toward_income), 0)::bigint as income,
           count(*) filter (where user_id is distinct from $2 and privacy_scope <> 'full')::integer as restricted
         from public.expenses where id::text = any($1)`,
        [listed, userId],
      );
      restricted += expected.restricted;
      const summary = await readSummary(db, userId, q);
      assert.equal(summary.transaction_count, expected.count, `${name} count`);
      assert.equal(Number(summary.expense_total_cents), Number(expected.expense), `${name} spending`);
      assert.equal(Number(summary.income_total_cents), Number(expected.income), `${name} income`);
    }
  }
  assert.equal(restricted, 0);
  // Bob's own restricted rows are on his page, so in his totals above.
  const bobListed = (await readPages(db, ids.bob, filterCases["shared space, all time"])).map((item) => item.id);
  assert.ok(bobListed.includes(uuid(200)) && bobListed.includes(uuid(201)));
});

test("a recurring payment is listed and counted in the month it was paid", async (t) => {
  // Owner decision 2026-12-23: rent due 28 December and paid 2 January is
  // January spending. The due date only says which occurrence is paid.
  const db = await before(t);
  await db.exec(contract);
  await db.exec(summaryPrivacy);
  const months = [["2026-12-01", "2026-12-31"], ["2027-01-01", "2027-01-31"]];
  for (const [id, householdId] of [[uuid(210), null], [uuid(211), ids.shared]]) {
    const read = (startDate, endDate) => {
      const q = { ...filterCases["personal, all time"], householdId, startDate, endDate, granularity: "monthly" };
      return Promise.all([readPages(db, ids.alice, q), readSummary(db, ids.alice, q)]);
    };
    const spent = async () => {
      const totals = [];
      for (const month of months) totals.push(Number((await read(...month))[1].expense_total_cents));
      return totals;
    };
    const [december, january] = await spent();
    await db.query(
      `insert into public.expenses(id, user_id, household_id, privacy_scope, date, amount_cents,
         currency, category, type, parent_recurring_id, scheduled_occurrence_date, created_at, updated_at)
       values ($1, $2, $3, 'full', '2027-01-02', 90000, 'EUR', 'rent', 'expense', $4, '2026-12-28', now(), now())`,
      [id, ids.alice, householdId, row.aliceTemplate],
    );
    assert.deepEqual(await spent(), [december, january + 90000]);
    const [dueMonth] = await read(...months[0]);
    const [paidMonth] = await read(...months[1]);
    assert.ok(!dueMonth.some((item) => item.id === id));
    const listed = paidMonth.find((item) => item.id === id);
    assert.equal(listed.date, "2027-01-02");
    assert.equal(listed.scheduled_occurrence_date, "2026-12-28");
  }
});

test("the first page of a long history reads the feed index and stops", async (t) => {
  const db = await before(t);
  await db.exec(contract);
  await db.exec(`
    create index expenses_user_feed_v1_idx on public.expenses
      (user_id, date desc, created_at desc, id)
      where household_id is null and coalesce(is_recurring, false) = false;
    insert into public.expenses(id, user_id, date, amount_cents, currency, created_at, updated_at)
    select ('30000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '${ids.alice}',
      date '2020-01-01' + (n % 2000), n, 'EUR',
      timestamptz '2020-01-01' + n * interval '1 minute', now()
    from generate_series(1, 30000) n;
    analyze public.expenses;
  `);
  const plan = await db.query(`
    explain (analyze, costs off, timing off, summary off)
    select e.id from public.expenses e
    where e.user_id = '${ids.alice}' and e.household_id is null and e.deleted_at is null
      and coalesce(e.is_recurring, false) = false
    order by e.date desc, e.created_at desc, e.id::text desc
    limit 61`);
  const text = plan.rows.map((line) => line["QUERY PLAN"]).join("\n");
  assert.match(text, /expenses_user_feed_v1_idx/, text);
  assert.doesNotMatch(text, /Seq Scan/, text);
  const scanned = Number(/Index Scan[^\n]*rows=(\d+)/.exec(text)?.[1]);
  assert.ok(scanned < 1000, text);
});

test("after the legacy reads are dropped the current ones work and the old ones are gone", async (t) => {
  const db = await before(t);
  await db.exec(contract);
  const pageBefore = await readPages(db, ids.alice, filterCases["personal, wallet"]);
  const summaryBefore = await readSummary(db, ids.alice, filterCases["personal, all time"]);
  await db.exec(dropLegacy);

  assert.deepEqual(await readPages(db, ids.alice, filterCases["personal, wallet"]), pageBefore);
  assert.deepEqual(await readSummary(db, ids.alice, filterCases["personal, all time"]), summaryBefore);
  const [{ payload }] = await as(db, ids.alice, "select public.mobile_sync_pull_v1($1) as payload", [ids.alice]);
  assert.ok(payload.transactions.length > 0);

  const { rows } = await db.query(`
    select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and (
      p.proname like 'get_mobile_delta%' or p.proname like 'get_mobile_transfer_delta%'
      or p.proname like 'get_user_analytics%' or p.proname like 'get_user_transactions_page_v%')
    order by 1`);
  assert.deepEqual(rows.map((r) => r.proname), ["get_user_transactions_page_v6"]);
});
