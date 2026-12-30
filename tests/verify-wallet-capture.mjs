// Wallet capture (save-wallet-transaction) for the verification tests: the
// real handler and every shared module it imports, the real authentication
// code, a scripted database and a scripted model. See verify-harness.mjs.
import {
  describeTrip,
  filterValue,
  loadModule,
  scriptedModel,
  scriptedSupabase,
  SUPABASE_JS,
} from "./verify-harness.mjs";

export const USER = "11111111-1111-4111-8111-111111111111";
export const OTHER_USER = "99999999-9999-4999-8999-999999999999";
export const HOUSEHOLD = "33333333-3333-4333-8333-333333333333";
export const INTERNAL_KEY = "verify-internal-key";
export const sessionHeaders = { Authorization: "Bearer session-token" };
export const internalHeaders = { "X-Moneko-Internal-Key": INTERNAL_KEY };

/** Rows that satisfy every eq / is / in filter of a request. */
export function matching(rows, request) {
  return (rows ?? []).filter((row) =>
    request.filters.every(([method, column, value]) => {
      if (method === "eq") return row[column] === value;
      if (method === "is") return (row[column] ?? null) === value;
      if (method === "in") return value.includes(row[column]);
      return true;
    }),
  );
}

/** A model call that classifies categories (the tool the classifier declares). */
export const isCategoryCall = (call) =>
  JSON.stringify(call.config?.tools ?? "").includes("categorize_transactions");

/**
 * options:
 *   env                 extra environment (CATEGORY_RESOLVER_MODE, ...)
 *   model               (body) => [category]; default answers "groceries"
 *   usage               provider usage metadata for each model call
 *   intercept           (request) => result | promise | undefined; runs first
 *   customCategories, hiddenCategories, remaps, remembered,
 *   preferences, choices, memberships, flag
 */
export async function walletCapture(options = {}) {
  const inserts = [];
  const unscripted = [];
  const table = (request, rows) => {
    const found = matching(rows, request);
    return { data: request.single ? (found[0] ?? null) : found, error: null };
  };
  const db = scriptedSupabase((request) => {
    const intercepted = options.intercept?.(request);
    if (intercepted !== undefined) return intercepted;
    const { kind, name, operation } = request;
    if (kind === "auth")
      return request.token === "session-token"
        ? { data: { user: { id: USER } }, error: null }
        : { data: { user: null }, error: { message: "invalid token" } };
    if (kind === "rpc") {
      if (name === "claim_wallet_capture_event_v3")
        return { data: { status: "claimed", claimId: "capture-claim" }, error: null };
      if (name === "is_feature_enabled")
        return { data: options.flag?.(request.args) ?? false, error: null };
      if (name === "match_user_category_choices")
        return {
          data: (options.choices ?? []).filter(
            (row) =>
              row.user_id === request.args.p_user_id &&
              (row.household_id ?? null) === request.args.p_household_id &&
              row.transaction_type === request.args.p_transaction_type,
          ),
          error: null,
        };
      if (
        name === "resolve_default_account" ||
        name === "finalize_android_wallet_capture_event" ||
        name === "release_android_wallet_capture_event"
      )
        return { data: null, error: null };
      unscripted.push(describeTrip(request));
      return { data: null, error: null };
    }
    if (name === "subscriptions")
      return { data: { plan: "lifetime", status: "active" }, error: null };
    if (name === "ai_processing_choices") return { data: null, error: null };
    if (name === "user_contacts" && operation === "select")
      return {
        data: { id: "contact-1", preferred_currency: "MYR", preferred_timezone: "Asia/Kuala_Lumpur" },
        error: null,
      };
    if (name === "idempotency_keys") {
      if (operation === "insert") return { data: { id: "request-claim" }, error: null };
      return { data: { id: "request-claim", result: request.value?.result ?? null }, error: null };
    }
    if (name === "user_transaction_categories" && operation === "select")
      return { data: options.customCategories ?? [], error: null };
    if (name === "user_hidden_transaction_categories" && operation === "select")
      return { data: options.hiddenCategories ?? [], error: null };
    if (name === "user_category_remaps" && operation === "select")
      return table(request, options.remaps);
    if (name === "user_category_preferences" && operation === "select")
      return table(request, options.remembered);
    if (name === "user_classification_preferences" && operation === "select")
      return table(request, options.preferences);
    if (name === "household_members" && operation === "select") {
      const members = matching(options.memberships, request);
      return {
        data: request.single ? (members[0] ? { id: "membership" } : null) : members,
        error: null,
      };
    }
    if (name === "expenses" && operation === "insert") {
      const row = JSON.parse(JSON.stringify(request.value));
      inserts.push(row);
      return { data: { id: "saved-expense", ...row }, error: null };
    }
    unscripted.push(describeTrip(request));
    if (operation === "select") return { data: request.single ? null : [], error: null };
    return { data: request.single ? { id: "row" } : [], error: null };
  });
  const model = scriptedModel(options.model ?? (() => ["groceries"]), options.usage);
  const loaded = await loadModule("save-wallet-transaction/index.ts", {
    stubs: {
      [SUPABASE_JS]: { createClient: db.createClient },
      "https://deno.land/std@0.224.0/encoding/base64.ts": {},
      "shared/vertex-ai-chat.ts": {
        createVertexGenerativeAI: () => model.genAI,
        getVertexAiConfigFromEnv: () => ({}),
      },
    },
    env: {
      SUPABASE_URL: "https://example.invalid",
      SUPABASE_SERVICE_ROLE_KEY: "test-key",
      INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
      ...options.env,
    },
  });
  const capture = (overrides = {}, headers = sessionHeaders) =>
    loaded.send(
      {
        captureSource: "ios_wallet_shortcut",
        idempotencyKey: "verify-capture",
        clientCreatedAt: "2026-10-21T12:00:00Z",
        suppressNotification: true,
        ...overrides,
        transaction: {
          merchantName: "佐藤商店",
          note: "牛乳と卵",
          amount: 12.99,
          currency: "MYR",
          date: "2026-10-21",
          ...overrides.transaction,
        },
      },
      headers,
    );
  return {
    ...loaded,
    db,
    model,
    inserts,
    unscripted,
    capture,
    /** A capture relayed by the internal service on behalf of USER. */
    internalCapture: (overrides = {}) =>
      capture(
        { captureSource: "android_notification_listener", userId: USER, ...overrides },
        internalHeaders,
      ),
    /** Round trips to the database, in order, from catalogue load to insert. */
    categoryTrips() {
      const trips = db.requests.map(describeTrip);
      const start = trips.indexOf("rpc claim_wallet_capture_event_v3") + 1;
      const end = trips.indexOf("insert expenses");
      return trips.slice(start, end === -1 ? undefined : end);
    },
    categoryModelCalls: () => model.calls.filter(isCategoryCall),
    otherModelCalls: () => model.calls.filter((call) => !isCategoryCall(call)),
    filterValue,
  };
}
