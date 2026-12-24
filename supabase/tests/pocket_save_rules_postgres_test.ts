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
const NAMES_AND_COPIES = "20261226060500_pocket_names_and_copied_settings.sql";
const month = "2026-12-01";

async function fixture() {
  const db = await legacyFixture();
  await applyV2(db, [
    ...V2_MIGRATIONS,
    SAVE_KEEPS_CATEGORIES,
    NAMES_AND_COPIES,
  ]);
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

/** The error of a refused save; nothing it wrote stays. */
async function refusal(run: Promise<unknown>) {
  try {
    await run;
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

const same = (left: unknown, right: unknown, what: string) =>
  assert(
    JSON.stringify(left) === JSON.stringify(right),
    `${what}: ${JSON.stringify(left)}`,
  );

Deno.test(
  "a new or renamed Pocket cannot take another Pocket's name",
  async () => {
    const db = await fixture();
    try {
      await save(db, [
        {
          id: "optimistic-1",
          name: "Food",
          budgetAmountCents: 30000,
          categories: ["groceries"],
        },
        { id: "optimistic-2", name: "Οδος", categories: [] },
        { id: "optimistic-3", name: "İnternet", categories: [] },
        { id: "optimistic-4", name: "Straße", categories: [] },
        { id: "optimistic-5", name: "Еда", categories: [] },
      ]);
      const before = await pocketsOf(db);
      const food = before.find((pocket) => pocket.name === "Food")!;
      const eda = before.find((pocket) => pocket.name === "Еда")!;
      for (const name of [
        "Food",
        " food\u3000",
        "ΟΔΟΣ",
        "internet",
        "STRASSE",
        "ЕДА",
      ]) {
        same(
          await refusal(
            save(db, [{ id: "optimistic-new", name, categories: ["coffee"] }]),
          ),
          "POCKET_NAME_TAKEN",
          `new ${name}`,
        );
      }
      same(
        await refusal(save(db, [{ id: eda.id, name: "FOOD" }])),
        "POCKET_NAME_TAKEN",
        "renamed",
      );
      same(
        await refusal(
          save(db, [
            { id: "optimistic-a", name: "Pets" },
            { id: "optimistic-b", name: "pets" },
          ]),
        ),
        "POCKET_NAME_TAKEN",
        "two new Pockets",
      );
      same(await pocketsOf(db), before, "nothing was written");

      // Its own name in other letters is not another Pocket's name.
      await save(db, [{ id: food.id, name: "FOOD" }]);
      same(
        (await pocketsOf(db)).find((pocket) => pocket.id === food.id)?.name,
        "FOOD",
        "own name",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test("a new Pocket keeps the ID its app gave it", async () => {
  // Both apps send it from the first save (their settleHeldPocketNames), to
  // find a Pocket whose save arrived but was never answered.
  const db = await fixture();
  try {
    const own = "11111111-2222-4333-8444-555555555555";
    const other = "11111111-2222-4333-8444-666666666666";
    await save(db, [
      { id: "optimistic-1", name: "Food", categories: ["groceries"] },
    ]);
    await save(
      db,
      [
        {
          id: "optimistic-2",
          name: "Fun",
          categories: ["games"],
          rolloverGroupId: own,
        },
      ],
      // Made and deleted before its first save: the server never had it.
      { deleted: ["optimistic-never-saved"] },
    );
    same(
      (
        await db.query(
          `select e.name, e.rollover_group_id = $1 as own, e.currency_tracking, e.rollover_enabled
           from public.budget_envelopes e order by e.name`,
          [own],
        )
      ).rows,
      [
        {
          name: "Food",
          own: false,
          currency_tracking: null,
          rollover_enabled: false,
        },
        {
          name: "Fun",
          own: true,
          currency_tracking: null,
          rollover_enabled: false,
        },
      ],
      "stored",
    );
    // It is no licence for a name that is taken.
    for (const rolloverGroupId of [own, other]) {
      same(
        await refusal(
          save(db, [{ id: "optimistic-3", name: "food", rolloverGroupId }]),
        ),
        "POCKET_NAME_TAKEN",
        "a taken name",
      );
    }
  } finally {
    await db.close();
  }
});

Deno.test("a name given up in the same save is free", async () => {
  const db = await fixture();
  try {
    await save(db, [
      { id: "optimistic-1", name: "Food", categories: ["groceries"] },
      { id: "optimistic-2", name: "Fun", categories: ["games"] },
      { id: "optimistic-3", name: "Pets", categories: ["pets"] },
    ]);
    const [food, fun, pets] = await pocketsOf(db);
    // Made offline and sent as one save: Food deleted and created again; Pets
    // renamed to Animals, then Fun to Pets.
    await save(
      db,
      [
        { id: fun.id, name: "Pets" },
        { id: pets.id, name: "Animals" },
        { id: "optimistic-4", name: "Food", categories: ["coffee"] },
      ],
      { deleted: [food.id] },
    );
    const after = await pocketsOf(db);
    same(
      after.map(({ name, categories }) => [name, categories]),
      [
        ["Animals", ["pets"]],
        ["Food", ["coffee"]],
        ["Pets", ["games"]],
      ],
      "month",
    );
    assert(
      after.every((pocket) => pocket.id !== food.id),
      "the deleted Pocket was reused",
    );
  } finally {
    await db.close();
  }
});

Deno.test(
  "a month that already has similar names still saves and copies",
  async () => {
    const db = await fixture();
    try {
      await save(db, [
        { id: "optimistic-1", name: "Food", categories: ["groceries"] },
        { id: "optimistic-2", name: "b", categories: ["coffee"] },
        { id: "optimistic-3", name: "c", categories: ["pets"] },
      ]);
      // As older versions could save them.
      await db.exec(`
      update public.budget_envelopes set name = 'food', currency_tracking = 'all',
        budget_percentage = 12.5 where name = 'b';
      update public.budget_envelopes set name = 'Food ' where name = 'c';
    `);
      const existing = await pocketsOf(db);
      await save(
        db,
        existing.map(({ id, name }) => ({
          id,
          name: name.trim(),
          budgetAmountCents: 25000,
        })),
      );
      same(await pocketsOf(db), existing, "saved");

      // Copied by hand; queued by a version that did not send the tracking.
      const lineage = new Map(
        (
          await db.query<{ id: string; rollover_group_id: string }>(
            "select id, rollover_group_id from public.budget_envelopes",
          )
        ).rows.map((row) => [row.id, row.rollover_group_id]),
      );
      await save(
        db,
        existing.map(({ id, name, categories }, index) => ({
          id: `optimistic-copy-${index}`,
          name,
          categories,
          rolloverGroupId: lineage.get(id),
        })),
        { month: "2027-01-01", total: 70000 },
      );
      const copied = await pocketsOf(db, "2027-01-01");
      same(
        copied.map(({ name, categories }) => [name, categories]),
        existing.map(({ name, categories }) => [name, categories]),
        "copied",
      );
      same(
        (
          await db.query(
            `select e.name, e.currency_tracking, e.budget_percentage::float percentage
           from public.budget_envelopes e join public.budgets b on b.id = e.budget_id
           where b.period_month = '2027-01-01' order by e.name`,
          )
        ).rows,
        [
          { name: "Food", currency_tracking: null, percentage: 0 },
          { name: "Food ", currency_tracking: null, percentage: 0 },
          { name: "food", currency_tracking: "all", percentage: 12.5 },
        ],
        "settings",
      );

      // A copy does not replace a Pocket the month has, either.
      same(
        await refusal(
          save(
            db,
            [
              {
                id: "optimistic-copy-again",
                name: "FOOD",
                rolloverGroupId: lineage.get(existing[0].id),
              },
            ],
            { month: "2027-01-01" },
          ),
        ),
        "POCKET_NAME_TAKEN",
        "copy over an existing Pocket",
      );
    } finally {
      await db.close();
    }
  },
);
