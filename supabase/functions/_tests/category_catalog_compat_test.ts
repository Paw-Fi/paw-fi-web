/// <reference lib="deno.ns" />

// Owner rule (2026-12): the new category catalog limits what a model is
// OFFERED, never what a user already has. A bot, assistant, email import or
// verified capture that sends a previous-catalog key or the user's own
// category stores it as sent; an unknown or invented label still becomes
// "other". Each "keeps" case below stored "other" before the fix.

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  resolveBatchCategoryForStorage,
  resolveBatchCategoryWithResolver,
} from "../save-transactions-batch/request-normalization.ts";
import {
  type CategoryContext,
  isAvailableModelCategory,
} from "../shared/category-resolution.ts";
import { resolveTransactionCategory } from "../shared/category-resolver.ts";
import { classifyUserCategoryOverride } from "../shared/plaid-transaction-classification.ts";
import { mergeAllowedCategories } from "../shared/user-categories.ts";

const LEGACY = [
  "taxes and fees",
  "gifts and donations",
  "restaurants",
  "coffee & tea",
];
// A user's own category in a non-Latin script (Japanese: "home garden").
const CUSTOM = "家庭菜園";

/** The context an internal (model) batch loads: no legacy list in `allowed`. */
function modelContext(hidden: string[] = []): CategoryContext {
  return {
    ...mergeAllowedCategories({
      customCategories: [{ name: CUSTOM, transaction_type: "expense" }],
      hiddenCategories: hidden.map((category_name) => ({
        category_name,
        transaction_type: "expense" as const,
      })),
    }),
    preferences: [],
    confirmedPreferences: [],
    remaps: [],
  };
}

/** Each table answers its rows (default none), whatever the filter chain. */
function fakeDb(tables: Record<string, unknown[]> = {}) {
  const query = (rows: unknown[]) => {
    const builder: Record<string, unknown> = {};
    for (const method of [
      "select",
      "eq",
      "is",
      "in",
      "order",
      "limit",
      "abortSignal",
    ]) {
      builder[method] = () => builder;
    }
    builder.maybeSingle = () =>
      Promise.resolve({ data: rows[0] ?? null, error: null });
    builder.then = (resolve: (value: unknown) => unknown) =>
      resolve({ data: rows, error: null, count: rows.length });
    return builder;
  };
  return {
    from: (table: string) => query(tables[table] ?? []),
    rpc: () => Promise.resolve({ data: [], error: null }),
  };
}

const batchRow = (
  rawCategory: string,
  extra: Record<string, unknown> = {},
) => ({
  rawCategory,
  description: "Synthetic purchase",
  transactionType: "expense" as const,
  ctx: modelContext(),
  modelChoseCategory: true,
  ...extra,
});

const fallbackSession = {
  resolve: () => Promise.resolve({ category: "other", origin: "fallback" }),
} as never;

Deno.test(
  "model batch keeps previous-catalog keys and the user's own category (resolver off)",
  () => {
    for (const category of [...LEGACY, CUSTOM]) {
      for (const categoryAlreadyResolved of [true, false]) {
        assertEquals(
          resolveBatchCategoryForStorage(
            batchRow(category, { categoryAlreadyResolved }),
          ).category,
          category,
          `${category} / alreadyResolved=${categoryAlreadyResolved}`,
        );
      }
    }
  },
);

Deno.test(
  "model batch keeps previous-catalog keys and the user's own category (resolver on)",
  async () => {
    for (const category of [...LEGACY, CUSTOM]) {
      for (const categoryAlreadyResolved of [true, false]) {
        const result = await resolveBatchCategoryWithResolver({
          ...batchRow(category, { categoryAlreadyResolved }),
          session: fallbackSession,
          householdId: null,
        });
        assertEquals(
          result.category,
          category,
          `${category} / alreadyResolved=${categoryAlreadyResolved}`,
        );
      }
    }
  },
);

Deno.test(
  "model batch still refuses invented, wrong-type and hidden labels",
  async () => {
    const cases: Array<[string, CategoryContext]> = [
      ["artisanal widgets", modelContext()],
      ["salary", modelContext()], // an income key on an expense
      ["restaurants", modelContext(["restaurants"])], // hidden by the user
    ];
    for (const [category, ctx] of cases) {
      for (const categoryAlreadyResolved of [true, false]) {
        const row = batchRow(category, { ctx, categoryAlreadyResolved });
        assertEquals(
          resolveBatchCategoryForStorage(row).category,
          "other",
          category,
        );
        const resolved = await resolveBatchCategoryWithResolver({
          ...row,
          session: fallbackSession,
          householdId: null,
        });
        assertEquals(resolved.category, "other", category);
      }
    }
  },
);

Deno.test(
  "single bot/assistant save accepts previous-catalog keys without a lookup, and the user's own category",
  async () => {
    const noDb = {
      from: () => {
        throw new Error("a supported built-in needs no lookup");
      },
    };
    for (const category of LEGACY) {
      assertEquals(
        await isAvailableModelCategory(noDb, "user-1", "expense", category),
        true,
        category,
      );
    }
    assertEquals(
      await isAvailableModelCategory(
        noDb,
        "user-1",
        "income",
        "interest income",
      ),
      true,
    );

    const custom = fakeDb({
      user_transaction_categories: [
        { name: CUSTOM, transaction_type: "expense" },
      ],
    });
    assertEquals(
      await isAvailableModelCategory(custom, "user-1", "expense", CUSTOM),
      true,
    );
    assertEquals(
      await isAvailableModelCategory(
        fakeDb(),
        "user-1",
        "expense",
        "artisanal widgets",
      ),
      false,
    );
    assertEquals(
      await isAvailableModelCategory(fakeDb(), "user-1", "expense", "salary"),
      false,
    );
  },
);

Deno.test(
  "a verified hint keeps a previous-catalog key; a model answer stays limited to the automatic list",
  async () => {
    const merged = mergeAllowedCategories({
      customCategories: [{ name: CUSTOM, transaction_type: "expense" }],
    });
    const base = {
      supabase: fakeDb(),
      userId: "user-1",
      householdId: null,
      transactionType: "expense" as const,
      allowed: merged.allowedExpenseSet,
      automatic: merged.automaticExpenseSet,
      supported: merged.supportedExpenseSet,
      transaction: {
        merchant: "Synthetic shop",
        description: "Synthetic purchase",
      },
    };
    for (const category of [...LEGACY, CUSTOM]) {
      const verified = await resolveTransactionCategory({
        ...base,
        hint: { category, verified: true },
      });
      assertEquals(verified.category, category, category);
    }
    const invented = await resolveTransactionCategory({
      ...base,
      hint: { category: "artisanal widgets", verified: true },
    });
    assertEquals(invented.category, "other");
    // Unchanged: a model's own answer outside the automatic list is not saved.
    const modelAnswer = await resolveTransactionCategory({
      ...base,
      classify: () =>
        Promise.resolve({ category: "taxes and fees", reviewed: true }),
    });
    assertEquals(modelAnswer.category, "other");
  },
);

Deno.test(
  "a bank row edited to fees & charges classifies like bank fees",
  () => {
    assertEquals(
      classifyUserCategoryOverride("fees & charges", "expense"),
      "bank_fee",
    );
    assertEquals(
      classifyUserCategoryOverride("Fees & Charges", "expense"),
      "bank_fee",
    );
    assertEquals(
      classifyUserCategoryOverride("bank fees", "expense"),
      "bank_fee",
    );
    assertEquals(
      classifyUserCategoryOverride("taxes", "expense"),
      "consumer_spend",
    );
  },
);
