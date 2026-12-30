import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { supabaseKeysModule } from "./support/supabase-keys-module.mjs";
import ts from "typescript";
import * as aiProcessingChoice from "../supabase/functions/shared/ai-processing-choice.ts";
import { resolveAiResponseLanguage } from "../supabase/functions/shared/ai-response-language.ts";
import { runWithTimeout } from "../supabase/functions/shared/async-timeout.ts";
import { isRetryableGeminiError } from "../supabase/functions/shared/gemini-retry.ts";
import { loadHouseholdMembersWithNames } from "../supabase/functions/shared/bot/household-utils.ts";
import * as edgeErrorRequestScope from "../supabase/functions/shared/edge-error-request-scope.ts";
import {
  parseInteractiveDestinationPolicy,
  parseInteractiveRequest,
  parseInteractiveSource,
} from "../supabase/functions/shared/interactive-transaction-contract.ts";

const source = readFileSync(new URL("../supabase/functions/analyze-expense/index.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness({
  preferredLanguage, preferenceError,
  // What openCategoryResolverSession resolves to: null is "resolver off".
  resolverSession = null,
  // Whether the caller is a member of the requested household.
  member = true,
  // The currency the user saved in their profile, for a PDF import.
  savedCurrency = null,
  // The household's member rows and their public profiles.
  members = [],
  profiles = [],
  // What the user has decided about AI; null: never asked.
  aiChoice = null,
} = {}) {
  let handler;
  const queries = [];
  const contexts = [];
  const analyses = [];
  const errors = [];
  const sessionRequests = [];
  const enriched = [];
  const client = {
    auth: { getUser: async () => ({ data: { user: { id: "actor" } }, error: null }) },
    from: (table) => {
      const query = { table };
      queries.push(query);
      const builder = {
        select: (fields) => { query.fields = fields; return builder; },
        eq: (field, value) => { query[field] = value; return builder; },
        in: (field, values) => { query[field] = values; return builder; },
        order: () => builder,
        limit: () => builder,
        maybeSingle: async () => table === "household_members"
          ? { data: member ? { id: "membership" } : null, error: null }
          : table === "ai_processing_choices"
          ? { data: aiChoice === null ? null : { is_allowed: aiChoice }, error: null }
          : {
            data: { preferred_language: preferredLanguage, preferred_timezone: "Asia/Tokyo" },
            error: preferenceError ?? null,
          },
        // The member list read for household enrichment. As in PostgREST,
        // public.users cannot be embedded from household_members.
        then: (resolve) => resolve(
          table === "household_members" && /\busers\s*\(/.test(query.fields ?? "")
            ? { data: null, error: { code: "PGRST200", message: "no relationship" } }
            : table === "household_members"
            ? { data: members.map((user_id) => ({ user_id })), error: null }
            : table === "users"
            ? { data: profiles.filter((row) => (query.id ?? []).includes(row.id)), error: null }
            : { data: [], error: null },
        ),
      };
      return builder;
    },
  };
  const imports = {
    // Mirrors the module graph of analyze-expense/index.ts. Anything that would
    // reach a model, a secret or the network is a stub.
    "../shared/auth.ts": { authenticateInternalSecret: async () => ({ success: false }) },
    "../shared/async-timeout.ts": { runWithTimeout },
    "../shared/vertex-ai-chat.ts": {
      createVertexGenerativeAI: () => ({}),
      getVertexAiConfigFromEnv: () => ({}),
      prewarmVertexAccessToken: () => {},
    },
    "../shared/cors.ts": { corsHeaders: {}, withCors: (handler) => handler },
    "../shared/ai-processing-choice.ts": aiProcessingChoice,
    "../shared/analyze-core.ts": {},
    "../shared/merchant-regional-selection.ts": { normalizePreferredTimezone: (value) => value },
    "../shared/analyzed-merchant-enrichment.ts": {
      runEnrichedTransactionAnalysis: async (params) => {
        enriched.push(params);
        return { success: true, items: [], language: "en" };
      },
    },
    "../shared/category-resolution.ts": {
      openCategoryResolverSession: async (params) => {
        sessionRequests.push(params);
        if (resolverSession instanceof Error) throw resolverSession;
        return resolverSession;
      },
    },
    "../shared/report-vertex-ai-failure.ts": { reportVertexAiFailure: async () => {} },
    "../shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    // Real: records the verified user in the request scope (none here).
    "../shared/edge-error-request-scope.ts": edgeErrorRequestScope,
    "../shared/gemini-retry.ts": { isRetryableGeminiError },
    "../shared/user-categories.ts": {
      fetchUserCustomCategories: async () => [],
      fetchUserHiddenCategories: async () => [],
      fetchUserCategoryPreferences: async () => [],
      fetchUserCategoryRemaps: async () => [],
      fetchConfirmedCategoryPreferences: async () => [],
      mergeAllowedCategories: () => ({
        expenseCategories: ["groceries"],
        incomeCategories: ["salary"],
        supportedExpenseSet: new Set(["groceries"]),
        supportedIncomeSet: new Set(["salary"]),
        automaticExpenseSet: new Set(["groceries"]),
        automaticIncomeSet: new Set(["salary"]),
      }),
    },
    "../shared/user-preferred-currency.ts": {
      loadUserCurrency: async ({ chosenCurrency }) => ({ currency: chosenCurrency ?? "JPY", isFallback: false }),
      findImportCurrency: async ({ chosenCurrency, userId }) => {
        assert.equal(userId, "actor");
        return chosenCurrency ?? savedCurrency;
      },
    },
    "../shared/interactive-transaction-contract.ts": {
      parseInteractiveDestinationPolicy,
      parseInteractiveRequest,
      parseInteractiveSource,
    },
    "../shared/interactive-transaction-context.ts": {
      // The real loader adds the authorized Space and wallet catalogs.
      loadInteractiveTransactionContext: async ({ supabase: _supabase, catalog: _catalog, ...defaults }) => ({
        ...defaults, spaces: [], wallets: [],
      }),
      loadInteractiveDestinationCatalog: async () => ({ spaces: [], wallets: [] }),
    },
    "../shared/interactive-transaction-analysis.ts": {
      INTERACTIVE_ANALYSIS_REVISION: "test",
      createInteractiveCompletion: () => async () => ({}),
      enrichVerifiedInteractiveItems: async (items) => items,
      interactiveAnalysisFailure: () => ({
        success: false, error: "Analysis failed", code: "SERVER_ERROR", status: 500,
      }),
      runInteractiveTransactionAnalysis: async (params) => {
        analyses.push(params);
        const { context } = params;
        contexts.push(context);
        return { requireCorrection: true, items: [], language: context.language };
      },
    },
    "../shared/merchant-source-verification.ts": {},
    // Read-only internal merchant lookup; nothing is known in these cases.
    "../shared/merchant-analysis.ts": {
      lookupInternalMerchantIdentity: async () => ({ descriptorKey: null, resolution: null }),
    },
    "../shared/currency-validator.ts": { VALID_CURRENCIES: ["JPY", "USD"] },
    // Only read when nobody chose a currency, which these cases never reach.
    "../shared/ocr-currency-resolver.ts": {},
    "../shared/ai-response-language.ts": { resolveAiResponseLanguage },
    "../shared/bot/date-utils.ts": { formatDateInTimeZone: () => "2026-10-08" },
    "../shared/bot/household-utils.ts": { loadHouseholdMembersWithNames },
    "../shared/ai-capture-defaults.ts": {
      parseAiCaptureDefaults: (value) => value ?? null,
      applyAiCaptureDefaults: (body) => body,
    },
  };
  const deno = { serve: (callback) => { handler = callback; }, env: { get: () => "test-config" } };
  runInNewContext(compiled, {
    exports: {}, URL, Request, Response, setTimeout, clearTimeout,
    AbortController, AbortSignal, DOMException, crypto, TextEncoder, ReadableStream,
    console: { log() {}, warn() {}, error: (...values) => errors.push(values.map(String).join(" ")) },
    require: (specifier) => {
      if (specifier.startsWith("https://esm.sh/@supabase/")) return { createClient: () => client };
      if (specifier === "../shared/supabase-keys.ts") return supabaseKeysModule(deno);
      if (specifier in imports) return imports[specifier];
      throw new Error(`Unexpected import ${specifier}`);
    },
    Deno: deno,
  });
  return {
    queries, contexts, analyses, errors, sessionRequests, enriched, client,
    membershipChecks: () => queries.filter((query) => query.table === "household_members" && query.fields === "id"),
    analyze: (body = {}, search = "") => handler(new Request(`https://example.test/analyze-expense${search}`, {
      method: "POST", headers: { Authorization: "Bearer test-session" },
      body: JSON.stringify({ text: "20 dinner / 合計２０ / الإجمالي ٢٠", ...body }),
    })),
    request: (language, body = {}) => handler(new Request("https://example.test/analyze-expense", {
      method: "POST", headers: { Authorization: "Bearer test-session" },
      body: JSON.stringify({ text: "20 dinner / 合計２０ / الإجمالي ٢٠", language, interactive: { version: 1, answers: [] }, ...body }),
    })),
  };
}

for (const [preferredLanguage, requestedLanguage, expected] of [
  ["ja", "en-US", "ja"], ["ur", "ja", "ur"], ["zh_TW", "en", "zh-TW"],
  ["kr", "en", "ko"], [null, "fr-CA", "fr-CA"], [null, undefined, "en"],
]) {
  test(`authenticated analysis resolves ${preferredLanguage ?? "missing preference"} to ${expected}`, async () => {
    const fixture = harness({ preferredLanguage });
    const response = await fixture.request(requestedLanguage);
    assert.equal(response.status, 200, fixture.errors.join("\n"));
    const result = await response.json();
    assert.equal(result.data.language, expected);
    assert.equal(fixture.contexts.length, 1);
    assert.equal(fixture.contexts[0].language, expected);
    assert.equal(fixture.contexts[0].userId, "actor");
    assert.equal(fixture.queries[0].user_id, "actor");
    assert.equal(fixture.queries[0].fields, "preferred_timezone, preferred_language");
  });
}

test("a failed preference read returns a retryable error without calling AI", async () => {
  const fixture = harness({ preferenceError: { message: "database unavailable" } });
  const response = await fixture.request("en");
  // f0ec7752 deliberately made this failure retryable for the client.
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "AI_TEMPORARILY_UNAVAILABLE");
  assert.equal(fixture.contexts.length, 0);
});

test("with AI turned off nothing is analysed, in any form", async () => {
  for (const [body, search] of [[{}, ""], [{}, "?stream=true"], [{ interactive: { version: 1, answers: [] } }, ""]]) {
    const fixture = harness({ aiChoice: false });
    const response = await fixture.analyze(body, search);
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "AI_PROCESSING_OFF");
    assert.deepEqual([fixture.contexts.length, fixture.analyses.length, fixture.enriched.length], [0, 0, 0]);
  }
  // A yes and never having been asked let the user start an analysis.
  assert.equal((await harness({ aiChoice: true }).analyze()).status, 200);
});

test("authenticated camera analysis forwards the original receipt and selected defaults", async () => {
  const fixture = harness({ preferredLanguage: "zh_TW" });
  const image = { data: "cmVjZWlwdA==", contentType: "image/heic" };
  const answers = [{ question: "收據的金額？", answer: "1.234,50 歐元" }];
  const response = await fixture.request("en", {
    text: undefined, image, householdId: "family", accountId: "selected-wallet",
    interactive: { version: 1, answers },
  });
  assert.equal(response.status, 200, fixture.errors.join("\n"));
  assert.deepEqual(fixture.analyses[0].source, { image });
  assert.deepEqual(fixture.analyses[0].request.answers, answers);
  assert.equal(fixture.contexts[0].defaultSpaceId, "family");
  assert.equal(fixture.contexts[0].defaultWalletId, "selected-wallet");
  assert.equal(fixture.contexts[0].language, "zh-TW");
});

test("unsupported camera input is rejected before preference reads or AI calls", async () => {
  const fixture = harness();
  const response = await fixture.request("en", {
    image: { data: "receipt", contentType: "application/pdf" },
  });
  assert.equal(response.status, 400);
  assert.equal(fixture.queries.length, 0);
  assert.equal(fixture.analyses.length, 0);
});

// ── Category resolver: which space a request may read learned data for ──────

const HOUSEHOLD = "22222222-2222-4222-8222-222222222222";
const session = { resolve: async () => assert.fail("not resolved in this harness") };

test("resolver off: analysis runs without a session and with today's reads only", async () => {
  for (const [body, checks] of [
    [{}, 0],
    [{ householdId: HOUSEHOLD }, 1],
    [{ householdId: HOUSEHOLD, isPortfolio: true }, 0],
    [{ householdId: HOUSEHOLD, householdMembers: [{ userId: "actor", userName: "A" }] }, 0],
    // A client cannot switch the resolver on or name a space for it.
    [{ householdId: HOUSEHOLD, isPortfolio: true, categoryResolver: { householdId: HOUSEHOLD }, execution: { categoryResolver: {} } }, 0],
  ]) {
    const fixture = harness();
    const response = await fixture.analyze(body);
    assert.equal(response.status, 200, fixture.errors.join("\n"));
    assert.equal(fixture.sessionRequests.length, 1);
    assert.equal(fixture.sessionRequests[0].userId, "actor");
    assert.equal(fixture.enriched.length, 1);
    assert.equal("categoryResolver" in fixture.enriched[0].execution, false);
    assert.equal(fixture.membershipChecks().length, checks);
  }
});

test("a shared household's members reach the analysis with their names", async () => {
  const fixture = harness({
    members: ["actor", "bob"],
    profiles: [
      { id: "actor", full_name: "Akira Sato", email: "akira@example.com" },
      { id: "bob", full_name: "Bob Tanaka", email: "bob@example.com" },
    ],
  });
  const response = await fixture.analyze({ householdId: HOUSEHOLD });
  assert.equal(response.status, 200, fixture.errors.join("\n"));
  // Compared as JSON: the handler's objects come from the sandbox's realm.
  assert.equal(JSON.stringify(fixture.enriched[0].body.householdMembers), JSON.stringify([
    { userId: "actor", userName: "Akira Sato" },
    { userId: "bob", userName: "Bob Tanaka" },
  ]));
});

for (const [name, body, member, expected, checks] of [
  ["the personal space needs no check", {}, true, null, 0],
  ["a household the caller belongs to is verified", { householdId: HOUSEHOLD }, true, HOUSEHOLD, 1],
  ["a household the caller does not belong to stays unknown", { householdId: HOUSEHOLD }, false, undefined, 1],
  ["a portfolio space is verified too", { householdId: HOUSEHOLD, isPortfolio: true }, true, HOUSEHOLD, 1],
  ["a portfolio space the caller does not belong to stays unknown", { householdId: HOUSEHOLD, isPortfolio: true }, false, undefined, 1],
  ["a client-supplied member list does not verify the space", { householdId: HOUSEHOLD, householdMembers: [{ userId: "actor", userName: "A" }] }, false, undefined, 1],
  ["a malformed household id stays unknown", { householdId: { id: HOUSEHOLD }, isPortfolio: true }, true, undefined, 0],
].concat([
  // Today's member-list read still runs for it; the id is never trusted.
  ["a malformed household id is not verified by the member-list read", { householdId: { id: HOUSEHOLD } }, true, undefined, 1],
])) {
  for (const search of ["", "?stream=true"]) {
    test(`resolver on${search ? " (stream)" : ""}: ${name}`, async () => {
      const fixture = harness({ resolverSession: session, member });
      const response = await fixture.analyze(body, search);
      assert.equal(response.status, 200, fixture.errors.join("\n"));
      await response.text();
      assert.equal(fixture.enriched.length, 1);
      const { categoryResolver } = fixture.enriched[0].execution;
      assert.equal(categoryResolver.session, session);
      assert.equal(categoryResolver.householdId, expected);
      assert.equal(fixture.membershipChecks().length, checks);
      for (const check of fixture.membershipChecks()) {
        assert.equal(check.user_id, "actor");
        if (typeof body.householdId === "string") assert.equal(check.household_id, HOUSEHOLD);
      }
    });
  }
}

test("interactive analysis receives the session only when the resolver is on", async () => {
  const off = harness();
  await off.request("en");
  assert.equal(off.analyses[0].categoryResolver, null);
  const on = harness({ resolverSession: session });
  await on.request("en", { householdId: HOUSEHOLD });
  assert.equal(on.analyses[0].categoryResolver, session);
  // The interactive path verifies each item's Space from its own catalog.
  assert.equal(on.membershipChecks().length, 0);
});

test("a failed rule read is the same retryable category-context error as today", async () => {
  for (const interactive of [true, false]) {
    const fixture = harness({ resolverSession: new Error("rules unavailable") });
    const response = interactive ? await fixture.request("en") : await fixture.analyze();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "CATEGORY_CONTEXT_UNAVAILABLE");
    assert.equal(fixture.enriched.length + fixture.analyses.length, 0);
  }
});

const CAPTURE = { version: 1, capturedAt: "2026-12-16T10:00:00Z", date: "2026-12-16" };
const pdf = [{ filename: "statement.pdf", contentType: "application/pdf", data: "JVBERi0=" }];
for (const search of ["", "?stream=true"]) {
  test(`a PDF import is analysed in the chosen currency, else the saved one, else none, never USD${search}`, async () => {
    for (const [currency, savedCurrency, expected] of [
      ["EUR", "PHP", "EUR"], [undefined, "PHP", "PHP"], [undefined, null, null],
    ]) {
      const fixture = harness({ savedCurrency });
      const response = await fixture.analyze({ text: undefined, attachments: pdf, currency }, search);
      assert.equal(response.status, 200, fixture.errors.join("\n"));
      await response.text();
      assert.equal(fixture.enriched.length, 1);
      const { execution, body } = fixture.enriched[0];
      assert.equal(execution.importCurrency, expected);
      assert.equal(body.currency, expected ?? undefined);
    }
    // By file name too, as the analysis itself decides.
    const named = harness();
    await (await named.analyze({ text: undefined, attachments: [{ ...pdf[0], filename: "STATEMENT.PDF", contentType: "" }] }, search)).text();
    assert.equal(named.enriched[0].execution.importCurrency, null);
  });

  test(`text without a conversation is read in the currency the client names${search}`, async () => {
    const fixture = harness();
    await (await fixture.analyze({ currency: "EUR" }, search)).text();
    assert.equal(fixture.enriched[0].body.currency, "EUR");
  });

  test(`anything but a PDF import keeps its currency${search}`, async () => {
    for (const body of [
      {}, { text: undefined, attachments: [{ filename: "a.csv", contentType: "text/csv", data: "YQ==" }] },
      // Home saves a capture's rows without asking for a missing currency.
      { text: undefined, attachments: pdf, captureContext: CAPTURE }, { text: undefined, attachments: pdf, captureDefaults: CAPTURE },
    ]) {
      const fixture = harness();
      await (await fixture.analyze(body, search)).text();
      assert.equal("importCurrency" in fixture.enriched[0].execution, false);
      assert.equal(fixture.enriched[0].body.currency, "JPY");
    }
  });
}

for (const search of ["", "?stream=true"]) {
  test(`a Home capture that reviews missing currencies has its document read like an import${search}`, async () => {
    const analyze = async (body, savedCurrency) => {
      const fixture = harness({ savedCurrency });
      const response = await fixture.analyze({ text: undefined, attachments: pdf, reviewMissingCurrency: true, ...body }, search);
      assert.equal(response.status, 200, fixture.errors.join("\n"));
      await response.text();
      return fixture.enriched[0].execution.importCurrency;
    };
    const csv = [{ filename: "a.csv", contentType: "text/csv", data: "YQ==" }];
    const xlsx = [{ filename: "a.xlsx", contentType: "application/octet-stream", data: "YQ==" }];
    for (const attachments of [pdf, csv, xlsx]) {
      for (const name of ["captureContext", "captureDefaults"]) {
        assert.equal(await analyze({ attachments, [name]: CAPTURE }, null), null);
        assert.equal(await analyze({ attachments, [name]: CAPTURE }, "PHP"), "PHP");
        assert.equal(await analyze({ attachments, [name]: { ...CAPTURE, currency: "EUR" } }, "PHP"), "EUR");
      }
      // Only a real true.
      assert.equal(await analyze({ attachments, captureContext: CAPTURE, reviewMissingCurrency: "true" }, null), undefined);
    }
    // Text, images and audio have no such rows.
    assert.equal(await analyze({ text: "coffee 5", attachments: undefined, captureContext: CAPTURE }, null), undefined);
  });
}
