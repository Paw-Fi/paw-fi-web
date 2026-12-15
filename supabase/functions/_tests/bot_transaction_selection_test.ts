/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

import { resolveBotTransactionSelection } from "../shared/bot/transaction-selection.ts";
import {
  setActiveTransactionContext,
  setLastListedTransactions,
} from "../shared/bot/session-state.ts";

// Two stored rows: the one the conversation last focused on, and the one the
// user now names.
const ROWS: Record<string, Record<string, unknown>> = {
  uber: {
    id: "uber",
    amount_cents: 2500,
    currency: "EUR",
    date: "2026-12-14",
    category: "Transport",
    raw_text: "Uber",
    type: "expense",
    household_id: null,
  },
  sbux: {
    id: "sbux",
    amount_cents: 450,
    currency: "EUR",
    date: "2026-12-10",
    category: "Coffee",
    raw_text: "Starbucks coffee",
    type: "expense",
    household_id: null,
  },
};

// deno-lint-ignore no-explicit-any
function fakeSupabase(): any {
  return {
    from: () => {
      let id: string | undefined;
      // deno-lint-ignore no-explicit-any
      const query: any = {
        select: () => query,
        eq: (column: string, value: string) => {
          if (column === "id") id = value;
          return query;
        },
        is: () => query,
        or: () => query,
        limit: () => query,
        maybeSingle: () =>
          Promise.resolve({
            data: id ? (ROWS[id] ?? null) : null,
            error: null,
          }),
        // deno-lint-ignore no-explicit-any
        then: (resolve: any) =>
          resolve({ data: Object.values(ROWS), error: null }),
      };
      return query;
    },
  };
}

function stateFocusedOnUber() {
  const focused = setActiveTransactionContext(null, {
    transaction_id: "uber",
    description: "Uber",
    category: "Transport",
    amount: 25,
    currency: "EUR",
    date: "2026-12-14",
    type: "expense",
    household_id: null,
  });
  // A later lookup listed nothing.
  return setLastListedTransactions(focused, []);
}

Deno.test(
  "a transaction named by description is never replaced by the remembered one",
  async () => {
    const result = await resolveBotTransactionSelection({
      supabase: fakeSupabase(),
      userId: "user",
      args: { match: { description_contains: "starbucks" } },
      items: [],
      sessionState: stateFocusedOnUber(),
    });
    assertEquals("candidate" in result ? result.candidate.id : result, "sbux");
  },
);

Deno.test(
  "the remembered transaction answers a call that names none",
  async () => {
    const result = await resolveBotTransactionSelection({
      supabase: fakeSupabase(),
      userId: "user",
      args: {},
      items: [],
      sessionState: stateFocusedOnUber(),
    });
    assertEquals("candidate" in result ? result.candidate.id : result, "uber");
  },
);
