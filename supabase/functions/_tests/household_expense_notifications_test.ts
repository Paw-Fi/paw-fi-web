/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  loadHouseholdExpenseNotificationAudiences,
  notifyHouseholdTransactionMembers,
} from "../shared/household-expense-notifications.ts";

const SPACE = "33333333-3333-4333-8333-333333333333";
const SERIES = "44444444-4444-4444-8444-444444444444";
const [ana, ben, cat] = ["ana", "ben", "cat"];

/** The Space's members, the series' split and what is written to the outbox. */
function space(payer: string | null) {
  const tables: Record<string, unknown[]> = {
    expense_split_groups: [{
      id: "split",
      expense_id: SERIES,
      payer_user_id: payer,
      total_amount_cents: 1000,
      currency: "EUR",
    }],
    expense_split_lines: [
      { split_group_id: "split", user_id: ana, amount_cents: 600 },
      { split_group_id: "split", user_id: ben, amount_cents: 400 },
      { split_group_id: "split", user_id: cat, amount_cents: 0 },
    ],
    household_members: [ana, ben, cat].map((user_id) => ({ user_id })),
  };
  const sent: Array<{ user_id: string }> = [];
  const client = {
    from(table: string) {
      const query = {
        select: () => query,
        eq: () => query,
        in: () => query,
        order: () => query,
        range: () => Promise.resolve({ data: tables[table], error: null }),
        insert: (rows: Array<{ user_id: string }>) => {
          sent.push(...rows);
          return Promise.resolve({ error: null });
        },
      };
      return query;
    },
  };
  // deno-lint-ignore no-explicit-any
  return { client: client as any, sent };
}

async function edited(payer: string | null) {
  const { client, sent } = space(payer);
  const before = await loadHouseholdExpenseNotificationAudiences(
    client,
    SPACE,
    [SERIES],
  ).catch(() => new Map());
  const { error } = await notifyHouseholdTransactionMembers(
    client,
    {
      p_household_id: SPACE,
      p_expense_id: SERIES,
      p_actor_user_id: ana,
      p_event_type: "expense_edited",
      p_expense_data: { amount_cents: 1000, currency: "EUR" },
    },
    before.get(SERIES) ?? null,
  );
  assertEquals(error, null);
  return sent.map((row) => row.user_id);
}

Deno.test("members hear about an edited series whose payer left the Space", async () => {
  assertEquals(await edited(null), [ben]);
});

Deno.test("the payer hears about an edit also without a share", async () => {
  assertEquals(await edited(cat), [ben, cat]);
});
