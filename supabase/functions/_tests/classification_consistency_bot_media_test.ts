/// <reference lib="deno.ns" />

// Bot analysis (Telegram and WhatsApp `analyze_expense`) runs the same analysis
// as the app. With the category resolver on it now receives the resolver
// session exactly as analyze-expense passes it, for a space the bot verified.
// The analysis itself is replaced by a probe, so no model is ever reached.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { runAnalyzeExpenseWithTimeout } from "../shared/bot/media-utils.ts";
import {
  type EdgeErrorRecord,
  setEdgeErrorTransportForTests,
} from "../shared/edge-error-alert.ts";
import type { CategoryContext } from "../shared/category-resolution.ts";
import { normalizeCategoryMatchKey } from "../shared/category-colors.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const SPACE = "22222222-2222-4222-8222-222222222222";
const OTHER_SPACE = "33333333-3333-4333-8333-333333333333";

type Row = Record<string, unknown>;

function fakeDb(
  seed: {
    preferences?: Row[];
    rules?: Row[];
    remembered?: Row[];
    members?: Row[];
    evidence?: Row[];
    fail?: Record<string, unknown>;
    flag?: unknown;
  } = {},
) {
  const tables: Record<string, Row[]> = {
    user_classification_preferences: seed.preferences ?? [],
    user_category_remaps: seed.rules ?? [],
    user_category_preferences: seed.remembered ?? [],
    household_members: seed.members ?? [
      { id: "member-1", household_id: SPACE, user_id: USER },
    ],
  };
  const reads: Array<{ table: string; filters: Record<string, unknown> }> = [];
  const rpcCalls: Array<{ name: string; args: Row }> = [];
  return {
    reads,
    rpcCalls,
    tablesRead: () => reads.map((read) => read.table),
    from(table: string) {
      assert(table in tables, `unexpected table ${table}`);
      const read = { table, filters: {} as Record<string, unknown> };
      reads.push(read);
      const tests: Array<(row: Row) => boolean> = [];
      let single = false;
      let limit: number | null = null;
      const run = () => {
        if (seed.fail?.[table]) return { data: null, error: seed.fail[table] };
        let rows = tables[table].filter((row) => tests.every((t) => t(row)));
        const count = rows.length;
        if (limit !== null) rows = rows.slice(0, limit);
        return { data: single ? (rows[0] ?? null) : rows, error: null, count };
      };
      // deno-lint-ignore no-explicit-any
      const chain: any = {
        select: () => chain,
        eq: (key: string, value: unknown) => {
          read.filters[key] = value;
          tests.push((row) => row[key] === value);
          return chain;
        },
        is: (key: string, value: unknown) => {
          read.filters[key] = value;
          tests.push((row) => (row[key] ?? null) === value);
          return chain;
        },
        in: (key: string, values: unknown[]) => {
          read.filters[key] = values;
          tests.push((row) => values.includes(row[key]));
          return chain;
        },
        order: () => chain,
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
          throw new Error(`bot analysis must not ${write}`);
        };
      return chain;
    },
    rpc(name: string, args: Row) {
      rpcCalls.push({ name, args });
      const result = Promise.resolve(
        name === "is_feature_enabled"
          ? { data: seed.flag ?? false, error: null }
          : {
              data: (seed.evidence ?? []).filter(
                (row) =>
                  (row.household_id ?? null) === (args.p_household_id ?? null),
              ),
              error: null,
            },
      );
      const call = {
        abortSignal: () => call,
        then: (
          resolve: (value: unknown) => unknown,
          reject: (reason: unknown) => unknown,
        ) => result.then(resolve, reject),
      };
      return call;
    },
  };
}

async function withMode<T>(mode: string | null, run: () => Promise<T>) {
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

const PAYLOAD = {
  userId: USER,
  text: "ร้านป้าแดง 120",
  currency: "THB",
  allowedExpenseCategories: ["groceries", "restaurants", "อาหาร", "other"],
  allowedIncomeCategories: ["salary", "other"],
  categoryPreferences: [],
  categoryRemaps: [],
};

/** Run the bot's analysis with a probe in place of the analysis itself. */
async function analyze(params: {
  mode: string | null;
  db: ReturnType<typeof fakeDb>;
  spaceId?: string | null;
  omitSpace?: boolean;
  // deno-lint-ignore no-explicit-any
  probe?: (args: any) => Promise<unknown>;
}) {
  // deno-lint-ignore no-explicit-any
  const calls: any[] = [];
  const result = await withMode(params.mode, () =>
    runAnalyzeExpenseWithTimeout(PAYLOAD, "key", 30000, "timed out", {
      preferredTimezone: "Asia/Bangkok",
      merchantEnrichment: { supabase: params.db },
      ...(params.omitSpace ? {} : { categorySpaceId: params.spaceId ?? null }),
      analyze: async (args) => {
        calls.push(args);
        return params.probe
          ? await params.probe(args)
          : { success: true, items: [], language: "en" };
      },
    }),
  );
  return { result, calls };
}

// The resolver bounds its new lookups with AbortSignal.timeout, whose timers
// outlive a test that finishes in milliseconds.
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const context = (confirmed: Row[] = []): CategoryContext => ({
  allowedExpenseSet: new Set(PAYLOAD.allowedExpenseCategories),
  allowedIncomeSet: new Set(PAYLOAD.allowedIncomeCategories),
  preferences: [],
  // deno-lint-ignore no-explicit-any
  confirmedPreferences: confirmed as any,
  remaps: [],
});

const preference = (household: string | null, category: string): Row => ({
  id: `preference-${household ?? "personal"}`,
  user_id: USER,
  household_id: household,
  transaction_type: "expense",
  anchor_kind: "merchant",
  anchor_key: normalizeCategoryMatchKey("ร้านป้าแดง"),
  merchant_id: null,
  category_name: category,
  updated_at: "2026-12-01T00:00:00Z",
});

for (const mode of [null, "off", "unknown"]) {
  test(`bot analysis, resolver ${mode ?? "unset"}: the analysis call is exactly today's and nothing is read`, async () => {
    const db = fakeDb({ preferences: [preference(null, "อาหาร")] });
    const { result, calls } = await analyze({ mode, db, spaceId: SPACE });
    assertEquals(result, { success: true, items: [], language: "en" });
    assertEquals(calls.length, 1);
    // The same object the bot built, not a copy with anything added.
    assert(calls[0].body === PAYLOAD);
    assertEquals(Object.keys(calls[0]).sort(), [
      "apiKey",
      "body",
      "merchantContext",
      "merchantDeadlineAt",
    ]);
    assertEquals(calls[0].merchantContext.userId, USER);
    assertEquals(calls[0].merchantContext.preferredTimezone, "Asia/Bangkok");
    assertEquals(db.reads, []);
    assertEquals(db.rpcCalls, []);
  });
}

test("bot analysis, resolver on: the session is passed with the verified space, and one analysis call is made", async () => {
  const remembered = [
    {
      user_id: USER,
      transaction_type: "expense",
      match_key: "weekly shop",
      category_name: "groceries",
      use_count: 1,
      last_used_at: null,
      is_user_confirmed: true,
    },
  ];
  const db = fakeDb({ remembered });
  const { calls } = await analyze({ mode: "on", db, spaceId: SPACE });
  assertEquals(calls.length, 1);
  const { categoryResolver } = calls[0].execution;
  assertEquals(categoryResolver.householdId, SPACE);
  assertEquals(typeof categoryResolver.session.resolve, "function");
  // The remembered descriptions the app's analysis is given are loaded too.
  assertEquals(calls[0].body.confirmedCategoryPreferences, remembered);
  assertEquals(
    { ...calls[0].body, confirmedCategoryPreferences: undefined },
    {
      ...PAYLOAD,
      confirmedCategoryPreferences: undefined,
    },
  );
  // Rules once, membership once, remembered descriptions once. No model.
  assertEquals(db.tablesRead().sort(), [
    "household_members",
    "user_category_preferences",
    "user_category_remaps",
  ]);
  const membership = db.reads.find(
    (read) => read.table === "household_members",
  );
  assertEquals(membership?.filters, { household_id: SPACE, user_id: USER });
});

test("bot analysis, resolver on: personal needs no membership check; an unverified or unknown space is undefined", async () => {
  const personal = fakeDb();
  const personalRun = await analyze({
    mode: "on",
    db: personal,
    spaceId: null,
  });
  assertEquals(
    personalRun.calls[0].execution.categoryResolver.householdId,
    null,
  );
  assertEquals(personal.tablesRead().includes("household_members"), false);

  const stranger = fakeDb();
  const strangerRun = await analyze({
    mode: "on",
    db: stranger,
    spaceId: OTHER_SPACE,
  });
  assertEquals(
    strangerRun.calls[0].execution.categoryResolver.householdId,
    undefined,
  );

  const failedCheck = fakeDb({
    fail: { household_members: { code: "XX000" } },
  });
  const failedRun = await analyze({
    mode: "on",
    db: failedCheck,
    spaceId: SPACE,
  });
  assertEquals(
    failedRun.calls[0].execution.categoryResolver.householdId,
    undefined,
  );

  const unknown = fakeDb();
  const unknownRun = await analyze({
    mode: "on",
    db: unknown,
    omitSpace: true,
  });
  assertEquals(
    unknownRun.calls[0].execution.categoryResolver.householdId,
    undefined,
  );
  assertEquals(unknown.tablesRead().includes("household_members"), false);
});

test("bot analysis, resolver on: the session resolves with the verified space's learning only", async () => {
  const seed = {
    preferences: [
      preference(null, "groceries"),
      preference(SPACE, "อาหาร"),
      preference(OTHER_SPACE, "restaurants"),
    ],
    evidence: [
      {
        household_id: OTHER_SPACE,
        category_name: "restaurants",
        merchant: "ร้านป้าแดง",
        raw_text: null,
        amount_cents: 12000,
        currency: "THB",
        date: "2026-11-01",
      },
    ],
  };
  const resolveWith = async (spaceId: string | null, omitSpace = false) => {
    const db = fakeDb(seed);
    // deno-lint-ignore no-explicit-any
    let resolution: any;
    // deno-lint-ignore no-explicit-any
    let pastChoices: any = "not asked";
    await analyze({
      mode: "on",
      db,
      spaceId,
      omitSpace,
      probe: async (args) => {
        const { session, householdId } = args.execution.categoryResolver;
        resolution = await session.resolve({
          ctx: context(args.body.confirmedCategoryPreferences),
          householdId,
          transactionType: "expense",
          transaction: { merchant: "ร้านป้าแดง", description: "ข้าวมันไก่" },
          hint: { category: "other", verified: false },
          classify: (choices: unknown) => {
            pastChoices = choices;
            return Promise.resolve({ category: "restaurants", reviewed: true });
          },
        });
        return { success: true, items: [], language: "en" };
      },
    });
    return { db, resolution, pastChoices };
  };

  const personal = await resolveWith(null);
  assertEquals(
    [personal.resolution.category, personal.resolution.origin],
    ["groceries", "preference"],
  );
  const space = await resolveWith(SPACE);
  assertEquals(
    [space.resolution.category, space.resolution.origin],
    ["อาหาร", "preference"],
  );
  // A space the user does not belong to: nothing learned there is read, and
  // the model the path already calls is asked with no history.
  for (const run of [
    await resolveWith(OTHER_SPACE),
    await resolveWith(null, true),
  ]) {
    assertEquals(
      [run.resolution.category, run.resolution.origin],
      ["restaurants", "ai"],
    );
    assertEquals(run.pastChoices, undefined);
    assertEquals(
      run.db.tablesRead().includes("user_classification_preferences"),
      false,
    );
    assertEquals(
      run.db.rpcCalls.some(
        (call) => call.name === "match_user_category_choices",
      ),
      false,
    );
  }
});

test("bot analysis, resolver in flag mode: follows the per-user flag", async () => {
  const off = fakeDb({ flag: false });
  const offRun = await analyze({ mode: "flag", db: off, spaceId: null });
  assertEquals("execution" in offRun.calls[0], false);
  assert(offRun.calls[0].body === PAYLOAD);

  const on = fakeDb({ flag: true });
  const onRun = await analyze({ mode: "flag", db: on, spaceId: null });
  assertEquals(onRun.calls[0].execution.categoryResolver.householdId, null);
});

test("bot analysis, resolver on: unreadable rules fail the analysis as the bot's failures do today, without calling the model", async () => {
  const db = fakeDb({ fail: { user_category_remaps: { code: "XX000" } } });
  const errors: unknown[] = [];
  const reports: EdgeErrorRecord[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  setEdgeErrorTransportForTests(async (record) => void reports.push(record));
  try {
    const { result, calls } = await analyze({ mode: "on", db, spaceId: null });
    assertEquals(calls.length, 0);
    assertEquals(result.success, false);
    assertEquals(result.error, "timed out");
  } finally {
    console.error = originalError;
    setEdgeErrorTransportForTests(null);
  }
  assertEquals(errors.length, 1);
  assertEquals(reports.length, 1, "the failed analysis is reported once");
});

test("both bots pass their default save space to every analysis call", async () => {
  // Both bots analyze through the shared turn, which makes the one call.
  for (const bot of ["../telegram-ai-bot/index.ts", "../twilio-whatsapp-ai-bot/index.ts"]) {
    const source = await Deno.readTextFile(new URL(bot, import.meta.url));
    assertEquals(source.includes("runAnalyzeExpenseWithTimeout("), false, bot);
    assert(source.includes("runBotTurn({"), bot);
  }
  for (const [path, expected] of [
    ["../shared/bot/bot-turn.ts", 1],
  ] as const) {
    const source = await Deno.readTextFile(new URL(path, import.meta.url));
    const calls = source.split("runAnalyzeExpenseWithTimeout(").length - 1;
    const spaces =
      source.split("categorySpaceId: preferredSpaceId,").length - 1;
    assertEquals(calls, expected, path);
    assertEquals(spaces, calls, path);
    // The space is the bot's own verified default, never a tool argument.
    assertEquals(source.includes("categorySpaceId: call.args"), false, path);
  }
});
