// AI scenario planning is a Moneko Plus feature. The apps gate it, and the
// server is the authority: a confirmed free user gets 403 SUBSCRIPTION_REQUIRED
// (the code both apps map to the Plus sheet) before any data read or AI call.
// These run the real handler with a scripted Supabase client and AI.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptedClient, sessionHeaders, SUPABASE_JS } from "./security-harness.mjs";
import { loadModule } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const SPACE = "22222222-2222-4222-8222-222222222222";
const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
const past = new Date(Date.now() - 86_400_000).toISOString();

// PostgREST answers with at most `max_rows` rows (config.toml).
const MAX_ROWS = 1000;

async function planner({ subscription = null, subscriptionError = null, aiChoice = null, rows = {}, failingFrom = null } = {}) {
  const aiCalls = [];
  const prompts = [];
  const reports = [];
  const client = createScriptedClient({
    sessions: { "session-token": USER },
    respond: (q) => {
      if (q.table === "subscriptions") {
        return subscriptionError
          ? { data: null, error: subscriptionError }
          : { data: subscription, error: null };
      }
      if (q.table === "ai_processing_choices") return { data: aiChoice, error: null };
      if (q.table === "household_members") return { data: { user_id: USER }, error: null };
      if (rows[q.table]) {
        const matches = (row) =>
          Object.entries(q.filters).every(([column, value]) => !(column in row) || row[column] === value);
        const found = rows[q.table].filter(matches);
        if (q.terminal === "maybeSingle") return { data: found[0] ?? null, error: null };
        const [, from = 0, to = Infinity] = q.calls.find(([name]) => name === "range") ?? [];
        if (failingFrom !== null && from >= failingFrom) {
          return { data: null, error: { message: "scripted read failure" } };
        }
        return { data: found.slice(from, Math.min(to + 1, from + MAX_ROWS)), error: null };
      }
      return undefined;
    },
  });
  let handler;
  await loadModule("ai-scenario-planner/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-service-key" },
    // The planner answers with an NDJSON stream.
    globals: { ReadableStream },
    stubs: {
      "https://deno.land/std@0.177.0/http/server.ts": { serve: (callback) => { handler = callback; } },
      [SUPABASE_JS]: { createClient: () => client },
      "shared/edge-error-alert.ts": {
        reportEdgeFunctionError: async (input) => { reports.push(input); return true; },
      },
      "shared/vertex-ai-chat.ts": {
        getVertexAiConfigFromEnv: () => ({}),
        createVertexGenerativeAI: () => {
          aiCalls.push("create");
          return {
            getGenerativeModel: () => ({
              generateContentStream: async () => {
                aiCalls.push("generate");
                throw new Error("scripted model unavailable");
              },
              generateContent: async (request) => {
                aiCalls.push("generate");
                prompts.push(request.contents[0].parts[0].text);
                throw new Error("scripted model unavailable");
              },
            }),
          };
        },
      },
      "shared/report-vertex-ai-failure.ts": { reportVertexAiFailure: async () => {} },
    },
  });
  const send = async (body) => {
    const response = await handler(new Request("https://example.invalid/ai-scenario-planner", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sessionHeaders("session-token") },
      body: JSON.stringify(body),
    }));
    const text = await response.text();
    let parsed = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // The NDJSON stream stays as text.
    }
    return { status: response.status, body: parsed };
  };
  return { send, client, aiCalls, prompts, reports };
}

const plus = { plan: "plus_monthly", status: "active", current_period_end: future };
const dayKey = (offset) => {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
};
const entry = (offset, amount, extra = {}) => ({
  user_id: USER,
  household_id: null,
  date: dayKey(offset),
  amount_cents: amount,
  currency: "EUR",
  category: "groceries",
  analytics_spending_multiplier: amount < 0 ? 1 : 0,
  analytics_counts_toward_income: amount > 0,
  ...extra,
});
const statsOf = (response) =>
  JSON.parse(response.body.split("\n").find((line) => line.includes('"type":"meta"'))).meta.stats;

const personal = { question: "Can I afford a new laptop?", targetDate: "2027-03-01", language: "en", currency: "EUR" };
const space = { ...personal, mode: "household", householdId: SPACE };

test("a free user is refused with 403 SUBSCRIPTION_REQUIRED before any data read or AI call", async () => {
  for (const subscription of [
    null,
    { plan: "free", status: "active", current_period_end: future },
    { plan: "plus_monthly", status: "canceled", current_period_end: future },
    { plan: "plus_monthly", status: "active", current_period_end: past },
  ]) {
    for (const body of [personal, space]) {
      const { send, client, aiCalls } = await planner({ subscription });
      const response = await send(body);
      assert.equal(response.status, 403, JSON.stringify(subscription));
      assert.equal(response.body.code, "SUBSCRIPTION_REQUIRED");
      assert.equal(response.body.success, false);
      assert.equal(typeof response.body.pricingUrl, "string");
      assert.deepEqual(client.queries.map((q) => q.table), ["subscriptions"]);
      assert.deepEqual(client.queries[0].filters, { user_id: USER });
      assert.deepEqual(aiCalls, []);
    }
  }
});

test("with AI turned off a Plus user's finances are not even read", async () => {
  for (const body of [personal, space]) {
    const { send, client, aiCalls } = await planner({
      subscription: { plan: "lifetime", status: "active", current_period_end: null },
      aiChoice: { is_allowed: false },
    });
    const response = await send(body);
    assert.deepEqual([response.status, response.body.code], [403, "AI_PROCESSING_OFF"]);
    assert.deepEqual(client.queries.map((q) => q.table), ["subscriptions", "ai_processing_choices"]);
    assert.deepEqual(aiCalls, []);
  }
});

test("a Plus user is planned for as before", async () => {
  for (const subscription of [
    { plan: "plus_monthly", status: "active", current_period_end: future },
    { plan: "plus_yearly", status: "trialing", current_period_end: future },
    { plan: "lifetime", status: "active", current_period_end: null },
  ]) {
    const { send, client, aiCalls } = await planner({ subscription });
    const response = await send(personal);
    assert.equal(response.status, 200, JSON.stringify(subscription));
    const tables = client.queries.map((q) => q.table);
    assert.equal(tables[0], "subscriptions");
    assert.ok(tables.includes("expenses"), tables.join(","));
    // The scripted model fails; the stream reports it as it always has.
    assert.ok(aiCalls.includes("generate"), aiCalls.join(","));
    assert.match(response.body, /"type":"error"/);
  }
});

// The web page that edited this profile is gone, so what it holds is stale.
test("the old financial health profile is never read or sent to the AI", async () => {
  const { send, client, prompts } = await planner({
    subscription: { plan: "plus_monthly", status: "active", current_period_end: future },
  });
  await send(personal);
  assert.deepEqual(client.queries.filter((q) => q.table === "financial_health_profiles"), []);
  assert.ok(prompts.length > 0);
  for (const prompt of prompts) {
    assert.match(prompt, /Accounts: /);
    assert.doesNotMatch(prompt, /health profile|FinancialHealthProfile/i);
  }
});

// What a wallet held when it was created says nothing about the money there is now.
test("the AI gets the wallets without their opening balance", async () => {
  const wallet = { name: "Everyday", opening_balance_cents: 123456, currency: "EUR", is_default: true, is_system: false, is_archived: false };
  for (const [body, scope] of [
    [personal, { user_id: USER, household_id: null }],
    [space, { household_id: SPACE }],
  ]) {
    const { send, prompts } = await planner({ subscription: plus, rows: { accounts: [{ ...wallet, ...scope }] } });
    await send(body);
    assert.ok(prompts.length > 0);
    for (const prompt of prompts) {
      const accounts = JSON.parse(prompt.split("\n").find((line) => line.startsWith("- Accounts: ")).slice("- Accounts: ".length));
      assert.deepEqual(accounts, [{ name: "Everyday", currency: "EUR", isDefault: true, isSystem: false }]);
      assert.doesNotMatch(prompt, /opening/i);
    }
  }
});

test("an entitlement lookup failure is a reported, retryable server error, never a refusal or a free plan", async () => {
  const { send, client, aiCalls, reports } = await planner({ subscriptionError: { message: "private database details" } });
  const response = await send(personal);
  assert.equal(response.status, 500);
  assert.equal(response.body.code, "SERVER_ERROR");
  assert.equal(JSON.stringify(response.body).includes("private database details"), false);
  assert.deepEqual(client.queries.map((q) => q.table), ["subscriptions"]);
  assert.deepEqual(aiCalls, []);
  assert.deepEqual(reports.map(({ code, userId }) => [code, userId]), [["SUBSCRIPTION_CHECK_FAILED", USER]]);
});

test("the projection spreads the past over all its days, not only over days with entries", async () => {
  const { send, prompts } = await planner({
    subscription: plus,
    rows: { expenses: [entry(-99, 100000), entry(-50, -40000), entry(-10, -10000)] },
  });
  // 500 EUR are left after 100 days: 5 EUR a day, 150 EUR in the next 30 days.
  const stats = statsOf(await send({ ...personal, targetDate: dayKey(30) }));
  assert.equal(stats.netCashflowToDate, 500);
  assert.equal(stats.avgDailyNetCashflow, 5);
  assert.equal(stats.projectedNetCashflowByTarget, 650);
  assert.equal(stats.projectedBudgetRemainingByTarget, -650);
  assert.equal(stats.daysWithData, 3);
  assert.match(prompts[0], /"projectedNetCashflowByTarget":650,/);
});

test("a Personal question counts Personal entries only, a Space question the Space's", async () => {
  const rows = {
    expenses: [entry(-9, 100000), entry(-5, -20000), entry(-3, -50000, { household_id: SPACE })],
  };
  const own = await planner({ subscription: plus, rows });
  assert.equal(statsOf(await own.send(personal)).netCashflowToDate, 800);
  assert.match(own.prompts[0], /NativeCurrencyTotals: {"EUR":{"income":1000,"spent":200,/);

  const shared = await planner({ subscription: plus, rows });
  assert.equal(statsOf(await shared.send(space)).netCashflowToDate, -500);
});

// 7 entries a day for a year: the days before today are on the last pages.
const manyEntries = Array.from({ length: 2527 }, (_, i) => entry(Math.floor(i / 7) - 360, -1000));

test("every entry of the year counts, however many answers of the database it takes", async () => {
  const { send, client } = await planner({ subscription: plus, rows: { expenses: manyEntries } });
  assert.equal(statsOf(await send(personal)).netCashflowToDate, -25270);
  const reads = client.queries.filter((q) => q.table === "expenses");
  assert.deepEqual(
    reads.map((q) => q.calls.find(([name]) => name === "range").slice(1)),
    [[0, 999], [1000, 1999], [2000, 2999]],
  );
  // Without an order of its own, a row of the same day can be on two pages or on none.
  for (const { calls } of reads) {
    assert.deepEqual(calls.filter(([name]) => name === "order").map(([, column]) => column), ["date", "id"]);
  }
});

test("a page that cannot be read is reported, and the pages before it do not pass for the year", async () => {
  const { send, reports } = await planner({ subscription: plus, rows: { expenses: manyEntries }, failingFrom: 2000 });
  assert.equal(statsOf(await send(personal)).netCashflowToDate, 0);
  assert.ok(reports.some(({ code, phase }) => code === "SCENARIO_DATA_READ_FAILED" && phase === "expenses_read"));
});

test("the answer is in the user's stored language, and in the app's when none is stored", async () => {
  for (const [stored, sent, expected] of [
    ["zh_TW", "zh", "zh-TW"],
    ["ur", "en", "ur"],
    [null, "zh-TW", "zh-TW"],
    [null, "de", "de"],
  ]) {
    const { send, prompts } = await planner({
      subscription: plus,
      rows: { user_contacts: stored ? [{ user_id: USER, preferred_language: stored }] : [] },
    });
    await send({ ...personal, language: sent });
    assert.ok(prompts.length > 0);
    assert.ok(prompts[0].includes(`- Response MUST be in ${expected}.`), `${stored} ${sent}`);
  }
});
