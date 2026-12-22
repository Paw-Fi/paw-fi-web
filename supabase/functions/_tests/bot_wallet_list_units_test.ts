import { assertEquals } from "jsr:@std/assert@1";
import { listBotWallets } from "../shared/bot/wallet-tools.ts";

function walletInvoker(rows: Record<string, unknown>[]) {
  return {
    functions: {
      invoke: (_name: string, _options?: unknown) =>
        Promise.resolve({ data: { success: true, data: rows }, error: null }),
    },
  };
}

Deno.test(
  "bot wallet list gives the model main units for every currency",
  async () => {
    const { result } = await listBotWallets({
      supabase: walletInvoker([
        {
          id: "wallet-vnd",
          name: "Spending",
          currency: "VND",
          current_balance_cents: -582_918_430,
          has_provider_balance: false,
          is_default: true,
          is_archived: false,
          goal_amount_cents: null,
        },
        {
          id: "wallet-jpy",
          name: "Cash",
          currency: "JPY",
          current_balance_cents: "1250000",
          has_provider_balance: false,
          is_default: false,
          is_archived: false,
          goal_amount_cents: 5_000_000,
        },
        {
          id: "wallet-eur",
          name: "Bank",
          currency: "EUR",
          current_balance_cents: 12_345,
          has_provider_balance: true,
          is_default: false,
          is_archived: false,
        },
      ]),
      internalFunctionKey: "test-key",
      userId: "user-1",
      householdId: null,
      includeArchived: false,
    });

    assertEquals(result.success, true);
    const wallets = result.data as Record<string, unknown>[];
    assertEquals(
      wallets.map((wallet) => wallet.current_balance),
      [-5_829_184.3, 12_500, 123.45],
    );
    assertEquals(
      wallets.map((wallet) => wallet.goal_amount),
      [null, 50_000, null],
    );
    for (const wallet of wallets) {
      assertEquals("current_balance_cents" in wallet, false);
      assertEquals("goal_amount_cents" in wallet, false);
      assertEquals("id" in wallet, false);
    }
  },
);
