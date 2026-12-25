import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  getBudgetStatusDirect,
  loadPocketSpentCents,
} from "../shared/budgets-helpers.ts";

type Rows = Record<string, unknown>[];

// Every Pocket's spending is the app's own month read. A failed or
// incomplete read is an error, never a category-only guess.
function fakeClient(
  tables: Record<string, Rows | Error>,
  rpcs: Record<string, unknown | Error>,
  calls: string[] = [],
) {
  const builder = (table: string) => {
    const result = tables[table];
    const chain: Record<string, unknown> = {};
    const settle = () =>
      Promise.resolve(
        result instanceof Error
          ? { data: null, error: result }
          : { data: result ?? [], error: null },
      );
    for (const method of [
      "select",
      "in",
      "eq",
      "is",
      "neq",
      "order",
      "limit",
      "gte",
      "lt",
    ]) {
      chain[method] = () => chain;
    }
    chain.then = (resolve: (value: unknown) => unknown) =>
      settle().then(resolve);
    return chain;
  };
  return {
    from: (table: string) => {
      calls.push(`from:${table}`);
      return builder(table);
    },
    rpc: (name: string, params: Record<string, unknown>) => {
      calls.push(
        `rpc:${name}:${JSON.stringify(params.p_envelope_ids ?? null)}`,
      );
      const result = rpcs[name];
      return Promise.resolve(
        result instanceof Error
          ? { data: null, error: result }
          : { data: result ?? null, error: null },
      );
    },
    // deno-lint-ignore no-explicit-any
  } as any;
}

const options = {
  userId: "u1",
  scope: "personal" as const,
  householdId: null,
  budgetMonth: "2026-12-01",
  currency: "eur",
};
const month = (envelopes: Rows) => ({ envelopes });

Deno.test("Pocket spending is the month read the apps show", async () => {
  const calls: string[] = [];
  const params: Record<string, unknown>[] = [];
  const client = fakeClient({}, {
    get_pocket_month_for_actor_v1: month([
      { id: "groceries", spent_cents: 2000, calculation_mode: "legacy" },
      { id: "travel", spent_cents: 8000, calculation_mode: "v2" },
    ]),
  }, calls);
  const rpc = client.rpc;
  client.rpc = (name: string, args: Record<string, unknown>) => {
    params.push(args);
    return rpc(name, args);
  };
  const result = await loadPocketSpentCents(client, options);
  assertEquals(result.ok, true);
  if (!result.ok) return;
  assertEquals(Object.fromEntries(result.spentByEnvelopeId), {
    groceries: 2000,
    travel: 8000,
  });
  assertEquals(calls, ["rpc:get_pocket_month_for_actor_v1:null"]);
  assertEquals(params[0], {
    p_actor: "u1",
    p_scope: "personal",
    p_budget_month: "2026-12-01",
    p_household_id: null,
    p_currency: "EUR",
  });
});

Deno.test("a failed or malformed month read is reported, not replaced", async () => {
  for (
    const reply of [
      new Error("statement timeout"),
      null,
      month([
        { id: "groceries", spent_cents: 2000 },
        { id: "travel", spent_cents: "oops" },
      ]),
    ]
  ) {
    const result = await loadPocketSpentCents(
      fakeClient({}, { get_pocket_month_for_actor_v1: reply }),
      options,
    );
    assertEquals(result.ok, false);
  }
});

const budgetTables = (): Record<string, Rows> => ({
  budgets: [
    {
      id: "b1",
      total_budget_cents: 60000,
      currency: "EUR",
      period_month: "2026-12-01",
    },
  ],
  budget_envelopes: [
    {
      id: "groceries",
      name: "Groceries",
      budget_amount_cents: 30000,
      currency: "EUR",
      rollover_enabled: false,
    },
    {
      id: "dining",
      name: "Dining",
      budget_amount_cents: 10000,
      currency: "EUR",
      rollover_enabled: false,
    },
    {
      id: "stray",
      name: "Old USD row",
      budget_amount_cents: 5000,
      currency: "USD",
      rollover_enabled: false,
    },
  ],
  envelope_allocations: [],
  // Case variants of one category used to count an expense twice.
  envelope_category_links: [
    { envelope_id: "groceries", category: "groceries" },
    { envelope_id: "groceries", category: "Groceries" },
  ],
});
const resolved = {
  monthStartStr: "2026-12-15",
  nextMonthStr: "2027-01-15",
  spending: { totalCents: 4200, byCategory: { groceries: 4200 } },
};

Deno.test(
  "bots and Siri report the app's Pocket spending and continue the plan",
  async () => {
    const calls: string[] = [];
    const status = await getBudgetStatusDirect(
      fakeClient(
        budgetTables(),
        {
          ensure_pocket_months_for_space_v1: 0,
          // A stray row the app does not show is left out, not an error.
          get_pocket_month_for_actor_v1: month([
            { id: "groceries", spent_cents: 4200 },
            { id: "dining", spent_cents: 0 },
          ]),
        },
        calls,
      ),
      "u1",
      null,
      "2026-12-20",
      "EUR",
      false,
      undefined,
      resolved,
    );
    // deno-lint-ignore no-explicit-any
    const envelopes = (status as any).envelopes as Record<string, unknown>[];
    assertEquals(
      envelopes.map((e) => [e.id, e.spent_cents, e.remaining_cents]),
      [
        ["groceries", 4200, 25800],
        ["dining", 0, 10000],
      ],
    );
    // The plan is continued before the read; links are no longer matched here.
    assertEquals(calls[0], "rpc:ensure_pocket_months_for_space_v1:null");
    assertEquals(calls.includes("from:envelope_category_links"), false);
  },
);

Deno.test(
  "bots and Siri count the carry-over the user set",
  async () => {
    const tables = budgetTables();
    Object.assign(tables.budget_envelopes[0], {
      rollover_enabled: true,
      opening_rollover_cents: 1000,
      carry_override_cents: 2500,
    });
    // Without rollover there is no carry-over to set.
    Object.assign(tables.budget_envelopes[1], { carry_override_cents: 2500 });
    const calls: string[] = [];
    const status = await getBudgetStatusDirect(
      fakeClient(tables, {
        ensure_pocket_months_for_space_v1: 0,
        get_pocket_month_for_actor_v1: month([
          { id: "groceries", spent_cents: 4200 },
          { id: "dining", spent_cents: 0 },
        ]),
        calculate_pocket_rollover_carry_v2: 9999,
      }, calls),
      "u1",
      null,
      "2026-12-20",
      "EUR",
      false,
      undefined,
      resolved,
    );
    // deno-lint-ignore no-explicit-any
    const envelopes = (status as any).envelopes as Record<string, unknown>[];
    assertEquals(
      envelopes.map((e) => [
        e.id,
        e.rollover_from_previous_cents,
        e.opening_rollover_cents,
        e.available_budget_cents,
        e.remaining_cents,
      ]),
      [
        ["groceries", 1500, 1000, 32500, 28300],
        ["dining", 0, 0, 10000, 10000],
      ],
    );
    // The calculated carry-over is not used, so it is not asked for.
    assertEquals(
      calls.filter((call) => call.includes("rollover_carry")),
      [],
    );
  },
);

Deno.test(
  "unavailable Pocket spending is an error for the reader",
  async () => {
    const status = await getBudgetStatusDirect(
      fakeClient(budgetTables(), {
        ensure_pocket_months_for_space_v1: new Error("read only"),
        get_pocket_month_for_actor_v1: new Error("statement timeout"),
      }),
      "u1",
      null,
      "2026-12-20",
      "EUR",
      false,
      undefined,
      resolved,
    );
    // deno-lint-ignore no-explicit-any
    assertEquals(Boolean((status as any).error), true);
    // deno-lint-ignore no-explicit-any
    assertEquals((status as any).envelopes, undefined);
  },
);
