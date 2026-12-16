// 20261219111000_pocket_successor_category_links in isolated PostgreSQL
// (PGlite). No deployed database. Pocket, revision and continuation SQL comes
// from the repository migrations; auth and calendar infrastructure is stubbed
// by pockets_v2_fixture.ts.
import type { PGlite } from "npm:@electric-sql/pglite@0.3.14";
import {
  actor,
  applyV2,
  assert,
  asUser,
  legacyFixture,
  member,
  monthRead,
  outsider,
  SINGLE_POCKET_MIGRATION,
  space,
  TRACK_AUTOMATICALLY_MIGRATION,
  UNIFIED_POCKETS_MIGRATIONS,
  V2_MIGRATIONS,
} from "./pockets_v2_fixture.ts";
import { migrationFixtureURL } from "./migration-fixture.mjs";

const MIGRATION = "20261219111000_pocket_successor_category_links.sql";

// Months relative to the UTC calendar month the migration reads from now().
const monthStart = (offset: number) => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
    .toISOString()
    .slice(0, 10);
};
const PREV2 = monthStart(-2);
const PREV = monthStart(-1);
const CUR = monthStart(0);
const NEXT = monthStart(1);

const id = (n: number) =>
  `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

// The migration keeps the previous month too when it is still a reader's
// current financial cycle (start day after today, one day of time-zone
// margin). Start day 1 readers are there only on the first day of a month.
const FIRST_DAY = new Date().getUTCDate() === 1;

// Budgets: personal USD (closed, closed, current, continued next), personal
// EUR (closed and the latest closed month, no current month), Space USD, and
// a late-start-day user whose current cycle is the previous month while the
// current calendar month is already saved.
const B = {
  usdPrev2: id(101),
  usdPrev: id(102),
  usdCur: id(103),
  usdNext: id(104),
  eurPrev2: id(111),
  eurPrev: id(112),
  spacePrev: id(121),
  spaceCur: id(122),
  latePrev2: id(131),
  latePrev: id(132),
  lateCur: id(133),
};

interface Envelope {
  id: string;
  budget: string;
  name: string;
  categories: string[];
  household?: boolean;
}

const ENVELOPES: Envelope[] = [
  // Closed months of a chain that has a current month: unchanged.
  { id: id(201), budget: B.usdPrev2, name: "Shop", categories: ["shopping"] },
  { id: id(202), budget: B.usdPrev, name: "Shop", categories: ["shopping"] },
  {
    id: id(203),
    budget: B.usdPrev,
    name: "Bills",
    categories: ["taxes and fees"],
  },
  // Current month.
  { id: id(211), budget: B.usdCur, name: "Shop", categories: ["Shopping "] },
  {
    id: id(212),
    budget: B.usdCur,
    name: "Gadgets",
    categories: ["electronics & tech"],
  },
  {
    id: id(213),
    budget: B.usdCur,
    name: "Fun",
    categories: ["entertainment", "hobbies"],
  },
  {
    id: id(214),
    budget: B.usdCur,
    name: "Bills",
    categories: ["taxes and fees", "utilities"],
  },
  { id: id(215), budget: B.usdCur, name: "Food", categories: ["dining out"] },
  {
    id: id(216),
    budget: B.usdCur,
    name: "Treats",
    categories: ["dining out", "groceries"],
  },
  { id: id(217), budget: B.usdCur, name: "Health", categories: ["healthcare"] },
  { id: id(218), budget: B.usdCur, name: "Meds", categories: ["Pharmacy"] },
  {
    id: id(219),
    budget: B.usdCur,
    name: "Groceries",
    categories: ["groceries"],
  },
  // coffee & tea (detailed) beats dining out (broad) for coffee & snacks: only
  // Cafe receives it.
  { id: id(220), budget: B.usdCur, name: "Cafe", categories: ["coffee & tea"] },
  // restaurants -> dining out maps onto a broader key: excluded, adds nothing.
  {
    id: id(222),
    budget: B.usdCur,
    name: "Eat out",
    categories: ["restaurants"],
  },
  // Continued, untouched next month.
  { id: id(221), budget: B.usdNext, name: "Shop", categories: ["shopping"] },
  // EUR chain: the latest month is closed and is the continuation source.
  { id: id(231), budget: B.eurPrev2, name: "Trips", categories: ["travel"] },
  { id: id(232), budget: B.eurPrev, name: "Trips", categories: ["travel"] },
  // Different former keys of one new key in different Pockets: parking &
  // tolls goes to neither.
  { id: id(233), budget: B.eurPrev, name: "Park", categories: ["parking"] },
  { id: id(234), budget: B.eurPrev, name: "Toll", categories: ["tolls"] },
  // Shared Space: the Care Pocket was deleted from the current month.
  {
    id: id(241),
    budget: B.spacePrev,
    name: "Care",
    categories: ["healthcare"],
    household: true,
  },
  {
    id: id(242),
    budget: B.spacePrev,
    name: "Gifts",
    categories: ["gifts and donations"],
    household: true,
  },
  {
    id: id(243),
    budget: B.spaceCur,
    name: "Gifts",
    categories: ["gifts and donations"],
    household: true,
  },
  {
    id: id(244),
    budget: B.spaceCur,
    name: "Transport",
    // tolls -> parking & tolls: this Pocket already links it.
    categories: ["transportation", "parking & tolls ", "tolls"],
    household: true,
  },
  {
    id: id(245),
    budget: B.spaceCur,
    name: "Away",
    categories: ["travel"],
    household: true,
  },
  // electricity -> utilities is excluded: Power stays unchanged.
  {
    id: id(246),
    budget: B.spaceCur,
    name: "Power",
    categories: ["electricity"],
    household: true,
  },
  // internet -> internet & phone (pair merge).
  {
    id: id(247),
    budget: B.spaceCur,
    name: "Net",
    categories: ["internet"],
    household: true,
  },
  // Two Pockets that already share dining out both receive coffee & snacks.
  {
    id: id(248),
    budget: B.spaceCur,
    name: "Brunch",
    categories: ["dining out"],
    household: true,
  },
  {
    id: id(249),
    budget: B.spaceCur,
    name: "Diner",
    categories: ["dining out"],
    household: true,
  },
  // Late start day: the previous and the current month change, not earlier.
  {
    id: id(251),
    budget: B.latePrev2,
    name: "Care",
    categories: ["healthcare"],
  },
  { id: id(252), budget: B.latePrev, name: "Care", categories: ["healthcare"] },
  // Both Pockets share parking (one also has tolls): both receive parking &
  // tolls.
  {
    id: id(255),
    budget: B.latePrev,
    name: "Car",
    categories: ["parking", "tolls"],
  },
  { id: id(256), budget: B.latePrev, name: "Garage", categories: ["parking"] },
  {
    id: id(253),
    budget: B.lateCur,
    name: "Care",
    // dental care -> healthcare is excluded; healthcare -> pharmacy applies.
    categories: ["healthcare", "dental care"],
  },
  // fuel / gas -> fuel gas (rename).
  { id: id(254), budget: B.lateCur, name: "Fuel", categories: ["fuel / gas"] },
  // Narrow Pockets never absorb a broad key: both stay unchanged.
  {
    id: id(257),
    budget: B.lateCur,
    name: "Dentist",
    categories: ["dental care"],
  },
  {
    id: id(258),
    budget: B.lateCur,
    name: "Study",
    categories: ["books & study materials"],
  },
];

// Pockets whose detailed keys map onto broader keys: never changed.
const UNCHANGED_POCKETS = [
  id(222),
  id(233),
  id(234),
  id(246),
  id(257),
  id(258),
];

const ADDED = [
  [id(211), "clothing & shoes"],
  [id(214), "fees & charges"],
  [id(214), "internet & phone"],
  [id(214), "taxes"],
  [id(220), "coffee & snacks"],
  [id(221), "clothing & shoes"],
  [id(221), "electronics & tech"],
  [id(232), "flights"],
  [id(232), "hotels"],
  [id(243), "charity"],
  [id(243), "gifts"],
  [id(245), "flights"],
  [id(245), "hotels"],
  [id(247), "internet & phone"],
  [id(248), "coffee & snacks"],
  [id(249), "coffee & snacks"],
  [id(252), "pharmacy"],
  [id(253), "pharmacy"],
  [id(254), "fuel gas"],
  [id(255), "parking & tolls"],
  [id(256), "parking & tolls"],
  // Start day 1 readers within the time-zone margin of the first day.
  ...(FIRST_DAY
    ? [
      [id(202), "clothing & shoes"],
      [id(202), "electronics & tech"],
      [id(203), "fees & charges"],
      [id(203), "taxes"],
      [id(241), "pharmacy"],
      [id(242), "charity"],
      [id(242), "gifts"],
    ]
    : []),
]
  .map(([envelope, category]) => `${envelope}|${category}`)
  .sort();

async function migrate(db: PGlite) {
  await db.exec(await Deno.readTextFile(migrationFixtureURL(MIGRATION)));
}

async function setup(): Promise<PGlite> {
  const db = await legacyFixture();
  const [system, ...later] = UNIFIED_POCKETS_MIGRATIONS;
  await applyV2(db, [...V2_MIGRATIONS, system]);
  // As pockets_v2_postgres_test: "now" reads audit.wall_time, any other
  // instant (the rollout) its UTC wall time.
  await db.exec(
    `create or replace function public.recurring_recipient_wall_now_v1(uuid, timestamptz)
    returns timestamp language sql stable as $$
      select case when $2 = now()
        then coalesce(nullif(current_setting('audit.wall_time', true), ''), '2026-12-17')::timestamp
        else ($2 at time zone 'UTC') end
    $$;`,
  );
  await db.query(
    "update pocket_system_rollout set created_at = $1::timestamptz",
    [`${CUR}T08:00:00Z`],
  );
  await db.exec(`create table if not exists public.user_contacts (
    id uuid primary key default gen_random_uuid(), user_id uuid,
    preferred_timezone text, financial_month_start_day integer,
    created_at timestamptz not null default now(), updated_at timestamptz default now());`);
  await applyV2(db, [
    ...later,
    TRACK_AUTOMATICALLY_MIGRATION,
    SINGLE_POCKET_MIGRATION,
    "20261219102000_pocket_category_link_remap.sql",
  ]);
  await db.query("select set_config('audit.wall_time', $1, false)", [
    new Date().toISOString().slice(0, 10),
  ]);
  await db.exec(
    `insert into test_start_days values ('${actor}', 1), ('${member}', 1), ('${outsider}', 31);`,
  );
  return db;
}

async function seed(db: PGlite) {
  const budgets: [string, string | null, string, string, string][] = [
    [B.usdPrev2, null, actor, PREV2, "USD"],
    [B.usdPrev, null, actor, PREV, "USD"],
    [B.usdCur, null, actor, CUR, "USD"],
    [B.usdNext, null, actor, NEXT, "USD"],
    [B.eurPrev2, null, actor, PREV2, "EUR"],
    [B.eurPrev, null, actor, PREV, "EUR"],
    [B.spacePrev, space, member, PREV, "USD"],
    [B.spaceCur, space, member, CUR, "USD"],
    [B.latePrev2, null, outsider, PREV2, "USD"],
    [B.latePrev, null, outsider, PREV, "USD"],
    [B.lateCur, null, outsider, CUR, "USD"],
  ];
  for (const [budget, household, user, month, currency] of budgets) {
    await db.query(
      `insert into budgets (id, user_id, household_id, period_month, currency, total_budget_cents)
       values ($1, $2, $3, $4::date, $5, 100000)`,
      [budget, user, household, month, currency],
    );
  }
  for (const e of ENVELOPES) {
    const budget = budgets.find(([b]) => b === e.budget)!;
    await db.query(
      `insert into budget_envelopes (id, budget_id, user_id, household_id, name, currency,
         budget_amount_cents, rollover_group_id)
       values ($1, $2, $3, $4, $5, $6, 20000, $7)`,
      [
        e.id,
        e.budget,
        budget[2],
        e.household ? space : null,
        e.name,
        budget[4],
        // One stable Pocket identity per name and scope.
        id(
          900 +
            [
              ...new Set(ENVELOPES.map((x) => `${!!x.household}:${x.name}`)),
            ].indexOf(`${!!e.household}:${e.name}`),
        ),
      ],
    );
    await db.query(
      `insert into envelope_allocations (envelope_id, period_month, amount_cents)
       values ($1, date_trunc('month', $2::date)::date, 20000)`,
      [e.id, budget[3]],
    );
    for (const category of e.categories) {
      await db.query(
        "insert into envelope_category_links (envelope_id, category) values ($1, $2)",
        [e.id, category],
      );
    }
  }
  // The next month was continued from the current one and is untouched
  // (marked under its own write scope, as pocket_copy_period_v1 does).
  await db.query("select set_config('moneko.pocket_write_scope', $1, false)", [
    `personal:${actor}:USD:${NEXT}`,
  ]);
  await db.query(
    `update budgets b set continued_from_budget_id = $1,
       continued_revision = (select r.revision from pocket_month_revisions r
         where r.scope_kind = 'personal' and r.scope_id = $2 and r.currency = 'USD'
           and r.period_month = $3::date)
     where b.id = $4`,
    [B.usdCur, actor, NEXT, B.usdNext],
  );
  await db.exec("select set_config('moneko.pocket_write_scope', '', false)");
  const untouched = await db.query<{ untouched: boolean }>(
    `select b.continued_revision = r.revision as untouched from budgets b
     join pocket_month_revisions r on r.scope_kind = 'personal' and r.scope_id = b.user_id
      and r.currency = 'USD' and r.period_month = b.period_month
     where b.id = $1`,
    [B.usdNext],
  );
  assert(
    untouched.rows[0]?.untouched === true,
    "seeded continued month untouched",
  );
  // Expenses: one counted by its former key, one by a successor key and one
  // explicit-only expense (counts in no Pocket automatically).
  const day = CUR.slice(0, 8) + "02";
  const expenses: [string, string][] = [
    [id(301), "taxes and fees"],
    [id(302), "taxes"],
    [id(303), "taxes"],
  ];
  for (const [expense, category] of expenses) {
    await db.query(
      `insert into expenses (id, amount_cents, analytics_spending_multiplier, analytics_is_final,
         currency, date, is_recurring, user_id, household_id, category, privacy_scope)
       values ($1, 1000, 1, true, 'USD', $2::date, false, $3, null, $4, 'full')`,
      [expense, day, actor, category],
    );
  }
  await db.query(
    `insert into pocket_transaction_policies (expense_id, owner_user_id, household_id, mode, last_mutation_id)
     values ($1, $2, null, 'explicit', 'seed')`,
    [id(303), actor],
  );
}

const linkRows = async (db: PGlite) =>
  (
    await db.query<{ envelope_id: string; category: string; id: string }>(
      "select envelope_id, category, id from envelope_category_links order by envelope_id, category",
    )
  ).rows;

const linkSet = async (db: PGlite) =>
  (await linkRows(db)).map((l) => `${l.envelope_id}|${l.category}`).sort();

const revisions = async (db: PGlite) =>
  Object.fromEntries(
    (
      await db.query<{ key: string; revision: number }>(
        `select scope_kind || ':' || scope_id || ':' || currency || ':'
             || to_char(period_month, 'YYYY-MM-DD') as key,
           revision::int as revision
         from pocket_month_revisions order by 1`,
      )
    ).rows.map((r) => [r.key, r.revision]),
  );

const snapshot = async (db: PGlite, query: string) =>
  JSON.stringify((await db.query(query)).rows);

const UNCHANGED_TABLES = [
  "select * from expenses order by id",
  "select * from pocket_transaction_policies order by expense_id",
  "select * from pocket_transaction_assignments order by id",
  "select * from budget_envelopes order by id",
  "select * from envelope_allocations order by id",
];

Deno.test(
  "successor category links: added to the configuring months only, once, with one revision per month",
  async () => {
    const db = await setup();
    try {
      await seed(db);
      const before = await linkSet(db);
      const revisionsBefore = await revisions(db);
      const unchangedBefore = await Promise.all(
        UNCHANGED_TABLES.map((q) => snapshot(db, q)),
      );
      const budgetsBefore = await snapshot(
        db,
        "select id, continued_from_budget_id, continued_revision from budgets order by id",
      );

      await migrate(db);

      const after = await linkSet(db);
      const added = after.filter((l) => !before.includes(l)).sort();
      assert(
        JSON.stringify(added) === JSON.stringify(ADDED),
        `added links: ${JSON.stringify(added)}`,
      );
      assert(
        before.every((l) => after.includes(l)),
        "no existing link was removed",
      );
      const ofUnchanged = (links: string[]) =>
        links.filter((l) => UNCHANGED_POCKETS.includes(l.split("|")[0]));
      assert(
        JSON.stringify(ofUnchanged(after)) ===
            JSON.stringify(ofUnchanged(before)) &&
          ofUnchanged(before).length === UNCHANGED_POCKETS.length,
        `narrow Pockets unchanged: ${JSON.stringify(ofUnchanged(after))}`,
      );

      // Every added link carries the id the rollback recognises.
      const marked = await db.query<{ key: string }>(
        `select envelope_id || '|' || category as key from envelope_category_links l
         where l.id = md5('pocket-successor-category-link:' || l.envelope_id::text
           || ':' || l.category)::uuid order by 1`,
      );
      assert(
        JSON.stringify(marked.rows.map((r) => r.key).sort()) ===
          JSON.stringify(ADDED),
        `rollback-identifiable links: ${JSON.stringify(marked.rows)}`,
      );

      // Exactly one revision per changed Pocket month; others unchanged.
      const revisionsAfter = await revisions(db);
      const changed = new Set([
        `personal:${actor}:USD:${CUR}`,
        `personal:${actor}:USD:${NEXT}`,
        `personal:${actor}:EUR:${PREV}`,
        `household:${space}:USD:${CUR}`,
        `personal:${outsider}:USD:${PREV}`,
        `personal:${outsider}:USD:${CUR}`,
        ...(FIRST_DAY
          ? [`personal:${actor}:USD:${PREV}`, `household:${space}:USD:${PREV}`]
          : []),
      ]);
      for (const [key, revision] of Object.entries(revisionsBefore)) {
        const expected = changed.has(key) ? revision + 1 : revision;
        assert(
          revisionsAfter[key] === expected,
          `${key}: ${revision} -> ${revisionsAfter[key]}, expected ${expected}`,
        );
      }
      assert(
        Object.keys(revisionsAfter).length ===
            Object.keys(revisionsBefore).length &&
          [...changed].every((key) => key in revisionsBefore),
        `revision rows: ${JSON.stringify(revisionsAfter)}`,
      );

      // The continued next month is still untouched, so a later edit of the
      // current month still propagates into it.
      const continued = await db.query<{ continued: number; revision: number }>(
        `select b.continued_revision::int as continued, r.revision::int as revision
         from budgets b join pocket_month_revisions r
           on r.scope_kind = 'personal' and r.scope_id = b.user_id
          and r.currency = 'USD' and r.period_month = b.period_month
         where b.id = $1`,
        [B.usdNext],
      );
      assert(
        continued.rows[0].continued === continued.rows[0].revision &&
          continued.rows[0].revision ===
            revisionsBefore[`personal:${actor}:USD:${NEXT}`] + 1,
        `continued month: ${JSON.stringify(continued.rows)}`,
      );

      // Expenses, explicit selections and Pocket rows are untouched.
      const unchangedAfter = await Promise.all(
        UNCHANGED_TABLES.map((q) => snapshot(db, q)),
      );
      UNCHANGED_TABLES.forEach((q, i) =>
        assert(unchangedAfter[i] === unchangedBefore[i], `changed: ${q}`)
      );
      const budgetsAfter = JSON.parse(
        await snapshot(
          db,
          "select id, continued_from_budget_id, continued_revision from budgets order by id",
        ),
      ) as { id: string; continued_revision: number | null }[];
      const budgetsExpected = (
        JSON.parse(budgetsBefore) as typeof budgetsAfter
      ).map((b) =>
        b.id === B.usdNext
          ? { ...b, continued_revision: continued.rows[0].revision }
          : b
      );
      assert(
        JSON.stringify(budgetsAfter) === JSON.stringify(budgetsExpected),
        `budgets: ${JSON.stringify(budgetsAfter)}`,
      );

      // A second run adds nothing and bumps nothing.
      const linksOnce = JSON.stringify(await linkRows(db));
      const revisionsOnce = JSON.stringify(await revisions(db));
      await migrate(db);
      assert(
        JSON.stringify(await linkRows(db)) === linksOnce &&
          JSON.stringify(await revisions(db)) === revisionsOnce,
        "the second run is a no-op",
      );

      // The month read counts new spending under the successor key; the
      // explicit-only expense still counts in no Pocket.
      const read = (await asUser(db, actor, () =>
        monthRead(db, { month: CUR, currency: "USD", forecast: false }))) as {
          envelopes: { name: string; spent_cents: number }[];
        };
      const bills = read.envelopes.find((e) =>
        e.name === "Bills"
      );
      assert(
        bills?.spent_cents === 2000,
        `Bills: ${JSON.stringify(read.envelopes)}`,
      );

      // The EUR current month is continued from the changed closed month and
      // carries its successors.
      await asUser(db, actor, () =>
        monthRead(db, { month: CUR, currency: "EUR", forecast: false }));
      const eurCurrent = await db.query<{ category: string }>(
        `select l.category from budgets b
         join budget_envelopes e on e.budget_id = b.id
         join envelope_category_links l on l.envelope_id = e.id
         where b.user_id = $1 and b.household_id is null and b.currency = 'EUR'
           and b.period_month = $2::date
         order by 1`,
        [actor, CUR],
      );
      assert(
        JSON.stringify(eurCurrent.rows.map((r) =>
          r.category
        )) ===
          JSON.stringify(["flights", "hotels", "parking", "tolls", "travel"]),
        `continued EUR month: ${JSON.stringify(eurCurrent.rows)}`,
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "successor category links: the documented rollback removes exactly the added links",
  async () => {
    const db = await setup();
    try {
      await seed(db);
      const before = JSON.stringify(await linkRows(db));
      await migrate(db);
      const sql = await Deno.readTextFile(migrationFixtureURL(MIGRATION));
      const rollback = sql
        .slice(sql.indexOf("-- Rollback"), sql.indexOf("\nbegin;"))
        .split("\n")
        .filter((line) => line.startsWith("--   "))
        .map((line) => line.slice(5))
        .join("\n");
      assert(rollback.includes("delete from"), `rollback text: ${rollback}`);
      await db.exec(rollback);
      assert(
        JSON.stringify(await linkRows(db)) === before,
        "rollback restores the links",
      );
    } finally {
      await db.close();
    }
  },
);
