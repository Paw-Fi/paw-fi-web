import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";
import ts from "typescript";
import { normalizeCategoryMatchKey } from "../supabase/functions/shared/category-colors.ts";
import {
  isUserCategorySource,
  scheduleManualCategoryChoiceRecording,
} from "../supabase/functions/shared/manual-category-choice.ts";

// Handler-level proof of `categorySource` on save-expense and save-income.
// The real handlers and every shared module they use run from source in their
// own realm against a scripted service client. Only the Supabase client
// factory, error alerts, household notifications and wallet lookups are
// replaced, and a personal manual save reaches none of the last three.

const functionsDir = new URL("../supabase/functions/", import.meta.url);
const href = (path) => new URL(path, functionsDir).href;
const SUPABASE_JS = "https://esm.sh/@supabase/supabase-js@2.39.7";
const ENTRIES = {
  "save-expense": href("save-expense/index.ts"),
  "save-income": href("save-income/index.ts"),
};
const STUBBED = new Set([
  SUPABASE_JS,
  href("shared/edge-error-alert.ts"),
  href("shared/household-expense-notifications.ts"),
  href("shared/accounts.ts"),
]);

const resolveSpecifier = (specifier, from) =>
  specifier.startsWith(".") ? new URL(specifier, from).href : specifier;

// Walk the import graph once: transpile every real module and note which
// names are imported from each replaced one.
const compiled = new Map();
const importedNames = new Map();
const pending = Object.values(ENTRIES);
while (pending.length) {
  const module = pending.pop();
  if (compiled.has(module)) continue;
  const source = await readFile(new URL(module), "utf8");
  if (module.endsWith(".json")) {
    // JSON import attributes expose the parsed document as the default export.
    compiled.set(module, { json: JSON.parse(source) });
    continue;
  }
  const ast = ts.createSourceFile(module, source, ts.ScriptTarget.Latest, true);
  for (const node of ast.statements.filter(ts.isImportDeclaration)) {
    if (!node.importClause || node.importClause.isTypeOnly) continue;
    const key = resolveSpecifier(node.moduleSpecifier.text, module);
    const names = importedNames.get(key) ?? new Set();
    for (const element of node.importClause.namedBindings?.elements ?? [])
      if (!element.isTypeOnly) names.add(element.name.text);
    importedNames.set(key, names);
    if (!STUBBED.has(key)) pending.push(key);
  }
  compiled.set(
    module,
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
const SAVED_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_TOKEN = "session-token";
const INTERNAL_KEY = "test-internal-key";
const CONVERSATION_ID = "conversation-1";
const RECORD_RPC = "record_user_category_choice";
const OVERRIDE_READS = ["user_category_remaps", "user_category_preferences"];

const sessionHeaders = { Authorization: `Bearer ${SESSION_TOKEN}` };
const internalHeaders = { "X-Moneko-Internal-Key": INTERNAL_KEY };
const assistantHeaders = { "openai-conversation-id": CONVERSATION_ID };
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

/** The two manual saves, with the request each one takes. */
const SAVES = {
  "save-expense": {
    type: "expense",
    picked: "groceries",
    ruleTarget: "car repairs",
    remembered: "restaurants",
    // save-expense remembers by description.
    rememberedText: (body) => body.description,
    body: (overrides = {}) => ({
      userId: BODY_USER,
      amount: 12.99,
      category: "  Groceries ",
      currency: "MYR",
      date: "2026-10-21",
      clientCreatedAt: "2026-10-21T12:00:00+08:00",
      description: "牛乳と卵",
      merchant: "  佐藤商店　本店 ",
      ...overrides,
    }),
  },
  "save-income": {
    type: "income",
    picked: "salary",
    ruleTarget: "freelance",
    remembered: "refunds",
    // save-income remembers by merchant, then description.
    rememberedText: (body) => body.merchant ?? body.description,
    body: (overrides = {}) => ({
      userId: BODY_USER,
      amount: 2500,
      category: "  Salary ",
      currency: "MYR",
      date: "2026-10-21",
      clientCreatedAt: "2026-10-21T12:00:00+08:00",
      description: "十月の給料",
      merchant: "  株式会社サトウ ",
      ...overrides,
    }),
  },
};

/** The legacy remembered-description key, as the save functions compute it. */
const legacyKey = (text) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

/**
 * Options: recording (value of the switch), remaps, remembered (legacy
 * remembered descriptions), customCategories, hiddenCatalog (function
 * replacing that read), rpc (function replacing the recorder call),
 * insertError, edgeRuntime (true installs EdgeRuntime.waitUntil), prior (the
 * outcome of the idempotency lookup).
 */
async function fixture(name, options = {}) {
  let handler;
  const customCategories = [...(options.customCategories ?? [])];
  const queries = [],
    inserts = [],
    rpcCalls = [],
    signals = [],
    logs = [],
    reports = [],
    kept = [],
    unexpected = [];
  const env = {
    SUPABASE_URL: "https://example.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-key",
    INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
    CATEGORY_CHOICE_RECORDING_ENABLED: options.recording,
  };

  const respond = (q) => {
    const is = (operation, terminal) =>
      q.operation === operation && q.terminal === terminal;
    if (q.table === "expenses" && is("insert", "single")) {
      if (options.insertError)
        return { data: null, error: options.insertError };
      // Round-trip as the wire would, which also detaches handler objects.
      const row = JSON.parse(JSON.stringify(q.value));
      inserts.push(row);
      return { data: structuredClone(row), error: null };
    }
    if (q.table === "user_contacts" && is("select", "maybeSingle")) {
      // The signed-in or named user's contact, or the assistant guest's.
      if (
        q.filters.user_id === SESSION_USER ||
        q.filters.phone_e164 === `gpt:${CONVERSATION_ID}`
      )
        return {
          data: {
            id: "contact-1",
            user_id: SESSION_USER,
            preferred_currency: "MYR",
          },
          error: null,
        };
      return { data: null, error: null };
    }
    if (q.table === "user_category_remaps" && is("select", "list"))
      return {
        data: (options.remaps ?? []).filter(
          (row) => row.user_id === q.filters.user_id,
        ),
        error: null,
      };
    if (q.table === "user_category_preferences" && is("select", "list"))
      return {
        data: (options.remembered ?? []).filter(
          (row) =>
            row.user_id === q.filters.user_id &&
            row.is_user_confirmed === q.filters.is_user_confirmed,
        ),
        error: null,
      };
    if (q.table === "user_transaction_categories") {
      if (is("select", "list"))
        return { data: customCategories, error: null };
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
      is("select", "list")
    )
      return options.hiddenCatalog
        ? options.hiddenCatalog()
        : { data: [], error: null };
    if (q.table === "users" && is("select", "maybeSingle"))
      return { data: { full_name: "Test User" }, error: null };
    const description = `${q.table}.${q.operation}.${q.terminal}`;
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
      const q = { table, operation: "select", filters: {} };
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
        select: () => builder,
        eq: filter,
        is: filter,
        order: () => builder,
        limit: () => builder,
        range: () => builder,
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
    rpc(rpcName, args) {
      rpcCalls.push({ name: rpcName, args: structuredClone(args) });
      if (rpcName === "lookup_transaction_save_v1")
        return Promise.resolve({
          data: options.prior ?? { outcome: "missing" },
          error: null,
        });
      if (rpcName === "create_transaction_save_v1") {
        const row = JSON.parse(JSON.stringify(args.p_expense));
        inserts.push(row);
        return Promise.resolve({
          data: { outcome: "created", expense: structuredClone(row) },
          error: null,
        });
      }
      if (rpcName !== RECORD_RPC) {
        unexpected.push(`rpc ${rpcName}`);
        throw new Error(`Unexpected RPC ${rpcName}`);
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

  const unreached = (dependency) => () => {
    unexpected.push(`dependency ${dependency}`);
    throw new Error(`Unexpected dependency ${dependency}`);
  };
  const stubs = new Map([
    [SUPABASE_JS, { createClient: () => client }],
    [
      href("shared/edge-error-alert.ts"),
      {
        reportEdgeFunctionError: async (report) => void reports.push(report),
        reportEdgeFunctionErrorInBackground: (report) => void reports.push(report),
        withEdgeErrorReporting: (_name, handler) => handler,
        markEdgeErrorReported: (response) => response,
      },
    ],
    [href("shared/household-expense-notifications.ts"), {}],
    // No wallet is requested and the user has no default one.
    [href("shared/accounts.ts"), { resolveDefaultAccountId: async () => null }],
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
    // A fixed id makes two runs of the same request comparable.
    crypto: {
      randomUUID: () => SAVED_ID,
      getRandomValues: (array) => webcrypto.getRandomValues(array),
      subtle: webcrypto.subtle,
    },
    console: {
      log: log("log"),
      info: log("info"),
      warn: log("warn"),
      error: log("error"),
    },
    Deno: {
      env: { get: (key) => env[key] },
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
    if (typeof compiled.get(key) === "string") {
      module = new SourceTextModule(compiled.get(key), {
        context,
        identifier: key,
      });
    } else if (compiled.has(key)) {
      const { json } = compiled.get(key);
      module = new SyntheticModule(
        ["default"],
        function () {
          this.setExport("default", json);
        },
        { context, identifier: key },
      );
    } else if (stubs.has(key)) {
      const names = [...importedNames.get(key)];
      module = new SyntheticModule(
        names,
        function () {
          for (const exported of names)
            this.setExport(
              exported,
              stubs.get(key)[exported] ?? unreached(exported),
            );
        },
        { context, identifier: key },
      );
    } else {
      throw new Error(`Import outside the scripted graph: ${key}`);
    }
    instances.set(key, module);
    return module;
  };

  const entry = new SourceTextModule(compiled.get(ENTRIES[name]), {
    context,
    identifier: ENTRIES[name],
  });
  instances.set(ENTRIES[name], entry);
  await entry.link(link);
  await entry.evaluate();

  const send = async (body, headers = sessionHeaders) => {
    const response = await handler(
      new Request(`https://example.invalid/${name}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", ...headers },
      }),
    );
    return { status: response.status, body: await response.json() };
  };

  return {
    queries,
    inserts,
    rpcCalls,
    signals,
    logs,
    reports,
    kept,
    unexpected,
    send,
    /** The signed-in user's own save, with a forged user id in the body. */
    save: (overrides, headers) => send(SAVES[name].body(overrides), headers),
    get recorderCalls() {
      return rpcCalls.filter((call) => call.name === RECORD_RPC);
    },
    reads: (table) => queries.filter((q) => q.table === table),
    /** Catalogue reads only the recorder makes; the save never needs them. */
    get catalogueReads() {
      return queries.filter(
        (q) =>
          q.operation === "select" &&
          (q.table === "user_hidden_transaction_categories" ||
            q.table === "user_transaction_categories"),
      );
    },
  };
}

function assertSaved(result, f, category, userId = SESSION_USER) {
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.success, true);
  assert.equal(f.inserts.length, 1);
  assert.equal(f.inserts[0].category, category);
  assert.equal(f.inserts[0].user_id, userId);
  assert.equal(result.body.data.category, category);
  assert.equal(result.body.data.id, SAVED_ID);
  assert.deepEqual(f.reports, []);
  assert.deepEqual(f.unexpected, []);
}

async function assertNoUnhandledRejection() {
  await settle();
  assert.deepEqual(unhandledRejections, []);
}

const rule = (type, from, to) => ({
  user_id: SESSION_USER,
  transaction_type: type,
  from_category_name: from,
  to_category_name: to,
  use_count: 1,
  last_used_at: null,
});
const remembered = (type, text, category) => ({
  user_id: SESSION_USER,
  transaction_type: type,
  match_key: legacyKey(text),
  category_name: category,
  use_count: 1,
  last_used_at: null,
  is_user_confirmed: true,
});

for (const [name, save] of Object.entries(SAVES)) {
  const body = save.body();
  /** A remembered description and a rule that would both replace the pick. */
  const overrides = () => ({
    remaps: [rule(save.type, save.picked, save.ruleTarget)],
    remembered: [
      remembered(save.type, save.rememberedText(body), save.remembered),
    ],
  });
  const expectedRecord = (category = save.picked, extra = body) => ({
    name: RECORD_RPC,
    args: {
      p_user_id: SESSION_USER,
      p_expense_id: SAVED_ID,
      p_category: category,
      p_previous_category: null,
      p_merchant_key: normalizeCategoryMatchKey(extra.merchant),
      p_description_key: normalizeCategoryMatchKey(extra.description),
      p_source: "manual_entry",
    },
  });

  // ── Absent or any other value: today's behaviour ───────────────────────

  test(`${name}: without categorySource the remembered description, then the rule, replace the category as today`, async () => {
    const both = await fixture(name, { recording: "true", ...overrides() });
    assertSaved(await both.save(), both, save.remembered);

    const ruleOnly = await fixture(name, {
      recording: "true",
      remaps: overrides().remaps,
    });
    assertSaved(await ruleOnly.save(), ruleOnly, save.ruleTarget);

    const neither = await fixture(name, { recording: "true" });
    assertSaved(await neither.save(), neither, save.picked);

    for (const f of [both, ruleOnly, neither]) {
      assert.deepEqual(f.rpcCalls, []);
      assert.deepEqual(f.catalogueReads, []);
      for (const table of OVERRIDE_READS)
        assert.equal(f.reads(table).length, 1, table);
    }
    await assertNoUnhandledRejection();
  });

  for (const categorySource of [
    "suggested",
    "default",
    "USER",
    " user",
    "manual",
    "",
    null,
    true,
    1,
    ["user"],
    { source: "user" },
  ]) {
    test(`${name}: categorySource ${JSON.stringify(categorySource)} behaves exactly as an absent one and is never recorded`, async () => {
      const options = {
        recording: "true",
        edgeRuntime: true,
        ...overrides(),
      };
      const absent = await fixture(name, options);
      const baseline = await absent.save();
      const f = await fixture(name, options);
      const result = await f.save({ categorySource });

      assertSaved(result, f, save.remembered);
      assert.deepEqual(result, baseline);
      assert.deepEqual(f.inserts, absent.inserts);
      assert.deepEqual(f.logs, absent.logs);
      assert.deepEqual(
        f.queries.map((q) => `${q.table}.${q.operation}`),
        absent.queries.map((q) => `${q.table}.${q.operation}`),
      );
      assert.deepEqual(f.rpcCalls, []);
      // No recorder: the background work is the absent case's (the saver's
      // own push), nothing more.
      assert.equal(f.kept.length, absent.kept.length);
    });
  }

  test(`${name}: categoryAlreadyResolved keeps its meaning and is not a user choice`, async () => {
    for (const categorySource of [undefined, "suggested", "default"]) {
      const f = await fixture(name, { recording: "true", ...overrides() });
      const result = await f.save({
        categoryAlreadyResolved: true,
        ...(categorySource && { categorySource }),
      });
      assertSaved(result, f, save.picked);
      assert.deepEqual(f.rpcCalls, []);
      for (const table of OVERRIDE_READS)
        assert.deepEqual(f.reads(table), [], table);
    }
  });

  // ── "user": stored as chosen, recorded as evidence ─────────────────────

  test(`${name}: a category the user picked is stored as chosen and recorded once from the saved row`, async () => {
    const on = await fixture(name, { recording: "true", ...overrides() });
    const result = await on.save({ categorySource: "user" });

    assertSaved(result, on, save.picked);
    // Neither memory nor rules are even read.
    for (const table of OVERRIDE_READS)
      assert.deepEqual(on.reads(table), [], table);
    assert.deepEqual(on.rpcCalls, [expectedRecord()]);
    assert.equal(JSON.stringify(on.rpcCalls).includes(BODY_USER), false);
    assert.equal(on.signals.length, 1);
    assert.ok(on.signals[0] instanceof AbortSignal);
    assert.equal(on.catalogueReads.length, 2);
    // The keys are those of the row as stored, not of the raw request.
    assert.equal(on.inserts[0].merchant, body.merchant.trim());
    assert.equal(on.inserts[0].raw_text, body.description);

    // Recording changes neither the response nor anything the handler logs.
    const off = await fixture(name, { ...overrides() });
    const baseline = await off.save({ categorySource: "user" });
    assert.deepEqual(result, baseline);
    assert.deepEqual(on.inserts, off.inserts);
    assert.deepEqual(on.logs, off.logs);
    await assertNoUnhandledRejection();
  });

  for (const recording of [undefined, "false", "1", "TRUE"]) {
    test(`${name}: recording switch ${JSON.stringify(recording) ?? "unset"} stores the user's pick and records nothing`, async () => {
      const options = { recording, edgeRuntime: true, ...overrides() };
      const absent = await fixture(name, options);
      await absent.save();
      const f = await fixture(name, options);
      assertSaved(await f.save({ categorySource: "user" }), f, save.picked);
      assert.deepEqual(f.rpcCalls, []);
      assert.deepEqual(f.catalogueReads, []);
      // No recorder: the background work is that of a save without a pick
      // (the saver's own push), nothing more.
      assert.equal(f.kept.length, absent.kept.length);
    });
  }

  test(`${name}: the internal service's "user" is stored as sent but is not evidence`, async () => {
    const f = await fixture(name, { recording: "true", ...overrides() });
    const result = await f.save(
      { userId: SESSION_USER, categorySource: "user" },
      internalHeaders,
    );
    assertSaved(result, f, save.picked);
    assert.deepEqual(f.rpcCalls, []);
    assert.deepEqual(f.catalogueReads, []);
  });

  test(`${name}: a generic category is stored as chosen but never recorded`, async () => {
    for (const generic of ["other", " Other ", "miscellaneous"].concat(
      save.type === "expense" ? ["uncategorized"] : [],
    )) {
      const f = await fixture(name, {
        recording: "true",
        customCategories: [
          { name: "miscellaneous", transaction_type: save.type },
        ],
      });
      const result = await f.save({
        category: generic,
        categorySource: "user",
      });
      assertSaved(result, f, generic.trim().toLowerCase());
      assert.deepEqual(f.recorderCalls, [], generic);
    }
  });

  for (const [script, category, merchant, description] of [
    ["CJK", "保育料", "さくら保育園", "十月分の保育料"],
    ["Arabic", "مصاريف البيت", "مطعم   النور", "عشاء مع العائلة"],
    ["Devanagari", "घर का खर्च", "शर्मा किराना स्टोर", "दूध और सब्ज़ियाँ"],
  ]) {
    test(`${name}: a ${script} custom category, merchant and description are recorded by mechanical key`, async () => {
      const f = await fixture(name, {
        recording: "true",
        customCategories: [{ name: category, transaction_type: save.type }],
      });
      const result = await f.save({
        category,
        merchant,
        description,
        categorySource: "user",
      });
      assertSaved(result, f, category);
      assert.deepEqual(f.rpcCalls, [
        expectedRecord(category, { merchant, description }),
      ]);
      // Words stay distinct: combining marks are part of the key.
      assert.equal(
        f.rpcCalls[0].args.p_description_key.replace(/\s/gu, ""),
        description.normalize("NFKC").replace(/\s/gu, ""),
      );
    });
  }

  test(`${name}: when the recorder cannot read the user's categories the save is unchanged and nothing is recorded`, async () => {
    const f = await fixture(name, {
      recording: "true",
      // Without the catalogue the pick cannot be confirmed as one of the
      // user's categories, so it is not evidence.
      hiddenCatalog: () => ({ data: null, error: { code: "57014" } }),
    });
    const result = await f.save({
      category: "weekend treats",
      categorySource: "user",
    });
    assertSaved(result, f, "weekend treats");
    assert.deepEqual(f.recorderCalls, []);
    await assertNoUnhandledRejection();
  });

  // ── Recording can never change, fail or delay the save ─────────────────

  for (const [label, rpc] of [
    ["returns an error", async () => ({ data: null, error: { code: "42501" } })],
    ["rejects", () => Promise.reject(new Error("connection reset"))],
    [
      "throws",
      () => {
        throw new Error("client exploded");
      },
    ],
  ]) {
    test(`${name}: the save succeeds unchanged when the recorder ${label}`, async () => {
      const off = await fixture(name, {});
      const baseline = await off.save({ categorySource: "user" });
      const f = await fixture(name, { recording: "true", rpc });
      const result = await f.save({ categorySource: "user" });

      assertSaved(result, f, save.picked);
      assert.deepEqual(result, baseline);
      assert.equal(f.recorderCalls.length, 1);
      await assertNoUnhandledRejection();
    });
  }

  test(`${name}: with a background runtime the response does not wait for the recorder`, async () => {
    const absent = await fixture(name, { recording: "true", edgeRuntime: true });
    await absent.save();
    const gate = deferred();
    const f = await fixture(name, {
      recording: "true",
      edgeRuntime: true,
      rpc: () => gate.promise,
    });
    const result = await f.save({ categorySource: "user" });

    assertSaved(result, f, save.picked);
    assert.equal(f.recorderCalls.length, 1);
    // The recorder is one background task on top of the saver's own push.
    assert.equal(f.kept.length, absent.kept.length + 1);
    gate.resolve({ data: null, error: null });
    await Promise.all(f.kept);
    await assertNoUnhandledRejection();
  });

  test(`${name}: without a background runtime the save waits so the record is not cut off`, async () => {
    const gate = deferred();
    const f = await fixture(name, {
      recording: "true",
      rpc: () => gate.promise,
    });
    let settled = false;
    const pending = f.save({ categorySource: "user" }).then((result) => {
      settled = true;
      return result;
    });
    await settle();
    assert.equal(f.recorderCalls.length, 1);
    assert.equal(settled, false);
    gate.resolve({ data: null, error: null });
    assertSaved(await pending, f, save.picked);
  });

  test(`${name}: a failed or rejected save records nothing`, async () => {
    const failed = await fixture(name, {
      recording: "true",
      insertError: { code: "23514", message: "check violation" },
    });
    const result = await failed.save({ categorySource: "user" });
    assert.equal(result.status, 500);
    assert.deepEqual(failed.rpcCalls, []);

    const invalid = await fixture(name, { recording: "true" });
    const rejected = await invalid.save({
      category: "gro`ceries",
      categorySource: "user",
    });
    assert.equal(rejected.status, 400);
    assert.deepEqual(invalid.inserts, []);
    assert.deepEqual(invalid.rpcCalls, []);
  });

  test(`${name}: a keyed save records once, and its replay records nothing`, async () => {
    const created = await fixture(name, { recording: "true", ...overrides() });
    const result = await created.save({
      categorySource: "user",
      idempotencyKey: "save-1",
    });
    assertSaved(result, created, save.picked);
    assert.deepEqual(
      created.rpcCalls.map((call) => call.name),
      ["lookup_transaction_save_v1", "create_transaction_save_v1", RECORD_RPC],
    );
    assert.deepEqual(created.recorderCalls, [expectedRecord()]);

    const replayed = await fixture(name, {
      recording: "true",
      prior: {
        outcome: "duplicate",
        expense: { id: SAVED_ID, category: save.picked },
      },
    });
    const replay = await replayed.save({
      categorySource: "user",
      idempotencyKey: "save-1",
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);
    assert.deepEqual(replayed.inserts, []);
    assert.deepEqual(replayed.recorderCalls, []);
  });
}

test("save-expense: an assistant request's \"user\" is stored as sent but is not evidence", async () => {
  const f = await fixture("save-expense", {
    recording: "true",
    remaps: [rule("expense", "groceries", "car repairs")],
  });
  const result = await f.send(
    SAVES["save-expense"].body({ userId: undefined, categorySource: "user" }),
    assistantHeaders,
  );
  assertSaved(result, f, "groceries");
  assert.deepEqual(f.rpcCalls, []);
  assert.deepEqual(f.catalogueReads, []);
});

// ── The shared decision, called directly ────────────────────────────────────
// save-expense reaches an assistant request without a signed-in user, so the
// handler tests above cannot tell those two conditions apart. These do.

test("only the exact value \"user\" is a user category source", () => {
  assert.equal(isUserCategorySource("user"), true);
  for (const value of [undefined, null, "", "User", "user ", "suggested", "default", true, 1, ["user"]])
    assert.equal(isUserCategorySource(value), false, JSON.stringify(value));
});

test("the recording decision refuses every caller and row that is not a signed-in user's own pick", async () => {
  const rpcCalls = [];
  const supabase = {
    from: () => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        then: (resolve, reject) =>
          Promise.resolve({ data: [], error: null }).then(resolve, reject),
      };
      return chain;
    },
    rpc: (name, args) => {
      rpcCalls.push({ name, args });
      return Promise.resolve({ data: null, error: null });
    },
  };
  const row = {
    id: SAVED_ID,
    category: "groceries",
    merchant: "佐藤商店",
    raw_text: "牛乳と卵",
  };
  const ok = {
    supabase,
    categorySource: "user",
    isAuthenticatedUser: true,
    isAssistantRequest: false,
    userId: SESSION_USER,
    transactionType: "expense",
    savedTransaction: row,
  };
  const hadDeno = Object.hasOwn(globalThis, "Deno");
  const previousDeno = globalThis.Deno;
  let recording = "true";
  globalThis.Deno = {
    env: {
      get: (key) =>
        key === "CATEGORY_CHOICE_RECORDING_ENABLED" ? recording : undefined,
    },
  };
  try {
    for (const [label, change] of [
      ["assistant request", { isAssistantRequest: true }],
      ["internal service", { isAuthenticatedUser: false }],
      ["no user", { userId: null }],
      ["suggested", { categorySource: "suggested" }],
      ["default", { categorySource: "default" }],
      ["absent", { categorySource: undefined }],
      ["no saved row", { savedTransaction: null }],
      ["row without id", { savedTransaction: { ...row, id: undefined } }],
      ["row without category", { savedTransaction: { ...row, category: null } }],
      ["other", { savedTransaction: { ...row, category: "other" } }],
      ["uncategorized", { savedTransaction: { ...row, category: "Uncategorized" } }],
      ["miscellaneous", { savedTransaction: { ...row, category: "miscellaneous" } }],
      ["reserved placeholder", { savedTransaction: { ...row, category: "unknown" } }],
    ]) {
      assert.equal(
        scheduleManualCategoryChoiceRecording({ ...ok, ...change }),
        null,
        label,
      );
    }
    recording = "false";
    assert.equal(scheduleManualCategoryChoiceRecording(ok), null);
    assert.deepEqual(rpcCalls, []);

    recording = "true";
    const task = scheduleManualCategoryChoiceRecording(ok);
    assert.ok(task instanceof Promise);
    await task;
    assert.deepEqual(rpcCalls, [
      {
        name: RECORD_RPC,
        args: {
          p_user_id: SESSION_USER,
          p_expense_id: SAVED_ID,
          p_category: "groceries",
          p_previous_category: null,
          p_merchant_key: normalizeCategoryMatchKey(row.merchant),
          p_description_key: normalizeCategoryMatchKey(row.raw_text),
          p_source: "manual_entry",
        },
      },
    ]);
  } finally {
    if (hadDeno) globalThis.Deno = previousDeno;
    else delete globalThis.Deno;
  }
});
