import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  coerceCategoryToAllowed,
  normalizeCategory,
  normalizeCategoryForStorage,
} from "../shared/category-colors.ts";

// A label is matched to a built-in category only when the whole label is a
// built-in key, a bank-provider code or a legacy alias. It is never matched
// because it contains, or is contained in, another word.
Deno.test("a user's own category keeps its name in every language", () => {
  for (const label of [
    "barber",
    "art",
    "update",
    "tea party",
    "cat insurance",
    "finest wines",
    "gift cards",
    "interesting",
    "理发",
    "peluquería",
    "ألعاب",
    "хобби",
  ]) {
    assertEquals(normalizeCategoryForStorage(label), label);
    assertEquals(normalizeCategory(label), "other");
  }
});

Deno.test("whole-label aliases and built-in keys still resolve", () => {
  assertEquals(normalizeCategory("restaurant"), "restaurants");
  assertEquals(normalizeCategory("Grocery"), "groceries");
  assertEquals(normalizeCategory("payroll"), "salary");
  assertEquals(normalizeCategory("groceries"), "groceries");
  assertEquals(normalizeCategoryForStorage("  Restaurants "), "restaurants");
  assertEquals(normalizeCategoryForStorage("unknown"), "other");
  assertEquals(normalizeCategoryForStorage(null), "other");
});

Deno.test("a model's category is coerced only by exact match", () => {
  const allowed = new Set(["other", "bars & drinks", "taxes", "cat insurance"]);
  assertEquals(
    coerceCategoryToAllowed("cat insurance", allowed),
    "cat insurance",
  );
  assertEquals(coerceCategoryToAllowed("bar", allowed), "bars & drinks");
  // Near misses fall to "other" for the category re-check to resolve.
  assertEquals(coerceCategoryToAllowed("barber", allowed), "other");
  assertEquals(coerceCategoryToAllowed("taxi", allowed), "other");
  assertEquals(coerceCategoryToAllowed("insurance", allowed), "other");
});
