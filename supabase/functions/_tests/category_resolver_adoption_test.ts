/// <reference lib="deno.ns" />

// Adoption of the shared category resolver in the analysis, interactive and
// batch paths. Models and the database are fakes: no network, no credentials.

import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  type ExpenseItem,
  finalizeAnalyzedCategories,
} from "../shared/analyze-core.ts";
import * as categoryKeys from "../shared/category-colors.ts";
import {
  type CategoryContext,
  type CategoryResolverSession,
  openCategoryResolverSession,
} from "../shared/category-resolution.ts";
import { runInteractiveTransactionAnalysis } from "../shared/interactive-transaction-analysis.ts";
import type { InteractiveContext } from "../shared/interactive-transaction-contract.ts";
import {
  resolveBatchCategoryForStorage,
  resolveBatchCategoryWithResolver,
} from "../save-transactions-batch/request-normalization.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "99999999-9999-4999-8999-999999999999";
const SPACE = "22222222-2222-4222-8222-222222222222";
const OTHER_SPACE = "33333333-3333-4333-8333-333333333333";
const MERCHANT_ID = "44444444-4444-4444-8444-444444444444";

const PREFERENCES = "user_classification_preferences";
const RULES = "user_category_remaps";
const MATCH = "match_user_category_choices";

const EXPENSE = [
  "coffee & tea",
  "groceries",
  "restaurants",
  "takeout & delivery",
  "taxi & ride apps",
  "保育料",
  "other",
  "uncategorized",
];
const INCOME = ["salary", "refund", "other"];

type Row = Record<string, unknown>;

/** Every mechanical key a store may hold for this text, old and new. */
function keysOf(text: string): string[] {
  const optional = (
    categoryKeys as unknown as Record<
      string,
      ((raw: string) => string | null) | undefined
    >
  ).normalizeCategoryMatchKey;
  return [
    ...new Set(
      [categoryKeys.normalizePreferenceMatchKey(text), optional?.(text)].filter(
        (key): key is string => Boolean(key),
      ),
    ),
  ];
}

let nextId = 0;
/** Learned preference rows ("always use C for this merchant/description"). */
function learned(fields: {
  merchant?: string;
  description?: string;
  category: string;
  household?: string | null;
  user?: string;
  type?: "expense" | "income";
  merchantId?: string | null;
}): Row[] {
  const kind = fields.merchant !== undefined ? "merchant" : "description";
  return keysOf(fields.merchant ?? fields.description ?? "").map((key) => ({
    id: `preference-${++nextId}`,
    user_id: fields.user ?? USER,
    household_id: fields.household ?? null,
    transaction_type: fields.type ?? "expense",
    anchor_kind: kind,
    anchor_key: key,
    merchant_id: fields.merchantId ?? null,
    label: fields.merchant ?? fields.description,
    category_name: fields.category,
    updated_at: "2026-12-01T00:00:00Z",
  }));
}

/** A legacy remembered description, as the category context loads it. */
const remembered = (
  description: string,
  category: string,
  type: "expense" | "income" = "expense",
) => ({
  transaction_type: type,
  match_key: categoryKeys.normalizePreferenceMatchKey(description)!,
  category_name: category,
  use_count: 1,
  last_used_at: null,
  is_user_confirmed: true,
});

const rule = (from: string, to: string, extra: Row = {}) => ({
  user_id: USER,
  transaction_type: "expense",
  from_category_name: from,
  to_category_name: to,
  use_count: 1,
  last_used_at: null,
  ...extra,
});

/** One of the user's earlier explicit choices, as the match function sees it. */
function choice(fields: {
  merchant?: string;
  description?: string;
  category: string;
  household?: string | null;
  user?: string;
}): Row {
  return {
    user_id: fields.user ?? USER,
    household_id: fields.household ?? null,
    transaction_type: "expense",
    merchant_keys: fields.merchant ? keysOf(fields.merchant) : [],
    description_keys: fields.description ? keysOf(fields.description) : [],
    category_name: fields.category,
    merchant: fields.merchant ?? null,
    raw_text: fields.description ?? null,
    amount_cents: 1250,
    currency: "EUR",
    date: "2026-11-30",
  };
}

/**
 * An in-memory service client. Reads apply exactly the filters they are sent,
 * so a missing user or space filter shows up as a wrong result. Every read is
 * recorded; any write fails the test.
 */
function fakeDb(
  seed: {
    preferences?: Row[];
    rules?: Row[];
    choices?: Row[];
    flag?: unknown;
    fail?: Record<string, unknown>;
    /** A row limit the API applies to every read, as PostgREST can. */
    maxRows?: number;
  } = {},
) {
  const tables: Record<string, Row[]> = {
    [PREFERENCES]: seed.preferences ?? [],
    [RULES]: seed.rules ?? [],
  };
  const queries: Array<{ table: string; filters: Record<string, unknown> }> =
    [];
  const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const failure = (name: string) => seed.fail?.[name];
  return {
    queries,
    rpcCalls,
    reads: (table: string) =>
      queries.filter((query) => query.table === table).length,
    evidenceCalls: () => rpcCalls.filter((call) => call.name === MATCH),
    from(table: string) {
      assert(table in tables, `unexpected table ${table}`);
      const query = { table, filters: {} as Record<string, unknown> };
      queries.push(query);
      const tests: Array<(row: Row) => boolean> = [];
      let order: { key: string; ascending: boolean } | null = null;
      let limit: number | null = null;
      let single = false;
      const run = () => {
        if (failure(table)) return { data: null, error: failure(table) };
        let rows = tables[table].filter((row) => tests.every((t) => t(row)));
        if (order) {
          const { key, ascending } = order;
          rows = [...rows].sort(
            (a, b) =>
              String(a[key]).localeCompare(String(b[key])) *
              (ascending ? 1 : -1),
          );
        }
        // As PostgREST reports it: every matching row, before the range.
        const count = rows.length;
        if (limit !== null) rows = rows.slice(0, limit);
        if (seed.maxRows) rows = rows.slice(0, seed.maxRows);
        return { data: single ? (rows[0] ?? null) : rows, error: null, count };
      };
      // deno-lint-ignore no-explicit-any
      const chain: any = {
        select: () => chain,
        eq: (key: string, value: unknown) => {
          query.filters[key] = value;
          tests.push((row) => row[key] === value);
          return chain;
        },
        is: (key: string, value: unknown) => {
          query.filters[key] = value;
          tests.push((row) => (row[key] ?? null) === value);
          return chain;
        },
        in: (key: string, values: unknown[]) => {
          query.filters[key] = values;
          tests.push((row) => values.includes(row[key]));
          return chain;
        },
        order: (key: string, options?: { ascending?: boolean }) => {
          order = { key, ascending: options?.ascending !== false };
          return chain;
        },
        limit: (count: number) => {
          limit = count;
          return chain;
        },
        range: (from: number, to: number) => {
          limit = to - from + 1;
          return chain;
        },
        abortSignal: () => chain,
        maybeSingle: () => {
          single = true;
          return chain;
        },
        then: (
          resolve: (value: unknown) => unknown,
          reject: (reason: unknown) => unknown,
        ) => Promise.resolve().then(run).then(resolve, reject),
      };
      for (const write of ["insert", "update", "upsert", "delete"])
        chain[write] = () => {
          throw new Error(`category resolution must not ${write}`);
        };
      return chain;
    },
    rpc(name: string, args: Record<string, unknown>) {
      rpcCalls.push({ name, args });
      const run = () =>
        Promise.resolve().then(() => {
          if (failure(name)) return { data: null, error: failure(name) };
          if (name === "is_feature_enabled")
            return { data: seed.flag ?? false, error: null };
          assertEquals(name, MATCH);
          const rows = (seed.choices ?? []).filter(
            (row) =>
              row.user_id === args.p_user_id &&
              (row.household_id ?? null) === (args.p_household_id ?? null) &&
              row.transaction_type === args.p_transaction_type &&
              ((row.merchant_keys as string[]).includes(
                String(args.p_merchant_key),
              ) ||
                (row.description_keys as string[]).includes(
                  String(args.p_description_key),
                )),
          );
          return { data: rows.slice(0, Number(args.p_limit)), error: null };
        });
      const call = {
        abortSignal: () => call,
        then: (
          resolve: (value: unknown) => unknown,
          reject: (reason: unknown) => unknown,
        ) => run().then(resolve, reject),
      };
      return call;
    },
  };
}

async function withMode<T>(
  mode: string | null,
  run: () => Promise<T>,
): Promise<T> {
  const previous = Deno.env.get("CATEGORY_RESOLVER_MODE");
  if (mode === null) Deno.env.delete("CATEGORY_RESOLVER_MODE");
  else Deno.env.set("CATEGORY_RESOLVER_MODE", mode);
  try {
    return await run();
  } finally {
    if (previous === undefined) Deno.env.delete("CATEGORY_RESOLVER_MODE");
    else Deno.env.set("CATEGORY_RESOLVER_MODE", previous);
  }
}

async function openSession(db: ReturnType<typeof fakeDb>, user = USER) {
  const session = await withMode("on", () =>
    openCategoryResolverSession({ supabase: db, userId: user }),
  );
  if (!session) throw new Error("the resolver should be on");
  return session;
}

function context(overrides: Partial<CategoryContext> = {}): CategoryContext {
  return {
    allowedExpenseSet: new Set(EXPENSE),
    allowedIncomeSet: new Set(INCOME),
    preferences: [],
    confirmedPreferences: [],
    remaps: [],
    ...overrides,
  };
}

// The resolver bounds its new lookups with AbortSignal.timeout, whose timers
// outlive a test that finishes in milliseconds.
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

// ── Non-interactive analysis ────────────────────────────────────────────────

const item = (fields: Partial<ExpenseItem>): ExpenseItem => ({
  type: "expense",
  amount: 12.5,
  category: "other",
  currency: "EUR",
  currencySymbol: "€",
  date: "2026-12-09",
  ...fields,
});

/** A classifier that answers each transaction from a lookup of its text. */
function fakeModel(
  answers: Record<string, string | null> = {},
  otherwise = "other",
) {
  const requests: Array<{
    system: string;
    text: string;
    payload: {
      transactions: Array<Record<string, unknown>>;
      [key: string]: unknown;
    };
  }> = [];
  return {
    requests,
    genAI: {
      getGenerativeModel: (config: { systemInstruction: string }) => ({
        // deno-lint-ignore no-explicit-any
        generateContent: (request: any) => {
          const text = request.contents[0].parts[0].text as string;
          const payload = JSON.parse(text);
          requests.push({ system: config.systemInstruction, text, payload });
          return Promise.resolve({
            response: {
              functionCalls: () => [
                {
                  name: "categorize_transactions",
                  args: {
                    categories: payload.transactions.map(
                      (row: Record<string, unknown>) =>
                        answers[String(row.merchant)] ??
                        answers[String(row.description)] ??
                        otherwise,
                    ),
                  },
                },
              ],
            },
          });
        },
      }),
      // deno-lint-ignore no-explicit-any
    } as any,
  };
}

async function analyze(params: {
  items: ExpenseItem[];
  model: ReturnType<typeof fakeModel>;
  ctx?: Partial<CategoryContext>;
  resolver?: {
    session: CategoryResolverSession;
    householdId: string | null | undefined;
  };
}) {
  const ctx = context(params.ctx);
  return await finalizeAnalyzedCategories({
    genAI: params.model.genAI,
    items: params.items,
    sourceText: "",
    expenseCategories: [...ctx.allowedExpenseSet],
    incomeCategories: [...ctx.allowedIncomeSet],
    allowedExpenseSet: ctx.allowedExpenseSet,
    allowedIncomeSet: ctx.allowedIncomeSet,
    language: "en",
    preferences: [],
    confirmedPreferences: ctx.confirmedPreferences ?? [],
    remaps: ctx.remaps,
    execution: {
      deadlineAt: Date.now() + 60000,
      ...(params.resolver ? { categoryResolver: params.resolver } : {}),
    },
  });
}

const categories = (items: Array<{ category: string }>) =>
  items.map((entry) => entry.category);

test("switch: unset, off and unknown modes open no session and read nothing", async () => {
  for (const mode of [null, "off", "ON", "yes", ""]) {
    const db = fakeDb({ flag: true });
    const session = await withMode(mode, () =>
      openCategoryResolverSession({ supabase: db, userId: USER }),
    );
    assertEquals(session, null);
    assertEquals(db.queries.length + db.rpcCalls.length, 0);
  }
});

test("switch: flag mode follows the per-user feature flag and any error means off", async () => {
  const enabled = fakeDb({ flag: true });
  assert(
    await withMode("flag", () =>
      openCategoryResolverSession({ supabase: enabled, userId: USER }),
    ),
  );
  assertEquals(enabled.rpcCalls[0].args, {
    feature_key: "category_resolver",
    user_id: USER,
    check_environment: "production",
  });
  for (const db of [
    fakeDb({ flag: false }),
    fakeDb({ flag: true, fail: { is_feature_enabled: { code: "42883" } } }),
  ]) {
    assertEquals(
      await withMode("flag", () =>
        openCategoryResolverSession({ supabase: db, userId: USER }),
      ),
      null,
    );
    assertEquals(db.queries.length, 0);
  }
});

test("switch: a failed rule read fails the request, as loading the category context does", async () => {
  const db = fakeDb({ fail: { [RULES]: { code: "57014" } } });
  await assertRejects(() =>
    withMode("on", () =>
      openCategoryResolverSession({ supabase: db, userId: USER }),
    ),
  );
});

test("analysis off: remembered description, rule and re-check behave as before", async () => {
  const model = fakeModel({
    "weekly shop": "groceries",
    ramen: "restaurants",
    "taxi home": "taxi & ride apps",
  });
  const result = await analyze({
    model,
    ctx: {
      confirmedPreferences: [remembered("School lunch", "保育料")],
      remaps: [
        rule("coffee & tea", "restaurants"),
        rule("restaurants", "takeout & delivery"),
      ],
    },
    items: [
      item({ description: "School lunch", category: "restaurants" }),
      item({ description: "flat white", category: "coffee & tea" }),
      item({ description: "weekly shop", category: "taxi & ride apps" }),
      item({ description: "ramen", category: "other" }),
      item({ description: "taxi home", category: "not a category" }),
    ],
  });
  assertEquals(categories(result), [
    "保育料",
    "restaurants",
    "groceries",
    "takeout & delivery",
    "taxi & ride apps",
  ]);
  // One classifier call for the three items that are neither remembered nor
  // covered by a rule on the extracted label.
  assertEquals(model.requests.length, 1);
  assertEquals(
    model.requests[0].payload.transactions.map((row) => row.description),
    ["weekly shop", "ramen", "taxi home"],
  );
});

test("analysis on with nothing learned: same categories, same model calls, byte-identical requests", async () => {
  const items = [
    item({ description: "School lunch", category: "restaurants" }),
    item({ description: "flat white", category: "coffee & tea" }),
    item({ description: "weekly shop", category: "taxi & ride apps" }),
    item({ description: "ramen", category: "other" }),
    item({ description: "taxi home", category: "not a category" }),
  ];
  const ctx = {
    confirmedPreferences: [remembered("School lunch", "保育料")],
    remaps: [
      rule("coffee & tea", "restaurants"),
      rule("restaurants", "takeout & delivery"),
    ],
  };
  const answers = {
    "weekly shop": "groceries",
    ramen: "restaurants",
    "taxi home": "taxi & ride apps",
  };
  const off = fakeModel(answers);
  const offResult = await analyze({ model: off, ctx, items });

  const db = fakeDb({ rules: ctx.remaps });
  const on = fakeModel(answers);
  const onResult = await analyze({
    model: on,
    ctx,
    items,
    resolver: { session: await openSession(db), householdId: null },
  });

  assertEquals(onResult, offResult);
  assertEquals(on.requests.length, off.requests.length);
  assertEquals(
    on.requests.map((request) => [request.system, request.text]),
    off.requests.map((request) => [request.system, request.text]),
  );
});

test("analysis on: preference, remembered description, re-check with evidence, then one rule", async () => {
  const db = fakeDb({
    preferences: [
      ...learned({ merchant: "Corner Bakery", category: "groceries" }),
      // The same description is also remembered; the preference wins.
      ...learned({ description: "team offsite", category: "restaurants" }),
    ],
    rules: [
      rule("coffee & tea", "restaurants"),
      rule("taxi & ride apps", "other"),
    ],
    choices: [choice({ merchant: "Bolt", category: "taxi & ride apps" })],
  });
  const model = fakeModel({
    Bolt: "taxi & ride apps",
    "lunch box": "groceries",
  });
  const result = await analyze({
    model,
    resolver: { session: await openSession(db), householdId: null },
    ctx: {
      confirmedPreferences: [
        remembered("team offsite", "takeout & delivery"),
        remembered("School lunch", "保育料"),
      ],
    },
    items: [
      item({ merchant: "Corner Bakery", category: "restaurants" }),
      item({ description: "team offsite", category: "other" }),
      item({ description: "School lunch", category: "restaurants" }),
      item({ description: "flat white", category: "coffee & tea" }),
      item({ merchant: "Bolt", description: "ride", category: "other" }),
      item({ description: "lunch box", category: "restaurants" }),
    ],
  });
  assertEquals(categories(result), [
    "groceries", // learned preference, merchant anchor
    "restaurants", // learned preference beats the remembered description
    "保育料", // remembered description
    "restaurants", // rule on the extracted label, as before
    "other", // reviewed model answer, then one rule (never chained)
    "groceries", // reviewed model answer
  ]);
  // Only the two undecided items reach the model, in one call.
  assertEquals(model.requests.length, 1);
  const sent = model.requests[0].payload.transactions;
  assertEquals(
    sent.map((row) => row.description),
    ["ride", "lunch box"],
  );
  // Evidence travels as data beside its own transaction only.
  assertEquals(sent[0].pastChoices, [
    {
      category: "taxi & ride apps",
      merchant: "Bolt",
      amount: 12.5,
      currency: "EUR",
      date: "2026-11-30",
    },
  ]);
  assertEquals("pastChoices" in sent[1], false);
  // Items decided without the model read no evidence.
  assertEquals(db.evidenceCalls().length, 2);
});

test("analysis on: a failed re-check keeps a specific label and never triggers a rule", async () => {
  const db = fakeDb({ rules: [rule("other", "groceries")] });
  const failing = {
    requests: [] as unknown[],
    genAI: {
      getGenerativeModel: () => ({
        generateContent: () => {
          failing.requests.push(1);
          return Promise.reject(new Error("provider unavailable"));
        },
      }),
      // deno-lint-ignore no-explicit-any
    } as any,
  };
  const result = await analyze({
    // deno-lint-ignore no-explicit-any
    model: failing as any,
    resolver: { session: await openSession(db), householdId: null },
    items: [
      item({ description: "ramen", category: "restaurants" }),
      item({ description: "something", category: "dining" }),
    ],
  });
  // "dining" is not one of the user's categories: no alias turns it into
  // "restaurants", and the fallback "other" does not trigger the rule.
  assertEquals(categories(result), ["restaurants", "other"]);
  assertEquals(result[0].needsReview, true);
  assertEquals(result[1].needsReview, true);
});

test("analysis on: a held rule is not a rule", async () => {
  const items = [item({ description: "flat white", category: "coffee & tea" })];
  const answers = { "flat white": "coffee & tea" };
  const held = fakeDb({
    rules: [rule("coffee & tea", "restaurants", { held: true })],
  });
  const model = fakeModel(answers);
  const result = await analyze({
    model,
    items,
    resolver: { session: await openSession(held), householdId: null },
  });
  assertEquals(categories(result), ["coffee & tea"]);
  // Exactly what happens with the resolver off when the user has no rule.
  const off = fakeModel(answers);
  assertEquals(await analyze({ model: off, items }), result);
  assertEquals(model.requests.length, off.requests.length);
});

test("analysis on: another space's or another user's preferences and evidence are never used", async () => {
  const db = fakeDb({
    preferences: [
      ...learned({
        merchant: "Bolt",
        category: "groceries",
        household: OTHER_SPACE,
      }),
      ...learned({ merchant: "Bolt", category: "groceries", household: null }),
      ...learned({
        merchant: "Bolt",
        category: "groceries",
        household: SPACE,
        user: OTHER_USER,
      }),
    ],
    choices: [
      choice({ merchant: "Bolt", category: "groceries", household: null }),
      choice({
        merchant: "Bolt",
        category: "groceries",
        household: OTHER_SPACE,
      }),
      choice({
        merchant: "Bolt",
        category: "groceries",
        household: SPACE,
        user: OTHER_USER,
      }),
    ],
  });
  const model = fakeModel({ Bolt: "taxi & ride apps" });
  const result = await analyze({
    model,
    resolver: { session: await openSession(db), householdId: SPACE },
    items: [item({ merchant: "Bolt", category: "other" })],
  });
  assertEquals(categories(result), ["taxi & ride apps"]);
  assertEquals(
    "pastChoices" in model.requests[0].payload.transactions[0],
    false,
  );
  // Every read named this user and this space.
  for (const query of db.queries.filter((q) => q.table === PREFERENCES)) {
    assertEquals(query.filters.user_id, USER);
    assertEquals(query.filters.household_id, SPACE);
  }
  for (const call of db.evidenceCalls()) {
    assertEquals(call.args.p_user_id, USER);
    assertEquals(call.args.p_household_id, SPACE);
  }
});

test("analysis on: one session never carries a space's preferences into another", async () => {
  const db = fakeDb({
    preferences: [
      ...learned({ merchant: "Bolt", category: "groceries", household: SPACE }),
      ...learned({ merchant: "Bolt", category: "restaurants" }),
    ],
  });
  const session = await openSession(db);
  const run = (householdId: string | null) =>
    analyze({
      model: fakeModel(),
      resolver: { session, householdId },
      items: [item({ merchant: "Bolt", category: "other" })],
    });
  assertEquals(categories(await run(SPACE)), ["groceries"]);
  assertEquals(categories(await run(null)), ["restaurants"]);
  assertEquals(categories(await run(OTHER_SPACE)), ["other"]);
  assertEquals(categories(await run(SPACE)), ["groceries"]);
  // One read per space, however often it is used.
  assertEquals(db.reads(PREFERENCES), 3);
});

test("analysis on: an unverified space reads no preferences and no evidence", async () => {
  const db = fakeDb({
    preferences: [
      ...learned({ merchant: "Bolt", category: "groceries", household: SPACE }),
      ...learned({ merchant: "Bolt", category: "groceries" }),
    ],
    rules: [rule("taxi & ride apps", "restaurants")],
    choices: [
      choice({ merchant: "Bolt", category: "groceries", household: SPACE }),
      choice({ merchant: "Bolt", category: "groceries" }),
    ],
  });
  const model = fakeModel({ Bolt: "taxi & ride apps" });
  const result = await analyze({
    model,
    resolver: { session: await openSession(db), householdId: undefined },
    ctx: { confirmedPreferences: [remembered("School lunch", "保育料")] },
    items: [
      item({ merchant: "Bolt", category: "other" }),
      item({ description: "School lunch", category: "other" }),
    ],
  });
  // Per-user memory (remembered descriptions, rules) still applies.
  assertEquals(categories(result), ["restaurants", "保育料"]);
  assertEquals(db.reads(PREFERENCES), 0);
  assertEquals(db.evidenceCalls().length, 0);
  assertEquals(
    "pastChoices" in model.requests[0].payload.transactions[0],
    false,
  );
});

test("analysis on: unavailable preferences or evidence degrade to none without failing", async () => {
  const db = fakeDb({
    fail: { [PREFERENCES]: { code: "42P01" }, [MATCH]: { code: "42883" } },
  });
  const model = fakeModel({ Bolt: "taxi & ride apps" });
  const result = await analyze({
    model,
    resolver: { session: await openSession(db), householdId: null },
    items: [item({ merchant: "Bolt", category: "other" })],
  });
  assertEquals(categories(result), ["taxi & ride apps"]);
  assertEquals(db.reads(PREFERENCES), 1);
});

for (const [script, merchant, description] of [
  ["CJK", "全家便利商店", "午餐便當"],
  ["Arabic", "مخبز الأمل", "خبز وحليب"],
  ["Devanagari", "शर्मा किराना", "दूध और ब्रेड"],
  ["Thai", "ร้านป้าแดง", "ข้าวมันไก่"],
  ["Cyrillic", "Пятёрочка", "молоко и хлеб"],
]) {
  test(`analysis on: ${script} items match by mechanical key and reach the model unchanged`, async () => {
    const db = fakeDb({
      preferences: learned({ merchant, category: "groceries" }),
      choices: [choice({ description, category: "takeout & delivery" })],
    });
    const model = fakeModel({ [description]: "takeout & delivery" });
    const result = await analyze({
      model,
      resolver: { session: await openSession(db), householdId: null },
      ctx: { confirmedPreferences: [remembered(`${description} 2`, "保育料")] },
      items: [
        item({ merchant, description, category: "restaurants" }),
        item({ description: `${description} 2`, category: "other" }),
        item({ description, category: "other" }),
      ],
    });
    assertEquals(categories(result), [
      "groceries",
      "保育料",
      "takeout & delivery",
    ]);
    assertEquals(model.requests.length, 1);
    const [sent] = model.requests[0].payload.transactions;
    assertEquals(sent.description, description);
    assertEquals(
      (sent.pastChoices as Array<Record<string, unknown>>)[0].description,
      description,
    );
  });
}

/** Counts for a batch of distinct items, resolver off and on. */
async function analysisCosts(count: number) {
  const items = Array.from({ length: count }, (_, index) =>
    item({
      merchant: `Shop ${index}`,
      description: `purchase ${index}`,
      category: index % 2 ? "restaurants" : "other",
    }),
  );
  // A specific answer, so the classifier does not retry on another model.
  const off = fakeModel({}, "groceries");
  const offResult = await analyze({ model: off, items });
  const db = fakeDb();
  const session = await openSession(db);
  const on = fakeModel({}, "groceries");
  const onResult = await analyze({
    model: on,
    items,
    resolver: { session, householdId: SPACE },
  });
  assertEquals(onResult, offResult);
  return {
    offModelCalls: off.requests.length,
    onModelCalls: on.requests.length,
    tableReads: db.queries.length,
    evidenceReads: db.evidenceCalls().length,
    lookups: { ...session.lookups },
  };
}

test("analysis on: database reads stay bounded and model calls match the resolver-off path", async () => {
  // Off, this step reads nothing: its inputs are loaded by the entry point.
  assertEquals(await analysisCosts(1), {
    offModelCalls: 1,
    onModelCalls: 1,
    tableReads: 2, // rules once, this space's preferences once
    evidenceReads: 1,
    lookups: { rules: 1, preferences: 1, evidence: 1 },
  });
  assertEquals(await analysisCosts(30), {
    offModelCalls: 1,
    onModelCalls: 1,
    tableReads: 2,
    evidenceReads: 30, // one per distinct item that reaches the model
    lookups: { rules: 1, preferences: 1, evidence: 30 },
  });
  // The re-check splits at 32 items with the resolver off and on alike.
  const large = await analysisCosts(70);
  assertEquals([large.offModelCalls, large.onModelCalls], [3, 3]);
  assertEquals(large.tableReads, 2);
});

test("analysis on: identical items share one evidence read", async () => {
  const db = fakeDb();
  const session = await openSession(db);
  await analyze({
    model: fakeModel(),
    resolver: { session, householdId: null },
    items: Array.from({ length: 12 }, () =>
      item({ merchant: "Bolt", description: "ride", category: "other" }),
    ),
  });
  assertEquals(db.evidenceCalls().length, 1);
});

test("lookups: evidence reads are limited to six at a time", async () => {
  const db = fakeDb();
  let running = 0;
  let most = 0;
  const rpc = db.rpc.bind(db);
  db.rpc = (name: string, args: Record<string, unknown>) => {
    const call = rpc(name, args);
    if (name !== MATCH) return call;
    return {
      abortSignal() {
        return this;
      },
      then: (
        resolve: (value: unknown) => unknown,
        reject: (reason: unknown) => unknown,
      ) => {
        most = Math.max(most, ++running);
        return new Promise((done) => setTimeout(done, 5))
          .then(() => call)
          .finally(() => running--)
          .then(resolve, reject);
      },
    } as unknown as ReturnType<typeof rpc>;
  };
  const session = await openSession(db);
  const result = await analyze({
    model: fakeModel({}, "groceries"),
    resolver: { session, householdId: null },
    items: Array.from({ length: 40 }, (_, index) =>
      item({ merchant: `Shop ${index}`, category: "other" }),
    ),
  });
  assertEquals(result.length, 40);
  assertEquals(db.evidenceCalls().length, 40);
  assertEquals(most, 6);
});

test("lookups: a stalled evidence read is abandoned and the analysis still completes", async () => {
  const db = fakeDb();
  const rpc = db.rpc.bind(db);
  db.rpc = (name: string, args: Record<string, unknown>) =>
    name === MATCH
      ? ({
          // A client that neither answers nor honors the abort signal.
          abortSignal() {
            return this;
          },
          then() {},
        } as unknown as ReturnType<typeof rpc>)
      : rpc(name, args);
  const model = fakeModel({}, "groceries");
  const started = Date.now();
  const result = await analyze({
    model,
    resolver: { session: await openSession(db), householdId: null },
    items: Array.from({ length: 20 }, (_, index) =>
      item({ merchant: `Shop ${index}`, category: "other" }),
    ),
  });
  assertEquals(categories(result), Array(20).fill("groceries"));
  assertEquals(model.requests.length, 1);
  // All twenty share one two-second budget, queued or started.
  assert(Date.now() - started < 4000);
});

test("lookups: more rules than one read can hold are asked for one by one, once each", async () => {
  const many = Array.from({ length: 1000 }, (_, index) =>
    rule(`custom ${index}`, "other"),
  );
  const db = fakeDb({ rules: [...many, rule("coffee & tea", "restaurants")] });
  const session = await openSession(db);
  const result = await analyze({
    model: fakeModel(),
    resolver: { session, householdId: undefined },
    items: [
      item({ description: "flat white", category: "coffee & tea" }),
      item({ description: "espresso", category: "coffee & tea" }),
    ],
  });
  assertEquals(categories(result), ["restaurants", "restaurants"]);
  // The capped read, then one exact lookup shared by both items.
  assertEquals(db.reads(RULES), 2);
});

test("lookups: a server row limit below the page size cannot hide a rule or a preference", async () => {
  const db = fakeDb({
    maxRows: 20,
    rules: [
      ...Array.from({ length: 25 }, (_, index) =>
        rule(`custom ${index}`, "other"),
      ),
      rule("coffee & tea", "restaurants"),
    ],
    preferences: [
      ...Array.from({ length: 25 }, (_, index) =>
        learned({ merchant: `Shop ${index}`, category: "other" }),
      ).flat(),
      ...learned({ merchant: "Bolt", category: "taxi & ride apps" }),
    ],
  });
  const result = await analyze({
    model: fakeModel(),
    resolver: { session: await openSession(db), householdId: null },
    items: [
      item({ description: "flat white", category: "coffee & tea" }),
      item({ merchant: "Bolt", category: "groceries" }),
    ],
  });
  assertEquals(categories(result), ["restaurants", "taxi & ride apps"]);
});

// ── Interactive analysis ────────────────────────────────────────────────────

const spaces: InteractiveContext = {
  userId: USER,
  defaultSpaceId: "personal",
  defaultWalletId: null,
  currency: "EUR",
  date: "2026-12-09",
  language: "en",
  expenseCategories: EXPENSE,
  incomeCategories: INCOME,
  spaces: [
    { id: "personal", name: "Personal", isPortfolio: false, members: [] },
    {
      id: SPACE,
      name: "家族",
      isPortfolio: false,
      members: [
        { userId: USER, name: "Charles" },
        { userId: OTHER_USER, name: "Alice" },
      ],
    },
    {
      id: OTHER_SPACE,
      name: "Work",
      isPortfolio: true,
      members: [{ userId: USER, name: "Charles" }],
    },
  ],
  wallets: [],
};

const proposal = (fields: Record<string, unknown> = {}) => ({
  type: "expense",
  amount: 20,
  category: "restaurants",
  description: "dinner",
  merchant: "Sakura",
  explicitFields: ["merchant"],
  ...fields,
});

async function interactive(params: {
  items: Array<Record<string, unknown>>;
  /** What the second reader returns, when it is not the same. */
  second?: Array<Record<string, unknown>>;
  ctx?: Partial<CategoryContext>;
  session?: CategoryResolverSession | null;
}) {
  const phases: string[] = [];
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "source text" },
    request: { version: 1, answers: [] },
    context: spaces,
    categoryContext: context(params.ctx),
    categoryResolver: params.session,
    // Two independent readers return the same reading; the server then
    // resolves the category of what they agreed on.
    complete: (phase, _model, _payload, options) => {
      phases.push(phase);
      const items = (options?.slim && params.second) || params.items;
      return Promise.resolve({
        decision: "ready",
        sourceReview: { transactionCount: items.length, unrepresented: [] },
        items,
      });
    },
  });
  if (result.requireCorrection) throw new Error("unexpected clarification");
  // What the server changed from the label the models returned.
  const overrides = result.items.flatMap((item, itemIndex) =>
    item.category !== params.items[itemIndex].category
      ? [{ itemIndex, category: item.category }]
      : []
  );
  return { categories: categories(result.items), phases, overrides };
}

test("interactive off: a null session is today's resolution", async () => {
  const ctx = {
    confirmedPreferences: [remembered("dinner", "groceries")],
    remaps: [rule("restaurants", "takeout & delivery")],
  };
  const items = [proposal(), proposal({ description: "ramen" })];
  const today = await interactive({ items, ctx });
  assertEquals(today.categories, ["groceries", "takeout & delivery"]);
  assertEquals(await interactive({ items, ctx, session: null }), today);
});

test("interactive on: preference, then remembered description, then one rule; model calls unchanged", async () => {
  const ctx = {
    confirmedPreferences: [
      remembered("dinner", "groceries"),
      remembered("ramen", "groceries"),
    ],
    remaps: [rule("restaurants", "takeout & delivery")],
  };
  const items = [
    proposal(), // merchant preference beats the remembered "dinner"
    proposal({ merchant: "Ichiran", description: "ramen" }),
    proposal({ merchant: "Ichiran", description: "late snack" }),
    proposal({
      merchant: "Ichiran",
      description: "coffee",
      category: "coffee & tea",
    }),
  ];
  const db = fakeDb({
    preferences: learned({ merchant: "Sakura", category: "coffee & tea" }),
    rules: [
      rule("restaurants", "takeout & delivery"),
      rule("takeout & delivery", "groceries"),
    ],
    choices: [choice({ merchant: "Ichiran", category: "groceries" })],
  });
  const on = await interactive({ items, ctx, session: await openSession(db) });
  assertEquals(on.categories, [
    "coffee & tea",
    "groceries",
    "takeout & delivery", // one rule, not chained into "groceries"
    "coffee & tea",
  ]);
  assertEquals(on.overrides, [
    { itemIndex: 0, category: "coffee & tea" },
    { itemIndex: 1, category: "groceries" },
    { itemIndex: 2, category: "takeout & delivery" },
  ]);
  // The same two model calls as with the resolver off, and no evidence read:
  // this step asks no model.
  const off = await interactive({ items, ctx });
  assertEquals(on.phases, ["read", "read"]);
  assertEquals(on.phases, off.phases);
  assertEquals(db.evidenceCalls().length, 0);
  // Rules once, the personal space's preferences once, for four items.
  assertEquals(db.queries.length, 2);
});

test("interactive on: a category the user stated is never overridden and reads nothing", async () => {
  const db = fakeDb({
    preferences: learned({ merchant: "Sakura", category: "groceries" }),
    rules: [rule("other", "groceries")],
  });
  const session = await openSession(db);
  const before = db.queries.length;
  const result = await interactive({
    session,
    ctx: { confirmedPreferences: [remembered("dinner", "groceries")] },
    items: [
      proposal({ category: "other", explicitFields: ["merchant", "category"] }),
    ],
  });
  assertEquals(result.categories, ["other"]);
  assertEquals(result.overrides, []);
  assertEquals(db.queries.length, before);
});

// Two readings that each say the user stated a category, and name different
// ones: the same precedence decides, and neither label is favoured.
const contested = (fields: Record<string, unknown> = {}) => {
  const both = (category: string) =>
    proposal({ category, explicitFields: ["merchant", "category"], ...fields });
  return { items: [both("restaurants")], second: [both("groceries")] };
};

test("interactive, contested category: the user's own choices decide, resolver on and off", async () => {
  const taxi = "taxi & ride apps";
  const choices: Array<[string, Row[], Row[], Partial<CategoryContext>, string]> = [
    ["remembered description", [], [], { confirmedPreferences: [remembered("dinner", taxi)] }, taxi],
    ["rules leading both to one", [], [rule("restaurants", taxi), rule("groceries", taxi)], {}, taxi],
    ["a rule from one label to the other", [], [rule("restaurants", "groceries")], {}, "groceries"],
    ["a rule for one label only", [], [rule("restaurants", taxi)], {}, "other"],
    ["nothing", [], [], {}, "other"],
  ];
  for (const [name, preferences, rules, ctx, expected] of choices) {
    const session = await openSession(fakeDb({ preferences, rules }));
    const on = await interactive({ ...contested(), ctx, session });
    assertEquals(on.categories, [expected], `on: ${name}`);
    // deno-lint-ignore no-explicit-any
    const off = await interactive({ ...contested(), ctx: { ...ctx, remaps: rules as any } });
    assertEquals(off.categories, [expected], `off: ${name}`);
  }
});

test("interactive on, contested category: a learned preference of the item's own Space decides, without further reads per label", async () => {
  const preferences = [
    ...learned({ merchant: "Sakura", category: "coffee & tea", household: SPACE }),
    ...learned({ merchant: "Sakura", category: "taxi & ride apps" }),
  ];
  const db = fakeDb({ preferences });
  const shared = await interactive({
    ...contested({ spaceId: SPACE, explicitFields: ["merchant", "category", "spaceId"] }),
    session: await openSession(db),
  });
  assertEquals(shared.categories, ["coffee & tea"]);
  // Rules once and this Space's preferences once, for both labels.
  assertEquals(db.queries.length, 2);
  assertEquals(db.evidenceCalls().length, 0);
  const personal = await interactive({
    ...contested(),
    session: await openSession(fakeDb({ preferences })),
  });
  assertEquals(personal.categories, ["taxi & ride apps"]);
});

test("interactive, contested category: with an unusable label on either side the user's own choices still decide", async () => {
  const both = (category: string) =>
    [proposal({ category, explicitFields: ["merchant", "category"] })];
  const preferences = learned({ merchant: "Sakura", category: "coffee & tea" });
  for (const [first, second] of [
    ["no such label", "groceries"],
    ["groceries", "no such label"],
    ["no such label", "no such label"],
  ]) {
    const readings = { items: both(first), second: both(second) };
    const on = await interactive({ ...readings, session: await openSession(fakeDb({ preferences })) });
    assertEquals(on.categories, ["coffee & tea"], `on: ${first}, ${second}`);
    const off = await interactive({
      ...readings,
      ctx: { confirmedPreferences: [remembered("dinner", "taxi & ride apps")] },
    });
    assertEquals(off.categories, ["taxi & ride apps"], `off: ${first}, ${second}`);
    const none = await interactive({ ...readings, session: await openSession(fakeDb({})) });
    assertEquals(none.categories, ["other"], `none: ${first}, ${second}`);
  }
});

test("interactive, contested category: preferences never replace a category both readings agree the user stated", async () => {
  const agreed = proposal({
    amount: 9,
    description: "ramen",
    category: "other",
    explicitFields: ["merchant", "category"],
  });
  const { items, second } = contested();
  for (const session of [
    null,
    await openSession(fakeDb({ preferences: learned({ merchant: "Sakura", category: "coffee & tea" }) })),
  ]) {
    const result = await interactive({
      items: [...items, agreed],
      second: [agreed, ...second],
      ctx: {
        confirmedPreferences: [
          remembered("ramen", "groceries"),
          remembered("dinner", "coffee & tea"),
        ],
      },
      session,
    });
    assertEquals(result.categories, ["coffee & tea", "other"]);
  }
});

test("interactive on: each item uses only the preferences of its own verified Space", async () => {
  const db = fakeDb({
    preferences: [
      ...learned({
        merchant: "Sakura",
        category: "groceries",
        household: SPACE,
      }),
      ...learned({ merchant: "Sakura", category: "coffee & tea" }),
      ...learned({
        merchant: "Sakura",
        category: "takeout & delivery",
        household: SPACE,
        user: OTHER_USER,
      }),
    ],
  });
  const result = await interactive({
    session: await openSession(db),
    items: [
      proposal({ spaceId: SPACE, explicitFields: ["merchant", "spaceId"] }),
      proposal(),
      proposal({
        spaceId: OTHER_SPACE,
        explicitFields: ["merchant", "spaceId"],
      }),
    ],
  });
  assertEquals(result.categories, ["groceries", "coffee & tea", "restaurants"]);
  const read = db.queries
    .filter((query) => query.table === PREFERENCES)
    .map((query) => [query.filters.user_id, query.filters.household_id]);
  assertEquals(read, [
    [USER, SPACE],
    [USER, null],
    [USER, OTHER_SPACE],
  ]);
});

test("interactive on: a held rule is ignored and no alias coercion is applied", async () => {
  const db = fakeDb({
    rules: [rule("restaurants", "groceries", { held: true })],
  });
  const result = await interactive({
    session: await openSession(db),
    items: [proposal()],
  });
  assertEquals(result.categories, ["restaurants"]);
});

for (const [script, merchant, description] of [
  ["CJK", "全家便利商店", "午餐便當"],
  ["Arabic", "مخبز الأمل", "خبز وحليب"],
  ["Devanagari", "शर्मा किराना", "दूध और ब्रेड"],
  ["Thai", "ร้านป้าแดง", "ข้าวมันไก่"],
  ["Cyrillic", "Пятёрочка", "молоко и хлеб"],
]) {
  test(`interactive on: ${script} merchants and descriptions match by mechanical key`, async () => {
    const db = fakeDb({
      preferences: learned({ merchant, category: "groceries" }),
    });
    const result = await interactive({
      session: await openSession(db),
      ctx: { confirmedPreferences: [remembered(description, "保育料")] },
      items: [
        proposal({ merchant, description: "x" }),
        proposal({ merchant: "y", description }),
      ],
    });
    assertEquals(result.categories, ["groceries", "保育料"]);
  });
}

// ── save-transactions-batch ─────────────────────────────────────────────────

async function batchRow(
  session: CategoryResolverSession,
  row: {
    category: unknown;
    description?: string;
    merchant?: string;
    merchantId?: string;
    type?: "expense" | "income";
    alreadyResolved?: boolean;
    householdId?: string | null;
    userChose?: boolean;
    fileImport?: boolean;
  },
  ctx: Partial<CategoryContext> = {},
) {
  return await resolveBatchCategoryWithResolver({
    userChoseCategory: row.userChose,
    keepUnlistedCategory: row.fileImport,
    rawCategory: row.category,
    description: row.description,
    merchant: row.merchant,
    merchantId: row.merchantId,
    transactionType: row.type ?? "expense",
    ctx: context(ctx),
    categoryAlreadyResolved: row.alreadyResolved,
    session,
    householdId: row.householdId ?? null,
  });
}

test("batch on: an already resolved category is stored as before, without any lookup", async () => {
  const db = fakeDb({
    preferences: learned({ merchant: "Sakura", category: "groceries" }),
    rules: [rule("restaurants", "groceries")],
  });
  const session = await openSession(db);
  const before = db.queries.length;
  assertEquals(
    await batchRow(session, {
      category: "restaurants",
      merchant: "Sakura",
      alreadyResolved: true,
    }),
    {
      category: "restaurants",
      usedFallback: false,
      origin: "already_resolved",
    },
  );
  assertEquals(db.queries.length, before);
});

test("batch on: preference, then remembered description, then one rule for the supplied category", async () => {
  const db = fakeDb({
    preferences: [
      ...learned({ merchant: "Sakura", category: "coffee & tea" }),
      ...learned({
        merchant: "renamed since",
        category: "groceries",
        merchantId: MERCHANT_ID,
      }),
    ],
    rules: [
      rule("restaurants", "takeout & delivery"),
      rule("takeout & delivery", "groceries"),
      rule("coffee & tea", "groceries", { held: true }),
    ],
    choices: [choice({ merchant: "Ichiran", category: "groceries" })],
  });
  const session = await openSession(db);
  const ctx = {
    confirmedPreferences: [
      remembered("dinner", "groceries"),
      remembered("ramen", "groceries"),
    ],
  };
  const resolved = async (row: Parameters<typeof batchRow>[1]) => {
    const { category, origin } = await batchRow(session, row, ctx);
    return [category, origin];
  };
  assertEquals(
    await resolved({
      category: "restaurants",
      merchant: "Sakura",
      description: "dinner",
    }),
    ["coffee & tea", "preference"],
  );
  assertEquals(
    await resolved({
      category: "restaurants",
      merchant: "Brand New Name",
      merchantId: MERCHANT_ID,
    }),
    ["groceries", "preference"],
  );
  assertEquals(
    await resolved({
      category: "restaurants",
      merchant: "Ichiran",
      description: "ramen",
    }),
    ["groceries", "remembered_description"],
  );
  assertEquals(
    await resolved({ category: "restaurants", merchant: "Ichiran" }),
    ["takeout & delivery", "rule"],
  );
  assertEquals(
    await resolved({ category: "coffee & tea", merchant: "Ichiran" }),
    ["coffee & tea", "ai"], // the held rule does not apply
  );
  // No model exists on this path, so no evidence is read for it either.
  assertEquals(db.evidenceCalls().length, 0);
});

test("batch on: no alias or substring coercion; an unlisted label is kept only when it is the user's own", async () => {
  const session = await openSession(fakeDb());
  const off = (category: unknown, type: "expense" | "income" = "expense") =>
    resolveBatchCategoryForStorage({
      rawCategory: category,
      description: "Cafe Bloom lunch",
      transactionType: type,
      ctx: context(),
    }).category;
  const on = async (
    category: unknown,
    type: "expense" | "income" = "expense",
  ) =>
    (
      await batchRow(session, {
        category,
        description: "Cafe Bloom lunch",
        type,
      })
    ).category;
  // Today an English alias rewrites the label. The resolver never maps by
  // alias: a model's label outside the user's list is stored as "other" and
  // never becomes a new category, while the user's own label is kept as is.
  assertEquals(off("Dining"), "restaurants");
  assertEquals(await on("Dining"), "other");
  assertEquals(await on("Haustier"), "other");
  for (const owner of [{ userChose: true }, { fileImport: true }]) {
    for (const [label, expected] of [
      ["Dining", "dining"],
      ["Haustier", "haustier"],
      ["家族の食費", "家族の食費"],
    ]) {
      assertEquals(
        (
          await batchRow(session, {
            category: label,
            description: "Cafe Bloom lunch",
            ...owner,
          })
        ).category,
        expected,
      );
    }
  }
  // Unchanged: allowed labels, custom labels in the list, and fallbacks.
  for (const [category, type] of [
    ["restaurants", "expense"],
    ["保育料", "expense"],
    ["", "expense"],
    [null, "expense"],
    ["", "income"],
    ["salary", "income"],
    ["Other", "expense"],
  ] as const) {
    assertEquals(await on(category, type), off(category, type));
  }
});

test("batch on: another space's or user's preferences are never used", async () => {
  const db = fakeDb({
    preferences: [
      ...learned({
        merchant: "Sakura",
        category: "groceries",
        household: SPACE,
      }),
      ...learned({
        merchant: "Sakura",
        category: "coffee & tea",
        household: OTHER_SPACE,
      }),
      ...learned({ merchant: "Sakura", category: "takeout & delivery" }),
      ...learned({
        merchant: "Sakura",
        category: "taxi & ride apps",
        household: SPACE,
        user: OTHER_USER,
      }),
    ],
  });
  const row = { category: "restaurants", merchant: "Sakura" };
  const stored = async (user: string, householdId: string | null) =>
    (await batchRow(await openSession(db, user), { ...row, householdId }))
      .category;
  assertEquals(await stored(USER, SPACE), "groceries");
  assertEquals(await stored(USER, OTHER_SPACE), "coffee & tea");
  assertEquals(await stored(USER, null), "takeout & delivery");
  assertEquals(await stored(OTHER_USER, SPACE), "taxi & ride apps");
  // Nothing was learned by that user in these spaces.
  assertEquals(await stored(OTHER_USER, OTHER_SPACE), "restaurants");
  assertEquals(await stored(OTHER_USER, null), "restaurants");
});

test("batch on: reads do not grow with the number of rows", async () => {
  for (const count of [1, 30, 500]) {
    const db = fakeDb({
      preferences: learned({
        merchant: "Shop 7",
        category: "groceries",
        household: SPACE,
      }),
    });
    const session = await openSession(db);
    const results: string[] = [];
    for (let index = 0; index < count; index++) {
      results.push(
        (
          await batchRow(session, {
            category: "restaurants",
            merchant: `Shop ${index}`,
            description: `purchase ${index}`,
            householdId: SPACE,
          })
        ).category,
      );
    }
    assertEquals(
      results.filter((category) => category === "groceries").length,
      count > 7 ? 1 : 0,
    );
    // Rules once and this space's preferences once; no model, no evidence.
    assertEquals(db.queries.length, 2);
    assertEquals(db.rpcCalls.length, 0);
    assertEquals(session.lookups, { rules: 1, preferences: 1, evidence: 0 });
  }
});

for (const [script, merchant, description] of [
  ["CJK", "全家便利商店", "午餐便當"],
  ["Arabic", "مخبز الأمل", "خبز وحليب"],
  ["Devanagari", "शर्मा किराना", "दूध और ब्रेड"],
  ["Thai", "ร้านป้าแดง", "ข้าวมันไก่"],
  ["Cyrillic", "Пятёрочка", "молоко и хлеб"],
]) {
  test(`batch on: ${script} rows match by mechanical key`, async () => {
    const session = await openSession(
      fakeDb({ preferences: learned({ merchant, category: "groceries" }) }),
    );
    const ctx = { confirmedPreferences: [remembered(description, "保育料")] };
    assertEquals(
      (await batchRow(session, { category: "restaurants", merchant }, ctx))
        .category,
      "groceries",
    );
    assertEquals(
      (await batchRow(session, { category: "restaurants", description }, ctx))
        .category,
      "保育料",
    );
    // A localized label outside the user's list is never mapped by alias:
    // from a model it becomes "other", from the user's own file it is kept.
    assertEquals(
      (await batchRow(session, { category: description }, ctx)).category,
      "other",
    );
    assertEquals(
      (await batchRow(session, { category: description, fileImport: true }, ctx))
        .category,
      description.toLowerCase(),
    );
  });
}
