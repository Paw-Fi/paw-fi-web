// A phone capture from request to answer on a simulated clock, for the capture
// tests: the real classify-notification-capture and save-wallet-transaction
// with every shared module they import. Each database call, model call and
// request takes the time a test gives it, so a test reads off when the
// transaction was saved, when the phone had its answer and when the push left.
// With only `db` given, elapsed / db is the longest chain of database calls
// that wait for each other.
import { generateKeyPairSync, webcrypto } from "node:crypto";
import { mock } from "node:test";
import {
  describeTrip,
  loadModule,
  scriptedSupabase,
  settle,
  SUPABASE_JS,
} from "./verify-harness.mjs";

export const USER = "11111111-1111-4111-8111-111111111111";
export const WALLET = "22222222-2222-4222-8222-222222222222";
export const HOUSEHOLD = "33333333-3333-4333-8333-333333333333";
export const MERCHANT = "44444444-4444-4444-8444-444444444444";
const INTERNAL_KEY = "timeline-internal-key";
const TICK_MS = 10;

const firebaseKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
  LOGO_DEV_SECRET_KEY: "logo-key",
  FIREBASE_PROJECT_ID: "timeline",
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
    client_email: "push@example.invalid",
    private_key_id: "key",
    private_key: firebaseKey,
  }),
};

const classification = {
  action: "save_transaction",
  eventStatus: "posted",
  transactionType: "expense",
  subtype: "purchase",
  moneyDirection: "out",
  movementScope: "external",
  directionEvidenceRaw: "You paid",
  amount: 12.5,
  amountEvidenceRaw: "€12.50",
  currency: "EUR",
  currencyEvidenceRaw: "€",
  currencySource: "notification_explicit",
  merchant: "Albert",
  merchantEntityType: "organization",
  merchantEvidenceRaw: "Albert",
  completionEvidenceRaw: "You paid",
  transactionEvidenceRaw: "You paid €12.50 at Albert",
  category: "groceries",
  isRecurring: false,
  confidence: 0.98,
  reasonCode: "completed_purchase",
};

/** Which question a model call asks, from the request's own shape. */
function modelQuestion(config, request) {
  const tools = JSON.stringify(config.tools ?? "");
  if (tools.includes("categorize_transactions")) return "category";
  if (tools.includes("choose_merchant_candidate")) return "merchantChoice";
  const schema = JSON.stringify(request.generationConfig?.responseSchema ?? "");
  if (schema.includes("financialVerdict")) return "verify";
  if (schema.includes("verdicts")) return "merchantSource";
  if (schema.includes("eventStatus")) return "classify";
  throw new Error("Unknown model question");
}

function modelAnswer(question, request, options) {
  const text = (value) => ({ text: () => JSON.stringify(value) });
  const call = (name, args) => ({ functionCalls: () => [{ name, args }] });
  switch (question) {
    case "classify":
      return text({ ...classification, ...options.classification });
    case "verify":
      return text({
        financialVerdict: "APPROVE",
        categoryVerdict: "SUPPORTED",
        category: "groceries",
        ...options.verdict,
      });
    case "category":
      return call("categorize_transactions", { categories: ["groceries"] });
    case "merchantSource": {
      const { proposals } = JSON.parse(request.contents[0].parts[0].text);
      return text({
        verdicts: proposals.map((proposal) => ({
          itemIndex: proposal.itemIndex,
          approved: options.merchantApproved !== false,
          evidence: "Albert",
        })),
      });
    }
    case "merchantChoice":
      return call("choose_merchant_candidate", {
        hasConfidentMatch: true,
        selectedDomain: "albert.example",
      });
  }
}

/**
 * options:
 *   db, http, models: { classify, verify, category, merchantSource, ... },
 *     saveRequest (reaching a function over the network): ms
 *   overNetwork: true runs the save as a function of its own, the way the
 *     classifier called it before; the default is its call in the same process
 *   householdId, isPortfolio, wallet: false (the request names no wallet)
 *   background: false runs without EdgeRuntime.waitUntil
 *   intercept(request): replaces the answer of a database call
 *   classification, verdict, merchantApproved: model answers
 */
export async function captureTimeline(options = {}) {
  const events = [];
  const background = [];
  const unscripted = [];
  let realWork = 0;
  const now = () => Date.now();
  const startedAt = { value: 0 };
  const mark = (name, detail) =>
    events.push({ at: now() - startedAt.value, name, ...(detail ? { detail } : {}) });
  const takes = (ms) =>
    ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

  const stored = { expense: null, patches: [] };
  const household = options.householdId ?? null;
  const walletRow = {
    id: WALLET,
    user_id: USER,
    household_id: household,
    currency: "EUR",
    is_archived: false,
  };
  const ok = (data) => ({ data, error: null });
  const answer = (request) => {
    const { kind, name, operation, args, value, single } = request;
    if (kind === "auth") return ok({ user: { id: USER } });
    if (kind === "rpc") {
      switch (name) {
        case "claim_notification_capture_classification_v2":
          return ok({
            status: "claimed",
            eventId: "event",
            processingToken: "token",
            attemptNumber: 1,
          });
        case "claim_wallet_capture_event_v3":
          return ok({ status: "claimed", claimId: "capture-claim" });
        case "finalize_android_wallet_capture_event":
        case "release_android_wallet_capture_event":
        case "release_merchant_search_refresh":
          return ok(null);
        case "resolve_default_account":
          return ok(options.wallet === false ? WALLET : null);
        case "merchant_resolution_descriptor_key":
          return ok(args.p_merchant.toLowerCase());
        case "ensure_pocket_months_for_space_v1":
          return ok(0);
        case "get_pocket_month_for_actor_v1":
          return ok({ envelopes: [{ id: "pocket", spent_cents: 1250 }] });
        case "calculate_pocket_rollover_carry_v2":
          return ok(0);
        case "households_create_expense_with_split_v4":
          break;
      }
      unscripted.push(describeTrip(request));
      return ok(null);
    }
    const row = (data) => ok(single ? data : data == null ? [] : [data]);
    switch (name) {
      case "subscriptions":
        return row({ plan: "lifetime", status: "active" });
      case "ai_processing_choices":
        return row(null);
      case "user_contacts":
        return row({
          id: 1,
          preferred_currency: "EUR",
          preferred_language: "en",
          preferred_timezone: "Europe/Prague",
          wallet_capture_enabled: true,
          financial_month_start_day: 1,
        });
      case "household_members":
        return row(household ? { id: "membership", user_id: USER } : null);
      case "households":
        return row({ name: "Family" });
      case "accounts":
        return row(walletRow);
      case "notification_capture_classifications":
        if (value?.status) mark("classification finalized", value.status);
        return row({ id: "event" });
      case "idempotency_keys":
        return operation === "insert"
          ? row({ id: "request-claim" })
          : row({ id: "request-claim", result: value?.result ?? null });
      case "expenses":
        if (operation === "insert") {
          stored.expense = JSON.parse(JSON.stringify(value));
          return row(stored.expense);
        }
        if (operation === "update") {
          const patch = { value, filters: request.filters };
          stored.patches.push(patch);
          return row({ ...stored.expense, ...value });
        }
        return row(null);
      case "merchant_search_cache":
        return row({ candidates: [{ name: "Albert", domain: "albert.example" }] });
      case "merchants":
        return row({ id: MERCHANT, canonical_name: "Albert", domain: "albert.example" });
      case "devices":
        return ok([{ push_token: "phone", platform: "android" }]);
      case "budgets":
        return row({ id: "budget", total_budget_cents: 100_000, currency: "EUR" });
      case "budget_envelopes":
        return ok([{ id: "pocket", name: "Food", budget_amount_cents: 50_000 }]);
      case "envelope_allocations":
        return ok([]);
      case "envelope_category_links":
        return ok([{ envelope_id: "pocket", category: "groceries" }]);
      case "user_transaction_categories":
      case "user_hidden_transaction_categories":
      case "user_category_remaps":
      case "user_category_preferences":
      case "user_classification_preferences":
      case "merchant_user_overrides":
      case "merchant_aliases":
        return row(null);
    }
    unscripted.push(describeTrip(request));
    return row(null);
  };
  const db = scriptedSupabase(async (request) => {
    const isInsert = request.name === "expenses" && request.operation === "insert";
    mark(describeTrip(request));
    await takes(options.db);
    const result = options.intercept?.(request) ?? answer(request);
    if (isInsert && !result.error) mark("saved");
    return result;
  });

  const modelCalls = [];
  const genAI = {
    getGenerativeModel: (config) => ({
      async generateContent(request) {
        const question = modelQuestion(config, request);
        modelCalls.push(question);
        mark(`model ${question}`);
        await takes(options.models?.[question]);
        return { response: { raw: {}, ...modelAnswer(question, request, options) } };
      },
    }),
  };

  const pushes = [];
  const functions = {};
  const fetchStub = async (input, init = {}) => {
    const url = String(input?.url ?? input);
    const name = url.split("/functions/v1/")[1];
    if (name) {
      mark(`request ${name}`);
      await takes(options.saveRequest);
      return await functions[name](new Request(url, init));
    }
    mark(url.includes("oauth2") ? "push token" : "push sent");
    if (!url.includes("oauth2")) pushes.push(JSON.parse(init.body).message);
    await takes(options.http);
    return new Response(JSON.stringify({ access_token: "access" }), { status: 200 });
  };
  // Work on the thread pool is not on the simulated clock: it is waited for.
  const subtle = new Proxy(webcrypto.subtle, {
    get: (target, method) =>
      typeof target[method] !== "function"
        ? target[method]
        : (...args) => {
            realWork += 1;
            return target[method](...args).finally(() => (realWork -= 1));
          },
  });
  const load = (path) =>
    loadModule(path, {
      stubs: {
        [SUPABASE_JS]: { createClient: db.createClient },
        "https://deno.land/std@0.224.0/encoding/base64.ts": {},
        "shared/vertex-ai-chat.ts": {
          createVertexGenerativeAI: () => genAI,
          getVertexAiConfigFromEnv: () => ({}),
          prewarmVertexAccessToken: () => mark("model token"),
        },
        ...(options.overNetwork
          ? { "shared/direct-functions.ts": { directFunctionFetch: () => fetchStub } }
          : {}),
      },
      env,
      globals: {
        fetch: fetchStub,
        crypto: {
          // Always the same: the wording of a push follows from its expense.
          randomUUID: () => "99999999-9999-4999-8999-999999999999",
          getRandomValues: (array) => webcrypto.getRandomValues(array),
          subtle,
        },
        ...(options.background === false
          ? {}
          : { EdgeRuntime: { waitUntil: (task) => background.push(task) } }),
      },
    });

  const save = await load("save-wallet-transaction/index.ts");
  functions["save-wallet-transaction"] = save.handler;
  const classify = await load("classify-notification-capture/index.ts");

  /** Runs one request until its answer and everything after it are done. */
  async function run(handler, body, headers) {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 9, 21, 12) });
    try {
      startedAt.value = now();
      const until = async (promise) => {
        let done = false;
        const settled = promise.then(
          (value) => ({ value }),
          (error) => ({ error }),
        );
        settled.then(() => (done = true));
        for (let step = 0; !done; step += 1) {
          if (step > 20_000) throw new Error("The capture never settled");
          do await settle(3);
          while (realWork > 0);
          if (!done) mock.timers.tick(TICK_MS);
        }
        const result = await settled;
        if (result.error) throw result.error;
        return result.value;
      };
      const response = await until(
        handler(
          new Request("https://example.invalid/function", {
            method: "POST",
            body: JSON.stringify(body),
            headers: { "Content-Type": "application/json", ...headers },
          }),
        ),
      );
      mark("answered");
      const status = response.status;
      const payload = await response.json();
      await until(Promise.allSettled(background));
      const at = (name) => events.find((event) => event.name === name)?.at ?? null;
      return {
        status,
        body: payload,
        /** Simulated ms from the request to each milestone. */
        ms: { saved: at("saved"), answered: at("answered"), pushed: at("push sent") },
        events,
        requests: db.requests,
        modelCalls,
        pushes,
        expense: stored.expense,
        patches: stored.patches,
        unscripted,
        backgroundTasks: background.length,
        logText: () => `${classify.logText()}\n${save.logText()}`,
      };
    } finally {
      mock.timers.reset();
    }
  }

  const destination = {
    ...(options.wallet === false ? {} : { accountId: WALLET }),
    ...(household ? { householdId: household, isPortfolio: options.isPortfolio === true } : {}),
  };
  return {
    /** A bank notification of the phone (Android listener, iOS automation). */
    notification: (overrides = {}) =>
      run(
        classify.handler,
        {
          captureSource: "android_notification_listener",
          idempotencyKey: "timeline-event",
          clientCreatedAt: "2026-10-21T12:00:00Z",
          ...destination,
          notification: {
            packageName: "com.bank.example",
            sourceAppLabel: "Example Bank",
            title: "Card payment",
            text: "You paid €12.50 at Albert",
          },
          ...overrides,
        },
        { Authorization: "Bearer session-token" },
      ),
    /** An Apple Pay payment, which the iPhone sends straight to the save. */
    applePay: (overrides = {}) =>
      run(
        save.handler,
        {
          captureSource: "ios_wallet_shortcut",
          idempotencyKey: "timeline-apple-pay",
          clientCreatedAt: "2026-10-21T12:00:00Z",
          ...destination,
          transaction: {
            merchantName: "Albert",
            amount: 12.5,
            currency: "EUR",
            date: "2026-10-21",
          },
          ...overrides,
        },
        { Authorization: "Bearer session-token" },
      ),
  };
}
