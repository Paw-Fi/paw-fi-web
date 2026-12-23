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
        order: () => query,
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

// B-13. A small expenses table that answers a search the way the database
// does: unordered unless asked, and cut to the requested number of rows.
// deno-lint-ignore no-explicit-any
function expensesTable(rows: Array<Record<string, unknown>>): any {
  return {
    from: () => {
      let found = [...rows];
      const sorting: string[] = [];
      let limit = Infinity;
      const run = () => {
        const sorted = [...found].sort((a, b) => {
          for (const column of sorting) {
            const order = String(b[column]).localeCompare(String(a[column]));
            if (order) return order;
          }
          return 0;
        });
        return { data: sorted.slice(0, limit), error: null };
      };
      // deno-lint-ignore no-explicit-any
      const query: any = {
        select: () => query,
        is: () => query,
        eq: (column: string, value: unknown) => {
          if (column !== "user_id") {
            found = found.filter((row) => row[column] === value);
          }
          return query;
        },
        or: (filter: string) => {
          if (!filter.includes(".ilike.")) return query;
          // Both columns get the same quoted pattern: %text%.
          const quoted = filter.slice(
            filter.indexOf('"'),
            filter.indexOf(",merchant.ilike."),
          );
          const text = String(JSON.parse(quoted)).slice(1, -1)
            .replaceAll("\\%", "%").replaceAll("\\_", "_")
            .replaceAll("\\\\", "\\");
          found = found.filter((row) =>
            [row.raw_text, row.merchant].some((value) =>
              String(value ?? "").toLowerCase().includes(text)
            )
          );
          return query;
        },
        order: (column: string, options: { ascending: boolean }) => {
          assertEquals(options.ascending, false);
          sorting.push(column);
          return query;
        },
        limit: (value: number) => {
          limit = value;
          return query;
        },
        maybeSingle: () =>
          Promise.resolve({ data: run().data[0] ?? null, error: null }),
        // deno-lint-ignore no-explicit-any
        then: (resolve: any) => resolve(run()),
      };
      return query;
    },
  };
}

const row = (id: string, date: string, raw_text: string, amount_cents: number) => ({
  id,
  amount_cents,
  currency: "EUR",
  date,
  created_at: `${date}T10:00:00Z`,
  category: "other",
  raw_text,
  merchant: null as string | null,
  type: "expense",
  household_id: null,
});

const COFFEE = row("coffee", "2026-12-20", "Coffee", 400);
const LISTED_COFFEE = [{
  id: "coffee",
  amountMajor: 4,
  currency: "EUR",
  date: "2026-12-20",
  category: "other",
  description: "Coffee",
  type: "expense" as const,
  household_id: null,
}];

const select = (
  rows: Array<Record<string, unknown>>,
  args: Record<string, unknown>,
  items = LISTED_COFFEE,
) =>
  resolveBotTransactionSelection({
    supabase: expensesTable(rows),
    userId: "user",
    args,
    items,
  });

Deno.test("the only listed transaction never stands for another the user names", async () => {
  const named = { match: { description_contains: "uber" } };
  const missing = await select([COFFEE], named);
  assertEquals("code" in missing && missing.code, "NOT_FOUND");

  const uber = { ...row("uber", "2026-11-02", "Ride", 1250), merchant: "Uber" };
  const found = await select([COFFEE, uber], named);
  assertEquals("candidate" in found ? found.candidate.id : found, "uber");

  // Details other than the text must fit as well.
  for (const match of [{ amount: 9 }, { date: "2026-12-01" }, { type: "income" }]) {
    const other = await select([COFFEE], { match });
    assertEquals("code" in other && other.code, "NOT_FOUND", JSON.stringify(match));
    const both = await select([COFFEE, uber], {
      match: { ...match, description_contains: "uber" },
    });
    assertEquals("code" in both && both.code, "NOT_FOUND", JSON.stringify(match));
  }
});

Deno.test("a search that finds several transactions asks, newest first", async () => {
  const older = row("uber-1", "2026-10-01", "Uber", 1100);
  const newer = row("uber-2", "2026-12-18", "Uber Eats", 2300);
  const others = Array.from(
    { length: 30 },
    (_, index) => row(`other-${index}`, "2026-12-19", `Shop ${index}`, 500),
  );
  const result = await select(
    [older, ...others, newer],
    { match: { description_contains: "Uber" } },
    [],
  );
  assertEquals("choices" in result && result.choices.map((c) => c.index), [1, 2]);
  assertEquals(
    "found" in result && result.found?.map((item) => item.id),
    ["uber-2", "uber-1"],
  );
});

Deno.test("the user's own percent signs, quotes and commas are searched literally", async () => {
  for (const text of ["50% off", 'the "blue" one', "bread, milk_2", "a\\b"]) {
    const result = await select(
      [row("decoy", "2026-12-21", "50 euros off", 100), row("named", "2026-12-01", text, 200)],
      { match: { description_contains: text } },
      [],
    );
    assertEquals("candidate" in result ? result.candidate.id : result, "named", text);
  }
});

Deno.test("a number and a call that names nothing still pick from the list", async () => {
  for (const args of [{ selection_index: 1 }, {}, { match: {} }]) {
    const result = await select([COFFEE], args);
    assertEquals("candidate" in result ? result.candidate.id : result, "coffee");
  }
});
