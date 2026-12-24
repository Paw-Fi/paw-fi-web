// Late edits never undo a newer confirmed change (update-expense baseline).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  sameStoredValue,
  staleEditFields,
} from "../supabase/functions/shared/transaction-edit-baseline.ts";

const stored = {
  amount_cents: 1200,
  currency: "MYR",
  date: "2026-10-21",
  created_at: "2026-10-21T04:00:00+00:00",
  category: "snacks",
  raw_text: "keropok",
  merchant: "Kedai Runcit",
  merchant_id: null,
  account_id: "A0000000-0000-4000-8000-000000000001",
  household_id: null,
  is_recurring: false,
  recurrence_rule: null,
};

test("without a baseline nothing is stale (web, assistants, older builds)", () => {
  assert.deepEqual(staleEditFields({ updates: { category: "groceries" }, baseline: undefined, stored }), []);
  assert.deepEqual(staleEditFields({ updates: { category: "groceries" }, baseline: null, stored }), []);
  assert.deepEqual(staleEditFields({ updates: { category: "groceries" }, baseline: ["category"], stored }), []);
});

test("an edit based on the stored value applies", () => {
  assert.deepEqual(
    staleEditFields({ updates: { category: "groceries" }, baseline: { category: "snacks" }, stored }),
    [],
  );
});

test("a replay of an edit that already applied is not a conflict", () => {
  assert.deepEqual(
    staleEditFields({ updates: { category: "snacks" }, baseline: { category: "other" }, stored }),
    [],
  );
});

test("a category change resent with its icon is not a conflict (B-22)", () => {
  // Mobile sends the category's icon with every category change.
  const baseline = { category: "other", category_icon_key: null };
  const row = { ...stored, category_icon_key: "gas" };
  assert.deepEqual(
    staleEditFields({ updates: { category: "snacks", category_icon_key: "gas" }, baseline, stored: row }),
    [],
  );
  assert.deepEqual(
    staleEditFields({
      updates: { category: "snacks", category_icon_key: null },
      baseline,
      stored: { ...stored, category_icon_key: null },
    }),
    [],
  );
  // A category or icon changed elsewhere since stays, with its icon.
  assert.deepEqual(
    staleEditFields({ updates: { category: "groceries", category_icon_key: null }, baseline, stored: row }),
    ["category", "category_icon_key"],
  );
  assert.deepEqual(
    staleEditFields({ updates: { category: "snacks", category_icon_key: "home" }, baseline, stored: row }),
    ["category", "category_icon_key"],
  );
  // A client copy without the icon is not a change made elsewhere.
  assert.deepEqual(
    staleEditFields({
      updates: { category: "groceries", category_icon_key: null },
      baseline: { category: "snacks", category_icon_key: null },
      stored: row,
    }),
    [],
  );
});

test("an edit made before someone else's newer change leaves that change", () => {
  assert.deepEqual(
    staleEditFields({ updates: { category: "groceries" }, baseline: { category: "other" }, stored }),
    ["category"],
  );
});

test("only the groups someone else changed are left; the rest of the edit applies", () => {
  // Another device changed the amount; this edit (a whole-row edit, as the
  // desktop sends) only meant to change the category.
  const updates = { amount_cents: 1000, currency: "MYR", category: "groceries", raw_text: "keropok" };
  const baseline = { amount_cents: 1000, currency: "MYR", category: "snacks", raw_text: "keropok" };
  assert.deepEqual(staleEditFields({ updates, baseline, stored }), ["amount_cents", "currency"]);
});

test("fields that belong together are kept together", () => {
  // The other change touched only the currency; the amount goes with it.
  const updates = { amount_cents: 999 };
  const baseline = { amount_cents: 1200, currency: "EUR" };
  assert.deepEqual(staleEditFields({ updates, baseline, stored }), ["amount_cents"]);
  assert.deepEqual(
    staleEditFields({
      updates: { merchant: "Other Shop", merchant_id: null },
      baseline: { merchant: "Kedai Runcit", merchant_id: "b0000000-0000-4000-8000-000000000002" },
      stored,
    }),
    ["merchant", "merchant_id"],
  );
});

test("a group the baseline does not describe is not checked", () => {
  assert.deepEqual(
    staleEditFields({ updates: { category: "groceries", raw_text: "new" }, baseline: { raw_text: "keropok" }, stored }),
    [],
  );
});

test("request aliases are compared as the columns they write", () => {
  assert.deepEqual(
    staleEditFields({
      updates: { accountId: "a0000000-0000-4000-8000-000000000009" },
      baseline: { account_id: "a0000000-0000-4000-8000-000000000003" },
      stored,
    }),
    ["accountId"],
  );
  assert.deepEqual(
    staleEditFields({
      updates: { householdId: "c0000000-0000-4000-8000-000000000001" },
      baseline: { householdId: null },
      stored,
    }),
    [],
  );
});

test("formatting the database does not keep is not a change", () => {
  assert.equal(sameStoredValue("currency", "myr ", "MYR"), true);
  assert.equal(sameStoredValue("category", "Snacks", "snacks"), true);
  assert.equal(sameStoredValue("date", "2026-10-21T00:00:00.000", "2026-10-21"), true);
  assert.equal(sameStoredValue("created_at", "2026-10-21T12:00:00+08:00", "2026-10-21T04:00:00.000Z"), true);
  assert.equal(sameStoredValue("raw_text", "", null), true);
  assert.equal(sameStoredValue("raw_text", " keropok ", "keropok"), true);
  assert.equal(sameStoredValue("amount_cents", "1200", 1200), true);
  assert.equal(sameStoredValue("account_id", "A0000000-0000-4000-8000-000000000001", "a0000000-0000-4000-8000-000000000001"), true);
  assert.equal(sameStoredValue("recurrence_rule", { b: 1, a: [1, { d: 2, c: 3 }] }, { a: [1, { c: 3, d: 2 }], b: 1 }), true);
  assert.equal(sameStoredValue("is_recurring", null, false), true);
  // Real differences stay differences.
  assert.equal(sameStoredValue("amount_cents", 1200, 1201), false);
  assert.equal(sameStoredValue("merchant", "Kedai Runcit", "kedai runcit"), false);
  assert.equal(sameStoredValue("created_at", "2026-10-21T04:00:00Z", "2026-10-21T04:00:01Z"), false);
  assert.equal(sameStoredValue("amount_cents", null, 0), false);
});

test("a stale receipt removal leaves the newer receipt in place", () => {
  assert.deepEqual(staleEditFields({
    updates: { receipt_image_url: null, category: "groceries" },
    baseline: { receipt_image_url: "older.png", category: "snacks" },
    stored: { ...stored, receipt_image_url: "newer.png" },
  }), ["receipt_image_url"]);
});

test("an edit queued while Every 15 days had its own type is not a conflict", () => {
  // The series was converted to daily x 15 after the device made the edit.
  const rule = { frequency: "daily", interval: 15, anchor_date: "2026-10-01" };
  const old = { frequency: "semi_monthly", interval: null, anchor_date: "2026-10-01" };
  const series = { ...stored, is_recurring: true, recurrence_rule: { ...rule, end_date: null } };
  assert.deepEqual(staleEditFields({
    updates: { is_recurring: true, recurrence_rule: { ...old, end_date: "2027-01-01" } },
    baseline: { is_recurring: true, recurrence_rule: { ...old, end_date: null } },
    stored: series,
  }), []);
  // A real change made elsewhere still wins.
  assert.deepEqual(staleEditFields({
    updates: { is_recurring: true, recurrence_rule: { ...old, end_date: "2027-01-01" } },
    baseline: { is_recurring: true, recurrence_rule: { ...old, end_date: null } },
    stored: { ...series, recurrence_rule: { ...rule, interval: 30, end_date: null } },
  }), ["is_recurring", "recurrence_rule"]);
});
