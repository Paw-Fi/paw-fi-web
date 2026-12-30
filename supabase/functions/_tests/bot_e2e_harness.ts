/// <reference lib="deno.ns" />

// Shared harness for running the real bot webhook handlers end to end.
// Only the network edge is faked: Telegram, Twilio, Supabase REST/auth/
// functions, Google auth and the Vertex model endpoints. Everything between
// the incoming webhook and the outgoing message is production code.

import { BOT_FUNCTIONS } from "../shared/bot/bot-functions.ts";
import { isWriteMutationToolName } from "../shared/bot/mutation-claim-guard.ts";

// The functions the bots call are scripted here as well (`Scenario`): their
// requests go to the faked network edge instead of the real handlers.
for (const name of Object.keys(BOT_FUNCTIONS)) {
  BOT_FUNCTIONS[name] = () =>
    Promise.resolve({ handler: (request) => fetch(request) });
}

export type Json = Record<string, unknown>;

export interface ModelTurn {
  // An undeclared plain-text reply.
  text?: string;
  // A structured reply: the model's reply_to_user call.
  reply?: { kind: string; text: string };
  calls?: Array<{ name: string; args: Json }>;
  status?: number;
}

// One scripted answer of the reply verifier. The last entry repeats.
export interface VerifierTurn {
  action?: boolean;
  record?: boolean;
  consistent?: boolean;
  status?: number;
}

export interface SaveReply {
  status: number;
  body: Json;
}

export interface Scenario {
  model: ModelTurn[];
  verifier: VerifierTurn[];
  // One reply, or one per call in order (the last repeats).
  saveExpense?: SaveReply | SaveReply[];
  // The persistence function's own behaviour: a key it has already stored
  // returns that row again instead of creating another.
  saveDeduplicatesByKey?: boolean;
  // Replies of other backend functions, by function name. A list is used in
  // order and its last entry repeats.
  functions?: Record<string, SaveReply | SaveReply[]>;
  // Rows returned for a table read through the REST interface.
  tables?: Record<string, Json[]>;
  // The idempotency_keys table cannot be written or read: for every key, or
  // only for the claims of individual operations.
  idempotencyUnavailable?: boolean | "operations";
  // Keys the save function has stored. Share one set between two runs to
  // simulate the same message being processed again by a fresh process.
  savedKeys?: Set<string>;
  saveBatch?: SaveReply;
  // Rows of the idempotency_keys table. Share one map between two runs to
  // model a webhook that is delivered twice.
  idempotency?: Map<string, Json>;
  // The user's preferred language (defaults to Spanish).
  language?: string;
  // The user's saved currency (defaults to EUR); null for none.
  preferredCurrency?: string | null;
  // Earlier messages of the conversation, oldest first.
  history?: Array<{ role: "user" | "assistant"; content: string }>;
  expenses?: Json[];
  spaces?: Array<{ household_id: string; name: string; is_portfolio: boolean }>;
  spaceLookupFails?: boolean;
  financeFails?: boolean;
  denySession?: boolean;
  spacePageSize?: number;
  // The chat's account context read (get_whatsapp_context /
  // get_telegram_context) fails, or succeeds without a linked account.
  contextLookup?: "fails" | "missing";
  // Tables whose REST reads fail.
  failingReads?: string[];
  // The chat session's stored state (chat_sessions.system_prompt).
  sessionState?: Json;
  // Transactions the bot may read one at a time by id, to check that a
  // selected transaction still exists. Any other transaction read fails.
  transactionsById?: Json[];
  // Rows a search for a described transaction finds, newest first.
  searchedTransactions?: Json[];
  // Tables whose writes are recorded (`Outcome.rowWrites`) and answered with
  // the stored row, and whose scripted rows are read under `eq` filters.
  storedTables?: string[];
}

export interface Outcome {
  telegramMessages: string[];
  telegramPhotos: string[];
  whatsappMessages: string[];
  // Content SIDs of the WhatsApp templates sent.
  whatsappTemplates: string[];
  saveCalls: Json[];
  batchCalls: Json[];
  financeCalls: Json[];
  spaceQueries: string[];
  assistantRows: Json[];
  modelPrompts: string[];
  advertisedTools: string[][];
  verifierPrompts: string[];
  // The function-calling mode sent with each model request.
  toolModes: string[];
  // Calls to the functions scripted in `Scenario.functions`.
  functionCalls: Array<{ name: string; body: Json }>;
  // Transaction analysis requests to the model: their text parts and the
  // MIME types of their inline attachments.
  analysisRequests: Array<{ texts: string[]; inlineMimeTypes: string[] }>;
  // Each state the turn wrote to its chat session, in order.
  sessionWrites: Json[];
  // Writes to `Scenario.storedTables`, in order. `where` holds the `eq`
  // filters of the request.
  rowWrites: Array<{
    table: string;
    method: string;
    row: Json;
    where: Record<string, string>;
  }>;
  unusedModelTurns: number;
}

export type WebhookHandler = (req: Request) => Response | Promise<Response>;

export const USER_ID = "674a78c1-0000-4000-8000-000000000001";
export const CONTACT_ID = "aaaaaaaa-0000-4000-8000-000000000002";
export const SESSION_ID = "bbbbbbbb-0000-4000-8000-000000000003";
export const SAVED_ID = "cccccccc-0000-4000-8000-000000000004";
export const WEBHOOK_SECRET = "test-webhook-secret";

export const SAVED_ROW = {
  id: SAVED_ID,
  user_id: USER_ID,
  amount_cents: 145,
  currency: "EUR",
  date: "2026-11-17",
  merchant: "Baluard",
  raw_text: "Baluard",
  category: "groceries",
  is_recurring: false,
};

export const SAVE_ARGS = {
  type: "expense",
  amount: 1.45,
  currency: "EUR",
  category: "groceries",
  date: "2026-11-17",
  merchant: "Baluard",
  description: "Baluard",
};

export const OLDER_EXPENSE_ROW = {
  id: "dddddddd-0000-4000-8000-000000000005",
  type: "expense",
  date: "2026-06-16",
  category: "groceries",
  raw_text: "Baluard",
  amount_cents: 145,
  spending_multiplier: 1,
  currency: "EUR",
  household_id: null,
};

const json = (data: unknown, status = 200) =>
  new Response(data === undefined ? null : JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

let serviceAccount: Promise<string> | null = null;

// A throwaway key generated in memory so the real Google token signing runs.
function testServiceAccount(): Promise<string> {
  serviceAccount ??= (async () => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const pkcs8 = new Uint8Array(
      await crypto.subtle.exportKey("pkcs8", pair.privateKey),
    );
    const base64 = btoa(String.fromCharCode(...pkcs8));
    return JSON.stringify({
      client_email: "test@moneko-test.iam.gserviceaccount.com",
      project_id: "moneko-test",
      private_key: `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----\n`,
    });
  })();
  return serviceAccount;
}

// Imports a function entry point and captures the handler it registers.
// A scripted change covers the whole request unless the script says
// otherwise (request_coverage: null scripts a model that left it out).
function withDefaultCoverage(call: { name: string; args: Json }) {
  return isWriteMutationToolName(call.name) &&
      !("request_coverage" in call.args)
    ? { ...call, args: { ...call.args, request_coverage: "complete" } }
    : call;
}

export async function loadWebhookHandler(
  modulePath: string,
): Promise<WebhookHandler> {
  const originalServe = Deno.serve;
  const captured: { handler: WebhookHandler | null } = { handler: null };
  Deno.serve = ((callback: WebhookHandler) => {
    captured.handler = callback;
  }) as unknown as typeof Deno.serve;
  try {
    await import(modulePath);
  } finally {
    Deno.serve = originalServe;
  }
  if (!captured.handler) throw new Error(`${modulePath} did not register`);
  return captured.handler;
}

const CONTEXT_ROW = {
  contact_id: CONTACT_ID,
  user_id: USER_ID,
  verified: true,
  preferred_currency: "EUR",
  preferred_language: "es",
  preferred_timezone: "Europe/Madrid",
  subscription_plan: "plus",
  subscription_status: "active",
  subscription_current_period_end: new Date(
    Date.now() + 86_400_000 * 30,
  ).toISOString(),
  households: [],
  spaces: [],
  chat_session_id: SESSION_ID,
};

export async function withBotBackend(
  scenario: Scenario,
  run: () => Promise<void>,
): Promise<Outcome> {
  const outcome: Outcome = {
    telegramMessages: [],
    telegramPhotos: [],
    whatsappMessages: [],
    whatsappTemplates: [],
    saveCalls: [],
    batchCalls: [],
    financeCalls: [],
    spaceQueries: [],
    assistantRows: [],
    modelPrompts: [],
    advertisedTools: [],
    verifierPrompts: [],
    toolModes: [],
    functionCalls: [],
    analysisRequests: [],
    sessionWrites: [],
    rowWrites: [],
    unusedModelTurns: 0,
  };
  const modelQueue = [...scenario.model];
  const verifierQueue = [...scenario.verifier];
  const saveQueue = Array.isArray(scenario.saveExpense)
    ? [...scenario.saveExpense]
    : scenario.saveExpense
    ? [scenario.saveExpense]
    : [];
  const storedKeys = scenario.savedKeys ?? new Set<string>();
  const language = scenario.language ?? "es";
  const preferredCurrency = scenario.preferredCurrency === undefined
    ? "EUR"
    : scenario.preferredCurrency;

  const env: Record<string, string> = {
    TELEGRAM_BOT_TOKEN: "test-telegram-token",
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TWILIO_ACCOUNT_SID: "ACtest",
    TWILIO_AUTH_TOKEN: "test-twilio-token",
    TWILIO_SKIP_SIGNATURE: "true",
    SUPABASE_URL: "https://supabase.test.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-only-service-key",
    SUPABASE_ANON_KEY: "test-only-anon-key",
    SECRET_SUPABASE_SERVICE_ROLE_API_KEY: "test-only-internal-key",
    GEMINI_API_KEY: "test-only-gemini-key",
    GOOGLE_CLOUD_SERVICE_ACCOUNT: await testServiceAccount(),
    GOOGLE_CLOUD_PROJECT: "moneko-test",
    GOOGLE_CLOUD_LOCATION: "global",
  };
  const unset = ["BOT_REPLY_GROUNDING_MODE", "WHATSAPP_DEBUG"];
  const names = [...Object.keys(env), ...unset];
  const priorEnv = names.map((name) => Deno.env.get(name));
  for (const [name, value] of Object.entries(env)) Deno.env.set(name, value);
  for (const name of unset) Deno.env.delete(name);

  const restRows: Record<string, () => Json[]> = {
    subscriptions: () => [
      {
        plan: "plus",
        status: "active",
        current_period_end: CONTEXT_ROW.subscription_current_period_end,
      },
    ],
    user_contacts: () => [
      {
        id: CONTACT_ID,
        preferred_currency: preferredCurrency,
        preferred_language: language,
        preferred_timezone: "Europe/Madrid",
        preferred_space_id: null,
      },
    ],
    chat_messages: () => (scenario.history ?? []) as unknown as Json[],
    chat_sessions: () =>
      scenario.denySession
        ? []
        : [{
          id: SESSION_ID,
          user_id: USER_ID,
          system_prompt: scenario.sessionState ?? null,
        }],
    expenses: () => scenario.expenses ?? [],
  };

  const fakeFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : String(input));
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers ?? request?.headers);
    const rawBody =
      init?.body != null
        ? String(init.body)
        : request
          ? await request.text()
          : "";
    const body: Json = (() => {
      try {
        return rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return {};
      }
    })();

    if (url.hostname === "api.telegram.org") {
      // A sent attachment: four bytes of a JPEG.
      if (url.pathname.endsWith("/getFile")) {
        return json({
          ok: true,
          result: {
            file_id: url.searchParams.get("file_id"),
            file_path: "photos/receipt.jpg",
            file_size: 4,
          },
        });
      }
      if (url.pathname.startsWith("/file/bot")) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          headers: { "Content-Type": "image/jpeg" },
        });
      }
      if (url.pathname.endsWith("/sendMessage")) {
        outcome.telegramMessages.push(String(body.text ?? ""));
      }
      if (url.pathname.endsWith("/sendPhoto")) {
        outcome.telegramPhotos.push(String(body.caption ?? ""));
      }
      return json({ ok: true, result: {} });
    }
    if (url.hostname === "api.twilio.com") {
      if (method === "GET") {
        return json({ date_created: "Tue, 08 Dec 2026 00:00:00 +0000" });
      }
      const posted = new URLSearchParams(rawBody);
      const contentSid = posted.get("ContentSid");
      if (contentSid) outcome.whatsappTemplates.push(contentSid);
      outcome.whatsappMessages.push(posted.get("Body") ?? "");
      return json({ sid: "SMtest" }, 201);
    }
    if (url.hostname === "messaging.twilio.com") return json({});
    if (url.hostname === "oauth2.googleapis.com") {
      return json({ access_token: "test-access-token", expires_in: 3600 });
    }
    if (url.hostname === "aiplatform.googleapis.com") {
      const system = String(
        (body.systemInstruction as { parts?: Array<{ text?: string }> })
          ?.parts?.[0]?.text ?? "",
      );
      const contents = (body.contents ?? []) as Array<{
        parts?: Array<{ text?: string }>;
      }>;
      const lastText = String(
        contents[contents.length - 1]?.parts?.[0]?.text ?? "",
      );
      if (system.includes("independent fact-checker")) {
        outcome.verifierPrompts.push(lastText);
        const turn =
          verifierQueue.length > 1 ? verifierQueue.shift()! : verifierQueue[0];
        if (!turn || turn.status) {
          return json(
            { error: { message: "unavailable" } },
            turn?.status ?? 503,
          );
        }
        return json({
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    text: JSON.stringify({
                      asserts_completed_action: turn.action === true,
                      asserts_stored_record_state: turn.record === true,
                      consistent_with_evidence: turn.consistent !== false,
                      exposes_internal_details: false,
                    }),
                  },
                ],
              },
            },
          ],
        });
      }
      if (system.includes("You are Moneko")) {
        outcome.modelPrompts.push(lastText);
        outcome.toolModes.push(
          String(
            (body.toolConfig as {
              functionCallingConfig?: { mode?: string };
            })?.functionCallingConfig?.mode ?? "",
          ),
        );
        const tools = Array.isArray(body.tools) ? body.tools : [];
        outcome.advertisedTools.push(
          tools.flatMap((t) =>
            (t.functionDeclarations || []).map((d: Json) => String(d.name)),
          ),
        );
        const turn = modelQueue.shift();
        if (!turn) return json({ error: { message: "script exhausted" } }, 500);
        if (turn.status) {
          return json({ error: { message: "unavailable" } }, turn.status);
        }
        return json({
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  ...(turn.calls ?? []).map((call) => ({
                    functionCall: withDefaultCoverage(call),
                  })),
                  ...(turn.reply
                    ? [{
                      functionCall: {
                        name: "reply_to_user",
                        args: turn.reply,
                      },
                    }]
                    : []),
                  ...(turn.calls?.length || turn.reply
                    ? []
                    : [{ text: turn.text ?? "" }]),
                ],
              },
            },
          ],
        });
      }
      const parts = contents.flatMap((content) =>
        (content.parts ?? []) as Array<{
          text?: string;
          inlineData?: { mimeType?: string };
        }>
      );
      outcome.analysisRequests.push({
        texts: parts.flatMap((part) => part.text ? [part.text] : []),
        inlineMimeTypes: parts.flatMap((part) =>
          part.inlineData ? [String(part.inlineData.mimeType ?? "")] : []
        ),
      });
      // Analysis and optional helpers (merchant enrichment) are unavailable.
      return json({ error: { message: "not available in this test" } }, 503);
    }
    if (url.hostname === "supabase.test.invalid") {
      if (url.pathname === "/functions/v1/save-expense") {
        outcome.saveCalls.push(body);
        const key = typeof body.idempotencyKey === "string"
          ? body.idempotencyKey
          : "";
        if (scenario.saveDeduplicatesByKey && key && storedKeys.has(key)) {
          return json({ success: true, data: SAVED_ROW, duplicate: true });
        }
        const reply = (saveQueue.length > 1 ? saveQueue.shift() : saveQueue[0]) ??
          { status: 200, body: { success: true, data: SAVED_ROW } };
        if (key && reply.status === 200 && reply.body.success === true) {
          storedKeys.add(key);
        }
        return json(reply.body, reply.status);
      }
      if (url.pathname === "/functions/v1/save-transactions-batch") {
        outcome.batchCalls.push(body);
        const reply = scenario.saveBatch ?? {
          status: 200,
          body: { success: true, results: [], summary: {} },
        };
        return json(reply.body, reply.status);
      }
      const scripted = url.pathname.startsWith("/functions/v1/")
        ? scenario.functions?.[url.pathname.slice("/functions/v1/".length)]
        : undefined;
      if (scripted) {
        const name = url.pathname.slice("/functions/v1/".length);
        outcome.functionCalls.push({ name, body });
        const replies = Array.isArray(scripted) ? scripted : [scripted];
        const used = outcome.functionCalls.filter((call) => call.name === name)
          .length;
        const reply = replies[Math.min(used, replies.length) - 1];
        return json(reply.body, reply.status);
      }
      if (
        url.pathname === "/rest/v1/idempotency_keys" &&
        (scenario.idempotencyUnavailable === true ||
          (scenario.idempotencyUnavailable === "operations" &&
            String(body.key ?? url.searchParams.get("key") ?? "").includes(
              "bot:",
            )))
      ) {
        return json({ code: "57014", message: "statement timeout" }, 500);
      }
      if (url.pathname === "/auth/v1/user") {
        return json({
          id: USER_ID,
          aud: "authenticated",
          role: "authenticated",
          email: "user@example.com",
        });
      }
      if (url.pathname === "/rest/v1/rpc/read_chat_finance_v1") {
        outcome.financeCalls.push(body);
        if (body.p_actor !== USER_ID || scenario.financeFails) {
          return json({ message: "unavailable" }, 403);
        }
        if (body.p_read === "spaces") {
          return json({
            spaces: (scenario.spaces ?? []).map((s) => ({
              ...s,
              id: s.household_id,
            })),
          });
        }
        if (body.p_read === "summary") {
          return json({
            expense_total_cents: 100100,
            income_total_cents: 0,
            categories: [{ category: "food", amount_cents: 100100 }],
          });
        }
        if (body.p_read === "projections") {
          return json({
            count: 1,
            items: [
              {
                id: "upcoming",
                recurring_id: "rent",
                date: "2026-11-30",
                type: "expense",
                category: "housing",
                amount_cents: 50000,
                currency: "EUR",
              },
            ],
          });
        }
        if (body.p_read === "pockets") {
          return json({
            total_budget_cents: 15000,
            pockets: [{ name: "Food", remaining_cents: 3700 }],
          });
        }
        if (body.p_read === "transactions") {
          return json({
            items: (scenario.expenses ?? [])
              .filter((row) => row.household_id === body.p_space)
              .map((row) => ({ created_at: "2026-06-16T00:00:00Z", ...row })),
            has_more: false,
            next_cursor: null,
          });
        }
        return json({ message: "unexpected financial read" }, 400);
      }
      if (
        scenario.contextLookup &&
        (url.pathname === "/rest/v1/rpc/get_whatsapp_context" ||
          url.pathname === "/rest/v1/rpc/get_telegram_context")
      ) {
        return scenario.contextLookup === "fails"
          ? json({ code: "57014", message: "statement timeout" }, 500)
          : json(null);
      }
      if (url.pathname.startsWith("/rest/v1/rpc/")) {
        return json({
          ...CONTEXT_ROW,
          // As the database function does, which hides that none is saved.
          preferred_currency: preferredCurrency ?? "USD",
          preferred_language: language,
          households: scenario.spaces ?? [],
          spaces: scenario.spaces ?? [],
        });
      }
      if (
        url.pathname === "/rest/v1/idempotency_keys" && scenario.idempotency
      ) {
        const store = scenario.idempotency;
        const filter = (name: string) =>
          (url.searchParams.get(name) ?? "").replace(/^eq\./, "");
        if (method === "POST") {
          const key = String(body.key ?? "");
          if (store.has(key)) {
            return json({ code: "23505", message: "duplicate key" }, 409);
          }
          store.set(key, body);
          return json([], 201);
        }
        const key = filter("key");
        const row = store.get(key);
        if (method === "GET") {
          const wantsObject = (headers.get("Accept") ?? "").includes(
            "vnd.pgrst.object",
          );
          if (!wantsObject) return json(row ? [row] : []);
          return row
            ? json(row)
            : json({ code: "PGRST116", message: "0 rows" }, 406);
        }
        if (method === "PATCH") {
          const required = filter("result->>status");
          const current = String((row?.result as Json | undefined)?.status ?? "");
          if (!row || (required && required !== current)) return json([]);
          store.set(key, { ...row, ...body });
          return json([{ key }]);
        }
        if (method === "DELETE") {
          store.delete(key);
          return json(undefined, 204);
        }
      }
      if (url.pathname.startsWith("/rest/v1/")) {
        const table = url.pathname.slice("/rest/v1/".length);
        const isStored = scenario.storedTables?.includes(table) === true;
        const where = Object.fromEntries(
          [...url.searchParams]
            .filter(([, value]) => value.startsWith("eq."))
            .map(([column, value]) => [column, value.slice(3)]),
        );
        if (isStored && method !== "GET") {
          outcome.rowWrites.push({ table, method, row: body, where });
          return method === "DELETE"
            ? json(undefined, 204)
            : json({ id: where.id ?? `new-${table}`, ...body });
        }
        if (method === "GET" && scenario.failingReads?.includes(table)) {
          return json({ code: "XX000", message: "read failed" }, 500);
        }
        if (method === "GET") {
          if (
            table === "household_members" &&
            url.searchParams.get("select")?.includes("households!inner")
          ) {
            outcome.spaceQueries.push(url.search);
            if (scenario.spaceLookupFails) {
              return json({ code: "XX000", message: "lookup failed" }, 500);
            }
            const after = url.searchParams.get("household_id")?.slice(3);
            const remaining = (scenario.spaces ?? []).filter(
              (row) => !after || row.household_id > after,
            );
            const page = remaining.slice(
              0,
              scenario.spacePageSize ?? remaining.length,
            );
            const rows = page.map(({ household_id, name, is_portfolio }) => ({
              household_id,
              space: { name, is_portfolio },
            }));
            const response = json(rows);
            response.headers.set("Content-Range", `*/${remaining.length}`);
            return response;
          }
          const byId = url.searchParams.get("id");
          if (
            table === "expenses" && scenario.transactionsById &&
            byId?.startsWith("eq.")
          ) {
            const row = scenario.transactionsById.find((item) =>
              item.id === byId.slice(3)
            );
            const wantsObject = (headers.get("Accept") ?? "").includes(
              "vnd.pgrst.object",
            );
            if (!wantsObject) return json(row ? [row] : []);
            return row
              ? json(row)
              : json({ code: "PGRST116", message: "0 rows" }, 406);
          }
          if (
            table === "expenses" && scenario.searchedTransactions &&
            url.searchParams.getAll("or").some((or) => or.includes(".ilike."))
          ) {
            return json(scenario.searchedTransactions);
          }
          if (table === "expenses") {
            throw new Error("Financial lookup bypassed the scoped reader");
          }
          const memberId = table === "household_members"
            ? url.searchParams.get("user_id")
            : null;
          const rows = (scenario.tables?.[table] ?? restRows[table]?.() ?? [])
            .filter((row) =>
              !memberId?.startsWith("eq.") || row.user_id === undefined ||
              row.user_id === memberId.slice(3)
            )
            .filter((row) =>
              !isStored ||
              Object.entries(where).every(([column, value]) =>
                row[column] === undefined || String(row[column]) === value
              )
            );
          const wantsObject = (headers.get("Accept") ?? "").includes(
            "vnd.pgrst.object",
          );
          if (!wantsObject) return json(rows);
          return rows.length
            ? json(rows[0])
            : json({ code: "PGRST116", message: "0 rows" }, 406);
        }
        if (method === "PATCH" && table === "chat_sessions") {
          outcome.sessionWrites.push(body);
        }
        if (
          method === "POST" &&
          table === "chat_messages" &&
          Array.isArray(body)
        ) {
          outcome.assistantRows.push(
            ...body.filter((row) => row.role === "assistant"),
          );
        }
        if (
          method === "POST" &&
          table === "chat_messages" &&
          body.role === "assistant"
        ) {
          outcome.assistantRows.push(body);
        }
        return json(
          method === "POST" ? [] : undefined,
          method === "POST" ? 201 : 204,
        );
      }
      return json({});
    }
    return json({ error: "unexpected host in test" }, 404);
  };

  const originalFetch = globalThis.fetch;
  const runtime = globalThis as unknown as { EdgeRuntime?: unknown };
  const priorRuntime = runtime.EdgeRuntime;
  const background: Promise<unknown>[] = [];
  runtime.EdgeRuntime = {
    waitUntil: (task: Promise<unknown>) => {
      background.push(task);
    },
  };
  globalThis.fetch = fakeFetch as typeof fetch;
  try {
    await run();
    for (let index = 0; index < background.length; index++) {
      await background[index];
    }
  } finally {
    globalThis.fetch = originalFetch;
    runtime.EdgeRuntime = priorRuntime;
    names.forEach((name, index) => {
      const prior = priorEnv[index];
      if (prior === undefined) Deno.env.delete(name);
      else Deno.env.set(name, prior);
    });
  }
  outcome.unusedModelTurns = modelQueue.length;
  return outcome;
}

export function groundingOf(row: Json | undefined): Json {
  return ((row?.metadata as Json | undefined)?.grounding ?? {}) as Json;
}

export function operationsOf(row: Json | undefined): string[] {
  return ((groundingOf(row).operations ?? []) as Json[]).map(
    (item) => `${item.tool}:${item.outcome}`,
  );
}

// Handlers start timers and background work that outlive the request.
export const e2e = (name: string, fn: () => Promise<void>) =>
  Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

export const postedTotalReply =
  "El gasto registrado es de 1.001 €. El pago previsto de 500 € se muestra aparte.";
export function totalReadScenario(
  web = false,
): Scenario & { userText: string } {
  const args = {
    start_date: "2026-11-01",
    end_date: "2026-11-30",
    space_scope: "personal",
    currency: "EUR",
  };
  return {
    userText: "¿Cuánto gasté en noviembre en mi cuenta personal?",
    model: [
      {
        calls: [
          {
            name: web ? "read_finances" : "financial_insight",
            args: web ? { ...args, view: "summary" } : args,
          },
        ],
      },
      { text: postedTotalReply },
    ],
    verifier: [{ record: true }],
  };
}
