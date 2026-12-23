// What save_pockets_month_v1 keeps and refuses (PGlite). No deployed database.
// Run: deno test -A --no-check supabase/tests/pocket_save_rules_postgres_test.ts
import type { PGlite } from "npm:@electric-sql/pglite@0.3.14";
import {
  actor,
  applyV2,
  assert,
  asUser,
  legacyFixture,
  savePlan,
  V2_MIGRATIONS,
} from "./pockets_v2_fixture.ts";

const SAVE_KEEPS_CATEGORIES =
  "20261226060000_pocket_save_keeps_unlisted_categories.sql";
const month = "2026-12-01";

async function fixture() {
  const db = await legacyFixture();
  await applyV2(db, [...V2_MIGRATIONS, SAVE_KEEPS_CATEGORIES]);
  return db;
}

type Pocket = {
  id: string;
  name: string;
  budgetAmountCents?: number;
  categories?: string[];
  [field: string]: unknown;
};

let saves = 0;
/** Saves the month as [actor] from its current revision. */
async function save(
  db: PGlite,
  pockets: Pocket[],
  options: { total?: number; month?: string; deleted?: string[] } = {},
) {
  const savedMonth = options.month ?? month;
  const revision = (
    await db.query<{ revision: number }>(
      "select revision::int from public.pocket_month_revisions where scope_kind = 'personal' and period_month = $1 and currency = 'USD'",
      [savedMonth],
    )
  ).rows[0]?.revision;
  return await asUser(db, actor, () =>
    savePlan(db, {
      key: `save-${++saves}`,
      revision: revision ?? 0,
      month: savedMonth,
      total: options.total ?? 100000,
      deleted: options.deleted,
      pockets: pockets.map((pocket) => ({
        currency: "USD",
        budgetAmountCents: 10000,
        ...pocket,
      })) as never,
    }),
  );
}

async function pocketsOf(db: PGlite, savedMonth = month) {
  return (
    await db.query<{ id: string; name: string; categories: string[] }>(
      `select e.id, e.name, coalesce(array_agg(l.category order by l.category)
         filter (where l.category is not null), '{}') categories
       from public.budget_envelopes e
       join public.budgets b on b.id = e.budget_id
       left join public.envelope_category_links l on l.envelope_id = e.id
       where b.period_month = $1 group by e.id, e.name order by e.name`,
      [savedMonth],
    )
  ).rows;
}

Deno.test("a save without a Pocket's categories keeps its links", async () => {
  const db = await fixture();
  try {
    await save(db, [
      { id: "optimistic-1", name: "Food", categories: ["groceries", "coffee"] },
      { id: "optimistic-2", name: "Rent", categories: ["housing"] },
    ]);
    const [food, rent] = await pocketsOf(db);

    // Renamed offline: the app did not know Food's categories.
    await save(db, [
      { id: food.id, name: "Groceries" },
      { id: rent.id, name: "Rent", categories: ["housing", "utilities"] },
    ]);
    const renamed = await pocketsOf(db);
    assert(
      JSON.stringify(
        renamed.map(({ name, categories }) => [name, categories]),
      ) ===
        JSON.stringify([
          ["Groceries", ["coffee", "groceries"]],
          ["Rent", ["housing", "utilities"]],
        ]),
      JSON.stringify(renamed),
    );

    // An empty list still removes them.
    await save(db, [
      { id: food.id, name: "Groceries", categories: [] },
      { id: rent.id, name: "Rent", categories: ["housing"] },
    ]);
    const cleared = await pocketsOf(db);
    assert(
      JSON.stringify(cleared.map(({ categories }) => categories)) ===
        JSON.stringify([[], ["housing"]]),
      JSON.stringify(cleared),
    );
  } finally {
    await db.close();
  }
});
