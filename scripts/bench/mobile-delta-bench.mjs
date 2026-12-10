// Compares get_mobile_delta_v6 with get_mobile_delta_v7 on a large account.
//
//   node scripts/bench/mobile-delta-bench.mjs [rows=50000]
//
// Runs the production SQL in PGlite (PostgreSQL compiled to WebAssembly), so
// absolute times are far slower than a real server. Read the ratios and how
// each version scales with history, not the milliseconds.
import { performance } from "node:perf_hooks";
import {
  database,
  delta,
  ids,
  migration,
} from "../../tests/support/mobile-sync-postgres.mjs";

const rows = Number(process.argv[2] ?? 50000);
const db = await database();
await db.exec(await migration("20261211120000_mobile_read_privacy_parity.sql"));
await db.exec(await migration("20261211130000_mobile_sync_v7.sql"));
await db.exec(`
  insert into public.expenses(id, user_id, date, amount_cents, currency, category, raw_text, created_at, updated_at)
  select
    ('10000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
    '${ids.alice}', date '2021-01-01' + (n % 2000), 100 + n % 5000, 'EUR',
    'category_' || (n % 20), 'Purchase number ' || n,
    timestamptz '2021-01-01' + (n || ' seconds')::interval,
    timestamptz '2021-01-01' + (n || ' seconds')::interval
  from generate_series(1, ${rows}) n;
  analyze public.expenses;
`);

async function time(label, run, repeats = 5) {
  await run();
  const samples = [];
  for (let index = 0; index < repeats; index++) {
    const started = performance.now();
    await run();
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  console.log(`${label.padEnd(46)} median ${samples[Math.floor(repeats / 2)].toFixed(1)} ms`);
}

const head = await delta(db, "v7", ids.alice, { since: "2026-12-01T00:00:00Z" });
console.log(`rows visible to the caller: ${rows} (+ fixture rows); head pull returns ${head.transactions.length}`);
for (const version of ["v6", "v7"]) {
  await time(`${version} no-change pull (cursor at head)`, () =>
    delta(db, version, ids.alice, { since: "2026-12-01T00:00:00Z" }));
  await time(`${version} first page of an initial sync (500 rows)`, () =>
    delta(db, version, ids.alice, { limit: 500 }), 3);
  await time(`${version} page from the middle of an initial sync`, () =>
    delta(db, version, ids.alice, {
      since: new Date(Date.UTC(2021, 0, 1) + (rows / 2) * 1000).toISOString(),
      sinceId: `10000000-0000-4000-8000-${String(rows / 2).padStart(12, "0")}`,
      limit: 500,
    }), 3);
}
await db.close();
