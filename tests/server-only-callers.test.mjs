// Functions that a scheduled job, the database, a bot, the import worker or
// another function calls are deployed without the gateway's JWT check: the new
// Supabase secret keys are not JWTs, so the gateway would refuse those callers.
// Each of these functions therefore has to refuse everyone else itself, before
// it reads or writes anything. These run the real handlers and the real caller
// checks (shared/auth.ts, shared/notification-delivery.ts).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { describeTrip, loadModule, scriptedSupabase } from "./verify-harness.mjs";

const INTERNAL_KEY = "synthetic-internal-key";
const SECRET_KEY = "sb_secret_synthetic-server-key";
const PUBLISHABLE_KEY = "sb_publishable_synthetic-app-key";
const VICTIM = "11111111-1111-4111-8111-111111111111";
// Unsigned, but shaped like a session or a legacy service key. Without the
// gateway check nothing has verified its signature.
const forgedJwt = (claims) =>
  `${Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")}.${
    Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2lnbmF0dXJl`;

const strangers = [
  ["no credentials", {}],
  ["the app's public key, as Mobile and Desktop send it signed out", { apikey: PUBLISHABLE_KEY }],
  ["the app's public key, as the website sends it signed out",
    { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${PUBLISHABLE_KEY}` }],
  ["a forged session token", { apikey: PUBLISHABLE_KEY,
    Authorization: `Bearer ${forgedJwt({ sub: VICTIM, role: "authenticated", exp: 4102444800 })}` }],
  ["a forged service token", { Authorization: `Bearer ${forgedJwt({ role: "service_role", exp: 4102444800 })}` }],
  ["a wrong internal key", { "X-Moneko-Internal-Key": `${INTERNAL_KEY}x`, "X-Internal-Service-Secret": `${INTERNAL_KEY}x` }],
  ["the old service key itself, wherever a caller can put it", {
    Authorization: "Bearer invalid-legacy-service-role-key", apikey: "invalid-legacy-service-role-key",
    "X-Moneko-Internal-Key": "invalid-legacy-service-role-key", "X-Internal-Service-Secret": "invalid-legacy-service-role-key",
  }],
];

const OTHER = "22222222-2222-4222-8222-222222222222";
// A request each function would act on if the caller were allowed. Several
// functions validate the body first, so each gets a well-formed one.
const commonBody = {
  userId: VICTIM, id: VICTIM, expenseId: VICTIM, accountId: VICTIM, recurringId: VICTIM,
  scheduledOccurrenceDate: "2026-12-01", date: "2026-12-01", language: "en", name: "Wallet", currency: "EUR",
};
const bodies = {
  "analyze-expense": { message: "coffee 3 eur" },
  "confirm-recurring-occurrence": { paidDate: "2026-12-01", amount: 12.5 },
  "create-wallet-transfer": { fromAccountId: VICTIM, toAccountId: OTHER, amountCents: 100 },
  "recurring-lifecycle": { operation: "stop" },
  "recurring-read": { operation: "listSeries" },
  "save-expense": { amount: 12.5, category: "groceries", description: "coffee" },
  "save-income": { amount: 12.5, category: "salary", description: "pay" },
  "save-transactions-batch": {
    transactions: [{ type: "expense", amount: 12.5, currency: "EUR", date: "2026-12-01", category: "groceries", description: "coffee" }],
  },
  "save-wallet-transaction": {
    captureSource: "ios_wallet_shortcut",
    transaction: { amount: 12.5, currency: "EUR", merchant: "Cafe", note: "Cafe", type: "expense", date: "2026-12-01" },
  },
  "wallets-overview": { selectedCurrency: "EUR", currentMonthStart: "2026-12-01", currentMonthEnd: "2026-12-31" },
  "year-review": { action: "read", year: 2026 },
  "year-review-worker": { action: "send", year: 2026 },
};

// name: who may call it. "internal" = the internal key only; "user or internal"
// = a signed-in user or the internal key; "server key" = the server's secret
// key in `apikey`, as the database's jobs and triggers send it; "user" = a
// signed-in user only.
const functions = {
  // Scheduled jobs and database functions.
  "households-process-invite-reminders": "internal",
  "reset-financial-storage-cleanup": "internal",
  "plaid-user-offboarding-cleanup": "internal",
  "stripe-user-offboarding-cleanup": "internal",
  "edge-error-digest": "internal",
  "bank-sync-processor": "internal",
  "plaid-maintenance": "internal",
  "merchant-resolution-worker": "internal",
  "year-review-worker": "internal",
  "households-send-push-notification": "server key",
  "households-process-notifications": "server key",
  "expense-daily-nudges": "server key",
  "pockets-month-review-notifications": "server key",
  "send-email": "server key",
  "subscription-founder-followup": "server key",
  "process-subscription-followup-emails": "server key",
  "households-send-nudge": "user or server key",
  // The import worker.
  "file-import-maintenance": "internal",
  "analyze-expense": "user or internal",
  // The WhatsApp and Telegram assistants and the notification capture.
  "confirm-recurring-occurrence": "user or internal",
  "create-wallet-transfer": "user or internal",
  "delete-expense": "user or internal",
  "delete-recurring-template": "user or internal",
  "list-recurring-occurrences": "user or internal",
  "list-wallets": "user or internal",
  "recurring-lifecycle": "user or internal",
  "recurring-read": "user or internal",
  "save-expense": "user or internal",
  "save-income": "user or internal",
  "save-transactions-batch": "user or internal",
  "save-wallet": "user or internal",
  "save-wallet-transaction": "user or internal",
  "skip-recurring-occurrence": "user or internal",
  "unconfirm-recurring-occurrence": "user or internal",
  "update-expense": "user or internal",
  "update-preferred-language": "user or internal",
  "update-recurring-occurrence": "user or internal",
  "update-wallet": "user or internal",
  "wallets-overview": "user or internal",
  // Bank sync, called by bank-sync-processor.
  "plaid-sync-transactions": "user or internal",
  "plaid-webhook": "internal",
  // Already without the gateway check: the apps call it with a session.
  "sort-bank-payments": "user",
  "update-transactions-batch": "user",
  "year-review": "user",
};

// What the caller a function is made for sends.
const internalKeyHeaders = { "X-Moneko-Internal-Key": INTERNAL_KEY, "X-Internal-Service-Secret": INTERNAL_KEY };
const acceptedHeaders = (name, callers) =>
  // The follow-up email job sends the server key in the internal header.
  name === "process-subscription-followup-emails"
    ? { "X-Moneko-Internal-Key": SECRET_KEY }
    : callers.endsWith("server key")
      ? { apikey: SECRET_KEY }
      : callers.endsWith("internal")
        ? internalKeyHeaders
        : null;

/**
 * The real function with a scripted database. `legacyKeys` are the values of
 * the two legacy key variables; by default they hold nothing usable.
 */
async function loadFunction(name, backend, legacyKeys = {}) {
  const captured = {};
  const supabase = scriptedSupabase((request) => backend(request, supabase));
  const stubs = {};
  const external = (specifier) =>
    specifier.includes("supabase-js")
      ? { createClient: supabase.createClient }
      : specifier.includes("/http/server")
        ? { serve: (handler) => { captured.handler = handler; } }
        : {};
  for (;;) {
    try {
      const loaded = await loadModule(`${name}/index.ts`, {
        env: {
          SUPABASE_URL: "https://example.invalid",
          SUPABASE_SECRET_KEYS: JSON.stringify({ default: SECRET_KEY }),
          SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: PUBLISHABLE_KEY }),
          SUPABASE_SERVICE_ROLE_KEY: legacyKeys.service ?? "invalid-legacy-service-role-key",
          SUPABASE_ANON_KEY: legacyKeys.anon ?? "invalid-legacy-anon-key",
          INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
          MONEKO_INTERNAL_API_KEY: INTERNAL_KEY,
          SECRET_SUPABASE_SERVICE_ROLE_API_KEY: SECRET_KEY,
          GEMINI_API_KEY: "synthetic-model-key",
        },
        stubs: { "shared/edge-error-alert.ts": {}, ...stubs },
        main: true,
      });
      return { handler: loaded.handler ?? captured.handler, supabase };
    } catch (error) {
      const specifier = /^Import that must be stubbed: (.+)$/.exec(error.message)?.[1];
      if (!specifier || specifier in stubs) throw error;
      stubs[specifier] = external(specifier);
    }
  }
}

async function load(name) {
  const state = { callerChecked: false };
  const { handler, supabase } = await loadFunction(name, (request, supabase) => {
    // Auth knows none of the tokens above.
    if (request.kind === "auth") return { data: { user: null }, error: { message: "invalid JWT" } };
    // A request made with the caller's own token: the database verifies that
    // token itself and answers a forged one with an error.
    if (isCallerScoped(supabase, request)) return { data: null, error: { message: "JWSError JWSInvalidSignature", code: "PGRST301" } };
    // After the caller check anything may follow; the scripted database just fails.
    if (state.callerChecked) return { data: null, error: { message: "scripted database" } };
    throw new Error(`Read or write before the caller was checked: ${describeTrip(request)}`);
  });
  return { handler, supabase, state };
}

/** Made by a client that carries the caller's own Authorization header, not the server's key. */
function isCallerScoped(supabase, request) {
  const client = supabase.clients.find((entry) => entry.headers === request.headers);
  const authorization = request.headers?.Authorization;
  return Boolean(authorization) && client?.key !== SECRET_KEY &&
    strangers.some(([, headers]) => headers.Authorization === authorization);
}

const send = (handler, name, headers) => handler(new Request("https://example.invalid/function", {
  method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify({ ...commonBody, ...bodies[name] }),
}));

for (const [name, callers] of Object.entries(functions)) {
  const allowed = {
    internal: "the internal key", "user or internal": "a signed-in user or the internal key",
    "server key": "the server's key", "user or server key": "a signed-in user or the server's key", user: "a signed-in user",
  }[callers];
  assert(allowed, `${name}: unknown kind of caller "${callers}"`);
  test(`${name} refuses every caller except ${allowed}`, async () => {
    const { handler, supabase, state } = await load(name);
    assert.equal(typeof handler, "function", "the function registers a handler");
    for (const [who, headers] of strangers) {
      const response = await send(handler, name, headers);
      assert(response.status === 401 || response.status === 403, `${who}: got ${response.status} ${await response.clone().text()}`);
    }
    // Nothing is read or written with the server's key for a refused caller.
    // (analyze-expense starts reads with the caller's own token while Auth
    // checks it; the database refuses those for a forged token.)
    const touched = supabase.requests
      .filter((request) => request.kind !== "auth" && !isCallerScoped(supabase, request)).map(describeTrip);
    assert.deepEqual(touched, []);
    if (name !== "analyze-expense") {
      assert.deepEqual(supabase.requests.filter((request) => request.kind !== "auth").map(describeTrip), []);
    }

    // The same request from the caller the function is made for gets past
    // the caller check.
    const accepted = acceptedHeaders(name, callers);
    if (!accepted) return;
    state.callerChecked = true;
    let status;
    try {
      status = (await send(handler, name, accepted)).status;
    } catch {
      status = 500; // The scripted database failed after the check.
    }
    if (callers === "internal" || name !== "analyze-expense") {
      assert(status !== 401 && status !== 403, `${allowed} was refused: ${status}`);
    }
  });
}

test("a forged token leaves nothing behind in analyze-expense for the user it names", async () => {
  const genuine = `Bearer ${forgedJwt({ sub: VICTIM, role: "authenticated", exp: 4102444800, real: true })}`;
  const forged = strangers.find(([who]) => who === "a forged session token")[1];
  const hintReads = [];
  const { handler } = await loadFunction("analyze-expense", (request) => {
    const authorization = request.headers?.Authorization;
    if (request.kind === "auth") {
      return authorization === genuine
        ? { data: { user: { id: VICTIM } }, error: null }
        : { data: { user: null }, error: { message: "invalid JWT" } };
    }
    const isHintRead = request.name === "user_category_preferences" &&
      request.filters.some(([method, value]) => method === "limit" && value === 60);
    if (isHintRead) hintReads.push(authorization === genuine ? "genuine" : "forged");
    // The database refuses a token it cannot verify.
    if (authorization === forged.Authorization) return { data: null, error: { message: "JWSError JWSInvalidSignature" } };
    return { data: [], error: null };
  }, { service: SECRET_KEY, anon: PUBLISHABLE_KEY });
  const analyze = (headers) => handler(new Request("https://example.invalid/analyze-expense", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ message: "coffee 3 eur" }),
  })).catch(() => null); // Past the caller check the scripted model is missing.

  const refused = await analyze(forged);
  assert.equal(refused.status, 401);
  assert.deepEqual(hintReads, ["forged"], "the early read ran with the forged token and failed");

  // The user's own request, moments later on the same worker, reads their
  // preferences again instead of finding an empty answer kept from the forgery.
  await analyze({ apikey: PUBLISHABLE_KEY, Authorization: genuine });
  assert.deepEqual(hintReads, ["forged", "genuine"]);
});

// The import worker (moneko-mobile/server/file_import) asks analyze-expense to
// read a PDF statement for the owner of a job it holds a lease on.
const JOB = "33333333-3333-4333-8333-333333333333";
const LEASE = "44444444-4444-4444-8444-444444444444";
const workerRequest = (headers) => new Request("https://example.invalid/analyze-expense", {
  method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify({
    userId: VICTIM, date: "2026-12-01", language: "en", currency: "EUR", typeHint: "mixed",
    fileImportJobId: JOB, fileImportLease: LEASE,
    attachments: [{ filename: "statement.pdf", contentType: "application/pdf", data: Buffer.from("%PDF-1.4").toString("base64") }],
  }),
});

test("the import worker needs no session for analyze-expense, only the internal key and its lease", async () => {
  const { handler, supabase } = await loadFunction("analyze-expense", (request) =>
    request.name === "file_import_jobs"
      ? { data: { user_id: VICTIM }, error: null }
      : { data: null, error: { message: "scripted database" } },
  { service: SECRET_KEY, anon: PUBLISHABLE_KEY });

  // What the worker sends: the secret key as apikey and the internal key. No
  // Authorization header, because a secret key is not a session.
  const response = await handler(workerRequest({ apikey: SECRET_KEY, "X-Moneko-Internal-Key": INTERNAL_KEY }))
    .catch(() => null); // Past the lease check the scripted model is missing.
  assert(response?.status !== 401 && response?.status !== 403, `the worker was refused: ${response?.status}`);

  const [lookup] = supabase.requests;
  assert.equal(lookup.name, "file_import_jobs", "the first thing read is the worker's lease on the job");
  assert.deepEqual(lookup.filters.filter(([method]) => method === "eq").slice(0, 2), [["eq", "id", JOB], ["eq", "lease", LEASE]]);
  const client = supabase.clients.find((entry) => entry.headers === lookup.headers);
  assert.equal(client.key, SECRET_KEY);
  assert.equal(lookup.headers.Authorization, undefined);
});

test("an import job request without the internal key is refused before anything is read", async () => {
  const { handler, supabase } = await load("analyze-expense");
  for (const [who, headers] of strangers) {
    const response = await handler(workerRequest(headers));
    assert(response.status === 401 || response.status === 403, `${who}: got ${response.status} ${await response.clone().text()}`);
  }
  // Not even with the caller's own token: a job request has no caller to read for.
  assert.deepEqual(supabase.requests.filter((request) => request.kind !== "auth").map(describeTrip), []);
});


// The gateway setting of every function, as supabase/config.toml states it.
// The local stack applies it, and the release script deploys with the same list.
function gatewayCheckSettings() {
  const settings = {};
  let name = null;
  for (const line of readFileSync(new URL("../supabase/config.toml", import.meta.url), "utf8").split("\n")) {
    const text = line.trim();
    if (text.startsWith("[")) {
      name = text.startsWith("[functions.") && text.endsWith("]") ? text.slice("[functions.".length, -1) : null;
    } else if (name && text.split("=", 1)[0].trim() === "verify_jwt") {
      settings[name] = text.split("=")[1].trim();
    }
  }
  return settings;
}

test("every function that Moneko's own servers call runs without the gateway's JWT check", () => {
  // Their callers send the internal key and no session. With the check on,
  // the gateway refuses them before the function runs.
  const settings = gatewayCheckSettings();
  for (const name of Object.keys(functions)) {
    assert.equal(settings[name], "false", `${name} needs verify_jwt = false in supabase/config.toml`);
  }
});

// What an app or the website calls before anyone is signed in (the list of
// the keys audit, K-11). With the publishable key Mobile and Desktop send no
// Authorization header at all then, and the website sends the key itself as
// Bearer: the gateway's check would refuse both.
const beforeLogin = [
  "verify-payment", // the page or deep link a checkout returns to
  "email-import-sender-verify", // the link in the verification email
  "email-import-review-inspect", "email-import-review-submit", // the review link
  "year-review-unsubscribe", // the unsubscribe link in the yearly email
  "households-validate-invite", // an invitation opened before signing up
  "validate-referral-code", // the public referral page
  "currency-rates", // Mobile's preview
];

test("every function an app calls before login runs without the gateway's JWT check", () => {
  const settings = gatewayCheckSettings();
  for (const name of beforeLogin) {
    assert.equal(settings[name], "false", `${name} needs verify_jwt = false in supabase/config.toml`);
  }
});

test("currency-rates gives a signed-out app the stored rates and reads nothing about the caller", async () => {
  const snapshot = {
    base_currency: "USD", rates: { EUR: 0.9, JPY: 150 }, source: "synthetic",
    source_updated_at: new Date().toISOString(), fetched_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const { handler, supabase } = await loadFunction("currency-rates", () => ({ data: snapshot, error: null }));
  for (const [who, headers] of strangers.slice(0, 3)) {
    const response = await handler(new Request("https://example.invalid/function", { method: "POST", headers }));
    assert.equal(response.status, 200, who);
    assert.deepEqual((await response.json()).rates, snapshot.rates, who);
  }
  // One read of the stored rates per request, with the server's key; Auth is never asked.
  assert.deepEqual(supabase.requests.map(describeTrip), Array(3).fill("select currency_rate_snapshots"));
});

test("only functions that exist are listed without the gateway's JWT check", () => {
  for (const [name, value] of Object.entries(gatewayCheckSettings())) {
    assert(value === "true" || value === "false", `${name}: ${value}`);
    assert(existsSync(new URL(`../supabase/functions/${name}/index.ts`, import.meta.url)), `${name} is not a function in this repository`);
  }
});

// Called by another company's servers. Each checks the sender's signature or
// secret itself (Apple's signed payload, Svix, Stripe, Telegram, Twilio) and
// has its own tests.
const signedByTheSender = [
  "app-store-notifications", "resend-inbound-webhook", "stripe-webhook", "telegram-ai-bot", "twilio-whatsapp-ai-bot",
];
// Open to everyone on purpose: it starts a checkout for an email address.
const openToEveryone = ["create-checkout-session-by-email"];

test("every function without the gateway's JWT check is one of the kinds above", () => {
  // A function added to config.toml with verify_jwt = false has to be put in
  // one of these lists, and in the first one it gets the refusal test.
  const known = new Set([...Object.keys(functions), ...beforeLogin, ...signedByTheSender, ...openToEveryone]);
  const settings = gatewayCheckSettings();
  assert.deepEqual(Object.keys(settings).filter((name) => settings[name] === "false" && !known.has(name)), []);
});

