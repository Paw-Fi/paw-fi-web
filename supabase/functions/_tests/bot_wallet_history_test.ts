import { assertEquals } from "jsr:@std/assert@1";
import { executeFinancialRead } from "../shared/bot/financial-reads.ts";

/** The answer to "wallet_history" when wallets-overview replies [history]. */
async function read(history: unknown, args: Record<string, unknown> = {}) {
  const invoked: Record<string, any>[] = [];
  const result = await executeFinancialRead({
    userId: "user-1",
    currency: "EUR",
    timezone: "UTC",
    args: { view: "wallet_history", ...args },
    supabase: {
      rpc: (_name: string, body: Record<string, unknown>) =>
        Promise.resolve(
          body.p_read === "spaces"
            ? { data: { spaces: [] }, error: null }
            // What the database adds up from the opening balance: a bank
            // wallet starts at 0 there.
            : {
              data: {
                net_worth_series: [{
                  month_start: "2026-08-01",
                  net_worth_cents: 0,
                }],
              },
              error: null,
            },
        ),
      functions: {
        invoke: (name: string, options: Record<string, any>) => {
          invoked.push({ name, ...options.body });
          return Promise.resolve(
            history
              ? { data: { success: true, data: { history } }, error: null }
              : { data: null, error: new Error("unavailable") },
          );
        },
      },
    },
  });
  return { result, invoked };
}

const history = {
  net_worth_series: [
    { month_start: "2026-08-01", net_worth_cents: null },
    { month_start: "2026-09-01", net_worth_cents: null },
    { month_start: "2026-10-01", net_worth_cents: 170_000 },
    { month_start: "2026-11-01", net_worth_cents: 220_000 },
    { month_start: "2026-12-01", net_worth_cents: 200_000 },
  ],
};

Deno.test("bot wallet history has the apps' totals and none for unknown months", async () => {
  const { result, invoked } = await read(history, { date: "2026-11-20" });
  assertEquals(invoked, [{
    name: "wallets-overview",
    userId: "user-1",
    householdId: null,
    selectedCurrency: "EUR",
    currentMonthStart: "2026-11-01",
  }]);
  assertEquals(result.success, true);
  assertEquals(result.net_worth_series, history.net_worth_series.slice(2, 4));
  assertEquals(result.no_total_known_before, "2026-10-01");

  const early = (await read(history, { date: "2026-08-20" })).result;
  assertEquals(early.net_worth_series, []);
  assertEquals(early.no_total_known_before, "2026-10-01");
});

Deno.test("bot wallet history without a bank wallet is complete, and a failed read is no answer", async () => {
  const complete = {
    net_worth_series: [{ month_start: "2026-11-01", net_worth_cents: 0 }],
  };
  const { result } = await read(complete, { date: "2026-11-20" });
  assertEquals(result.net_worth_series, complete.net_worth_series);
  assertEquals("no_total_known_before" in result, false);

  const failed = (await read(null)).result;
  assertEquals("net_worth_series" in failed, false);
  assertEquals(failed.code, "FINANCE_READ_FAILED");
});
