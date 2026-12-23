import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";
import ts from "typescript";

// Handler-level proof that update-expense records a user's category correction
// from trusted server-side values only, and that recording can never change the
// update. The real handler runs against a scripted service client.

const functionsDir = new URL("../supabase/functions/", import.meta.url);
const SUPABASE_JS = "https://esm.sh/@supabase/supabase-js@2.39.7";

/** Loaded from source into the handler's own realm, exactly as deployed. */
const REAL_MODULES = [
  "update-expense/index.ts",
  "shared/category-choices.ts",
  "shared/user-categories.ts",
  "shared/category-colors.ts",
  "shared/default-categories.ts",
  "shared/auth.ts",
  "shared/gpt-guests.ts",
  "shared/cors.ts",
  "shared/transaction-category-icon.ts",
  "shared/currency-validator.ts",
  "shared/currency-symbols.ts",
  "shared/currency-precision.ts",
  "shared/date-normalization.ts",
  "shared/recurrence-due-time.ts",
  "shared/transaction-request-validation.ts",
  "shared/household-auto-split.ts",
  "shared/recurring-occurrence-errors.ts",
  "shared/recurring-lifecycle-context.ts",
  "update-expense/replay-detection.ts",
  "shared/transaction-edit-baseline.ts",
  "shared/semi-monthly-recurrence.ts",
  "update-expense/server-error-reporting.ts",
  "shared/transaction-privacy.ts",
  "shared/space-expense-permissions.ts",
  "shared/recurrence-anchor.ts",
  "shared/edge-error-request-scope.ts",
].map((path) => new URL(path, functionsDir).href);

/** Never reached by a personal, manually entered, non-recurring edit. */
const UNREACHED_MODULES = [
  "shared/household-expense-notifications.ts",
  "shared/bank-expense-projection.ts",
  "shared/plaid-transaction-classification.ts",
  "shared/accounts.ts",
].map((path) => new URL(path, functionsDir).href);
const ERROR_ALERT = new URL("shared/edge-error-alert.ts", functionsDir).href;
const ENTRY = REAL_MODULES[0];
const CATEGORY_CHOICES = REAL_MODULES[1];

const resolveSpecifier = (specifier, from) =>
  specifier.startsWith(".") ? new URL(specifier, from).href : specifier;

// Transpile once; every fixture gets fresh module instances in a fresh realm.
const compiled = new Map();
const importedNames = new Map();
for (const href of REAL_MODULES) {
  const source = await readFile(new URL(href), "utf8");
  const ast = ts.createSourceFile(href, source, ts.ScriptTarget.Latest, true);
  for (const node of ast.statements.filter(ts.isImportDeclaration)) {
    if (!node.importClause || node.importClause.isTypeOnly) continue;
    const key = resolveSpecifier(node.moduleSpecifier.text, href);
    const names = importedNames.get(key) ?? new Set();
    for (const element of node.importClause.namedBindings?.elements ?? [])
      if (!element.isTypeOnly) names.add(element.name.text);
    importedNames.set(key, names);
  }
  compiled.set(
    href,
    ts.transpileModule(source, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
      },
    }).outputText,
  );
}

const unhandledRejections = [];
process.on("unhandledRejection", (reason) => unhandledRejections.push(reason));

const SESSION_USER = "11111111-1111-4111-8111-111111111111";
const BODY_USER = "99999999-9999-4999-8999-999999999999";
const EXPENSE_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_TOKEN = "session-token";
const INTERNAL_KEY = "test-internal-key";
const CONVERSATION_ID = "conversation-1";
const RECORD_RPC = "record_user_category_choice";

const MERCHANT = "  佐藤商店　本店 ";
const DESCRIPTION = "Juweria Ayesha – UPI Ref 484837320590";
const MERCHANT_KEY = "佐藤商店 本店";
const DESCRIPTION_KEY = "juweria ayesha upi ref 484837320590";

const storedExpense = (overrides = {}) => ({
  id: EXPENSE_ID,
  user_id: SESSION_USER,
  household_id: null,
  contact_id: null,
  split_group_id: null,
  amount_cents: 1299,
  currency: "MYR",
  raw_text: DESCRIPTION,
  merchant: MERCHANT,
  merchant_id: null,
  category: "car repairs",
  date: "2026-10-21",
  created_at: "2026-10-21T04:00:00.000Z",
  updated_at: "2026-10-21T04:00:00.000Z",
  deleted_at: null,
  type: "expense",
  source: null,
  is_recurring: false,
  recurrence_rule: null,
  bank_account_id: null,
  account_id: null,
  provider: null,
  provider_transaction_id: null,
  provider_fields: null,
  user_overrides: null,
  analytics_class: null,
  classification_source: null,
  ...overrides,
});

const sessionHeaders = { Authorization: `Bearer ${SESSION_TOKEN}` };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const settle = async () => {
  for (let i = 0; i < 5; i++) await tick();
};

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

function renderLogArgument(value) {
  if (typeof value === "string") return value;
  if (value && typeof value.message === "string")
    return `${value.name ?? "Error"}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Options: recording (value of the switch), expense (stored row overrides),
 * customCategories, hiddenCategories, customCatalog / hiddenCatalog (functions
 * replacing those reads), rpc (function replacing the recorder call),
 * updateError, edgeRuntime (true installs EdgeRuntime.waitUntil).
 */
async function fixture(options = {}) {
  let handler;
  const expense = storedExpense(options.expense);
  const customCategories = [...(options.customCategories ?? [])];
  const queries = [],
    updates = [],
    rpcCalls = [],
    signals = [],
    logs = [],
    reports = [],
    kept = [],
    scheduled = [],
    unexpected = [];
  const env = {
    SUPABASE_URL: "https://example.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-key",
    INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
    CATEGORY_CHOICE_RECORDING_ENABLED: options.recording,
  };

  const respond = (q) => {
    const is = (operation, terminal, columns) =>
      q.operation === operation &&
      q.terminal === terminal &&
      (columns === undefined || q.columns === columns);
    if (q.table === "expenses" && q.filters.id === expense.id) {
      if (is("select", "single"))
        return {
          data: Object.fromEntries(
            q.columns.split(",").map((column) => {
              const name = column.trim();
              return [name, expense[name]];
            }),
          ),
          error: null,
        };
      if (is("update", "single")) {
        if (options.updateError)
          return { data: null, error: options.updateError };
        // Round-trip as the wire would, which also detaches handler objects.
        const patch = JSON.parse(JSON.stringify(q.value));
        updates.push(patch);
        Object.assign(expense, patch);
        return { data: structuredClone(expense), error: null };
      }
    }
    if (q.table === "user_transaction_categories") {
      if (is("select", "maybeSingle", "icon_key")) {
        const row = customCategories.find(
          (candidate) =>
            candidate.name === q.filters.name &&
            candidate.transaction_type === q.filters.transaction_type,
        );
        return {
          data: row ? { icon_key: row.icon_key ?? null } : null,
          error: null,
        };
      }
      if (is("select", "list", "name, transaction_type"))
        return options.customCatalog
          ? options.customCatalog()
          : { data: customCategories, error: null };
      if (is("upsert", "maybeSingle")) {
        const exists = customCategories.some(
          (candidate) =>
            candidate.name === q.value.name &&
            candidate.transaction_type === q.value.transaction_type,
        );
        if (!exists) customCategories.push({ ...q.value });
        return { data: { id: "category-row" }, error: null };
      }
    }
    if (
      q.table === "user_hidden_transaction_categories" &&
      is("select", "list", "category_name, transaction_type")
    )
      return options.hiddenCatalog
        ? options.hiddenCatalog()
        : { data: options.hiddenCategories ?? [], error: null };
    // Assistant path only: an existing guest contact and the user's remaps.
    if (
      q.table === "user_contacts" &&
      is("select", "maybeSingle") &&
      q.filters.phone_e164 === `gpt:${CONVERSATION_ID}`
    )
      return {
        data: { id: "contact-1", user_id: SESSION_USER, preferred_currency: null },
        error: null,
      };
    if (q.table === "user_category_remaps" && is("select", "list"))
      return { data: [], error: null };
    const description = `${q.table}.${q.operation}(${q.columns ?? ""}).${q.terminal}`;
    unexpected.push(description);
    throw new Error(`Unexpected query ${description}`);
  };

  const client = {
    auth: {
      async getUser(token) {
        return token === SESSION_TOKEN
          ? { data: { user: { id: SESSION_USER } }, error: null }
          : { data: { user: null }, error: { message: "invalid token" } };
      },
    },
    from(table) {
      const q = { table, operation: "select", columns: null, filters: {} };
      const run = (terminal) => {
        q.terminal = terminal;
        queries.push(q);
        return respond(q);
      };
      const write = (operation) => (value) => {
        q.operation = operation;
        q.value = value;
        return builder;
      };
      const filter = (key, value) => {
        q.filters[key] = value;
        return builder;
      };
      const builder = {
        select(columns) {
          if (q.operation === "select") q.columns = columns ?? "*";
          return builder;
        },
        eq: filter,
        is: filter,
        order: () => builder,
        limit: () => builder,
        update: write("update"),
        upsert: write("upsert"),
        insert: write("insert"),
        maybeSingle: async () => run("maybeSingle"),
        single: async () => run("single"),
        then: (resolve, reject) =>
          Promise.resolve()
            .then(() => run("list"))
            .then(resolve, reject),
      };
      return builder;
    },
    rpc(name, args) {
      rpcCalls.push({ name, args: structuredClone(args) });
      if (name !== RECORD_RPC) {
        unexpected.push(`rpc ${name}`);
        throw new Error(`Unexpected RPC ${name}`);
      }
      const run = () =>
        options.rpc
          ? options.rpc(args)
          : Promise.resolve({ data: null, error: null });
      // Same shape as supabase-js: awaitable, and abortable through a signal.
      return {
        abortSignal(signal) {
          signals.push(signal);
          return run();
        },
        then: (resolve, reject) => run().then(resolve, reject),
      };
    },
  };

  const unreached = (name) => () => {
    unexpected.push(`dependency ${name}`);
    throw new Error(`Unexpected dependency ${name}`);
  };
  const stubs = new Map([
    [SUPABASE_JS, { createClient: () => client }],
    [
      ERROR_ALERT,
      { reportEdgeFunctionError: async (report) => void reports.push(report) },
    ],
    ...UNREACHED_MODULES.map((href) => [href, {}]),
  ]);

  const log =
    (level) =>
    (...args) =>
      logs.push(`${level} ${args.map(renderLogArgument).join(" ")}`);
  const context = createContext({
    Request,
    Response,
    Headers,
    URL,
    TextEncoder,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    crypto: webcrypto,
    console: {
      log: log("log"),
      info: log("info"),
      warn: log("warn"),
      error: log("error"),
    },
    Deno: {
      env: { get: (name) => env[name] },
      serve(fn) {
        handler = fn;
      },
    },
    fetch: () => {
      throw new Error("Unexpected network request");
    },
    ...(options.edgeRuntime && {
      EdgeRuntime: { waitUntil: (task) => void kept.push(task) },
    }),
  });

  const instances = new Map();
  const link = (specifier, referencing) => {
    const key = resolveSpecifier(specifier, referencing.identifier);
    if (instances.has(key)) return instances.get(key);
    let module;
    if (compiled.has(key)) {
      module = new SourceTextModule(compiled.get(key), {
        context,
        identifier: key,
      });
    } else if (stubs.has(key)) {
      const names = [...importedNames.get(key)];
      module = new SyntheticModule(
        names,
        function () {
          for (const name of names)
            this.setExport(name, stubs.get(key)[name] ?? unreached(name));
        },
        { context, identifier: key },
      );
    } else {
      throw new Error(`Import outside the scripted graph: ${key}`);
    }
    instances.set(key, module);
    return module;
  };
  // The real recorder module runs untouched. The handler reaches it through a
  // pass-through that only notes what the handler handed over.
  const choices = new SourceTextModule(compiled.get(CATEGORY_CHOICES), {
    context,
    identifier: CATEGORY_CHOICES,
  });
  await choices.link(link);
  await choices.evaluate();
  const choiceNames = [...importedNames.get(CATEGORY_CHOICES)];
  assert.deepEqual(choiceNames, ["scheduleCategoryCorrectionRecording"]);
  instances.set(
    CATEGORY_CHOICES,
    new SyntheticModule(
      choiceNames,
      function () {
        this.setExport(choiceNames[0], (params) => {
          const { supabase, ...handed } = params;
          scheduled.push({
            ...structuredClone(handed),
            usesServiceClient: supabase === client,
          });
          return choices.namespace[choiceNames[0]](params);
        });
      },
      { context, identifier: `${CATEGORY_CHOICES}#observed` },
    ),
  );

  const entry = new SourceTextModule(compiled.get(ENTRY), {
    context,
    identifier: ENTRY,
  });
  instances.set(ENTRY, entry);
  await entry.link(link);
  await entry.evaluate();

  const send = async (body, headers = sessionHeaders) => {
    const response = await handler(
      new Request("https://example.invalid/update-expense", {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", ...headers },
      }),
    );
    return { status: response.status, body: await response.json() };
  };

  return {
    expense,
    queries,
    updates,
    rpcCalls,
    signals,
    logs,
    reports,
    kept,
    scheduled,
    unexpected,
    send,
    /** The signed-in user's own edit, with a forged user id in the body. */
    edit: (updates, extra = {}) =>
      send({ expenseId: EXPENSE_ID, userId: BODY_USER, updates, ...extra }),
    get recorderCalls() {
      return rpcCalls.filter((call) => call.name === RECORD_RPC);
    },
    /** Catalogue reads only the recorder makes; the update never needs them. */
    get catalogueReads() {
      return queries.filter(
        (q) =>
          q.table === "user_hidden_transaction_categories" ||
          (q.table === "user_transaction_categories" &&
            q.columns === "name, transaction_type"),
      );
    },
  };
}

/** The response of a normal successful edit, whatever recording did. */
function assertNormalSuccess(result, f, expected = {}) {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.success, true);
  assert.equal(result.body.resolvedUserId, expected.userId ?? SESSION_USER);
  assert.equal(result.body.data.id, EXPENSE_ID);
  assert.equal(result.body.data.user_id, SESSION_USER);
  assert.equal(result.body.data.merchant_domain, null);
  assert.equal(result.body.data.merchant_logo_url, null);
  assert.deepEqual(result.body.data, {
    ...f.expense,
    merchant_domain: null,
    merchant_logo_url: null,
  });
  for (const [field, value] of Object.entries(expected.row ?? {}))
    assert.deepEqual(result.body.data[field], value, field);
  assert.equal(f.updates.length, 1);
  assert.deepEqual(f.reports, []);
  assert.deepEqual(f.unexpected, []);
}

async function assertNoUnhandledRejection() {
  await settle();
  assert.deepEqual(unhandledRejections, []);
}

/** Response body without the one field that carries the wall clock. */
const stable = (body) => ({
  ...body,
  data: { ...body.data, updated_at: null },
});

const GROCERIES_EDIT = { category: "  Groceries " };

test("a signed-in user's category change is recorded once, from trusted server-side values", async () => {
  const on = await fixture({ recording: "true" });
  const result = await on.edit(GROCERIES_EDIT);

  assertNormalSuccess(result, on, { row: { category: "groceries" } });
  assert.equal(result.body.shared, false);
  assert.equal(on.updates[0].category, "groceries");
  assert.deepEqual(on.rpcCalls, [
    {
      name: RECORD_RPC,
      args: {
        p_user_id: SESSION_USER,
        p_expense_id: EXPENSE_ID,
        p_category: "groceries",
        p_previous_category: "car repairs",
        p_merchant_key: MERCHANT_KEY,
        p_description_key: DESCRIPTION_KEY,
        p_source: "correction",
      },
    },
  ]);
  assert.equal(JSON.stringify(on.rpcCalls).includes(BODY_USER), false);
  assert.equal(on.scheduled.length, 1);
  assert.equal(on.scheduled[0].isAuthenticatedUser, true);
  assert.equal(on.scheduled[0].isAssistantRequest, false);
  assert.equal(on.scheduled[0].userId, SESSION_USER);
  assert.equal(on.scheduled[0].usesServiceClient, true);
  assert.equal(on.signals.length, 1);
  assert.ok(on.signals[0] instanceof AbortSignal);
  assert.equal(on.catalogueReads.length, 2);

  // Recording changes neither the response nor anything the handler logs.
  const off = await fixture({ recording: "false" });
  const baseline = await off.edit(GROCERIES_EDIT);
  assert.deepEqual(stable(result.body), stable(baseline.body));
  assert.deepEqual(on.logs, off.logs);
  await assertNoUnhandledRejection();
});

test("merchant and description keys come from the row as stored by this edit", async () => {
  const f = await fixture({ recording: "true" });
  const result = await f.edit({
    category: "groceries",
    merchant: "  مطعم   النور ",
    raw_text: "  牛乳と卵 ",
  });

  assertNormalSuccess(result, f, {
    row: { category: "groceries", merchant: "مطعم   النور", raw_text: "牛乳と卵" },
  });
  assert.equal(f.recorderCalls.length, 1);
  assert.equal(f.recorderCalls[0].args.p_merchant_key, "مطعم النور");
  assert.equal(f.recorderCalls[0].args.p_description_key, "牛乳と卵");
  assert.equal(f.recorderCalls[0].args.p_previous_category, "car repairs");
});

for (const value of [undefined, "false", "1"]) {
  test(`recording switch ${JSON.stringify(value) ?? "unset"}: the edit succeeds with no recorder call and no catalogue read`, async () => {
    const f = await fixture({ recording: value, edgeRuntime: true });
    const result = await f.edit(GROCERIES_EDIT);

    assertNormalSuccess(result, f, { row: { category: "groceries" } });
    assert.deepEqual(f.rpcCalls, []);
    assert.deepEqual(f.catalogueReads, []);
    assert.deepEqual(f.kept, []);
    assert.deepEqual(
      f.queries.map((q) => `${q.table}.${q.operation}`),
      [
        "expenses.select",
        "user_transaction_categories.select", // the icon of the new category
        "expenses.update",
      ],
    );
  });
}

test("an edit that leaves the category as it was is not recorded", async () => {
  const cases = [
    ["amount only", {}, { amount_cents: 2500 }, { amount_cents: 2500 }],
    [
      "same category apart from case and spacing",
      {},
      { category: "  Car   REPAIRS " },
      {},
    ],
    [
      "stored value differs only by case and spacing",
      { category: " Car Repairs" },
      { category: "car repairs" },
      {},
    ],
  ];
  for (const [label, expense, updates, row] of cases) {
    const f = await fixture({ recording: "true", expense });
    const result = await f.edit(updates);

    assertNormalSuccess(result, f, { row: { category: "car repairs", ...row } });
    assert.deepEqual(f.rpcCalls, [], label);
    assert.deepEqual(f.catalogueReads, [], label);
  }
});

test("an internal-service caller changing the category is not recorded", async () => {
  const f = await fixture({ recording: "true" });
  const result = await f.send(
    { expenseId: EXPENSE_ID, userId: SESSION_USER, updates: GROCERIES_EDIT },
    { "X-Moneko-Internal-Key": INTERNAL_KEY },
  );

  assertNormalSuccess(result, f, { row: { category: "groceries" } });
  assert.equal(f.scheduled.length, 1);
  assert.equal(f.scheduled[0].isAuthenticatedUser, false);
  assert.equal(f.scheduled[0].isAssistantRequest, false);
  assert.deepEqual(f.rpcCalls, []);
  assert.deepEqual(f.catalogueReads, []);
});

test("an assistant request changing the category is not recorded", async () => {
  const f = await fixture({ recording: "true" });
  const result = await f.send(
    { expenseId: EXPENSE_ID, updates: GROCERIES_EDIT },
    { "openai-conversation-id": CONVERSATION_ID },
  );

  assertNormalSuccess(result, f, { row: { category: "groceries" } });
  assert.equal(result.body.meta.conversationId, CONVERSATION_ID);
  assert.equal("shared" in result.body, false);
  assert.equal(f.scheduled.length, 1);
  assert.equal(f.scheduled[0].isAssistantRequest, true);
  assert.equal(f.scheduled[0].isAuthenticatedUser, false);
  assert.deepEqual(f.rpcCalls, []);
  assert.deepEqual(f.catalogueReads, []);
});

for (const edgeRuntime of [false, true]) {
  const runtime = edgeRuntime ? "with a background runtime" : "awaited inline";
  const failures = [
    [
      "returns an error",
      async () => ({
        data: null,
        error: { code: "42P01", message: `relation missing: ${MERCHANT}` },
      }),
      "42P01",
    ],
    [
      "returns an error without a code",
      async () => ({ data: null, error: { message: DESCRIPTION } }),
      "unknown",
    ],
    [
      "rejects",
      async () => {
        throw new Error(`network down: ${DESCRIPTION}`);
      },
      "exception",
    ],
    [
      "throws synchronously",
      () => {
        throw new Error(`client broken: groceries ${MERCHANT}`);
      },
      "exception",
    ],
  ];
  for (const [label, rpc, code] of failures) {
    test(`recorder ${label} (${runtime}): the edit still succeeds and no content is logged`, async () => {
      const f = await fixture({ recording: "true", edgeRuntime, rpc });
      const result = await f.edit(GROCERIES_EDIT);
      await Promise.all(f.kept);

      assertNormalSuccess(result, f, { row: { category: "groceries" } });
      assert.equal(f.recorderCalls.length, 1);
      assert.equal(f.kept.length, edgeRuntime ? 1 : 0);

      // Whatever recording logged is the difference from the same edit with
      // recording off: one line carrying an error code and nothing else.
      const off = await fixture({ recording: "false", edgeRuntime });
      const baseline = await off.edit(GROCERIES_EDIT);
      assert.deepEqual(stable(result.body), stable(baseline.body));
      const recordingLogs = f.logs.filter((line) => !off.logs.includes(line));
      assert.deepEqual(recordingLogs, [
        `warn [category-choices] record failed {"code":"${code}"}`,
      ]);
      assert.equal(f.logs.length, off.logs.length + 1);
      for (const text of [
        MERCHANT.trim(),
        MERCHANT_KEY,
        DESCRIPTION,
        DESCRIPTION_KEY,
        "groceries",
        "car repairs",
      ])
        assert.equal(
          recordingLogs.join("\n").toLowerCase().includes(text.toLowerCase()),
          false,
          text,
        );
      await assertNoUnhandledRejection();
    });
  }
}

test("an unreadable category catalogue means nothing is recorded and the edit still succeeds", async () => {
  const failed = () => ({
    data: null,
    error: { code: "57014", message: "statement timeout" },
  });
  const thrown = () => {
    throw new Error("connection reset");
  };
  for (const options of [
    { customCatalog: failed },
    { hiddenCatalog: failed },
    { customCatalog: thrown },
    { hiddenCatalog: thrown },
    { customCatalog: () => ({ data: null, error: null }) },
  ]) {
    for (const edgeRuntime of [false, true]) {
      const f = await fixture({ recording: "true", edgeRuntime, ...options });
      const result = await f.edit(GROCERIES_EDIT);
      await Promise.all(f.kept);

      assertNormalSuccess(result, f, { row: { category: "groceries" } });
      assert.deepEqual(f.rpcCalls, []);
      assert.equal(f.catalogueReads.length, 2);
      assert.deepEqual(
        f.logs.filter((line) => line.includes("[category-choices]")),
        ['warn [category-choices] record failed {"code":"exception"}'],
      );
    }
  }
  await assertNoUnhandledRejection();
});

test("with a background runtime the response does not wait for a slow recorder", async () => {
  const gate = deferred();
  let finished = false;
  const f = await fixture({
    recording: "true",
    edgeRuntime: true,
    rpc: async () => {
      await gate.promise;
      finished = true;
      return { data: null, error: null };
    },
  });

  let timer;
  const result = await Promise.race([
    f.edit(GROCERIES_EDIT),
    new Promise((resolve) => (timer = setTimeout(resolve, 2000, "waited"))),
  ]);
  clearTimeout(timer);
  assert.notEqual(result, "waited", "the response waited for the recorder");
  assertNormalSuccess(result, f, { row: { category: "groceries" } });
  assert.equal(f.kept.length, 1);
  assert.equal(typeof f.kept[0].then, "function");
  assert.equal(finished, false);

  gate.resolve();
  await f.kept[0];
  assert.equal(finished, true);
  assert.equal(f.recorderCalls.length, 1);
  assert.equal(f.recorderCalls[0].args.p_user_id, SESSION_USER);
  await assertNoUnhandledRejection();
});

test("without a background runtime the handler finishes recording before it responds", async () => {
  const gate = deferred();
  const events = [];
  const f = await fixture({
    recording: "true",
    rpc: async () => {
      events.push("recorder started");
      await gate.promise;
      events.push("recorder finished");
      return { data: null, error: null };
    },
  });

  const pending = f.edit(GROCERIES_EDIT).then((result) => {
    events.push("response");
    return result;
  });
  await settle();
  assert.deepEqual(events, ["recorder started"]);

  gate.resolve();
  const result = await pending;
  assert.deepEqual(events, ["recorder started", "recorder finished", "response"]);
  assertNormalSuccess(result, f, { row: { category: "groceries" } });
  assert.equal(f.recorderCalls.length, 1);
  assert.deepEqual(f.kept, []);
});

test("a category the user has hidden is saved as before but not recorded", async () => {
  const f = await fixture({
    recording: "true",
    hiddenCategories: [
      { category_name: "Groceries", transaction_type: "expense" },
    ],
  });
  const result = await f.edit(GROCERIES_EDIT);

  assertNormalSuccess(result, f, { row: { category: "groceries" } });
  assert.equal(f.updates[0].category, "groceries");
  assert.deepEqual(f.rpcCalls, []);
  assert.equal(f.catalogueReads.length, 2);

  // The same label hidden only for income does not hide it for an expense.
  const other = await fixture({
    recording: "true",
    hiddenCategories: [
      { category_name: "groceries", transaction_type: "income" },
    ],
  });
  assertNormalSuccess(await other.edit(GROCERIES_EDIT), other);
  assert.equal(other.recorderCalls.length, 1);
});

test("non-Latin merchant, description and custom categories flow through unchanged", async () => {
  const f = await fixture({
    recording: "true",
    expense: { category: "家族の食費", raw_text: "牛乳と卵" },
    customCategories: [
      { name: "家族の食費", transaction_type: "expense", icon_key: null },
      { name: "किराने का सामान", transaction_type: "expense", icon_key: null },
    ],
  });
  const result = await f.edit({ category: "  किराने का सामान " });

  assertNormalSuccess(result, f, {
    row: { category: "किराने का सामान", merchant: MERCHANT, raw_text: "牛乳と卵" },
  });
  assert.equal(f.updates[0].category, "किराने का सामान");
  assert.deepEqual(f.rpcCalls, [
    {
      name: RECORD_RPC,
      args: {
        p_user_id: SESSION_USER,
        p_expense_id: EXPENSE_ID,
        p_category: "किराने का सामान",
        p_previous_category: "家族の食費",
        p_merchant_key: MERCHANT_KEY,
        p_description_key: "牛乳と卵",
        p_source: "correction",
      },
    },
  ]);
  assert.deepEqual(
    f.logs.filter((line) => line.includes("[category-choices]")),
    [],
  );
});

test("an edit the handler rejects or fails to store records nothing", async () => {
  const foreign = await fixture({
    recording: "true",
    expense: { user_id: BODY_USER },
  });
  const forbidden = await foreign.edit(GROCERIES_EDIT);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, "UNAUTHORIZED");
  assert.deepEqual(foreign.updates, []);
  assert.deepEqual(foreign.rpcCalls, []);

  const unsigned = await fixture({ recording: "true" });
  const unauthorized = await unsigned.send(
    { expenseId: EXPENSE_ID, userId: SESSION_USER, updates: GROCERIES_EDIT },
    { Authorization: "Bearer someone-else" },
  );
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(unsigned.queries, []);
  assert.deepEqual(unsigned.rpcCalls, []);

  const broken = await fixture({
    recording: "true",
    updateError: { code: "40001", message: "serialization failure" },
  });
  const failed = await broken.edit(GROCERIES_EDIT);
  assert.equal(failed.status, 500);
  assert.equal(failed.body.success, false);
  assert.deepEqual(broken.rpcCalls, []);
  assert.deepEqual(broken.catalogueReads, []);
  await assertNoUnhandledRejection();
});
