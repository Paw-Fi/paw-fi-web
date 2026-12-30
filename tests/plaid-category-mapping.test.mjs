import assert from "node:assert/strict";
import test from "node:test";
import {
  ALLOWED_CATEGORIES,
  mapPlaidPersonalFinanceCategory,
  normalizeCategory,
} from "../supabase/functions/shared/category-colors.ts";

const PRIMARY_CODES = [
  "INCOME", "TRANSFER_IN", "TRANSFER_OUT", "LOAN_PAYMENTS", "LOAN_DISBURSEMENTS",
  "BANK_FEES", "ENTERTAINMENT", "FOOD_AND_DRINK", "GENERAL_MERCHANDISE",
  "HOME_IMPROVEMENT", "MEDICAL", "PERSONAL_CARE", "GENERAL_SERVICES",
  "GOVERNMENT_AND_NON_PROFIT", "TRANSPORTATION", "TRAVEL", "RENT_AND_UTILITIES",
  "OTHER",
];

test("every top-level provider code maps exactly to a supported category", () => {
  for (const primary of PRIMARY_CODES) {
    const category = mapPlaidPersonalFinanceCategory({ primary });
    assert.ok(ALLOWED_CATEGORIES.has(category), `${primary} -> ${category}`);
  }
  // These two were previously guessed from letters inside the code.
  assert.equal(mapPlaidPersonalFinanceCategory({ primary: "PERSONAL_CARE" }), "personal care");
  assert.equal(mapPlaidPersonalFinanceCategory({ primary: "TRANSPORTATION" }), "transportation");
  // These previously fell through to "other" although a category exists.
  assert.equal(mapPlaidPersonalFinanceCategory({ primary: "ENTERTAINMENT" }), "hobbies");
  assert.equal(mapPlaidPersonalFinanceCategory({ primary: "HOME_IMPROVEMENT" }), "home maintenance");
});

test("a detailed code wins, and an unknown detailed code falls back to its top-level code", () => {
  assert.equal(
    mapPlaidPersonalFinanceCategory({ detailed: "FOOD_AND_DRINK_COFFEE", primary: "FOOD_AND_DRINK" }),
    "coffee & snacks",
  );
  assert.equal(
    mapPlaidPersonalFinanceCategory({ detailed: "PERSONAL_CARE_NEW_FUTURE_CODE", primary: "PERSONAL_CARE" }),
    "personal care",
  );
  assert.equal(mapPlaidPersonalFinanceCategory({ detailed: " transportation_gas " }), "fuel gas");
});

test("codes that only the second version of the provider's categories has", () => {
  for (const [primary, detailed, category] of [
    ["INCOME", "INCOME_SALARY", "salary"],
    ["INCOME", "INCOME_CONTRACTOR", "freelance income"],
    ["INCOME", "INCOME_GIG_ECONOMY", "freelance income"],
    ["INCOME", "INCOME_RENTAL", "rental income"],
    ["TRANSFER_OUT", "TRANSFER_OUT_CRYPTO", "investments"],
    // Borrowed money is no income.
    ["LOAN_DISBURSEMENTS", "LOAN_DISBURSEMENTS_PERSONAL", "transfers"],
    ["LOAN_DISBURSEMENTS", null, "transfers"],
  ]) {
    assert.equal(mapPlaidPersonalFinanceCategory({ primary, detailed }), category, detailed ?? primary);
    assert.ok(ALLOWED_CATEGORIES.has(category));
  }
});

test("an unknown code is never guessed from its spelling", () => {
  for (const code of ["CARD_SERVICES", "SCARCE_GOODS", "HEALTHCARE_PLANS", "SPORTSBOOK", "RENTAL_CARS_X"])
    assert.equal(mapPlaidPersonalFinanceCategory({ detailed: code, primary: code }), "other", code);
  assert.equal(mapPlaidPersonalFinanceCategory({ detailed: "TOTALLY_UNKNOWN", primary: "ALSO_UNKNOWN" }), "other");
});

test("no provider category at all stays empty", () => {
  for (const value of [null, undefined, {}, { detailed: "", primary: "  " }, { detailed: null, primary: null }])
    assert.equal(mapPlaidPersonalFinanceCategory(value), null);
});

test("moving the detailed table out of the general normaliser did not change it", () => {
  assert.equal(normalizeCategory("general_services_automotive"), "car repairs");
  assert.equal(normalizeCategory("FOOD_AND_DRINK_GROCERIES"), "groceries");
  assert.equal(normalizeCategory("rent_and_utilities_water"), "water");
  assert.equal(normalizeCategory("groceries"), "groceries");
  assert.equal(normalizeCategory(null), "other");
});

test("the learning match key keeps combining marks so distinct words stay distinct", async () => {
  const { normalizeCategoryMatchKey, normalizePreferenceMatchKey } = await import(
    "../supabase/functions/shared/category-colors.ts"
  );
  // Words that differ only by a vowel mark must not share a key.
  for (const [first, second] of [["दिन", "दान"], ["ร้าน", "ราน"], ["كَتَبَ", "كُتِبَ"], ["שָׁלוֹם", "שלם"]])
    assert.notEqual(normalizeCategoryMatchKey(first), normalizeCategoryMatchKey(second));
  assert.equal(normalizeCategoryMatchKey("  शर्मा   किराना-स्टोर। "), "शर्मा किराना स्टोर");
  assert.equal(normalizeCategoryMatchKey("ร้านกาแฟ สมชาย!"), "ร้านกาแฟ สมชาย");
  assert.equal(normalizeCategoryMatchKey("佐藤商店　本店"), "佐藤商店 本店");
  assert.equal(normalizeCategoryMatchKey("Café Zoë #12"), "café zoë 12");
  assert.equal(normalizeCategoryMatchKey(" – "), null);
  assert.equal(Array.from(normalizeCategoryMatchKey("ก".repeat(200))).length, 80);
  // The older key is frozen: existing remembered descriptions were stored with it.
  assert.equal(normalizePreferenceMatchKey("दिन"), "द न");
});
