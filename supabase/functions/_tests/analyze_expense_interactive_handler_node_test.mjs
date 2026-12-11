import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createVertexGenerativeAI } from "../shared/vertex-ai-chat.ts";

function fixture({
  preferenceError = false,
  providerFailure,
  modelReplies,
  crossCheckReply = { decision: "correction" },
  merchantDelayMs = 0,
  internalMerchant = {
    descriptorKey: "小商店",
    resolution: { merchantId: "merchant-1", suppressed: false, source: "user_exact" },
  },
  authenticatedUserId = "user",
  getUserDelayMs = 0,
  env = {},
} = {}) {
  const contextParams = [];
  const events = [];
  const contactUserIds = [];
  const categoryUserIds = [];
  const merchantCalls = { lookups: [], deferred: [], blocking: [], budgets: [] };
  let handler;
  const requests = [];
  const crossChecks = [];
  const loaded = [];
  const logs = [];
  const errors = [];
  const reads = new Set();
  const modules = new Map();
  const context = {
    userId: "user",
    defaultSpaceId: "personal",
    defaultWalletId: null,
    currency: "JPY",
    date: "2026-10-05",
    language: "ja",
    expenseCategories: ["groceries"],
    incomeCategories: ["salary"],
    spaces: [
      { id: "personal", name: "Personal", isPortfolio: false, members: [] },
    ],
    wallets: [],
  };
  const db = {
    auth: {
      getUser: async () => {
        events.push("auth:start");
        if (getUserDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, getUserDelayMs));
        }
        events.push("auth:end");
        return authenticatedUserId
          ? { data: { user: { id: authenticatedUserId } } }
          : { data: { user: null }, error: new Error("invalid token") };
      },
    },
    from(table) {
      assert.equal(table, "user_contacts");
      const query = {
        select: () => query,
        eq: (column, value) => {
          if (column === "user_id") contactUserIds.push(value);
          return query;
        },
        order: () => query,
        limit: () => query,
        maybeSingle: async () => {
          reads.add("locale");
          events.push("read:locale");
          return {
            data: {
              preferred_language: "ja",
              preferred_timezone: "Asia/Tokyo",
            },
            error: preferenceError ? new Error("unavailable") : null,
          };
        },
      };
      return query;
    },
  };
  const categories = {
    fetchUserCustomCategories: async ({ userId }) => {
      reads.add("categories");
      events.push("read:categories");
      categoryUserIds.push(userId);
      return [];
    },
    fetchUserHiddenCategories: async () => [],
    fetchUserCategoryRemaps: async () => [],
    fetchConfirmedCategoryPreferences: async () => [],
    fetchUserCategoryPreferences: async () => {
      throw new Error("unused automatic history must not load");
    },
    mergeAllowedCategories: () => ({
      expenseCategories: ["groceries"],
      incomeCategories: ["salary"],
      supportedExpenseSet: new Set(["groceries"]),
      supportedIncomeSet: new Set(["salary"]),
    }),
  };
  function load(url) {
    if (modules.has(url.href)) return modules.get(url.href).exports;
    loaded.push(url.pathname);
    const module = { exports: {} };
    modules.set(url.href, module);
    const code = ts.transpileModule(readFileSync(url, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;
    runInNewContext(
      code,
      {
        module,
        exports: module.exports,
        Request,
        Response,
        Headers,
        URL,
        URLSearchParams,
        AbortController,
        AbortSignal,
        DOMException,
        TextEncoder,
        TextDecoder,
        ReadableStream,
        setTimeout,
        clearTimeout,
        structuredClone,
        crypto,
        atob,
        btoa,
        Date,
        Error,
        TypeError,
        console: {
          log: (...args) => logs.push(args),
          warn() {},
          error: (...args) => errors.push(args),
        },
        Deno: {
          serve: (value) => {
            handler = value;
          },
          env: {
            get: (key) =>
              ({
                SUPABASE_URL: "https://example.invalid",
                SUPABASE_ANON_KEY: "test",
                // Most cases here exercise the opt-in parallel cross-check.
                INTERACTIVE_CROSS_CHECK: "on",
                ...env,
              })[key],
          },
        },
        require(specifier) {
          if (specifier.startsWith("https://esm.sh/@supabase/"))
            return { createClient: () => db };
          if (specifier.endsWith("cors.ts"))
            return { corsHeaders: {}, withCors: (value) => value };
          if (specifier.endsWith("report-vertex-ai-failure.ts"))
            return { reportVertexAiFailure: async () => {} };
          if (specifier.endsWith("user-categories.ts"))
            return { ...load(new URL(specifier, url)), ...categories };
          if (specifier.endsWith("user-preferred-currency.ts"))
            return {
              loadLatestUserPreferredCurrency: async () => {
                await Promise.resolve();
                assert.ok(
                  reads.has("locale") && reads.has("categories"),
                  "independent context reads must overlap",
                );
                return "JPY";
              },
            };
          if (specifier.endsWith("interactive-transaction-context.ts"))
            return {
              loadInteractiveDestinationCatalog: async () => ({
                spaces: context.spaces,
                wallets: context.wallets,
              }),
              loadInteractiveTransactionContext: async (params) => {
                contextParams.push(params);
                return context;
              },
            };
          if (specifier.endsWith("merchant-analysis.ts"))
            return {
              lookupInternalMerchantIdentity: async (params) => {
                merchantCalls.lookups.push({ merchant: params.merchant, at: events.length });
                events.push("merchant:lookup");
                return internalMerchant;
              },
            };
          if (specifier.endsWith("merchant-source-verification.ts"))
            return {
              // The independent check's verdicts reach the evidence validator.
              verifyMerchantSources: async (params) => {
                const result = await params.complete([], undefined);
                if (params.items.some((item) => item.merchant)) {
                  assert.equal(result.verdicts[0].evidence, "小商店");
                }
                return params.items.map((item, index) => {
                  const verdict = result.verdicts.find((row) => row.itemIndex === index);
                  return verdict?.approved
                    ? { approved: true, merchant: item.merchant, evidence: verdict.evidence }
                    : null;
                });
              },
              resolveInteractiveMerchantIdentity: async ({ items, verdicts, lookup, budgetMs }) => {
                merchantCalls.budgets.push(budgetMs);
                const deferred = [];
                const resolved = await Promise.all(items.map(async (item, index) => {
                  if (!verdicts[index]) return { ...item, merchant_auto_resolution_blocked: true };
                  const found = await lookup(item.merchant);
                  if (found.resolution?.merchantId) {
                    return { ...item, merchant_id: found.resolution.merchantId };
                  }
                  deferred.push(index);
                  return item;
                }));
                return { items: resolved, deferred };
              },
              // The previous in-request pipeline (merchant deferral off).
              enrichSourceVerifiedMerchantItems: async (params) => {
                const reused = await params.complete([], params.signal);
                merchantCalls.blocking.push({
                  budgetMs: params.deadlineAt - Date.now(),
                  verdicts: reused.verdicts,
                });
                return params.items.map((item) => ({
                  ...item,
                  merchant_auto_resolution_blocked: true,
                  merchant_candidates: [{ name: "小商店", domain: "shop.example" }],
                }));
              },
              completeDeferredMerchantIdentity: async (params) => {
                merchantCalls.deferred.push(params.deferred);
                events.push("merchant:background-start");
                await new Promise((resolve) => setTimeout(resolve, merchantDelayMs));
                events.push("merchant:background-end");
                return 0;
              },
            };
          if (specifier.endsWith("vertex-ai-chat.ts"))
            return {
              getVertexAiConfigFromEnv: () => ({}),
              prewarmVertexAccessToken: () => {},
              createVertexGenerativeAI: (options) =>
                createVertexGenerativeAI({
                  ...options,
                  project: "test",
                  location: "global",
                  accessToken: "test",
                  fetchImpl: async (_url, init) => {
                    if (
                      JSON.parse(init.body).systemInstruction?.parts?.[0]?.text
                        ?.includes("INDEPENDENT second extractor")
                    ) {
                      crossChecks.push(JSON.parse(init.body));
                      return Response.json({
                        candidates: [{
                          content: {
                            parts: [{ text: JSON.stringify(crossCheckReply) }],
                          },
                        }],
                      });
                    }
                    requests.push(JSON.parse(init.body));
                    if (providerFailure === "timeout")
                      throw new Error(
                        "Analysis timed out: request deadline exceeded",
                      );
                    if (providerFailure === 429)
                      return Response.json(
                        { error: { message: "Resource exhausted" } },
                        { status: 429 },
                      );
                    const result = modelReplies
                      ? modelReplies.shift()
                      : requests.length === 1
                        ? {
                            decision: "ready",
                            sourceReview: { transactionCount: 1, unrepresented: [] },
                            items: [
                              {
                                type: "expense",
                                amount: 50,
                                category: "groceries",
                                merchant: "小商店",
                                explicitFields: ["merchant"],
                              },
                            ],
                          }
                        : {
                            approved: true,
                            merchantVerdicts: [
                              {
                                itemIndex: 0,
                                approved: true,
                                evidence: "小商店",
                              },
                            ],
                          };
                    return Response.json({
                      candidates: [
                        {
                          finishReason: "STOP",
                          content: {
                            parts: [{ text: JSON.stringify(result) }],
                          },
                        },
                      ],
                    });
                  },
                }),
            };
          if (
            specifier.endsWith("analyze-core.ts") ||
            specifier.endsWith("analyzed-merchant-enrichment.ts") ||
            specifier.startsWith("http")
          )
            throw new Error(`Unexpected eager import: ${specifier}`);
          return load(new URL(specifier, url));
        },
      },
      { filename: url.pathname },
    );
    return module.exports;
  }
  load(new URL("../analyze-expense/index.ts", import.meta.url));
  return {
    handler,
    requests,
    crossChecks,
    loaded,
    logs,
    errors,
    events,
    contactUserIds,
    categoryUserIds,
    merchantCalls,
    contextParams,
  };
}

for (const stream of [false, true]) {
  test(`voice handler (${stream ? "SSE" : "JSON"}) needs only Vertex credentials and returns the unchanged public contract`, async () => {
    const { handler, requests, loaded } = fixture();
    const data = Buffer.from("\0\0\0\x18ftypM4A \0\0\0\0M4A isom").toString(
      "base64",
    );
    const response = await handler(
      new Request(
        `https://example.invalid/analyze-expense${stream ? "?stream=true" : ""}`,
        {
          method: "POST",
          headers: {
            Authorization: "Bearer test",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            audio: { data, contentType: "audio/aac" },
            interactive: { version: 1, answers: [] },
          }),
        },
      ),
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    const result = stream
      ? JSON.parse(text.split("event: complete\ndata: ")[1].split("\n\n")[0])
      : JSON.parse(text);
    assert.equal(result.success, true);
    assert.equal(result.data.items[0].amount, 50);
    assert.equal(result.data.items[0].currency, "JPY");
    assert.equal(result.data.merchantVerdicts, undefined);
    assert.equal(result.data.isAnalyzed, true);
    assert.equal(requests.length, 2);
    // Primary extraction (3.5 Flash-Lite, MINIMAL); no cross-check agreement
    // here, so the disagreement verifier (3.8 Flash, its lowest LOW) decides.
    assert.deepEqual(
      requests.map((request) => request.generationConfig.thinkingConfig),
      [{ thinkingLevel: "MINIMAL" }, { thinkingLevel: "LOW" }],
    );
    assert.ok(
      requests.every(
        (request) =>
          request.contents[0].parts[1].inlineData.mimeType === "audio/mp4",
      ),
    );
    assert.ok(
      loaded.every(
        (path) =>
          !path.includes("analyze-core") && !path.includes("/import/xlsx"),
      ),
    );
  });
}

test("unavailable language preference fails retryably before any model request", async () => {
  const { handler, requests } = fixture({ preferenceError: true });
  const response = await handler(
    new Request("https://example.invalid/analyze-expense", {
      method: "POST",
      headers: {
        Authorization: "Bearer test",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: "買い物５０円",
        interactive: { version: 1, answers: [] },
      }),
    }),
  );
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "AI_TEMPORARILY_UNAVAILABLE");
  assert.equal(requests.length, 0);
});

for (const stream of [false, true]) {
  for (const [providerFailure, status, code] of [
    [429, 503, "AI_TEMPORARILY_UNAVAILABLE"],
    ["timeout", 504, "AI_ANALYSIS_TIMEOUT"],
  ]) {
    test(`exhausted ${providerFailure} (${stream ? "SSE" : "JSON"}) returns no items and correlates the terminal failure`, async () => {
      const { handler, requests, logs, errors } = fixture({ providerFailure });
      const response = await handler(
        new Request(
          `https://example.invalid/analyze-expense${stream ? "?stream=true" : ""}`,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer test",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              text: "買い物５０円",
              interactive: { version: 1, answers: [] },
            }),
          },
        ),
      );
      assert.equal(response.status, stream ? 200 : status);
      const text = await response.text();
      const result = stream
        ? JSON.parse(text.split("event: error\ndata: ")[1].split("\n\n")[0])
        : JSON.parse(text);
      assert.equal(result.success, false);
      assert.equal(result.code, code);
      assert.equal(result.items, undefined);
      assert.equal(result.data, undefined);
      assert.equal(text.includes("event: complete"), false);
      assert.equal(requests.length, 2);
      const attempts = logs
        .map((entry) => entry[1])
        .filter((entry) => entry?.outcome === "provider_error");
      assert.equal(attempts.length, 2);
      const terminal = errors.find((entry) =>
        entry[0].includes("analysis failed"),
      )[1];
      assert.equal(terminal.requestId, attempts[0].requestId);
      assert.equal(terminal.code, code);
      assert.equal(terminal.status, status);
      assert.equal(attempts[1].requestId, terminal.requestId);
    });
  }
}

for (const stream of [false, true]) {
  test(`clarification decisions (${stream ? "SSE" : "JSON"}) are correlated without source or question data`, async () => {
    const secret = "private-source-wallet-name-and-answer";
    const question = { question: `Which wallet: ${secret}?`, choices: [`First ${secret}`, `Second ${secret}`] };
    // Exercise the observed failure mode: an incorrect semantic verdict can
    // still approve a destination question. Diagnostics must expose the verdict
    // and originating phase, without pretending it is proof of correctness.
    const { handler, logs, requests } = fixture({ modelReplies: [
      { decision: "correction", ...question },
      { decision: "ask", field: "amount", reason: "missing_required", asksForDestination: false },
    ] });
    const response = await handler(new Request(
      `https://example.invalid/analyze-expense${stream ? "?stream=true" : ""}`, {
        method: "POST",
        headers: { Authorization: "Bearer test", "Content-Type": "application/json" },
        body: JSON.stringify({ text: secret, accountId: null, householdId: null,
          interactive: { version: 1, answers: [{ question: secret, answer: secret }] } }),
      },
    ));
    const text = await response.text();
    const result = stream
      ? JSON.parse(text.split("event: complete\ndata: ")[1].split("\n\n")[0])
      : JSON.parse(text);
    assert.equal(result.data.correction.question, question.question);
    assert.equal(result.data.requireCorrection, true);
    assert.equal(requests.length, 2, "diagnostics must not add model calls");
    assert.deepEqual(
      requests.map((request) => request.generationConfig.thinkingConfig),
      [{ thinkingLevel: "MINIMAL" }, { thinkingLevel: "LOW" }],
    );
    assert.equal(JSON.stringify(logs).includes(secret), false);
    const events = logs.filter(entry => entry[0] === "[analyze-expense][interactive]").map(entry => entry[1]);
    assert.equal(new Set(events.map(entry => entry.requestId)).size, 1);
    assert.ok(events.every(entry => entry.analysisRevision === "cross-check-2"));
    const incoming = events.find(entry => entry.stage === "request");
    assert.equal(incoming.accountIdProvided, true);
    assert.equal(incoming.walletSelected, false);
    assert.equal(incoming.answerCount, 1);
    const context = events.find(entry => entry.stage === "context");
    assert.equal(context.selectedWalletAvailable, true);
    assert.equal(context.selectedSpaceAvailable, true);
    assert.equal(context.personalSpace, true);
    assert.equal(events.find(entry => entry.phase === "extract").extractionDecision, "correction");
    const review = events.find(entry => entry.phase === "review");
    assert.equal(review.reviewDecision, "ask");
    assert.equal(review.reviewField, "amount");
    assert.equal(review.reviewReason, "missing_required");
    assert.equal(review.asksForDestination, "no");
    assert.equal(review.analysisAttempt, 1);
    assert.equal(events.at(-1).correction, true);
  });
}

const agreeingItem = {
  type: "expense",
  amount: 50,
  category: "groceries",
  merchant: "小商店",
  explicitFields: ["merchant"],
};
const agreeingCrossCheck = {
  decision: "ready",
  sourceReview: { transactionCount: 1, unrepresented: [] },
  items: [{ ...agreeingItem, merchantSource: { approved: true, evidence: "小商店" } }],
};
const textRequest = (authorization = "Bearer test", extra = {}) =>
  new Request("https://example.invalid/analyze-expense", {
    method: "POST",
    headers: { Authorization: authorization, "Content-Type": "application/json" },
    body: JSON.stringify({
      text: "小商店で５０円",
      interactive: { version: 1, answers: [] },
      ...extra,
    }),
  });
const jwtFor = (sub, claims = {}) =>
  `Bearer ${btoa(JSON.stringify({ alg: "none" }))}.${
    btoa(JSON.stringify({
      sub,
      role: "authenticated",
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...claims,
    })).replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_")
  }.signature`;

test("an agreeing cross-check returns the unchanged public contract without the serial verifier", async () => {
  const { handler, requests, crossChecks, logs } = fixture({
    crossCheckReply: agreeingCrossCheck,
  });
  const response = await handler(textRequest());
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  assert.equal(result.data.items.length, 1);
  assert.equal(result.data.items[0].amount, 50);
  assert.equal(result.data.items[0].merchant, "小商店");
  assert.equal(result.data.items[0].merchantSource, undefined);
  assert.equal(result.data.approvalPath, undefined);
  assert.equal(result.data.merchantVerdicts, undefined);
  assert.equal(result.data.interactiveVersion, 1);
  assert.equal(result.data.requireCorrection, false);
  assert.equal(result.data.isAnalyzed, true);
  assert.equal(requests.length, 1, "only the primary extraction is serial");
  assert.equal(crossChecks.length, 1);
  assert.deepEqual(
    crossChecks[0].generationConfig.thinkingConfig,
    { thinkingLevel: "MINIMAL" },
  );
  const complete = logs.map((entry) => entry[1]).find((entry) =>
    entry?.stage === "complete"
  );
  assert.equal(complete.approvalPath, "cross_check");
  assert.equal(complete.merchantOutcome, "completed");
});

test("merchant discovery never delays the verified transaction and completes in the background", async () => {
  const { handler, logs, events, merchantCalls } = fixture({
    crossCheckReply: agreeingCrossCheck,
    merchantDelayMs: 2500,
    internalMerchant: { descriptorKey: "小商店", resolution: { merchantId: null, suppressed: false, source: "unresolved" } },
  });
  const started = Date.now();
  const response = await handler(textRequest());
  const result = await response.json();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `returned after ${elapsed} ms`);
  assert.equal(result.success, true);
  assert.equal(result.data.items[0].amount, 50);
  // No identity yet and no abstention: the worker assigns it once confirmed.
  assert.equal(result.data.items[0].merchant_id, undefined);
  assert.equal(result.data.items[0].merchant_auto_resolution_blocked, undefined);
  assert.deepEqual(merchantCalls.deferred, [[0]]);
  assert.ok(events.includes("merchant:background-start"));
  assert.ok(!events.includes("merchant:background-end"));
  const complete = logs.map((entry) => entry[1]).find((entry) =>
    entry?.stage === "complete"
  );
  assert.equal(complete.merchantOutcome, "deferred");
});

test("internal merchant identity is prefetched during the independent checks", async () => {
  const { handler, events, merchantCalls } = fixture({
    crossCheckReply: agreeingCrossCheck,
  });
  const result = await (await handler(textRequest())).json();
  assert.equal(result.data.items[0].merchant_id, "merchant-1");
  // One read-only lookup, started from the validated proposal and reused.
  assert.equal(merchantCalls.lookups.length, 1);
  assert.deepEqual(merchantCalls.deferred, []);
  assert.ok(events.indexOf("merchant:lookup") >= 0);
});

test("only RLS-scoped reads overlap the Auth check; privileged reads wait for the confirmed caller", async () => {
  const confirmed = fixture({ getUserDelayMs: 30 });
  const response = await confirmed.handler(textRequest(jwtFor("user")));
  assert.equal(response.status, 200);
  assert.ok(
    confirmed.events.indexOf("read:categories") <
      confirmed.events.indexOf("auth:end"),
    "RLS-scoped reads start before Auth confirms the caller",
  );
  assert.ok(
    confirmed.events.indexOf("read:locale") >
      confirmed.events.indexOf("auth:end"),
    "service-role reads never start before Auth confirms the caller",
  );
  assert.deepEqual(confirmed.contactUserIds, ["user"]);
  assert.deepEqual(confirmed.categoryUserIds, ["user"]);

  // A subject Auth does not confirm is discarded; privileged reads only ever
  // use the confirmed caller.
  const mismatch = fixture({ getUserDelayMs: 10 });
  const second = await mismatch.handler(textRequest(jwtFor("someone-else")));
  assert.equal(second.status, 200);
  assert.deepEqual(mismatch.contactUserIds, ["user"]);
  assert.deepEqual(mismatch.categoryUserIds, ["someone-else", "user"]);

  // Opaque, expired or non-authenticated tokens start nothing before Auth.
  for (const authorization of [
    "Bearer opaque-token",
    jwtFor("user", { exp: Math.floor(Date.now() / 1000) - 60 }),
    jwtFor("user", { role: "anon" }),
  ]) {
    const deferred = fixture({ getUserDelayMs: 10 });
    await deferred.handler(textRequest(authorization));
    assert.ok(
      deferred.events.indexOf("read:categories") >
        deferred.events.indexOf("auth:end"),
    );
    assert.deepEqual(deferred.categoryUserIds, ["user"]);
  }
});

test("rejected Auth returns 401 without any privileged read or model request", async () => {
  const { handler, requests, contactUserIds } = fixture({ authenticatedUserId: null });
  const response = await handler(textRequest(jwtFor("user")));
  assert.equal(response.status, 401);
  assert.deepEqual(contactUserIds, []);
  assert.equal(requests.length, 0);
});

const completeLog = (logs) =>
  logs.map((entry) => entry[1]).find((entry) => entry?.stage === "complete");

test("the merchant switch restores the previous in-request pipeline, budget and candidate review, with nothing in the background", async () => {
  const { handler, logs, events, merchantCalls } = fixture({
    crossCheckReply: agreeingCrossCheck,
    env: { INTERACTIVE_MERCHANT_DEFERRAL: "off" },
  });
  const result = await (await handler(textRequest())).json();
  assert.equal(result.success, true);
  assert.equal(merchantCalls.blocking.length, 1);
  assert.ok(merchantCalls.blocking[0].budgetMs > 2500);
  assert.ok(merchantCalls.blocking[0].budgetMs <= 3000);
  // The independent check's verdicts are reused: no further model call.
  assert.equal(merchantCalls.blocking[0].verdicts[0].evidence, "小商店");
  assert.equal(result.data.items[0].merchant_auto_resolution_blocked, true);
  assert.deepEqual(result.data.items[0].merchant_candidates, [
    { name: "小商店", domain: "shop.example" },
  ]);
  assert.deepEqual(merchantCalls.lookups, []);
  assert.deepEqual(merchantCalls.deferred, []);
  assert.deepEqual(merchantCalls.budgets, []);
  assert.ok(!events.includes("merchant:background-start"));
  assert.equal(completeLog(logs).merchantOutcome, "blocking");
});

test("merchant identity inside the request is bounded and never reaches the public contract unfiltered", async () => {
  const { handler, merchantCalls } = fixture({ crossCheckReply: agreeingCrossCheck });
  const result = await (await handler(textRequest())).json();
  assert.equal(merchantCalls.budgets.length, 1);
  assert.ok(merchantCalls.budgets[0] > 0 && merchantCalls.budgets[0] <= 1500);
  assert.equal(result.data.items[0].merchant_id, "merchant-1");
  assert.equal(result.data.items[0].merchant_discovery_deferred, undefined);
});

const simpleItem = {
  type: "expense",
  amount: 50,
  category: "groceries",
  description: "パン",
  explicitFields: ["amount", "description"],
};
const simpleReply = {
  decision: "ready",
  sourceReview: { transactionCount: 1, unrepresented: [] },
  items: [simpleItem],
};
const simpleRequest = () => textRequest("Bearer test", { text: "パン 50" });

test("no entry skips its independent check, however short the input", async () => {
  // A one-word, one-number entry still gets the parallel cross-check: no
  // code decides from the user's words that an input is too simple to verify.
  const { handler, requests, crossChecks, logs } = fixture({
    modelReplies: [simpleReply],
    crossCheckReply: { ...simpleReply },
    env: { INTERACTIVE_SINGLE_PASS: "on" },
  });
  const result = await (await handler(simpleRequest())).json();
  assert.equal(result.data.requireCorrection, false);
  assert.equal(requests.length, 1);
  assert.equal(crossChecks.length, 1);
  assert.equal(completeLog(logs).approvalPath, "cross_check");
});

test("approval diagnostics log field names only, never a value from the input", async () => {
  const { handler, logs } = fixture({
    crossCheckReply: {
      ...agreeingCrossCheck,
      items: [{ ...agreeingCrossCheck.items[0], amount: 500 }],
    },
  });
  await handler(textRequest());
  const check = logs.map((entry) => entry[1]).find((entry) =>
    entry?.stage === "approval_check"
  );
  assert.deepEqual(
    { check: check.check, outcome: check.outcome, fields: check.fields },
    { check: "cross_check", outcome: "disagreed", fields: "amount" },
  );
  const logged = JSON.stringify(logs);
  for (const secret of ["小商店", "500", "\"amount\":50"]) {
    assert.ok(!logged.includes(secret), secret);
  }
});

test("the desktop capture clock is honoured under its own name and an unusable one is still ignored", async () => {
  const clock = {
    version: 1,
    capturedAt: "2026-10-04T23:59:30.000Z",
    date: "2026-10-04",
    currency: "JPY",
  };
  const desktop = fixture({ crossCheckReply: agreeingCrossCheck });
  const ok = await desktop.handler(textRequest("Bearer test", { captureDefaults: clock }));
  assert.equal(ok.status, 200);
  assert.equal(desktop.contextParams[0].date, "2026-10-04");
  // The mobile field keeps precedence when both are present.
  const both = fixture({ crossCheckReply: agreeingCrossCheck });
  await both.handler(textRequest("Bearer test", {
    captureContext: { ...clock, date: "2026-10-03" },
    captureDefaults: clock,
  }));
  assert.equal(both.contextParams[0].date, "2026-10-03");
  // It was ignored before, so a malformed value is not a new rejection.
  const malformed = fixture({ crossCheckReply: agreeingCrossCheck });
  const response = await malformed.handler(
    textRequest("Bearer test", { captureDefaults: { version: 9, date: "yesterday" } }),
  );
  assert.equal(response.status, 200);
  assert.notEqual(malformed.contextParams[0].date, "yesterday");
});

test("with no switch set, approval is exactly the previous verifier-only pipeline", async () => {
  for (const unset of [undefined, "", "off", "true", "1"]) {
    const { handler, requests, crossChecks, logs } = fixture({
      env: { INTERACTIVE_CROSS_CHECK: unset },
    });
    const result = await (await handler(simpleRequest())).json();
    assert.equal(result.success, true);
    assert.equal(result.data.requireCorrection, false);
    // Extraction then the serial verifier; no parallel extraction.
    assert.equal(crossChecks.length, 0, String(unset));
    assert.equal(requests.length, 2);
    assert.equal(completeLog(logs).approvalPath, "verifier");
    const extraction = requests[0].systemInstruction.parts[0].text;
    // The previous extraction prompt: full instructions, no source review.
    assert.ok(extraction.includes("During verification, categoryOverrides"));
    assert.ok(extraction.includes("For images, inspect the ORIGINAL image"));
    assert.ok(!extraction.includes("sourceReview"));
  }
});

test("the opt-in extraction prompt asks for the source review and drops rules that cannot apply", async () => {
  const { handler, requests, crossChecks } = fixture({
    crossCheckReply: agreeingCrossCheck,
  });
  await handler(textRequest());
  for (const prompt of [
    requests[0].systemInstruction.parts[0].text,
    crossChecks[0].systemInstruction.parts[0].text,
  ]) {
    assert.ok(prompt.includes("sourceReview"));
    assert.ok(!prompt.includes("During verification, categoryOverrides"));
    // A text entry carries no image guidance.
    assert.ok(!prompt.includes("For images, inspect the ORIGINAL image"));
  }
});
