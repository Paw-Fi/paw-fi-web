import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

type Row = Record<string, unknown>;

const user = "00000000-0000-4000-8000-000000000001";
const originalServe = Deno.serve;
let handler: (req: Request) => Response | Promise<Response> = () =>
  new Response();

/** One reply of the API: at most 1,000 rows, whatever the caller asked for. */
function page(url: URL, rows: Row[]) {
  const after = url.searchParams.get("id")?.replace("gt.", "") ?? "";
  return rows.filter((row) => `${row.id}` > after)
    .sort((a, b) => `${a.id}` < `${b.id}` ? -1 : 1).slice(0, 1000);
}

/** Answers wallets-overview from in-memory tables; today is 2026-12-10. */
async function overview(
  {
    bank,
    wallet = {},
    cash,
    expenses = [],
    series = [],
    transfers = [],
    start,
    months,
  }: {
    bank: Row | null;
    wallet?: Row;
    cash?: Row;
    expenses?: Row[];
    series?: Row[];
    transfers?: Row[];
    start?: string;
    months?: string[];
  },
) {
  const originalFetch = globalThis.fetch;
  const env = {
    SUPABASE_URL: "https://test.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-only-service-key",
    INTERNAL_SERVICE_SECRET: "test-only-internal-secret",
  };
  const prior = Object.keys(env).map((name) => [name, Deno.env.get(name)]);
  for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
  const tables: Record<string, unknown> = {
    recurring_user_wall_now_v1: "2026-12-10T09:00:00",
    accounts: [{
      id: "wallet",
      user_id: user,
      household_id: null,
      name: "Bank",
      currency: "EUR",
      opening_balance_cents: 0,
      is_archived: false,
      exclude_from_analytics: false,
      linked_bank_account_id: bank ? "bank" : null,
      ...wallet,
    }, ...(cash ? [{ id: "cash", currency: "EUR", ...cash }] : [])],
    bank_accounts: bank ? [{ id: "bank", ...bank }] : [],
    get_wallet_ledger_totals_v1: [],
    get_bank_wallet_history_starts_v1: bank
      ? [{ account_id: "wallet", first_date: start ?? null }]
      : [],
  };
  globalThis.fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const table = url.pathname.split("/").pop()!;
    let data = tables[table] ?? [];
    if (table === "expenses") {
      const isRecurring = url.searchParams.get("is_recurring") === "eq.true";
      data = page(
        url,
        (isRecurring ? series : expenses).map((row, index) => ({
          id: `row-${`${index}`.padStart(5, "0")}`,
          user_id: user,
          currency: "EUR",
          account_id: "wallet",
          type: "expense",
          analytics_is_final: true,
          analytics_spending_multiplier: 1,
          ...row,
        })),
      );
    }
    if (table === "account_transfers") {
      const column = url.searchParams.has("from_account_id")
        ? "from_account_id"
        : "to_account_id";
      data = page(url, transfers.filter((row) => row[column] === "wallet"));
    }
    return Promise.resolve(
      new Response(JSON.stringify(data), {
        headers: { "Content-Type": "application/json" },
      }),
    );
  };
  Deno.serve = ((callback: typeof handler) => {
    handler = callback;
  }) as typeof Deno.serve;
  try {
    await import(new URL("../wallets-overview/index.ts", import.meta.url).href);
    const response = await handler(
      new Request("https://test.invalid", {
        method: "POST",
        headers: { "X-Moneko-Internal-Key": "test-only-internal-secret" },
        body: JSON.stringify({
          userId: user,
          selectedCurrency: "EUR",
          currentMonthStart: "2026-12-01",
          monthStarts: months,
        }),
      }),
    );
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    return body.data;
  } finally {
    Deno.serve = originalServe;
    globalThis.fetch = originalFetch;
    for (const [name, value] of prior) {
      value == null ? Deno.env.delete(name!) : Deno.env.set(name!, value);
    }
  }
}

Deno.test("wallets-overview shows an overpaid card or loan in the user's favour", async () => {
  for (
    const [type, bankCents, walletCents] of [
      ["credit", 32010, -32010],
      ["credit", -5000, 5000],
      ["loan", 900000, -900000],
      ["loan", -100, 100],
      ["depository", 4000, 4000],
      ["depository", -4000, -4000],
    ] as const
  ) {
    const data = await overview({
      bank: { type, provider_balance_current_cents: bankCents },
    });
    assertEquals(data.wallets[0].current_balance_cents, walletCents);
    assertEquals(data.month_snapshots[0].net_worth_cents, walletCents);
  }
});

const month = (data: { month_snapshots: Row[] }, start: string) => {
  const row = data.month_snapshots.find((item) => item.month_start === start)!;
  return [
    row.net_worth_cents,
    Object.fromEntries(
      (row.wallet_balances as Row[]).map((
        item,
      ) => [item.wallet_id, item.balance_cents]),
    ),
  ];
};

Deno.test("past net worth of a bank wallet is worked back from today's bank balance, and is unknown before the first import", async () => {
  const linked = { bank_account_id: "bank" };
  const input = {
    bank: { type: "depository", provider_balance_current_cents: 200000 },
    cash: { opening_balance_cents: 50000 },
    start: "2026-10-05",
    months: ["2026-12-01", "2026-11-01", "2026-10-01", "2026-09-01"],
    expenses: [
      { date: "2026-08-02", amount_cents: 1000, account_id: "cash" },
      { date: "2026-10-05", amount_cents: 300, ...linked },
      { date: "2026-11-20", amount_cents: 50000, type: "income", ...linked },
      { date: "2026-12-01", amount_cents: 20000, ...linked },
      {
        date: "2026-12-09",
        amount_cents: 777,
        analytics_is_final: false,
        ...linked,
      },
      // Added by hand: the bank's balance never moved for these.
      { date: "2026-12-05", amount_cents: 9900 },
      { date: "2026-09-10", amount_cents: 1234 },
    ],
    transfers: [{
      id: "transfer",
      from_account_id: "wallet",
      to_account_id: "cash",
      amount_cents: 4000,
      to_amount_cents: 4000,
      date: "2026-12-06",
    }],
  };
  const data = await overview(input);
  assertEquals(data.wallets[0].bank_history_start, "2026-10-05");
  assertEquals(month(data, "2026-11-01"), [
    220000 + 49000,
    { wallet: 220000, cash: 49000 },
  ]);
  assertEquals(month(data, "2026-10-01"), [
    170000 + 49000,
    { wallet: 170000, cash: 49000 },
  ]);
  // Before the first imported entry there is no figure, also not in the total.
  assertEquals(month(data, "2026-09-01"), [null, {
    wallet: null,
    cash: 49000,
  }]);
  assertEquals(
    data.history.net_worth_series.map((
      point: Row,
    ) => [point.month_start, point.net_worth_cents]),
    [
      ["2026-08-01", null],
      ["2026-09-01", null],
      ["2026-10-01", 219000],
      ["2026-11-01", 269000],
      ["2026-12-01", 250000],
    ],
  );

  // A wallet left out of the total doesn't hide it.
  const excluded = await overview({
    ...input,
    wallet: { exclude_from_analytics: true },
  });
  assertEquals(month(excluded, "2026-09-01"), [
    49000,
    { wallet: null, cash: 49000 },
  ]);
});

Deno.test("after a reconnect the older imported rows still count in the bank wallet's past", async () => {
  const data = await overview({
    bank: { type: "depository", provider_balance_current_cents: 100000 },
    start: "2026-09-03",
    months: ["2026-10-01", "2026-09-01"],
    expenses: [
      // Imported by the earlier link: they no longer name a bank account.
      { date: "2026-09-03", amount_cents: 500 },
      { date: "2026-10-20", amount_cents: 700 },
      { date: "2026-11-15", amount_cents: 900, bank_account_id: "bank" },
      { date: "2026-11-16", amount_cents: 40 },
    ],
  });
  assertEquals(month(data, "2026-10-01"), [100900, { wallet: 100900 }]);
  assertEquals(month(data, "2026-09-01"), [101600, { wallet: 101600 }]);
});

Deno.test("a wallet with more entries than the API returns at once keeps every entry in its history", async () => {
  const data = await overview({
    bank: null,
    wallet: { opening_balance_cents: 500000 },
    months: ["2026-11-01", "2026-09-01"],
    expenses: Array.from({ length: 1500 }, (_, index) => ({
      date: index < 1000 ? "2026-09-10" : "2026-11-10",
      amount_cents: 100,
    })),
    transfers: Array.from({ length: 1100 }, (_, index) => ({
      id: `transfer-${`${index}`.padStart(5, "0")}`,
      from_account_id: "wallet",
      to_account_id: "elsewhere",
      amount_cents: 10,
      to_amount_cents: 10,
      date: "2026-11-12",
    })),
  });
  assertEquals(month(data, "2026-09-01"), [400000, { wallet: 400000 }]);
  assertEquals(month(data, "2026-11-01"), [339000, { wallet: 339000 }]);
});

Deno.test("a recurring payment nobody confirmed stays out of the wallet history", async () => {
  const data = await overview({
    bank: null,
    wallet: { opening_balance_cents: 200000 },
    months: ["2026-11-01"],
    expenses: [{ date: "2026-11-03", amount_cents: 2500 }],
    series: [{
      date: "2026-11-01",
      amount_cents: 80000,
      recurrence_rule: { frequency: "monthly", anchorDate: "2026-11-01" },
    }],
  });
  assertEquals(month(data, "2026-11-01"), [197500, { wallet: 197500 }]);
  assertEquals(data.month_snapshots[0].spent_total_cents, 2500);
});
