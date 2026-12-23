import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

type Row = Record<string, unknown>;

const user = "00000000-0000-4000-8000-000000000001";
const originalServe = Deno.serve;
let handler: (req: Request) => Response | Promise<Response> = () =>
  new Response();

/** Answers wallets-overview from in-memory tables; today is 2026-12-10. */
async function overview(
  { bank, wallet = {}, expenses = [], transfers = [], months }: {
    bank: Row | null;
    wallet?: Row;
    expenses?: Row[];
    transfers?: Row[];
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
    }],
    bank_accounts: bank ? [{ id: "bank", ...bank }] : [],
    get_wallet_ledger_totals_v1: [],
  };
  globalThis.fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const table = url.pathname.split("/").pop()!;
    let data = tables[table] ?? [];
    if (table === "expenses") {
      data = url.searchParams.get("is_recurring") === "eq.false"
        ? expenses.map((row, index) => ({
          id: `row-${index}`,
          user_id: user,
          currency: "EUR",
          account_id: "wallet",
          type: "expense",
          analytics_is_final: true,
          analytics_spending_multiplier: 1,
          ...row,
        }))
        : [];
    }
    if (table === "account_transfers") {
      const column = url.searchParams.has("from_account_id")
        ? "from_account_id"
        : "to_account_id";
      data = transfers.filter((row) => row[column] === "wallet");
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
