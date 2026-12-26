/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

import {
  type EdgeErrorRecord,
  hashEdgeErrorUser,
  setEdgeErrorTransportForTests,
} from "../shared/edge-error-alert.ts";
import {
  loadWebhookHandler,
  USER_ID as BOT_USER_ID,
  WEBHOOK_SECRET,
  withBotBackend,
} from "./bot_e2e_harness.ts";
import {
  currentEdgeErrorScope,
  runInEdgeErrorScope,
} from "../shared/edge-error-request-scope.ts";

// Coverage of the request-scoped affected user (see
// edge_error_request_scope_test.ts): functions that verify the session
// themselves record the user too, and every function runs its handler inside
// a request scope, so its reports carry the request's metadata and user.

const USER_A = "00000000-0000-4000-8000-0000000000a1";
const REVIEW_OWNER = "00000000-0000-4000-8000-0000000000d4";
const REVIEW_ID = "00000000-0000-4000-8000-0000000000e5";

type Handler = (req: Request) => Promise<Response>;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

async function captured(run: () => Promise<void>) {
  const records: EdgeErrorRecord[] = [];
  setEdgeErrorTransportForTests(async (record) => {
    records.push(record);
  });
  try {
    await run();
  } finally {
    setEdgeErrorTransportForTests(null);
  }
  return records;
}

const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );

/** Runs `run` with these env values and this fetch, then restores both. */
async function withEnvAndFetch(
  env: Record<string, string | null>,
  fetchImpl: (url: URL, request: Request) => Promise<Response>,
  run: () => Promise<void>,
) {
  const prior = Object.keys(env).map((name) => [name, Deno.env.get(name)]);
  for (const [name, value] of Object.entries(env)) {
    value == null ? Deno.env.delete(name) : Deno.env.set(name, value);
  }
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request
      ? input
      : new Request(String(input), init);
    return fetchImpl(new URL(request.url), request);
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of prior) {
      value == null ? Deno.env.delete(name!) : Deno.env.set(name!, value);
    }
  }
}

const CONFIGURED = {
  SUPABASE_URL: "https://test.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-only-service-key",
  SUPABASE_ANON_KEY: "test-only-anon-key",
};

/** The session check answers this user for any token. */
const signedInAs = (userId: string, email?: string) =>
  json({ id: userId, email, aud: "authenticated", role: "authenticated" });

/** Loads a function registered with Deno.serve (once per module). */
const denoServed = new Map<string, Promise<Handler>>();
function loadDenoServe(path: string): Promise<Handler> {
  if (!denoServed.has(path)) denoServed.set(path, registerDenoServe(path));
  return denoServed.get(path)!;
}

async function registerDenoServe(path: string): Promise<Handler> {
  const originalServe = Deno.serve;
  let handler: Handler | null = null;
  Deno.serve = ((...args: unknown[]) => {
    handler = args.find((arg) => typeof arg === "function") as Handler;
  }) as typeof Deno.serve;
  try {
    await import(new URL(path, import.meta.url).href);
  } finally {
    Deno.serve = originalServe;
  }
  assert(handler, `${path} registers its handler`);
  return handler;
}

/**
 * Loads a function registered with std/http `serve`, which accepts
 * connections from Deno.listen and requests from Deno.serveHttp. Both are
 * replaced by in-memory fakes, so requests reach the real registered handler.
 */
async function loadStdServe(path: string): Promise<Handler> {
  const runtime = Deno as unknown as Record<string, unknown>;
  const original = {
    listen: runtime.listen,
    serveHttp: runtime.serveHttp,
    hadServeHttp: "serveHttp" in runtime,
  };
  type RequestEvent = {
    request: Request;
    respondWith(response: Response): Promise<void>;
  };
  const queued: RequestEvent[] = [];
  let waiting: ((event: RequestEvent) => void) | null = null;
  const serving = deferred();
  const addr = { transport: "tcp", hostname: "127.0.0.1", port: 0 };
  let accepted = false;
  runtime.listen = () => ({
    addr,
    accept: () => {
      if (accepted) return new Promise(() => {});
      accepted = true;
      return Promise.resolve({ localAddr: addr, remoteAddr: addr, close() {} });
    },
    close() {},
  });
  runtime.serveHttp = () => ({
    nextRequest: () => {
      serving.resolve();
      const next = queued.shift();
      return next
        ? Promise.resolve(next)
        : new Promise<RequestEvent>((resolve) => (waiting = resolve));
    },
    close() {},
  });
  try {
    await import(new URL(path, import.meta.url).href);
    await serving.promise;
  } finally {
    runtime.listen = original.listen;
    if (original.hadServeHttp) runtime.serveHttp = original.serveHttp;
    else delete runtime.serveHttp;
  }
  return (request) =>
    new Promise<Response>((resolve) => {
      const event = {
        request,
        respondWith: (response: Response) => {
          resolve(response);
          return Promise.resolve();
        },
      };
      const take = waiting;
      waiting = null;
      take ? take(event) : queued.push(event);
    });
}

const post = (url: string, body: unknown, headers: Record<string, string>) =>
  new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

Deno.test(
  "email-import-settings (verifies its own session) reports an unexpected failure with the signed-in user it never passes",
  async () => {
    await withEnvAndFetch(
      CONFIGURED,
      (url) => {
        if (url.pathname.endsWith("/auth/v1/user")) {
          return signedInAs(USER_A, "someone@example.test");
        }
        // The allowed senders fail to load after the settings did; the handler
        // throws it into its unexpected-failure report.
        if (url.pathname.endsWith("/email_import_sender_whitelist")) {
          return json({ message: "read failed", code: "XX000" }, 500);
        }
        return json([]);
      },
      async () => {
        const handler = await loadDenoServe("../email-import-settings/index.ts");
        const records = await captured(async () => {
          const response = await handler(
            post(
              "https://test.invalid/email-import-settings",
              { action: "get" },
              {
                Authorization: "Bearer session-token",
              },
            ),
          );
          assertEquals(response.status, 500);
        });
        assertEquals(
          records.map(({ phase }) => phase),
          ["unhandled_request"],
        );
        assertEquals(records[0].userHash, await hashEdgeErrorUser(USER_A));
      },
    );
  },
);

Deno.test(
  "classify-notification-capture runs in a request scope: an unreported 500 gets the generic report with the request's id",
  async () => {
    await withEnvAndFetch(
      { SUPABASE_URL: null, SUPABASE_SERVICE_ROLE_KEY: null },
      () => json([]),
      async () => {
        const handler = await loadDenoServe(
          "../classify-notification-capture/index.ts",
        );
        const records = await captured(async () => {
          const response = await handler(
            post(
              "https://test.invalid/classify-notification-capture",
              {
                idempotencyKey: "native-event",
                notification: {
                  packageName: "com.example.bank",
                  title: "Paid",
                },
              },
              { "x-request-id": "scope-proof-classify" },
            ),
          );
          // Server configuration error, answered without its own report.
          assertEquals(response.status, 500);
        });
        assertEquals(
          records.map(({ functionName, phase, context }) => [
            functionName,
            phase,
            context.requestId,
          ]),
          [
            [
              "classify-notification-capture",
              "handled_server_error",
              "scope-proof-classify",
            ],
          ],
        );
      },
    );
  },
);

Deno.test({
  name: "ai-scenario-planner runs in a request scope: its failure report carries the request's id and the user shared auth verified",
  // The module-level Supabase client may keep its own auth timer.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withEnvAndFetch(
      CONFIGURED,
      (url) => {
        if (url.pathname.endsWith("/auth/v1/user")) return signedInAs(USER_A);
        return json([]);
      },
      async () => {
        const handler = await loadStdServe("../ai-scenario-planner/index.ts");
        const records = await captured(async () => {
          // A malformed body fails after authentication, in the handler's
          // own catch, which names no user.
          const response = await handler(
            post("https://test.invalid/ai-scenario-planner", "{not json", {
              Authorization: "Bearer session-token",
              "x-request-id": "scope-proof-scenario",
            }),
          );
          assertEquals(response.status, 500);
        });
        assertEquals(records.length, 1);
        assertEquals(records[0].functionName, "ai-scenario-planner");
        assertEquals(records[0].context.requestId, "scope-proof-scenario");
        assertEquals(records[0].userHash, await hashEdgeErrorUser(USER_A));
      },
    );
  },
});

Deno.test({
  name: "email-import-review-submit runs in a request scope: a failure counts the stored owner of the presented review",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withEnvAndFetch(
      CONFIGURED,
      (url) => {
        if (url.pathname.endsWith("/email_import_reviews")) {
          return json([
            {
              id: REVIEW_ID,
              email_import_event_id: "00000000-0000-4000-8000-0000000000f6",
              user_id: REVIEW_OWNER,
              status: "pending",
              version: 1,
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            },
          ]);
        }
        if (url.pathname.endsWith("/email_import_review_items")) {
          return json({ message: "items failed", code: "XX000" }, 500);
        }
        return json([]);
      },
      async () => {
        const handler = await loadStdServe(
          "../email-import-review-submit/index.ts",
        );
        const records = await captured(async () => {
          const response = await handler(
            post(
              "https://test.invalid/email-import-review-submit",
              {
                reviewId: REVIEW_ID,
                token: "a".repeat(43),
                version: 1,
                decisions: [],
              },
              { "x-request-id": "scope-proof-review" },
            ),
          );
          // Retryable failure before the review was claimed.
          assertEquals(response.status, 503);
        });
        assertEquals(
          records.map(({ functionName, phase, context }) => [
            functionName,
            phase,
            context.requestId,
          ]),
          [
            [
              "email-import-review-submit",
              "before_claim",
              "scope-proof-review",
            ],
          ],
        );
        assertEquals(
          records[0].userHash,
          await hashEdgeErrorUser(REVIEW_OWNER),
        );
      },
    );
  },
});

Deno.test({
  name:
    "save-wallet-transaction runs in a request scope: its own report carries the request's id",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withEnvAndFetch(
      { SUPABASE_URL: null, SUPABASE_SERVICE_ROLE_KEY: null },
      () => json([]),
      async () => {
        const handler = await loadDenoServe(
          "../save-wallet-transaction/index.ts",
        );
        const records = await captured(async () => {
          const response = await handler(
            post("https://test.invalid/save-wallet-transaction", {
              captureSource: "android_notification_listener",
              transaction: { amount: 4.2, merchantName: "Corner Shop" },
            }, { "x-request-id": "scope-proof-wallet" }),
          );
          // Installed capture clients retry any 500 by status alone.
          assertEquals(response.status, 500);
          assertEquals((await response.json()).code, "SERVER_ERROR");
        });
        assertEquals(
          records.map(({ functionName, phase, context }) => [
            functionName,
            phase,
            context.requestId,
          ]),
          [[
            "save-wallet-transaction",
            "configuration",
            "scope-proof-wallet",
          ]],
        );
      },
    );
  },
});

Deno.test({
  name:
    "email-import-review-inspect runs in a request scope: a failure counts the stored owner of the presented review",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withEnvAndFetch(CONFIGURED, (url) => {
      if (url.pathname.endsWith("/email_import_reviews")) {
        return json([{
          id: REVIEW_ID,
          email_import_event_id: "00000000-0000-4000-8000-0000000000f6",
          user_id: REVIEW_OWNER,
          status: "pending",
          version: 1,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          completed_at: null,
          declined_at: null,
          last_error: null,
        }]);
      }
      if (url.pathname.endsWith("/email_import_review_items")) {
        return json({ message: "items failed", code: "XX000" }, 500);
      }
      return json([]);
    }, async () => {
      const handler = await loadStdServe(
        "../email-import-review-inspect/index.ts",
      );
      const records = await captured(async () => {
        const response = await handler(
          post("https://test.invalid/email-import-review-inspect", {
            reviewId: REVIEW_ID,
            token: "b".repeat(43),
          }, { "x-request-id": "scope-proof-inspect" }),
        );
        assertEquals(response.status, 503);
      });
      assertEquals(
        records.map(({ functionName, phase, context }) => [
          functionName,
          phase,
          context.requestId,
        ]),
        [["email-import-review-inspect", "inspect", "scope-proof-inspect"]],
      );
      assertEquals(records[0].userHash, await hashEdgeErrorUser(REVIEW_OWNER));
    });
  },
});

Deno.test({
  name:
    "telegram-ai-bot: once the verified webhook's chat resolves to its bound user, a report that names no user counts that user",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const records = await captured(async () => {
      await withBotBackend({
        model: [],
        verifier: [],
        // Reported right after the binding is read, without a userId.
        failingReads: ["subscriptions"],
      }, async () => {
        const handler = await loadWebhookHandler("../telegram-ai-bot/index.ts");
        const response = await handler(
          new Request("https://bot.test.invalid/telegram-ai-bot", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
            },
            body: JSON.stringify({
              update_id: 9101,
              message: {
                message_id: 9101,
                text: "Baluard, 1,45 €, 17/11/2026",
                chat: { id: 515151, type: "private" },
                from: { id: 515151, language_code: "es" },
              },
            }),
          }),
        );
        assertEquals(response.status, 200);
      });
    });
    const lookup = records.find(({ phase }) => phase === "subscription_lookup");
    assert(lookup, "the failed subscription read is reported");
    assertEquals(lookup.userHash, await hashEdgeErrorUser(BOT_USER_ID));
  },
});

// The Twilio webhook path: the sender's stored binding counts only once the
// webhook signature was verified. TWILIO_SKIP_SIGNATURE (the bot harness
// default) leaves the sender unverified, so nothing is recorded then.
const TWILIO_TEST_TOKEN = "test-twilio-token";
let whatsappHandler: Promise<(req: Request) => Response | Promise<Response>> | null =
  null;

async function twilioSignature(url: string, params: URLSearchParams) {
  let signed = url;
  for (const key of Array.from(params.keys()).sort()) {
    signed += key + (params.get(key) ?? "");
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(TWILIO_TEST_TOKEN),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(signed)),
  );
  return btoa(String.fromCharCode(...bytes));
}

async function runWhatsAppWebhook(
  messageSid: string,
  signed: boolean,
  { signedUrl = "https://bot.test.invalid/twilio-whatsapp-ai-bot", status = 200 } =
    {},
) {
  return await captured(async () => {
    await withBotBackend({
      model: [],
      verifier: [],
      // Fails the turn after the binding was read; the turn's failure report
      // (process_request) names no user.
      failingReads: ["user_contacts"],
    }, async () => {
      if (signed) Deno.env.set("TWILIO_SKIP_SIGNATURE", "false");
      whatsappHandler ??= loadWebhookHandler(
        "../twilio-whatsapp-ai-bot/index.ts",
      );
      const url = "https://bot.test.invalid/twilio-whatsapp-ai-bot";
      const params = new URLSearchParams({
        From: "whatsapp:+34600000000",
        To: "whatsapp:+14150000000",
        Body: "Baluard, 1,45 €, 17/11/2026",
        NumMedia: "0",
        MessageSid: messageSid,
      });
      const response = await (await whatsappHandler)(
        new Request(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            ...(signed
              ? { "X-Twilio-Signature": await twilioSignature(signedUrl, params) }
              : {}),
          },
          body: params.toString(),
        }),
      );
      assertEquals(response.status, status);
    });
  });
}

Deno.test({
  name:
    "twilio-whatsapp-ai-bot: Twilio's address may name the region close to the database, and nothing else may differ",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const url = "https://bot.test.invalid/twilio-whatsapp-ai-bot";
    await runWhatsAppWebhook(`SM${"a".repeat(31)}3`, true, {
      signedUrl: `${url}?forceFunctionRegion=us-east-1`,
    });
    for (
      const signedUrl of [
        `${url}?forceFunctionRegion=eu-west-1`,
        `${url}?other=us-east-1`,
        "https://elsewhere.test.invalid/twilio-whatsapp-ai-bot",
      ]
    ) {
      await runWhatsAppWebhook(`SM${"a".repeat(31)}4`, true, {
        signedUrl,
        status: 403,
      });
    }
  },
});

Deno.test({
  name:
    "twilio-whatsapp-ai-bot: a signed webhook from a bound sender counts that user in a report that names none",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const records = await runWhatsAppWebhook(`SM${"a".repeat(31)}1`, true);
    const failure = records.find(({ phase }) => phase === "process_request");
    assert(failure, "the failed turn is reported");
    assertEquals(failure.userHash, await hashEdgeErrorUser(BOT_USER_ID));
  },
});

Deno.test({
  name:
    "twilio-whatsapp-ai-bot: without signature verification the bound sender is not recorded",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const records = await runWhatsAppWebhook(`SM${"a".repeat(31)}2`, false);
    const failure = records.find(({ phase }) => phase === "process_request");
    assert(failure, "the failed turn is reported");
    assertEquals(failure.userHash, null);
  },
});

/** PostgREST answers as the client asked: `.single()` wants one object. */
function rest(request: Request, body: unknown, status = 200) {
  if (
    Array.isArray(body) &&
    (request.headers.get("accept") ?? "").includes("vnd.pgrst.object")
  ) {
    return body.length
      ? json(body[0], status)
      : json({ code: "PGRST116", message: "no rows" }, 406);
  }
  return json(body, status);
}

Deno.test({
  name:
    "save-wallet-transaction: a category-rules failure (warning, 503) is stored once, with no generic report",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    await withEnvAndFetch(CONFIGURED, (url, request) => {
      const path = url.pathname;
      if (path.endsWith("/auth/v1/user")) return signedInAs(USER_A);
      if (path.endsWith("/subscriptions")) {
        return rest(request, [{
          plan: "plus",
          status: "active",
          current_period_end: "2099-01-01T00:00:00Z",
        }]);
      }
      if (request.method === "POST" && path.endsWith("/idempotency_keys")) {
        return rest(request, [{ id: "00000000-0000-4000-8000-0000000000c1" }], 201);
      }
      if (path.endsWith("/rpc/claim_wallet_capture_event_v3")) {
        return rest(request, {
          status: "claimed",
          claimId: "00000000-0000-4000-8000-0000000000c2",
        });
      }
      // The category rules read fails inside category resolution.
      if (path.endsWith("/user_category_remaps")) {
        return rest(request, { code: "XX000", message: "rules failed" }, 500);
      }
      return rest(request, []);
    }, async () => {
      const handler = await loadDenoServe("../save-wallet-transaction/index.ts");
      const records = await captured(async () => {
        const response = await handler(
          post("https://test.invalid/save-wallet-transaction", {
            captureSource: "ios_wallet_shortcut",
            idempotencyKey: "category-rules-failure",
            transaction: {
              amount: 4.2,
              currency: "EUR",
              merchantName: "Corner Shop",
              date: "2026-12-01",
            },
          }, { Authorization: "Bearer session-token" }),
        );
        assertEquals(response.status, 503);
        assertEquals((await response.json()).code, "SERVER_ERROR");
      });
      assertEquals(
        records.map(({ phase, severity }) => [phase, severity]),
        [["category_resolution", "warning"]],
      );
    });
  },
});

const STORED_JOB_OWNER = "00000000-0000-4000-8000-0000000000d7";
const IMPORT_JOB_ID = "00000000-0000-4000-8000-0000000000e9";
const INTERNAL_KEY = "test-only-internal-secret";

/**
 * analyze-expense is wrapped by withCors only, which keeps an enclosing
 * request scope: the test owns the scope and reads whom the request recorded.
 */
async function analyzeExpenseRecordedUser(jobRow: Record<string, unknown> | null) {
  let recorded: string | null | undefined;
  await withEnvAndFetch({
    ...CONFIGURED,
    GEMINI_API_KEY: "test-only-gemini-key",
    INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
    GOOGLE_CLOUD_SERVICE_ACCOUNT: null,
  }, (url, request) => {
    if (url.pathname.endsWith("/file_import_jobs")) {
      return rest(request, jobRow ? [jobRow] : []);
    }
    return rest(request, []);
  }, async () => {
    const handler = await loadDenoServe("../analyze-expense/index.ts");
    const request = post("https://test.invalid/analyze-expense", {
      fileImportJobId: IMPORT_JOB_ID,
      fileImportLease: "lease-1",
      attachments: [{
        contentType: "application/pdf",
        data: btoa("%PDF-1.4 test"),
        name: "statement.pdf",
      }],
    }, {
      // The import worker's call: the internal key, no user session.
      Authorization: "Bearer import-worker",
      "X-Moneko-Internal-Key": INTERNAL_KEY,
    });
    await captured(async () => {
      recorded = await runInEdgeErrorScope(request, null, async () => {
        await handler(request);
        return currentEdgeErrorScope()?.affectedUserId;
      });
    });
  });
  return recorded;
}

Deno.test({
  name:
    "analyze-expense: the import worker's request records the stored owner of the leased job, and nobody without one",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    assertEquals(
      await analyzeExpenseRecordedUser({ user_id: STORED_JOB_OWNER }),
      STORED_JOB_OWNER,
    );
    // An expired or unknown lease: refused before any user is known.
    assertEquals(await analyzeExpenseRecordedUser(null), null);
  },
});

let validateInvite: Promise<Handler> | null = null;

/**
 * households-validate-invite with optional sign-in. Nothing fails after the
 * session check (no report can carry the user there), so the test reads whom
 * the request had recorded when it reaches the inviter profile read.
 */
async function validateInviteRecordedUser(authorization: string | null) {
  let recorded: string | null | undefined;
  await withEnvAndFetch(CONFIGURED, (url, request) => {
    if (url.pathname.endsWith("/auth/v1/user")) {
      return request.headers.get("authorization") === "Bearer valid-session"
        ? signedInAs(USER_A)
        : json({ code: 401, msg: "invalid JWT" }, 401);
    }
    if (url.pathname.endsWith("/invites")) {
      return rest(request, [{
        id: "00000000-0000-4000-8000-0000000000f1",
        household_id: "00000000-0000-4000-8000-0000000000f2",
        inviter_id: "00000000-0000-4000-8000-0000000000f3",
        invited_user_id: null,
        status: "pending",
        expires_at: null,
        personal_message: null,
        is_reusable: true,
        invited_role: "member",
        households: { id: "00000000-0000-4000-8000-0000000000f2", name: "Home" },
      }]);
    }
    // The invite's creator is still a Space admin; the reader is no member.
    if (
      url.pathname.endsWith("/household_members") &&
      url.searchParams.has("role")
    ) {
      return rest(request, [{ id: "00000000-0000-4000-8000-0000000000f4" }]);
    }
    if (url.pathname.endsWith("/users")) {
      recorded = currentEdgeErrorScope()?.affectedUserId;
    }
    return rest(request, []);
  }, async () => {
    validateInvite ??= loadStdServe("../households-validate-invite/index.ts");
    const handler = await validateInvite;
    const records = await captured(async () => {
      const response = await handler(
        post("https://test.invalid/households-validate-invite", {
          token: "invite-token",
        }, authorization ? { Authorization: authorization } : {}),
      );
      assertEquals(response.status, 200);
    });
    assertEquals(records, []);
  });
  return recorded;
}

Deno.test({
  name:
    "households-validate-invite: optional sign-in counts a verified session only; a rejected or absent session records nobody",
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    assertEquals(await validateInviteRecordedUser("Bearer valid-session"), USER_A);
    assertEquals(await validateInviteRecordedUser("Bearer forged-session"), null);
    assertEquals(await validateInviteRecordedUser(null), null);
  },
});
