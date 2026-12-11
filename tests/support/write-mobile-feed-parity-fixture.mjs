// Writes the fixture for the mobile test that compares local feed reads with
// the server's:
//
//   node tests/support/write-mobile-feed-parity-fixture.mjs <output.json>
//
// It loads deterministic rows into real PostgreSQL (PGlite), then records
// (a) the rows a device receives through get_mobile_delta_v7 and (b) what the
// production summary and page functions return for a set of queries. The
// mobile test stores (a) in SQLite and must reproduce (b) from it.
import { writeFile } from "node:fs/promises";
import { as, database, delta, ids, migration, row } from "./mobile-sync-postgres.mjs";

const output = process.argv[2];
if (!output) throw new Error("usage: write-mobile-feed-parity-fixture.mjs <output.json>");

const db = await database();
await db.exec(await migration("20261211120000_mobile_read_privacy_parity.sql"));
await db.exec(await migration("20261211130000_mobile_sync_v7.sql"));
const summarySource = await migration("20260815120000_fix_sync_job_enqueue_and_summary_analytics.sql");
const summaryStart = summarySource.indexOf("create or replace function public.get_user_transactions_summary_v2(");
await db.exec(summarySource.slice(summaryStart, summarySource.indexOf("\n$$;", summaryStart) + 4));
await db.exec("grant execute on all functions in schema public to authenticated;");
// A row nobody owns cannot be filed on a device; see the delta tests.
await db.exec(`delete from public.expenses where id = '${row.orphanShared}'`);

// Deterministic rows: a linear congruential sequence, no clock, no Math.random.
let seed = 20261211;
const next = (modulus) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % modulus;
};
const pick = (values) => values[next(values.length)];
const categories = ["food", "travel", "rent", "salary", "Fun", null];
for (let n = 1; n <= 420; n++) {
  const shared = next(5) === 0;
  const owner = shared ? pick([ids.alice, ids.bob]) : ids.alice;
  const income = next(8) === 0;
  const final = next(14) !== 0;
  const refund = !income && next(20) === 0;
  const day = next(760);
  const created = new Date(Date.UTC(2024, 10, 1) + day * 86400000 + n * 60000);
  const date = created.toISOString().slice(0, 10);
  await db.query(
    `insert into public.expenses(
       id, user_id, household_id, privacy_scope, date, amount_cents, currency,
       category, raw_text, merchant, account_id, type, analytics_class,
       analytics_is_final, analytics_spending_multiplier,
       analytics_counts_toward_income, created_at, updated_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$17)`,
    [
      `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
      owner,
      shared ? ids.shared : null,
      shared && owner === ids.bob && next(6) === 0 ? pick(["private", "balances_only"]) : "full",
      date,
      100 + next(90000),
      pick(["EUR", "EUR", "USD", "SGD"]),
      pick(categories),
      pick(["Lunch at cafe", "Train ticket", "Monthly rent", "Payroll", null]),
      pick(["Cafe Uno", "Rail Co", null]),
      pick([ids.wallet, ids.wallet2, null]),
      income ? "income" : "expense",
      income ? "income" : refund ? "refund_or_reversal" : "consumer_spend",
      final,
      !final || income ? 0 : refund ? -1 : 1,
      final && income,
      created.toISOString(),
    ],
  );
}

// What the device holds after syncing to the end of the change stream.
const rows = [];
let cursor = { since: null, sinceId: null };
for (;;) {
  const payload = await delta(db, "v7", ids.alice, { ...cursor, limit: 300 });
  rows.push(...payload.transactions);
  if (!payload.hasMore) break;
  cursor = { since: payload.nextCursor, sinceId: payload.nextCursorId };
}

// Transfers reach a device through their own change stream, two rows each.
const [{ transfers }] = await as(
  db,
  ids.alice,
  "select public.get_mobile_transfer_delta_v1($1) as transfers",
  [ids.alice],
);
rows.push(...transfers.transactions);

const query = (overrides = {}) => ({
  householdId: null,
  currency: null,
  currencies: null,
  category: null,
  accountId: null,
  includeUnassignedAccount: false,
  categories: null,
  type: "all",
  search: null,
  startDate: null,
  endDate: null,
  granularity: "yearly",
  ...overrides,
});
const cases = {
  "personal, all time": query(),
  "personal, monthly buckets": query({ granularity: "monthly" }),
  "personal, one month by day": query({ startDate: "2026-03-01", endDate: "2026-03-31", granularity: "daily" }),
  "personal, quarter by week": query({ startDate: "2025-12-15", endDate: "2026-03-14", granularity: "weekly" }),
  "personal, one currency": query({ currency: "USD", currencies: ["USD"] }),
  "personal, two currencies": query({ currencies: ["EUR", "SGD"], granularity: "monthly" }),
  "personal, category": query({ category: "food" }),
  "personal, mixed-case category": query({ category: "fun" }),
  "personal, uncategorized": query({ category: "uncategorized" }),
  "personal, categories": query({ categories: ["travel", "rent"] }),
  "personal, expenses": query({ type: "expense" }),
  "personal, income": query({ type: "income" }),
  "personal, search text": query({ search: "train" }),
  "personal, wallet": query({ accountId: ids.wallet2 }),
  "personal, wallet with unassigned": query({ accountId: ids.wallet2, includeUnassignedAccount: true }),
  "personal, other wallet": query({ accountId: ids.wallet }),
  "shared space, all time": query({ householdId: ids.shared, granularity: "monthly" }),
  "shared space, one month": query({ householdId: ids.shared, startDate: "2026-01-01", endDate: "2026-01-31", granularity: "daily" }),
  "personal, empty range": query({ startDate: "2020-01-01", endDate: "2020-01-31" }),
};

const recorded = [];
for (const [name, q] of Object.entries(cases)) {
  const filters = [q.householdId, q.currency, q.currencies, q.category, q.accountId, q.includeUnassignedAccount, q.categories, q.type, q.search, q.startDate, q.endDate];
  const [{ summary }] = await as(
    db,
    ids.alice,
    `select public.get_user_transactions_summary_v2($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) as summary`,
    [ids.alice, ...filters, q.granularity],
  );
  const pageIds = [];
  let page = { date: null, createdAt: null, id: null };
  for (;;) {
    const [{ payload }] = await as(
      db,
      ids.alice,
      `select public.get_user_transactions_page_v6($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) as payload`,
      [ids.alice, ...filters, 200, page.date, page.createdAt, page.id],
    );
    pageIds.push(...payload.items.map((item) => item.id));
    if (!payload.has_more) break;
    page = { date: payload.next_cursor.date, createdAt: payload.next_cursor.created_at, id: payload.next_cursor.id };
  }
  recorded.push({ name, query: q, summary, ids: pageIds });
}

// One row or case per line, empty fields left out, to keep the file small.
const compact = (value) =>
  JSON.stringify(value, (_, field) => (field === null ? undefined : field));
await writeFile(
  output,
  [
    `{"userId": ${JSON.stringify(ids.alice)},`,
    `"sharedSpaceId": ${JSON.stringify(ids.shared)},`,
    `"rows": [`,
    rows.map(compact).join(",\n"),
    `],`,
    `"cases": [`,
    recorded.map(compact).join(",\n"),
    `]}`,
    "",
  ].join("\n"),
);
console.log(`${rows.length} device rows, ${recorded.length} cases -> ${output}`);
await db.close();
