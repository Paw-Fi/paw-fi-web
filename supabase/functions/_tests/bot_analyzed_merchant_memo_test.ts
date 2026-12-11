import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  clearAnalyzedMerchantMemo,
  recallAnalyzedMerchant,
  rememberAnalyzedMerchants,
} from "../shared/bot/analyzed-merchant-memo.ts";
import {
  type NormalizedTransactionToolArgs,
  resolveBotMerchantIdentityFields,
} from "../shared/bot/transaction-tool.ts";
import { runAnalyzeExpenseWithTimeout } from "../shared/bot/media-utils.ts";

// A bot turn that analyses an input and then saves its transactions must not
// verify each merchant twice. The save reuses the decision the analysis made
// against the original input, and only that: nothing the chat model supplies.

const USER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000009";
const transaction: NormalizedTransactionToolArgs = {
  type: "expense",
  amount: 12.5,
  category: "food",
  currency: "GBP",
  merchant: "Tesco",
};
// Any database access means a model or discovery path was taken.
const noDatabase = new Proxy({}, {
  get() {
    throw new Error("the merchant must not be verified again");
  },
});
const resolve = (extra: Partial<NormalizedTransactionToolArgs> = {}, userId = USER) =>
  resolveBotMerchantIdentityFields({
    transaction: { ...transaction, ...extra },
    supabase: noDatabase,
    userId,
    sourceText: "tesco 12.50",
  });

Deno.test("an identity the analysis verified is reused for the same user and merchant text", async () => {
  clearAnalyzedMerchantMemo();
  rememberAnalyzedMerchants(USER, [{
    merchant: "Tesco",
    merchant_id: "m-tesco",
    merchant_structured_name: "Tesco",
    merchant_domain: "tesco.com",
  }]);
  assertEquals(await resolve(), {
    merchantId: "m-tesco",
    merchantStructuredName: "Tesco",
  });
  // What the chat model passes is never trusted over the server's decision.
  assertEquals(await resolve({ merchantId: "m-invented" }), {
    merchantId: "m-tesco",
    merchantStructuredName: "Tesco",
  });
});

Deno.test("an abstention is reused too, so a declined merchant is not asked again", async () => {
  clearAnalyzedMerchantMemo();
  rememberAnalyzedMerchants(USER, [{
    merchant: "Tesco",
    merchant_auto_resolution_blocked: true,
    merchant_id: "ignored",
  }]);
  assertEquals(await resolve(), { merchantAutoResolutionBlocked: true });
});

Deno.test("decisions are per user and exact merchant text, and expire", () => {
  clearAnalyzedMerchantMemo();
  const now = 1_000_000;
  rememberAnalyzedMerchants(USER, [
    { merchant: "  Tesco ", merchant_id: "m-tesco" },
    { merchant: "Undecided" },
    { merchant: "", merchant_id: "m-none" },
    null,
    "text",
  ], now);
  assertEquals(recallAnalyzedMerchant(USER, "Tesco", now)?.merchantId, "m-tesco");
  assertEquals(recallAnalyzedMerchant(OTHER, "Tesco", now), undefined);
  assertEquals(recallAnalyzedMerchant(USER, "Tesco Extra", now), undefined);
  assertEquals(recallAnalyzedMerchant(USER, "tesco", now), undefined);
  assertEquals(recallAnalyzedMerchant(USER, "Undecided", now), undefined);
  assertEquals(recallAnalyzedMerchant(USER, "Tesco", now + 89_000)?.merchantId, "m-tesco");
  assertEquals(recallAnalyzedMerchant(USER, "Tesco", now + 91_000), undefined);
});

Deno.test("one merchant text decided two ways in the same analysis is not reused", () => {
  clearAnalyzedMerchantMemo();
  rememberAnalyzedMerchants(USER, [
    { merchant: "Tesco", merchant_id: "m-tesco" },
    { merchant: "Tesco", merchant_auto_resolution_blocked: true },
  ]);
  assertEquals(recallAnalyzedMerchant(USER, "Tesco"), undefined);
  // A later consistent analysis replaces it.
  rememberAnalyzedMerchants(USER, [
    { merchant: "Tesco", merchant_id: "m-tesco" },
    { merchant: "Tesco", merchant_id: "m-tesco" },
  ]);
  assertEquals(recallAnalyzedMerchant(USER, "Tesco")?.merchantId, "m-tesco");
});

Deno.test("without an analysed decision the unchanged verification path decides", async () => {
  clearAnalyzedMerchantMemo();
  let verified = false;
  const database = new Proxy({}, {
    get() {
      verified = true;
      throw new Error("database reached");
    },
  });
  const fields = await resolveBotMerchantIdentityFields({
    transaction,
    supabase: database,
    userId: USER,
    sourceText: "",
  });
  // Nothing was remembered, so the previous path runs: with no source
  // evidence it abstains for this row, without any lookup.
  assertEquals(fields, { merchantAutoResolutionBlocked: true });
  assertEquals(verified, false);
});

Deno.test({
  name: "the analysis tool records its decisions for the user who ran it; failures record nothing",
  // The tool's own timeout timer outlives a fast analysis, as in production.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
  clearAnalyzedMerchantMemo();
  const run = (result: unknown, userId = USER) =>
    runAnalyzeExpenseWithTimeout(
      { userId, text: "tesco 12.50" },
      undefined,
      1000,
      "timeout",
      {
        merchantEnrichment: {
          supabase: {
            from: () => {
              throw new Error("resolver switch unavailable");
            },
            rpc: () => Promise.resolve({ data: null, error: null }),
          },
        },
        // deno-lint-ignore no-explicit-any
        analyze: (() => Promise.resolve(result)) as any,
      },
    );
  await run({ success: false, error: "no transactions" });
  assertEquals(recallAnalyzedMerchant(USER, "Tesco"), undefined);
  await run({
    success: true,
    items: [{ merchant: "Tesco", merchant_id: "m-tesco" }],
  });
  assertEquals(recallAnalyzedMerchant(USER, "Tesco")?.merchantId, "m-tesco");
  assertEquals(recallAnalyzedMerchant(OTHER, "Tesco"), undefined);
},
});
