import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

Deno.test("list-wallets HTTP returns native balances from one aggregate, keeps provider zero, and never answers partially", async () => {
  const originalServe = Deno.serve;
  const originalFetch = globalThis.fetch;
  const env = [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "INTERNAL_SERVICE_SECRET",
  ];
  const prior = env.map((name) => Deno.env.get(name));
  let handler: (req: Request) => Response | Promise<Response> = () =>
    new Response();
  Deno.serve = ((callback: typeof handler) => {
    handler = callback;
  }) as typeof Deno.serve;
  Deno.env.set("SUPABASE_URL", "https://test.invalid");
  Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-only-service-key");
  Deno.env.set("INTERNAL_SERVICE_SECRET", "test-only-internal-secret");
  const rows = Array.from({ length: 1301 }, (_, i) => ({
    id: String(i + 1).padStart(8, "0"),
    account_id: "wallet",
    currency: "CAD",
    type: "expense",
    amount_cents: 1,
    is_recurring: false,
    analytics_is_final: true,
  }));
  rows.push({
    ...rows[0],
    id: "99999999",
    currency: "USD",
    amount_cents: 99999,
  });
  let shared = false;
  let queriedSharedLedger = false;
  let linked = false;
  let bankAccount = { type: "credit", provider_balance_current_cents: 0 };
  let failLaterPage = false;
  // Totals the database returns when it has the aggregate; null means it
  // does not have the function yet.
  let aggregate: Array<Record<string, unknown>> | null = null;
  let aggregateRequest: Record<string, unknown> | null = null;
  let ledgerPageReads = 0;
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  globalThis.fetch = (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
        ? input
        : input.url,
    );
    const table = url.pathname.split("/").pop();
    // The user's own wall clock (their preferred time zone): a day after
    // UTC's, so the ledger's last day visibly comes from it.
    if (table === "recurring_user_wall_now_v1") {
      return Promise.resolve(json("2031-01-01T07:30:00.123456"));
    }
    if (table === "get_wallet_ledger_totals_v1") {
      aggregateRequest = JSON.parse(String(init?.body ?? "{}"));
      return Promise.resolve(
        aggregate == null
          ? json({ code: "PGRST202", message: "function not found" }, 404)
          : json(aggregate),
      );
    }
    if (table === "get_bank_wallet_history_starts_v1") {
      assertEquals(JSON.parse(String(init?.body ?? "{}")), {
        p_account_ids: ["wallet"],
      });
      return Promise.resolve(
        json([{ account_id: "wallet", first_date: "2030-11-02" }]),
      );
    }
    if (table === "expenses" || table === "account_transfers") {
      ledgerPageReads++;
    }
    if (table === "household_members") {
      return Promise.resolve(
        json({
          id: "membership",
          user_id: "00000000-0000-4000-8000-000000000001",
        }),
      );
    }
    if (table === "accounts") {
      return Promise.resolve(json([{
        id: "wallet",
        user_id: "00000000-0000-4000-8000-000000000001",
        currency: "CAD",
        opening_balance_cents: 1000,
        linked_bank_account_id: linked ? "bank" : null,
      }]));
    }
    if (table === "bank_accounts") {
      return Promise.resolve(json([{
        id: "bank",
        ...bankAccount,
      }]));
    }
    const afterId = url.searchParams.get("id")?.replace(/^gt\./, "");
    if (failLaterPage && table === "expenses" && afterId) {
      return Promise.resolve(
        json({ code: "08006", message: "ledger read unavailable" }, 500),
      );
    }
    let page: Array<{ id: string } & Record<string, unknown>> = [];
    if (table === "expenses") {
      if (shared) {
        assertEquals(
          url.searchParams.get("or"),
          "(user_id.eq.00000000-0000-4000-8000-000000000001,privacy_scope.in.(full,balances_only))",
        );
        assertEquals(
          url.searchParams.get("household_id"),
          "eq.00000000-0000-4000-8000-000000000002",
        );
        queriedSharedLedger = true;
      }
      page = rows;
    }
    if (
      table === "account_transfers" && url.searchParams.has("to_account_id")
    ) {
      page = [{
        id: "transfer",
        to_account_id: "wallet",
        currency: "CAD",
        amount_cents: 100,
      }];
    }
    return Promise.resolve(
      json(page.filter((row) => !afterId || row.id > afterId).slice(0, 100)),
    );
  };
  const request = () =>
    new Request("https://test.invalid", {
      method: "POST",
      headers: { "X-Moneko-Internal-Key": "test-only-internal-secret" },
      body: JSON.stringify({
        userId: "00000000-0000-4000-8000-000000000001",
        currency: "CAD",
        ...(shared
          ? { householdId: "00000000-0000-4000-8000-000000000002" }
          : {}),
      }),
    });
  try {
    await import(new URL("../list-wallets/index.ts", import.meta.url).href);
    aggregate = [{
      account_id: "wallet",
      expense_out_cents: 1301,
      income_in_cents: 0,
      transfer_out_cents: 0,
      transfer_in_cents: 100,
    }];
    // The balance comes from one aggregate; the ledger is never read row by
    // row.
    const complete = await handler(request());
    assertEquals(complete.status, 200);
    const wallet = (await complete.json()).data[0];
    assertEquals(wallet.current_balance_cents, -201);
    assertEquals(wallet.has_provider_balance, false);
    assertEquals(wallet.bank_history_start, null);
    assertEquals(wallet.transfer_summary, {
      total_in_cents: 100,
      total_out_cents: 0,
    });
    assertEquals(ledgerPageReads, 0);
    assertEquals(aggregateRequest, {
      p_user_id: "00000000-0000-4000-8000-000000000001",
      p_household_id: null,
      p_account_ids: ["wallet"],
      p_selected_currency: "CAD",
      p_today: "2031-01-01",
    });

    // A linked bank account's balance stays authoritative, including zero.
    linked = true;
    const providerWallet = (await (await handler(request())).json()).data[0];
    assertEquals(providerWallet.current_balance_cents, 0);
    assertEquals(providerWallet.has_provider_balance, true);
    assertEquals(providerWallet.bank_history_start, "2030-11-02");
    // Plaid reports what is owed as positive and an overpaid card as negative.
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
      bankAccount = { type, provider_balance_current_cents: bankCents };
      const row = (await (await handler(request())).json()).data[0];
      assertEquals(row.current_balance_cents, walletCents);
    }
    linked = false;

    // A Shared Space passes its id; the aggregate applies the privacy rule.
    shared = true;
    assertEquals((await handler(request())).status, 200);
    assertEquals(
      (aggregateRequest as Record<string, unknown> | null)?.p_household_id,
      "00000000-0000-4000-8000-000000000002",
    );
    shared = false;

    // Without the aggregate there is no partial answer.
    aggregate = null;
    const failed = await handler(request());
    assertEquals(failed.status, 500);
    const failure = await failed.json();
    assertEquals(failure.code, "SERVER_ERROR");
    assertEquals(failure.data, undefined);
    assertEquals(ledgerPageReads, 0);
  } finally {
    Deno.serve = originalServe;
    globalThis.fetch = originalFetch;
    env.forEach((name, i) =>
      prior[i] == null ? Deno.env.delete(name) : Deno.env.set(name, prior[i]!)
    );
  }
});
