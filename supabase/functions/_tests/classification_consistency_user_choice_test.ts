/// <reference lib="deno.ns" />

// A category the user states in an interactive entry is theirs. With the
// category resolver on or off, no learned preference, remembered description,
// category rule or model answer may replace it. Models and the database are
// fakes: no network, no credentials.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  type CategoryContext,
  type CategoryResolverSession,
  openCategoryResolverSession,
} from "../shared/category-resolution.ts";
import {
  normalizeCategoryMatchKey,
  normalizePreferenceMatchKey,
} from "../shared/category-colors.ts";
import { runInteractiveTransactionAnalysis } from "../shared/interactive-transaction-analysis.ts";
import type { InteractiveContext } from "../shared/interactive-transaction-contract.ts";

const USER = "11111111-1111-4111-8111-111111111111";
const SPACE = "22222222-2222-4222-8222-222222222222";

type Row = Record<string, unknown>;

/** What the user states, and what everything else would rather store. */
const STATED = [
  ["Latin", "haustier", "Tierarzt Müller", "Impfung"],
  ["CJK", "保育料", "さくら保育園", "十二月の保育料"],
  ["Arabic", "مطاعم", "مطعم الأمل", "عشاء مع العائلة"],
  ["Devanagari", "किराना", "शर्मा किराना", "दूध और ब्रेड"],
  ["Thai", "อาหาร", "ร้านป้าแดง", "ข้าวมันไก่"],
  ["Cyrillic", "продукты", "Пятёрочка", "молоко и хлеб"],
  // A generic category is a valid choice too.
  ["generic", "other", "Corner Shop", "weekly shop"],
] as const;
const ELSEWHERE = "groceries";
const EXPENSE = [
  ...new Set([
    ...STATED.map(([, category]) => category),
    ELSEWHERE,
    "restaurants",
  ]),
];
const INCOME = ["salary", "other"];

const interactiveContext: InteractiveContext = {
  userId: USER,
  defaultSpaceId: "personal",
  defaultWalletId: null,
  currency: "EUR",
  date: "2026-12-10",
  language: "en",
  expenseCategories: EXPENSE,
  incomeCategories: INCOME,
  spaces: [
    { id: "personal", name: "Personal", isPortfolio: false, members: [] },
    {
      id: SPACE,
      name: "家族",
      isPortfolio: true,
      members: [{ userId: USER, name: "Charles" }],
    },
  ],
  wallets: [],
};

function fakeDb(seed: { preferences: Row[]; rules: Row[] }) {
  const tables: Record<string, Row[]> = {
    user_classification_preferences: seed.preferences,
    user_category_remaps: seed.rules,
  };
  const reads: string[] = [];
  const rpcCalls: string[] = [];
  return {
    reads,
    rpcCalls,
    from(table: string) {
      assert(table in tables, `unexpected table ${table}`);
      reads.push(table);
      const tests: Array<(row: Row) => boolean> = [];
      let single = false;
      const run = () => {
        const rows = tables[table].filter((row) => tests.every((t) => t(row)));
        return {
          data: single ? (rows[0] ?? null) : rows,
          error: null,
          count: rows.length,
        };
      };
      // deno-lint-ignore no-explicit-any
      const chain: any = {
        select: () => chain,
        eq: (key: string, value: unknown) => {
          tests.push((row) => row[key] === value);
          return chain;
        },
        is: (key: string, value: unknown) => {
          tests.push((row) => (row[key] ?? null) === value);
          return chain;
        },
        in: (key: string, values: unknown[]) => {
          tests.push((row) => values.includes(row[key]));
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        range: () => chain,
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
      return chain;
    },
    rpc(name: string) {
      rpcCalls.push(name);
      const result = Promise.resolve({ data: [], error: null });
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

async function withResolverOn<T>(run: () => Promise<T>): Promise<T> {
  const previous = Deno.env.get("CATEGORY_RESOLVER_MODE");
  Deno.env.set("CATEGORY_RESOLVER_MODE", "on");
  try {
    return await run();
  } finally {
    if (previous === undefined) Deno.env.delete("CATEGORY_RESOLVER_MODE");
    else Deno.env.set("CATEGORY_RESOLVER_MODE", previous);
  }
}

/** Everything that could replace the stated category points at ELSEWHERE. */
function competing(
  stated: string,
  merchant: string,
  description: string,
  household: string | null,
) {
  const preferences: Row[] = [
    ["merchant", merchant],
    ["description", description],
  ].map(([kind, text], index) => ({
    id: `preference-${index}`,
    user_id: USER,
    household_id: household,
    transaction_type: "expense",
    anchor_kind: kind,
    anchor_key: normalizeCategoryMatchKey(text),
    merchant_id: null,
    category_name: ELSEWHERE,
    updated_at: "2026-12-01T00:00:00Z",
  }));
  const rules: Row[] = [
    {
      user_id: USER,
      transaction_type: "expense",
      from_category_name: stated,
      to_category_name: ELSEWHERE,
      use_count: 1,
      last_used_at: null,
      held: false,
    },
  ];
  const ctx: CategoryContext = {
    allowedExpenseSet: new Set(EXPENSE),
    allowedIncomeSet: new Set(INCOME),
    preferences: [],
    confirmedPreferences: [
      {
        transaction_type: "expense",
        match_key: normalizePreferenceMatchKey(description)!,
        category_name: ELSEWHERE,
        use_count: 1,
        last_used_at: null,
        is_user_confirmed: true,
      },
    ],
    // deno-lint-ignore no-explicit-any
    remaps: rules as any,
  };
  return { preferences, rules, ctx };
}

async function interactive(params: {
  category: string;
  merchant: string;
  description: string;
  explicitCategory: boolean;
  ctx: CategoryContext;
  session: CategoryResolverSession | null;
  spaceId?: string;
}) {
  const phases: string[] = [];
  let overrides: unknown;
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "source text" },
    request: { version: 1, answers: [] },
    context: interactiveContext,
    categoryContext: params.ctx,
    categoryResolver: params.session,
    complete: (phase, _model, payload) => {
      phases.push(phase);
      if (phase === "extract") {
        return Promise.resolve({
          decision: "ready",
          items: [
            {
              type: "expense",
              amount: 20,
              category: params.category,
              description: params.description,
              merchant: params.merchant,
              ...(params.spaceId ? { spaceId: params.spaceId } : {}),
              explicitFields: [
                "merchant",
                ...(params.spaceId ? ["spaceId"] : []),
                ...(params.explicitCategory ? ["category"] : []),
              ],
            },
          ],
        });
      }
      // No cross-check agreement, so the verifier sees the overrides.
      if (phase === "crosscheck") {
        return Promise.resolve({ decision: "correction" });
      }
      overrides = payload.categoryOverrides;
      // The verifier can approve or reject; it never supplies a category.
      return Promise.resolve({ approved: true, category: ELSEWHERE });
    },
  });
  if (result.requireCorrection) throw new Error("unexpected clarification");
  return { category: result.items[0].category, overrides, phases };
}

// The resolver bounds its new lookups with AbortSignal.timeout, whose timers
// outlive a test that finishes in milliseconds.
const test = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

for (const [script, stated, merchant, description] of STATED) {
  for (const household of [null, SPACE]) {
    const where = household ? "a space" : "personal";

    test(`interactive, resolver off, ${script}, ${where}: a stated category beats preference, memory, rule and model`, async () => {
      const { ctx } = competing(stated, merchant, description, household);
      const run = await interactive({
        category: stated,
        merchant,
        description,
        explicitCategory: true,
        ctx,
        session: null,
        spaceId: household ?? undefined,
      });
      assertEquals(run.category, stated);
      assertEquals(run.overrides, []);
      assertEquals(run.phases, ["extract", "crosscheck", "verify"]);
    });

    test(`interactive, resolver on, ${script}, ${where}: a stated category beats preference, memory, rule and model, and reads nothing`, async () => {
      const { preferences, rules, ctx } = competing(
        stated,
        merchant,
        description,
        household,
      );
      const db = fakeDb({ preferences, rules });
      const session = await withResolverOn(() =>
        openCategoryResolverSession({ supabase: db, userId: USER }),
      );
      assert(session, "the resolver should be on");
      const readsAfterOpening = db.reads.length;
      const run = await interactive({
        category: stated,
        merchant,
        description,
        explicitCategory: true,
        ctx,
        session,
        spaceId: household ?? undefined,
      });
      assertEquals(run.category, stated);
      assertEquals(run.overrides, []);
      // The same two model calls as with the resolver off, and no lookup.
      assertEquals(run.phases, ["extract", "crosscheck", "verify"]);
      assertEquals(db.reads.length, readsAfterOpening);
      assertEquals(db.rpcCalls, []);
    });

    test(`interactive, ${script}, ${where}: the same label NOT stated by the user is still replaced, so the test above proves protection`, async () => {
      const { preferences, rules, ctx } = competing(
        stated,
        merchant,
        description,
        household,
      );
      const off = await interactive({
        category: stated,
        merchant,
        description,
        explicitCategory: false,
        ctx,
        session: null,
        spaceId: household ?? undefined,
      });
      assertEquals(off.category, ELSEWHERE);
      const db = fakeDb({ preferences, rules });
      const session = await withResolverOn(() =>
        openCategoryResolverSession({ supabase: db, userId: USER }),
      );
      const on = await interactive({
        category: stated,
        merchant,
        description,
        explicitCategory: false,
        ctx,
        session,
        spaceId: household ?? undefined,
      });
      assertEquals(on.category, ELSEWHERE);
      assertEquals(on.phases, off.phases);
    });
  }
}
