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

async function planner({ subscription = null, subscriptionError = null } = {}) {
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
      if (q.table === "household_members") return { data: { user_id: USER }, error: null };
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
