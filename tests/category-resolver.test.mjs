import assert from "node:assert/strict";
import test from "node:test";
import {
  isCategoryResolverEnabledFor,
  resolveTransactionCategory,
} from "../supabase/functions/shared/category-resolver.ts";
import {
  normalizeCategoryMatchKey,
  normalizePreferenceMatchKey,
} from "../supabase/functions/shared/category-colors.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "99999999-9999-4999-8999-999999999999";
const SPACE = "22222222-2222-4222-8222-222222222222";
const OTHER_SPACE = "33333333-3333-4333-8333-333333333333";
const MERCHANT_ID = "44444444-4444-4444-8444-444444444444";

const PREFERENCES = "user_classification_preferences";
const REMEMBERED = "user_category_preferences";
const RULES = "user_category_remaps";
const MATCH = "match_user_category_choices";

const allowed = new Set([
  "groceries",
  "restaurants",
  "dining out",
  "car repairs",
  "car maintenance",
  "food & drinks",
  "rent",
  "保育料",
  "miscellaneous",
  "other",
  "uncategorized",
]);

/**
 * An in-memory service client. Reads apply the filters the resolver sends, so
 * a missing user or space filter shows up as a wrong result, and every query
 * is recorded for assertions. Any write fails the test.
 */
function fakeDb({
  preferences = [],
  remembered = [],
  rules = [],
  evidence = [],
  flag = false,
  fail = {},
} = {}) {
  const tables = {
    [PREFERENCES]: preferences,
    [REMEMBERED]: remembered,
    [RULES]: rules,
  };
  const queries = [];
  const rpcCalls = [];
  const bounded = [];
  const settle = (name, rows) => {
    const failure = fail[name];
    if (failure === "throw") throw new Error("connection reset");
    if (failure) return { data: null, error: failure };
    return { data: rows(), error: null };
  };
  return {
    queries,
    rpcCalls,
    bounded,
    reads: (table) => queries.filter((query) => query.table === table),
    from(table) {
      assert.ok(table in tables, `unexpected table ${table}`);
      const query = { table, filters: {}, tests: [] };
      queries.push(query);
      const filter = (operator, key, value, match) => {
        query.filters[key] = { operator, value };
        query.tests.push(match);
        return chain;
      };
      const rows = () => {
        let found = tables[table].filter((row) =>
          query.tests.every((match) => match(row)),
        );
        if (query.order)
          found = [...found].sort(
            (a, b) =>
              String(a[query.order.key]).localeCompare(
                String(b[query.order.key]),
              ) * (query.order.ascending ? 1 : -1),
          );
        return query.limit ? found.slice(0, query.limit) : found;
      };
      const chain = {
        select: () => chain,
        eq: (key, value) =>
          filter("eq", key, value, (row) => row[key] === value),
        is: (key, value) =>
          filter("is", key, value, (row) => (row[key] ?? null) === value),
        in: (key, values) =>
          filter("in", key, values, (row) => values.includes(row[key])),
        order: (key, { ascending }) => {
          query.order = { key, ascending };
          return chain;
        },
        limit: (count) => {
          query.limit = count;
          return chain;
        },
        abortSignal: (signal) => {
          assert.ok(signal instanceof AbortSignal);
          bounded.push(table);
          return chain;
        },
        maybeSingle: async () => {
          const result = settle(table, rows);
          return result.error
            ? result
            : { data: result.data[0] ?? null, error: null };
        },
        then: (resolve, reject) =>
          Promise.resolve()
            .then(() => settle(table, rows))
            .then(resolve, reject),
      };
      for (const write of ["insert", "update", "upsert", "delete"])
        chain[write] = () => assert.fail(`the resolver must not ${write}`);
      return chain;
    },
    rpc(name, args) {
      rpcCalls.push({ name, args });
      const run = () =>
        Promise.resolve().then(() =>
          settle(name, () => {
            if (name === MATCH) return evidence;
            if (name === "is_feature_enabled")
              return typeof flag === "function" ? flag(args) : flag;
            assert.fail(`unexpected rpc ${name}`);
          }),
        );
      return {
        abortSignal: (signal) => {
          assert.ok(signal instanceof AbortSignal);
          bounded.push(name);
          return run();
        },
        then: (resolve, reject) => run().then(resolve, reject),
      };
    },
  };
}

const preference = (fields) => ({
  id: "preference-1",
  user_id: USER,
  household_id: null,
  transaction_type: "expense",
  anchor_kind: "merchant",
  anchor_key: "corner shop",
  merchant_id: null,
  category_name: "groceries",
  updated_at: "2026-12-01T00:00:00Z",
  ...fields,
});
const rememberedRow = (fields) => ({
  user_id: USER,
  transaction_type: "expense",
  match_key: "corner shop weekly",
  category_name: "restaurants",
  is_user_confirmed: true,
  ...fields,
});
const rule = (from, to, fields = {}) => ({
  user_id: USER,
  transaction_type: "expense",
  from_category_name: from,
  to_category_name: to,
  held: false,
  ...fields,
});
const evidenceRow = (fields = {}) => ({
  category_name: "rent",
  merchant: "Corner Shop",
  raw_text: "Corner Shop – weekly",
  amount_cents: 4550,
  currency: "EUR",
  date: "2026-11-01",
  ...fields,
});

/** A model stand-in that records what the resolver handed it. */
function model(category, reviewed = true) {
  const calls = [];
  const classify = async (pastChoices) => {
    calls.push(pastChoices);
    return { category, reviewed };
  };
  return { calls, classify };
}

const resolve = (db, overrides = {}) =>
  resolveTransactionCategory({
    supabase: db,
    userId: USER,
    householdId: null,
    transactionType: "expense",
    allowed,
    transaction: {
      merchant: "Corner Shop",
      description: "Corner Shop – weekly",
      amount: 45.5,
      currency: "EUR",
      date: "2026-12-09",
    },
    ...overrides,
  });

async function captureWarnings(run) {
  const logs = [];
  const warn = console.warn;
  console.warn = (...args) => logs.push(JSON.stringify(args));
  try {
    return { result: await run(), logs };
  } finally {
    console.warn = warn;
  }
}

async function withMode(mode, run) {
  const original = globalThis.Deno;
  globalThis.Deno = {
    env: {
      get: (key) => (key === "CATEGORY_RESOLVER_MODE" ? mode : undefined),
    },
  };
  try {
    return await run();
  } finally {
    if (original === undefined) delete globalThis.Deno;
    else globalThis.Deno = original;
  }
}

// ── Tier 1: the user's explicit category ────────────────────────────────

test("an explicit category is never overridden and needs no lookup or model call", async () => {
  const db = fakeDb({
    preferences: [preference()],
    remembered: [rememberedRow()],
    rules: [rule("car repairs", "restaurants")],
    evidence: [evidenceRow()],
  });
  const ai = model("rent");
  const result = await resolve(db, {
    explicitCategory: "  Car Repairs ",
    hint: { category: "food & drinks", verified: true },
    classify: ai.classify,
  });
  assert.equal(result.category, "car repairs");
  assert.equal(result.origin, "explicit");
  assert.equal(db.queries.length + db.rpcCalls.length, 0);
  assert.equal(ai.calls.length, 0);
});

test("an explicit category outside the allowed set is ignored and reported, never stored", async () => {
  for (const explicitCategory of ["hidden category", "car", "`rent`"]) {
    const result = await resolve(fakeDb({ preferences: [preference()] }), {
      explicitCategory,
    });
    assert.equal(result.origin, "preference");
    assert.equal(result.category, "groceries");
    assert.equal(result.log.explicitIgnored, true);
  }
  const blank = await resolve(fakeDb(), { explicitCategory: "  " });
  assert.equal(blank.log.explicitIgnored, false);
});

// ── Tier 2: learned preference, then the legacy remembered description ──

test("a preference beats the remembered description, the model and every rule", async () => {
  const db = fakeDb({
    preferences: [preference()],
    remembered: [rememberedRow()],
    rules: [rule("groceries", "car repairs"), rule("rent", "car repairs")],
    evidence: [evidenceRow()],
  });
  const ai = model("rent");
  const result = await resolve(db, {
    hint: { category: "rent", verified: true },
    classify: ai.classify,
  });
  assert.deepEqual(
    [result.category, result.origin, result.log.preferenceId],
    ["groceries", "preference", "preference-1"],
  );
  assert.equal(ai.calls.length, 0);
  assert.equal(result.log.classifyCalled, false);
  // The preference's own category is never looked up as a rule source.
  assert.ok(
    db
      .reads(RULES)
      .every((query) => query.filters.from_category_name.value === "rent"),
  );
});

test("the legacy remembered description beats the model and is not rule input", async () => {
  const db = fakeDb({
    remembered: [rememberedRow()],
    rules: [rule("restaurants", "car repairs")],
  });
  const ai = model("rent");
  const result = await resolve(db, { classify: ai.classify });
  assert.deepEqual(
    [result.category, result.origin],
    ["restaurants", "remembered_description"],
  );
  assert.equal(ai.calls.length, 0);
  assert.equal(db.reads(RULES).length, 0);
  // Legacy memory stays per user across spaces: no space filter is sent.
  const [read] = db.reads(REMEMBERED);
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(read.filters).map(([key, { value }]) => [key, value]),
    ),
    {
      user_id: USER,
      transaction_type: "expense",
      match_key: "corner shop weekly",
      is_user_confirmed: true,
    },
  );
  const shared = await resolve(fakeDb({ remembered: [rememberedRow()] }), {
    householdId: SPACE,
  });
  assert.equal(shared.origin, "remembered_description");
});

test("preference lookups are filtered by user, space and type", async () => {
  for (const householdId of [null, SPACE]) {
    const db = fakeDb();
    await resolve(db, {
      householdId,
      transaction: {
        merchant: "Corner Shop",
        merchantId: MERCHANT_ID,
        description: "weekly",
      },
    });
    const reads = db.reads(PREFERENCES);
    assert.equal(reads.length, 2);
    for (const read of reads) {
      assert.deepEqual(read.filters.user_id, { operator: "eq", value: USER });
      assert.deepEqual(read.filters.transaction_type, {
        operator: "eq",
        value: "expense",
      });
      assert.deepEqual(
        read.filters.household_id,
        householdId
          ? { operator: "eq", value: SPACE }
          : { operator: "is", value: null },
      );
    }
    assert.deepEqual(
      reads.map((read) => read.filters.anchor_key?.value ?? null),
      [["corner shop", "weekly"], null],
    );
    assert.equal(reads[1].filters.merchant_id.value, MERCHANT_ID);
  }
});

test("a preference from another space, user or type never applies", async () => {
  const foreign = [
    preference({ household_id: OTHER_SPACE }),
    preference({ user_id: OTHER_USER }),
    preference({ transaction_type: "income" }),
  ];
  for (const householdId of [null, SPACE]) {
    const result = await resolve(
      fakeDb({
        preferences: [
          ...foreign,
          // The other half of the personal/shared boundary.
          preference({ household_id: householdId ? null : SPACE }),
        ],
      }),
      { householdId },
    );
    assert.deepEqual([result.category, result.origin], ["other", "fallback"]);
  }
  const own = await resolve(
    fakeDb({ preferences: [...foreign, preference({ household_id: SPACE })] }),
    { householdId: SPACE },
  );
  assert.equal(own.origin, "preference");
});

test("a preference whose category is hidden is skipped, not deleted", async () => {
  const preferences = [
    preference({ category_name: "pet food" }),
    preference({
      id: "preference-2",
      anchor_kind: "description",
      anchor_key: "corner shop weekly",
      category_name: "rent",
    }),
  ];
  const next = await resolve(fakeDb({ preferences }));
  assert.deepEqual(
    [next.category, next.origin, next.log.preferenceId],
    ["rent", "preference", "preference-2"],
  );

  const legacy = await resolve(
    fakeDb({ preferences: [preferences[0]], remembered: [rememberedRow()] }),
  );
  assert.equal(legacy.origin, "remembered_description");

  const ai = model("rent");
  const modelled = await resolve(fakeDb({ preferences: [preferences[0]] }), {
    classify: ai.classify,
  });
  assert.deepEqual([modelled.category, modelled.origin], ["rent", "ai"]);
  assert.equal(preferences.length, 2);
});

test("a hidden remembered description falls through to the model", async () => {
  const ai = model("rent");
  const result = await resolve(
    fakeDb({ remembered: [rememberedRow({ category_name: "pet food" })] }),
    { classify: ai.classify },
  );
  assert.deepEqual([result.category, result.origin], ["rent", "ai"]);
});

test("the merchant anchor wins over the description anchor, and anchor kinds never cross", async () => {
  const both = await resolve(
    fakeDb({
      preferences: [
        preference({
          id: "by-description",
          anchor_kind: "description",
          anchor_key: "corner shop weekly",
          category_name: "rent",
        }),
        preference({ id: "by-merchant" }),
      ],
    }),
  );
  assert.equal(both.log.preferenceId, "by-merchant");

  // A description preference whose key equals this merchant's key is a
  // different anchor, and the reverse.
  const crossed = await resolve(
    fakeDb({
      preferences: [
        preference({ anchor_kind: "description" }),
        preference({ anchor_key: "corner shop weekly" }),
      ],
    }),
  );
  assert.equal(crossed.origin, "fallback");
});

test("a canonical merchant id matches before the merchant key", async () => {
  const transaction = {
    merchant: "Corner Shop #12",
    merchantId: MERCHANT_ID,
    description: "",
  };
  const byId = await resolve(
    fakeDb({
      preferences: [
        preference({
          id: "by-key",
          anchor_key: "corner shop 12",
          category_name: "rent",
        }),
        preference({ id: "by-id", merchant_id: MERCHANT_ID }),
      ],
    }),
    { transaction },
  );
  assert.equal(byId.log.preferenceId, "by-id");

  const newest = await resolve(
    fakeDb({
      preferences: [
        preference({ id: "older", merchant_id: MERCHANT_ID }),
        preference({
          id: "newer",
          anchor_key: "corner shop main",
          merchant_id: MERCHANT_ID,
          updated_at: "2026-12-05T00:00:00Z",
        }),
      ],
    }),
    { transaction },
  );
  assert.equal(newest.log.preferenceId, "newer");

  const keyOnly = await resolve(
    fakeDb({
      preferences: [preference({ id: "by-key", anchor_key: "corner shop 12" })],
    }),
    { transaction },
  );
  assert.equal(keyOnly.log.preferenceId, "by-key");
});

// ── Tier 3: the model, with this space's matching evidence ──────────────

test("the model answer is used when nothing is remembered", async () => {
  const ai = model("Rent");
  const result = await resolve(fakeDb(), { classify: ai.classify });
  assert.deepEqual([result.category, result.origin], ["rent", "ai"]);
  assert.equal(result.log.classifyCalled, true);
});

test("evidence reaches the model only when the match returns rows", async () => {
  const none = model("rent");
  const empty = await resolve(fakeDb(), { classify: none.classify });
  assert.deepEqual(none.calls, [undefined]);
  assert.equal(empty.log.evidenceCount, 0);

  const db = fakeDb({
    evidence: [
      evidenceRow(),
      evidenceRow({ category_name: "pet food" }),
      evidenceRow({ category_name: null }),
      evidenceRow({
        category_name: "保育料",
        merchant: null,
        raw_text: "  ",
        amount_cents: null,
        currency: null,
        date: null,
      }),
    ],
  });
  const ai = model("rent");
  const result = await resolve(db, {
    householdId: SPACE,
    transaction: {
      merchant: "Corner Shop",
      merchantId: MERCHANT_ID,
      description: "Corner Shop – weekly",
    },
    classify: ai.classify,
  });
  assert.deepEqual(db.rpcCalls, [
    {
      name: MATCH,
      args: {
        p_user_id: USER,
        p_household_id: SPACE,
        p_transaction_type: "expense",
        p_merchant_id: MERCHANT_ID,
        p_merchant_key: "corner shop",
        p_description_key: "corner shop weekly",
        // Read wider than the six sent, so hidden categories use no places.
        p_limit: 24,
      },
    },
  ]);
  assert.deepEqual(ai.calls, [
    [
      {
        category: "rent",
        merchant: "Corner Shop",
        description: "Corner Shop – weekly",
        amount: 45.5,
        currency: "EUR",
        date: "2026-11-01",
      },
      {
        category: "保育料",
        merchant: null,
        description: null,
        amount: null,
        currency: null,
        date: null,
      },
    ],
  ]);
  assert.equal(result.log.evidenceCount, 2);

  // Evidence whose categories are all hidden is no evidence.
  const hidden = model("rent");
  await resolve(
    fakeDb({ evidence: [evidenceRow({ category_name: "pet food" })] }),
    { classify: hidden.classify },
  );
  assert.deepEqual(hidden.calls, [undefined]);
});

test("at most six past choices are passed, in the database's order", async () => {
  const ai = model("rent");
  await resolve(
    fakeDb({
      evidence: Array.from({ length: 9 }, (_, index) =>
        evidenceRow({ date: `2026-11-0${index + 1}` }),
      ),
    }),
    { classify: ai.classify },
  );
  assert.deepEqual(
    ai.calls[0].map((choice) => choice.date),
    ["01", "02", "03", "04", "05", "06"].map((day) => `2026-11-${day}`),
  );
});

test("the personal space asks for personal evidence only", async () => {
  const db = fakeDb();
  await resolve(db, { classify: model("rent").classify });
  assert.equal(db.rpcCalls[0].args.p_household_id, null);
  assert.equal(db.rpcCalls[0].args.p_user_id, USER);
});

test("without a classify callback there is no model call and no evidence read", async () => {
  const db = fakeDb({ evidence: [evidenceRow()] });
  const result = await resolve(db, {
    hint: { category: "dining out", verified: false },
  });
  assert.deepEqual(
    [result.category, result.origin],
    ["dining out", "fallback"],
  );
  assert.equal(result.log.classifyCalled, false);
  assert.equal(db.rpcCalls.length, 0);
  assert.equal(db.reads(RULES).length, 0);

  const bare = await resolve(fakeDb());
  assert.deepEqual([bare.category, bare.origin], ["other", "fallback"]);
});

test("a transaction with no text and no merchant makes no anchor lookup", async () => {
  const db = fakeDb({ evidence: [evidenceRow()] });
  const ai = model("rent");
  const result = await resolve(db, {
    transaction: { merchant: " – ", description: null },
    classify: ai.classify,
  });
  assert.equal(result.origin, "ai");
  assert.equal(db.queries.length, 1);
  assert.equal(db.queries[0].table, RULES);
  assert.equal(db.rpcCalls.length, 0);
  assert.deepEqual(ai.calls, [undefined]);
});

// ── Verified and unverified hints, as save-wallet-transaction treats them ──

test("a verified specific hint stands in for the model answer", async () => {
  const db = fakeDb({ evidence: [evidenceRow()] });
  const ai = model("rent");
  const result = await resolve(db, {
    hint: { category: "Car Maintenance", verified: true },
    classify: ai.classify,
  });
  assert.deepEqual([result.category, result.origin], ["car maintenance", "ai"]);
  assert.equal(ai.calls.length, 0);
  // No model will be asked, so no evidence is fetched for it.
  assert.equal(db.rpcCalls.length, 0);
});

test("a verified hint's rule applies once, even when its source is now hidden", async () => {
  for (const [hint, rules, expected] of [
    ["car repairs", [rule("car repairs", "food & drinks")], "food & drinks"],
    ["pet food", [rule("pet food", "groceries")], "groceries"],
  ]) {
    const ai = model("rent");
    const result = await resolve(
      fakeDb({ rules: [...rules, rule(expected, "rent")] }),
      { hint: { category: hint, verified: true }, classify: ai.classify },
    );
    assert.deepEqual([result.category, result.origin], [expected, "rule"]);
    assert.equal(ai.calls.length, 0);
  }
});

test("a verified hint that is hidden or generic is reconsidered by the model", async () => {
  for (const hint of ["pet food", "other"]) {
    const db = fakeDb({ rules: [rule("rent", "groceries")] });
    const ai = model("rent");
    const result = await resolve(db, {
      hint: { category: hint, verified: true },
      classify: ai.classify,
    });
    assert.deepEqual([result.category, result.origin], ["groceries", "rule"]);
    assert.equal(ai.calls.length, 1);
  }
  // The same label the hint carried has no rule: it is not read twice.
  const db = fakeDb();
  const result = await resolve(db, {
    hint: { category: "other", verified: true },
    classify: model("other").classify,
  });
  assert.deepEqual([result.category, result.origin], ["other", "ai"]);
  assert.equal(db.reads(RULES).length, 1);
});

test("without a model, a verified allowed hint is the answer even when generic", async () => {
  const generic = await resolve(fakeDb(), {
    hint: { category: "other", verified: true },
  });
  assert.deepEqual([generic.category, generic.origin], ["other", "ai"]);
  const ruled = await resolve(
    fakeDb({ rules: [rule("miscellaneous", "groceries")] }),
    { hint: { category: "miscellaneous", verified: true } },
  );
  assert.deepEqual([ruled.category, ruled.origin], ["groceries", "rule"]);
  const hidden = await resolve(fakeDb(), {
    hint: { category: "pet food", verified: true },
  });
  assert.deepEqual([hidden.category, hidden.origin], ["other", "fallback"]);
});

test("an unverified hint cannot trigger its rule before review", async () => {
  const db = fakeDb({ rules: [rule("car repairs", "food & drinks")] });
  const ai = model("groceries");
  const result = await resolve(db, {
    hint: { category: "car repairs" },
    classify: ai.classify,
  });
  assert.deepEqual([result.category, result.origin], ["groceries", "ai"]);
  assert.equal(ai.calls.length, 1);
  assert.deepEqual(
    db.reads(RULES).map((query) => query.filters.from_category_name.value),
    ["groceries"],
  );
});

// ── Tier 4: one rule, on a reviewed answer only ─────────────────────────

test("a rule applies once to a reviewed model answer and never chains", async () => {
  const db = fakeDb({
    rules: [
      rule("car repairs", "groceries", { user_id: OTHER_USER }),
      rule("car repairs", "rent", { transaction_type: "income" }),
      rule("car repairs", "food & drinks"),
      rule("food & drinks", "groceries"),
    ],
  });
  const result = await resolve(db, {
    classify: model("car repairs").classify,
  });
  assert.deepEqual([result.category, result.origin], ["food & drinks", "rule"]);
  const [read] = db.reads(RULES);
  assert.equal(db.reads(RULES).length, 1);
  assert.deepEqual(
    [read.filters.user_id.value, read.filters.transaction_type.value],
    [USER, "expense"],
  );
  // Rules are per user across spaces: no space filter.
  assert.equal("household_id" in read.filters, false);
});

test("a held rule, a hidden target and a self rule are not applied", async () => {
  for (const rules of [
    [rule("car repairs", "groceries", { held: true })],
    [rule("car repairs", "pet food")],
    [rule("car repairs", "car repairs")],
    [rule("car repairs", null)],
  ]) {
    const result = await resolve(fakeDb({ rules }), {
      classify: model("car repairs").classify,
    });
    assert.deepEqual([result.category, result.origin], ["car repairs", "ai"]);
  }
  // A database without the column yet has no held rules.
  const legacyRow = rule("car repairs", "groceries");
  delete legacyRow.held;
  const result = await resolve(fakeDb({ rules: [legacyRow] }), {
    classify: model("car repairs").classify,
  });
  assert.equal(result.origin, "rule");
});

test("a reviewed generic answer can still feed the user's rule", async () => {
  const result = await resolve(
    fakeDb({ rules: [rule("other", "groceries")] }),
    {
      classify: model("other").classify,
    },
  );
  assert.deepEqual([result.category, result.origin], ["groceries", "rule"]);
});

// ── Tier 5: fallback ────────────────────────────────────────────────────

test("an unavailable review preserves a usable hint without activating its rule", async () => {
  const db = fakeDb({ rules: [rule("car maintenance", "groceries")] });
  const result = await resolve(db, {
    hint: { category: "car maintenance" },
    classify: model("car maintenance", false).classify,
  });
  assert.deepEqual(
    [result.category, result.origin],
    ["car maintenance", "fallback"],
  );
  assert.equal(db.reads(RULES).length, 0);
});

test("a failed or invalid model answer falls back to a usable hint, otherwise other", async () => {
  for (const [answer, reviewed] of [
    [null, false],
    ["other", false],
    ["invented", true],
    ["car", true],
    [42, true],
  ]) {
    const db = fakeDb({ rules: [rule("other", "groceries")] });
    const plain = await resolve(db, {
      classify: model(answer, reviewed).classify,
    });
    assert.deepEqual([plain.category, plain.origin], ["other", "fallback"]);
    assert.equal(db.reads(RULES).length, 0);

    const hinted = await resolve(fakeDb(), {
      hint: { category: "dining out" },
      classify: model(answer, reviewed).classify,
    });
    assert.deepEqual(
      [hinted.category, hinted.origin],
      ["dining out", "fallback"],
    );
  }
  // A hint that is hidden, generic or not a label is not usable.
  for (const hint of ["pet food", "uncategorized", "", null, "`rent`"]) {
    const result = await resolve(fakeDb(), {
      hint: { category: hint },
      classify: model(null, false).classify,
    });
    assert.deepEqual([result.category, result.origin], ["other", "fallback"]);
  }
});

test("a classify failure is the entry point's own error and is not swallowed", async () => {
  await assert.rejects(
    resolve(fakeDb(), {
      classify: async () => {
        throw new Error("entry point failure");
      },
    }),
    /entry point failure/,
  );
});

// ── Failure policy ──────────────────────────────────────────────────────

test("new lookups degrade to nothing found and log a code only", async () => {
  const secret = "Corner Shop";
  for (const failure of [{ code: "42P01", message: secret }, "throw"]) {
    const db = fakeDb({
      preferences: [preference()],
      evidence: [evidenceRow()],
      rules: [rule("rent", "groceries")],
      fail: { [PREFERENCES]: failure, [MATCH]: failure },
    });
    const ai = model("rent");
    const { result, logs } = await captureWarnings(() =>
      resolve(db, { classify: ai.classify }),
    );
    // The save proceeds exactly as it would with nothing learned.
    assert.deepEqual([result.category, result.origin], ["groceries", "rule"]);
    assert.deepEqual(ai.calls, [undefined]);
    assert.deepEqual(result.log.degraded.sort(), ["evidence", "preferences"]);
    assert.equal(logs.length, 2);
    for (const line of logs) {
      assert.ok(!line.includes(secret) && !line.includes("connection"));
      assert.match(line, /"code":"(42P01|unknown)"/);
    }
  }
});

test("a new lookup returning no rows array is treated as a failure, not as data", async () => {
  const db = fakeDb();
  db.rpc = () => Promise.resolve({ data: null, error: null });
  const ai = model("rent");
  const { result } = await captureWarnings(() =>
    resolve(db, { classify: ai.classify }),
  );
  assert.deepEqual(ai.calls, [undefined]);
  assert.deepEqual(result.log.degraded, ["evidence"]);
});

test("new lookups are bounded in time; today's lookups are left as they are", async () => {
  const db = fakeDb({ rules: [rule("rent", "groceries")] });
  await resolve(db, {
    transaction: {
      merchant: "Corner Shop",
      merchantId: MERCHANT_ID,
      description: "weekly",
    },
    classify: model("rent").classify,
  });
  assert.deepEqual(db.bounded.sort(), [MATCH, PREFERENCES, PREFERENCES]);
});

test("lookups that exist today still fail closed", async () => {
  const failure = { code: "57014", message: "timeout" };
  await assert.rejects(
    resolve(fakeDb({ fail: { [REMEMBERED]: failure } }), {
      classify: model("rent").classify,
    }),
    (error) => error === failure,
  );
  await assert.rejects(
    resolve(fakeDb({ fail: { [RULES]: failure } }), {
      classify: model("rent").classify,
    }),
    (error) => error === failure,
  );
  await assert.rejects(
    resolve(fakeDb({ fail: { [RULES]: failure } }), {
      hint: { category: "rent", verified: true },
    }),
    (error) => error === failure,
  );
});

// ── Round trips and logging ─────────────────────────────────────────────

test("lookups before the model run as one parallel batch", async () => {
  const db = fakeDb({ rules: [rule("rent", "groceries")] });
  const started = [];
  let modelStartedAfter = null;
  const from = db.from.bind(db);
  const rpc = db.rpc.bind(db);
  db.from = (table) => (started.push(table), from(table));
  db.rpc = (name, args) => (started.push(name), rpc(name, args));
  const result = await resolve(db, {
    transaction: {
      merchant: "Corner Shop",
      merchantId: MERCHANT_ID,
      description: "weekly",
    },
    hint: { category: "pet food", verified: true },
    classify: async () => {
      modelStartedAfter = [...started];
      return { category: "rent", reviewed: true };
    },
  });
  assert.equal(result.origin, "rule");
  // Everything before the model is issued in the same tick, unawaited.
  assert.deepEqual(
    modelStartedAfter.sort(),
    [MATCH, PREFERENCES, PREFERENCES, REMEMBERED, RULES].sort(),
  );
  // Only the rule for the reviewed answer follows the model.
  assert.deepEqual(started.slice(modelStartedAfter.length), [RULES]);
});

test("the returned log block carries ids and counts, never content", async () => {
  const db = fakeDb({ evidence: [evidenceRow()] });
  const result = await resolve(db, { classify: model("rent").classify });
  assert.deepEqual(result.log, {
    preferenceId: null,
    evidenceCount: 1,
    classifyCalled: true,
    explicitIgnored: false,
    degraded: [],
  });
  const text = JSON.stringify(result.log).toLowerCase();
  for (const content of ["corner", "weekly", "rent", "45.5"])
    assert.ok(!text.includes(content));
});

// ── Languages and scripts ───────────────────────────────────────────────

for (const [script, stored, incoming, note] of [
  ["han", "佐藤商店　本店", "  佐藤商店 本店  ", "牛乳と卵"],
  ["arabic", "مخبز الأمل", "مخبز   الأمل!", "خبز ٢٠ ريال"],
  ["devanagari", "शर्मा किराना स्टोर", "शर्मा किराना स्टोर।", "दूध और अंडे"],
  ["thai", "ร้านกาแฟสมชาย", " ร้านกาแฟสมชาย ", "กาแฟเย็น ๒ แก้ว"],
  ["cyrillic", "Булочная №1", "«БУЛОЧНАЯ  №1»", "хлеб и молоко"],
]) {
  test(`${script} merchants and descriptions match by mechanical key only`, async () => {
    const merchantKey = normalizeCategoryMatchKey(stored);
    const descriptionKey = normalizeCategoryMatchKey(`${incoming} – ${note}`);
    assert.ok(merchantKey && descriptionKey);
    const transaction = {
      merchant: incoming,
      description: `${incoming} – ${note}`,
    };

    const byMerchant = await resolve(
      fakeDb({ preferences: [preference({ anchor_key: merchantKey })] }),
      { transaction },
    );
    assert.equal(byMerchant.origin, "preference");

    const byDescription = await resolve(
      fakeDb({
        preferences: [
          preference({
            anchor_kind: "description",
            anchor_key: descriptionKey,
            category_name: "保育料",
          }),
        ],
      }),
      { transaction },
    );
    assert.deepEqual(
      [byDescription.category, byDescription.origin],
      ["保育料", "preference"],
    );

    // Older remembered descriptions were stored with the older key, which the
    // legacy lookup still uses, so existing rows keep matching.
    const legacy = await resolve(
      fakeDb({
        remembered: [
          rememberedRow({
            match_key: normalizePreferenceMatchKey(`${incoming} – ${note}`),
          }),
        ],
      }),
      { transaction },
    );
    assert.equal(legacy.origin, "remembered_description");

    // A different merchant in the same script does not match.
    const different = await resolve(
      fakeDb({ preferences: [preference({ anchor_key: merchantKey })] }),
      { transaction: { merchant: `${note}`, description: note } },
    );
    assert.equal(different.origin, "fallback");

    const db = fakeDb({
      evidence: [evidenceRow({ merchant: stored, raw_text: note })],
    });
    const ai = model("保育料");
    const modelled = await resolve(db, { transaction, classify: ai.classify });
    assert.deepEqual([modelled.category, modelled.origin], ["保育料", "ai"]);
    assert.equal(db.rpcCalls[0].args.p_merchant_key, merchantKey);
    assert.equal(db.rpcCalls[0].args.p_description_key, descriptionKey);
    // Text reaches the model as the user wrote it, not as a key.
    assert.equal(ai.calls[0][0].merchant, stored);
    assert.equal(ai.calls[0][0].description, note);
  });
}

// ── The switch ──────────────────────────────────────────────────────────

test("the resolver is off unless the mode is exactly on", async () => {
  for (const mode of [
    undefined,
    "",
    "off",
    "true",
    "ON",
    " on",
    "1",
    "flags",
  ]) {
    const db = fakeDb({ flag: true });
    assert.equal(
      await withMode(mode, () =>
        isCategoryResolverEnabledFor({ supabase: db, userId: USER }),
      ),
      false,
      `mode ${JSON.stringify(mode)}`,
    );
    assert.equal(db.rpcCalls.length, 0);
  }
  const db = fakeDb();
  assert.equal(
    await withMode("on", () =>
      isCategoryResolverEnabledFor({ supabase: db, userId: USER }),
    ),
    true,
  );
  assert.equal(db.rpcCalls.length, 0);
  // No runtime environment at all means off.
  assert.equal(
    await isCategoryResolverEnabledFor({ supabase: fakeDb(), userId: USER }),
    false,
  );
});

test("flag mode asks the feature flag for this user, bounded in time", async () => {
  const db = fakeDb({ flag: (args) => args.user_id === USER });
  const enabled = (userId) =>
    withMode("flag", () =>
      isCategoryResolverEnabledFor({ supabase: db, userId }),
    );
  assert.equal(await enabled(USER), true);
  assert.equal(await enabled(OTHER_USER), false);
  assert.deepEqual(db.rpcCalls[0], {
    name: "is_feature_enabled",
    args: {
      feature_key: "category_resolver",
      user_id: USER,
      check_environment: "production",
    },
  });
  assert.deepEqual(db.bounded, ["is_feature_enabled", "is_feature_enabled"]);
  // No user means no flag lookup and off.
  assert.equal(await enabled(null), false);
  assert.equal(db.rpcCalls.length, 2);
});

test("flag mode is off on any error or non-boolean answer", async () => {
  for (const options of [
    { fail: { is_feature_enabled: { code: "PGRST202", message: "missing" } } },
    { fail: { is_feature_enabled: "throw" } },
    { flag: null },
    { flag: "true" },
    { flag: 1 },
    { flag: false },
  ]) {
    const { result, logs } = await captureWarnings(() =>
      withMode("flag", () =>
        isCategoryResolverEnabledFor({
          supabase: fakeDb(options),
          userId: USER,
        }),
      ),
    );
    assert.equal(result, false);
    assert.equal(logs.length, options.fail ? 1 : 0);
    for (const line of logs) assert.ok(!line.includes("missing"));
  }
  // A client without rpc at all is an error, hence off.
  assert.equal(
    await withMode("flag", async () => {
      const { result } = await captureWarnings(() =>
        isCategoryResolverEnabledFor({ supabase: {}, userId: USER }),
      );
      return result;
    }),
    false,
  );
});
