// Verification workstream: evidence recording under interleaving, stalls,
// failures and at its retention boundaries.
//
// A test marked `todo` asserts the behaviour the contract asks for and fails
// today: it documents a defect in source that this workstream reports and
// does not fix.
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  describeTrip,
  loadModule,
  scriptedSupabase,
  settle,
  SUPABASE_JS,
} from "./verify-harness.mjs";

const alice = "00000000-0000-0000-0000-0000000000a1";
const bob = "00000000-0000-0000-0000-0000000000a2";
const home = "00000000-0000-0000-0000-0000000000b1";
const cabin = "00000000-0000-0000-0000-0000000000b2";
const shared = "00000000-0000-0000-0000-0000000000c1";
const personal = "00000000-0000-0000-0000-0000000000c2";

const migration = (name) =>
  readFile(migrationFixtureURL(name), "utf8");

async function database() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    create type public.transaction_type as enum ('expense', 'income');
    create table public.households (id uuid primary key);
    create table public.household_members (
      household_id uuid not null references public.households(id) on delete cascade,
      user_id uuid not null references auth.users(id) on delete cascade,
      unique (household_id, user_id)
    );
    create table public.expenses (
      id uuid primary key default gen_random_uuid(),
      user_id uuid references auth.users(id) on delete cascade,
      household_id uuid references public.households(id) on delete set null,
      category text, type public.transaction_type not null default 'expense',
      merchant_id uuid, merchant text, raw_text text,
      amount_cents bigint not null default 0, currency text default 'USD',
      date date not null default current_date, deleted_at timestamptz
    );
    insert into auth.users values ('${alice}'), ('${bob}');
    insert into public.households values ('${home}'), ('${cabin}');
    insert into public.household_members values
      ('${home}', '${alice}'), ('${home}', '${bob}'), ('${cabin}', '${alice}');
    insert into public.expenses (id, user_id, household_id, category) values
      ('${shared}', '${alice}', '${home}', 'other'),
      ('${personal}', '${alice}', null, 'other');
  `);
  await db.exec(await migration("20261209120000_user_category_choices.sql"));
  return db;
}

const record = (db, user, expense, category, source = "correction") =>
  db.query("select public.record_user_category_choice($1, $2, $3, 'other', 'mk', 'dk', $4)", [
    user,
    expense,
    category,
    source,
  ]);
const choices = async (db) =>
  (await db.query("select * from public.user_category_choices order by user_id, expense_id")).rows;

// ── Interleaving ────────────────────────────────────────────────────────────

/** Every order of `steps` in which each step follows the steps it depends on. */
function* interleavings(steps, done = [], used = new Set()) {
  if (done.length === steps.length) return yield done;
  for (const step of steps) {
    if (used.has(step) || (step.after && !used.has(step.after))) continue;
    used.add(step);
    yield* interleavings(steps, [...done, step], used);
    used.delete(step);
  }
}

/**
 * One user action is two steps, as in update-expense: the update commits, then
 * the recorder is called with the category that update wrote. The recorder may
 * be delayed past any later step, replayed, or overtaken.
 */
function action(user, category, { replay = false } = {}) {
  const update = { kind: "update", user, category };
  const recordings = [{ kind: "record", user, category, after: update }];
  if (replay) recordings.push({ kind: "record", user, category, after: update });
  return [update, ...recordings];
}

async function runInterleavings(t, steps, expense = shared) {
  const db = await database();
  let count = 0;
  try {
    const chosen = new Map();
    for (const step of steps)
      if (step.kind === "update")
        chosen.set(step.user, (chosen.get(step.user) ?? new Set()).add(step.category));
    for (const order of interleavings(steps)) {
      count++;
      await db.exec(`
        delete from public.user_category_choices;
        update public.expenses set category = 'other' where id = '${expense}';
      `);
      const label = order.map((step) => `${step.kind[0]}:${step.user.slice(-2)}:${step.category}`).join(" ");
      for (const step of order) {
        if (step.kind === "update")
          await db.query("update public.expenses set category = $1 where id = $2", [step.category, expense]);
        else await record(db, step.user, expense, step.category);
        const held = (await db.query("select category from public.expenses where id = $1", [expense])).rows[0]
          .category;
        const rows = await choices(db);
        // Never more than one row per user per transaction.
        assert.equal(new Set(rows.map((row) => row.user_id)).size, rows.length, label);
        for (const row of rows) {
          // Never a category the user did not choose themselves.
          assert.ok(chosen.get(row.user_id)?.has(row.category_name), `${label}: ${row.user_id} got ${row.category_name}`);
          assert.equal(row.expense_id, expense);
        }
        // A recording made now stores what the transaction holds now.
        if (step.kind === "record" && step.category === held)
          assert.equal(rows.find((row) => row.user_id === step.user)?.category_name, held, label);
      }
    }
  } finally {
    await db.close();
  }
  t.diagnostic(`${count} interleavings`);
  return count;
}

test("one user, three edits of one transaction: every order of updates and late recordings", async (t) => {
  const count = await runInterleavings(
    t,
    [...action(alice, "groceries"), ...action(alice, "dining"), ...action(alice, "rent")],
    personal,
  );
  assert.equal(count, 90);
});

test("two household members editing one transaction: every interleaving", async (t) => {
  const count = await runInterleavings(t, [
    ...action(alice, "groceries"),
    ...action(alice, "rent"),
    ...action(bob, "dining"),
  ]);
  assert.equal(count, 90);
});

test("two household members, each recording replayed: every interleaving", async (t) => {
  const count = await runInterleavings(t, [
    ...action(alice, "groceries", { replay: true }),
    ...action(bob, "dining", { replay: true }),
  ]);
  assert.equal(count, 20 * 4);
});

test("two members who pick the same category are each credited with their own pick only", async (t) => {
  await runInterleavings(t, [
    ...action(alice, "groceries"),
    ...action(bob, "groceries"),
    ...action(bob, "dining"),
  ]);
});

test("a recording overtaken by another member's edit attributes nothing to the first member", async () => {
  const db = await database();
  try {
    // Alice picks groceries; before her recording arrives Bob picks dining.
    await db.query("update public.expenses set category = 'groceries' where id = $1", [shared]);
    await db.query("update public.expenses set category = 'dining' where id = $1", [shared]);
    await record(db, alice, shared, "groceries");
    assert.deepEqual(await choices(db), []);
    await record(db, bob, shared, "dining");
    // A replay of Alice's request, claiming Bob's category as her own, is the
    // one case the database cannot tell apart; the edge function never sends
    // it, because it records only the category its own update wrote.
    const rows = await choices(db);
    assert.deepEqual(rows.map((row) => [row.user_id, row.category_name]), [[bob, "dining"]]);
  } finally {
    await db.close();
  }
});

test("submitted together, recordings for one transaction end as one row per user", async () => {
  const db = await database();
  try {
    await db.query("update public.expenses set category = 'groceries' where id = $1", [shared]);
    await Promise.all([
      ...Array.from({ length: 10 }, () => record(db, alice, shared, "groceries")),
      ...Array.from({ length: 10 }, () => record(db, bob, shared, "groceries")),
      ...Array.from({ length: 5 }, () => record(db, alice, shared, "dining")),
    ]);
    const rows = await choices(db);
    assert.deepEqual(rows.map((row) => [row.user_id, row.category_name]), [
      [alice, "groceries"],
      [bob, "groceries"],
    ]);
  } finally {
    await db.close();
  }
});

// ── The edge function sends only what its own update wrote ──────────────────

const SESSION_USER = "11111111-1111-4111-8111-111111111111";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  INTERNAL_SERVICE_SECRET: "verify-internal-key",
  CATEGORY_CHOICE_RECORDING_ENABLED: "true",
};

// Only the creator, the Space owner or a Space admin may change another
// member's shared expense (owner decision 2026-12-15).
async function editBobsSharedExpense(role) {
  const row = {
    id: EXPENSE,
    user_id: bob,
    household_id: home,
    category: "other",
    type: "expense",
    amount_cents: 1299,
    currency: "MYR",
    date: "2026-10-21",
    merchant: "佐藤商店",
    raw_text: "牛乳と卵",
    // Stored rows default to 'full' (20251104_income_support.sql).
    privacy_scope: "full",
    deleted_at: null,
  };
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: SESSION_USER } }, error: null };
    if (request.kind === "rpc") return { data: null, error: null };
    if (request.name === "household_members")
      return { data: request.single ? { id: "m", role } : [{ user_id: SESSION_USER }], error: null };
    if (request.name === "expenses") {
      // Another member's edit lands between this update and its recording:
      // the update still returns what this actor wrote.
      const data = request.operation === "update" ? { ...row, ...request.value } : row;
      return { data: request.single ? data : [data], error: null };
    }
    if (request.operation === "select") return { data: request.single ? null : [], error: null };
    return { data: request.single ? { id: "row" } : [], error: null };
  });
  const f = await loadModule("update-expense/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const result = await f.send(
    // A body cannot name another actor.
    { expenseId: EXPENSE, userId: bob, updates: { category: "Groceries" } },
    { Authorization: "Bearer session-token" },
  );
  await settle();
  return { db, result };
}

test("a plain member cannot change another member's shared expense, and nothing is recorded", async () => {
  const { db, result } = await editBobsSharedExpense("member");
  assert.equal(result.status, 403, JSON.stringify(result.body));
  assert.equal(result.body.code, "SPACE_ROLE_REQUIRED");
  assert.deepEqual(db.requests.filter((request) => request.name === "record_user_category_choice"), []);
  assert.deepEqual(db.requests.filter((request) => request.name === "expenses" && request.operation === "update"), []);
});

test("update-expense records the signed-in actor and the category its own update returned", async () => {
  const { db, result } = await editBobsSharedExpense("admin");
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const recorded = db.requests.filter((request) => request.name === "record_user_category_choice");
  assert.equal(recorded.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(recorded[0].args)), {
    p_user_id: SESSION_USER,
    p_expense_id: EXPENSE,
    p_category: "groceries",
    p_previous_category: "other",
    p_merchant_key: "佐藤商店",
    p_description_key: "牛乳と卵",
    p_source: "correction",
  });
  // The recorder call is bounded.
  assert.equal(recorded[0].bounded, true);
});

// ── A stalled recorder ──────────────────────────────────────────────────────

const never = () => new Promise(() => {});
const recorderParams = (supabase, overrides = {}) => ({
  supabase,
  userId: SESSION_USER,
  expenseId: EXPENSE,
  transactionType: "expense",
  category: "groceries",
  previousCategory: "other",
  merchant: "佐藤商店",
  description: "牛乳と卵",
  source: "correction",
  ...overrides,
});
const catalogue = (request, stall) => {
  if (request.kind === "rpc") return stall === "rpc" ? never() : { data: null, error: null };
  if (request.name === stall) return never();
  return { data: [], error: null };
};

async function stalledRecorder(stall) {
  const db = scriptedSupabase((request) => catalogue(request, stall));
  const module = await loadModule("shared/category-choices.ts", {});
  let settled = false;
  const task = module.exports
    .recordUserCategoryChoice(recorderParams(db.createClient()))
    .then(() => (settled = true));
  return { db, module, task, isSettled: () => settled };
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

test("a recorder call that never answers is cut off at exactly its 5 second limit", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const f = await stalledRecorder("rpc");
    await flush();
    assert.deepEqual(f.db.requests.map(describeTrip), [
      "select user_transaction_categories",
      "select user_hidden_transaction_categories",
      "rpc record_user_category_choice",
    ]);
    // The limit the code asked for, and nothing else.
    assert.deepEqual(f.module.timeoutRequests, [5000]);
    mock.timers.tick(4999);
    await flush();
    assert.equal(f.isSettled(), false, "still waiting one millisecond before the limit");
    mock.timers.tick(1);
    await flush();
    assert.equal(f.isSettled(), true, "settled at the limit");
    await f.task;
    // It resolves, never rejects, and logs a code only.
    assert.deepEqual(
      f.module.logs.map((entry) => entry.text),
      ['warn [category-choices] record failed {"code":"23"}'],
    );
  } finally {
    mock.timers.reset();
  }
});

test("the same cut-off with the platform's own AbortSignal.timeout, in real time", async () => {
  const db = scriptedSupabase((request) => catalogue(request, "rpc"));
  const module = await loadModule("shared/category-choices.ts", { globals: { AbortSignal } });
  const started = Date.now();
  await module.exports.recordUserCategoryChoice(recorderParams(db.createClient()));
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 4900 && elapsed < 7000, `settled after ${elapsed}ms`);
  assert.equal(module.logs.length, 1);
  assert.ok(module.logs[0].text.startsWith("warn [category-choices] record failed"));
});

for (const table of ["user_transaction_categories", "user_hidden_transaction_categories"]) {
  test(
    `a stalled ${table} read before the recorder call is cut off too`,
    async () => {
      mock.timers.enable({ apis: ["setTimeout"] });
      try {
        const f = await stalledRecorder(table);
        await flush();
        // One limit covers the whole recording, and the reads carry it.
        assert.deepEqual(f.module.timeoutRequests, [5000]);
        assert.ok(f.db.requests.every((request) => request.bounded));
        mock.timers.tick(4999);
        await flush();
        assert.equal(f.isSettled(), false, "still waiting before the limit");
        mock.timers.tick(1);
        await flush();
        assert.equal(f.isSettled(), true, "settled at the limit");
        // Nothing was recorded for a choice that could not be validated.
        assert.ok(!f.db.requests.some((request) => describeTrip(request).startsWith("rpc")));
      } finally {
        mock.timers.reset();
      }
    },
  );
}

// ── Nothing from a transaction reaches a log ────────────────────────────────

const SECRET = {
  merchant: "Zq·MERCHANT·佐藤商店",
  description: "Zq·DESCRIPTION·牛乳と卵",
  category: "zq·category·食費",
  otherCategory: "zq·other·外食",
  label: "Zq·LABEL·本店",
  amount: 98765.43,
  amountCents: 9876543,
};
const SECRET_TEXT = [
  "Zq·",
  "zq·",
  "佐藤商店",
  "牛乳と卵",
  "食費",
  "外食",
  "本店",
  "98765",
  "9876543",
  "zq category",
  "zq merchant",
];
/** The keys the code derives from the text are content too. */
function assertNoContent(logs, label) {
  for (const entry of logs) {
    const text = entry.text.normalize("NFKC").toLowerCase();
    for (const secret of SECRET_TEXT)
      assert.ok(!text.includes(secret.normalize("NFKC").toLowerCase()), `${label}: "${secret}" in log line: ${entry.text.slice(0, 300)}`);
  }
}
/** A database error as Postgres words it, quoting the row that failed. */
const leakyError = (code = "23505") => ({
  code,
  message: `duplicate key value violates unique constraint (${SECRET.category}) ${SECRET.merchant}`,
  details: `Key (category_name, label)=(${SECRET.category}, ${SECRET.label}) already exists. ${SECRET.description} ${SECRET.amount}`,
  hint: `Row: ${SECRET.merchant} ${SECRET.amountCents}`,
});
const leakyThrow = () => {
  const error = new Error(`connection reset while sending ${SECRET.merchant} ${SECRET.category} ${SECRET.amount}`);
  error.code = "ECONNRESET";
  error.details = SECRET.description;
  throw error;
};
const FAILURES = {
  "returns an error": () => ({ data: null, error: leakyError() }),
  "returns an error without a code": () => ({ data: null, error: { message: leakyError().message } }),
  throws: leakyThrow,
  "returns rows of the wrong shape": () => ({ data: { category_name: SECRET.category, merchant: SECRET.merchant }, error: null }),
  "returns nothing": () => ({ data: null, error: null }),
};
const customCategories = [
  { name: SECRET.category, transaction_type: "expense" },
  { name: SECRET.otherCategory, transaction_type: "expense" },
];

test("shared/category-choices.ts and shared/manual-category-choice.ts log no transaction content, on success or failure", async () => {
  const points = ["user_transaction_categories", "user_hidden_transaction_categories", "record_user_category_choice"];
  let lines = 0;
  for (const point of [null, ...points]) {
    for (const [mode, fail] of point ? Object.entries(FAILURES) : [["succeeds", null]]) {
      const db = scriptedSupabase((request) => {
        if (request.name === point) return fail();
        if (request.name === "user_transaction_categories") return { data: customCategories, error: null };
        if (request.kind === "rpc") return { data: null, error: null };
        return { data: [], error: null };
      });
      const label = `${point ?? "everything"} ${mode}`;
      const choicesModule = await loadModule("shared/category-choices.ts", { env });
      await choicesModule.exports.recordUserCategoryChoice(
        recorderParams(db.createClient(), {
          category: SECRET.category,
          previousCategory: SECRET.otherCategory,
          merchant: SECRET.merchant,
          description: SECRET.description,
        }),
      );
      const scheduled = choicesModule.exports.scheduleCategoryCorrectionRecording({
        supabase: db.createClient(),
        isAuthenticatedUser: true,
        isAssistantRequest: false,
        userId: SESSION_USER,
        expenseId: EXPENSE,
        requestedCategory: SECRET.category,
        previousCategory: SECRET.otherCategory,
        updatedExpense: {
          category: SECRET.category,
          type: "expense",
          merchant: SECRET.merchant,
          raw_text: SECRET.description,
          amount_cents: SECRET.amountCents,
        },
      });
      assert.ok(scheduled, "recording is on, so the correction is scheduled");
      await scheduled;
      assertNoContent(choicesModule.logs, `category-choices: ${label}`);

      const manual = await loadModule("shared/manual-category-choice.ts", { env });
      const task = manual.exports.scheduleManualCategoryChoiceRecording({
        supabase: db.createClient(),
        categorySource: "user",
        isAuthenticatedUser: true,
        isAssistantRequest: false,
        userId: SESSION_USER,
        transactionType: "expense",
        savedTransaction: {
          id: EXPENSE,
          category: SECRET.category,
          merchant: SECRET.merchant,
          raw_text: SECRET.description,
          amount_cents: SECRET.amountCents,
        },
      });
      assert.ok(task);
      await task;
      assertNoContent(manual.logs, `manual-category-choice: ${label}`);
      lines += choicesModule.logs.length + manual.logs.length;
      // A failure is logged (so the check above has something to check).
      if (point && mode !== "returns nothing" && !(point === "record_user_category_choice" && mode === "returns rows of the wrong shape"))
        assert.ok(choicesModule.logs.length >= 2, `${label}: logged`);
      else if (!point) assert.deepEqual(choicesModule.logs, []);
    }
  }
  assert.ok(lines > 20, `${lines} log lines were checked`);
});

test("shared/category-resolver.ts logs no transaction content, on success or failure", async () => {
  const resolver = await loadModule("shared/category-resolver.ts", { env: { CATEGORY_RESOLVER_MODE: "flag" } });
  const allowed = new Set([SECRET.category, SECRET.otherCategory, "other"]);
  const preference = {
    id: "pref-1",
    anchor_kind: "merchant",
    anchor_key: "anchor",
    merchant_id: null,
    category_name: SECRET.category,
    label: SECRET.label,
  };
  const evidence = {
    category_name: SECRET.otherCategory,
    merchant: SECRET.merchant,
    raw_text: SECRET.description,
    amount_cents: SECRET.amountCents,
    currency: "JPY",
    date: "2026-11-01",
  };
  const points = ["user_classification_preferences", "match_user_category_choices", "is_feature_enabled"];
  let lines = 0;
  let outcomes = 0;
  for (const point of [null, ...points]) {
    for (const [mode, fail] of point ? Object.entries(FAILURES) : [["succeeds", null]]) {
      for (const withPreference of [false, true]) {
        const db = scriptedSupabase((request) => {
          if (request.name === point) return fail();
          if (request.name === "is_feature_enabled") return { data: true, error: null };
          if (request.name === "user_classification_preferences")
            return { data: withPreference ? [{ ...preference, anchor_key: request.filters.find(([m]) => m === "in")?.[2]?.[0] }] : [], error: null };
          if (request.name === "match_user_category_choices") return { data: [evidence], error: null };
          return { data: request.single ? null : [], error: null };
        });
        const before = resolver.logs.length;
        const client = db.createClient();
        const enabled = await resolver.exports.isCategoryResolverEnabledFor({ supabase: client, userId: SESSION_USER });
        assert.equal(enabled, !(point === "is_feature_enabled"));
        const resolution = await resolver.exports.resolveTransactionCategory({
          supabase: client,
          userId: SESSION_USER,
          householdId: null,
          transactionType: "expense",
          allowed,
          transaction: {
            merchant: SECRET.merchant,
            description: SECRET.description,
            amount: SECRET.amount,
            currency: "JPY",
            date: "2026-11-01",
          },
          hint: { category: SECRET.otherCategory, verified: false },
          classify: async () => ({ category: SECRET.otherCategory, reviewed: true }),
        });
        outcomes++;
        assert.ok(allowed.has(resolution.category));
        // The safe-to-log block really is safe to log.
        assertNoContent([{ text: JSON.stringify(resolution.log) }], "resolution.log");
        const produced = resolver.logs.slice(before);
        assertNoContent(produced, `category-resolver: ${point ?? "everything"} ${mode}`);
        lines += produced.length;
      }
    }
  }
  assert.equal(outcomes, 32);
  assert.ok(lines >= 20, `${lines} log lines were checked`);
});

const PREFERENCE_ID = "44444444-4444-4444-8444-444444444444";
const NEW_ACTIONS = {
  set_preference: { expenseId: EXPENSE, category: SECRET.category },
  list_preferences: { householdId: home.replace(/0000000000b1$/, "0000000000b1") },
  update_preference: { preferenceId: PREFERENCE_ID, category: SECRET.otherCategory },
  delete_preference: { preferenceId: PREFERENCE_ID },
  delete_remembered_description: { transactionType: "expense", matchKey: SECRET.description },
  save_rule: { transactionType: "expense", fromCategory: SECRET.category, toCategory: SECRET.otherCategory },
  delete_rule: { transactionType: "expense", fromCategory: SECRET.category },
  activate_rule: { transactionType: "expense", fromCategory: SECRET.category },
};

async function runAction(action, body, failAt) {
  let step = 0;
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: SESSION_USER } }, error: null };
    step++;
    if (failAt && failAt.step === step) return failAt.fail();
    const one = (row) => ({ data: request.single ? row : [row], error: null });
    if (request.name === "expenses")
      return one({ user_id: SESSION_USER, household_id: null, type: "expense", merchant: SECRET.merchant, raw_text: SECRET.description });
    if (request.name === "household_members") return one({ user_id: SESSION_USER });
    if (request.name === "user_transaction_categories") return { data: customCategories, error: null };
    if (request.name === "user_hidden_transaction_categories")
      return { data: request.single ? null : [], error: null };
    const preference = {
      id: PREFERENCE_ID,
      household_id: null,
      transaction_type: "expense",
      anchor_kind: "merchant",
      anchor_key: "anchor",
      label: SECRET.label,
      category_name: SECRET.category,
      updated_at: "2026-12-01T00:00:00Z",
    };
    if (request.name === "user_classification_preferences" || request.name === "set_user_classification_preference")
      return one(preference);
    if (request.name === "user_category_preferences")
      return {
        data: [{ transaction_type: "expense", match_key: SECRET.description, category_name: SECRET.category, is_user_confirmed: true }],
        error: null,
      };
    if (request.name === "user_category_remaps")
      return one({ to_category_name: SECRET.otherCategory, from_category_name: SECRET.category, held: true });
    return { data: request.single ? null : [], error: null };
  });
  const f = await loadModule("manage-user-categories/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const result = await f.send({ action, ...body }, { Authorization: "Bearer session-token" });
  return { ...f, db, result, steps: step };
}

test("the new manage-user-categories actions log nothing on success", async () => {
  for (const [action, body] of Object.entries(NEW_ACTIONS)) {
    const f = await runAction(action, body);
    assert.equal(f.result.status, 200, `${action}: ${JSON.stringify(f.result.body)}`);
    assert.equal(f.result.body.success, true);
    assert.deepEqual(f.logs.map((entry) => entry.text), [], action);
  }
});

/** Every database step of every new action, failed in every way. */
async function eachActionFailure(visit) {
  for (const [action, body] of Object.entries(NEW_ACTIONS)) {
    const { steps } = await runAction(action, body);
    assert.ok(steps >= 1, action);
    for (let step = 1; step <= steps; step++)
      for (const [mode, fail] of Object.entries(FAILURES)) {
        const f = await runAction(action, body, { step, fail });
        await visit(f, `${action} step ${step} (${describeTrip(f.db.requests[step])}) ${mode}`);
      }
  }
}

test("a failing step of a new manage-user-categories action never leaves the request hanging or unanswered", async () => {
  let failures = 0;
  await eachActionFailure(async (f, label) => {
    assert.ok([200, 400, 403, 404, 500].includes(f.result.status), `${label}: ${f.result.status}`);
    if (f.result.status === 500) failures++;
    // A refusal or failure names a step and a code, never the row. (A step
    // that still succeeds answers the owner with their own rows, as it should.)
    if (f.result.status !== 200)
      assertNoContent([{ text: JSON.stringify(f.result.body) }], `response of ${label}`);
    else assert.equal(f.result.body.success, true, label);
  });
  assert.ok(failures >= 30, `${failures} failures answered 500`);
});

test(
  "the new manage-user-categories actions log no transaction content when a step fails",
  async () => {
    await eachActionFailure(async (f, label) => assertNoContent(f.logs, label));
  },
);

test("every other failing step of the new actions logs a step name and a database code only", async () => {
  let checked = 0;
  await eachActionFailure(async (f, label) => {
    // The one known exception is covered by the todo test above.
    if (label.startsWith("list_preferences") && label.includes("select user_category_preferences")) return;
    assertNoContent(f.logs, label);
    checked += f.logs.length;
  });
  assert.ok(checked >= 30, `${checked} log lines were checked`);
});

// ── Retention boundaries ────────────────────────────────────────────────────

/** `count` live transactions with a recorded choice each, one second apart. */
async function seedChoices(db, { user = alice, household = null, count, startAt = "2026-06-01T00:00:00Z" }) {
  await db.query(
    `with rows as (
       insert into public.expenses (user_id, household_id, category)
       select $1, $2, 'groceries' from generate_series(1, $3) returning id
     ), numbered as (select id, row_number() over () as n from rows)
     insert into public.user_category_choices
       (user_id, expense_id, household_id, transaction_type, category_name, source, chosen_at)
     select $1, id, $2, 'expense', 'groceries', 'correction', $4::timestamptz + n * interval '1 second'
     from numbered`,
    [user, household, count, startAt],
  );
}
const countChoices = async (db, user, household) =>
  Number(
    (
      await db.query(
        `select count(*) as n from public.user_category_choices
         where user_id = $1 and household_id is not distinct from $2`,
        [user, household],
      )
    ).rows[0].n,
  );
const newExpense = async (db, user = alice, household = null) =>
  (
    await db.query(
      "insert into public.expenses (user_id, household_id, category) values ($1, $2, 'groceries') returning id",
      [user, household],
    )
  ).rows[0].id;

test("the 1000-row cap: 999 and 1000 rows are all kept, the 1001st drops exactly the oldest", async () => {
  const db = await database();
  try {
    await seedChoices(db, { count: 998 });
    await record(db, alice, await newExpense(db), "groceries");
    assert.equal(await countChoices(db, alice, null), 999);
    await record(db, alice, await newExpense(db), "groceries");
    assert.equal(await countChoices(db, alice, null), 1000, "exactly at the cap nothing is removed");
    const oldest = (
      await db.query("select id from public.user_category_choices order by chosen_at, id limit 2")
    ).rows.map((row) => row.id);
    // Recording an existing choice again replaces it and removes nothing.
    const again = (await db.query("select expense_id from public.user_category_choices where id = $1", [oldest[1]])).rows[0];
    await record(db, alice, again.expense_id, "groceries");
    assert.equal(await countChoices(db, alice, null), 1000);
    // One more transaction: the single oldest row goes, nothing else.
    await record(db, alice, await newExpense(db), "groceries");
    assert.equal(await countChoices(db, alice, null), 1000);
    const present = async (id) =>
      (await db.query("select 1 from public.user_category_choices where id = $1", [id])).rows.length === 1;
    assert.equal(await present(oldest[0]), false, "the oldest row was removed");
    assert.equal(await present(oldest[1]), true, "the re-recorded row is now among the newest");
  } finally {
    await db.close();
  }
});

test("the cap is per user per space: other spaces and other users are not counted or trimmed", async () => {
  const db = await database();
  try {
    await seedChoices(db, { count: 1000 });
    await seedChoices(db, { household: home, count: 1000 });
    await seedChoices(db, { household: cabin, count: 3 });
    await seedChoices(db, { user: bob, household: home, count: 1000 });
    await seedChoices(db, { user: bob, count: 5 });
    // Alice records one more in the household.
    await record(db, alice, await newExpense(db, alice, home), "groceries");
    assert.equal(await countChoices(db, alice, home), 1000);
    assert.equal(await countChoices(db, alice, null), 1000);
    assert.equal(await countChoices(db, alice, cabin), 3);
    assert.equal(await countChoices(db, bob, home), 1000);
    assert.equal(await countChoices(db, bob, null), 5);
    // A space that somehow holds more than the cap is trimmed to it at the
    // user's next recording there, and only there.
    await seedChoices(db, { user: bob, household: home, count: 40, startAt: "2026-07-01T00:00:00Z" });
    assert.equal(await countChoices(db, bob, home), 1040);
    await record(db, bob, await newExpense(db, bob, home), "groceries");
    assert.equal(await countChoices(db, bob, home), 1000);
    assert.equal(await countChoices(db, alice, home), 1000);
  } finally {
    await db.close();
  }
});

test("the 24-month limit: a choice exactly 24 months old is kept, one older by a second is removed", async () => {
  const db = await database();
  try {
    await seedChoices(db, { count: 3 });
    const ids = (await db.query("select id from public.user_category_choices order by chosen_at")).rows.map((row) => row.id);
    const target = await newExpense(db);
    // now() is fixed inside a transaction, so the boundary is exact.
    await db.exec("begin");
    await db.query("update public.user_category_choices set chosen_at = now() - interval '24 months' where id = $1", [ids[0]]);
    await db.query(
      "update public.user_category_choices set chosen_at = now() - interval '24 months' - interval '1 second' where id = $1",
      [ids[1]],
    );
    await db.query(
      "update public.user_category_choices set chosen_at = now() - interval '24 months' + interval '1 second' where id = $1",
      [ids[2]],
    );
    await record(db, alice, target, "groceries");
    await db.exec("commit");
    const left = (await db.query("select id from public.user_category_choices")).rows.map((row) => row.id);
    assert.ok(left.includes(ids[0]), "exactly 24 months old: kept");
    assert.ok(!left.includes(ids[1]), "24 months and one second: removed");
    assert.ok(left.includes(ids[2]), "one second short of 24 months: kept");
    assert.equal(left.length, 3);
  } finally {
    await db.close();
  }
});

test("retention runs only when that user records in that space", async () => {
  const db = await database();
  try {
    const old = "2020-01-01T00:00:00Z";
    await seedChoices(db, { count: 2, startAt: old });
    await seedChoices(db, { household: home, count: 2, startAt: old });
    await seedChoices(db, { user: bob, household: home, count: 2, startAt: old });
    // Alice records in her personal space: only her personal rows are aged out.
    await record(db, alice, await newExpense(db), "groceries");
    assert.equal(await countChoices(db, alice, null), 1);
    assert.equal(await countChoices(db, alice, home), 2, "her rows in another space are untouched");
    assert.equal(await countChoices(db, bob, home), 2, "another member's rows are untouched");
    // A recording that stores nothing (the row holds another category) does
    // not run retention either.
    await record(db, bob, await newExpense(db, bob, home), "not what the row holds");
    assert.equal(await countChoices(db, bob, home), 2);
    await record(db, bob, await newExpense(db, bob, home), "groceries");
    assert.equal(await countChoices(db, bob, home), 1);
  } finally {
    await db.close();
  }
});

test("deleted-transaction cleanup: a soft-deleted transaction's evidence goes at the next recording in that space; a hard delete removes it at once", async () => {
  const db = await database();
  try {
    await seedChoices(db, { count: 3 });
    await seedChoices(db, { household: home, count: 2 });
    const [gone, restored, hard] = (
      await db.query("select expense_id from public.user_category_choices where household_id is null order by chosen_at")
    ).rows.map((row) => row.expense_id);
    const sharedGone = (
      await db.query("select expense_id from public.user_category_choices where household_id is not null limit 1")
    ).rows[0].expense_id;
    await db.query("update public.expenses set deleted_at = now() where id = any($1)", [[gone, restored, sharedGone]]);
    await db.query("delete from public.expenses where id = $1", [hard]);
    assert.equal(await countChoices(db, alice, null), 2, "the hard-deleted transaction's evidence is gone already");
    // A transaction restored before the next recording keeps its evidence.
    await db.query("update public.expenses set deleted_at = null where id = $1", [restored]);
    await record(db, alice, await newExpense(db), "groceries");
    const left = (
      await db.query("select expense_id from public.user_category_choices where household_id is null")
    ).rows.map((row) => row.expense_id);
    assert.ok(!left.includes(gone));
    assert.ok(left.includes(restored));
    assert.equal(left.length, 2);
    // The household space was not recorded in, so its deleted transaction's
    // evidence is still stored (it is never returned: the lookup joins live
    // transactions only).
    assert.equal(await countChoices(db, alice, home), 2);
    // Recording on a soft-deleted transaction stores nothing.
    await record(db, alice, sharedGone, "groceries");
    assert.equal(await countChoices(db, alice, home), 2);
    await record(db, alice, await newExpense(db, alice, home), "groceries");
    assert.equal(await countChoices(db, alice, home), 2);
    assert.equal(
      (await db.query("select 1 from public.user_category_choices where expense_id = $1", [sharedGone])).rows.length,
      0,
    );
  } finally {
    await db.close();
  }
});
