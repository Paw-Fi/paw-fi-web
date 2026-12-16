// Pockets V2: exclusive membership of expenses saved with an explicit Pocket.
// Isolated PostgreSQL (PGlite); no deployed database.
// Run: deno test -A --no-check supabase/tests/pockets_v2_exclusive_membership_test.ts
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
  type PocketDraft,
  savePlan,
  SINGLE_POCKET_MIGRATION,
  space,
  TRACK_AUTOMATICALLY_MIGRATION,
  V2_MIGRATIONS,
  withTransactionSaveReceipts,
} from "./pockets_v2_fixture.ts";

const food = "00000000-0000-4000-8000-0000000000f1";
const lifestyle = "00000000-0000-4000-8000-0000000000f2";
const holiday = "00000000-0000-4000-8000-0000000000f3";
const dining = "00000000-0000-4000-8000-0000000000f4";
const shared = "00000000-0000-4000-8000-0000000000f5";

type Envelope = Record<string, unknown> & {
  spent_cents: number;
  name: string;
  calculation_mode: string;
};
type Payload = Record<string, unknown> & {
  envelopes: Envelope[];
  uncategorized_expenses: { category: string; expenses: { id: string }[] }[];
  pocket_membership_policies: { expense_id: string; mode: string }[];
  server_revision?: number;
};

const named = (payload: Payload, name: string) =>
  payload.envelopes.find((e) => e.name === name)!;
const spent = (payload: Payload) =>
  Object.fromEntries(
    payload.envelopes
      .map((e) => [e.name, e.spent_cents] as const)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
const unassignedIds = (payload: Payload) =>
  payload.uncategorized_expenses.flatMap((g) => g.expenses.map((e) => e.id));

const pocket = (
  id: string,
  name: string,
  categories: string[],
  extra: Partial<PocketDraft> = {},
): PocketDraft => ({
  id,
  name,
  currency: "USD",
  budgetAmountCents: 20000,
  categories,
  ...extra,
});

async function setup(db: PGlite, files: string[] = V2_MIGRATIONS) {
  await withTransactionSaveReceipts(db);
  await applyV2(db, files);
  await db.query(
    `insert into currency_rate_snapshots(base_currency, rates, source, source_updated_at, fetched_at, expires_at)
    values ('USD', '{"USD":1,"EUR":0.8,"MYR":4}'::jsonb, 'test', '2026-12-20T00:02:00Z', now(), now() + interval '12 hours')`,
  );
  await db.query(
    `insert into pocket_feature_activations(feature, scope_kind, scope_id, activated_from_month)
    values ('transaction_assignments','global',null,'2026-12-01')`,
  );
  const saved = await asUser(db, actor, () =>
    savePlan(db, {
      key: "plan",
      revision: 0,
      month: "2026-12-15",
      total: 60000,
      pockets: [
        pocket("o-food", "Food", ["food", "dining"], { rolloverGroupId: food }),
        pocket("o-life", "Lifestyle", ["food", "shopping"], {
          rolloverGroupId: lifestyle,
        }),
        pocket("o-hol", "Holiday", [], { rolloverGroupId: holiday }),
      ],
    }),
  );
  assert(saved.success === true, JSON.stringify(saved));
  return Number(saved.revision);
}

async function plainExpense(
  db: PGlite,
  e: { amount: number; category: string; currency?: string; date?: string },
) {
  const rows = await db.query<{ id: string }>(
    `insert into expenses(amount_cents, analytics_spending_multiplier, analytics_is_final, currency, date,
       is_recurring, user_id, household_id, category, privacy_scope)
     values ($1,1,true,$2,$3,false,$4,null,$5,'full') returning id`,
    [e.amount, e.currency ?? "USD", e.date ?? "2026-12-16", actor, e.category],
  );
  return rows.rows[0].id;
}

/** The keyed save save-expense performs with an explicit Pocket. */
async function saveWithPocket(
  db: PGlite,
  key: string,
  pocketId: string | null,
  e: {
    amount?: number;
    currency?: string;
    category?: string;
    date?: string;
    household?: string | null;
  } = {},
) {
  const intent = {
    kind: "expense",
    amount_cents: e.amount ?? 2000,
    currency: e.currency ?? "USD",
    date: e.date ?? "2026-12-16",
    household_id: e.household ?? null,
    account_id: null,
    is_recurring: false,
    ...(pocketId ? { pocket_id: pocketId } : {}),
  };
  const row = {
    id: crypto.randomUUID(),
    user_id: actor,
    type: "expense",
    amount_cents: intent.amount_cents,
    currency: intent.currency,
    date: intent.date,
    category: e.category ?? "food",
    household_id: intent.household_id,
    idempotency_key: key,
    is_recurring: false,
  };
  await db.exec("set role service_role");
  try {
    return pocketId
      ? await json<Record<string, unknown>>(
          db,
          "select public.create_transaction_save_with_pocket_v1($1,$2,$3::jsonb,$4::jsonb,null,null,$5::uuid) value",
          [actor, key, JSON.stringify(intent), JSON.stringify(row), pocketId],
        )
      : await json<Record<string, unknown>>(
          db,
          "select public.create_transaction_save_v1($1,$2,$3::jsonb,$4::jsonb,null,null) value",
          [actor, key, JSON.stringify(intent), JSON.stringify(row)],
        );
  } finally {
    await db.exec("reset role");
  }
}

async function change(db: PGlite, key: string, changes: object[]) {
  return await asUser(db, actor, () =>
    json<Record<string, unknown>>(
      db,
      "select public.set_pocket_transaction_assignments_v1(auth.uid(), $1, $2::jsonb) value",
      [key, JSON.stringify(changes)],
    ),
  );
}

const read = (db: PGlite, currency = "USD") =>
  asUser(db, actor, () =>
    monthRead(db, { month: "2026-12-15", currency }),
  ) as Promise<Payload>;

const expenseId = (result: Record<string, unknown>) =>
  String((result.expense as Record<string, unknown>).id);

Deno.test(
  "an explicit Pocket is exclusive and durable; no selection keeps automatic tracking",
  async () => {
    const db = await legacyFixture();
    try {
      const revision = await setup(db);
      // No Pocket selected: automatic tracking, possibly in several Pockets.
      const automatic = await plainExpense(db, {
        amount: 2000,
        category: "food",
      });
      const before = await read(db);
      assert(
        JSON.stringify(spent(before)) ===
          JSON.stringify({ Food: 2000, Holiday: 0, Lifestyle: 2000 }),
        `automatic: ${JSON.stringify(spent(before))}`,
      );
      assert(
        named(before, "Food").calculation_mode === "legacy",
        "no explicit-only expense: the legacy expressions apply",
      );

      // Holiday explicitly selected for a food expense.
      const saved = await saveWithPocket(db, "holiday-1", holiday);
      assert(
        saved.outcome === "created" && saved.membership_policy === "explicit",
        JSON.stringify(saved),
      );
      const exclusive = expenseId(saved);
      let after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 2000, Holiday: 2000, Lifestyle: 2000 }),
        `exclusive: ${JSON.stringify(spent(after))}`,
      );
      assert(
        after.envelopes.every((e) => e.calculation_mode === "v2"),
        "a cycle with an explicit-only expense uses the core for every Pocket",
      );
      assert(
        after.pocket_membership_policies.length === 1 &&
          after.pocket_membership_policies[0].expense_id === exclusive,
        JSON.stringify(after.pocket_membership_policies),
      );
      assert(!unassignedIds(after).includes(exclusive), "assigned");

      // A matching Pocket created later and rule changes do not capture it.
      const resaved = await asUser(db, actor, () =>
        savePlan(db, {
          key: "plan-2",
          revision,
          month: "2026-12-15",
          total: 60000,
          pockets: [
            pocket("o-food", "Food", ["food", "dining"], {
              rolloverGroupId: food,
            }),
            pocket("o-life", "Lifestyle", ["food", "shopping"], {
              rolloverGroupId: lifestyle,
            }),
            pocket("o-hol", "Holiday", ["travel", "food"], {
              rolloverGroupId: holiday,
            }),
            pocket("o-dine", "Dining", ["food"], { rolloverGroupId: dining }),
          ],
        }),
      );
      assert(resaved.success === true, JSON.stringify(resaved));
      after = await read(db);
      assert(
        named(after, "Dining").spent_cents === 2000 &&
          named(after, "Holiday").spent_cents === 4000,
        `new Pocket counts only the automatic expense; Holiday now also tracks food automatically: ${JSON.stringify(
          spent(after),
        )}`,
      );

      // Recategorising does not restore automatic tracking.
      await db.query(
        "update expenses set category = 'shopping' where id = $1",
        [exclusive],
      );
      after = await read(db);
      assert(
        named(after, "Lifestyle").spent_cents === 2000,
        `recategorised: ${JSON.stringify(spent(after))}`,
      );

      // Removing the last explicit membership leaves it unassigned.
      const removed = await change(db, "remove-holiday", [
        { expenseId: exclusive, pocketId: holiday, state: "automatic" },
      ]);
      assert(removed.success === true, JSON.stringify(removed));
      after = await read(db);
      assert(
        named(after, "Holiday").spent_cents === 2000 &&
          named(after, "Lifestyle").spent_cents === 2000,
        `no automatic fallback: ${JSON.stringify(spent(after))}`,
      );
      assert(unassignedIds(after).includes(exclusive), "now unassigned");

      // Deliberately restoring automatic tracking.
      const restored = await change(db, "restore", [
        { expenseId: exclusive, membershipPolicy: "automatic" },
      ]);
      assert(
        restored.success === true &&
          JSON.stringify(restored.policies) ===
            JSON.stringify([
              { expenseId: exclusive, membershipPolicy: "automatic" },
            ]),
        JSON.stringify(restored),
      );
      after = await read(db);
      assert(
        named(after, "Lifestyle").spent_cents === 4000 &&
          after.pocket_membership_policies.length === 0 &&
          !unassignedIds(after).includes(exclusive),
        `restored: ${JSON.stringify(spent(after))}`,
      );
      assert(automatic.length > 0, "automatic expense seeded");
    } finally {
      await db.close();
    }
  },
);

const decisions = async (db: PGlite) =>
  Object.fromEntries(
    (
      await db.query<{ expense_id: string; pocket_id: string; state: string }>(
        "select expense_id, pocket_id, state from pocket_transaction_assignments",
      )
    ).rows.map((row) => [`${row.expense_id}|${row.pocket_id}`, row.state]),
  );

Deno.test(
  "Track automatically removes the explicit Pocket and every decision; the category rules decide",
  async () => {
    const db = await legacyFixture();
    try {
      await setup(db, [...V2_MIGRATIONS, TRACK_AUTOMATICALLY_MIGRATION]);
      // Dining matches only Food automatically.
      const chosen = expenseId(
        await saveWithPocket(db, "holiday-dining", holiday, {
          category: "dining",
        }),
      );
      const excluded = await change(db, "exclude-food", [
        { expenseId: chosen, pocketId: food, state: "exclude" },
      ]);
      assert(excluded.success === true, JSON.stringify(excluded));
      let after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 0, Holiday: 2000, Lifestyle: 0 }),
        `explicit-only: ${JSON.stringify(spent(after))}`,
      );

      const restore = [{ expenseId: chosen, membershipPolicy: "automatic" }];
      const restored = await change(db, "restore-dining", restore);
      const cleared = (restored.assignments as Record<string, unknown>[])
        .map((row) => `${row.pocketId}:${row.state}:${row.revision}`)
        .sort();
      assert(
        restored.success === true &&
          JSON.stringify(cleared) ===
            JSON.stringify(
              [`${food}:automatic:2`, `${holiday}:automatic:2`].sort(),
            ) &&
          JSON.stringify(restored.policies) ===
            JSON.stringify(
              restore.map(({ expenseId }) => ({
                expenseId,
                membershipPolicy: "automatic",
              })),
            ),
        `the restore clears the inclusion and the exclusion: ${JSON.stringify(restored)}`,
      );
      assert(
        JSON.stringify(await change(db, "restore-dining", restore)) ===
          JSON.stringify(restored),
        "a replayed restore returns the stored response",
      );
      assert(
        Object.values(await decisions(db)).every(
          (state) => state === "automatic",
        ),
        JSON.stringify(await decisions(db)),
      );
      after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 2000, Holiday: 0, Lifestyle: 0 }) &&
          after.pocket_membership_policies.length === 0 &&
          !unassignedIds(after).includes(chosen),
        `counted once, by category only: ${JSON.stringify(spent(after))}`,
      );

      // Without a matching category the restored expense is unassigned.
      const travel = expenseId(
        await saveWithPocket(db, "holiday-travel", holiday, {
          amount: 500,
          category: "travel",
        }),
      );
      await change(db, "restore-travel", [
        { expenseId: travel, membershipPolicy: "automatic" },
      ]);
      after = await read(db);
      assert(
        named(after, "Holiday").spent_cents === 0 &&
          unassignedIds(after).includes(travel),
        `unassigned: ${JSON.stringify(spent(after))}`,
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "an explicit Pocket is a single Pocket: adding moves the expense, switching moves it again",
  async () => {
    const db = await legacyFixture();
    try {
      await setup(db, [
        ...V2_MIGRATIONS,
        TRACK_AUTOMATICALLY_MIGRATION,
        SINGLE_POCKET_MIGRATION,
      ]);
      // Automatic tracking is unchanged: one category linked to two Pockets.
      const tracked = await plainExpense(db, {
        amount: 2000,
        category: "food",
      });
      let after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 2000, Holiday: 0, Lifestyle: 2000 }),
        `automatic: ${JSON.stringify(spent(after))}`,
      );

      // Explicitly adding it to Holiday: only Holiday counts it.
      const added = await change(db, "add-holiday", [
        { expenseId: tracked, pocketId: holiday, state: "include" },
      ]);
      assert(
        added.success === true &&
          JSON.stringify(added.policies) ===
            JSON.stringify([
              { expenseId: tracked, membershipPolicy: "explicit" },
            ]),
        JSON.stringify(added),
      );
      after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 0, Holiday: 2000, Lifestyle: 0 }) &&
          after.pocket_membership_policies.some(
            (p) => p.expense_id === tracked,
          ),
        `explicit add: ${JSON.stringify(spent(after))}`,
      );

      // Choosing another Pocket moves it; the previous inclusion is cleared.
      const moved = await change(db, "move-lifestyle", [
        { expenseId: tracked, pocketId: lifestyle, state: "include" },
      ]);
      const movedRows = (moved.assignments as Record<string, unknown>[])
        .map((row) => `${row.pocketId}:${row.state}:${row.revision}`)
        .sort();
      assert(
        JSON.stringify(movedRows) ===
          JSON.stringify(
            [`${holiday}:automatic:2`, `${lifestyle}:include:1`].sort(),
          ),
        `move: ${JSON.stringify(moved)}`,
      );
      after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 0, Holiday: 0, Lifestyle: 2000 }),
        `moved: ${JSON.stringify(spent(after))}`,
      );
      assert(
        JSON.stringify(
          Object.entries(await decisions(db))
            .filter(
              ([key, state]) => key.startsWith(tracked) && state === "include",
            )
            .map(([key]) => key.split("|")[1]),
        ) === JSON.stringify([lifestyle]),
        "one explicit Pocket",
      );

      // Two Pockets in one request are refused; nothing changes.
      let refused = "";
      try {
        await change(db, "two-pockets", [
          { expenseId: tracked, pocketId: food, state: "include" },
          { expenseId: tracked, pocketId: holiday, state: "include" },
        ]);
      } catch (error) {
        refused = String((error as { code?: string }).code ?? error);
      }
      assert(refused === "22023", `refused: ${refused}`);
      assert(
        JSON.stringify(spent(await read(db))) ===
          JSON.stringify({ Food: 0, Holiday: 0, Lifestyle: 2000 }),
        "unchanged after the refusal",
      );

      // A save with a Pocket, then another Pocket: it moves.
      const saved = expenseId(
        await saveWithPocket(db, "saved-holiday", holiday, {
          amount: 500,
          category: "dining",
        }),
      );
      await change(db, "saved-to-food", [
        { expenseId: saved, pocketId: food, state: "include" },
      ]);
      after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 500, Holiday: 0, Lifestyle: 2000 }),
        `saved then moved: ${JSON.stringify(spent(after))}`,
      );

      // Track automatically: category rules again, in both linked Pockets.
      await change(db, "restore-tracked", [
        { expenseId: tracked, membershipPolicy: "automatic" },
      ]);
      after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 2500, Holiday: 0, Lifestyle: 2000 }),
        `restored: ${JSON.stringify(spent(after))}`,
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "the correction clears only decisions an earlier Track automatically kept",
  async () => {
    const db = await legacyFixture();
    try {
      // The previous rule: a restore kept the explicit inclusion.
      await setup(db);
      const kept = expenseId(
        await saveWithPocket(db, "a", holiday, { category: "dining" }),
      );
      const movedLater = expenseId(
        await saveWithPocket(db, "b", holiday, {
          amount: 3000,
          category: "dining",
        }),
      );
      for (const id of [kept, movedLater]) {
        const restored = await change(db, `restore-${id}`, [
          { expenseId: id, membershipPolicy: "automatic" },
        ]);
        assert(restored.success === true, JSON.stringify(restored));
      }
      // Deliberate decisions after the restore, and decisions without one.
      await change(db, "after-restore", [
        { expenseId: movedLater, pocketId: lifestyle, state: "include" },
      ]);
      const plain = await plainExpense(db, { amount: 500, category: "travel" });
      await change(db, "plain", [
        { expenseId: plain, pocketId: holiday, state: "include" },
      ]);
      const exclusive = expenseId(
        await saveWithPocket(db, "d", holiday, {
          amount: 700,
          category: "dining",
        }),
      );
      let after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 5000, Holiday: 6200, Lifestyle: 3000 }),
        `double counted before the correction: ${JSON.stringify(spent(after))}`,
      );

      await applyV2(db, [TRACK_AUTOMATICALLY_MIGRATION]);
      after = await read(db);
      assert(
        JSON.stringify(spent(after)) ===
          JSON.stringify({ Food: 5000, Holiday: 1200, Lifestyle: 3000 }),
        `corrected: ${JSON.stringify(spent(after))}`,
      );
      const states = await decisions(db);
      assert(
        states[`${kept}|${holiday}`] === "automatic" &&
          states[`${movedLater}|${holiday}`] === "automatic" &&
          states[`${movedLater}|${lifestyle}`] === "include" &&
          states[`${plain}|${holiday}`] === "include" &&
          states[`${exclusive}|${holiday}`] === "include",
        JSON.stringify(states),
      );
      const revisions = await db.query<{
        revision: number;
        last_mutation_id: string;
      }>(
        "select revision, last_mutation_id from pocket_transaction_assignments where expense_id = $1 and pocket_id = $2",
        [kept, holiday],
      );
      assert(
        revisions.rows[0].revision === 2 &&
          revisions.rows[0].last_mutation_id ===
            "migration:20261217120000_track_automatically",
        `delta sync sees the correction: ${JSON.stringify(revisions.rows)}`,
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test("rollover history follows exclusive membership", async () => {
  const db = await legacyFixture();
  try {
    await setup(db);
    await plainExpense(db, { amount: 1500, category: "food" });
    await saveWithPocket(db, "holiday-r", holiday, { amount: 2500 });
    const history = await asUser(db, actor, () =>
      json<Record<string, number>[]>(
        db,
        "select public.get_pocket_rollover_history_v2(auth.uid(),'personal',null,'USD',$1::uuid,'2026-12-15',12) value",
        [food],
      ),
    );
    assert(
      history.at(-1)!.spent_cents === 1500,
      `Food carry ignores the Holiday expense: ${JSON.stringify(history.at(-1))}`,
    );
  } finally {
    await db.close();
  }
});

Deno.test(
  "unassigned status is Space-wide; a missing rate keeps the membership",
  async () => {
    const db = await legacyFixture();
    try {
      await setup(db);
      const myr = expenseId(
        await saveWithPocket(db, "myr", food, {
          amount: 10000,
          currency: "MYR",
          category: "shopping",
        }),
      );
      const jpy = expenseId(
        await saveWithPocket(db, "jpy", food, {
          amount: 5000,
          currency: "JPY",
          category: "travel",
        }),
      );
      const usd = await read(db);
      // MYR 100.00 at 1/4 = USD 25.00; the JPY expense has no rate.
      assert(
        named(usd, "Food").spent_cents === 2500 &&
          named(usd, "Food").fx_missing_count === 1,
        JSON.stringify(named(usd, "Food")),
      );
      for (const currency of ["MYR", "JPY"]) {
        const view = await read(db, currency);
        assert(
          !unassignedIds(view).includes(myr) &&
            !unassignedIds(view).includes(jpy),
          `${currency} view must not list assigned expenses: ${JSON.stringify(view.uncategorized_expenses)}`,
        );
      }
      const members = await asUser(db, actor, () =>
        json<{ members: Record<string, unknown>[] }>(
          db,
          "select public.get_pocket_period_members_v1(auth.uid(),'personal',null,'2026-12-15',$1::uuid,true) value",
          [food],
        ),
      );
      const missing = members.members.find((m) => m.expense_id === jpy)!;
      assert(
        missing.fx_status === "missing" && missing.contribution_cents === null,
        `listed, not converted: ${JSON.stringify(missing)}`,
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "save keys: replays report the inclusion; another Pocket or none is a conflict",
  async () => {
    const db = await legacyFixture();
    try {
      await setup(db);
      const first = await saveWithPocket(db, "key-1", holiday);
      assert(first.outcome === "created", JSON.stringify(first));
      const replay = await saveWithPocket(db, "key-1", holiday);
      assert(
        replay.outcome === "duplicate" &&
          (replay.pocket_assignment as Record<string, unknown>).state ===
            "include",
        JSON.stringify(replay),
      );
      const otherPocket = await saveWithPocket(db, "key-1", food);
      assert(otherPocket.outcome === "conflict", JSON.stringify(otherPocket));
      const noPocket = await saveWithPocket(db, "key-1", null);
      assert(noPocket.outcome === "conflict", JSON.stringify(noPocket));
      const policies = await db.query<{ n: number }>(
        "select count(*)::int n from pocket_transaction_policies",
      );
      assert(policies.rows[0].n === 1, "one policy, never duplicated");
      // An intent without the Pocket cannot ride on a Pocket save.
      let rejected = false;
      try {
        await db.exec("set role service_role");
        await db.query(
          "select public.create_transaction_save_with_pocket_v1($1,'key-2',$2::jsonb,$3::jsonb,null,null,$4::uuid)",
          [
            actor,
            JSON.stringify({
              kind: "expense",
              amount_cents: 1,
              currency: "USD",
              date: "2026-12-16",
              household_id: null,
              account_id: null,
              is_recurring: false,
            }),
            JSON.stringify({ id: crypto.randomUUID(), user_id: actor }),
            holiday,
          ],
        );
      } catch {
        rejected = true;
      } finally {
        await db.exec("reset role");
      }
      assert(rejected, "the Pocket must be part of the save intent");
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "policies follow visibility, clear on a Space move, and need capability 2",
  async () => {
    const db = await legacyFixture();
    try {
      await setup(db);
      const sharedPlan = await asUser(db, actor, () =>
        savePlan(db, {
          key: "plan-shared",
          revision: 0,
          month: "2026-12-15",
          total: 20000,
          scope: "household",
          household: space,
          pockets: [
            pocket("o-sh", "Shared", ["food"], { rolloverGroupId: shared }),
          ],
        }),
      );
      assert(sharedPlan.success === true, JSON.stringify(sharedPlan));
      await db.query(
        `insert into pocket_client_capabilities(user_id, capability) values ($1, 1), ($2, 2)`,
        [actor, member],
      );
      const old = await saveWithPocket(db, "shared-1", shared, {
        household: space,
      }).catch((error) => error as { detail?: string });
      assert(
        (old as { detail?: string }).detail === "CLIENT_UPGRADE_REQUIRED",
        "capability 1 cannot represent exclusive membership",
      );
      await db.query(
        "update pocket_client_capabilities set capability = 2 where user_id = $1",
        [actor],
      );
      // Another member's private expense with a policy stays invisible.
      const hidden = await db.query<{ id: string }>(
        `insert into expenses(amount_cents, analytics_spending_multiplier, analytics_is_final, currency, date,
           is_recurring, user_id, household_id, category, privacy_scope)
         values (900,1,true,'USD','2026-12-16',false,$1,$2,'food','private') returning id`,
        [member, space],
      );
      await db.query(
        `insert into pocket_transaction_policies(expense_id, owner_user_id, household_id, last_mutation_id)
         values ($1,$2,$3,'test')`,
        [hidden.rows[0].id, member, space],
      );
      const view = (await asUser(db, actor, () =>
        monthRead(db, {
          month: "2026-12-15",
          scope: "household",
          household: space,
        }),
      )) as Payload;
      assert(
        view.pocket_membership_policies.length === 0 &&
          view.envelopes.every((e) => e.calculation_mode === "legacy"),
        `a hidden expense neither appears nor changes the calculation: ${JSON.stringify(
          view.pocket_membership_policies,
        )}`,
      );

      // Moving an expense to another Space clears its policy.
      const moved = expenseId(await saveWithPocket(db, "move", holiday));
      await db.query("update expenses set household_id = $1 where id = $2", [
        space,
        moved,
      ]);
      const left = await db.query<{ n: number }>(
        "select count(*)::int n from pocket_transaction_policies where expense_id = $1",
        [moved],
      );
      assert(left.rows[0].n === 0, "policy cleared with the Space move");
    } finally {
      await db.close();
    }
  },
);
