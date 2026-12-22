/// <reference lib="deno.ns" />

// What save-transactions-batch may store as a category, per kind of caller.
// The production handler runs against a local PostgREST double: no network,
// no credentials, and any request to another host (a model) fails the test.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { saveTransactionsBatchInternal } from "../save-transactions-batch/index.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const SPACE = "22222222-2222-4222-8222-222222222222";
const LEASE = "33333333-3333-4333-8333-333333333333";
const JOB = "44444444-4444-4444-8444-444444444444";
const HOST = "fixture.invalid";
const INTERNAL = { "X-Moneko-Internal-Key": "test-internal" };
const SIGNED_IN = { Authorization: "Bearer user-token" };

type Row = Record<string, unknown>;

/** The user's own categories: one per script, as sanitising stores them. */
const CUSTOM = ["保育料", "مطاعم", "किराना", "อาหาร", "продукты", "haustier"];

interface Seed {
  custom?: string[];
  customIncome?: string[];
  hidden?: string[];
  rules?: Row[];
  preferences?: Row[];
  remembered?: Row[];
}

async function runBatch(params: {
  mode: "on" | null;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  rows: Row[];
  seed?: Seed;
}) {
  const seed = params.seed ?? {};
  const env: Record<string, string | null> = {
    SUPABASE_URL: `http://${HOST}`,
    SUPABASE_SERVICE_ROLE_KEY: "fixture",
    INTERNAL_SERVICE_SECRET: "test-internal",
    CATEGORY_RESOLVER_MODE: params.mode,
  };
  const previous = Object.keys(env).map(
    (key) => [key, Deno.env.get(key)] as const,
  );
  for (const [key, value] of Object.entries(env)) {
    if (value === null) Deno.env.delete(key);
    else Deno.env.set(key, value);
  }
  const originalFetch = globalThis.fetch;
  const saved: Row[] = [];
  const ensured: Array<[string, string]> = [];
  const reads: string[] = [];
  const rpcCalls: string[] = [];
  let outsideRequests = 0;
  const tables: Record<string, Row[]> = {
    user_transaction_categories: [
      ...(seed.custom ?? CUSTOM).map((name) => ({
        user_id: USER,
        name,
        transaction_type: "expense",
      })),
      ...(seed.customIncome ?? ["副業"]).map((name) => ({
        user_id: USER,
        name,
        transaction_type: "income",
      })),
    ],
    user_hidden_transaction_categories: (seed.hidden ?? []).map((name) => ({
      user_id: USER,
      category_name: name,
      transaction_type: "expense",
    })),
    user_category_remaps: seed.rules ?? [],
    user_classification_preferences: seed.preferences ?? [],
    user_category_preferences: seed.remembered ?? [],
    household_members: [{ id: "member-1", household_id: SPACE, user_id: USER }],
  };
  globalThis.fetch = async (input, options) => {
    const req = new Request(input, options);
    const url = new URL(req.url);
    if (url.hostname !== HOST) {
      outsideRequests++;
      throw new Error("Unexpected external request");
    }
    const json = (value: unknown, count?: number) =>
      new Response(JSON.stringify(value), {
        headers: {
          "content-type": "application/json",
          ...(count === undefined
            ? {}
            : { "content-range": count ? `0-${count - 1}/${count}` : "*/0" }),
        },
      });
    if (url.pathname === "/auth/v1/user") {
      return req.headers.get("authorization") === "Bearer user-token"
        ? json({ id: USER })
        : new Response("{}", { status: 401 });
    }
    const table = url.pathname.split("/").pop() ?? "";
    if (url.pathname.includes("/rpc/")) {
      rpcCalls.push(table);
      if (table === "expense_import_semantic_key_occurrences") {
        // The database's key of each row; nothing is stored with it yet.
        const { p_rows } = await req.json();
        return json(
          p_rows.map((row: Record<string, unknown>, position: number) => ({
            ordinal: position + 1,
            semantic_key: JSON.stringify(row),
            stored_occurrences: 0,
          })),
        );
      }
      return json(table === "file_import_existing_keys" ? [] : null);
    }
    if (table === "expenses" && req.method === "POST") {
      const record = await req.json();
      saved.push(record);
      return json(record);
    }
    if (table === "user_transaction_categories" && req.method === "POST") {
      const record = await req.json();
      ensured.push([record.transaction_type, record.name]);
      return json(record);
    }
    if (req.method !== "GET") return json([]);
    reads.push(table);
    // Equality and null filters, as PostgREST applies them.
    const rows = (tables[table] ?? []).filter((row) =>
      [...url.searchParams].every(([column, filter]) => {
        if (!(column in row)) return true;
        if (filter === "is.null") return (row[column] ?? null) === null;
        if (filter.startsWith("eq."))
          return String(row[column]) === filter.slice(3);
        if (filter.startsWith("in.("))
          return filter
            .slice(4, -1)
            .split(",")
            .map((value) => value.replace(/^"|"$/g, ""))
            .includes(String(row[column]));
        return true;
      }),
    );
    return json(rows, rows.length);
  };
  try {
    const result = await saveTransactionsBatchInternal(
      new Request(`http://${HOST}/save-transactions-batch`, {
        method: "POST",
        headers: params.headers,
      }),
      {
        userId: USER,
        ...params.body,
        transactions: params.rows.map((row) => ({
          type: "expense",
          amount: 12.5,
          currency: "USD",
          date: "2026-12-01",
          ...row,
        })),
        // deno-lint-ignore no-explicit-any
      } as any,
    );
    return {
      result,
      stored: [...saved]
        .sort(
          (a, b) =>
            params.rows.findIndex((row) => row.description === a.raw_text) -
            params.rows.findIndex((row) => row.description === b.raw_text),
        )
        .map((row) => row.category),
      ensured: ensured.map(([type, name]) => `${type}:${name}`).sort(),
      reads,
      rpcCalls,
      outsideRequests,
    };
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of previous) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
  }
}

// The resolver bounds its new lookups with AbortSignal.timeout, whose timers
// outlive a test that finishes in milliseconds.
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

/** Rows numbered so their stored order can be read back. */
const rows = (categories: unknown[], extra: Row = {}): Row[] =>
  categories.map((category, index) => ({
    category,
    description: `row ${String(index).padStart(2, "0")}`,
    ...extra,
  }));

// A model's label that is in nobody's list, per script.
const INVENTED = [
  "Dining",
  "外食費",
  "مصاريف متنوعة",
  "बाहर का खाना",
  "ค่าอาหารนอกบ้าน",
  "Кафе и рестораны",
];

// ── Bots: internal service, a chat model chose the label ────────────────────

test("bot batch, resolver on: a label outside the user's list is stored as other and never becomes a category", async () => {
  const run = await runBatch({
    mode: "on",
    headers: INTERNAL,
    body: {},
    rows: rows([...INVENTED, "groceries", ...CUSTOM]),
  });
  assertEquals(run.stored, [
    ...INVENTED.map(() => "other"),
    "groceries",
    ...CUSTOM,
  ]);
  assertEquals(run.result.summary.failed, 0);
  // Nothing was created: every stored name was already the user's.
  assertEquals(run.ensured, []);
  assertEquals(run.outsideRequests, 0);
});

test("bot batch, resolver on: a label differing only by case or surrounding whitespace matches the list", async () => {
  const run = await runBatch({
    mode: "on",
    headers: INTERNAL,
    body: {},
    rows: rows([
      "  Groceries ",
      "DINING OUT",
      "\tHaustier\n",
      " ПРОДУКТЫ ",
      "保育料 ",
      "Coffee   &  Snacks",
    ]),
  });
  assertEquals(run.stored, [
    "groceries",
    "dining out",
    "haustier",
    "продукты",
    "保育料",
    "coffee & snacks",
  ]);
  assertEquals(run.ensured, []);
});

test("bot batch, resolver on: income outside the list is stored as other; a hidden category is not stored", async () => {
  const income = await runBatch({
    mode: "on",
    headers: INTERNAL,
    body: {},
    rows: rows(["Side Hustle", "salary", "副業", "給料"], { type: "income" }),
  });
  assertEquals(income.stored, ["other", "salary", "副業", "other"]);
  assertEquals(income.ensured, []);

  const hidden = await runBatch({
    mode: "on",
    headers: INTERNAL,
    body: {},
    rows: rows(["restaurants", "groceries"]),
    seed: { hidden: ["restaurants"] },
  });
  assertEquals(hidden.stored, ["other", "groceries"]);
});

test("bot batch, resolver on: a bot can never mark a label as the user's own", async () => {
  const run = await runBatch({
    mode: "on",
    headers: INTERNAL,
    body: {},
    rows: rows(INVENTED, { categorySource: "user" }),
  });
  assertEquals(
    run.stored,
    INVENTED.map(() => "other"),
  );
  assertEquals(run.ensured, []);
});

test("bot batch, resolver on: the deterministic tiers still decide before validation", async () => {
  const run = await runBatch({
    mode: "on",
    headers: INTERNAL,
    body: {},
    rows: [
      // A rule for a label the user has since hidden still applies once.
      { category: "restaurants", description: "row 00" },
      // A remembered description beats the invented label.
      { category: "Dining", description: "row 01" },
      // A learned preference for the merchant beats it too.
      { category: "Dining", description: "row 02", merchant: "ร้านป้าแดง" },
      { category: "Dining", description: "row 03" },
    ],
    seed: {
      hidden: ["restaurants"],
      rules: [
        {
          user_id: USER,
          transaction_type: "expense",
          from_category_name: "restaurants",
          to_category_name: "groceries",
          held: false,
        },
      ],
      remembered: [
        {
          user_id: USER,
          transaction_type: "expense",
          match_key: "row 01",
          category_name: "किराना",
          is_user_confirmed: true,
          use_count: 1,
          last_used_at: null,
        },
      ],
      preferences: [
        {
          id: "preference-1",
          user_id: USER,
          household_id: null,
          transaction_type: "expense",
          anchor_kind: "merchant",
          anchor_key: "ร้านป้าแดง",
          merchant_id: null,
          category_name: "อาหาร",
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    },
  });
  assertEquals(run.stored, ["groceries", "किराना", "อาหาร", "other"]);
  assertEquals(run.ensured, []);
  assertEquals(run.outsideRequests, 0);
});

test("bot batch, resolver off: unknown labels do not create categories", async () => {
  const run = await runBatch({
    mode: null,
    headers: INTERNAL,
    body: {},
    rows: rows([...INVENTED, "groceries", "保育料"]),
  });
  assertEquals(run.stored, [
    ...INVENTED.map(() => "other"),
    "groceries",
    "保育料",
  ]);
  assertEquals(run.ensured, ["expense:保育料"]);
  // No resolver table is read with the switch off.
  assertEquals(run.reads.includes("user_classification_preferences"), false);
  assertEquals(run.outsideRequests, 0);
});

// ── Email import: internal service, manualImportMode, no job lease ──────────

test("email import batch, resolver on: a model label outside the list is stored as other", async () => {
  for (const body of [
    { manualImportMode: true, skipSemanticDuplicates: true },
    // A private space, as an email import into one sends it.
    {
      manualImportMode: true,
      skipSemanticDuplicates: true,
      householdId: SPACE,
      isPortfolio: true,
    },
  ]) {
    const run = await runBatch({
      mode: "on",
      headers: INTERNAL,
      body,
      rows: rows([...INVENTED, "groceries", ...CUSTOM]),
    });
    assertEquals(run.stored, [
      ...INVENTED.map(() => "other"),
      "groceries",
      ...CUSTOM,
    ]);
    assertEquals(run.ensured, []);
    assertEquals(run.outsideRequests, 0);
  }
});

test("email import batch, resolver off: unknown model labels use the fallback", async () => {
  const run = await runBatch({
    mode: null,
    headers: INTERNAL,
    body: { manualImportMode: true, skipSemanticDuplicates: true },
    rows: rows([...INVENTED, "groceries"]),
  });
  assertEquals(run.stored, [...INVENTED.map(() => "other"), "groceries"]);
  assertEquals(run.ensured, []);
});

// Where email import applies the user's learning. Its analysis is given no
// rules and no resolver session, and both of its saves arrive here without
// `categoryAlreadyResolved`, so this save is the one place a rule or a learned
// preference is applied to an imported email: once.

const emailRules = [
  ["restaurants", "groceries"],
  ["groceries", "haustier"],
].map(([from, to]) => ({
  user_id: USER,
  transaction_type: "expense",
  from_category_name: from,
  to_category_name: to,
  held: false,
  use_count: 1,
  last_used_at: null,
}));

for (const mode of ["on", null] as const) {
  test(`email import batch, resolver ${mode ?? "off"}: one rule is applied to the analysis answer, never chained`, async () => {
    const run = await runBatch({
      mode,
      headers: INTERNAL,
      body: { manualImportMode: true, skipSemanticDuplicates: true },
      rows: rows(["restaurants", "groceries", "保育料"]),
      seed: { rules: emailRules },
    });
    assertEquals(run.stored, ["groceries", "haustier", "保育料"]);
    assertEquals(run.outsideRequests, 0);
  });
}

test("email import batch, resolver on: a learned preference of the import's own space decides, before memory and rule", async () => {
  const preference = (household: string | null, category: string) => ({
    id: `preference-${household ?? "personal"}`,
    user_id: USER,
    household_id: household,
    transaction_type: "expense",
    anchor_kind: "merchant",
    anchor_key: "пятёрочка",
    merchant_id: null,
    category_name: category,
    updated_at: "2026-12-01T00:00:00Z",
  });
  const seed = {
    rules: emailRules,
    preferences: [preference(null, "продукты"), preference(SPACE, "किराना")],
    remembered: ["row 00", "row 01"].map((key) => ({
      user_id: USER,
      transaction_type: "expense",
      match_key: key,
      category_name: "อาหาร",
      is_user_confirmed: true,
      use_count: 1,
      last_used_at: null,
    })),
  };
  const sent = [
    // Preference and remembered description both match: the preference wins.
    { category: "restaurants", description: "row 00", merchant: "Пятёрочка" },
    { category: "restaurants", description: "row 01" },
    { category: "restaurants", description: "row 02" },
  ];
  const personal = await runBatch({
    mode: "on",
    headers: INTERNAL,
    body: { manualImportMode: true },
    rows: sent,
    seed,
  });
  assertEquals(personal.stored, ["продукты", "อาหาร", "groceries"]);
  const space = await runBatch({
    mode: "on",
    headers: INTERNAL,
    body: { manualImportMode: true, householdId: SPACE, isPortfolio: true },
    rows: sent,
    seed,
  });
  assertEquals(space.stored, ["किराना", "อาหาร", "groceries"]);
});

Deno.test(
  "email import gives its analysis no rules and no resolver session, and saves unresolved categories",
  async () => {
    const read = (path: string) =>
      Deno.readTextFile(new URL(path, import.meta.url));
    const [webhook, review] = await Promise.all([
      read("../resend-inbound-webhook/index.ts"),
      read("../email-import-review-submit/index.ts"),
    ]);
    // Analysis: no rules, no full remembered list, no session. A rule can
    // therefore only be applied by the save.
    for (const absent of [
      "categoryRemaps",
      "confirmedCategoryPreferences",
      "categoryResolver",
      "openCategoryResolverSession",
    ]) {
      assertEquals(webhook.includes(absent), false, absent);
    }
    // Saves: neither marks its categories as already resolved or user-chosen,
    // and neither holds a file-import lease.
    for (const source of [webhook, review]) {
      assert(source.includes("saveTransactionsBatchInternal("));
      assert(source.includes("manualImportMode: true"));
      for (const absent of [
        "categoryAlreadyResolved",
        "categorySource",
        "fileImportLease",
      ]) {
        assertEquals(source.includes(absent), false, absent);
      }
    }
  },
);

// ── File import: the file's category column is the user's own data ──────────

for (const [caller, headers, body, keyFor] of [
  [
    "signed-in app",
    SIGNED_IN,
    { manualImportMode: true },
    (_index: number) => undefined,
  ],
  [
    "import worker holding the job lease",
    INTERNAL,
    { manualImportMode: true, fileImportLease: LEASE },
    (index: number) => `file-import-v1:${JOB}:${index}`,
  ],
] as const) {
  for (const mode of ["on", null] as const) {
    test(`file import by the ${caller}, resolver ${mode ?? "off"}: the file's own category names are kept in any script`, async () => {
      const fileNames = [
        "Haushalt & Garten",
        "子供の習い事",
        "مصروف البيت",
        "घर का खर्च",
        "ค่าใช้จ่ายในบ้าน",
        "Дом и ремонт",
      ];
      const run = await runBatch({
        mode,
        headers,
        body,
        rows: rows([...fileNames, "Groceries ", ...CUSTOM]).map(
          (row, index) => ({
            ...row,
            ...(keyFor(index) ? { idempotencyKey: keyFor(index) } : {}),
          }),
        ),
      });
      assertEquals(run.stored, [
        ...fileNames.map((name) => name.toLowerCase()),
        "groceries",
        ...CUSTOM,
      ]);
      assertEquals(run.result.summary.failed, 0);
      // A file import never ran category post-processing, and still does not.
      assertEquals(run.ensured, []);
      assertEquals(run.outsideRequests, 0);
    });
  }
}

test("file import, resolver on: an analyzed row is kept too, and the tiers still apply to the others", async () => {
  const run = await runBatch({
    mode: "on",
    headers: SIGNED_IN,
    body: { manualImportMode: true },
    rows: [
      {
        category: "子供の習い事",
        description: "row 00",
        categoryAlreadyResolved: true,
      },
      { category: "restaurants", description: "row 01" },
    ],
    seed: {
      rules: [
        {
          user_id: USER,
          transaction_type: "expense",
          from_category_name: "restaurants",
          to_category_name: "groceries",
          held: false,
        },
      ],
    },
  });
  assertEquals(run.stored, ["子供の習い事", "groceries"]);
});

// ── App AI review: signed in, analysis already resolved the category ────────

test("app batch, resolver on: an already resolved category in the list is stored without any lookup", async () => {
  const run = await runBatch({
    mode: "on",
    headers: SIGNED_IN,
    body: {},
    rows: rows(["restaurants", ...CUSTOM], { categoryAlreadyResolved: true }),
    seed: {
      // Neither may replace a category that analysis already resolved.
      rules: [
        {
          user_id: USER,
          transaction_type: "expense",
          from_category_name: "restaurants",
          to_category_name: "groceries",
          held: false,
        },
      ],
    },
  });
  assertEquals(run.stored, ["restaurants", ...CUSTOM]);
  assertEquals(run.reads.includes("user_classification_preferences"), false);
  assertEquals(run.ensured, []);
});

test("app batch, resolver on: a category no longer in the list is not stored or re-created", async () => {
  const run = await runBatch({
    mode: "on",
    headers: SIGNED_IN,
    body: {},
    rows: rows(["deleted since analysis", "restaurants"], {
      categoryAlreadyResolved: true,
    }),
    seed: { hidden: ["restaurants"] },
  });
  assertEquals(run.stored, ["other", "other"]);
  assertEquals(run.ensured, []);
});

test("app batch, resolver on: a row the user marked as their own choice is stored as chosen, in any script", async () => {
  const chosen = [
    "My New Category",
    "子供の習い事",
    "مصروف البيت",
    "घर का खर्च",
    "ค่าใช้จ่ายในบ้าน",
    "Дом и ремонт",
  ];
  const run = await runBatch({
    mode: "on",
    headers: SIGNED_IN,
    body: {},
    rows: [
      ...rows(chosen, { categorySource: "user" }),
      // The user's pick is not replaced by a rule or a preference either.
      {
        category: "restaurants",
        description: "row 06",
        merchant: "Sakura",
        categorySource: "user",
      },
      // Any other source value is not a user choice.
      {
        category: "Dining",
        description: "row 07",
        categorySource: "suggested",
      },
      { category: "Dining", description: "row 08", categorySource: "default" },
    ],
    seed: {
      rules: [
        {
          user_id: USER,
          transaction_type: "expense",
          from_category_name: "restaurants",
          to_category_name: "groceries",
          held: false,
        },
      ],
      preferences: [
        {
          id: "preference-1",
          user_id: USER,
          household_id: null,
          transaction_type: "expense",
          anchor_kind: "merchant",
          anchor_key: "sakura",
          merchant_id: null,
          category_name: "groceries",
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    },
  });
  assertEquals(run.stored, [
    ...chosen.map((name) => name.toLowerCase()),
    "restaurants",
    "other",
    "other",
  ]);
  // Only the names the user chose are saved as categories; a built-in is not.
  assertEquals(
    run.ensured,
    chosen.map((name) => `expense:${name.toLowerCase()}`).sort(),
  );
  assertEquals(run.outsideRequests, 0);
});

test("app batch, resolver off: the new per-row field changes nothing", async () => {
  const body = {};
  const sent = rows(["Dining", "My New Category", "restaurants"]);
  const without = await runBatch({
    mode: null,
    headers: SIGNED_IN,
    body,
    rows: sent,
  });
  const withField = await runBatch({
    mode: null,
    headers: SIGNED_IN,
    body,
    rows: sent.map((row) => ({ ...row, categorySource: "user" })),
  });
  assertEquals(without.stored, [
    "restaurants",
    "my new category",
    "restaurants",
  ]);
  assertEquals(withField.stored, without.stored);
  assertEquals(withField.ensured, without.ensured);
  assertEquals(withField.reads, without.reads);
});

test("no caller kind adds a model call or a per-row read with the resolver on", async () => {
  for (const [headers, body] of [
    [INTERNAL, {}],
    [INTERNAL, { manualImportMode: true }],
    [SIGNED_IN, { manualImportMode: true }],
    [SIGNED_IN, {}],
  ] as const) {
    const few = await runBatch({
      mode: "on",
      headers,
      body,
      rows: rows(Array.from({ length: 3 }, () => "Dining")),
    });
    const many = await runBatch({
      mode: "on",
      headers,
      body,
      rows: rows(Array.from({ length: 40 }, () => "Dining")),
    });
    assertEquals(few.outsideRequests, 0);
    assertEquals(many.outsideRequests, 0);
    const resolverReads = (run: typeof few) =>
      run.reads.filter((table) =>
        [
          "user_category_remaps",
          "user_classification_preferences",
          "user_category_preferences",
        ].includes(table),
      ).length;
    assertEquals(resolverReads(many), resolverReads(few));
    assert(!many.rpcCalls.includes("match_user_category_choices"));
  }
});
