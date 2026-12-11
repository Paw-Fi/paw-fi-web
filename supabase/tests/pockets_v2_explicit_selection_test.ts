// Pockets V2 follow-up: explicit Pocket selection when logging expenses.
// Isolated PostgreSQL (PGlite); no deployed database.
// Run: deno test -A --no-check supabase/tests/pockets_v2_explicit_selection_test.ts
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
  space,
  V2_BASE_MIGRATIONS,
  V2_EXPLICIT_SELECTION_MIGRATION,
  withTransactionSaveReceipts,
} from "./pockets_v2_fixture.ts";

const groceries = "00000000-0000-4000-8000-0000000000b1";
const dining = "00000000-0000-4000-8000-0000000000b2";
const shared = "00000000-0000-4000-8000-0000000000b3";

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
    category: string;
    currency?: string;
    household?: string | null;
  },
): Promise<string> {
  const rows = await db.query<{ id: string }>(
    `insert into expenses(amount_cents, analytics_spending_multiplier, analytics_is_final, currency, date,
       is_recurring, user_id, household_id, category, privacy_scope)
     values ($1,1,true,$2,$3,false,$4,$5,$6,'full') returning id`,
    [
      e.amount,
      e.currency ?? "USD",
      e.date,
      actor,
      e.household ?? null,
      e.category,
    ],
  );
  return rows.rows[0].id;
}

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

async function seedRates(db: PGlite) {
  await db.query(
    `insert into currency_rate_snapshots(base_currency, rates, source, source_updated_at, fetched_at, expires_at)
    values ('USD', '{"USD":1,"EUR":0.8,"MYR":4}'::jsonb, 'test', '2026-12-10T00:02:00Z', now(), now() + interval '12 hours')`,
  );
  // A later capture makes the 2026-12-10 rate final for dates before it.
  await db.query(
    `update currency_rate_snapshots set source_updated_at = '2026-12-20T00:02:00Z' where base_currency = 'USD'`,
  );
}

async function activate(db: PGlite, feature: string) {
  await db.query(
    `insert into pocket_feature_activations(feature, scope_kind, scope_id, activated_from_month)
    values ($1,'global',null,'2026-12-01')`,
    [feature],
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

async function assign(db: PGlite, key: string, changes: object[]) {
  return await asUser(db, actor, () =>
    json<Record<string, unknown>>(
      db,
      "select public.set_pocket_transaction_assignments_v1(auth.uid(), $1, $2::jsonb) value",
      [key, JSON.stringify(changes)],
    ),
  );
}

type Envelope = Record<string, unknown> & {
  spent_cents: number;
  name: string;
};
const named = (payload: Record<string, unknown>, name: string) =>
  (payload.envelopes as Envelope[]).find((e) => e.name === name)!;

async function seedPlan(db: PGlite, household: string | null = null) {
  const saved = await asUser(db, actor, () =>
    savePlan(db, {
      key: `plan-${household ?? "personal"}`,
      revision: 0,
      month: "2026-12-15",
      total: 60000,
      scope: household ? "household" : "personal",
      household,
      pockets: household
        ? [
            pocket("optimistic-s", "Shared", ["groceries"], {
              rolloverGroupId: shared,
            }),
          ]
        : [
            pocket("optimistic-g", "Groceries", ["groceries"], {
              rolloverGroupId: groceries,
              rolloverEnabled: true,
            }),
            pocket("optimistic-d", "Dining", ["dining"], {
              rolloverGroupId: dining,
            }),
          ],
    }),
  );
  assert(saved.success === true, JSON.stringify(saved));
}

// ---------------------------------------------------------------------------
// Membership: explicit inclusions count in any currency.
// ---------------------------------------------------------------------------
Deno.test(
  "an explicit inclusion counts in any currency; automatic tracking keeps its currency policy",
  async () => {
    const db = await legacyFixture();
    try {
      await applyV2(db);
      await seedRates(db);
      await activate(db, "transaction_assignments");
      await seedPlan(db);
      await expense(db, {
        amount: 2000,
        date: "2026-12-16",
        category: "groceries",
      });
      // A foreign row of a tracked category stays out (automatic policy).
      await expense(db, {
        amount: 40000,
        date: "2026-12-16",
        category: "groceries",
        currency: "MYR",
      });
      const myrDining = await expense(db, {
        amount: 8000,
        date: "2026-12-16",
        category: "dining",
        currency: "MYR",
      });

      const included = await assign(db, "include-myr", [
        { expenseId: myrDining, pocketId: groceries, state: "include" },
      ]);
      assert(included.success === true, JSON.stringify(included));

      const read = await asUser(db, actor, () =>
        monthRead(db, { month: "2026-12-15" }),
      );
      const g = named(read, "Groceries");
      // USD 20.00 native + MYR 80.00 at 1/4 (2026-12-10 capture) = USD 40.00.
      assert(
        g.spent_cents === 4000 &&
          g.calculation_mode === "v2" &&
          g.manual_member_count === 1 &&
          g.currency_tracking === "base",
        JSON.stringify(g),
      );
      assert(
        named(read, "Dining").calculation_mode === "legacy",
        "Pockets without decisions keep the legacy path",
      );

      const members = await asUser(db, actor, () =>
        json<{ members: Record<string, unknown>[]; spent_cents: number }>(
          db,
          "select public.get_pocket_period_members_v1(auth.uid(),'personal',null,'2026-12-15',$1::uuid,true) value",
          [groceries],
        ),
      );
      const manual = members.members.find((m) => m.expense_id === myrDining)!;
      assert(
        manual.membership === "manual" &&
          manual.fx_status === "converted" &&
          manual.contribution_cents === 2000 &&
          manual.amount_cents === 8000 &&
          manual.currency === "MYR" &&
          members.spent_cents === 4000,
        JSON.stringify(members),
      );

      const history = await asUser(db, actor, () =>
        json<Record<string, number>[]>(
          db,
          "select public.get_pocket_rollover_history_v2(auth.uid(),'personal',null,'USD',$1::uuid,'2026-12-15',12) value",
          [groceries],
        ),
      );
      assert(
        history.at(-1)!.spent_cents === 4000,
        `carry history uses the same members: ${JSON.stringify(history.at(-1))}`,
      );

      // An explicit exclusion still wins.
      const excluded = await assign(db, "exclude-myr", [
        { expenseId: myrDining, pocketId: groceries, state: "exclude" },
      ]);
      assert(excluded.success === true, JSON.stringify(excluded));
      const after = await asUser(db, actor, () =>
        monthRead(db, { month: "2026-12-15" }),
      );
      assert(
        named(after, "Groceries").spent_cents === 2000,
        JSON.stringify(named(after, "Groceries")),
      );
      const policy = await db.query<{ t: string | null }>(
        "select currency_tracking t from budget_envelopes where rollover_group_id = $1",
        [groceries],
      );
      assert(
        policy.rows.every((row) => row.t === null),
        "an explicit inclusion never changes the automatic currency policy",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test(
  "Pockets without explicit inclusions read exactly as before the follow-up",
  async () => {
    const db = await legacyFixture();
    try {
      await applyV2(db, V2_BASE_MIGRATIONS);
      await seedRates(db);
      await activate(db, "transaction_assignments");
      await seedPlan(db);
      await expense(db, {
        amount: 2000,
        date: "2026-12-16",
        category: "groceries",
      });
      await expense(db, {
        amount: 1500,
        date: "2026-12-18",
        category: "dining",
      });
      const foreign = await expense(db, {
        amount: 4000,
        date: "2026-12-17",
        category: "groceries",
        currency: "EUR",
      });
      const usd = await expense(db, {
        amount: 900,
        date: "2026-12-19",
        category: "groceries",
      });
      // An exclusion-only V2 Pocket and an untouched legacy Pocket.
      const excluded = await assign(db, "exclude-only", [
        { expenseId: usd, pocketId: groceries, state: "exclude" },
      ]);
      assert(excluded.success === true, JSON.stringify(excluded));
      const capture = async () =>
        canonical(
          await asUser(db, actor, async () => ({
            usd: await monthRead(db, { month: "2026-12-15" }),
            eur: await monthRead(db, { month: "2026-12-15", currency: "EUR" }),
            members: await json(
              db,
              "select public.get_pocket_period_members_v1(auth.uid(),'personal',null,'2026-12-15',$1::uuid,true) value",
              [groceries],
            ),
            history: await json(
              db,
              "select public.get_pocket_rollover_history_v2(auth.uid(),'personal',null,'USD',$1::uuid,'2026-12-15',12) value",
              [groceries],
            ),
          })),
        );
      // Only the additive policy list and the client capability level may
      // differ; every financial value and every other key is unchanged.
      const followUpOnly = (text: string) =>
        JSON.stringify(JSON.parse(text), (key, value) =>
          key === "pocket_membership_policies" ||
            key === "required_client_capability"
            ? undefined
            : value);
      const before = await capture();
      await applyV2(db, [V2_EXPLICIT_SELECTION_MIGRATION]);
      const after = await capture();
      assert(
        followUpOnly(before) === followUpOnly(after),
        "identical reads before and after the follow-up",
      );
      const read = JSON.parse(after) as {
        usd: { pocket_membership_policies: unknown[]; pocket_features: Record<string, unknown> };
      };
      assert(
        read.usd.pocket_membership_policies.length === 0 &&
          read.usd.pocket_features.required_client_capability === 2,
        "no policies for existing expenses; capability 2 is required",
      );
      assert(foreign.length > 0, "foreign row seeded");
    } finally {
      await db.close();
    }
  },
);

// ---------------------------------------------------------------------------
// Atomic keyed save with an explicit Pocket inclusion.
// ---------------------------------------------------------------------------
function saveArgs(
  key: string,
  e: {
    amount?: number;
    currency?: string;
    date?: string;
    household?: string | null;
    kind?: "expense" | "income";
    recurring?: boolean;
  } = {},
) {
  const kind = e.kind ?? "expense";
  const intent = {
    kind,
    amount_cents: e.amount ?? 2500,
    currency: e.currency ?? "EUR",
    date: e.date ?? "2026-12-16",
    household_id: e.household ?? null,
    account_id: null,
    is_recurring: e.recurring ?? false,
  };
  const row = {
    id: crypto.randomUUID(),
    user_id: actor,
    type: kind,
    amount_cents: intent.amount_cents,
    currency: intent.currency,
    date: intent.date,
    category: "dining",
    household_id: intent.household_id,
    idempotency_key: key,
    is_recurring: intent.is_recurring,
  };
  return { intent, row };
}

async function saveWithPocket(
  db: PGlite,
  key: string,
  pocketId: string,
  e: Parameters<typeof saveArgs>[1] = {},
) {
  const { intent: base, row } = saveArgs(key, e);
  // The selected Pocket is part of the save intent (see transaction-save-receipt.ts).
  const intent = { ...base, pocket_id: pocketId };
  await db.exec("set role service_role");
  try {
    return await json<Record<string, unknown>>(
      db,
      "select public.create_transaction_save_with_pocket_v1($1,$2,$3::jsonb,$4::jsonb,null,null,$5::uuid) value",
      [actor, key, JSON.stringify(intent), JSON.stringify(row), pocketId],
    );
  } finally {
    await db.exec("reset role");
  }
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const e = error as { message?: string; detail?: string; code?: string };
    assert(
      e.message === "POCKET_ASSIGNMENT_REJECTED" && e.code === "P0001",
      `unexpected error ${String(error)}`,
    );
    return String(e.detail);
  }
  throw new Error("expected a rejection");
}

async function counts(db: PGlite, key: string) {
  const r = await db.query<{
    expenses: number;
    receipts: number;
    assignments: number;
  }>(
    `select
      (select count(*)::int from expenses where idempotency_key = $1) expenses,
      (select count(*)::int from transaction_save_receipts where save_key = $1) receipts,
      (select count(*)::int from pocket_transaction_assignments a
        join expenses e on e.id = a.expense_id where e.idempotency_key = $1) assignments`,
    [key],
  );
  return r.rows[0];
}

Deno.test(
  "a keyed save with a Pocket commits the expense, receipt and inclusion together",
  async () => {
    const db = await legacyFixture();
    try {
      await withTransactionSaveReceipts(db);
      await applyV2(db);
      await seedRates(db);
      await activate(db, "transaction_assignments");
      await seedPlan(db);

      const created = await saveWithPocket(db, "save-1", groceries);
      assert(created.outcome === "created", JSON.stringify(created));
      const assignment = created.pocket_assignment as Record<string, unknown>;
      assert(
        assignment.state === "include" && assignment.pocketId === groceries,
        JSON.stringify(created),
      );
      const once = await counts(db, "save-1");
      assert(
        once.expenses === 1 && once.receipts === 1 && once.assignments === 1,
        JSON.stringify(once),
      );
      // EUR 25.00 in a USD Pocket whose category rules track only USD.
      const read = await asUser(db, actor, () =>
        monthRead(db, { month: "2026-12-15" }),
      );
      assert(
        named(read, "Groceries").spent_cents === 3125,
        `EUR 25.00 at 0.8 = USD 31.25: ${JSON.stringify(named(read, "Groceries"))}`,
      );
      assert(
        named(read, "Dining").spent_cents === 0,
        "the dining category rule tracks only USD automatically",
      );

      const replay = await saveWithPocket(db, "save-1", groceries);
      assert(replay.outcome === "duplicate", JSON.stringify(replay));
      const twice = await counts(db, "save-1");
      assert(
        canonical(twice) === canonical(once),
        "a replay creates no second expense, receipt or inclusion",
      );
    } finally {
      await db.close();
    }
  },
);

Deno.test("any rejected Pocket inclusion leaves nothing saved", async () => {
  const db = await legacyFixture();
  try {
    await withTransactionSaveReceipts(db);
    await applyV2(db);
    await seedRates(db);
    await seedPlan(db);
    await seedPlan(db, space);

    // Not activated for the scope.
    assert(
      (await rejection(saveWithPocket(db, "inactive", groceries))) ===
        "FEATURE_NOT_ACTIVE",
      "inactive feature",
    );
    await activate(db, "transaction_assignments");

    // Kill switch.
    await db.query(
      "update pocket_feature_controls set writes_enabled = false where feature = 'transaction_assignments'",
    );
    assert(
      (await rejection(saveWithPocket(db, "switched-off", groceries))) ===
        "FEATURE_NOT_ACTIVE",
      "writes disabled",
    );
    await db.query(
      "update pocket_feature_controls set writes_enabled = true where feature = 'transaction_assignments'",
    );

    // A shared Space where another member's app cannot represent it.
    await capable(db, actor);
    assert(
      (await rejection(
        saveWithPocket(db, "shared-old-member", shared, { household: space }),
      )) === "CLIENT_UPGRADE_REQUIRED",
      "shared Space needs every member capable",
    );
    await capable(db, member);
    const sharedSave = await saveWithPocket(db, "shared-ok", shared, {
      household: space,
    });
    assert(sharedSave.outcome === "created", JSON.stringify(sharedSave));

    // The Pocket must exist in the expense's own financial cycle.
    assert(
      (await rejection(
        saveWithPocket(db, "other-month", groceries, { date: "2027-03-20" }),
      )) === "POCKET_NOT_FOUND",
      "missing Pocket instance",
    );
    // A Pocket of another Space is never found.
    assert(
      (await rejection(saveWithPocket(db, "wrong-space", shared))) ===
        "POCKET_NOT_FOUND",
      "Pocket from another Space",
    );
    // Income and recurring templates are not Pocket members.
    assert(
      (await rejection(
        saveWithPocket(db, "income", groceries, { kind: "income" }),
      )) === "INELIGIBLE",
      "income",
    );
    assert(
      (await rejection(
        saveWithPocket(db, "recurring", groceries, { recurring: true }),
      )) === "INELIGIBLE",
      "recurring template",
    );

    for (const key of [
      "inactive",
      "switched-off",
      "shared-old-member",
      "other-month",
      "wrong-space",
      "income",
      "recurring",
    ]) {
      const left = await counts(db, key);
      assert(
        left.expenses === 0 && left.receipts === 0 && left.assignments === 0,
        `${key} left ${JSON.stringify(left)}`,
      );
    }
    // Nothing was kept under a rejected key, so the corrected draft (here, a
    // date with the Pocket) saves with the same key, as the mobile review
    // flow retries it.
    const corrected = await saveWithPocket(db, "other-month", groceries);
    assert(corrected.outcome === "created", JSON.stringify(corrected));

    // The public RPC still accepts only the authenticated actor.
    let denied = false;
    try {
      // Another signed-in user acting for the actor.
      await asUser(db, member, () =>
        db.query(
          "select public.set_pocket_transaction_assignments_v1($1, 'x', '[]'::jsonb)",
          [actor],
        ),
      );
    } catch (error) {
      denied = String(error).includes("authenticated user");
    }
    assert(
      denied,
      "set_pocket_transaction_assignments_v1 keeps its caller check",
    );
    let hidden = false;
    await db.exec("set role authenticated");
    try {
      await db.query(
        "select public.apply_pocket_transaction_assignments_v1($1, 'x', '[]'::jsonb)",
        [actor],
      );
    } catch (error) {
      hidden = String(error).includes("permission denied");
    } finally {
      await db.exec("reset role");
    }
    assert(hidden, "the assignment core is not callable by clients");
  } finally {
    await db.close();
  }
});
