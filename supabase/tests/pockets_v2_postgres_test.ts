// Pockets V2 isolated PostgreSQL tests (PGlite). No deployed database.
// Run: deno test -A --no-check supabase/tests/pockets_v2_postgres_test.ts
import type { PGlite } from "npm:@electric-sql/pglite@0.3.14";
import {
  actor,
  applyV2,
  assert,
  asUser,
  json,
  legacyFixture,
  member,
  monthRead,
  outsider,
  type PocketDraft,
  savePlan,
  space,
  UNIFIED_POCKETS_MIGRATIONS,
  V2_MIGRATIONS,
  withoutV2Keys,
} from "./pockets_v2_fixture.ts";
import { migrationFixtureURL } from "./migration-fixture.mjs";

const groceries = "00000000-0000-4000-8000-0000000000a1";
const dining = "00000000-0000-4000-8000-0000000000a2";
const shared = "00000000-0000-4000-8000-0000000000a3";
const travel = "00000000-0000-4000-8000-0000000000a4";

const canonical = (value: unknown): string => JSON.stringify(sortKeys(value));
function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

async function expense(
  db: PGlite,
  e: {
    amount: number;
    date: string;
    category: string | null;
    currency?: string;
    multiplier?: number;
    user?: string;
    household?: string | null;
    privacy?: string;
    recurring?: boolean;
    final?: boolean;
  },
): Promise<string> {
  const rows = await db.query<{ id: string }>(
    `insert into expenses(amount_cents, analytics_spending_multiplier, analytics_is_final, currency, date,
       is_recurring, user_id, household_id, category, privacy_scope)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [
      e.amount,
      e.multiplier ?? 1,
      e.final ?? true,
      e.currency ?? "USD",
      e.date,
      e.recurring ?? false,
      e.user ?? actor,
      e.household ?? null,
      e.category,
      e.privacy ?? "full",
    ],
  );
  return rows.rows[0].id;
}

const pocket = (
  id: string,
  name: string,
  amount: number,
  categories: string[],
  extra: Partial<PocketDraft> = {},
): PocketDraft => ({
  id,
  name,
  currency: "USD",
  budgetAmountCents: amount,
  categories,
  ...extra,
});

async function revision(
  db: PGlite,
  month: string,
  currency = "USD",
  scope = "personal",
  household: string | null = null,
) {
  return Number(
    (await monthRead(db, { month, currency, scope, household }))
      .server_revision,
  );
}

/** Realistic legacy dataset written through the production writers. */
async function seedLegacy(db: PGlite) {
  await db.exec("set role authenticated");
  const months = ["2026-10-15", "2026-11-15", "2026-12-15"];
  for (const [i, month] of months.entries()) {
    await savePlan(db, {
      key: `seed-${i}`,
      revision: 0,
      month,
      total: 60000,
      pockets: [
        pocket(
          `optimistic-g${i}`,
          "Groceries",
          [30000, 25000, 45000][i],
          ["groceries"],
          {
            rolloverGroupId: groceries,
            rolloverEnabled: true,
            rolloverCapCents: i === 2 ? 20000 : null,
          },
        ),
        pocket(`optimistic-d${i}`, "Dining", 10000, ["dining", "groceries"], {
          rolloverGroupId: dining,
          rolloverEnabled: i > 0,
          rolloverNegative: true,
        }),
      ],
    });
    await savePlan(db, {
      key: `seed-shared-${i}`,
      revision: 0,
      month,
      total: 50000,
      scope: "household",
      household: space,
      pockets: [
        pocket(`optimistic-s${i}`, "Shared", 50000, ["uncategorized", "food"], {
          rolloverGroupId: shared,
          rolloverEnabled: true,
        }),
      ],
    });
  }
  await db.exec("reset role");
  // Legacy writers could store differently-cased duplicate links. Preserve the
  // pre-V2 result for them exactly, whatever it is.
  await db.exec(`insert into envelope_category_links(envelope_id, category)
    select e.id, 'Groceries' from budget_envelopes e join budgets b on b.id = e.budget_id
    where e.rollover_group_id = '${groceries}' and b.period_month = '2026-11-01'`);
  const rows: Parameters<typeof expense>[1][] = [
    { amount: 7000, date: "2026-11-20", category: "groceries" },
    { amount: 1500, date: "2026-11-21", category: "groceries", multiplier: -1 },
    { amount: 4200, date: "2026-12-16", category: "Groceries " },
    { amount: 3300, date: "2026-12-18", category: "dining" },
    { amount: 999, date: "2026-12-19", category: null },
    { amount: 2500, date: "2026-12-20", category: "travel" },
    {
      amount: 5000,
      date: "2026-12-21",
      category: "groceries",
      recurring: true,
    },
    {
      amount: 2000,
      date: "2026-12-22",
      category: "groceries",
      currency: "EUR",
    },
    { amount: 8800, date: "2026-12-23", category: "groceries", final: false },
    {
      amount: 3000,
      date: "2026-11-16",
      category: "groceries",
      user: member,
      household: space,
      privacy: "balances_only",
    },
    {
      amount: 1900,
      date: "2026-11-16",
      category: "food",
      user: member,
      household: space,
      privacy: "private",
    },
    { amount: 4100, date: "2026-12-16", category: "food", household: space },
    { amount: 2600, date: "2026-12-17", category: "games", household: space },
  ];
  for (const row of rows) await expense(db, row);
}

const READS = [
  ...[
    "2026-09-15",
    "2026-10-15",
    "2026-11-15",
    "2026-12-15",
    "2027-01-15",
  ].flatMap((month) => [
    { month, forecast: true },
    { month, forecast: false },
    { month, currency: "EUR" },
    { month, scope: "household", household: space },
    { month, scope: "household", household: space, forecast: false },
  ]),
];

async function captureReads(db: PGlite) {
  const out: Record<string, string> = {};
  await db.exec("set role authenticated");
  try {
    for (const read of READS) {
      out[`v4:${JSON.stringify(read)}`] = canonical(
        withoutV2Keys(await monthRead(db, read)),
      );
      out[`v2:${JSON.stringify(read)}`] = canonical(
        withoutV2Keys(
          await json(
            db,
            "select public.get_pockets_month_v2(auth.uid(),$1,$2::date,$3::uuid,$4,$5,false) value",
            [
              read.scope ?? "personal",
              read.month,
              read.household ?? null,
              read.currency ?? "USD",
              read.forecast ?? true,
            ],
          ),
        ),
      );
    }
    for (const [lineage, scope, household] of [
      [groceries, "personal", null],
      [dining, "personal", null],
      [shared, "household", space],
    ]) {
      for (const month of ["2026-11-15", "2026-12-15", "2027-01-15"]) {
        out[`history:${lineage}:${month}`] = canonical(
          withoutV2Keys(
            await json(
              db,
              "select public.get_pocket_rollover_history_v2(auth.uid(),$1,$2::uuid,'USD',$3::uuid,$4::date,12) value",
              [scope, household, lineage, month],
            ),
          ),
        );
        out[`breakdown:${lineage}:${month}`] = canonical(
          withoutV2Keys(
            await json(
              db,
              "select public.get_pocket_rollover_breakdown_v2(auth.uid(),$1,$2::uuid,'USD',$3::uuid,$4::date) value",
              [scope, household, lineage, month],
            ),
          ),
        );
      }
    }
  } finally {
    await db.exec("reset role");
  }
  return out;
}

function compareCaptures(
  before: Record<string, string>,
  after: Record<string, string>,
  label: string,
) {
  const differences = Object.keys(before).filter(
    (key) => before[key] !== after[key],
  );
  assert(
    differences.length === 0,
    `${label}: ${differences.length} legacy results changed, first: ${differences[0]}\nbefore ${before[differences[0]]}\nafter  ${after[differences[0]]}`,
  );
  return Object.keys(before).length;
}

async function activate(
  db: PGlite,
  feature: string,
  from = "2026-12-01",
  scopeKind = "global",
  scopeId: string | null = null,
) {
  await db.query(
    `insert into pocket_feature_activations(feature, scope_kind, scope_id, activated_from_month)
    values ($1,$2,$3::uuid,$4::date)`,
    [feature, scopeKind, scopeId, from],
  );
}

async function capable(db: PGlite, ...users: string[]) {
  for (const user of users) {
    await db.query(
      `insert into pocket_client_capabilities(user_id, capability) values ($1, 2)
      on conflict (user_id) do update set capability = 2`,
      [user],
    );
  }
}

async function assign(
  db: PGlite,
  user: string,
  key: string,
  changes: object[],
) {
  return await asUser(db, user, () =>
    json<Record<string, unknown>>(
      db,
      "select public.set_pocket_transaction_assignments_v1(auth.uid(), $1, $2::jsonb) value",
      [key, JSON.stringify(changes)],
    ),
  );
}

type Envelope = Record<string, unknown> & {
  spent_cents: number;
  remaining_cents: number;
  name: string;
};
const envelopesOf = (payload: Record<string, unknown>) =>
  payload.envelopes as Envelope[];
const named = (payload: Record<string, unknown>, name: string) =>
  envelopesOf(payload).find((e) => e.name === name)!;

async function readAs(
  db: PGlite,
  user: string,
  read: Parameters<typeof monthRead>[1],
) {
  return await asUser(db, user, () => monthRead(db, read));
}

// ---------------------------------------------------------------------------
// Baseline equivalence: the most important regression invariant.
// ---------------------------------------------------------------------------
Deno.test(
  "legacy Pockets produce identical results after the V2 migrations",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      const before = await captureReads(db);
      await applyV2(db);
      const afterMigration = await captureReads(db);
      const compared = compareCaptures(
        before,
        afterMigration,
        "after migration",
      );
      // Activating assignments and multi-currency without any new state must not
      // change a single legacy value either.
      await activate(db, "transaction_assignments");
      await activate(db, "multi_currency_pockets");
      await capable(db, actor, member);
      const afterActivation = await captureReads(db);
      compareCaptures(
        before,
        afterActivation,
        "after inactive-state activation",
      );
      // A reset-to-automatic decision leaves no V2 state behind.
      const ids = await db.query<{ id: string }>(
        "select id from expenses where category = 'travel'",
      );
      const decided = await assign(db, actor, "noop", [
        { expenseId: ids.rows[0].id, pocketId: groceries, state: "automatic" },
      ]);
      assert(decided.success === true, JSON.stringify(decided));
      compareCaptures(before, await captureReads(db), "after automatic reset");
      console.log({ legacyReadsCompared: compared });
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "additive V2 keys describe legacy Pockets without changing them",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      const payload = await readAs(db, actor, { month: "2026-12-15" });
      const row = named(payload, "Groceries");
      assert(
        row.pocket_id === groceries &&
          row.currency_tracking === "base" &&
          row.calculation_mode === "legacy",
        JSON.stringify(row),
      );
      const features = payload.pocket_features as Record<string, boolean>;
      assert(
        features.persistent_pockets === false &&
          features.transaction_assignments === false &&
          features.multi_currency_pockets === false,
        JSON.stringify(features),
      );
      assert(
        Array.isArray(payload.pocket_assignments) &&
          (payload.pocket_assignments as unknown[]).length === 0,
        "no assignments",
      );
    } finally {
      await db.close();
    }
  },
);

// ---------------------------------------------------------------------------
// Persistent Pockets
// ---------------------------------------------------------------------------
Deno.test(
  "persistence continues the nearest saved month up to the current cycle only",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      await activate(db, "persistent_pockets", "2027-01-01");
      // Wall clock 2027-03-10 with start day 15: current anchor is February.
      await db.query("select set_config('audit.wall_time','2027-03-10',false)");
      const september = await readAs(db, actor, { month: "2026-09-15" });
      assert(
        envelopesOf(september).length === 0,
        "pre-activation history stays empty",
      );
      const february = await readAs(db, actor, { month: "2027-02-15" });
      assert(
        envelopesOf(february)
          .map((e) => e.name)
          .join() === "Dining,Groceries",
        "February continued",
      );
      const groceryFeb = named(february, "Groceries");
      assert(
        groceryFeb.pocket_id === groceries &&
          groceryFeb.base_budget_amount_cents === 45000 &&
          groceryFeb.opening_rollover_cents === 0,
        JSON.stringify(groceryFeb),
      );
      assert(
        (february.budget as Record<string, unknown>).is_continuation === true,
        "continuation flagged",
      );
      const months = await db.query<{
        month: string;
        continued: boolean;
        total: number;
      }>(
        `select to_char(period_month,'YYYY-MM') as month, continued_from_budget_id is not null as continued,
         total_budget_cents::int as total
       from budgets where household_id is null and user_id = $1 order by period_month`,
        [actor],
      );
      assert(
        months.rows.map((r) => `${r.month}:${r.continued}`).join() ===
          "2026-10:false,2026-11:false,2026-12:false,2027-01:true,2027-02:true",
        JSON.stringify(months.rows),
      );
      // Future months are never materialised.
      const march = await readAs(db, actor, { month: "2027-03-15" });
      assert(
        envelopesOf(march).length === 0,
        "future month is not materialised",
      );
      // Idempotent: repeated reads create nothing.
      const count = async () =>
        Number(
          (
            await db.query<{ n: number }>(
              "select count(*)::int n from budget_envelopes",
            )
          ).rows[0].n,
        );
      const before = await count();
      await readAs(db, actor, { month: "2027-02-15" });
      await readAs(db, actor, { month: "2027-01-15" });
      assert((await count()) === before, "repeated continuation is idempotent");
      // Categories and rollover lineage are continued: January carry derives
      // from December through the continued row.
      const history = await asUser(db, actor, () =>
        json<Record<string, number>[]>(
          db,
          "select public.get_pocket_rollover_history_v2(auth.uid(),'personal',null,'USD',$1::uuid,'2027-02-15',12) value",
          [groceries],
        ),
      );
      assert(
        history
          .map((h) => (h as unknown as { budget_month: string }).budget_month)
          .join() === "2026-10-01,2026-11-01,2026-12-01,2027-01-01,2027-02-01",
        "history includes continued months",
      );
      const links = await db.query(
        `select l.category from envelope_category_links l join budget_envelopes e on e.id = l.envelope_id
      join budgets b on b.id = e.budget_id where b.period_month = '2027-02-01' and e.rollover_group_id = $1 order by 1`,
        [dining],
      );
      assert(
        JSON.stringify(
          links.rows.map((r) => (r as { category: string }).category),
        ) === '["dining","groceries"]',
        "categories continued",
      );
      // Shared Spaces continue independently.
      const sharedFeb = await readAs(db, member, {
        month: "2027-02-15",
        scope: "household",
        household: space,
      });
      assert(
        named(sharedFeb, "Shared").pocket_id === shared,
        "shared Pocket continued for a member",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "explicit removals and budget-only months are not resurrected",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      await activate(db, "persistent_pockets", "2027-01-01");
      await db.query("select set_config('audit.wall_time','2027-02-20',false)");
      // The user removes every Pocket in January (current cycle at the time).
      await db.query("select set_config('audit.wall_time','2027-01-20',false)");
      const january = await readAs(db, actor, { month: "2027-01-15" });
      const rev = Number(january.server_revision);
      const removal = await asUser(db, actor, () =>
        savePlan(db, {
          key: "remove-all",
          revision: rev,
          month: "2027-01-15",
          total: 60000,
          pockets: [],
          deleted: envelopesOf(january).map((e) => String(e.id)),
        }),
      );
      assert(removal.success === true, JSON.stringify(removal));
      await db.query("select set_config('audit.wall_time','2027-02-20',false)");
      const february = await readAs(db, actor, { month: "2027-02-15" });
      assert(
        envelopesOf(february).length === 0,
        "removed Pockets stay removed",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "current-period edits propagate only into untouched continued months",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      await activate(db, "persistent_pockets", "2027-01-01");
      // Member's cycle starts on the 15th, the actor's on the 25th. On 20 Jan
      // the member is in January while the actor is still in December.
      await db.query(
        `insert into test_start_days values ('${actor}', 25), ('${member}', 15)`,
      );
      await db.query("select set_config('audit.wall_time','2027-01-20',false)");
      const memberJan = await readAs(db, member, {
        month: "2027-01-15",
        scope: "household",
        household: space,
      });
      assert(
        named(memberJan, "Shared").base_budget_amount_cents === 50000,
        "member continued January",
      );
      const actorDec = await readAs(db, actor, {
        month: "2026-12-25",
        scope: "household",
        household: space,
      });
      const shared = named(actorDec, "Shared");
      const save = await asUser(db, actor, () =>
        savePlan(db, {
          key: "dec-raise",
          revision: Number(actorDec.server_revision),
          month: "2026-12-25",
          total: 65000,
          scope: "household",
          household: space,
          pockets: [
            pocket(
              String(shared.id),
              "Shared",
              65000,
              ["uncategorized", "food"],
              {
                rolloverGroupId: shared.pocket_id as string,
                rolloverEnabled: true,
              },
            ),
          ],
        }),
      );
      assert(
        JSON.stringify(save.propagatedMonths) === '["2027-01-01"]',
        JSON.stringify(save),
      );
      const propagated = await readAs(db, member, {
        month: "2027-01-15",
        scope: "household",
        household: space,
      });
      assert(
        named(propagated, "Shared").base_budget_amount_cents === 65000,
        "untouched January follows the edit",
      );
      // Once the member explicitly saves January, December edits stop flowing.
      const own = named(propagated, "Shared");
      await asUser(db, member, () =>
        savePlan(db, {
          key: "jan-own",
          revision: Number(propagated.server_revision),
          month: "2027-01-15",
          total: 70000,
          scope: "household",
          household: space,
          pockets: [
            pocket(String(own.id), "Shared", 70000, ["uncategorized", "food"], {
              rolloverGroupId: own.pocket_id as string,
              rolloverEnabled: true,
            }),
          ],
        }),
      );
      const actorDec2 = await readAs(db, actor, {
        month: "2026-12-25",
        scope: "household",
        household: space,
      });
      const again = await asUser(db, actor, () =>
        savePlan(db, {
          key: "dec-raise-2",
          revision: Number(actorDec2.server_revision),
          month: "2026-12-25",
          total: 80000,
          scope: "household",
          household: space,
          pockets: [
            pocket(
              String(named(actorDec2, "Shared").id),
              "Shared",
              80000,
              ["uncategorized", "food"],
              {
                rolloverGroupId: shared.pocket_id as string,
                rolloverEnabled: true,
              },
            ),
          ],
        }),
      );
      assert(
        again.propagatedMonths === undefined,
        "explicit January is preserved",
      );
      const finalJan = await readAs(db, member, {
        month: "2027-01-15",
        scope: "household",
        household: space,
      });
      assert(
        named(finalJan, "Shared").base_budget_amount_cents === 70000,
        "member's explicit edit kept",
      );
      // Historical edits never propagate.
      await db.query("select set_config('audit.wall_time','2027-03-20',false)");
      const nov = await readAs(db, actor, {
        month: "2026-11-25",
        scope: "household",
        household: space,
      });
      const hist = await asUser(db, actor, () =>
        savePlan(db, {
          key: "nov-fix",
          revision: Number(nov.server_revision),
          month: "2026-11-25",
          total: 1,
          scope: "household",
          household: space,
          pockets: [
            pocket(
              String(named(nov, "Shared").id),
              "Shared",
              1,
              ["uncategorized", "food"],
              {
                rolloverGroupId: shared.pocket_id as string,
                rolloverEnabled: true,
              },
            ),
          ],
        }),
      );
      assert(
        hist.success === true && hist.propagatedMonths === undefined,
        "historical correction stays in its period",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "a released client edits a continued month with ordinary ids and revision",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      await activate(db, "persistent_pockets", "2027-01-01");
      await db.query("select set_config('audit.wall_time','2027-01-20',false)");
      const january = await readAs(db, actor, { month: "2027-01-15" });
      const g = named(january, "Groceries");
      // Old payload: no currencyTracking key, full snapshot, expected revision.
      const result = await asUser(db, actor, () =>
        savePlan(db, {
          key: "legacy-edit",
          revision: Number(january.server_revision),
          month: "2027-01-15",
          total: 60000,
          pockets: [
            pocket(String(g.id), "Groceries", 41000, ["groceries"], {
              rolloverGroupId: groceries,
              rolloverEnabled: true,
            }),
            pocket(
              String(named(january, "Dining").id),
              "Dining",
              10000,
              ["dining", "groceries"],
              {
                rolloverGroupId: dining,
                rolloverEnabled: true,
                rolloverNegative: true,
              },
            ),
          ],
        }),
      );
      assert(result.success === true, JSON.stringify(result));
      const stale = await asUser(db, actor, () =>
        savePlan(db, {
          key: "legacy-stale",
          revision: Number(january.server_revision),
          month: "2027-01-15",
          total: 1,
          pockets: [],
        }),
      );
      assert(
        stale.code === "REVISION_CONFLICT",
        "stale queued legacy snapshot cannot overwrite",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test("continuation never fails a read-only request", async () => {
  const db = await legacyFixture();
  try {
    await seedLegacy(db);
    await applyV2(db);
    await activate(db, "persistent_pockets", "2027-01-01");
    await db.query("select set_config('audit.wall_time','2027-01-20',false)");
    await db.exec("set role authenticated");
    await db.exec("begin read only");
    const january = await monthRead(db, { month: "2027-01-15" });
    await db.exec("commit");
    await db.exec("reset role");
    assert(
      envelopesOf(january).length === 0,
      "read-only read returns pre-V2 behaviour without error",
    );
    const persisted = await readAs(db, actor, { month: "2027-01-15" });
    assert(envelopesOf(persisted).length === 2, "next writable read continues");
  } finally {
    await db.close();
  }
});

// ---------------------------------------------------------------------------
// Transaction assignments
// ---------------------------------------------------------------------------
Deno.test(
  "include, exclude and automatic reset follow the precedence and count once",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      const travelId = (
        await db.query<{ id: string }>(
          "select id from expenses where category = 'travel'",
        )
      ).rows[0].id;
      const groceryId = (
        await db.query<{ id: string }>(
          "select id from expenses where category = 'Groceries '",
        )
      ).rows[0].id;
      const before = await readAs(db, actor, { month: "2026-12-15" });
      const inactive = await assign(db, actor, "inactive", [
        { expenseId: travelId, pocketId: groceries, state: "include" },
      ]);
      assert(inactive.code === "FEATURE_NOT_ACTIVE", JSON.stringify(inactive));
      await activate(db, "transaction_assignments");

      const included = await assign(db, actor, "inc-1", [
        { expenseId: travelId, pocketId: groceries, state: "include" },
      ]);
      assert(included.success === true, JSON.stringify(included));
      assert(
        JSON.stringify(
          await assign(db, actor, "inc-1", [
            { expenseId: travelId, pocketId: groceries, state: "include" },
          ]),
        ) === JSON.stringify(included),
        "exact retry returns the receipt",
      );
      let reused = false;
      try {
        await assign(db, actor, "inc-1", [
          { expenseId: travelId, pocketId: dining, state: "include" },
        ]);
      } catch (e) {
        reused = String(e).includes("reused");
      }
      assert(
        reused,
        "a reused mutation id with a different request is rejected",
      );

      const after = await readAs(db, actor, { month: "2026-12-15" });
      const g0 = named(before, "Groceries"),
        g1 = named(after, "Groceries");
      assert(
        g1.calculation_mode === "v2" && g1.manual_member_count === 1,
        JSON.stringify(g1),
      );
      // Legacy December groceries = 4200 (trimmed match) + 5000 forecast.
      assert(
        g0.spent_cents === 9200 && g1.spent_cents === 9200 + 2500,
        `${g0.spent_cents} -> ${g1.spent_cents}`,
      );
      assert(
        Number(g1.remaining_cents) ===
          Number(g1.available_budget_cents) - g1.spent_cents,
        "remaining recomputed",
      );
      const unassigned = (
        after.uncategorized_totals as { category: string }[]
      ).map((u) => u.category);
      assert(
        !unassigned.includes("travel"),
        "an included row is no longer unassigned",
      );
      assert(
        named(after, "Dining").calculation_mode === "legacy",
        "other Pockets keep the legacy path",
      );
      assert(
        after.total_spend_cents === before.total_spend_cents,
        "actual expenditure is never inflated",
      );

      // Automatic + manual on the same row counts once.
      await assign(db, actor, "dup", [
        { expenseId: groceryId, pocketId: groceries, state: "include" },
      ]);
      const once = await readAs(db, actor, { month: "2026-12-15" });
      assert(
        named(once, "Groceries").spent_cents === 9200 + 2500,
        "matched and included row counted once",
      );

      // Exclusion beats automatic matching and the row becomes unassigned.
      await assign(db, actor, "exc", [
        { expenseId: groceryId, pocketId: groceries, state: "exclude" },
      ]);
      const excluded = await readAs(db, actor, { month: "2026-12-15" });
      assert(
        named(excluded, "Groceries").spent_cents === 5000 + 2500,
        "excluded row removed",
      );
      assert(
        named(excluded, "Dining").spent_cents ===
          named(before, "Dining").spent_cents,
        "exclusion from one Pocket leaves overlapping Pockets unchanged",
      );
      // Reset everything to automatic: identical to legacy again.
      await assign(db, actor, "reset", [
        { expenseId: groceryId, pocketId: groceries, state: "automatic" },
        { expenseId: travelId, pocketId: groceries, state: "automatic" },
      ]);
      const reset = await readAs(db, actor, { month: "2026-12-15" });
      assert(
        canonical(withoutV2Keys(reset)) === canonical(withoutV2Keys(before)),
        "reset restores legacy results exactly",
      );
      // Detail list agrees with the overview.
      await assign(db, actor, "inc-2", [
        { expenseId: travelId, pocketId: groceries, state: "include" },
      ]);
      const overview = named(
        await readAs(db, actor, { month: "2026-12-15" }),
        "Groceries",
      );
      const detail = await asUser(db, actor, () =>
        json<Record<string, unknown>>(
          db,
          "select public.get_pocket_period_members_v1(auth.uid(),'personal',null,'2026-12-15',$1::uuid,true) value",
          [groceries],
        ),
      );
      assert(
        detail.spent_cents === overview.spent_cents,
        `detail ${detail.spent_cents} overview ${overview.spent_cents}`,
      );
      const manual = (
        detail.members as { membership: string; expense_id: string }[]
      ).filter((m) => m.membership === "manual");
      assert(
        manual.length === 1 && manual[0].expense_id === travelId,
        "membership source exposed",
      );
      // The transaction category itself never changes.
      const category = (
        await db.query<{ category: string }>(
          "select category from expenses where id = $1",
          [travelId],
        )
      ).rows[0].category;
      assert(category === "travel", "assignment never edits the transaction");
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "assignments respect visibility, scope, eligibility and Space capability",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      await activate(db, "transaction_assignments");
      const memberPersonal = await expense(db, {
        amount: 100,
        date: "2026-12-20",
        category: "x",
        user: member,
      });
      const privateShared = (
        await db.query<{ id: string }>(
          "select id from expenses where privacy_scope = 'private'",
        )
      ).rows[0].id;
      const missing = "00000000-0000-4000-8000-00000000dead";
      const sharedFood = (
        await db.query<{ id: string }>(
          "select id from expenses where category = 'games'",
        )
      ).rows[0].id;
      const notFinal = (
        await db.query<{ id: string }>(
          "select id from expenses where analytics_is_final = false",
        )
      ).rows[0].id;
      const template = (
        await db.query<{ id: string }>(
          "select id from expenses where is_recurring",
        )
      ).rows[0].id;
      for (const id of [memberPersonal, privateShared, missing]) {
        const r = await assign(db, actor, `nf-${id}`, [
          { expenseId: id, pocketId: groceries, state: "include" },
        ]);
        assert(
          r.code === "NOT_FOUND",
          `hidden and missing rows are indistinguishable: ${JSON.stringify(r)}`,
        );
      }
      for (const id of [notFinal, template]) {
        const r = await assign(db, actor, `ine-${id}`, [
          { expenseId: id, pocketId: groceries, state: "include" },
        ]);
        assert(r.code === "INELIGIBLE", JSON.stringify(r));
      }
      const upgrade = await assign(db, actor, "cap", [
        { expenseId: sharedFood, pocketId: shared, state: "include" },
      ]);
      assert(
        upgrade.code === "CLIENT_UPGRADE_REQUIRED",
        "every Space member needs a capable client",
      );
      await asUser(db, actor, () =>
        db.query(
          "select public.register_pocket_client_capability_v1(1,'ios','5.1.0')",
        ),
      );
      await asUser(db, member, () =>
        db.query(
          "select public.register_pocket_client_capability_v1(1,'android','5.1.0')",
        ),
      );
      // Capability 1 clients cannot represent explicit-only membership.
      const stale = await assign(db, actor, "cap-1", [
        { expenseId: sharedFood, pocketId: shared, state: "include" },
      ]);
      assert(
        stale.code === "CLIENT_UPGRADE_REQUIRED",
        "capability 2 is required for every V2 write",
      );
      for (const [user, platform] of [[actor, "ios"], [member, "android"]]) {
        await asUser(db, user, () =>
          db.query(
            `select public.register_pocket_client_capability_v1(2,'${platform}','5.2.0')`,
          ),
        );
      }
      // Capability is admitted first (reveals nothing about Pockets); a
      // capable request for a personal Pocket still cannot take a shared row.
      const wrongScope = await assign(db, actor, "scope", [
        { expenseId: sharedFood, pocketId: groceries, state: "include" },
      ]);
      assert(
        wrongScope.code === "POCKET_NOT_FOUND",
        "a personal Pocket cannot take a shared transaction",
      );
      const ok = await assign(db, member, "cap-ok", [
        { expenseId: sharedFood, pocketId: shared, state: "include" },
      ]);
      assert(ok.success === true, JSON.stringify(ok));
      const outsiderTry = await assign(db, outsider, "outsider", [
        { expenseId: sharedFood, pocketId: shared, state: "exclude" },
      ]);
      assert(outsiderTry.code === "NOT_FOUND", "non-members learn nothing");
      // Direct table writes are impossible.
      let blocked = false;
      try {
        await asUser(db, actor, () =>
          db.query(
            `insert into pocket_transaction_assignments(expense_id,pocket_id,owner_user_id,state,last_mutation_id)
        values ($1,$2,$3,'include','x')`,
            [sharedFood, shared, actor],
          ),
        );
      } catch {
        blocked = true;
      }
      assert(blocked, "no direct insert grant");
      // Outsider cannot read the shared assignment row.
      const visible = await asUser(db, outsider, () =>
        db.query("select count(*)::int n from pocket_transaction_assignments"),
      );
      assert(
        (visible.rows[0] as { n: number }).n === 0,
        "RLS hides Space assignments from non-members",
      );
      // Pending offline create referenced by save key.
      const pending = await assign(db, actor, "pending", [
        { clientSaveKey: "mobile:abc", pocketId: groceries, state: "include" },
      ]);
      assert(
        pending.code === "TRANSACTION_PENDING" && pending.retryable === true,
        JSON.stringify(pending),
      );
      const created = await expense(db, {
        amount: 1234,
        date: "2026-12-24",
        category: "misc",
      });
      await db.query(
        "insert into transaction_save_receipts values ($1,'mobile:abc',$2)",
        [actor, created],
      );
      const resolved = await assign(db, actor, "pending-2", [
        { clientSaveKey: "mobile:abc", pocketId: groceries, state: "include" },
      ]);
      assert(resolved.success === true, JSON.stringify(resolved));
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "moving a transaction between Spaces clears its assignments with a tombstone",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      await activate(db, "transaction_assignments");
      const travelId = (
        await db.query<{ id: string }>(
          "select id from expenses where category = 'travel'",
        )
      ).rows[0].id;
      await assign(db, actor, "inc", [
        { expenseId: travelId, pocketId: groceries, state: "include" },
      ]);
      const delta1 = await asUser(db, actor, () =>
        json<{ assignments: unknown[]; tombstones: unknown[] }>(
          db,
          "select public.get_pocket_assignment_delta_v1(auth.uid(), null, null, 100) value",
        ),
      );
      assert(
        delta1.assignments.length === 1 && delta1.tombstones.length === 0,
        "delta streams the decision",
      );
      await db.query("update expenses set household_id = $1 where id = $2", [
        space,
        travelId,
      ]);
      const left = await db.query(
        "select count(*)::int n from pocket_transaction_assignments where expense_id = $1",
        [travelId],
      );
      assert(
        (left.rows[0] as { n: number }).n === 0,
        "assignment removed with the move",
      );
      const delta2 = await asUser(db, actor, () =>
        json<{ assignments: unknown[]; tombstones: unknown[] }>(
          db,
          "select public.get_pocket_assignment_delta_v1(auth.uid(), null, null, 100) value",
        ),
      );
      assert(
        delta2.tombstones.length === 1,
        "tombstone lets offline clients converge",
      );
      const memberDelta = await asUser(db, member, () =>
        json<{ assignments: unknown[]; tombstones: unknown[] }>(
          db,
          "select public.get_pocket_assignment_delta_v1(auth.uid(), null, null, 100) value",
        ),
      );
      assert(
        memberDelta.tombstones.length === 0,
        "personal tombstones stay private",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "exclusions flow into carry-over and history agrees with the month view",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      await activate(db, "transaction_assignments");
      const nov = (
        await db.query<{ id: string }>(
          "select id from expenses where amount_cents = 7000",
        )
      ).rows[0].id;
      const decBefore = named(
        await readAs(db, actor, { month: "2026-12-15" }),
        "Groceries",
      );
      await assign(db, actor, "exc-nov", [
        { expenseId: nov, pocketId: groceries, state: "exclude" },
      ]);
      const novAfter = named(
        await readAs(db, actor, { month: "2026-11-15", forecast: false }),
        "Groceries",
      );
      const decAfter = named(
        await readAs(db, actor, { month: "2026-12-15" }),
        "Groceries",
      );
      const history = await asUser(db, actor, () =>
        json<Record<string, number>[]>(
          db,
          "select public.get_pocket_rollover_history_v2(auth.uid(),'personal',null,'USD',$1::uuid,'2026-12-15',12) value",
          [groceries],
        ),
      );
      const novHistory = history.find(
        (h) =>
          (h as unknown as { budget_month: string }).budget_month ===
          "2026-11-01",
      )!;
      assert(
        novHistory.spent_cents === novAfter.spent_cents,
        `history ${novHistory.spent_cents} month ${novAfter.spent_cents}`,
      );
      assert(
        Number(decAfter.automatic_incoming_cents) >
          Number(decBefore.automatic_incoming_cents),
        "removing November spending increases December carry",
      );
    } finally {
      await db.close();
    }
  },
);

// ---------------------------------------------------------------------------
// Multi-currency Pockets
// ---------------------------------------------------------------------------
async function seedRates(db: PGlite) {
  const rates1 = { USD: 1, EUR: 0.8, MYR: 4, GBP: 0.5, JPY: 150, KWD: 0.3 };
  const rates2 = { USD: 1, EUR: 0.9, MYR: 5, GBP: 0.6, JPY: 160, KWD: 0.31 };
  await db.query(
    `insert into currency_rate_snapshots(base_currency, rates, source, source_updated_at, fetched_at, expires_at)
    values ('USD', $1::jsonb, 'test', '2026-12-10T00:02:00Z', now(), now() + interval '12 hours')`,
    [JSON.stringify(rates1)],
  );
  await db.query(
    `update currency_rate_snapshots set rates = $1::jsonb, source_updated_at = '2026-12-20T00:02:00Z'
    where base_currency = 'USD'`,
    [JSON.stringify(rates2)],
  );
}

Deno.test(
  "transaction-date conversion is deterministic, explicit about gaps and rounds once",
  async () => {
    const db = await legacyFixture();
    try {
      await applyV2(db);
      await seedRates(db);
      const quote = async (
        amount: number,
        from: string,
        to: string,
        on: string,
      ) =>
        (
          await db.query<{
            contribution_cents: number | null;
            status: string;
            rate_date: string | null;
          }>(
            "select contribution_cents, status, to_char(rate_date,'YYYY-MM-DD') rate_date from pocket_fx_convert_cents_v1($1,$2,$3,$4::date)",
            [amount, from, to, on],
          )
        ).rows[0];
      const exact = await quote(10000, "MYR", "EUR", "2026-12-10");
      assert(
        exact.contribution_cents === 2000 && exact.status === "converted",
        JSON.stringify(exact),
      );
      const weekend = await quote(10000, "MYR", "EUR", "2026-12-15");
      assert(
        weekend.contribution_cents === 2000 &&
          weekend.status === "converted" &&
          weekend.rate_date === "2026-12-10",
        "a skipped date uses the nearest earlier capture and is final",
      );
      const latest = await quote(10000, "MYR", "EUR", "2026-12-25");
      assert(
        latest.contribution_cents === 1800 && latest.status === "provisional",
        JSON.stringify(latest),
      );
      const early = await quote(10000, "MYR", "EUR", "2026-01-01");
      assert(
        early.contribution_cents === 2000 && early.status === "estimated",
        "pre-history uses the earliest capture",
      );
      const missing = await quote(10000, "XYZ", "EUR", "2026-12-15");
      assert(
        missing.contribution_cents === null && missing.status === "missing",
        "never 1:1, never zero",
      );
      const native = await quote(-777, "EUR", "EUR", "2026-12-15");
      assert(
        native.contribution_cents === -777 && native.status === "native",
        "native unchanged",
      );
      // Half away from zero, symmetric for refunds: 5 GBP-cents at 0.5/1 -> 2.5 USD cents.
      const tie = await quote(5, "USD", "GBP", "2026-12-10");
      const tieRefund = await quote(-5, "USD", "GBP", "2026-12-10");
      assert(
        tie.contribution_cents === 3 && tieRefund.contribution_cents === -3,
        `${tie.contribution_cents} ${tieRefund.contribution_cents}`,
      );
      // History is immutable once captured.
      await db.query(`update currency_rate_snapshots set rates = '{"USD":1,"EUR":2,"MYR":2}'::jsonb,
      source_updated_at = '2026-12-10T00:02:00Z'`);
      const again = await quote(10000, "MYR", "EUR", "2026-12-10");
      assert(
        again.contribution_cents === 2000,
        "a recaptured date never rewrites history",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "multi-currency Pockets convert foreign spending; base Pockets stay native",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      await seedRates(db);
      const myr = await expense(db, {
        amount: 40000,
        date: "2026-12-16",
        category: "travel",
        currency: "MYR",
      });
      await expense(db, {
        amount: 1000,
        date: "2026-12-17",
        category: "travel",
        currency: "EUR",
      });
      await expense(db, {
        amount: 500,
        date: "2026-12-18",
        category: "travel",
        currency: "XYZ",
      });
      await db.exec("set role authenticated");
      const denied = await savePlan(db, {
        key: "eur-denied",
        revision: 0,
        month: "2026-12-15",
        currency: "EUR",
        total: 50000,
        pockets: [
          {
            ...pocket("optimistic-t", "Travel", 50000, ["travel"], {
              rolloverGroupId: travel,
              rolloverEnabled: true,
            }),
            currency: "EUR",
            currencyTracking: "all",
          },
        ],
      }).catch((e) => ({ error: String(e) }));
      await db.exec("reset role");
      assert(
        String((denied as { error?: string }).error).includes(
          "POCKET_FEATURE_NOT_ACTIVE",
        ),
        JSON.stringify(denied),
      );
      await activate(db, "multi_currency_pockets");
      const created = await asUser(db, actor, () =>
        savePlan(db, {
          key: "eur",
          revision: 0,
          month: "2026-12-15",
          currency: "EUR",
          total: 50000,
          pockets: [
            {
              ...pocket("optimistic-t", "Travel", 50000, ["travel"], {
                rolloverGroupId: travel,
                rolloverEnabled: true,
              }),
              currency: "EUR",
              currencyTracking: "all",
            },
          ],
        }),
      );
      assert(created.success === true, JSON.stringify(created));
      const eur = await readAs(db, actor, {
        month: "2026-12-15",
        currency: "EUR",
      });
      const t = named(eur, "Travel");
      // EUR 10.00 native + MYR 400.00 at 0.8/4 (2026-12-10 capture) = EUR 80.00; USD 25.00 travel at 0.8 = EUR 20.00.
      assert(
        t.currency_tracking === "all" && t.calculation_mode === "v2",
        JSON.stringify(t),
      );
      assert(
        // USD 25.00 is dated exactly on the 2026-12-20 capture (EUR 0.9).
        t.spent_cents === 1000 + 8000 + 2250 && t.fx_missing_count === 1,
        JSON.stringify(t),
      );
      const usd = await readAs(db, actor, { month: "2026-12-15" });
      assert(
        !(usd.uncategorized_totals as { category: string }[]).some(
          (u) => u.category === "travel",
        ),
        "foreign rows owned by a multi-currency Pocket are not unassigned in their own currency view",
      );
      assert(
        named(usd, "Groceries").calculation_mode === "legacy",
        "USD Pockets unchanged",
      );
      // Released clients cannot flip or reset the policy.
      let guarded = false;
      try {
        await asUser(db, actor, () =>
          db.query(
            "update budget_envelopes set currency_tracking = null where rollover_group_id = $1",
            [travel],
          ),
        );
      } catch (e) {
        guarded = String(e).includes("revisioned Pocket save");
      }
      assert(guarded, "direct currency policy writes are blocked");
      const legacySave = await asUser(db, actor, () =>
        savePlan(db, {
          key: "eur-legacy",
          revision: Number(eur.server_revision),
          month: "2026-12-15",
          currency: "EUR",
          total: 50000,
          pockets: [
            {
              ...pocket(String(t.id), "Travel", 52000, ["travel"], {
                rolloverGroupId: travel,
                rolloverEnabled: true,
              }),
              currency: "EUR",
            },
          ],
        }),
      );
      assert(legacySave.success === true, JSON.stringify(legacySave));
      const kept = await db.query<{ t: string }>(
        "select currency_tracking t from budget_envelopes where rollover_group_id = $1",
        [travel],
      );
      assert(
        kept.rows[0].t === "all",
        "a snapshot without the key keeps the policy",
      );
      // A manual inclusion counts in any currency, converted into the base
      // currency; the Pocket's automatic currency policy is unchanged.
      await activate(db, "transaction_assignments");
      const groceriesBefore = named(usd, "Groceries").spent_cents;
      const baseOnly = await assign(db, actor, "fx-base", [
        { expenseId: myr, pocketId: groceries, state: "include" },
      ]);
      assert(baseOnly.success === true, JSON.stringify(baseOnly));
      const usdAfter = await readAs(db, actor, { month: "2026-12-15" });
      const groceriesAfter = named(usdAfter, "Groceries");
      // MYR 400.00 dated 2026-12-16 at 1/4 (2026-12-10 capture) = USD 100.00.
      assert(
        groceriesAfter.spent_cents === groceriesBefore + 10000 &&
          groceriesAfter.currency_tracking === "base" &&
          groceriesAfter.calculation_mode === "v2",
        JSON.stringify(groceriesAfter),
      );
      assert(
        named(await readAs(db, actor, { month: "2026-12-15", currency: "EUR" }), "Travel")
          .spent_cents === t.spent_cents,
        "the multi-currency Pocket still counts its own members once",
      );
      // Carry history uses the same converted contributions.
      const history = await asUser(db, actor, () =>
        json<Record<string, number>[]>(
          db,
          "select public.get_pocket_rollover_history_v2(auth.uid(),'personal',null,'EUR',$1::uuid,'2026-12-15',12) value",
          [travel],
        ),
      );
      assert(
        history.at(-1)!.spent_cents === 11250 &&
          history.at(-1)!.fx_missing_count === 1,
        JSON.stringify(history.at(-1)),
      );
    } finally {
      await db.close();
    }
  },
);

// ---------------------------------------------------------------------------
// Combined: a manually included MYR refund moves to another cycle and keeps
// contributing to an EUR Shared Pocket with rollover.
// ---------------------------------------------------------------------------
Deno.test(
  "combined: shared MYR refund included, moved across cycles, converted, carried",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyV2(db);
      await seedRates(db);
      for (const f of [
        "persistent_pockets",
        "transaction_assignments",
        "multi_currency_pockets",
      ])
        await activate(db, f);
      await capable(db, actor, member);
      await db.query("select set_config('audit.wall_time','2026-12-20',false)");
      const created = await asUser(db, actor, () =>
        savePlan(db, {
          key: "shared-eur",
          revision: 0,
          month: "2026-12-15",
          currency: "EUR",
          total: 30000,
          scope: "household",
          household: space,
          pockets: [
            {
              ...pocket("optimistic-h", "Holiday", 30000, ["holiday"], {
                rolloverGroupId: travel,
                rolloverEnabled: true,
              }),
              currency: "EUR",
              currencyTracking: "all",
            },
          ],
        }),
      );
      assert(created.success === true, JSON.stringify(created));
      const refund = await expense(db, {
        amount: 4000,
        multiplier: -1,
        date: "2026-12-16",
        category: "shopping",
        currency: "MYR",
        user: member,
        household: space,
        privacy: "full",
      });
      const r = await assign(db, actor, "refund-in", [
        { expenseId: refund, pocketId: travel, state: "include" },
      ]);
      assert(r.success === true, JSON.stringify(r));
      const dec = named(
        await readAs(db, member, {
          month: "2026-12-15",
          currency: "EUR",
          scope: "household",
          household: space,
        }),
        "Holiday",
      );
      assert(
        dec.spent_cents === -800,
        `refund converts negatively: ${dec.spent_cents}`,
      );
      // The member's offline edit later syncs: the refund moves into January.
      await db.query("update expenses set date = '2027-01-16' where id = $1", [
        refund,
      ]);
      await db.query("select set_config('audit.wall_time','2027-01-20',false)");
      const jan = await readAs(db, member, {
        month: "2027-01-15",
        currency: "EUR",
        scope: "household",
        household: space,
      });
      const decAfter = named(
        await readAs(db, member, {
          month: "2026-12-15",
          currency: "EUR",
          scope: "household",
          household: space,
        }),
        "Holiday",
      );
      const janHoliday = named(jan, "Holiday");
      assert(
        decAfter.spent_cents === 0,
        "December no longer includes the moved refund",
      );
      // 2027-01-16 is after the latest capture (2026-12-20): provisional rate 0.9/5.
      assert(
        janHoliday.spent_cents === -720 &&
          janHoliday.fx_provisional_count === 1,
        JSON.stringify(janHoliday),
      );
      assert(
        Number(janHoliday.automatic_incoming_cents) === 30000,
        "December's unused budget carries into the continued January",
      );
      assert(
        janHoliday.pocket_id === travel &&
          (jan.budget as Record<string, unknown>).is_continuation === true,
        "the assignment follows the stable Pocket identity into the continued month",
      );
    } finally {
      await db.close();
    }
  },
);
// ---------------------------------------------------------------------------
// One Pocket system (20261215120000, 20261215120100 + 20261215123000): no
// activation rows, no capability rows, persistence from each Space's cycle at
// the rollout.
// ---------------------------------------------------------------------------
// The contact rows the boundary backfill reads time zones from. Production
// keeps one row per user (user_contacts_user_id_unique); tests may add more to
// check that the latest row decides, as in recurring_recipient_wall_now_v1.
async function createUserContacts(db: PGlite) {
  await db.exec(`create table if not exists public.user_contacts (
    id uuid primary key default gen_random_uuid(), user_id uuid,
    preferred_timezone text, financial_month_start_day integer,
    created_at timestamptz not null default now(), updated_at timestamptz default now());`);
}

async function applyUnified(db: PGlite, rolloutAt: string) {
  const [system, ...later] = UNIFIED_POCKETS_MIGRATIONS;
  await applyV2(db, [...V2_MIGRATIONS, system]);
  // The fixture clock answers "now" with audit.wall_time; any other instant
  // (the rollout) reads as its UTC wall time.
  await db.exec(`create or replace function public.recurring_recipient_wall_now_v1(uuid, timestamptz)
    returns timestamp language sql stable as $$
      select case when $2 = now()
        then coalesce(nullif(current_setting('audit.wall_time', true), ''), '2026-12-17')::timestamp
        else ($2 at time zone 'UTC') end
    $$;`);
  // The rollout instant as recorded by 20261215120000; the follow-up records
  // each existing Space's boundary from it.
  await db.query(
    "update pocket_system_rollout set created_at = $1::timestamptz",
    [rolloutAt],
  );
  await createUserContacts(db);
  await applyV2(db, later);
}

async function countRows(db: PGlite, table: string) {
  return Number(
    (await db.query<{ n: number }>(`select count(*)::int n from ${table}`))
      .rows[0].n,
  );
}

async function scopeMonths(db: PGlite, household: string | null) {
  const rows = await db.query<{ month: string; continued: boolean }>(
    `select to_char(period_month,'YYYY-MM') as month, continued_from_budget_id is not null as continued
     from budgets where ($1::uuid is null and household_id is null and user_id = $2)
       or household_id = $1::uuid
     order by period_month`,
    [household, actor],
  );
  return rows.rows.map((r) => `${r.month}:${r.continued}`).join();
}

async function fromMonth(db: PGlite, kind: string, id: string) {
  return await json<string>(
    db,
    "select public.pocket_feature_from_month_v1('persistent_pockets',$1,$2::uuid)::text value",
    [kind, id],
  );
}

Deno.test(
  "unified system: existing Pockets keep every result and every stored value",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      const before = await captureReads(db);
      // Columns that exist before the V2 migrations.
      const stored = `select b.id, b.period_month, b.total_budget_cents, e.id as envelope_id,
           e.name, e.icon, e.color, e.rollover_group_id, e.budget_amount_cents,
           e.rollover_enabled, e.rollover_cap_cents, e.opening_rollover_cents,
           (select string_agg(l.category, ',' order by l.category)
            from envelope_category_links l where l.envelope_id = e.id) as categories,
           (select string_agg(a.amount_cents::text, ',' order by a.period_month)
            from envelope_allocations a where a.envelope_id = e.id) as allocations
         from budgets b left join budget_envelopes e on e.budget_id = b.id
         order by b.id, e.id`;
      const storedBefore = await db.query(stored);
      // Fixture clock 2026-12-17, start day 15: December is the current cycle.
      await applyUnified(db, "2026-12-17T08:00:00Z");
      const after = await captureReads(db);
      // Every Pocket now uses the membership core. On this dataset the only
      // result that changes is the bug fix: November's Groceries links one
      // category twice ("groceries", "Groceries") and the previous month
      // view counted its spending twice (11000); now once (5500), as
      // carry-over always did. Everything else is identical.
      const changed = Object.keys(before).filter((key) =>
        before[key] !== after[key]
      );
      assert(
        canonical(changed) ===
          canonical([
            'v4:{"month":"2026-11-15","forecast":true}',
            'v2:{"month":"2026-11-15","forecast":true}',
            'v4:{"month":"2026-11-15","forecast":false}',
            'v2:{"month":"2026-11-15","forecast":false}',
          ]),
        `${Object.keys(before).length} reads, changed: ${changed}`,
      );
      for (const key of changed) {
        const spent = (capture: string) =>
          (JSON.parse(capture).envelopes as Envelope[])
            .map((e) => `${e.name}:${e.spent_cents}:${e.remaining_cents}`)
            .join();
        assert(
          spent(before[key]) === "Dining:5500:4500,Groceries:11000:44000" &&
            spent(after[key]) === "Dining:5500:4500,Groceries:5500:49500",
          `${key}: ${spent(before[key])} -> ${spent(after[key])}`,
        );
      }
      assert(
        canonical((await db.query(stored)).rows) ===
          canonical(storedBefore.rows),
        "no saved month, Pocket, link or allocation is rewritten",
      );
      assert(
        (await countRows(
          db,
          "budget_envelopes where currency_tracking is not null",
        )) === 0,
        "native-only currency tracking is kept for every existing Pocket",
      );
      for (const read of [
        { month: "2026-12-15" },
        { month: "2026-09-15" },
        { month: "2026-12-15", scope: "household", household: space },
      ]) {
        const features = (await readAs(db, member, read))
          .pocket_features as Record<string, unknown>;
        assert(
          features.transaction_assignments === true &&
            features.multi_currency_pockets === true &&
            features.members_capable === true &&
            features.required_client_capability === 2,
          `${JSON.stringify(read)}: ${JSON.stringify(features)}`,
        );
      }
      const row = named(
        await readAs(db, actor, { month: "2026-12-15" }),
        "Groceries",
      );
      assert(
        row.currency_tracking === "base" && row.calculation_mode === "v2",
        `native tracking kept, one calculation for every Pocket: ${JSON.stringify(row)}`,
      );
      for (const table of [
        "pocket_feature_activations",
        "pocket_client_capabilities",
        "pocket_transaction_assignments",
        "pocket_transaction_policies",
      ]) {
        assert((await countRows(db, table)) === 0, `${table} stays empty`);
      }
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "unified system: persistence starts at each Space's cycle at the rollout, never in a finished one",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      // Actor: start day 15, so 2027-02-10 lies in the January cycle.
      // Member: start day 1, so it lies in February. The shared Space
      // starts where every member's cycle had not ended: February.
      await db.query(
        "insert into test_start_days values ($1, 1) on conflict (user_id) do update set start_day = 1",
        [member],
      );
      await applyUnified(db, "2027-02-10T12:00:00Z");
      assert((await fromMonth(db, "personal", actor)) === "2027-01-01", "personal boundary");
      assert((await fromMonth(db, "household", space)) === "2027-02-01", "shared boundary: latest member");
      // Recorded once: later settings or membership changes never move it.
      await db.exec(
        `update test_start_days set start_day = 1; insert into test_start_days values ('${actor}', 1) on conflict (user_id) do update set start_day = 1`,
      );
      await db.query(
        "delete from household_members where household_id = $1 and user_id = $2",
        [space, member],
      );
      assert((await fromMonth(db, "personal", actor)) === "2027-01-01", "personal boundary is recorded");
      assert((await fromMonth(db, "household", space)) === "2027-02-01", "shared boundary is recorded");
      await db.query(
        "insert into household_members values ($1, $2, 'member')",
        [space, member],
      );
      await db.exec(`delete from test_start_days where user_id = '${actor}'`);
      // An existing activation row still moves a Space's start earlier.
      await activate(db, "persistent_pockets", "2026-12-01", "household", space);
      assert((await fromMonth(db, "household", space)) === "2026-12-01", "an activation row lowers the boundary");
      await db.exec("delete from pocket_feature_activations");
      // A Space without a recorded boundary uses the rollout's UTC+14 month.
      assert(
        (await fromMonth(db, "personal", outsider)) ===
          (await json<string>(
            db,
            "select persistent_from_month::text value from pocket_system_rollout",
          )),
        "a Space without a recorded boundary uses the UTC+14 month",
      );
      // Wall clock 2027-03-10: the actor's current cycle is February.
      await db.query("select set_config('audit.wall_time','2027-03-10',false)");
      const september = await readAs(db, actor, { month: "2026-09-15" });
      assert(envelopesOf(september).length === 0, "history stays empty");
      const february = await readAs(db, actor, { month: "2027-02-15" });
      assert(
        envelopesOf(february)
          .map((e) => e.name)
          .join() === "Dining,Groceries",
        "February continued without an activation row",
      );
      assert(
        (await scopeMonths(db, null)) ===
          "2026-10:false,2026-11:false,2026-12:false,2027-01:true,2027-02:true",
        await scopeMonths(db, null),
      );
      await readAs(db, actor, {
        month: "2027-02-15",
        scope: "household",
        household: space,
      });
      assert(
        (await scopeMonths(db, space)) ===
          "2026-10:false,2026-11:false,2026-12:false,2027-02:true",
        `January had ended for a member at the rollout: ${await scopeMonths(db, space)}`,
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "unified system: boundaries follow each user's own time zone, resolved once per time zone",
  async () => {
    const db = await legacyFixture();
    try {
      const [system, ...later] = UNIFIED_POCKETS_MIGRATIONS;
      await applyV2(db, [...V2_MIGRATIONS, system]);
      await db.query(
        "update pocket_system_rollout set created_at = '2026-12-15T20:00:00Z'",
      );
      // The production helpers instead of the fixture's: the wall clock from
      // the latest contact row's time zone, the start day from the contacts.
      const baseline = await Deno.readTextFile(
        migrationFixtureURL("20261205000000_production_schema_baseline.sql"),
      );
      const definition = (start: string, end: string) => {
        const from = baseline.indexOf(start);
        const to = baseline.indexOf(end, from);
        assert(from >= 0 && to > from, `${start} missing`);
        return baseline.slice(from, to + end.length)
          .replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION");
      };
      await createUserContacts(db);
      await db.exec(`drop function public.recurring_recipient_wall_now_v1(uuid, timestamptz);
        drop function public.user_financial_month_start_day(uuid);`);
      await db.exec(
        definition(
          "CREATE FUNCTION public.recurring_recipient_wall_now_v1(",
          "$_$;",
        ) +
          definition(
            "CREATE FUNCTION public.user_financial_month_start_day(",
            "$$;",
          ),
      );
      // Count the wall-clock lookups (each scans the time zone catalog).
      await db.exec(`
        alter function public.recurring_recipient_wall_now_v1(uuid, timestamptz)
          rename to recurring_recipient_wall_now_real;
        create function public.recurring_recipient_wall_now_v1(p_user_id uuid, p_now timestamptz)
        returns timestamp language plpgsql stable as $$
        begin
          perform set_config('test.wall_calls', (coalesce(nullif(
            current_setting('test.wall_calls', true), ''), '0')::integer + 1)::text, false);
          return public.recurring_recipient_wall_now_real(p_user_id, p_now);
        end $$;`);
      // Rollout 2026-12-15 20:00 UTC. Start day 16: a user whose wall clock
      // already shows December 16 is in the December cycle, otherwise in
      // November's.
      const users: Array<[string, string | null | undefined, number]> = [
        ["Asia/Kolkata", 16], // Dec 16 01:30
        ["America/Los_Angeles", 16], // Dec 15 12:00
        ["Pacific/Kiritimati", 16], // Dec 16 10:00
        ["Pacific/Pago_Pago", 15], // Dec 15 09:00
        ["UTC+05:30", 16],
        ["GMT-3", 15],
        ["UTC+14:00", 16],
        ["UTC-12:00", 15],
        ["Japan", 16],
        ["EST", 15],
        ["asia/kolkata", 16], // not a zone name for this helper: UTC
        ["+05:30", 16], // no UTC/GMT prefix: UTC
        ["UTC+15:00", 16], // out of range: UTC
        ["  ", 16],
        [null, 31],
        [undefined, 1], // no contact row
        ["America/New_York", 16], // latest of two rows (older: Asia/Tokyo)
        ["Asia/Kolkata", 1],
      ].map(([zone, day], i) => [
        `00000000-0000-4000-9000-${String(i + 1).padStart(12, "0")}`,
        zone as string | null | undefined,
        day as number,
      ]);
      const user = (n: number) => users[n - 1][0];
      for (const [id, zone, day] of users) {
        await db.query("insert into auth.users values ($1)", [id]);
        if (zone === undefined) continue;
        await db.query(
          `insert into user_contacts (user_id, preferred_timezone, financial_month_start_day, updated_at)
           values ($1, $2, $3, '2026-12-01')`,
          [id, zone, day],
        );
      }
      await db.query(
        `insert into user_contacts (user_id, preferred_timezone, financial_month_start_day, updated_at)
         values ($1, 'Asia/Tokyo', 16, '2026-11-01')`,
        [user(17)],
      );
      // Personal budgets for everyone but the Kiritimati user; three Spaces
      // with budgets (one a portfolio) and one without.
      for (const [id] of users.filter((_, i) => i !== 2)) {
        await db.query(
          "insert into budgets (user_id, period_month) values ($1, '2026-11-01')",
          [id],
        );
      }
      const spaces = [
        ["00000000-0000-4000-9100-000000000001", false, [2, 1]],
        ["00000000-0000-4000-9100-000000000002", false, [11, 12, 3]],
        ["00000000-0000-4000-9100-000000000003", true, [16]],
        ["00000000-0000-4000-9100-000000000004", false, [2]],
      ] as const;
      for (const [id, portfolio, members] of spaces) {
        await db.query("insert into households values ($1, $2, $3)", [
          id,
          user(members[0]),
          portfolio,
        ]);
        for (const n of members) {
          await db.query(
            "insert into household_members values ($1, $2, 'member')",
            [id, user(n)],
          );
        }
        if (id.endsWith("4")) continue;
        await db.query(
          "insert into budgets (user_id, household_id, period_month) values ($1, $2, '2026-11-01')",
          [user(members[0]), id],
        );
      }

      await applyV2(db, later);

      // The per-user computation the backfill replaced.
      await db.exec(`
        create function pg_temp.anchor_at(p_user uuid, p_at timestamptz) returns date
        language plpgsql stable as $$
        declare
          v_local date := public.recurring_recipient_wall_now_real(p_user, p_at)::date;
          v_month date := date_trunc('month', v_local)::date;
        begin
          if v_local < public.financial_cycle_start_for_month(
              v_month, public.user_financial_month_start_day(p_user)) then
            v_month := (v_month - interval '1 month')::date;
          end if;
          return v_month;
        end $$;`);
      const expected = await db.query<{ kind: string; id: string; month: string }>(`
        select 'personal' as kind, s.user_id::text as id, pg_temp.anchor_at(s.user_id, r.created_at)::text as month
        from (select distinct user_id from budgets where household_id is null) s
        cross join pocket_system_rollout r
        union all
        select 'household', s.household_id::text, (
          select max(pg_temp.anchor_at(m.user_id, r.created_at))::text
          from household_members m where m.household_id = s.household_id)
        from (select distinct household_id from budgets where household_id is not null) s
        cross join pocket_system_rollout r
        order by 1, 2`);
      const recorded = await db.query<{ kind: string; id: string; month: string }>(
        `select scope_kind as kind, scope_id::text as id, from_month::text as month
         from pocket_persistence_boundaries order by 1, 2`,
      );
      assert(
        canonical(recorded.rows) === canonical(expected.rows) &&
          recorded.rows.length === 17 + 3,
        `${JSON.stringify(recorded.rows)} vs ${JSON.stringify(expected.rows)}`,
      );
      const month = (kind: string, id: string) =>
        recorded.rows.find((r) => r.kind === kind && r.id === id)?.month;
      assert(month("personal", user(1)) === "2026-12-01", "Kolkata is in December");
      assert(month("personal", user(2)) === "2026-11-01", "Los Angeles is in November");
      assert(month("personal", user(11)) === "2026-11-01", "an unrecognised name reads as UTC");
      assert(month("personal", user(17)) === "2026-11-01", "the latest contact row decides");
      assert(month("household", spaces[0][0]) === "2026-12-01", "a shared Space takes its latest member");
      assert(month("household", spaces[1][0]) === "2026-12-01", "including a member without own budgets");
      // 18 users, 15 distinct time zones ("  ", null and no row read alike).
      assert(
        (await json<string>(db, "select current_setting('test.wall_calls') value")) === "15",
        "one wall-clock lookup per distinct time zone, not per user",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "unified system: a month saved ahead before the rollout keeps its carry-over",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await asUser(db, actor, () =>
        savePlan(db, {
          key: "planned-april",
          revision: 0,
          month: "2027-04-15",
          total: 60000,
          pockets: [
            pocket("optimistic-g-apr", "Groceries", 45000, ["groceries"], {
              rolloverGroupId: groceries,
              rolloverEnabled: true,
            }),
          ],
        }),
      );
      await db.exec("update budgets set created_at = '2026-12-01T00:00:00Z'");
      await db.exec(`update budgets set created_at = '2026-12-20T00:00:00Z'
        where household_id is null and period_month = '2027-04-01'`);
      await applyUnified(db, "2027-01-05T12:00:00Z");
      const aprilHistory = async () =>
        canonical(
          withoutV2Keys(
            await asUser(db, actor, () =>
              json(
                db,
                "select public.get_pocket_rollover_history_v2(auth.uid(),'personal',null,'USD',$1::uuid,'2027-04-15',12) value",
                [groceries],
              ),
            ),
          ),
        );
      await db.query("select set_config('audit.wall_time','2027-03-10',false)");
      const plannedCarry = await aprilHistory();
      await readAs(db, actor, { month: "2027-02-15" });
      assert(
        (await scopeMonths(db, null)) ===
          "2026-10:false,2026-11:false,2026-12:false,2027-04:false",
        `no month before the saved April is filled in: ${await scopeMonths(db, null)}`,
      );
      assert(
        (await aprilHistory()) === plannedCarry,
        "April's carry-over is unchanged",
      );
      // A month saved ahead after the rollout is ordinary: the gap fills.
      await db.exec(`update budgets set created_at = '2027-01-10T00:00:00Z'
        where household_id is null and period_month = '2027-04-01'`);
      await readAs(db, actor, { month: "2027-02-15" });
      assert(
        (await scopeMonths(db, null)) ===
          "2026-10:false,2026-11:false,2026-12:false,2027-01:true,2027-02:true,2027-04:false",
        await scopeMonths(db, null),
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "unified system: decisions need no capability rows; the kill switch still stops them",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyUnified(db, "2026-12-17T08:00:00Z");
      const sharedGames = (
        await db.query<{ id: string }>(
          "select id from expenses where category = 'games'",
        )
      ).rows[0].id;
      const ok = await assign(db, member, "unified-ok", [
        { expenseId: sharedGames, pocketId: shared, state: "include" },
      ]);
      assert(ok.success === true, JSON.stringify(ok));
      // A period before the rollout still takes explicit decisions.
      const novemberGroceries = (
        await db.query<{ id: string }>(
          "select id from expenses where date = '2026-11-20'",
        )
      ).rows[0].id;
      const history = await assign(db, actor, "unified-history", [
        { expenseId: novemberGroceries, pocketId: dining, state: "exclude" },
      ]);
      assert(history.success === true, JSON.stringify(history));

      await db.exec(
        "update pocket_feature_controls set writes_enabled = false where feature = 'transaction_assignments'",
      );
      const stopped = await assign(db, actor, "unified-stopped", [
        { expenseId: sharedGames, pocketId: shared, state: "exclude" },
      ]);
      assert(stopped.code === "FEATURE_NOT_ACTIVE", JSON.stringify(stopped));
      const features = (await readAs(db, actor, { month: "2026-12-15" }))
        .pocket_features as Record<string, unknown>;
      assert(
        features.transaction_assignments === false,
        "clients hide new decisions while writes are stopped",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "unified system: readers that cannot write continue a Space on demand, without a job",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyUnified(db, "2027-01-05T12:00:00Z");
      assert(
        (await json<string | null>(
          db,
          "select to_regprocedure('public.continue_due_pocket_months_v1(integer)')::text value",
        )) === null,
        "the hourly job's function is gone",
      );
      // As in Supabase, auth.role() is the request's JWT role, also inside
      // security-definer functions (the fixture default is current_user).
      await db.exec(`create or replace function auth.role() returns text language sql stable as
        $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_user::text) $$;`);
      await db.query("select set_config('audit.wall_time','2027-03-10',false)");
      const continueFor = async (
        role: string,
        user: string,
        space_: string | null,
        caller = role === "authenticated" ? user : "",
      ) => {
        await db.query(
          "select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', $2, false)",
          [caller, role],
        );
        await db.exec(`set role ${role}`);
        try {
          return await json<number>(
            db,
            "select public.ensure_pocket_months_for_space_v1($1::uuid, $2::uuid) value",
            [user, space_],
          );
        } finally {
          await db.exec("reset role");
          await db.query(
            "select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', '', false)",
            [actor],
          );
        }
      };
      // Another user cannot continue someone else's Space.
      assert((await continueFor("authenticated", outsider, space)) === 0, "a non-member continues nothing");
      assert((await continueFor("authenticated", member, space, actor)) === 0, "a caller acting for another user continues nothing");
      assert(
        (await scopeMonths(db, space)) ===
          "2026-10:false,2026-11:false,2026-12:false",
        "nothing continued for a caller acting for another user",
      );
      // The bots and Siri use the service role for the member.
      assert((await continueFor("service_role", member, space)) === 2, "the service role continues the member's Space");
      assert(
        (await scopeMonths(db, space)) ===
          "2026-10:false,2026-11:false,2026-12:false,2027-01:true,2027-02:true",
        await scopeMonths(db, space),
      );
      assert(
        (await continueFor("service_role", member, space)) === 0,
        "idempotent",
      );
      assert((await continueFor("authenticated", actor, null)) === 2, "a user continues their own Space");
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "unified system: service-role readers get exactly the app's month read for a user",
  async () => {
    const db = await legacyFixture();
    try {
      await seedLegacy(db);
      await applyUnified(db, "2026-12-17T08:00:00Z");
      const shown = async (payload: Record<string, unknown>) =>
        (payload.envelopes as Record<string, unknown>[])
          .map((e) => `${e.id}:${e.spent_cents}`)
          .sort()
          .join();
      for (const read of [
        { user: actor, month: "2026-11-15", scope: "personal", household: null },
        { user: member, month: "2026-12-15", scope: "household", household: space },
      ]) {
        const app = await readAs(db, read.user, { ...read, forecast: false });
        // Bots, Siri and notifications: the service role, no user claims.
        await db.query("select set_config('request.jwt.claim.sub', '', false)");
        await db.exec("set role service_role");
        let viaService: Record<string, unknown>;
        let after: { role: string; sub: string | null };
        try {
          viaService = await json<Record<string, unknown>>(
            db,
            "select public.get_pocket_month_for_actor_v1($1::uuid, $2, $3::date, $4::uuid, 'usd') value",
            [read.user, read.scope, read.month, read.household],
          );
          after = (
            await db.query<{ role: string; sub: string | null }>(
              "select current_user::text as role, nullif(current_setting('request.jwt.claim.sub', true), '') as sub",
            )
          ).rows[0];
        } finally {
          await db.exec("reset role");
          await db.query(
            "select set_config('request.jwt.claim.sub', $1, false)",
            [actor],
          );
        }
        assert(
          after.role === "service_role" && after.sub === null,
          `the caller's role and claims are restored: ${JSON.stringify(after)}`,
        );
        assert((await shown(app)).length > 0, "the read has Pockets");
        assert(
          (await shown(viaService)) === (await shown(app)),
          `${JSON.stringify(read)}: ${await shown(viaService)} vs ${await shown(app)}`,
        );
      }
      // The month read of another user's personal Space is still refused.
      await db.exec("set role service_role");
      let refused = false;
      try {
        await db.query(
          "select public.get_pocket_month_for_actor_v1($1::uuid, 'household', '2026-12-15'::date, $2::uuid, 'USD')",
          [outsider, space],
        );
      } catch {
        refused = true;
      } finally {
        await db.exec("reset role");
      }
      assert(refused, "a non-member gets nothing through the service role");
      // Clients cannot call it.
      let blocked = false;
      try {
        await asUser(db, actor, () =>
          db.query(
            "select public.get_pocket_month_for_actor_v1($1::uuid, 'personal', '2026-12-15'::date, null, 'USD')",
            [actor],
          ),
        );
      } catch {
        blocked = true;
      }
      assert(blocked, "service role only");
    } finally {
      await db.close();
    }
  },
);
