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

// A Pocket's limit changes only when the user asks for it. Pockets made in
// the apps store an amount and no percentage: working the amount out from the
// stored percentage set their limit to 0 on a rename (release audit H-5).
function monthMadeInTheApp() {
  const envelope = (id: string, name: string, cents: number) => ({
    id,
    name,
    budget_id: "budget",
    budget_percentage: 0,
    budget_amount_cents: cents,
    updated_at: "2026-12-01T00:00:00Z",
  });
  return fakeDb({
    budgets: [{ id: "budget", total_budget_cents: 100000, currency: "EUR" }],
    budget_envelopes: [
      envelope("food", "Food", 40000),
      envelope("fun", "Fun", 15000),
    ],
  });
}

/** Every write that says what a Pocket's limit is. */
const limitWrites = (db: ReturnType<typeof fakeDb>) =>
  db.writes.filter(
    ({ table, row }) =>
      table === "envelope_allocations" ||
      "budget_amount_cents" in row ||
      "budget_percentage" in row,
  );

Deno.test("the bot keeps a Pocket's limit when it is not asked to change it", async () => {
  const requests: Row[] = [
    { name: "Food", new_name: "食品" },
    { name: "Food", categories: ["groceries", "dining"] },
    { name: "Food", color: "#22c55e", icon: "cart" },
  ];
  for (const made of [monthMadeInTheApp, month]) {
    for (const args of requests) {
      const db = made();
      const { result } = await setPocket(db, args);
      assertEquals(result.success, true, JSON.stringify(result));
      assertEquals(limitWrites(db), [], JSON.stringify(args));
      // The rest of the request is still stored.
      assertEquals(db.writes[0].row.name, args.new_name ?? "Food");
    }
  }
});

Deno.test("a new Pocket has no limit to keep and needs one", async () => {
  const db = monthMadeInTheApp();
  const { result } = await setPocket(db, { name: "Reisen" });
  assertEquals(result.error_kind, "refusal", JSON.stringify(result));
  assertEquals(db.writes, []);
});

Deno.test("the bot sets the limit it is asked for", async () => {
  const db = monthMadeInTheApp();
  const { result } = await setPocket(db, { name: "Food", percentage: 30 });
  assertEquals(result.success, true, JSON.stringify(result));
  const pocket = db.writes.find(({ table }) => table === "budget_envelopes")!
    .row;
  assertEquals(
    [pocket.budget_percentage, pocket.budget_amount_cents],
    [30, 30000],
  );
  assertEquals(
    db.writes
      .filter(({ table }) => table === "envelope_allocations")
      .map(({ row }) => [row.envelope_id, row.amount_cents]),
    [["food", 30000]],
  );
});

// Making room for a percentage changes only Pockets that have one themselves.
// The limit of a Pocket made in the apps is an amount: it was set to 0
// (second review of 6.0.5, point 2).
Deno.test("a percentage for one Pocket leaves the limits given as an amount alone", async () => {
  for (const [percentage, rent] of [[40, 60], [100, 0]]) {
    const envelope = (
      id: string,
      name: string,
      budget_percentage: unknown,
      budget_amount_cents: number,
    ) => ({ id, name, budget_id: "budget", budget_percentage, budget_amount_cents });
    const db = fakeDb({
      budgets: [{ id: "budget", total_budget_cents: 100000, currency: "EUR" }],
      budget_envelopes: [
        envelope("food", "Food", 0, 40000),
        envelope("rent", "Miete", 70, 70000),
        envelope("fun", "Freizeit", 0, 15000),
        envelope("travel", "旅行", null, 5000),
      ],
    });
    const { result } = await setPocket(db, { name: "Food", percentage });
    assertEquals(result.success, true, JSON.stringify(result));
    assertEquals(
      limitWrites(db)
        .filter(({ table }) => table === "budget_envelopes")
        .map(({ row }) => [row.budget_percentage, row.budget_amount_cents]),
      [[percentage, percentage * 1000], [rent, rent * 1000]],
    );
    assertEquals(
      limitWrites(db)
        .filter(({ table }) => table === "envelope_allocations")
        .map(({ row }) => [row.envelope_id, row.amount_cents]),
      [["food", percentage * 1000], ["rent", rent * 1000]],
    );
    assertEquals(
      (result.updated_pockets as Array<{ id: string }>).map(({ id }) => id),
      ["food", "rent"],
    );
  }
});

// A month has one budget per currency (release audit M-30).
const inTwoCurrencies = () =>
  fakeDb({
    budgets: ["USD", "EUR"].map((currency) => ({
      id: `budget-${currency}`,
      total_budget_cents: 100000,
      currency,
    })),
    budget_envelopes: ["USD", "EUR"].map((currency) => ({
      id: `food-${currency}`,
      name: "食費",
      budget_id: `budget-${currency}`,
      budget_percentage: 0,
      budget_amount_cents: 40000,
      updated_at: "2026-12-01T00:00:00Z",
    })),
  });

Deno.test("a Pocket is made in the budget of the currency the user names", async () => {
  for (
    const [named, currency] of [
      [{}, "EUR"],
      [{ currency: "USD" }, "USD"],
      [{ currency: "US$" }, "USD"],
      [{ currency: "€" }, "EUR"],
    ] as const
  ) {
    const db = inTwoCurrencies();
    const { result } = await setPocket(db, {
      name: "旅行",
      percentage: 30,
      ...named,
    });
    assertEquals(result.success, true, JSON.stringify(result));
    const { row } = db.writes.find(({ table }) =>
      table === "budget_envelopes"
    )!;
    assertEquals(
      [row.budget_id, row.currency, row.budget_amount_cents],
      [`budget-${currency}`, currency, 30000],
    );
  }
});

Deno.test("a currency several budgets could be written in is asked about", async () => {
  // "$" is not how the user's euros are written, so it names no budget.
  const db = inTwoCurrencies();
  const { result } = await setPocket(db, {
    name: "旅行",
    percentage: 30,
    currency: "$",
  });
  assertEquals(
    [result.code, result.error_kind],
    ["CURRENCY_UNRESOLVED", "refusal"],
  );
  assertEquals(db.writes, []);
});

Deno.test("changing a Pocket does not rewrite its currency or its Space", async () => {
  for (const args of [{ new_name: "食品" }, { percentage: 30 }]) {
    const db = inTwoCurrencies();
    const { result } = await setPocket(db, {
      name: "食費",
      currency: "USD",
      ...args,
    });
    assertEquals(result.success, true, JSON.stringify(result));
    const { row } = db.writes.find(({ table }) =>
      table === "budget_envelopes"
    )!;
    assertEquals(
      ["currency", "household_id", "budget_id"].filter((name) => name in row),
      [],
    );
  }
});
