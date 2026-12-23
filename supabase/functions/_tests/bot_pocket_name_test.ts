/// <reference lib="deno.ns" />

// A Pocket's name belongs to one Pocket of a month. The apps' save refuses a
// second one; the bot writes budget_envelopes itself and must refuse it too.

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { setBotPocketFromToolCall } from "../shared/bot/pocket-tools.ts";

const USER = "00000000-0000-4000-8000-0000000000a1";

type Row = Record<string, unknown>;

/** Rows by table, filtered by `eq`; every write is recorded. */
function fakeDb(tables: Record<string, Row[]>) {
  const writes: Array<{ table: string; row: Row }> = [];
  const from = (table: string) => {
    let rows = tables[table] ?? [];
    const answer = () => ({ data: rows, error: null });
    const single = () =>
      Promise.resolve({ data: rows[0] ?? null, error: null });
    const write = (row: Row) => {
      writes.push({ table, row });
      return query;
    };
    const known: Row = {
      eq: (column: string, value: unknown) => {
        rows = rows.filter((row) => !(column in row) || row[column] === value);
        return query;
      },
      insert: write,
      update: write,
      upsert: write,
      maybeSingle: single,
      single,
      then: (resolve: (value: unknown) => unknown) =>
        Promise.resolve(answer()).then(resolve),
    };
    // Every other step (select, order, limit, ...) changes nothing here.
    const query: unknown = new Proxy(known, {
      get: (target, key: string) => target[key] ?? (() => query),
    });
    return query;
  };
  const rpc = (name: string) => {
    const data =
      name === "get_pocket_month_for_actor_v1" ? { envelopes: [] } : null;
    const result = Promise.resolve({ data, error: null });
    return Object.assign(result, { maybeSingle: () => result });
  };
  return { writes, from, rpc };
}

function month() {
  const envelope = (id: string, name: string) => ({
    id,
    name,
    budget_id: "budget",
    budget_percentage: 20,
    budget_amount_cents: 20000,
    updated_at: "2026-12-01T00:00:00Z",
  });
  return fakeDb({
    budgets: [{ id: "budget", total_budget_cents: 100000, currency: "EUR" }],
    budget_envelopes: [envelope("food", "Food"), envelope("fun", "Fun")],
  });
}

function setPocket(db: ReturnType<typeof month>, args: Row) {
  return setBotPocketFromToolCall({
    supabase: db as never,
    userId: USER,
    contactId: "contact",
    userCurrency: "EUR",
    currentDate: "2026-12-20",
    args,
    spaceMap: new Map(),
    debugNotes: [],
  });
}

Deno.test("the bot does not give a Pocket another Pocket's name", async () => {
  const db = month();
  const { result } = await setPocket(db, { name: "Fun", new_name: " FOOD " });
  assertEquals(
    [result.code, result.error_kind],
    ["POCKET_NAME_TAKEN", "refusal"],
  );
  assertEquals(db.writes, []);
});

Deno.test("the bot renames a Pocket to a free name or its own", async () => {
  for (const newName of ["Games", "FUN"]) {
    const db = month();
    const { result } = await setPocket(db, { name: "Fun", new_name: newName });
    assertEquals(result.success, true, JSON.stringify(result));
    assertEquals(db.writes[0].row.name, newName);
  }
});
