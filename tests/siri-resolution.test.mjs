import assert from "node:assert/strict";
import { test } from "node:test";
import { botMessage } from "../supabase/functions/shared/bot/bot-messages.ts";
import { loadModule, scriptedSupabase, SUPABASE_JS } from "./verify-harness.mjs";
import { siriSpendingFixture } from "./support/siri-spending-fixture.mjs";

const actor = "11111111-1111-4111-8111-111111111111";
const space = "22222222-2222-4222-8222-222222222222";
const referenceInstant = "2026-03-01T00:30:00Z"; // Still February in Los Angeles.
const signedIn = { Authorization: "Bearer user-token" };
const ready = (overrides = {}) => ({
  status: "ready", field: "period", question: "",
  periodQuestion: "Which exact period?", scopeQuestion: "Which exact Space?",
  spaceId: "personal", period: "previous_cycle", ...overrides,
});
const row = (id, overrides = {}) => ({
  id, user_id: actor, household_id: null, privacy_scope: "full", currency: "EUR",
  category: "groceries", amount_cents: 100, analytics_is_final: true,
  analytics_spending_multiplier: 1, deleted_at: null, date: "2026-02-01", ...overrides,
});

async function setup({ proposal = ready(), transactions = [row("expense")],
  profile = {}, snapshot, authenticated = true, accessible = true, profileError = false,
  spaces = [{ id: space, name: "旅行", is_portfolio: false }], realBudget = false, aiChoice = null } = {}) {
  const modelCalls = [];
  const writes = [];
  let financialReads = 0;
  let profileReads = 0;
  const budgetReads = [];
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return {
      data: { user: authenticated ? { id: actor } : null },
      error: authenticated ? null : { message: "Unauthorized" },
    };
    if (request.kind === "rpc" && request.name === "read_chat_finance_v1")
      return { data: { spaces }, error: null };
    if (request.kind === "table" && request.name === "user_contacts")
      return profileError ? { data: null, error: { message: "offline" } } : { data: { id: "contact", preferred_currency: "EUR",
        preferred_timezone: "America/Los_Angeles", preferred_language: "ja",
        financial_month_start_day: 25, ...(typeof profile === "function" ? profile(++profileReads) : profile) }, error: null };
    if (request.kind === "table" && request.name === "ai_processing_choices")
      return { data: aiChoice === null ? null : { is_allowed: aiChoice }, error: null };
    if (request.kind === "table" && request.name === "households")
      return { data: { id: space, name: "旅行", owner_id: accessible ? actor : "another-user", is_portfolio: false }, error: null };
    if (request.kind === "table" && request.name === "household_members")
      return { data: null, error: null };
    if (request.kind === "rpc" && request.name === "siri_spending_snapshot_v1") {
      financialReads++;
      return snapshot ? snapshot(request, financialReads) : siriSpendingFixture(transactions, request.args);
    }
    if (realBudget && request.kind === "table" && request.name === "budgets") {
      if (request.operation === "insert") {
        writes.push(request.value);
        return { data: { id: "budget" }, error: null };
      }
      return { data: null, error: null };
    }
    throw new Error(`Unexpected request: ${request.kind} ${request.name}`);
  });
  const fn = await loadModule("siri-assistant/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key" },
    stubs: {
      [SUPABASE_JS]: { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
      "shared/vertex-ai-chat.ts": {
        getVertexAiConfigFromEnv: () => ({}),
        createVertexGenerativeAI: () => ({
          getGenerativeModel: ({ model, systemInstruction }) => ({
            generateContent: async (request, options) => {
              const payload = JSON.parse(request.contents[0].parts[0].text);
              modelCalls.push({ model, systemInstruction, payload, options });
              const value = typeof proposal === "function" ? await proposal(payload, model) : proposal;
              return { response: { text: () => JSON.stringify(value) } };
            },
          }),
        }),
      },
      "shared/budgets-helpers.ts": (real) => ({
        ...real,
        createOrUpdateBudget: realBudget ? real.createOrUpdateBudget : async (...args) => {
          writes.push(args);
          return { data: { id: "budget" }, error: null };
        },
        getBudgetStatusDirect: async (...args) => {
          budgetReads.push(args);
          return {
            budget: { id: "budget" }, envelopes: [],
            totals: { remaining_cents: 500, budget_cents: 1000, spent_cents: 500 },
          };
        },
      }),
    },
  });
  return {
    send: (body, headers = signedIn) => fn.send({
      action: "v2.spend.total", resolutionVersion: 1, referenceInstant, ...body,
    }, headers),
    modelCalls, writes, budgetReads, reads: () => financialReads,
  };
}

for (const periodText of ["先月", "el mes pasado", "گزشتہ ماہ", "เดือนที่แล้ว", "минулого місяця"]) {
  test(`passes original multilingual period to independent resolution: ${periodText}`, async () => {
    const app = await setup();
    const result = await app.send({ periodText });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.startDate, "2026-01-25");
    assert.equal(result.body.data.endDate, "2026-02-24");
    assert.equal(result.body.data.totalCents, 100);
    // Two separate readings, both on the fast model.
    assert.deepEqual(
      app.modelCalls.map((call) => call.model),
      ["gemini-3.5-flash-lite", "gemini-3.5-flash-lite"],
    );
    for (const call of app.modelCalls) {
      assert.equal(call.payload.source.periodText, periodText);
      assert.equal(call.payload.context.today, "2026-02-28");
      assert.match(call.systemInstruction, /ALL languages/);
      assert.equal(call.options.signal.aborted, false);
    }
  });
}

test("omitted period uses the configured cycle and timezone without an AI call", async () => {
  const app = await setup();
  const result = await app.send({});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.startDate, "2026-02-25");
  assert.equal(result.body.data.endDate, "2026-02-28");
  assert.equal(app.modelCalls.length, 0);
});

test("with AI turned off Siri answers what needs no AI, and says why it cannot do the rest", async () => {
  const app = await setup({ aiChoice: false });
  const plain = await app.send({});
  assert.deepEqual([plain.status, plain.body.data.startDate], [200, "2026-02-25"]);
  const spoken = await app.send({ periodText: "先月" });
  assert.deepEqual([spoken.status, spoken.body.success], [422, false]);
  assert.equal(spoken.body.error, botMessage("aiProcessingOff", "ja"));
  assert.equal(app.modelCalls.length, 0);
});

test("fixed-offset timezone and a 31st-day cycle clamp at February's boundary", async () => {
  const app = await setup({ profile: { preferred_timezone: "UTC+05:30", financial_month_start_day: 31 } });
  const result = await app.send({});
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.startDate, "2026-02-28");
  assert.equal(result.body.data.endDate, "2026-03-01");
});

test("unsupported or ambiguous explicit periods ask before financial reads", async () => {
  const app = await setup({ proposal: {
    status: "clarify", field: "period", question: "03/04 は何月何日ですか？",
  } });
  const result = await app.send({ periodText: "03/04" });
  assert.equal(result.body.data.status, "needs_clarification");
  assert.equal(result.body.data.field, "period");
  assert.equal(app.reads(), 0);
  assert.equal(app.writes.length, 0);
});

test("unknown explicit Space never becomes Personal, including budget writes", async () => {
  const app = await setup({ proposal: {
    status: "clarify", field: "scope", question: "どのスペースですか？",
  } });
  const result = await app.send({ action: "v2.budget.set_total", amount: 100,
    scopeText: "Unknown", periodText: "先月" });
  assert.equal(result.body.data.status, "needs_clarification");
  assert.equal(app.reads(), 0);
  assert.equal(app.writes.length, 0);
});

test("clarification retains the period, exact answer, and original capture time", async () => {
  const app = await setup({ proposal: ready({ spaceId: space }),
    transactions: [row("shared", { household_id: space })] });
  const answers = [{ field: "scope", question: "どのスペースですか？", answer: "旅行" }];
  const result = await app.send({ periodText: "先月", scopeText: "Unknown", answers });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.totalCents, 100);
  assert.deepEqual(app.modelCalls[0].payload.source.answers, answers);
});

test("independent disagreement requests clarification without financial reads", async () => {
  let reading = 0;
  const app = await setup({ proposal: () => ready({
    period: reading++ === 0 ? "today" : "yesterday",
  }) });
  const result = await app.send({ periodText: "ambiguous period" });
  assert.equal(result.body.data.status, "needs_clarification");
  assert.equal(result.body.data.field, "period");
  assert.equal(app.reads(), 0);
});

test("a reading whose fast model fails is answered by the fallback model", async () => {
  const app = await setup({ proposal: (_, model) => {
    if (model === "gemini-3.5-flash-lite") throw new Error("unavailable");
    return ready();
  } });
  const result = await app.send({ periodText: "explicit period" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(
    app.modelCalls.map((call) => call.model),
    ["gemini-3.5-flash-lite", "gemini-3.5-flash-lite", "gemini-3.8-flash", "gemini-3.8-flash"],
  );
});

test("invented IDs, invalid dates and model outages fail closed", async () => {
  for (const proposal of [
    ready({ spaceId: "33333333-3333-4333-8333-333333333333" }),
    ready({ period: "date_range", startDate: "2026-02-30", endDate: "2026-03-01" }),
    () => { throw new Error("offline"); },
  ]) {
    const app = await setup({ proposal });
    const result = await app.send({ periodText: "explicit period" });
    assert.ok(result.status >= 400, JSON.stringify(result.body));
    assert.equal(app.reads(), 0);
    assert.equal(app.writes.length, 0);
  }
});

test("calendar dates stay exact; legacy structured callers remain supported", async () => {
  const app = await setup({ transactions: [row("included", { date: "2026-03-04" }),
    row("excluded", { date: "2026-04-03" })] });
  const result = await app.send({
    action: "spend.total", resolutionVersion: undefined, currency: "EUR",
    startDate: "2026-03-04", endDate: "2026-03-04", periodLabel: "legacy text",
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.totalCents, 100);
  assert.equal(result.body.data.startDate, "2026-03-04");
  assert.equal(app.modelCalls.length, 0);
});

test("legacy malformed dates, scope and currency never silently default", async () => {
  for (const invalid of [
    { startDate: "2026-02-30", endDate: "2026-03-01" },
    { startDate: "2026-03-02", endDate: "2026-03-01" },
    { startDate: "2026-03-01" }, { householdId: "" }, { householdId: "bad-id" },
    { currency: "not-a-currency" }, { periodMonth: "1900-02" },
  ]) {
    const app = await setup();
    const result = await app.send({ action: "spend.total", resolutionVersion: undefined, ...invalid });
    assert.equal(result.status, 422, JSON.stringify(result.body));
    assert.equal(app.reads(), 0);
    assert.equal(app.writes.length, 0);
  }
});

test("model-derived writes use the confirmed cycle without reinterpreting a changed profile", async () => {
  const app = await setup({
    realBudget: true,
    profile: (read) => ({ financial_month_start_day: read === 1 ? 25 : 28 }),
  });
  const plan = await app.send({ action: "v2.budget.set_total", amount: 100, periodText: "先月" });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal(plan.body.data.status, "needs_confirmation");
  assert.match(plan.body.data.question, /2026-01-25 through 2026-02-24/);
  assert.equal(app.writes.length, 0);
  const token = plan.body.data.budgetConfirmation;
  const invalid = await app.send({ action: "v2.budget.set_total", budgetConfirmation: token + "!" });
  assert.equal(invalid.status, 422);
  const edited = await app.send({ action: "v2.budget.set_total", budgetConfirmation: token, amount: 1 });
  assert.equal(edited.status, 422);
  assert.equal(app.writes.length, 0);
  const result = await app.send({ action: "v2.budget.set_total", budgetConfirmation: token });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.endDate, "2026-02-24");
  assert.equal(app.writes.length, 1);
  assert.equal(app.writes[0].period_month, "2026-01-01");
  assert.equal(app.writes[0].total_budget_cents, 10000);
});

test("old budget requests use the user's own currency and clamp short financial months", async () => {
  const app = await setup({ profile: { financial_month_start_day: 31 }, realBudget: true });
  const result = await app.send({
    action: "budget.set_total", resolutionVersion: undefined, amount: 100,
    periodMonth: "2026-02", periodLabel: "this month",
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.startDate, "2026-02-28");
  assert.equal(app.writes[0].period_month, "2026-02-01");
  assert.equal(app.writes[0].currency, "EUR");
});

test("a budget without a currency is in the user's own currency, a named one is kept", async () => {
  const set = async (body, profile = {}) => {
    const app = await setup({ realBudget: true, profile });
    const result = await app.send({ action: "v2.budget.set_total", amount: 100, ...body });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return { currency: app.writes[0]?.currency, ...result.body.data };
  };
  const own = await set({});
  assert.equal(own.currency, "EUR");
  assert.match(own.speech, /^Set the EUR budget for your personal account to €100\.00/);
  assert.equal((await set({ currency: "usd" })).currency, "USD");

  // A reworded period is confirmed in that currency too.
  const plan = await set({ periodText: "先月" });
  assert.equal(plan.currency, undefined);
  assert.match(plan.question, /^Set the EUR budget/);

  // Asking for the budget reads the same one.
  const app = await setup();
  const status = await app.send({ action: "v2.budget.status" });
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(app.budgetReads[0][4], "EUR");
});

const noCurrency = { preferred_currency: null };
const currencyAnswer = (answer, question = "この予算の通貨は何ですか？") => ({
  field: "currency", question, answer,
});

test("a budget asks for the currency when none is said or saved", async () => {
  for (const [language, question] of [
    ["ja", "この予算の通貨は何ですか？"], ["ur", "یہ بجٹ کس کرنسی میں ہے؟"],
    ["zh_TW", "這個預算使用哪種貨幣？"], ["en", "Which currency is this budget in?"],
  ]) {
    for (const request of [
      { action: "v2.budget.set_total", amount: 100, periodText: "先月" }, { action: "v2.budget.status" },
    ]) {
      const app = await setup({ realBudget: true, profile: { ...noCurrency, preferred_language: language } });
      const asked = await app.send(request);
      assert.equal(asked.status, 200, JSON.stringify(asked.body));
      assert.deepEqual(asked.body.data, {
        resolutionVersion: 1, status: "needs_clarification", field: "currency", question,
      });
      // Nothing is read in dollars or written, and no model is needed to ask.
      assert.deepEqual([app.modelCalls, app.writes, app.budgetReads], [[], [], []]);
    }
  }
  // The contract without questions refuses with the same words.
  const old = await setup({ realBudget: true, profile: noCurrency });
  const refused = await old.send({
    action: "budget.set_total", resolutionVersion: undefined, amount: 100, periodMonth: "2026-02",
  });
  assert.deepEqual([refused.status, refused.body.error], [422, "この予算の通貨は何ですか？"]);
  assert.equal(old.writes.length, 0);
  // Spending never needed one: it is told in the currencies it was made in.
  const spending = await setup({ profile: noCurrency });
  assert.equal((await spending.send({ periodText: "先月" })).body.data.currency, "EUR");
});

test("the currency answered for a budget is confirmed, then saved or read in it", async () => {
  const proposal = ready({ period: "current_cycle", currency: "TRY" });
  const answers = [currencyAnswer("トルコリラ")];
  const app = await setup({ realBudget: true, profile: noCurrency, proposal });
  const plan = await app.send({ action: "v2.budget.set_total", amount: 100, answers });
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  assert.equal(plan.body.data.status, "needs_confirmation");
  assert.match(plan.body.data.question, /^Set the TRY budget/);
  assert.equal(app.writes.length, 0);
  for (const call of app.modelCalls) {
    assert.deepEqual(call.payload.source.answers, answers);
    assert.match(call.systemInstruction, /ISO 4217/);
  }
  const saved = await app.send({
    action: "v2.budget.set_total", budgetConfirmation: plan.body.data.budgetConfirmation,
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(app.writes[0].currency, "TRY");

  // A currency saved in the meantime does not replace the one just said.
  const status = await setup({ profile: { preferred_currency: "EUR" }, proposal });
  assert.equal((await status.send({ action: "v2.budget.status", answers })).status, 200);
  assert.equal(status.budgetReads[0][4], "TRY");
});

test("an unclear currency answer is asked again, never guessed", async () => {
  const send = async (proposal, body = {}) => {
    const app = await setup({ realBudget: true, profile: noCurrency, proposal });
    const result = await app.send({
      action: "v2.budget.set_total", amount: 100, answers: [currencyAnswer("ドル")], ...body,
    });
    assert.equal(app.writes.length, 0);
    return result;
  };
  let reading = 0;
  const twoCurrencies = () => ready({ period: "current_cycle", currency: ["USD", "CAD"][reading++ % 2] });
  const which = { status: "clarify", field: "currency", question: "どの国のドルですか？" };
  for (const [proposal, question] of [
    [twoCurrencies, "この予算の通貨は何ですか？"],
    [ready({ period: "current_cycle", currency: "" }), "この予算の通貨は何ですか？"],
    [ready({ period: "current_cycle" }), "この予算の通貨は何ですか？"],
    [which, "どの国のドルですか？"],
  ]) {
    const { status, body } = await send(proposal);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual([body.data.status, body.data.field, body.data.question],
      ["needs_clarification", "currency", question]);
  }
  assert.equal((await send(ready({ period: "current_cycle", currency: "XBT" }))).status, 422);
  // Only a budget asks for one.
  assert.equal((await send(ready(), { action: "v2.spend.total", amount: undefined })).status, 422);
});

test("a request that was not asked for a currency cannot be asked by the model", async () => {
  const app = await setup({ proposal: { status: "clarify", field: "currency", question: "通貨は？" } });
  const result = await app.send({ action: "v2.budget.status", periodText: "先月" });
  assert.equal(result.status, 500);
  for (const call of app.modelCalls) assert.doesNotMatch(call.systemInstruction, /ISO 4217/);

  // Nor can a currency nobody asked it for replace the user's own.
  const own = await setup({ proposal: ready({ currency: "USD" }) });
  assert.equal((await own.send({ action: "v2.budget.status", periodText: "先月" })).status, 200);
  assert.equal(own.budgetReads[0][4], "EUR");
});

test("legacy read actions still default to USD while versioned reads respect their currency contract", async () => {
  const app = await setup({
    transactions: [row("usd", { currency: "USD" }), row("eur", { amount_cents: 500 })],
  });
  const result = await app.send({
    action: "spend.total", resolutionVersion: undefined,
    startDate: "2026-02-01", endDate: "2026-02-28",
  });
  assert.equal(result.body.data.currency, "USD");
  assert.equal(result.body.data.totalCents, 100);
  const mix = await app.send({ periodText: "先月" });
  assert.equal(mix.status, 200);
  assert.match(mix.body.data.speech, /spent in 2 currencies/);
  assert.equal(mix.body.data.totalCents, undefined);
});

test("model-free saved budget targets keep working on the versioned client", async () => {
  const app = await setup({ realBudget: true, proposal: () => { throw new Error("offline"); } });
  const result = await app.send({ action: "v2.budget.set_total", amount: 100, scopeText: "旅行" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.status, "complete");
  assert.equal(app.modelCalls.length, 0);
  assert.equal(app.writes[0].period_month, "2026-02-01");
  assert.equal(app.writes[0].household_id, space);
  assert.equal(app.writes[0].currency, "EUR");
});

test("duplicate Space names require scope clarification even when the models agree", async () => {
  const app = await setup({
    spaces: [
      { id: space, name: "旅行" },
      { id: "33333333-3333-4333-8333-333333333333", name: "旅行" },
    ],
    proposal: ready({ spaceId: space }),
  });
  const result = await app.send({ action: "v2.budget.set_total", amount: 10, scopeText: "旅行" });
  assert.equal(result.body.data.status, "needs_clarification");
  assert.equal(result.body.data.field, "scope");
  assert.equal(app.writes.length, 0);
});

test("spending aggregates every row in one request and fails if the snapshot is unavailable", async () => {
  const transactions = Array.from({ length: 1205 }, (_, i) => row(`row-${i}`));
  const app = await setup({ transactions });
  const result = await app.send({ periodText: "先月" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.totalCents, 120500);
  assert.equal(app.reads(), 1);
  const failed = await setup({
    snapshot: () => ({ data: null, error: { message: "offline" } }),
  });
  const failure = await failed.send({ periodText: "先月" });
  assert.equal(failure.status, 500);
  assert.equal(failure.body.data, undefined);
});

test("unauthenticated or unsupported contracts cannot reach interpretation or writes", async () => {
  const app = await setup({ authenticated: false });
  assert.equal((await app.send({ action: "v2.budget.set_total", amount: 100 })).status, 401);
  assert.equal(app.modelCalls.length, 0);
  assert.equal(app.writes.length, 0);
  const valid = await setup();
  assert.equal((await valid.send({ action: "v3.budget.set_total", amount: 100 })).status, 400);
  assert.equal(valid.writes.length, 0);
});

test("timezone-local day survives both DST changes and leap day", async () => {
  for (const [instant, expected] of [
    ["2026-03-08T09:30:00Z", "2026-03-08"],
    ["2026-03-08T10:30:00Z", "2026-03-08"],
    ["2026-11-01T08:30:00Z", "2026-11-01"],
    ["2026-11-01T09:30:00Z", "2026-11-01"],
    ["2024-03-01T00:30:00Z", "2024-02-29"],
  ]) {
    const app = await setup({ proposal: ready({ period: "today" }) });
    const result = await app.send({ periodText: "今日", referenceInstant: instant });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.data.startDate, expected);
    assert.equal(result.body.data.endDate, expected);
  }
});

test("an explicit calendar month stays distinct from a financial cycle", async () => {
  const proposal = ready({ period: "date_range", startDate: "2026-02-01", endDate: "2026-02-28" });
  const app = await setup({ proposal });
  const result = await app.send({ periodText: "2026年2月" });
  assert.equal(result.body.data.startDate, "2026-02-01");
  assert.equal(result.body.data.endDate, "2026-02-28");
  const budget = await app.send({ action: "v2.budget.set_total", amount: 100, periodText: "2026年2月" });
  assert.equal(budget.body.data.status, "needs_clarification");
  assert.equal(app.writes.length, 0);
});

test("interpretation cannot change an omitted Space or period", async () => {
  for (const [proposal, body] of [
    [ready({ spaceId: space }), { periodText: "先月" }],
    [ready({ spaceId: space, period: "previous_cycle" }), { scopeText: "travel space alias" }],
    [ready({ spaceId: "personal" }), { householdId: space, periodText: "先月" }],
  ]) {
    const app = await setup({ proposal });
    const result = await app.send(body);
    assert.equal(result.status, 422, JSON.stringify(result.body));
    assert.equal(app.reads(), 0);
    assert.equal(app.writes.length, 0);
  }
});

test("resolved catalog IDs still require current membership before reading or writing", async () => {
  const app = await setup({ accessible: false, proposal: ready({ spaceId: space }) });
  for (const body of [
    { scopeText: "旅行", periodText: "先月" },
    { action: "v2.budget.set_total", amount: 100, householdId: space },
  ]) {
    assert.equal((await app.send(body)).status, 403);
  }
  assert.equal(app.reads(), 0);
  assert.equal(app.writes.length, 0);
});

test("preference outages and invalid stored timezone never produce guessed totals", async () => {
  for (const config of [{ profileError: true }, { profile: { preferred_timezone: "Invalid/Zone" } }]) {
    const app = await setup(config);
    const result = await app.send({});
    assert.ok(result.status >= 400, JSON.stringify(result.body));
    assert.equal(app.reads(), 0);
    assert.equal(app.writes.length, 0);
  }
});

test("unset account timezone uses the captured device timezone", async () => {
  const app = await setup({ profile: { preferred_timezone: null }, proposal: ready({ period: "today" }) });
  const result = await app.send({ periodText: "today", deviceTimeZone: "America/Los_Angeles" });
  assert.equal(result.body.data.startDate, "2026-02-28");
  assert.equal(result.body.data.endDate, "2026-02-28");
});

test("aggregation retains exact cents even when intermediate totals exceed safe integers", async () => {
  const app = await setup({ transactions: [
    row("large", { category: "a", amount_cents: Number.MAX_SAFE_INTEGER }),
    row("small", { category: "b", amount_cents: 2 }),
    row("refund", { category: "c", amount_cents: Number.MAX_SAFE_INTEGER, analytics_spending_multiplier: -1 }),
  ] });
  const result = await app.send({ periodText: "先月" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.totalCents, 2);
});

test("a budget must be positive in stored cents and exactly recordable", async () => {
  for (const [amount, currency] of [[0.001, "EUR"], [10.123, "OMR"], [10.5, "JPY"]]) {
    const app = await setup();
    assert.equal((await app.send({ action: "v2.budget.set_total", amount, currency })).status, 422);
    assert.equal(app.writes.length, 0);
  }
});

test("invalid financial values fail instead of becoming valid totals", async () => {
  for (const overrides of [
    { amount_cents: Number.MAX_SAFE_INTEGER + 1 },
    { amount_cents: 0.1 }, { analytics_spending_multiplier: 2 },
  ]) {
    const app = await setup({ transactions: [row("invalid", overrides)] });
    assert.equal((await app.send({ periodText: "先月" })).status, 500);
  }
});

test("analysis reads spending and budget-cycle actuals in one snapshot", async () => {
  const app = await setup({ transactions: [
    row("current", { date: "2026-02-26" }),
    row("dated-ahead", { date: "2026-03-03" }),
  ] });
  const result = await app.send({ action: "v2.spend.analysis" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.totalCents, 100);
  assert.equal(app.reads(), 1);
  assert.equal(app.budgetReads[0][7].spending.totalCents, 200);
});
