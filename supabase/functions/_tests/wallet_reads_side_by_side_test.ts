import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

type Row = Record<string, unknown>;

const id = (n: number) => `00000000-0000-4000-8000-${`${n}`.padStart(12, "0")}`;
const ana = id(1);
const family = id(101);
const travel = id(102);
const strangers = id(103);

const wallets: Row[] = [
  {
    id: id(11),
    user_id: ana,
    household_id: null,
    currency: "EUR",
    opening_balance_cents: 1000,
  },
  {
    id: id(12),
    user_id: ana,
    household_id: null,
    currency: "USD",
    linked_bank_account_id: id(21),
  },
  // The bank has not reported a balance for this one yet.
  {
    id: id(13),
    user_id: ana,
    household_id: null,
    currency: "EUR",
    linked_bank_account_id: id(22),
  },
  { id: id(14), user_id: id(2), household_id: family, currency: "EUR" },
  { id: id(15), user_id: id(3), household_id: strangers, currency: "EUR" },
].map((row) => ({ is_archived: false, name: `Wallet ${row.id}`, ...row }));

/** A database that answers whoever asked in the same moment together. */
function database({ failLedgerOf }: { failLedgerOf?: string } = {}) {
  const asked: string[] = [];
  const waiting: Array<() => void> = [];
  let rounds = 0;
  const answer = (url: URL, body: Row): unknown => {
    const table = url.pathname.split("/").pop()!;
    const equals = (column: string) =>
      url.searchParams.get(column)?.replace("eq.", "");
    if (table === "recurring_user_wall_now_v1") return "2026-12-10T09:00:00";
    if (table === "household_members") {
      return [family, travel].includes(equals("household_id")!)
        ? [{ id: id(1) }]
        : [];
    }
    if (table === "accounts") {
      const currencies = url.searchParams.get("currency");
      return wallets.filter((row) =>
        (equals("household_id") === "is.null"
          ? row.household_id === null && row.user_id === equals("user_id")
          : row.household_id === equals("household_id")) &&
        (!currencies || currencies.includes(`${row.currency}`))
      );
    }
    if (table === "get_wallet_ledger_totals_v1") {
      if (body.p_household_id === failLedgerOf) return undefined;
      return (body.p_account_ids as string[]).map((account, index) => ({
        account_id: account,
        expense_out_cents: 100 + index,
        income_in_cents: 500,
        transfer_out_cents: 7,
        transfer_in_cents: 3,
      }));
    }
    if (table === "bank_accounts") {
      return [
        { id: id(21), type: "credit", provider_balance_current_cents: 900 },
        {
          id: id(22),
          type: "depository",
          provider_balance_current_cents: null,
        },
      ];
    }
    if (table === "get_bank_wallet_history_starts_v1") {
      return (body.p_account_ids as string[]).map((account) => ({
        account_id: account,
        first_date: "2026-02-03",
      }));
    }
    // One full page and the empty one that ends the read.
    if (table === "expenses" || table === "account_transfers") {
      return url.searchParams.has("id") ? [] : [
        table === "expenses"
          ? {
            id: id(31),
            user_id: ana,
            date: "2026-12-02",
            amount_cents: 450,
            account_id: id(11),
            type: "expense",
          }
          : {
            id: id(41),
            from_account_id: id(11),
            to_account_id: id(13),
            amount_cents: 200,
            to_amount_cents: 200,
            date: "2026-11-05",
          },
      ];
    }
    return [];
  };
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    asked.push(url.pathname.split("/").pop()!);
    return new Promise<Response>((resolve) => {
      if (waiting.length === 0) {
        setTimeout(() => {
          rounds++;
          for (const reply of waiting.splice(0)) reply();
        });
      }
      waiting.push(() => {
        const data = answer(url, JSON.parse(String(init?.body ?? "{}")));
        resolve(
          new Response(
            JSON.stringify(
              data ?? { code: "57014", message: "statement timeout" },
            ),
            {
              status: data === undefined ? 500 : 200,
              headers: { "Content-Type": "application/json" },
            },
          ),
        );
      });
    });
  };
  return { fetch, asked, rounds: () => rounds };
}

async function call(name: string, body: Row, world = database()) {
  const env = {
    SUPABASE_URL: "https://test.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-only-service-key",
    INTERNAL_SERVICE_SECRET: "test-only-internal-secret",
  };
  const prior = Object.keys(env).map((key) =>
    [key, Deno.env.get(key)] as const
  );
  for (const [key, value] of Object.entries(env)) Deno.env.set(key, value);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = world.fetch as typeof fetch;
  try {
    const { handler } = await import(
      new URL(`../${name}/handler.ts`, import.meta.url).href
    );
    const response: Response = await handler(
      new Request("https://test.invalid", {
        method: "POST",
        headers: { "X-Moneko-Internal-Key": "test-only-internal-secret" },
        body: JSON.stringify({ userId: ana, ...body }),
      }),
    );
    return { status: response.status, body: await response.json(), ...world };
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of prior) {
      value == null ? Deno.env.delete(key) : Deno.env.set(key, value);
    }
  }
}

Deno.test("list-wallets needs two rounds to the database, whoever's Space it is", async () => {
  const personal = await call("list-wallets", {});
  assertEquals(personal.rounds(), 2);
  assertEquals(
    personal.body.data.map((row: Row) => [
      row.current_balance_cents,
      row.has_provider_balance,
      row.bank_history_start,
    ]),
    [
      [1000 + 500 - 100 + 3 - 7, false, null],
      // What is owed on a card counts against the person.
      [-900, true, "2026-02-03"],
      // Without a balance from the bank the entries count, and nothing is
      // worked out backwards.
      [500 - 102 + 3 - 7, false, null],
    ],
  );
  const space = await call("list-wallets", { householdId: family });
  assertEquals(space.rounds(), 2);
  assertEquals(space.body.data.length, 1);
});

Deno.test("list-wallets answers several Spaces at once, each as if asked alone", async () => {
  // The last one is a Space the device has not sent yet.
  const asked = [null, family, travel, strangers, "optimistic-household-1"];
  const alone = [];
  for (const householdId of asked) {
    const { status, body } = await call(
      "list-wallets",
      householdId ? { householdId } : {},
    );
    alone.push({ householdId, status, ...body });
  }
  assertEquals(alone.map((reply) => [reply.status, reply.data?.length]), [
    [200, 3],
    [200, 1],
    [200, 0],
    [403, undefined],
    [400, undefined],
  ]);

  const together = await call("list-wallets", { householdIds: asked });
  assertEquals(together.status, 200);
  assertEquals(together.body, { success: true, data: alone });
  assertEquals(together.rounds(), 2);
  assertEquals(
    together.asked.filter((name) => name === "recurring_user_wall_now_v1")
      .length,
    1,
  );

  // Filters hold for every Space.
  const euros = await call("list-wallets", {
    householdIds: [null, family],
    currencies: ["EUR"],
  });
  assertEquals(
    euros.body.data.map((reply: Row) => (reply.data as Row[]).length),
    [2, 1],
  );

  // Nor does a Space whose read fails take the others with it.
  const failing = await call(
    "list-wallets",
    { householdIds: asked },
    database({ failLedgerOf: family }),
  );
  assertEquals(failing.status, 200);
  assertEquals(failing.body.data[1], {
    householdId: family,
    status: 500,
    success: false,
    error: "Failed to list accounts",
    code: "SERVER_ERROR",
  });
  assertEquals([failing.body.data[0], failing.body.data[3]], [
    alone[0],
    alone[3],
  ]);

  for (
    const householdIds of [
      [],
      "all",
      [family, 7],
      Array.from({ length: 51 }, (_, n) => id(500 + n)),
    ]
  ) {
    const refused = await call("list-wallets", { householdIds });
    assertEquals([refused.status, refused.body.code], [
      400,
      "VALIDATION_ERROR",
    ]);
    assertEquals(refused.asked, []);
  }
});

Deno.test("wallets-overview waits only for the pages of its entries", async () => {
  const body = { selectedCurrency: "EUR", currentMonthStart: "2026-12-01" };
  const overview = await call("wallets-overview", body);
  assertEquals(overview.status, 200);
  // Which wallets and which day; then the entries' page and the empty page
  // that ends them.
  assertEquals(overview.rounds(), 3);
  assertEquals(overview.asked.length, 11);
  assert(overview.body.data.history.net_worth_series.length > 0);

  const refused = await call("wallets-overview", {
    ...body,
    householdId: strangers,
  });
  assertEquals([refused.status, refused.body.data], [403, undefined]);
});
