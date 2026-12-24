import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

globalThis.Deno = { env: { get: () => undefined } };

// Only mock the remote ESM imports; the financial tools and routing are real.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = {
      "https://esm.sh/@supabase/supabase-js@2.39.7":
        "export function createClient() { throw new Error('Unexpected client creation'); }",
      "https://deno.land/std@0.224.0/encoding/base64.ts":
        "export const encodeBase64 = v => Buffer.from(v).toString('base64'); export const decodeBase64 = v => Buffer.from(v, 'base64');",
      "../analyzed-merchant-enrichment.ts":
        "export function runEnrichedTransactionAnalysis() { throw new Error('Unexpected transaction analysis'); }",
    }[specifier];
    return source
      ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
      : nextResolve(specifier, context);
  },
});
const { executeBotFinancialInsight } = await import("../shared/bot/financial-insight-tool.ts");
const { normalizeQuickChartMediaUrl } = await import("../shared/bot/media-utils.ts");
const { createBotWalletTransferFromToolCall } = await import("../shared/bot/wallet-tools.ts");
const { invokeTransactionSave, normalizeTransactionToolArgs } = await import("../shared/bot/transaction-tool.ts");
hooks.deregister();

test("ordinary chat saves require an explicit direction and reject transfer-shaped drafts", () => {
  const base = { amount: 40.25, category: "transfers" };
  assert.equal(normalizeTransactionToolArgs(base).ok, false);
  assert.equal(normalizeTransactionToolArgs({ ...base, type: "transfer" }).ok, false);
  assert.equal(normalizeTransactionToolArgs({
    ...base, type: "expense", from_wallet_name: "Courant", to_wallet_name: "Épargne",
  }).ok, false);
  assert.equal(normalizeTransactionToolArgs({ ...base, type: "expense" }).ok, true);
});

test("a peer repayment saves a separate positive income entry", async () => {
  const calls = [];
  const normalized = normalizeTransactionToolArgs({
    type: "income", amount: 40.25, category: "other", currency: "EUR",
    merchant: "雅婷", description: "雅婷還我上週聚餐的錢", date: "2026-11-29",
  });
  assert.equal(normalized.ok, true);
  await invokeTransactionSave({
    functions: { invoke: async (name, { body }) => {
      calls.push({ name, body });
      return { data: { success: true, data: { id: "repayment" } }, error: null };
    } },
  }, "internal-test-key", "actor", normalized.transaction);
  assert.deepEqual(calls.map(({ name, body }) => [name, body.amount, body.currency]), [
    ["save-income", 40.25, "EUR"],
  ]);
});

test("a valid wallet move uses only the transfer writer; an invalid move writes nothing", async () => {
  const calls = [];
  const accounts = [
    { id: "wallet-1", name: "Courant", currency: "EUR" },
    { id: "wallet-2", name: "Épargne", currency: "EUR" },
  ];
  const params = {
    supabase: {
      from(table) {
        assert.equal(table, "accounts");
        return {
          select() { return this; }, eq() { return this; },
          order() { return this; }, is() { return this; },
          then(resolve) { resolve({ data: accounts, error: null }); },
        };
      },
      functions: { invoke: async (name, { body }) => {
        calls.push({ name, body });
        return { data: { success: true, data: { id: "transfer" } }, error: null };
      } },
    },
    internalFunctionKey: "internal-test-key", userId: "actor",
    spaceMap: new Map(), defaultDate: "2026-11-29",
    args: { from_wallet_name: "Courant", to_wallet_name: "Épargne", amount: 40.25 },
  };
  for (const changes of [
    { space_name: "Unknown space" }, { to_wallet_name: "Courant" },
    { to_wallet_name: "Unknown wallet" }, { date: "2026-11-31" },
    // Later than the user's today (B-41).
    { date: "2026-11-30" },
  ]) {
    const rejected = await createBotWalletTransferFromToolCall({
      ...params, args: { ...params.args, ...changes },
    });
    assert.ok(rejected.result.error);
  }
  assert.deepEqual(calls, []);
  const accepted = await createBotWalletTransferFromToolCall(params);
  assert.equal(accepted.result.success, true);
  assert.deepEqual(calls.map(({ name, body }) => [
    name, body.fromAccountId, body.toAccountId, body.amountCents, body.currency,
  ]), [["create-wallet-transfer", "wallet-1", "wallet-2", 4025, "EUR"]]);
});

test("the delivered comparison chart preserves the renderer, period, and posted totals, including zero income", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-03T12:00:00Z") });
  const shortUrl = "https://quickchart.io/chart/render/comparison-test";
  const post = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: true, url: shortUrl }));
  for (const [income, spending] of [[0, 7470], [4025, 0]]) {
    const result = await executeBotFinancialInsight({
      supabase: {
        rpc: async (_name, args) => {
          assert.equal(args.p_args.currency, "EUR");
          assert.equal(args.p_space, null);
          assert.equal(args.p_args.start_date, "2026-11-01");
          assert.equal(args.p_args.end_date, "2026-11-30");
          return { error: null, data: args.p_read === "summary" ? {
            expense_total_cents: spending,
            income_total_cents: income,
            categories: spending ? [{ category: "food", amount_cents: 7000 }] : [],
          } : {
            count: 1,
            items: [{ date: "2027-01-05", amount_cents: 50000, type: "expense" }],
          } };
        },
      },
      userId: "actor", currency: "EUR", timezone: "UTC", spaceMap: new Map(),
      args: { period: "last_month", chart_kind: "income_vs_expenses" },
      chartRequested: true, logPrefix: "test",
    });
    assert.equal(result.success, true);
    assert.equal(result.snapshot.projected_recurring_count, 1);
    assert.equal(await normalizeQuickChartMediaUrl(result.chart_url), shortUrl);
    const [url, request] = post.mock.calls.at(-1).arguments;
    assert.equal(url, "https://quickchart.io/chart/create");
    const { chart, version } = JSON.parse(request.body);
    assert.equal(version, "4");
    assert.equal(chart.type, "bar");
    assert.equal(chart.options.plugins.legend.display, false);
    assert.ok(chart.options.plugins.title.text.includes("2026-11-01 – 2026-11-30 · EUR"));
    assert.deepEqual(chart.data.datasets[0].data, [income / 100, spending / 100]);
    assert.equal(result.snapshot.net, income - spending);
    assert.ok(result.summary.includes("2026-11-01 to 2026-11-30 (EUR only)"));
    assert.equal(result.summary.includes("No posted EUR income in this period."), income === 0);
  }
});

test("unversioned charts retain the existing default, and failed shortening falls back to the original URL", async (t) => {
  const shortUrl = "https://quickchart.io/chart/render/legacy-test";
  const post = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: true, url: shortUrl }));
  const chart = { type: "bar", data: { labels: ["आमदनी 100%"] } };
  const url = new URL("https://quickchart.io/chart");
  url.searchParams.set("c", JSON.stringify(chart));
  assert.equal(await normalizeQuickChartMediaUrl(url.href), shortUrl);
  const body = JSON.parse(post.mock.calls[0].arguments[1].body);
  assert.equal(body.version, undefined);
  assert.deepEqual(body.chart, chart);

  url.searchParams.set("version", "4");
  post.mock.mockImplementation(async () => new Response(null, { status: 503 }));
  assert.equal(await normalizeQuickChartMediaUrl(url.href), url.href);
  assert.equal(await normalizeQuickChartMediaUrl(shortUrl), shortUrl);
  assert.equal(post.mock.callCount(), 2);
});
