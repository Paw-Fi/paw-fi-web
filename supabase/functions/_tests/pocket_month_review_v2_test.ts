import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

// This suite uses the real context builder without starting its HTTP listener.
const originalServe = Deno.serve;
Deno.serve = (() => {}) as typeof Deno.serve;
const { buildContext } = await import(
  "../generate-pocket-month-review/index.ts"
).finally(() => {
  Deno.serve = originalServe;
});

const month = (envelope: Record<string, unknown>) => ({
  selected_currency: "EUR",
  period_month: "2026-12-15",
  budget_month: "2026-12-01",
  budget: { total_budget_cents: 50000 },
  total_spend_cents: 9000,
  envelopes: [envelope],
  category_links: [{ envelope_id: "env-1", category: "groceries" }],
  actual_expenses: [
    { id: "a", category: "groceries", amount_cents: 4000, date: "2026-12-16" },
    { id: "b", category: "travel", amount_cents: 5000, date: "2026-12-17" },
  ],
  projected_recurring_expenses: [],
  uncategorized_totals: [{ category: "dining", amount_cents: 700 }],
});

const legacyEnvelope = {
  id: "env-1",
  name: "Food",
  base_budget_amount_cents: 30000,
  available_budget_cents: 30000,
  spent_cents: 4000,
  remaining_cents: 26000,
  rollover_group_id: "lineage-1",
};

Deno.test("legacy Pockets keep the category-derived review context", () => {
  const context = buildContext(month(legacyEnvelope), "current");
  assertEquals(context.pockets[0].actual_spend_cents, 4000);
  assertEquals(context.pockets[0].v2_activity, undefined);
  assertEquals(
    context.unassigned_spending.map((item) => item.category),
    ["travel"],
  );
});

Deno.test("V2 Pockets use the authoritative membership aggregates", () => {
  const context = buildContext(
    month({
      ...legacyEnvelope,
      calculation_mode: "v2",
      spent_cents: 9000,
      v2_actual_spent_cents: 9000,
      v2_projected_spent_cents: 0,
      v2_actual_member_count: 2,
      v2_projected_member_count: 0,
      v2_largest_actual_cents: 5000,
      v2_actual_gross_cents: 9000,
    }),
    "current",
  );
  const pocket = context.pockets[0];
  // The travel row was manually included: category links alone would say 4000.
  assertEquals(pocket.actual_spend_cents, 9000);
  assertEquals(pocket.v2_activity?.actual_transaction_count, 2);
  // Unassigned follows the server membership list, not category links.
  assertEquals(
    context.unassigned_spending.map((item) => item.category),
    [],
  );
});
