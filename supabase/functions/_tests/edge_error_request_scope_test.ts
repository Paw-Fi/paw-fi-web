/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

import {
  authenticateUser,
  authenticateUserOrInternal,
} from "../shared/auth.ts";
import { withCors } from "../shared/cors.ts";
import {
  type EdgeErrorRecord,
  hashEdgeErrorUser,
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  setEdgeErrorTransportForTests,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";

// Production 2026-12-22: a single stuck user produced ~1,750 errors counted as
// 0 affected users because most reports name no user. The shared auth helper
// records the verified user on the request scope, and every report of that
// request (including background ones after the response) counts it, hashed.

const USER_A = "00000000-0000-4000-8000-0000000000a1";
const USER_B = "00000000-0000-4000-8000-0000000000b2";
const STORED_OWNER = "00000000-0000-4000-8000-0000000000c3";
const INTERNAL_KEY = "test-only-internal-secret";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/** A session check that accepts exactly these tokens. */
function sessions(users: Record<string, string>) {
  return {
    from: () => {
      throw new Error("not used");
    },
    auth: {
      getUser: (jwt: string) =>
        Promise.resolve(
          users[jwt]
            ? { data: { user: { id: users[jwt] } }, error: null }
            : { data: { user: null }, error: { message: "invalid" } },
        ),
    },
  };
}

const signedIn = (token: string) =>
  new Request("https://test.invalid/fn", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });

async function captured(run: (records: EdgeErrorRecord[]) => Promise<void>) {
  const records: EdgeErrorRecord[] = [];
  setEdgeErrorTransportForTests(async (record) => {
    records.push(record);
  });
  try {
    await run(records);
  } finally {
    setEdgeErrorTransportForTests(null);
  }
  return records;
}

const report = (code: string, userId?: string | null) =>
  reportEdgeFunctionError({
    functionName: "scope-test",
    error: new Error(code),
    code,
    ...(userId !== undefined ? { userId } : {}),
  });

const hashesByCode = (records: EdgeErrorRecord[]) =>
  Object.fromEntries(records.map((record) => [record.code, record.userHash]));

Deno.test(
  "a report counts the user the shared auth helper verified",
  async () => {
    const auth = sessions({ "token-a": USER_A });
    const records = await captured(async () => {
      const handler = withEdgeErrorReporting("scope-test", async (req) => {
        await report("BEFORE_AUTH");
        const result = await authenticateUser(req, auth);
        assertEquals(result.userId, USER_A);
        await report("AFTER_AUTH");
        return new Response("ok");
      });
      await handler(signedIn("token-a"), undefined);
    });
    assertEquals(hashesByCode(records), {
      BEFORE_AUTH: null,
      AFTER_AUTH: await hashEdgeErrorUser(USER_A),
    });
  },
);

Deno.test("a rejected session records no user", async () => {
  const records = await captured(async () => {
    const handler = withEdgeErrorReporting("scope-test", async (req) => {
      const result = await authenticateUser(req, sessions({}));
      assertEquals(result.success, false);
      await report("REJECTED");
      return new Response("unauthorized", { status: 401 });
    });
    await handler(signedIn("forged"), undefined);
  });
  assertEquals(hashesByCode(records), { REJECTED: null });
});

Deno.test("an explicit userId wins over the request's user", async () => {
  const records = await captured(async () => {
    const handler = withEdgeErrorReporting("scope-test", async (req) => {
      await authenticateUser(req, sessions({ "token-a": USER_A }));
      await report("EXPLICIT", USER_B);
      await report("EXPLICIT_NULL", null);
      return new Response("ok");
    });
    await handler(signedIn("token-a"), undefined);
  });
  assertEquals(hashesByCode(records), {
    EXPLICIT: await hashEdgeErrorUser(USER_B),
    EXPLICIT_NULL: await hashEdgeErrorUser(USER_A),
  });
});

Deno.test(
  "a background report started after the response still counts the request's user",
  async () => {
    const gate = deferred();
    const stored = deferred<EdgeErrorRecord>();
    setEdgeErrorTransportForTests(async (record) => stored.resolve(record));
    try {
      const handler = withEdgeErrorReporting("scope-test", async (req) => {
        await authenticateUser(req, sessions({ "token-a": USER_A }));
        // Work that outlives the response, like EdgeRuntime.waitUntil tasks.
        gate.promise.then(() =>
          reportEdgeFunctionErrorInBackground({
            functionName: "scope-test",
            error: new Error("late"),
            code: "AFTER_RESPONSE",
          })
        );
        return new Response("ok");
      });
      const response = await handler(signedIn("token-a"), undefined);
      assertEquals(response.status, 200);
      gate.resolve();
      const record = await stored.promise;
      assertEquals(record.code, "AFTER_RESPONSE");
      assertEquals(record.userHash, await hashEdgeErrorUser(USER_A));
    } finally {
      setEdgeErrorTransportForTests(null);
    }
  },
);

Deno.test("interleaved requests never see each other's user", async () => {
  const auth = sessions({ "token-a": USER_A, "token-b": USER_B });
  const aAuthenticated = deferred();
  const bReported = deferred();
  const records = await captured(async () => {
    const handler = withEdgeErrorReporting("scope-test", async (req) => {
      const { userId } = await authenticateUser(req, auth);
      if (userId === USER_A) {
        aAuthenticated.resolve();
        await bReported.promise;
        await report("A");
      } else {
        await aAuthenticated.promise;
        await report("B");
        bReported.resolve();
      }
      return new Response("ok");
    });
    const unauthenticated = withEdgeErrorReporting("scope-test", async () => {
      await report("NONE");
      return new Response("ok");
    });
    await Promise.all([
      handler(signedIn("token-a"), undefined),
      handler(signedIn("token-b"), undefined),
      unauthenticated(signedIn("token-a"), undefined),
    ]);
  });
  assertEquals(hashesByCode(records), {
    A: await hashEdgeErrorUser(USER_A),
    B: await hashEdgeErrorUser(USER_B),
    NONE: null,
  });
});

Deno.test(
  "an authenticated internal caller's connection owner is the request's user",
  async () => {
    const prior = Deno.env.get("INTERNAL_SERVICE_SECRET");
    Deno.env.set("INTERNAL_SERVICE_SECRET", INTERNAL_KEY);
    const connections = {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: { user_id: STORED_OWNER }, error: null }),
          }),
        }),
      }),
      auth: sessions({}).auth,
    };
    try {
      const records = await captured(async () => {
        const handler = withEdgeErrorReporting("scope-test", async (req) => {
          const result = await authenticateUserOrInternal(
            req,
            connections,
            "connection-1",
          );
          assertEquals(result.userId, STORED_OWNER);
          await report("INTERNAL");
          return new Response("ok");
        });
        await handler(
          new Request("https://test.invalid/fn", {
            method: "POST",
            headers: { "X-Moneko-Internal-Key": INTERNAL_KEY },
          }),
          undefined,
        );
      });
      assertEquals(hashesByCode(records), {
        INTERNAL: await hashEdgeErrorUser(STORED_OWNER),
      });
    } finally {
      prior == null
        ? Deno.env.delete("INTERNAL_SERVICE_SECRET")
        : Deno.env.set("INTERNAL_SERVICE_SECRET", prior);
    }
  },
);

Deno.test(
  "withCors gives an unwrapped function a scope, and inside withEdgeErrorReporting keeps the outer one",
  async () => {
    const auth = sessions({ "token-a": USER_A });
    const reportsThenFails = async (req: Request) => {
      await authenticateUser(req, auth);
      await report("HANDLED");
      return new Response("failed", { status: 500 });
    };
    const corsOnly = await captured(async () => {
      const response = await withCors(reportsThenFails)(signedIn("token-a"));
      assertEquals(response.status, 500);
    });
    assertEquals(hashesByCode(corsOnly), {
      HANDLED: await hashEdgeErrorUser(USER_A),
    });
    // The explicit report suppresses the generic one in either nesting.
    for (
      const wrapped of [
        withEdgeErrorReporting("scope-test", withCors(reportsThenFails)),
        withCors((req) =>
          withEdgeErrorReporting("scope-test", reportsThenFails)(req, undefined)
        ),
      ]
    ) {
      const records = await captured(async () => {
        assertEquals(
          (await wrapped(signedIn("token-a"), undefined)).status,
          500,
        );
      });
      assertEquals(hashesByCode(records), {
        HANDLED: await hashEdgeErrorUser(USER_A),
      });
    }
  },
);

// A real function: save-wallet names no user in its unexpected-failure report.
type Handler = (req: Request) => Response | Promise<Response>;

async function loadSaveWallet(): Promise<Handler> {
  const originalServe = Deno.serve;
  let handler: Handler | null = null;
  Deno.serve = ((...args: unknown[]) => {
    handler = args.find((arg) => typeof arg === "function") as Handler;
  }) as typeof Deno.serve;
  try {
    await import(new URL("../save-wallet/index.ts", import.meta.url).href);
  } finally {
    Deno.serve = originalServe;
  }
  assert(handler, "save-wallet registers its handler");
  return handler;
}

Deno.test(
  "save-wallet reports an unexpected failure with the signed-in user it never passes",
  async () => {
    const env = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"];
    const prior = env.map((name) => Deno.env.get(name));
    Deno.env.set("SUPABASE_URL", "https://test.invalid");
    Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-only-service-key");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const json = (body: unknown, status = 200) =>
        Promise.resolve(
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
        );
      if (url.pathname.endsWith("/auth/v1/user")) {
        return json({
          id: USER_A,
          aud: "authenticated",
          role: "authenticated",
        });
      }
      // The plan cannot be read, which the handler reports without a user.
      return url.pathname.endsWith("/subscriptions")
        ? json({ message: "read failed", code: "XX000" }, 500)
        : json([]);
    };
    try {
      const handler = await loadSaveWallet();
      const records = await captured(async () => {
        const response = await handler(
          new Request("https://test.invalid/save-wallet", {
            method: "POST",
            headers: {
              Authorization: "Bearer session-token",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ name: "Cash", currency: "EUR" }),
          }),
        );
        assertEquals(response.status, 500);
      });
      assertEquals(
        records.map(({ functionName }) => functionName),
        ["save-wallet"],
      );
      assertEquals(records[0].userHash, await hashEdgeErrorUser(USER_A));
    } finally {
      globalThis.fetch = originalFetch;
      env.forEach((name, i) =>
        prior[i] == null ? Deno.env.delete(name) : Deno.env.set(name, prior[i]!)
      );
    }
  },
);
