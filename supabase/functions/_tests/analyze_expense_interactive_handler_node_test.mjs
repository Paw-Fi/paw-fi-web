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
  failValidationLogging = false,
} = {}) {
  let handler;
  const requests = [];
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
    auth: { getUser: async () => ({ data: { user: { id: "user" } } }) },
    from(table) {
      assert.equal(table, "user_contacts");
      const query = {
        select: () => query,
        eq: () => query,
        order: () => query,
        limit: () => query,
        maybeSingle: async () => {
          reads.add("locale");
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
    fetchUserCustomCategories: async () => {
      reads.add("categories");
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
          log: (...args) => {
            logs.push(args);
            if (failValidationLogging && args[1]?.stage === "validation_failed") {
              throw new Error("Log sink unavailable");
            }
          },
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
            return { loadInteractiveTransactionContext: async () => context };
          if (specifier.endsWith("merchant-source-verification.ts"))
            return {
              enrichSourceVerifiedMerchantItems: async (params) => {
                const result = await params.complete([], params.signal);
                assert.equal(result.verdicts[0].evidence, "小商店");
                assert.ok(params.deadlineAt <= Date.now() + 3000);
                return params.items;
              },
            };
          if (specifier.endsWith("vertex-ai-chat.ts"))
            return {
              getVertexAiConfigFromEnv: () => ({}),
              createVertexGenerativeAI: (options) =>
                createVertexGenerativeAI({
                  ...options,
                  project: "test",
                  location: "global",
                  accessToken: "test",
                  fetchImpl: async (_url, init) => {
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
  return { handler, requests, loaded, logs, errors };
}

for (const stream of [false, true]) {
  test(`voice handler (${stream ? "SSE" : "JSON"}) needs only Vertex credentials and returns the unchanged public contract`, async () => {
    const { handler, requests, loaded, logs } = fixture();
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
    assert.equal(
      logs.some(([, entry]) => entry?.stage === "validation_failed"),
      false,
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
    assert.equal(JSON.stringify(logs).includes(secret), false);
    const events = logs.filter(entry => entry[0] === "[analyze-expense][interactive]").map(entry => entry[1]);
    assert.equal(new Set(events.map(entry => entry.requestId)).size, 1);
    assert.ok(events.every(entry => entry.analysisRevision === "clarification-review-4"));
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

for (const stream of [false, true]) {
  const transport = stream ? "SSE with a failing log sink" : "JSON";
  test("validation failures log safe rule details for both passes over " + transport, async () => {
    const privateText = "customer-transaction-text";
    const privateField = "model-key-with-a-wallet-name";
    const proposedItem = {
      type: "expense",
      amount: 1.234,
      category: "customer-defined-category",
      explicitFields: [],
      [privateField]: "model-value-with-a-wallet-id",
    };
    const failedPass = [
      { decision: "ready", items: [proposedItem] },
      { question: "Amount for " + privateText + "?", choices: ["1.23", "1.24"] },
      { decision: "retry", asksForDestination: false },
    ];
    const { handler, requests, logs, errors } = fixture({
      modelReplies: [...failedPass, ...failedPass],
      failValidationLogging: stream,
    });
    const response = await handler(
      new Request(
        "https://example.invalid/analyze-expense" + (stream ? "?stream=true" : ""),
        {
          method: "POST",
          headers: {
            Authorization: "Bearer test",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            text: privateText,
            interactive: { version: 1, answers: [] },
          }),
        },
      ),
    );
    assert.equal(response.status, stream ? 200 : 503);
    const text = await response.text();
    const result = stream
      ? JSON.parse(text.split("event: error\ndata: ")[1].split("\n\n")[0])
      : JSON.parse(text);
    assert.equal(result.success, false);
    assert.equal(result.code, "AI_CLARIFICATION_FAILED");
    assert.equal(result.data, undefined);
    assert.equal(text.includes("event: complete"), false);
    assert.equal(requests.length, 6);
    const clarifierPayload = JSON.parse(requests[1].contents[0].parts[0].text);
    assert.equal(clarifierPayload.issues[0].field, privateField);
    assert.equal(
      clarifierPayload.issues[1].reason,
      "Amount exceeds supported minor-unit precision",
    );

    const validationLogs = logs
      .filter(([name, entry]) =>
        name === "[analyze-expense][interactive]" &&
        entry?.stage === "validation_failed"
      )
      .map(([, entry]) => JSON.parse(JSON.stringify(entry)));
    const terminal = errors.find(([name]) => name.includes("analysis failed"))[1];
    assert.deepEqual(
      validationLogs,
      [1, 2].map((analysisAttempt) => ({
        requestId: terminal.requestId,
        analysisRevision: "clarification-review-4",
        source: "text",
        stage: "validation_failed",
        analysisAttempt,
        issueCount: 3,
        issues: [
          {
            itemIndex: 0,
            field: "unknown",
            reason: "Unsupported instruction must be clarified, not discarded",
          },
          {
            itemIndex: 0,
            field: "amount",
            reason: "Amount exceeds supported minor-unit precision",
          },
          {
            itemIndex: 0,
            field: "category",
            reason: "Category must be an allowed category for this transaction type",
          },
        ],
      })),
    );
  });
}
