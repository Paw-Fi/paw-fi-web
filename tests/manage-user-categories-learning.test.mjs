import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { supabaseKeysModule } from "./support/supabase-keys-module.mjs";
import ts from "typescript";
import * as auth from "../supabase/functions/shared/auth.ts";
import * as categoryColors from "../supabase/functions/shared/category-colors.ts";
import * as userCategories from "../supabase/functions/shared/user-categories.ts";

// The real handler and the real shared category code run here. Only the
// network edges are replaced: the Supabase client is an in-memory database
// that applies every filter it is given, so a missing user filter shows up as
// another user's row being read or changed.
const source = readFileSync(
  new URL("../supabase/functions/manage-user-categories/index.ts", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const alice = "00000000-0000-0000-0000-0000000000a1";
const bob = "00000000-0000-0000-0000-0000000000a2";
const household = "00000000-0000-0000-0000-0000000000b1";
const otherHousehold = "00000000-0000-0000-0000-0000000000b2";
const uuid = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function memoryDatabase(tables, { rpc = {}, failures = {} } = {}) {
  const operations = [];
  let generated = 9000;
  const columnsOf = (row, columns) =>
    !columns || columns === "*"
      ? { ...row }
      : Object.fromEntries(columns.split(",").map((name) => [name.trim(), row[name.trim()] ?? null]));

  function from(table) {
    const rows = () => (tables[table] ??= []);
    const state = { op: "select", filters: [], orders: [], columns: "*", returning: false };
    const matches = (row) =>
      state.filters.every(([kind, column, value]) =>
        kind === "in" ? value.includes(row[column]) : (row[column] ?? null) === value,
      );
    const run = () => {
      operations.push({ table, op: state.op, filters: copy(state.filters), values: copy(state.values) });
      const failure = failures[`${table}.${state.op}`];
      if (failure) return { data: null, error: failure };

      let affected = [];
      if (state.op === "select") {
        affected = rows().filter(matches);
        for (const [column, ascending] of [...state.orders].reverse())
          affected = [...affected].sort(
            (a, b) => (a[column] < b[column] ? -1 : a[column] > b[column] ? 1 : 0) * (ascending ? 1 : -1),
          );
        if (state.range) affected = affected.slice(state.range[0], state.range[1] + 1);
        if (state.limit != null) affected = affected.slice(0, state.limit);
      } else if (state.op === "update") {
        tables[table] = rows().map((row) => {
          if (!matches(row)) return row;
          const next = { ...row, ...state.values };
          affected.push(next);
          return next;
        });
      } else if (state.op === "delete") {
        affected = rows().filter(matches);
        tables[table] = rows().filter((row) => !matches(row));
      } else if (state.op === "upsert") {
        const keys = state.onConflict.split(",").map((name) => name.trim());
        for (const value of [].concat(state.values)) {
          const index = rows().findIndex((row) => keys.every((name) => row[name] === value[name]));
          const next = index < 0 ? { id: uuid(++generated), ...value } : { ...rows()[index], ...value };
          if (index < 0) rows().push(next);
          else rows()[index] = next;
          affected.push(next);
        }
      }
      if (state.op !== "select" && !state.returning) return { data: null, error: null };
      const data = affected.map((row) => columnsOf(row, state.columns));
      if (!state.single) return { data, error: null };
      return data.length > 1
        ? { data: null, error: { code: "PGRST116" } }
        : { data: data[0] ?? null, error: null };
    };
    const builder = {
      select(columns) {
        state.columns = columns ?? "*";
        if (state.op !== "select") state.returning = true;
        return builder;
      },
      update: (values) => ((state.op = "update"), (state.values = copy(values)), builder),
      delete: () => ((state.op = "delete"), builder),
      upsert: (values, options) => (
        (state.op = "upsert"), (state.values = copy(values)), (state.onConflict = options.onConflict), builder
      ),
      eq: (column, value) => (state.filters.push(["eq", column, value]), builder),
      is: (column, value) => (state.filters.push(["is", column, value]), builder),
      in: (column, values) => (state.filters.push(["in", column, copy(values)]), builder),
      order: (column, options) => (state.orders.push([column, options?.ascending !== false]), builder),
      limit: (count) => ((state.limit = count), builder),
      range: (start, end) => ((state.range = [start, end]), builder),
      maybeSingle: () => ((state.single = true), builder),
      then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
    };
    return builder;
  }

  return {
    operations,
    client: {
      // The session token names the signed-in user, as a verified JWT would.
      auth: {
        getUser: async (token) =>
          token.startsWith("session:")
            ? { data: { user: { id: token.slice(8) } }, error: null }
            : { data: { user: null }, error: { message: "invalid" } },
      },
      from,
      rpc: async (name, args) => {
        operations.push({ table: name, op: "rpc", values: copy(args) });
        return rpc[name] ? rpc[name](copy(args), tables) : { data: null, error: null };
      },
    },
  };
}

function harness(seed = {}, options = {}) {
  const tables = copy(seed);
  const database = memoryDatabase(tables, options);
  const logs = [];
  const clients = [];
  const reports = [];
  let handler;
  const deno = { serve: (callback) => (handler = callback), env: { get: () => "test-config" } };
  runInNewContext(compiled, {
    exports: {},
    Request,
    Response,
    console: { log() {}, warn() {}, error: (...values) => logs.push(values.map(String).join(" ")) },
    require: (specifier) => {
      if (specifier.startsWith("https://esm.sh/@supabase/"))
        return { createClient: (url, key, config) => (clients.push(copy(config)), database.client) };
      if (specifier === "../shared/cors.ts") return { corsHeaders: {}, withCors: (wrapped) => wrapped };
      if (specifier === "../shared/auth.ts") return auth;
      if (specifier === "../shared/supabase-keys.ts") return supabaseKeysModule(deno);
      if (specifier === "../shared/category-colors.ts") return categoryColors;
      if (specifier === "../shared/user-categories.ts") return userCategories;
      if (specifier === "../shared/edge-error-alert.ts")
        return { reportEdgeFunctionError: async (input) => (reports.push(input), true) };
      throw new Error(`Unexpected import ${specifier}`);
    },
    Deno: deno,
  });
  return {
    tables,
    logs,
    clients,
    reports,
    operations: database.operations,
    rpcCalls: () => database.operations.filter((entry) => entry.op === "rpc"),
    async call(user, body, { method = "POST", raw } = {}) {
      const response = await handler(
        new Request("https://example.test/manage-user-categories", {
          method,
          headers: user ? { Authorization: `Bearer session:${user}` } : {},
          ...(method === "POST" ? { body: raw ?? JSON.stringify(body) } : {}),
        }),
      );
      return { status: response.status, body: await response.json() };
    },
  };
}

const expenseRow = (fields) => ({
  id: uuid(1),
  user_id: alice,
  household_id: null,
  type: "expense",
  category: "groceries",
  merchant: "  佐藤商店　本店 ",
  raw_text: "Juweria Ayesha – UPI Ref 484837320590",
  deleted_at: null,
  ...fields,
});
const preferenceRow = (id, fields) => ({
  id: uuid(id),
  user_id: alice,
  household_id: null,
  transaction_type: "expense",
  anchor_kind: "merchant",
  anchor_key: `anchor ${id}`,
  merchant_id: null,
  label: `Label ${id}`,
  category_name: "groceries",
  created_at: "2026-11-01T00:00:00Z",
  updated_at: `2026-11-${String(id).padStart(2, "0")}T00:00:00Z`,
  ...fields,
});
const ruleRow = (id, fields) => ({
  id: uuid(id),
  user_id: alice,
  transaction_type: "expense",
  from_category_name: "shopping",
  to_category_name: "groceries",
  use_count: 3,
  held: false,
  ...fields,
});
const rememberedRow = (id, fields) => ({
  id: uuid(id),
  user_id: alice,
  transaction_type: "expense",
  match_key: `key ${id}`,
  category_name: "groceries",
  is_user_confirmed: true,
  ...fields,
});
const members = [
  { household_id: household, user_id: alice },
  { household_id: household, user_id: bob },
  { household_id: otherHousehold, user_id: bob },
];

/** Tables whose rows belong to one user: every access must name the session user. */
const userOwnedTables = new Set([
  "user_classification_preferences",
  "user_category_preferences",
  "user_category_remaps",
  "user_transaction_categories",
  "user_hidden_transaction_categories",
]);
function assertScopedToSession(fixture, user) {
  for (const entry of fixture.operations) {
    if (entry.op === "rpc") {
      assert.equal(entry.values.p_user_id, user, entry.table);
    } else if (userOwnedTables.has(entry.table)) {
      const scoped =
        entry.op === "upsert"
          ? [].concat(entry.values).every((row) => row.user_id === user)
          : entry.filters.some(([kind, column, value]) => kind === "eq" && column === "user_id" && value === user);
      assert.ok(scoped, `${entry.table} ${entry.op} must be limited to the session user`);
    }
  }
}

const savedPreference = (args, fields = {}) => ({
  data: {
    id: uuid(77),
    user_id: args.p_user_id,
    household_id: null,
    transaction_type: "expense",
    anchor_kind: "merchant",
    anchor_key: args.p_merchant_key,
    merchant_id: null,
    label: "佐藤商店　本店",
    category_name: args.p_category,
    created_at: "2026-12-09T00:00:00Z",
    updated_at: "2026-12-09T00:00:00Z",
    ...fields,
  },
  error: null,
});

test("the service client names itself the way the legacy-rule trigger expects", async () => {
  const fixture = harness();
  await fixture.call(alice, { action: "list_preferences" });
  assert.equal(fixture.clients[0].global.headers["X-Client-Info"], "moneko-manage-user-categories");
});

test("requests without a valid session or a supported action are refused", async () => {
  const fixture = harness();
  assert.equal((await fixture.call(null, { action: "list_preferences" })).status, 401);
  assert.equal((await fixture.call(alice, {}, { method: "GET" })).status, 405);
  assert.equal((await fixture.call(alice, null, { raw: "{" })).status, 400);
  assert.deepEqual(await fixture.call(alice, { action: "set_preferences" }), {
    status: 400,
    body: { success: false, error: "Unsupported action" },
  });
  assert.deepEqual(fixture.operations, []);
});

test("set_preference derives user, keys and space on the server", async () => {
  const fixture = harness(
    { expenses: [expenseRow()] },
    { rpc: { set_user_classification_preference: (args) => savedPreference(args) } },
  );
  const response = await fixture.call(alice, {
    action: "set_preference",
    expenseId: uuid(1),
    category: " Groceries ",
    // None of these may be trusted.
    userId: bob,
    user_id: bob,
    householdId: otherHousehold,
    merchantKey: "injected",
    descriptionKey: "injected",
    anchorKey: "injected",
  });
  assert.deepEqual(response, {
    status: 200,
    body: {
      success: true,
      preference: {
        id: uuid(77),
        householdId: null,
        transactionType: "expense",
        anchorKind: "merchant",
        anchorKey: "佐藤商店 本店",
        label: "佐藤商店　本店",
        category: "groceries",
        updatedAt: "2026-12-09T00:00:00Z",
      },
    },
  });
  assert.deepEqual(fixture.rpcCalls(), [{
    table: "set_user_classification_preference",
    op: "rpc",
    values: {
      p_user_id: alice,
      p_expense_id: uuid(1),
      p_category: "groceries",
      p_merchant_key: "佐藤商店 本店",
      p_description_key: "juweria ayesha upi ref 484837320590",
    },
  }]);
  assertScopedToSession(fixture, alice);
});

test("set_preference reports no preference when the database stores none", async () => {
  for (const data of [null, { id: null, user_id: null, category_name: null }, []]) {
    const fixture = harness(
      { expenses: [expenseRow({ merchant: null, raw_text: "" })] },
      { rpc: { set_user_classification_preference: () => ({ data, error: null }) } },
    );
    assert.deepEqual(
      await fixture.call(alice, { action: "set_preference", expenseId: uuid(1), category: "groceries" }),
      { status: 200, body: { success: true, preference: null } },
    );
    assert.deepEqual(fixture.rpcCalls()[0].values.p_merchant_key, null);
    assert.deepEqual(fixture.rpcCalls()[0].values.p_description_key, null);
  }
});

test("set_preference accepts only a category in the user's list for the transaction type", async () => {
  const custom = [
    { user_id: alice, name: "家族の食費", transaction_type: "expense" },
    { user_id: alice, name: "副業", transaction_type: "income" },
    { user_id: bob, name: "bob only", transaction_type: "expense" },
  ];
  const hidden = [
    { user_id: alice, category_name: "restaurants", transaction_type: "expense" },
    { user_id: bob, category_name: "groceries", transaction_type: "expense" },
  ];
  const cases = [
    // [transaction type, category, accepted?]
    ["expense", "groceries", true],
    ["expense", "家族の食費", true],
    ["expense", "restaurants", false], // a built-in category this user has hidden
    ["expense", "coffee & tea", true],
    ["expense", "salary", false], // an income category
    ["expense", "副業", false], // this user's custom category of the other type
    ["expense", "bob only", false], // another user's custom category
    ["expense", "made up label", false],
    ["INCOME", "salary", true],
    ["income", "副業", true],
    ["income", "groceries", false],
  ];
  for (const [type, category, accepted] of cases) {
    const fixture = harness(
      {
        expenses: [expenseRow({ type, category })],
        user_transaction_categories: custom,
        user_hidden_transaction_categories: hidden,
      },
      { rpc: { set_user_classification_preference: (args) => savedPreference(args) } },
    );
    const response = await fixture.call(alice, { action: "set_preference", expenseId: uuid(1), category });
    const label = `${category} on ${type}`;
    assert.equal(response.status, accepted ? 200 : 400, label);
    assert.equal(fixture.rpcCalls().length, accepted ? 1 : 0, label);
    if (!accepted) assert.deepEqual(response.body, { success: false, error: "Invalid category" }, label);
    assertScopedToSession(fixture, alice);
  }
});

test("set_preference answers a transaction the user may not act on like a missing one", async () => {
  const cases = [
    ["another user's personal transaction", expenseRow({ user_id: bob })],
    ["a transaction in a space the user is not in", expenseRow({ user_id: bob, household_id: otherHousehold })],
    ["a deleted transaction", expenseRow({ deleted_at: "2026-11-02T00:00:00Z" })],
    ["a missing transaction", expenseRow({ id: uuid(2) })],
  ];
  for (const [label, row] of cases) {
    const fixture = harness(
      { expenses: [row], household_members: members },
      { rpc: { set_user_classification_preference: (args) => savedPreference(args) } },
    );
    // Even an invalid category gets the same answer, so the reply says
    // nothing about a transaction the user cannot see.
    for (const category of ["groceries", "salary", "made up label"])
      assert.deepEqual(
        await fixture.call(alice, { action: "set_preference", expenseId: uuid(1), category }),
        { status: 200, body: { success: true, preference: null } },
        label,
      );
    assert.deepEqual(fixture.rpcCalls(), [], label);
  }

  // A member of the transaction's space may set their own preference there.
  const fixture = harness(
    { expenses: [expenseRow({ user_id: bob, household_id: household })], household_members: members },
    { rpc: { set_user_classification_preference: (args) => savedPreference(args, { household_id: household }) } },
  );
  const response = await fixture.call(alice, { action: "set_preference", expenseId: uuid(1), category: "groceries" });
  assert.equal(response.body.preference.householdId, household);
  assert.equal(fixture.rpcCalls()[0].values.p_user_id, alice);
});

test("set_preference rejects malformed input and never logs transaction content", async () => {
  const fixture = harness(
    { expenses: [expenseRow()] },
    {
      rpc: {
        set_user_classification_preference: () => ({
          data: null,
          error: { code: "XX000", message: "failed near 佐藤商店", details: "Juweria Ayesha" },
        }),
      },
    },
  );
  for (const body of [
    { expenseId: "not-a-uuid", category: "groceries" },
    { expenseId: `${uuid(1)}'--`, category: "groceries" },
    { expenseId: uuid(1) },
    { expenseId: uuid(1), category: "" },
    { expenseId: uuid(1), category: 7 },
    { expenseId: uuid(1), category: "gro`ceries" },
    { expenseId: uuid(1), category: "x".repeat(97) },
    { category: "groceries" },
  ])
    assert.deepEqual(
      await fixture.call(alice, { action: "set_preference", ...body }),
      { status: 400, body: { success: false, error: "Invalid input" } },
      JSON.stringify(body),
    );
  assert.deepEqual(fixture.operations, []);

  const failed = await fixture.call(alice, { action: "set_preference", expenseId: uuid(1), category: "groceries" });
  assert.deepEqual(failed, {
    status: 500,
    body: { success: false, error: "Error: preference save failed (XX000)" },
  });
  assert.deepEqual(fixture.logs, ["[manage-user-categories] error Error: preference save failed (XX000)"]);
});

test("list_preferences returns the user's own preferences for one space only", async () => {
  const seed = {
    household_members: members,
    user_classification_preferences: [
      preferenceRow(1, {}),
      preferenceRow(2, { anchor_kind: "description", transaction_type: "income", category_name: "salary" }),
      preferenceRow(3, { household_id: household, category_name: "coffee" }),
      preferenceRow(4, { user_id: bob }),
      preferenceRow(5, { user_id: bob, household_id: household }),
      preferenceRow(6, { user_id: bob, household_id: otherHousehold }),
    ],
    user_category_preferences: [
      rememberedRow(1, { match_key: "牛乳と卵" }),
      rememberedRow(2, { is_user_confirmed: false }),
      rememberedRow(3, { user_id: bob }),
      rememberedRow(4, { transaction_type: "income", match_key: "acme payroll", category_name: "salary" }),
    ],
  };
  const remembered = [
    { transactionType: "income", matchKey: "acme payroll", category: "salary" },
    { transactionType: "expense", matchKey: "牛乳と卵", category: "groceries" },
  ];
  const fixture = harness(seed);

  for (const body of [{}, { householdId: null }]) {
    const personal = await fixture.call(alice, { action: "list_preferences", ...body, userId: bob });
    assert.deepEqual(personal, {
      status: 200,
      body: {
        success: true,
        preferences: [
          { id: uuid(2), householdId: null, transactionType: "income", anchorKind: "description", anchorKey: "anchor 2", label: "Label 2", category: "salary", updatedAt: "2026-11-02T00:00:00Z" },
          { id: uuid(1), householdId: null, transactionType: "expense", anchorKind: "merchant", anchorKey: "anchor 1", label: "Label 1", category: "groceries", updatedAt: "2026-11-01T00:00:00Z" },
        ],
        rememberedDescriptions: remembered,
      },
    });
  }

  const shared = await fixture.call(alice, { action: "list_preferences", householdId: household });
  assert.deepEqual(shared.body.preferences.map((row) => [row.id, row.householdId]), [[uuid(3), household]]);
  assert.deepEqual(shared.body.rememberedDescriptions, remembered);

  // A space the user does not belong to is refused, not answered as empty.
  assert.deepEqual(await fixture.call(alice, { action: "list_preferences", householdId: otherHousehold }), {
    status: 403,
    body: { success: false, error: "Space is unavailable" },
  });
  for (const householdId of ["", "all", 5, `${household} or 1=1`])
    assert.equal((await fixture.call(alice, { action: "list_preferences", householdId })).status, 400);
  assertScopedToSession(fixture, alice);
});

test("update_preference changes only the session user's own preference", async () => {
  const seed = {
    user_classification_preferences: [
      preferenceRow(1, {}),
      preferenceRow(2, { transaction_type: "income", category_name: "salary" }),
      preferenceRow(4, { user_id: bob }),
    ],
    user_hidden_transaction_categories: [
      { user_id: alice, category_name: "coffee & tea", transaction_type: "expense" },
    ],
  };
  const fixture = harness(seed);
  const updated = await fixture.call(alice, { action: "update_preference", preferenceId: uuid(1), category: " Restaurants " });
  assert.equal(updated.status, 200);
  assert.deepEqual(
    { ...updated.body.preference, updatedAt: null },
    { id: uuid(1), householdId: null, transactionType: "expense", anchorKind: "merchant", anchorKey: "anchor 1", label: "Label 1", category: "restaurants", updatedAt: null },
  );
  assert.notEqual(updated.body.preference.updatedAt, "2026-11-01T00:00:00Z");

  // The category must be allowed for the preference's own transaction type.
  for (const [preferenceId, category] of [[uuid(1), "salary"], [uuid(1), "coffee & tea"], [uuid(2), "groceries"], [uuid(1), "made up"]])
    assert.deepEqual(await fixture.call(alice, { action: "update_preference", preferenceId, category }), {
      status: 400,
      body: { success: false, error: "Invalid category" },
    });
  // Another user's preference does not exist as far as this user can tell.
  for (const preferenceId of [uuid(4), uuid(99)])
    assert.deepEqual(await fixture.call(alice, { action: "update_preference", preferenceId, category: "restaurants" }), {
      status: 404,
      body: { success: false, error: "Preference not found" },
    });
  for (const body of [{ preferenceId: "4", category: "restaurants" }, { preferenceId: uuid(1) }, { category: "restaurants" }])
    assert.equal((await fixture.call(alice, { action: "update_preference", ...body })).status, 400);

  assert.deepEqual(
    fixture.tables.user_classification_preferences.map((row) => [row.id, row.user_id, row.category_name]),
    [[uuid(1), alice, "restaurants"], [uuid(2), alice, "salary"], [uuid(4), bob, "groceries"]],
  );
  assert.deepEqual(fixture.tables.user_classification_preferences[2], seed.user_classification_preferences[2]);
  assertScopedToSession(fixture, alice);
});

test("delete_preference removes only the session user's own preference", async () => {
  const seed = {
    user_classification_preferences: [preferenceRow(1, {}), preferenceRow(3, { household_id: household }), preferenceRow(4, { user_id: bob })],
  };
  const fixture = harness(seed);
  for (const preferenceId of [uuid(1), uuid(1), uuid(4), uuid(99)])
    assert.deepEqual(await fixture.call(alice, { action: "delete_preference", preferenceId, userId: bob }), {
      status: 200,
      body: { success: true },
    });
  assert.equal((await fixture.call(alice, { action: "delete_preference", preferenceId: "*" })).status, 400);
  assert.equal((await fixture.call(alice, { action: "delete_preference" })).status, 400);
  assert.deepEqual(fixture.tables.user_classification_preferences, [
    seed.user_classification_preferences[1],
    seed.user_classification_preferences[2],
  ]);
  assertScopedToSession(fixture, alice);
});

test("delete_remembered_description removes exactly one of the user's own entries", async () => {
  const seed = {
    user_category_preferences: [
      rememberedRow(1, { match_key: "牛乳と卵" }),
      rememberedRow(2, { match_key: "牛乳と卵", transaction_type: "income" }),
      rememberedRow(3, { match_key: "牛乳と卵", user_id: bob }),
      rememberedRow(4, { match_key: "مشتريات كارفور" }),
    ],
  };
  const fixture = harness(seed);
  for (let attempt = 0; attempt < 2; attempt++)
    assert.deepEqual(
      await fixture.call(alice, { action: "delete_remembered_description", transactionType: "Expense", matchKey: "牛乳と卵" }),
      { status: 200, body: { success: true } },
    );
  assert.deepEqual(fixture.tables.user_category_preferences, seed.user_category_preferences.slice(1));
  for (const body of [
    { transactionType: "transfer", matchKey: "牛乳と卵" },
    { transactionType: "expense" },
    { transactionType: "expense", matchKey: "" },
    { transactionType: "expense", matchKey: ["牛乳と卵"] },
    { transactionType: "expense", matchKey: "字".repeat(81) },
  ])
    assert.equal((await fixture.call(alice, { action: "delete_remembered_description", ...body })).status, 400);
  assert.deepEqual(fixture.tables.user_category_preferences, seed.user_category_preferences.slice(1));
  assertScopedToSession(fixture, alice);
});

test("save_rule stores an active rule for the session user after validating it", async () => {
  const seed = {
    user_category_remaps: [
      ruleRow(1, { held: true, to_category_name: "electronics" }),
      ruleRow(2, { user_id: bob, to_category_name: "gifts" }),
    ],
    user_hidden_transaction_categories: [
      { id: uuid(50), user_id: alice, category_name: "coffee", transaction_type: "expense" },
      { id: uuid(51), user_id: bob, category_name: "dining", transaction_type: "expense" },
      { id: uuid(52), user_id: alice, category_name: "bonus", transaction_type: "income" },
    ],
  };
  const fixture = harness(seed);
  // Replacing a held rule activates it with the new target and keeps its history.
  assert.deepEqual(
    await fixture.call(alice, { action: "save_rule", transactionType: "expense", fromCategory: " Shopping ", toCategory: "Dining", userId: bob, held: true }),
    { status: 200, body: { success: true, rule: { transactionType: "expense", fromCategory: "shopping", toCategory: "dining", held: false } } },
  );
  await fixture.call(alice, { action: "save_rule", transactionType: "income", fromCategory: "gift", toCategory: "家族" });
  // "bonus" is hidden for income only, so it is a valid expense target.
  await fixture.call(alice, { action: "save_rule", transactionType: "expense", fromCategory: "travel", toCategory: "bonus" });

  const invalid = [
    [{ transactionType: "expense", fromCategory: "dining", toCategory: "other" }, "Cannot remap to 'other'"],
    [{ transactionType: "expense", fromCategory: "dining", toCategory: " DINING" }, "Rule categories must be different"],
    [{ transactionType: "expense", fromCategory: "dining", toCategory: "coffee" }, "Cannot remap to a hidden category"],
    [{ transactionType: "income", fromCategory: "gift", toCategory: "bonus" }, "Cannot remap to a hidden category"],
    [{ transactionType: "transfer", fromCategory: "dining", toCategory: "rent" }, "Invalid input"],
    [{ transactionType: "expense", fromCategory: "dining" }, "Invalid input"],
    [{ transactionType: "expense", toCategory: "rent" }, "Invalid input"],
    [{ transactionType: "expense", fromCategory: "din`ing", toCategory: "rent" }, "Invalid input"],
    [{ transactionType: "expense", fromCategory: { name: "dining" }, toCategory: "rent" }, "Invalid input"],
  ];
  for (const [body, error] of invalid)
    assert.deepEqual(await fixture.call(alice, { action: "save_rule", ...body }), {
      status: 400,
      body: { success: false, error },
    });

  assert.deepEqual(
    fixture.tables.user_category_remaps.map((row) =>
      [row.user_id, row.transaction_type, row.from_category_name, row.to_category_name, row.held, row.use_count ?? null]),
    [
      [alice, "expense", "shopping", "dining", false, 3],
      [bob, "expense", "shopping", "gifts", false, 3],
      [alice, "income", "gift", "家族", false, null],
      [alice, "expense", "travel", "bonus", false, null],
    ],
  );
  assertScopedToSession(fixture, alice);
});

test("delete_rule and activate_rule act on the session user's own rule only", async () => {
  const seed = {
    user_category_remaps: [
      ruleRow(1, { held: true }),
      ruleRow(2, { user_id: bob, held: true }),
      ruleRow(3, { held: true, from_category_name: "dining", to_category_name: "coffee" }),
      ruleRow(4, { held: true, from_category_name: "travel", to_category_name: "other" }),
      ruleRow(5, { held: true, from_category_name: "gift", to_category_name: "gift" }),
      ruleRow(6, { held: true, from_category_name: "old  name", to_category_name: "rent" }),
    ],
    user_hidden_transaction_categories: [
      { id: uuid(50), user_id: alice, category_name: "coffee", transaction_type: "expense" },
    ],
  };
  const fixture = harness(seed);
  const held = () => fixture.tables.user_category_remaps.map((row) => `${row.id.slice(-1)}:${row.held}`);

  assert.deepEqual(
    await fixture.call(alice, { action: "activate_rule", transactionType: "expense", fromCategory: "Shopping", userId: bob }),
    { status: 200, body: { success: true, rule: { transactionType: "expense", fromCategory: "shopping", toCategory: "groceries", held: false } } },
  );
  // A held rule that would not pass today's checks stays held.
  for (const [fromCategory, error] of [
    ["dining", "Cannot remap to a hidden category"],
    ["travel", "Cannot remap to 'other'"],
    ["gift", "Rule categories must be different"],
  ])
    assert.deepEqual(await fixture.call(alice, { action: "activate_rule", transactionType: "expense", fromCategory }), {
      status: 400,
      body: { success: false, error },
    });
  assert.deepEqual(await fixture.call(alice, { action: "activate_rule", transactionType: "income", fromCategory: "shopping" }), {
    status: 404,
    body: { success: false, error: "Rule not found" },
  });
  assert.equal((await fixture.call(alice, { action: "activate_rule", transactionType: "expense" })).status, 400);
  assert.deepEqual(held(), ["1:false", "2:true", "3:true", "4:true", "5:true", "6:true"]);

  // A rule is addressed by its stored name, so one written by an older app
  // version with unusual spacing can still be removed.
  for (const fromCategory of ["shopping", "shopping", "old  name", "never existed"])
    assert.deepEqual(await fixture.call(alice, { action: "delete_rule", transactionType: "expense", fromCategory }), {
      status: 200,
      body: { success: true },
    });
  assert.equal((await fixture.call(alice, { action: "delete_rule", transactionType: "expense", fromCategory: "" })).status, 400);
  assert.equal((await fixture.call(alice, { action: "delete_rule", transactionType: "any", fromCategory: "dining" })).status, 400);
  assert.deepEqual(held(), ["2:true", "3:true", "4:true", "5:true"]);
  assert.deepEqual(fixture.tables.user_category_remaps[0], seed.user_category_remaps[1]);
  assertScopedToSession(fixture, alice);
});

const categorySeed = () => ({
  user_transaction_categories: [
    { id: uuid(60), user_id: alice, name: "coffee", transaction_type: "expense", color_argb: 4278190080, icon_key: "cup" },
    { id: uuid(61), user_id: bob, name: "coffee", transaction_type: "expense", color_argb: 1, icon_key: "tag" },
  ],
  expenses: [
    expenseRow({ id: uuid(1), category: "coffee" }),
    expenseRow({ id: uuid(2), category: "coffee", type: "income" }),
    expenseRow({ id: uuid(3), category: "coffee", user_id: bob }),
    expenseRow({ id: uuid(4), category: "coffee", deleted_at: "2026-11-02T00:00:00Z" }),
  ],
  user_category_preferences: [
    rememberedRow(1, { category_name: "coffee" }),
    rememberedRow(2, { category_name: "coffee", is_user_confirmed: false }),
    rememberedRow(3, { category_name: "coffee", transaction_type: "income" }),
    rememberedRow(4, { category_name: "groceries" }),
    rememberedRow(5, { category_name: "coffee", user_id: bob }),
  ],
  user_category_remaps: [
    ruleRow(1, { from_category_name: "dining", to_category_name: "coffee" }),
    ruleRow(2, { from_category_name: "coffee", to_category_name: "groceries" }),
    ruleRow(3, { from_category_name: "dining", to_category_name: "coffee", user_id: bob }),
  ],
  user_hidden_transaction_categories: [],
});

test("existing category actions keep their behaviour and response shape", async () => {
  const fixture = harness(categorySeed());
  const ok = { status: 200, body: { success: true } };
  assert.deepEqual(await fixture.call(alice, { action: "upsert", name: " Tea ", transactionType: "expense", iconKey: "leaf", colorArgb: 5 }), ok);
  assert.deepEqual(await fixture.call(alice, { action: "style", name: "tea", transactionType: "expense", iconKey: "cup", colorArgb: 6 }), ok);
  assert.deepEqual(await fixture.call(alice, { action: "hide", name: "tea", transactionType: "expense", hidden: true }), ok);
  assert.deepEqual(
    fixture.tables.user_hidden_transaction_categories.map((row) => [row.user_id, row.category_name, row.transaction_type]),
    [[alice, "tea", "expense"]],
  );
  assert.deepEqual(await fixture.call(alice, { action: "hide", name: "tea", transactionType: "expense", hidden: false }), ok);
  assert.deepEqual(fixture.tables.user_hidden_transaction_categories, []);
  const tea = fixture.tables.user_transaction_categories.find((row) => row.name === "tea");
  assert.deepEqual([tea.user_id, tea.transaction_type, tea.icon_key, tea.color_argb], [alice, "expense", "cup", 6]);
  for (const body of [
    { action: "upsert", name: "other", transactionType: "expense" },
    { action: "hide", name: "other", transactionType: "expense", hidden: true },
    { action: "style", name: "tea", transactionType: "expense" },
    { action: "delete", name: "other", transactionType: "expense" },
  ])
    assert.deepEqual(await fixture.call(alice, body), { status: 400, body: { success: false, error: "Invalid input" } });
  assert.deepEqual(await fixture.call(alice, { action: "rename", oldName: "missing", oldTransactionType: "expense", newName: "x", newTransactionType: "expense" }), {
    status: 404,
    body: { success: false, error: "Source category not found" },
  });
  assert.deepEqual(fixture.rpcCalls(), []);
});

test("rename carries the user's learning over to the new name", async () => {
  const fixture = harness(categorySeed());
  assert.deepEqual(
    await fixture.call(alice, { action: "rename", oldName: "Coffee", oldTransactionType: "expense", newName: " Cafés ", newTransactionType: "expense" }),
    { status: 200, body: { success: true } },
  );
  assert.deepEqual(fixture.rpcCalls(), [{
    table: "relabel_recurring_category_v1",
    op: "rpc",
    values: { p_user_id: alice, p_old_category: "coffee", p_new_category: "cafés", p_transaction_type: "expense" },
  }, {
    table: "rename_user_category_learning",
    op: "rpc",
    values: { p_user_id: alice, p_transaction_type: "expense", p_old: "coffee", p_new: "cafés" },
  }, {
    table: "remap_envelope_category_links_v1",
    op: "rpc",
    values: { p_user_id: alice, p_old_category: "coffee", p_new_category: "cafés" },
  }]);
  // Everything the action already did is unchanged.
  assert.deepEqual(fixture.tables.expenses.map((row) => row.category), ["cafés", "coffee", "coffee", "coffee"]);
  assert.deepEqual(fixture.tables.user_category_preferences.map((row) => row.category_name), ["cafés", "cafés", "coffee", "groceries", "coffee"]);
  assert.deepEqual(
    fixture.tables.user_category_remaps.map((row) => `${row.from_category_name}>${row.to_category_name}`),
    ["dining>cafés", "cafés>groceries", "dining>coffee"],
  );
  assert.deepEqual(
    fixture.tables.user_transaction_categories.map((row) => [row.user_id, row.name, row.icon_key]),
    [[bob, "coffee", "tag"], [alice, "cafés", "cup"]],
  );

  // Changing only the type has no learning to rename.
  const typeOnly = harness(categorySeed());
  await typeOnly.call(alice, { action: "rename", oldName: "coffee", oldTransactionType: "expense", newName: "coffee", newTransactionType: "income" });
  assert.deepEqual(typeOnly.rpcCalls(), []);
});

test("a failed learning rename fails the request and leaves it retryable", async () => {
  const fixture = harness(categorySeed(), {
    rpc: { rename_user_category_learning: () => ({ data: null, error: { code: "57014", message: "timeout near coffee" } }) },
  });
  assert.deepEqual(
    await fixture.call(alice, { action: "rename", oldName: "coffee", oldTransactionType: "expense", newName: "cafés", newTransactionType: "expense" }),
    { status: 500, body: { success: false, error: "Error: learning rename failed (57014)" } },
  );
  // The source category is still there, so the same request can run again.
  assert.ok(fixture.tables.user_transaction_categories.some((row) => row.user_id === alice && row.name === "coffee"));
});

test("delete removes what was remembered for the category instead of repointing it", async () => {
  const fixture = harness(categorySeed());
  assert.deepEqual(
    await fixture.call(alice, { action: "delete", name: "Coffee", transactionType: "expense", fallbackCategory: "dining" }),
    { status: 200, body: { success: true } },
  );
  // Only this user's remembered descriptions for this category and type go.
  // Nothing now claims the user chose the fallback for them.
  assert.deepEqual(
    fixture.tables.user_category_preferences.map((row) => [row.id, row.user_id, row.transaction_type, row.category_name]),
    [
      [uuid(3), alice, "income", "coffee"],
      [uuid(4), alice, "expense", "groceries"],
      [uuid(5), bob, "expense", "coffee"],
    ],
  );
  assert.deepEqual(fixture.rpcCalls(), [{
    table: "relabel_recurring_category_v1",
    op: "rpc",
    values: { p_user_id: alice, p_old_category: "coffee", p_new_category: "dining", p_transaction_type: "expense" },
  }, {
    table: "delete_user_category_learning",
    op: "rpc",
    values: { p_user_id: alice, p_transaction_type: "expense", p_name: "coffee" },
  }, {
    table: "remap_envelope_category_links_v1",
    op: "rpc",
    values: { p_user_id: alice, p_old_category: "coffee", p_new_category: "dining" },
  }]);
  assert.deepEqual(fixture.tables.expenses.map((row) => row.category), ["dining", "coffee", "coffee", "coffee"]);
  // The user's rule that pointed at the deleted category is removed, never
  // repointed at the fallback; another user's rule is untouched.
  assert.deepEqual(
    fixture.tables.user_category_remaps.map((row) => `${row.user_id === alice ? "alice" : "bob"}:${row.from_category_name}>${row.to_category_name}`),
    ["bob:dining>coffee"],
  );
  assert.deepEqual(fixture.tables.user_transaction_categories.map((row) => row.user_id), [bob]);
});

// Recurring templates and the terms their due slots keep are relabelled
// first (relabel_recurring_category_v1, migration 20261217141000).
test("a failed recurring relabel fails the request before any row changes; a missing function is tolerated", async () => {
  for (const body of [
    { action: "rename", oldName: "coffee", oldTransactionType: "expense", newName: "cafés", newTransactionType: "expense" },
    { action: "delete", name: "coffee", transactionType: "expense", fallbackCategory: "dining" },
  ]) {
    const failing = harness(categorySeed(), {
      rpc: { relabel_recurring_category_v1: () => ({ data: null, error: { code: "40001" } }) },
    });
    assert.deepEqual(await failing.call(alice, body), {
      status: 500,
      body: { success: false, error: "Error: recurring relabel failed (40001)" },
    });
    assert.deepEqual(failing.tables.expenses.map((row) => row.category), ["coffee", "coffee", "coffee", "coffee"]);
    const older = harness(categorySeed(), {
      rpc: { relabel_recurring_category_v1: () => ({ data: null, error: { code: "PGRST202" } }) },
    });
    assert.equal((await older.call(alice, body)).status, 200);
  }
});

test("a failed learning cleanup fails the delete and leaves it retryable", async () => {
  for (const [options, error] of [
    [{ rpc: { delete_user_category_learning: () => ({ data: null, error: { code: "40001" } }) } }, "Error: learning delete failed (40001)"],
    [{ failures: { "user_category_preferences.delete": { code: "57014" } } }, "Error: remembered description delete failed (57014)"],
  ]) {
    const fixture = harness(categorySeed(), options);
    assert.deepEqual(await fixture.call(alice, { action: "delete", name: "coffee", transactionType: "expense" }), {
      status: 500,
      body: { success: false, error },
    });
    assert.ok(fixture.tables.user_transaction_categories.some((row) => row.user_id === alice && row.name === "coffee"));
  }
});

/** The single report of a failed request, checked to carry no category name. */
function onlyReport(fixture) {
  assert.equal(fixture.reports.length, 1);
  const [report] = fixture.reports;
  assert.equal(report.functionName, "manage-user-categories");
  assert.equal(report.userId, alice);
  for (const name of ["coffee", "cafés", "dining"])
    assert.ok(!JSON.stringify({ ...report, error: String(report.error) }).includes(name), name);
  return report;
}

test("a rename step that fails after the first write fails the request and is reported as a partial change", async () => {
  for (const [failure, error] of [
    ["user_category_preferences.update", "Error: remembered description rename failed (57014)"],
    ["user_category_remaps.update", "Error: rule rename failed (57014)"],
    ["user_hidden_transaction_categories.update", "Error: hidden category rename failed (57014)"],
    ["user_transaction_categories.delete", "Error: source category delete failed (57014)"],
  ]) {
    const fixture = harness(categorySeed(), { failures: { [failure]: { code: "57014", message: "timeout near coffee" } } });
    assert.deepEqual(
      await fixture.call(alice, { action: "rename", oldName: "coffee", oldTransactionType: "expense", newName: "cafés", newTransactionType: "expense" }),
      { status: 500, body: { success: false, error } },
      failure,
    );
    const report = onlyReport(fixture);
    assert.equal(report.code, "CATEGORY_CHANGE_PARTIAL", failure);
    assert.equal(report.persistence, "unknown", failure);
    assert.equal(report.context?.partialChange, true, failure);
    assert.equal(report.phase, "rename");
    // The source category is still there, so the same request can run again.
    assert.ok(fixture.tables.user_transaction_categories.some((row) => row.user_id === alice && row.name === "coffee"));
  }
});

test("a delete never reports success while transactions or rules keep the deleted name", async () => {
  for (const [failure, error] of [
    ["expenses.update", "Error: transaction relabel failed (40001)"],
    ["user_category_remaps.delete", "Error: rule delete failed (40001)"],
    ["user_hidden_transaction_categories.delete", "Error: hidden category delete failed (40001)"],
    ["user_transaction_categories.delete", "Error: category delete failed (40001)"],
  ]) {
    const fixture = harness(categorySeed(), { failures: { [failure]: { code: "40001", message: "conflict on coffee" } } });
    assert.deepEqual(
      await fixture.call(alice, { action: "delete", name: "coffee", transactionType: "expense", fallbackCategory: "dining" }),
      { status: 500, body: { success: false, error } },
      failure,
    );
    const report = onlyReport(fixture);
    assert.equal(report.code, "CATEGORY_CHANGE_PARTIAL", failure);
    assert.equal(report.persistence, "unknown", failure);
    assert.equal(report.context?.partialChange, true, failure);
    assert.ok(fixture.tables.user_transaction_categories.some((row) => row.user_id === alice && row.name === "coffee"));
  }
});

test("a failure before any write is reported without claiming a partial change; success reports nothing", async () => {
  const failing = harness(categorySeed(), {
    rpc: { relabel_recurring_category_v1: () => ({ data: null, error: { code: "40001" } }) },
  });
  assert.equal((await failing.call(alice, { action: "delete", name: "coffee", transactionType: "expense" })).status, 500);
  const report = onlyReport(failing);
  assert.equal(report.code, "CATEGORY_ACTION_FAILED");
  assert.equal(report.persistence, undefined);

  // A raw database error is reported by its code only.
  const unreadable = harness(categorySeed(), {
    failures: { "user_transaction_categories.select": { code: "57014", message: "timeout near coffee" } },
  });
  assert.equal(
    (await unreadable.call(alice, { action: "rename", oldName: "coffee", oldTransactionType: "expense", newName: "cafés", newTransactionType: "expense" })).status,
    500,
  );
  assert.equal(String(onlyReport(unreadable).error), "Error: rename failed (57014)");

  const fine = harness(categorySeed());
  assert.equal((await fine.call(alice, { action: "delete", name: "coffee", transactionType: "expense" })).status, 200);
  assert.deepEqual(fine.reports, []);
});
