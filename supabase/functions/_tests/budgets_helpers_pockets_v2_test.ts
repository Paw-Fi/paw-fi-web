import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { loadPocketV2SpentCents } from "../shared/budgets-helpers.ts";

type Rows = Record<string, unknown>[];

function fakeClient(
  tables: Record<string, Rows | Error>,
  members: Rows | Error,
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
    for (const method of ["select", "in", "neq", "limit"]) {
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
      calls.push(`rpc:${name}:${JSON.stringify(params.p_envelope_ids)}`);
      return Promise.resolve(
        members instanceof Error
          ? { data: null, error: members }
          : { data: members, error: null },
      );
    },
    // deno-lint-ignore no-explicit-any
  } as any;
}

const options = {
  userId: "u1",
  scope: "personal" as const,
  householdId: null,
  envelopeIds: ["legacy", "assigned", "travel"],
  rangeStart: "2026-12-15",
  rangeEnd: "2027-01-15",
};

Deno.test("legacy Pockets keep the caller's calculation", async () => {
  const calls: string[] = [];
  const result = await loadPocketV2SpentCents(
    fakeClient(
      {
        budget_envelopes: [
          { id: "legacy", rollover_group_id: "g1", currency_tracking: null },
        ],
        pocket_transaction_assignments: [],
      },
      [],
      calls,
    ),
    { ...options, envelopeIds: ["legacy"] },
  );
  assertEquals(result.size, 0);
  assertEquals(
    calls.some((call) => call.startsWith("rpc:")),
    false,
  );
});

Deno.test(
  "V2 Pockets use authoritative members; missing rates excluded",
  async () => {
    const calls: string[] = [];
    const result = await loadPocketV2SpentCents(
      fakeClient(
        {
          budget_envelopes: [
            { id: "legacy", rollover_group_id: "g1", currency_tracking: null },
            {
              id: "assigned",
              rollover_group_id: "g2",
              currency_tracking: "base",
            },
            { id: "travel", rollover_group_id: "g3", currency_tracking: "all" },
          ],
          pocket_transaction_assignments: [{ pocket_id: "g2" }],
        },
        [
          { envelope_id: "assigned", contribution_cents: 2500 },
          { envelope_id: "assigned", contribution_cents: -500 },
          { envelope_id: "travel", contribution_cents: 8000 },
          { envelope_id: "travel", contribution_cents: null },
        ],
        calls,
      ),
      options,
    );
    assertEquals(Object.fromEntries(result), { assigned: 2000, travel: 8000 });
    assertEquals(
      calls.find((call) => call.startsWith("rpc:")),
      'rpc:pocket_envelope_members_v1:["assigned","travel"]',
    );
  },
);

Deno.test("an undeployed V2 schema leaves the legacy behaviour", async () => {
  const result = await loadPocketV2SpentCents(
    fakeClient(
      {
        budget_envelopes: new Error("column currency_tracking does not exist"),
      },
      [],
    ),
    options,
  );
  assertEquals(result.size, 0);
});
