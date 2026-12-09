import assert from "node:assert/strict";
import test from "node:test";
import {
  isCategoryChoiceRecordingEnabled,
  isExplicitUserCategoryCorrection,
  recordUserCategoryChoice,
  scheduleCategoryCorrectionRecording,
} from "../supabase/functions/shared/category-choices.ts";

const correction = {
  isAuthenticatedUser: true,
  isAssistantRequest: false,
  requestedCategory: "groceries",
  previousCategory: "car repairs",
  updatedCategory: "groceries",
};

/** A service client whose catalogue reads and recorder call can be scripted. */
function client({ custom = [], hidden = [], catalogError = null, rpc } = {}) {
  const calls = [];
  const signals = [];
  return {
    calls,
    signals,
    from(table) {
      const result = {
        data: catalogError
          ? null
          : table === "user_transaction_categories"
            ? custom
            : hidden,
        error: catalogError,
      };
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => Promise.resolve(result),
      };
      return chain;
    },
    rpc(fn, args) {
      calls.push({ fn, args });
      const run = () => (rpc ? rpc(fn, args) : Promise.resolve({ error: null }));
      return { abortSignal: (signal) => (signals.push(signal), run()) };
    },
  };
}

const choice = {
  userId: "user-1",
  expenseId: "expense-1",
  transactionType: "expense",
  category: "Groceries ",
  previousCategory: "car repairs",
  merchant: "  佐藤商店　本店 ",
  description: "Juweria Ayesha – UPI Ref 484837320590",
  source: "correction",
};

async function withEnv(value, run) {
  const original = globalThis.Deno;
  const runtime = globalThis.EdgeRuntime;
  globalThis.Deno = { env: { get: () => value } };
  try {
    return await run();
  } finally {
    if (original === undefined) delete globalThis.Deno;
    else globalThis.Deno = original;
    if (runtime === undefined) delete globalThis.EdgeRuntime;
    else globalThis.EdgeRuntime = runtime;
  }
}

async function captureWarnings(run) {
  const logs = [];
  const warn = console.warn;
  console.warn = (...args) => logs.push(JSON.stringify(args));
  try {
    await run();
  } finally {
    console.warn = warn;
  }
  return logs;
}

test("only a signed-in user's own category change counts as a correction", () => {
  assert.equal(isExplicitUserCategoryCorrection(correction), true);
  for (const override of [
    { isAuthenticatedUser: false }, // bot or internal caller: a model chose
    { isAssistantRequest: true },
    { requestedCategory: undefined }, // the edit did not touch the category
    { previousCategory: " Groceries " }, // unchanged apart from case and spacing
    { updatedCategory: "" },
    { updatedCategory: null },
  ])
    assert.equal(
      isExplicitUserCategoryCorrection({ ...correction, ...override }),
      false,
      JSON.stringify(override),
    );
  // A non-Latin custom category and a move away from no category both count.
  assert.equal(
    isExplicitUserCategoryCorrection({
      ...correction,
      previousCategory: null,
      updatedCategory: "家族の食費",
    }),
    true,
  );
});

test("recording is off unless the switch is explicitly on", async () => {
  const original = globalThis.Deno;
  delete globalThis.Deno;
  try {
    assert.equal(isCategoryChoiceRecordingEnabled(), false);
  } finally {
    if (original !== undefined) globalThis.Deno = original;
  }
  for (const [value, expected] of [[undefined, false], ["false", false], ["1", false], ["true", true]])
    await withEnv(value, () =>
      assert.equal(isCategoryChoiceRecordingEnabled(), expected),
    );
});

test("the recorder sends the chosen category and mechanical keys, bounded by a timeout", async () => {
  const supabase = client();
  const logs = await captureWarnings(() =>
    recordUserCategoryChoice({ ...choice, supabase }),
  );
  assert.deepEqual(supabase.calls, [{
    fn: "record_user_category_choice",
    args: {
      p_user_id: "user-1",
      p_expense_id: "expense-1",
      p_category: "groceries",
      p_previous_category: "car repairs",
      p_merchant_key: "佐藤商店 本店",
      p_description_key: "juweria ayesha upi ref 484837320590",
      p_source: "correction",
    },
  }]);
  assert.equal(supabase.signals.length, 1);
  assert.ok(supabase.signals[0] instanceof AbortSignal);
  assert.deepEqual(logs, []);
});

test("only a category in the user's current list for that type is evidence", async () => {
  const cases = [
    // [category, type, custom rows, hidden rows, recorded?]
    ["groceries", "expense", [], [], true],
    ["家族の食費", "expense", [{ name: "家族の食費", transaction_type: "expense" }], [], true],
    ["made up label", "expense", [], [], false],
    ["groceries", "expense", [], [{ category_name: "groceries", transaction_type: "expense" }], false],
    ["salary", "expense", [], [], false], // an income label on an expense
    ["salary", "income", [], [], true],
    ["家族の食費", "income", [{ name: "家族の食費", transaction_type: "expense" }], [], false],
  ];
  for (const [category, transactionType, custom, hidden, recorded] of cases) {
    const supabase = client({ custom, hidden });
    await recordUserCategoryChoice({ ...choice, category, transactionType, supabase });
    assert.equal(supabase.calls.length, recorded ? 1 : 0, `${category} as ${transactionType}`);
  }
});

test("failures never throw and never log transaction content", async () => {
  const logs = await captureWarnings(async () => {
    await recordUserCategoryChoice({
      ...choice,
      supabase: client({ rpc: async () => ({ error: { code: "42P01", message: "relation missing: Juweria" } }) }),
    });
    await recordUserCategoryChoice({
      ...choice,
      supabase: client({ rpc: async () => { throw new Error("network down: 佐藤商店"); } }),
    });
    // An unreadable catalogue means nothing is recorded at all.
    const unreadable = client({ catalogError: { code: "57014", message: "timeout" } });
    await recordUserCategoryChoice({ ...choice, supabase: unreadable });
    assert.equal(unreadable.calls.length, 0);
  });
  assert.deepEqual(logs, [
    '["[category-choices] record failed",{"code":"42P01"}]',
    '["[category-choices] record failed",{"code":"exception"}]',
    '["[category-choices] record failed",{"code":"exception"}]',
  ]);
});

test("a correction is scheduled in the background only when recording is on", async () => {
  const request = (supabase, overrides = {}) =>
    scheduleCategoryCorrectionRecording({
      supabase,
      isAuthenticatedUser: true,
      isAssistantRequest: false,
      userId: "user-1",
      expenseId: "expense-1",
      requestedCategory: "groceries",
      previousCategory: "car repairs",
      updatedExpense: { category: "groceries", type: "expense", merchant: "佐藤商店", raw_text: "牛乳と卵" },
      ...overrides,
    });

  await withEnv("false", () => assert.equal(request(client()), null));
  await withEnv("true", async () => {
    for (const overrides of [
      { isAuthenticatedUser: false },
      { isAssistantRequest: true },
      { userId: null },
      { updatedExpense: null },
      { requestedCategory: undefined },
      { previousCategory: "Groceries" },
    ])
      assert.equal(request(client(), overrides), null, JSON.stringify(overrides));

    const kept = [];
    globalThis.EdgeRuntime = { waitUntil: (task) => kept.push(task) };
    const supabase = client();
    const task = request(supabase, {
      updatedExpense: { category: "salary", type: "INCOME", merchant: null, raw_text: "" },
      previousCategory: "income",
    });
    assert.deepEqual(kept, [task]);
    await task;
    assert.equal(supabase.calls[0].args.p_category, "salary");
    assert.equal(supabase.calls[0].args.p_merchant_key, null);
    assert.equal(supabase.calls[0].args.p_description_key, null);
  });
});
