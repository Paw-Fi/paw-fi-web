// Synthetic Pockets V2 benchmark in isolated PGlite (single-threaded WASM).
// Absolute numbers are not production latencies; compare the columns.
// Run: deno run -A --no-check supabase/tests/pockets_v2_benchmark.ts
import type { PGlite } from "npm:@electric-sql/pglite@0.3.14";
import {
  actor,
  applyV2,
  legacyFixture,
  monthRead,
  savePlan,
} from "./pockets_v2_fixture.ts";

const MONTHS = 12;
const POCKETS = 10;
const EXPENSES = 8000;
const ASSIGNMENTS = 300;
const categories = Array.from({ length: 14 }, (_, i) => `cat${i}`);
const lineage = (i: number) =>
  `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

function monthDate(offset: number) {
  const date = new Date(Date.UTC(2025, 0, 15));
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0, 10);
}

async function seed(db: PGlite) {
  await db.exec("set role authenticated");
  for (let m = 0; m < MONTHS; m++) {
    await savePlan(db, {
      key: `bench-${m}`,
      revision: 0,
      month: monthDate(m),
      total: 1_000_000,
      pockets: Array.from({ length: POCKETS }, (_, p) => ({
        id: `optimistic-${m}-${p}`,
        name: `Pocket ${p}`,
        currency: "USD",
        budgetAmountCents: 100_000,
        categories: [categories[p], categories[(p + 3) % 14]],
        rolloverGroupId: lineage(p + 1),
        rolloverEnabled: p % 2 === 0,
      })),
    });
  }
  await db.exec("reset role");
  await db.query(
    `insert into expenses(amount_cents, analytics_spending_multiplier, analytics_is_final, currency, date,
      is_recurring, user_id, category, privacy_scope)
    select (500 + (g * 37) % 20000), case when g % 23 = 0 then -1 else 1 end, true,
      case when g % 9 = 0 then 'EUR' else 'USD' end,
      date '2025-01-15' + ((g * 7919) % (${MONTHS} * 30)),
      false, $1, 'cat' || (g % 14), 'full'
    from generate_series(1, ${EXPENSES}) g`,
    [actor],
  );
}

async function time<T>(label: string, runs: number, work: () => Promise<T>) {
  await work(); // warm
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await work();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return { label, median_ms: Number(samples[Math.floor(runs / 2)].toFixed(1)) };
}

async function measure(db: PGlite, phase: string) {
  await db.query("select set_config('audit.wall_time','2026-12-20',false)");
  await db.exec("set role authenticated");
  try {
    const month = monthDate(MONTHS - 1);
    return [
      await time(`${phase}: month read (forecast on)`, 5, () =>
        monthRead(db, { month }),
      ),
      await time(`${phase}: month read (forecast off)`, 5, () =>
        monthRead(db, { month, forecast: false }),
      ),
      await time(`${phase}: rollover history 12 months`, 5, () =>
        db.query(
          "select public.get_pocket_rollover_history_v2(auth.uid(),'personal',null,'USD',$1::uuid,$2::date,12)",
          [lineage(1), month],
        ),
      ),
    ];
  } finally {
    await db.exec("reset role");
  }
}

const db = await legacyFixture();
await seed(db);
const results = [...(await measure(db, "legacy (before migration)"))];
await applyV2(db);
results.push(...(await measure(db, "after migration, legacy state")));
await db.query(`insert into pocket_feature_activations(feature, scope_kind, scope_id, activated_from_month)
  values ('transaction_assignments','global',null,'2025-01-01'), ('multi_currency_pockets','global',null,'2025-01-01')`);
await db.query(
  `insert into pocket_transaction_assignments(expense_id, pocket_id, owner_user_id, state, last_mutation_id)
  select id, $2::uuid, $1, case when n % 2 = 0 then 'include' else 'exclude' end, 'bench'
  from (select id, row_number() over (order by id) n from expenses) e where n <= ${ASSIGNMENTS}`,
  [actor, lineage(1)],
);
results.push(...(await measure(db, "V2 state (300 decisions)")));
await db.query(
  `update budget_envelopes set currency_tracking = 'all' where rollover_group_id = $1`,
  [lineage(2)],
);
await db.query(`insert into currency_rate_snapshots(base_currency, rates, source, source_updated_at, fetched_at, expires_at)
  values ('USD', '{"USD":1,"EUR":0.9}', 'bench', '2024-12-01T00:00:00Z', now(), now() + interval '1 day')`);
results.push(...(await measure(db, "V2 state + multi-currency Pocket")));
console.table(results);
await db.close();
