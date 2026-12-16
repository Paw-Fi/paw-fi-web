import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  coerceCategoryToAllowed,
  getExpenseCategories,
  getIncomeCategories,
  normalizeCategoryForStorage,
  normalizePreferenceMatchKey,
  sanitizeCategoryName,
} from "../shared/category-colors.ts";
import {
  applyCategoryRemap,
  applyPreferencesToItems,
  mergeAllowedCategories,
  matchConfirmedCategoryPreference,
  learnUserCategoryPreference,
  fetchConfirmedCategoryPreferences,
} from "../shared/user-categories.ts";

function withSilencedConsoleWarn<T>(fn: () => T): T {
  const original = console.warn;
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.warn = original;
  }
}

Deno.test(
  "confirmed preferences match non-Latin descriptions without losing script",
  () => {
    const key = normalizePreferenceMatchKey("牛乳と卵 ・ ٢,٥");
    assertEquals(key, "牛乳と卵 ٢ ٥");
    assertEquals(
      matchConfirmedCategoryPreference({
        description: "牛乳と卵 ・ ٢,٥",
        transactionType: "expense",
        preferences: [
          {
            transaction_type: "expense",
            match_key: key!,
            category_name: "groceries",
            use_count: 1,
            last_used_at: null,
            is_user_confirmed: true,
          },
        ],
      }),
      "groceries",
    );
  },
);

Deno.test(
  "manual category correction records confirmed provenance",
  async () => {
    const saved: Record<string, unknown>[] = [];
    const query = {
      select: (_: string) => query,
      eq: (_: string, __: unknown) => query,
      upsert: (row: Record<string, unknown>) => {
        saved.push(row);
        return query;
      },
      maybeSingle: async () => ({ data: { use_count: 1 }, error: null }),
    };
    await learnUserCategoryPreference({
      supabase: { from: (_: string) => query },
      userId: "user-1",
      transactionType: "expense",
      descriptionText: "パンと牛乳",
      categoryName: "groceries",
      isUserConfirmed: true,
    });
    assertEquals(saved[0].match_key, "パンと牛乳");
    assertEquals(saved[0].is_user_confirmed, true);
  },
);

Deno.test(
  "confirmed corrections are read beyond the first database page",
  async () => {
    const rows = Array.from({ length: 201 }, (_, index) => ({
      transaction_type: "expense" as const,
      match_key: `item ${index}`,
      category_name: "groceries",
      use_count: 1,
      last_used_at: null,
      is_user_confirmed: true,
    }));
    const requested: number[] = [];
    const query = {
      select: (_: string) => query,
      eq: (_: string, __: unknown) => query,
      order: (_: string) => query,
      range: async (start: number, end: number) => {
        requested.push(start);
        return { data: rows.slice(start, end + 1), error: null };
      },
    };
    const result = await fetchConfirmedCategoryPreferences({
      supabase: { from: (_: string) => query },
      userId: "user-1",
    });
    assertEquals(result.length, 201);
    assertEquals(requested, [0, 200]);
  },
);

Deno.test("category: sanitizeCategoryName accepts safe custom category", () => {
  assertEquals(sanitizeCategoryName("Coffee & Tea"), "coffee & tea");
});

Deno.test("category: sanitizeCategoryName rejects backticks", () => {
  assertEquals(sanitizeCategoryName("rent `oops`"), null);
});

Deno.test("category: sanitizeCategoryName rejects overly long names", () => {
  const longName = "a".repeat(97);
  assertEquals(sanitizeCategoryName(longName), null);
});

Deno.test(
  "category: normalizeCategoryForStorage preserves unknown custom",
  () => {
    assertEquals(
      withSilencedConsoleWarn(() => normalizeCategoryForStorage("My Custom")),
      "my custom",
    );
  },
);

Deno.test(
  "category: normalizeCategoryForStorage keeps income gift canonical",
  () => {
    assertEquals(normalizeCategoryForStorage("gift"), "gift");
  },
);

Deno.test(
  "category: coerceCategoryToAllowed returns other when not allowed",
  () => {
    const allowed = new Set(["groceries", "rent"]);
    assertEquals(
      withSilencedConsoleWarn(() =>
        coerceCategoryToAllowed("my custom", allowed),
      ),
      "other",
    );
  },
);

Deno.test(
  "category: coerceCategoryToAllowed preserves allowed custom containing built-in word",
  () => {
    const allowed = new Set(["restaurants", "cat insurance"]);
    assertEquals(
      coerceCategoryToAllowed("cat insurance", allowed),
      "cat insurance",
    );
  },
);

Deno.test(
  "user-categories: mergeAllowedCategories includes custom in correct sets",
  () => {
    const merged = mergeAllowedCategories({
      customCategories: [
        { name: "Side Hustle", transaction_type: "income" },
        { name: "Chores", transaction_type: "expense" },
        { name: "Allowance", transaction_type: "income" },
      ],
    });

    assert(merged.incomeCategories.includes("side hustle"));
    assert(!merged.expenseCategories.includes("side hustle"));

    assert(merged.expenseCategories.includes("chores"));
    assert(!merged.incomeCategories.includes("chores"));

    assert(merged.incomeCategories.includes("allowance"));
  },
);

Deno.test(
  "user-categories: mergeAllowedCategories places custom categories before defaults",
  () => {
    const merged = mergeAllowedCategories({
      customCategories: [
        { name: "Pet Insurance", transaction_type: "expense" },
        { name: "Side Hustle", transaction_type: "income" },
      ],
    });

    assertEquals(merged.expenseCategories[0], "pet insurance");
    assertEquals(merged.incomeCategories[0], "side hustle");
  },
);

Deno.test(
  "user-categories: applyPreferencesToItems uses preferred category when allowed",
  () => {
    const merged = mergeAllowedCategories({ customCategories: [] });

    const items = [
      {
        type: "expense" as const,
        description: "Starbucks latte",
        category: "other",
      },
    ];

    const preferences = [
      {
        transaction_type: "expense" as const,
        match_key: "starbucks latte",
        category_name: "coffee & tea",
        use_count: 3,
        last_used_at: null,
        is_user_confirmed: true,
      },
    ];

    const out = applyPreferencesToItems({
      items,
      preferences,
      allowedExpenseCategories: merged.supportedExpenseSet,
      allowedIncomeCategories: merged.supportedIncomeSet,
    });

    assertEquals(out[0].category, "coffee & tea");
  },
);

Deno.test(
  "user-categories: applyPreferencesToItems does not apply if preferred not allowed",
  () => {
    const allowedExpenseSet = new Set(["rent", "groceries"]);
    const allowedIncomeSet = new Set(getIncomeCategories());

    const items = [
      {
        type: "expense" as const,
        description: "Starbucks latte",
        category: "other",
      },
    ];

    const preferences = [
      {
        transaction_type: "expense" as const,
        match_key: "starbucks latte",
        category_name: "coffee & tea",
        use_count: 1,
        last_used_at: null,
        is_user_confirmed: true,
      },
    ];

    const out = applyPreferencesToItems({
      items,
      preferences,
      allowedExpenseCategories: allowedExpenseSet,
      allowedIncomeCategories: allowedIncomeSet,
    });

    assertEquals(out[0].category, "other");
  },
);

Deno.test(
  "user-categories: applyPreferencesToItems preserves custom categories containing built-in words",
  () => {
    const allowedExpenseSet = new Set(["restaurants", "pet insurance"]);
    const allowedIncomeSet = new Set(getIncomeCategories());

    const items = [
      {
        type: "expense" as const,
        description: "Sushi place",
        category: "restaurants",
      },
    ];

    const preferences = [
      {
        transaction_type: "expense" as const,
        match_key: "sushi place",
        category_name: "pet insurance",
        use_count: 2,
        last_used_at: null,
        is_user_confirmed: true,
      },
    ];

    const out = applyPreferencesToItems({
      items,
      preferences,
      allowedExpenseCategories: allowedExpenseSet,
      allowedIncomeCategories: allowedIncomeSet,
    });

    assertEquals(out[0].category, "pet insurance");
  },
);

Deno.test(
  "user-categories: applyCategoryRemap preserves custom remap target",
  () => {
    const out = applyCategoryRemap({
      categoryName: "restaurants",
      transactionType: "expense",
      remaps: [
        {
          transaction_type: "expense",
          from_category_name: "restaurants",
          to_category_name: "pet insurance",
          use_count: 1,
          last_used_at: null,
        },
      ],
      allowedExpenseCategories: new Set(["restaurants", "pet insurance"]),
      allowedIncomeCategories: new Set(getIncomeCategories()),
    });

    assertEquals(out, "pet insurance");
  },
);

Deno.test(
  "user-categories: applyCategoryRemap keeps custom source when no remap row matches",
  () => {
    const out = applyCategoryRemap({
      categoryName: "cat insurance",
      transactionType: "expense",
      remaps: [
        {
          transaction_type: "expense",
          from_category_name: "restaurants",
          to_category_name: "cat insurance",
          use_count: 1,
          last_used_at: null,
        },
      ],
      allowedExpenseCategories: new Set(["cat insurance", "restaurants"]),
      allowedIncomeCategories: new Set(getIncomeCategories()),
    });

    assertEquals(out, "cat insurance");
  },
);

Deno.test("category lists: built-in lists remain non-empty", () => {
  assert(getExpenseCategories().length > 0);
  assert(getIncomeCategories().length > 0);
});

Deno.test(
  "user-categories: mergeAllowedCategories excludes hidden categories",
  () => {
    const merged = mergeAllowedCategories({
      customCategories: [{ name: "side hustle", transaction_type: "income" }],
      hiddenCategories: [
        { category_name: "groceries", transaction_type: "expense" },
        { category_name: "side hustle", transaction_type: "income" },
      ],
    });

    assert(!merged.expenseCategories.includes("groceries"));
    assert(!merged.incomeCategories.includes("side hustle"));

    // fallbacks still present
    assert(merged.expenseCategories.includes("other"));
  },
);

Deno.test(
  "user-categories: mergeAllowedCategories excludes reserved custom names",
  () => {
    const merged = mergeAllowedCategories({
      customCategories: [
        { name: "default", transaction_type: "expense" },
        { name: "unknown", transaction_type: "income" },
      ],
    });

    assert(!merged.expenseCategories.includes("default"));
    assert(!merged.incomeCategories.includes("unknown"));
    assert(merged.expenseCategories.includes("uncategorized"));
  },
);

Deno.test(
  "the default taxonomy keeps retired keys out of a general AI catalogue",
  () => {
    const merged = mergeAllowedCategories({ customCategories: [] });
    assertEquals(merged.expenseCategories.length, 41);
    assertEquals(merged.incomeCategories.length, 12);
    assertEquals(
      new Set([...merged.expenseCategories, ...merged.incomeCategories]).size,
      52,
    );
    for (const [retired, active] of [
      ["restaurants", "dining out"],
      ["fuel / gas", "fuel gas"],
      ["fitness & gym", "fitness"],
    ]) {
      assert(!merged.allowedExpenseSet.has(retired));
      assert(merged.allowedExpenseSet.has(active));
      assert(merged.supportedExpenseSet.has(retired));
      assertEquals(normalizeCategoryForStorage(retired), retired);
      assertEquals(normalizeCategoryForStorage(active), active);
    }
    assert(merged.allowedIncomeSet.has("investment income"));
    assert(!merged.allowedIncomeSet.has("interest income"));
    assert(merged.supportedIncomeSet.has("interest income"));
  },
);

Deno.test(
  "only an active personal rule adds a retired source to the AI catalogue",
  () => {
    const remap = {
      transaction_type: "expense" as const,
      from_category_name: "restaurants",
      to_category_name: "coffee & tea",
      use_count: 1,
      last_used_at: null,
    };
    const visible = mergeAllowedCategories({
      customCategories: [],
      remaps: [remap],
    });
    assert(visible.allowedExpenseSet.has("restaurants"));
    assert(!visible.allowedExpenseSet.has("coffee & tea"));
    assertEquals(
      applyCategoryRemap({
        categoryName: "restaurants",
        transactionType: "expense",
        remaps: [remap],
        allowedExpenseCategories: visible.supportedExpenseSet,
      }),
      "coffee & tea",
    );

    const hidden = mergeAllowedCategories({
      customCategories: [],
      remaps: [remap],
      hiddenCategories: [
        { category_name: "coffee & tea", transaction_type: "expense" },
      ],
    });
    assert(!hidden.allowedExpenseSet.has("restaurants"));
    assert(!hidden.supportedExpenseSet.has("coffee & tea"));

    const held = mergeAllowedCategories({
      customCategories: [{ name: "保育料", transaction_type: "expense" }],
      remaps: [{ ...remap, held: true }],
    });
    assert(!held.allowedExpenseSet.has("restaurants"));
    assert(held.allowedExpenseSet.has("保育料"));
  },
);
