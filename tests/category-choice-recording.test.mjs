import assert from "node:assert/strict";
import test from "node:test";
import {
  isCategoryChoiceRecordingEnabled,
  isExplicitUserCategoryCorrection,
  recordUserCategoryChoice,
} from "../supabase/functions/shared/category-choices.ts";

const correction = {
  isAuthenticatedUser: true,
  isAssistantRequest: false,
  requestedCategory: "groceries",
  previousCategory: "car repairs",
  updatedCategory: "groceries",
};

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

test("recording is off unless the switch is explicitly on", () => {
  const original = globalThis.Deno;
  try {
    delete globalThis.Deno;
    assert.equal(isCategoryChoiceRecordingEnabled(), false);
    for (const [value, expected] of [[undefined, false], ["false", false], ["1", false], ["true", true]]) {
      globalThis.Deno = { env: { get: () => value } };
      assert.equal(isCategoryChoiceRecordingEnabled(), expected);
    }
  } finally {
    if (original === undefined) delete globalThis.Deno;
    else globalThis.Deno = original;
  }
});

test("the recorder sends mechanical keys only and never throws or logs content", async () => {
  const calls = [];
  const logs = [];
  const warn = console.warn;
  console.warn = (...args) => logs.push(JSON.stringify(args));
  try {
    const base = {
      userId: "user-1",
      expenseId: "expense-1",
      previousCategory: "car repairs",
      merchant: "  佐藤商店　本店 ",
      description: "Juweria Ayesha – UPI Ref 484837320590",
      source: "correction",
    };
    await recordUserCategoryChoice({
      ...base,
      supabase: { rpc: async (fn, args) => (calls.push({ fn, args }), { error: null }) },
    });
    assert.deepEqual(calls, [{
      fn: "record_user_category_choice",
      args: {
        p_user_id: "user-1",
        p_expense_id: "expense-1",
        p_previous_category: "car repairs",
        p_merchant_key: "佐藤商店 本店",
        p_description_key: "juweria ayesha upi ref 484837320590",
        p_source: "correction",
      },
    }]);
    assert.deepEqual(logs, []);

    await recordUserCategoryChoice({
      ...base,
      merchant: null,
      description: "   ",
      supabase: { rpc: async (_fn, args) => (calls.push(args), { error: { code: "42P01", message: "relation missing: Juweria" } }) },
    });
    assert.equal(calls[1].p_merchant_key, null);
    assert.equal(calls[1].p_description_key, null);
    await recordUserCategoryChoice({
      ...base,
      supabase: { rpc: async () => { throw new Error("network down: 佐藤商店"); } },
    });
    assert.deepEqual(logs, [
      '["[category-choices] record failed",{"code":"42P01"}]',
      '["[category-choices] record failed",{"code":"exception"}]',
    ]);
  } finally {
    console.warn = warn;
  }
});
