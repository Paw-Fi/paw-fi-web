import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { createVertexGenerativeAI } from "../shared/vertex-ai-chat.ts";

// Every model reads the same transaction, merchant included.
const defaultReading = {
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
};
// Every entry is read twice by the fast model; the slower one only reads
// when the fast one fails.
const READER = "gemini-3.5-flash-lite";
const FALLBACK = "gemini-3.8-flash";
const READERS = [READER, READER];

function fixture({
  preferenceError = false,
  // The currency saved in the profile; null for none. Left out, the lookup is
  // stubbed. "unreadable" makes only that lookup fail.
  savedCurrency,
  wallets = [],
  providerFailure,
  // One reply for every reading, or `(reading, attempt) => reply`, where
  // reading is "first" or "second".
  reading,
  // The reply to the request that words a question about a dispute.
  confirm,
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
  const merchantCalls = { lookups: [], deferred: [], blocking: [], budgets: [], evidence: [] };
  let handler;
  const requests = [];
  const models = [];
  const slots = [];
  const loaded = [];
  const logs = [];
  const errors = [];
  const reports = [];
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
    wallets,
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
      if (table === "ai_processing_choices") {
        const choice = {
          select: () => choice,
          eq: () => choice,
          maybeSingle: async () => ({ data: null, error: null }),
        };
        return choice;
      }
      assert.equal(table, "user_contacts");
      let currencyRead = false;
      const query = {
        select: (fields) => {
          currencyRead = fields === "preferred_currency";
          return query;
        },
        not: () => query,
        eq: (column, value) => {
          if (column === "user_id") contactUserIds.push(value);
          return query;
        },
        order: () => query,
        limit: () => query,
        maybeSingle: async () => {
          if (currencyRead) {
            return savedCurrency === "unreadable"
              ? { data: null, error: new Error("unavailable") }
              : { data: savedCurrency && { preferred_currency: savedCurrency }, error: null };
          }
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
      automaticExpenseSet: new Set(["groceries"]),
      automaticIncomeSet: new Set(["salary"]),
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
            return {
              reportVertexAiFailure: async (report) => {
                reports.push(report);
              },
            };
          if (specifier.endsWith("edge-error-alert.ts"))
            return { reportEdgeFunctionError: async () => {} };
          if (specifier.endsWith("user-categories.ts"))
            return { ...load(new URL(specifier, url)), ...categories };
          if (specifier.endsWith("user-preferred-currency.ts") && savedCurrency === undefined)
            return {
              loadUserCurrency: async () => {
                await Promise.resolve();
                assert.ok(
                  reads.has("locale") && reads.has("categories"),
                  "independent context reads must overlap",
                );
                return { currency: "JPY", isFallback: false };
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
                return savedCurrency === undefined ? context : {
                  ...context,
                  currency: params.currency,
                  defaultSpaceId: params.defaultSpaceId,
                  spaces: [...context.spaces, { id: "space", name: "Space", isPortfolio: false, members: [] }],
                  defaultWalletId: params.defaultWalletId,
                };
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
              // A separate source check, never part of a reading and never
              // handed model output by the endpoint.
              verifyMerchantSources: async (params) => {
                assert.equal(params.complete, undefined);
                merchantCalls.evidence.push({
                  merchants: params.items.map((item) => item.merchant ?? null),
                  modelCalls: models.length,
                });
                events.push("merchant:evidence");
                return params.items.map((item) =>
                  item.merchant
                    ? { approved: true, merchant: item.merchant, evidence: item.merchant }
                    : null
                );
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
                merchantCalls.blocking.push({
                  budgetMs: params.deadlineAt - Date.now(),
                  ownSourceCheck: params.complete === undefined,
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
                  fetchImpl: async (url, init) => {
                    const model = String(url).split("/models/")[1].split(":")[0];
                    const body = JSON.parse(init.body);
                    requests.push(body);
                    models.push(model);
                    const instruction = body.systemInstruction?.parts?.[0]?.text ?? "";
                    // The second reading is told to leave the wording out.
                    const slot = instruction.includes("payload.dispute")
                      ? "confirm"
                      : instruction.includes("Omit description and breakdown")
                      ? "second"
                      : "first";
                    slots.push(slot);
                    if (providerFailure === "timeout")
                      throw new Error(
                        "Analysis timed out: request deadline exceeded",
                      );
                    if (providerFailure === 429)
                      return Response.json(
                        { error: { message: "Resource exhausted" } },
                        { status: 429 },
                      );
                    const result = slot === "confirm"
                      ? confirm ?? {}
                      : typeof reading === "function"
                      ? reading(slot, slots.filter((entry) => entry === slot).length)
                      : reading ?? defaultReading;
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
    models,
    slots,
    loaded,
    logs,
    errors,
    reports,
    events,
    contactUserIds,
    categoryUserIds,
    merchantCalls,
    contextParams,
  };
}

for (const stream of [false, true]) {
  test(`voice handler (${stream ? "SSE" : "JSON"}) needs only Vertex credentials and returns the unchanged public contract`, async () => {
    const { handler, requests, models, loaded } = fixture();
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
    // The recording is read twice in parallel by the fast model at its
    // lowest thinking level; agreement needs no further call.
    assert.deepEqual(models, READERS);
    assert.deepEqual(
      requests.map((request) => request.generationConfig.thinkingConfig),
      [{ thinkingLevel: "MINIMAL" }, { thinkingLevel: "MINIMAL" }],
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
      // Each reading is tried on the fast model, then on the fallback.
      assert.equal(requests.length, 4);
      const attempts = logs
        .map((entry) => entry[1])
        .filter((entry) => entry?.outcome === "provider_error");
      assert.equal(attempts.length, 4);
      for (const model of [READER, FALLBACK]) {
        assert.equal(attempts.filter((entry) => entry.model === model).length, 2);
      }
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
    // Exercise the remaining failure mode: two readers that both classify a
    // destination question as an amount question get it shown. Diagnostics
    // must expose each reader's decision without pretending it is proof of
    // correctness, and without the question.
    const question = {
      decision: "correction",
      question: `Which wallet: ${secret}?`,
      choices: [`First ${secret}`, `Second ${secret}`],
      field: "amount",
      reason: "missing_required",
      asksForDestination: false,
    };
    const { handler, logs, requests, models } = fixture({ reading: question });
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
    assert.deepEqual(result.data.items, []);
    assert.equal(requests.length, 2, "diagnostics must not add model calls");
    assert.deepEqual(models, READERS);
    assert.equal(JSON.stringify(logs).includes(secret), false);
    const events = logs.filter(entry => entry[0] === "[analyze-expense][interactive]").map(entry => entry[1]);
    assert.equal(new Set(events.map(entry => entry.requestId)).size, 1);
    assert.ok(events.every(entry => entry.analysisRevision === "quorum-4"));
    const incoming = events.find(entry => entry.stage === "request");
    assert.equal(incoming.accountIdProvided, true);
    assert.equal(incoming.walletSelected, false);
    assert.equal(incoming.answerCount, 1);
    const context = events.find(entry => entry.stage === "context");
    assert.equal(context.selectedWalletAvailable, true);
    assert.equal(context.selectedSpaceAvailable, true);
    assert.equal(context.personalSpace, true);
    const readings = events.filter(entry => entry.phase === "read");
    assert.deepEqual(readings.map(entry => entry.readingDecision), ["correction", "correction"]);
    assert.deepEqual(
      events.filter(entry => entry.stage === "approval_check").map(entry => [entry.check, entry.outcome, entry.fields]),
      [["reading", "question", ""], ["reading", "question", ""]],
    );
    assert.equal(events.at(-1).correction, true);
    assert.equal(events.at(-1).modelCalls, 2);
  });
}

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

test("two agreeing readers return the unchanged public contract in one round of model calls", async () => {
  const { handler, requests, models, logs } = fixture();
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
  assert.deepEqual(models, READERS, "no serial second call");
  assert.deepEqual(
    requests.map((request) => request.generationConfig.thinkingConfig),
    [{ thinkingLevel: "MINIMAL" }, { thinkingLevel: "MINIMAL" }],
  );
  const complete = logs.map((entry) => entry[1]).find((entry) =>
    entry?.stage === "complete"
  );
  assert.equal(complete.approvalPath, "quorum");
  assert.equal(complete.merchantOutcome, "completed");
  // Where the time went, as numbers only.
  assert.equal(complete.modelCalls, 2);
  for (const stage of ["setupElapsedMs", "contextElapsedMs", "analysisElapsedMs", "merchantElapsedMs", "requestElapsedMs"]) {
    assert.equal(Number.isInteger(complete[stage]) && complete[stage] >= 0, true, stage);
  }
});

test("merchant discovery never delays the verified transaction and completes in the background", async () => {
  const { handler, logs, events, merchantCalls } = fixture({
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

test("internal merchant identity is prefetched during the independent readings", async () => {
  const { handler, events, merchantCalls } = fixture({
      });
  const result = await (await handler(textRequest())).json();
  assert.equal(result.data.items[0].merchant_id, "merchant-1");
  // One read-only lookup, started from the validated proposal and reused.
  assert.equal(merchantCalls.lookups.length, 1);
  // The merchant source check is one separate call for the proposed
  // merchants; it is not part of either reading.
  assert.equal(JSON.stringify(merchantCalls.evidence.map((call) => call.merchants)), '[["小商店"]]');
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
        env: { INTERACTIVE_MERCHANT_DEFERRAL: "off" },
  });
  const result = await (await handler(textRequest())).json();
  assert.equal(result.success, true);
  assert.equal(merchantCalls.blocking.length, 1);
  assert.ok(merchantCalls.blocking[0].budgetMs > 2500);
  assert.ok(merchantCalls.blocking[0].budgetMs <= 3000);
  // The in-request pipeline runs its own source check.
  assert.equal(merchantCalls.blocking[0].ownSourceCheck, true);
  assert.deepEqual(merchantCalls.evidence, []);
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
  const { handler, merchantCalls } = fixture();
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

test("no entry skips its independent reading, however short the input", async () => {
  // A one-word, one-number entry is still read by two models: no code decides
  // from the user's words that an input is too simple to check, and no
  // environment value turns the second reading off.
  for (
    const env of [
      {},
      { INTERACTIVE_SINGLE_PASS: "on" },
      { INTERACTIVE_CROSS_CHECK: "off" },
      { INTERACTIVE_CROSS_CHECK: "" },
    ]
  ) {
    const { handler, models, logs } = fixture({ reading: simpleReply, env });
    const result = await (await handler(simpleRequest())).json();
    assert.equal(result.data.requireCorrection, false);
    assert.deepEqual(models, READERS);
    assert.equal(completeLog(logs).approvalPath, "quorum");
  }
});

// The amount one reading gets wrong. Five digits that no request id, time or
// count in the log holds by chance: with a short number like 500 the search
// below also found the random request id now and then.
const MISREAD_AMOUNT = 73519;

test("approval diagnostics log field names only, never a value from the input", async () => {
  const { handler, logs, models } = fixture({
    reading: (slot, attempt) =>
      slot === "second" && attempt === 1
        ? { ...defaultReading, items: [{ ...defaultReading.items[0], amount: MISREAD_AMOUNT }] }
        : defaultReading,
  });
  const result = await (await handler(textRequest())).json();
  // Both readings are taken again; the saved amount is the one they then
  // share. The slower model is never involved.
  assert.deepEqual(models, [READER, READER, READER, READER]);
  assert.equal(result.data.items[0].amount, 50);
  const check = logs.map((entry) => entry[1]).find((entry) =>
    entry?.stage === "approval_check"
  );
  assert.deepEqual(
    { check: check.check, outcome: check.outcome, fields: check.fields },
    { check: "quorum", outcome: "disagreed", fields: "amount" },
  );
  assert.equal(completeLog(logs).approvalPath, "quorum_second_look");
  assert.equal(completeLog(logs).modelCalls, 4);
  const logged = JSON.stringify(logs);
  for (const secret of ["小商店", String(MISREAD_AMOUNT), "\"amount\":50"]) {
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
  const desktop = fixture();
  const ok = await desktop.handler(textRequest("Bearer test", { captureDefaults: clock }));
  assert.equal(ok.status, 200);
  assert.equal(desktop.contextParams[0].date, "2026-10-04");
  // The mobile field keeps precedence when both are present.
  const both = fixture();
  await both.handler(textRequest("Bearer test", {
    captureContext: { ...clock, date: "2026-10-03" },
    captureDefaults: clock,
  }));
  assert.equal(both.contextParams[0].date, "2026-10-03");
  // It was ignored before, so a malformed value is not a new rejection.
  const malformed = fixture();
  const response = await malformed.handler(
    textRequest("Bearer test", { captureDefaults: { version: 9, date: "yesterday" } }),
  );
  assert.equal(response.status, 200);
  assert.notEqual(malformed.contextParams[0].date, "yesterday");
});

test("a text entry's readers get the source review and no image or verification rules", async () => {
  const { handler, requests } = fixture();
  await handler(textRequest());
  assert.equal(requests.length, 2);
  for (const request of requests) {
    const prompt = request.systemInstruction.parts[0].text;
    assert.ok(prompt.includes("sourceReview"));
    assert.ok(!prompt.includes("During verification"));
    // A text entry carries no image guidance.
    assert.ok(!prompt.includes("For images, inspect the ORIGINAL image"));
    assert.equal(request.generationConfig.responseSchema, undefined);
  }
  // Only the first reader is asked to write the category and wording, and
  // neither is asked for merchant evidence.
  const [first, second] = requests.map((request) => request.systemInstruction.parts[0].text);
  assert.ok(first.includes("Category selection:"));
  assert.ok(!second.includes("Category selection:"));
  assert.ok(second.includes("Omit description and breakdown"));
  assert.ok(!first.includes("merchantSource") && !second.includes("merchantSource"));
  assert.ok(second.length < first.length);
});

// Release QA: an entry that every reader, after its second look, says carries
// something this contract cannot record (here an unknown payment wallet) is
// answered as such, not with the retry-only "couldn't check" failure.
for (const stream of [false, true]) {
  test(`an unrecordable entry (${stream ? "SSE" : "JSON"}) returns AI_INPUT_NOT_RECORDABLE with no items`, async () => {
    const { handler, models } = fixture({
      reading: () => ({
        ...defaultReading,
        sourceReview: { transactionCount: 1, unrepresented: ["토스뱅크 카드로"] },
      }),
    });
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
            text: "小商店 50円 토스뱅크 카드로",
            interactive: { version: 1, answers: [] },
          }),
        },
      ),
    );
    assert.equal(response.status, stream ? 200 : 422);
    const text = await response.text();
    const result = stream
      ? JSON.parse(text.split("event: error\ndata: ")[1].split("\n\n")[0])
      : JSON.parse(text);
    assert.equal(result.success, false);
    assert.equal(result.code, "AI_INPUT_NOT_RECORDABLE");
    assert.equal(result.data, undefined);
    assert.equal(result.items, undefined);
    assert.equal(text.includes("토스뱅크"), false);
    assert.equal(text.includes("event: complete"), false);
    // Two readings, then one second look each; nothing loops.
    assert.deepEqual(models, [READER, READER, READER, READER]);
  });
}

// AI_CLARIFICATION_FAILED is the readings reaching no decision. Its alert
// says why, so the cause can be measured without request logs.
const disputedAmount = (slot) => ({
  ...defaultReading,
  items: [{ ...defaultReading.items[0], amount: slot === "first" ? 50 : 500 }],
});
const disputedRequest = () =>
  new Request("https://example.invalid/analyze-expense", {
    method: "POST",
    headers: {
      Authorization: "Bearer test",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text: "小商店 50円",
      interactive: { version: 1, answers: [] },
    }),
  });

test("readings that still differ on the amount ask the user with both values; nothing is saved", async () => {
  const question = {
    question: "小商店でいくら払いましたか？",
    choices: ["50円", "500円"],
    field: "amount",
    asksForDestination: false,
    reason: "ambiguous_explicit",
    evidence: { source: "text", quote: "50円" },
  };
  const { handler, models, slots, reports } = fixture({
    reading: disputedAmount,
    confirm: question,
  });
  const response = await handler(disputedRequest());
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.data.requireCorrection, true);
  assert.deepEqual(result.data.items, []);
  assert.deepEqual(result.data.correction, {
    question: question.question,
    choices: question.choices,
    allowCustomResponse: true,
  });
  assert.equal(result.data.approvalPath, undefined);
  assert.deepEqual(slots, ["first", "second", "first", "second", "confirm"]);
  assert.deepEqual(models, [READER, READER, READER, READER, READER]);
  assert.equal(reports.length, 0);
});

test("a retryable clarification failure reports which readings and fields kept it undecided", async () => {
  // The question the dispute needs could not be shown (here: none arrived).
  const { handler, models, reports } = fixture({ reading: disputedAmount });
  const response = await handler(disputedRequest());
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "AI_CLARIFICATION_FAILED");
  assert.deepEqual(models, [READER, READER, READER, READER, READER]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].code, "AI_CLARIFICATION_FAILED");
  assert.deepEqual([...reports[0].context.quorumReadings], [
    "first:second_look:reader:ready",
    "second:second_look:reader:ready",
  ]);
  assert.deepEqual([...reports[0].context.quorumDisagreement], ["amount"]);
  const reported = JSON.stringify(reports[0].context);
  assert.equal(reported.includes("50"), false);
  assert.equal(reported.includes("小商店"), false);
});

const PHOTO = { text: undefined, image: { data: "/9j/4AAQSkZJRg==", contentType: "image/jpeg" } };
const VOICE = {
  text: undefined,
  audio: {
    data: Buffer.from("\0\0\0\x18ftypM4A \0\0\0\0M4A isom").toString("base64"),
    contentType: "audio/aac",
  },
};
const analysedItem = async (options, body) => {
  const f = fixture(options);
  const response = await f.handler(textRequest("Bearer test", body));
  assert.equal(response.status, 200, f.errors.join("\n"));
  const { currency, currencyIsFallback } = (await response.json()).data.items[0];
  return [currency, currencyIsFallback];
};
const readingWith = (item) => ({
  ...defaultReading,
  items: [{ ...defaultReading.items[0], ...item }],
});

test("an entry that names no currency gets the saved one before USD, in any language, by text, photo or voice", async () => {
  for (const source of [
    { text: "コーヒー 5" }, { text: "قهوة ٥" }, { text: "кофе 5" }, { text: "कॉफ़ी ५" },
    // A sign several currencies share names none.
    { text: "กาแฟ $5" },
    PHOTO, VOICE,
  ]) {
    const label = JSON.stringify(source).slice(0, 40);
    assert.deepEqual(await analysedItem({ savedCurrency: "MXN" }, source), ["MXN", undefined], label);
    // Nothing is known: USD, and the reply says that nobody chose it.
    assert.deepEqual(await analysedItem({ savedCurrency: null }, source), ["USD", true], label);
  }
});

test("the currency the client names stays ahead of the saved one", async () => {
  const clock = { version: 1, capturedAt: "2026-12-23T08:00:00.000Z", date: "2026-12-23" };
  for (const body of [
    { currency: "EUR" },
    { captureContext: { ...clock, currency: "EUR" } },
    { captureDefaults: { ...clock, currency: "EUR" } },
  ]) {
    assert.deepEqual(await analysedItem({ savedCurrency: "MXN" }, body), ["EUR", undefined]);
    assert.deepEqual(await analysedItem({ savedCurrency: null }, body), ["EUR", undefined]);
  }
  // A code nobody can record is no choice.
  assert.deepEqual(await analysedItem({ savedCurrency: "MXN" }, { currency: "ZZZ" }), ["MXN", undefined]);
  assert.deepEqual(await analysedItem({ savedCurrency: null }, { currency: "ZZZ" }), ["USD", true]);
});

test("USD the entry states, or a wallet's currency, is not reported as a guess", async () => {
  const stated = readingWith({ currency: "USD", explicitFields: ["merchant", "currency"] });
  assert.deepEqual(
    await analysedItem({ savedCurrency: null, reading: stated }, { text: "コーヒー 5米ドル" }),
    ["USD", undefined],
  );
  // A bare "$" does not name USD, whatever the reading says.
  assert.deepEqual(
    await analysedItem({ savedCurrency: null, reading: stated }, { text: "กาแฟ $50" }),
    ["USD", true],
  );
  for (const text of ["кофе 50 USD", "コーヒー US$50"]) {
    assert.deepEqual(await analysedItem({ savedCurrency: null, reading: stated }, { text }), ["USD", undefined], text);
  }
  const wallets = [{ id: "cash", name: "Cash", currency: "USD", spaceId: "personal" }];
  // The wallet the user selected.
  assert.deepEqual(
    await analysedItem({ savedCurrency: null, wallets }, { accountId: "cash" }),
    ["USD", undefined],
  );
  // The wallet the entry names.
  const named = readingWith({ walletId: "cash", explicitFields: ["merchant", "walletId"] });
  assert.deepEqual(
    await analysedItem({ savedCurrency: null, wallets, reading: named }, { text: "нал 5" }),
    ["USD", undefined],
  );
});

test("without a saved currency, Personal wallets that share one currency name it", async () => {
  const wallet = (id, currency, spaceId = "personal") => ({ id, name: id, currency, spaceId });
  const euros = [wallet("a", "EUR"), wallet("b", "EUR"), wallet("c", "THB", "space")];
  for (const source of [{ text: "コーヒー 5" }, { text: "قهوة ٥" }, PHOTO, VOICE]) {
    assert.deepEqual(await analysedItem({ savedCurrency: null, wallets: euros }, source), ["EUR", undefined]);
  }
  // Their own USD wallet is no guess either.
  assert.deepEqual(await analysedItem({ savedCurrency: null, wallets: [wallet("a", "USD")] }), ["USD", undefined]);
  // Several currencies, or only a Space's wallets, name none.
  for (const wallets of [[...euros, wallet("d", "THB")], [wallet("c", "THB", "space")]]) {
    assert.deepEqual(await analysedItem({ savedCurrency: null, wallets }), ["USD", true]);
  }
  // Personal wallets say nothing about an entry for a Space.
  assert.deepEqual(
    await analysedItem(
      { savedCurrency: null, wallets: euros, reading: readingWith({ spaceId: "space" }) },
      { householdId: "space" },
    ),
    ["USD", true],
  );
  // What the user saved or sent stays ahead.
  assert.deepEqual(await analysedItem({ savedCurrency: "MXN", wallets: euros }), ["MXN", undefined]);
  assert.deepEqual(await analysedItem({ savedCurrency: null, wallets: euros }, { currency: "GBP" }), ["GBP", undefined]);
});

test("a saved currency that cannot be read is not taken for none", async () => {
  const f = fixture({ savedCurrency: "unreadable" });
  const response = await f.handler(textRequest());
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "AI_TEMPORARILY_UNAVAILABLE");
  assert.deepEqual(f.models, []);
  // Not needed when the client names one.
  assert.deepEqual(await analysedItem({ savedCurrency: "unreadable" }, { currency: "EUR" }), ["EUR", undefined]);
});
