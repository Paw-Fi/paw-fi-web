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
  recordServerErrorUser,
  withServerErrorReporting,
} from "../update-expense/server-error-reporting.ts";

// Production 2026-12-22: one user stuck in an outbox retry loop produced
// ~1,750 update-expense errors that the digest counted as 0 affected users,
// because the reports carried no userId. Every report made once the caller
// is known must count that user (stored only as the one-way hash).

const USER = "00000000-0000-4000-8000-0000000000aa";
const EXPENSE = "00000000-0000-4000-8000-0000000000e1";
const INTERNAL_KEY = "test-only-internal-secret";

Deno.test(
  "the generic 5xx report counts the request's recorded user",
  async () => {
    const inputs: Array<{ userId?: string | null }> = [];
    const report = (input: { userId?: string | null }) => {
      inputs.push(input);
      return Promise.resolve(true);
    };
    const known = new Request("https://example.test/update-expense", {
      method: "POST",
    });
    const unknown = new Request("https://example.test/update-expense", {
      method: "POST",
    });
    const handler = withServerErrorReporting((request) => {
      if (request === known) recordServerErrorUser(request, USER);
      return new Response("boom", { status: 500 });
    }, report);

    await handler(known);
    await handler(unknown);

    assertEquals(
      inputs.map(({ userId }) => userId),
      [USER, null],
    );
  },
);

type Handler = (req: Request) => Response | Promise<Response>;

let updateExpense: Promise<Handler> | null = null;
function loadUpdateExpense() {
  updateExpense ??= (async () => {
    const originalServe = Deno.serve;
    let captured: Handler | null = null;
    Deno.serve = ((...args: unknown[]) => {
      captured = args.find((arg) => typeof arg === "function") as Handler;
    }) as typeof Deno.serve;
    try {
      await import(new URL("../update-expense/index.ts", import.meta.url).href);
    } finally {
      Deno.serve = originalServe;
    }
    assert(captured, "update-expense registers its handler");
    return captured;
  })();
  return updateExpense;
}

Deno.test(
  "update-expense: a handled 500 after authentication is reported with the caller's user hash",
  async () => {
    const env = [
      "SUPABASE_URL",
      "SUPABASE_SERVICE_ROLE_KEY",
      "INTERNAL_SERVICE_SECRET",
    ];
    const prior = env.map((name) => Deno.env.get(name));
    Deno.env.set("SUPABASE_URL", "https://test.invalid");
    Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-only-service-key");
    Deno.env.set("INTERNAL_SERVICE_SECRET", INTERNAL_KEY);
    const originalFetch = globalThis.fetch;
    // Every backend read fails: the expense load answers a handled 500.
    globalThis.fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ code: "XX000", message: "boom" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
      );
    const records: EdgeErrorRecord[] = [];
    setEdgeErrorTransportForTests(async (record) => {
      records.push(record);
    });
    try {
      const handler = await loadUpdateExpense();
      const response = await handler(
        new Request("https://test.invalid/update-expense", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Moneko-Internal-Key": INTERNAL_KEY,
          },
          body: JSON.stringify({
            userId: USER,
            expenseId: EXPENSE,
            updates: { category: "groceries" },
          }),
        }),
      );
      assertEquals(response.status, 500);
      assertEquals((await response.json()).code, "SERVER_ERROR");
      assertEquals(records.length, 1);
      assertEquals(records[0].context.phase, "handled_server_error");
      assertEquals(records[0].userHash, await hashEdgeErrorUser(USER));
    } finally {
      setEdgeErrorTransportForTests(null);
      globalThis.fetch = originalFetch;
      env.forEach((name, i) =>
        prior[i] == null ? Deno.env.delete(name) : Deno.env.set(name, prior[i]!)
      );
    }
  },
);

// Report calls whose object literal names no user. Allowed only where no user
// can be known yet: before authentication (configuration) and while the
// notification event, which names its recipient, cannot be read (load_event).
const REPORTERS = [
  "reportEdgeFunctionError(",
  "reportEdgeFunctionErrorInBackground(",
  "reportVertexAiFailure(",
  "reportCaptureServerFailure(",
];

function reportsWithoutUser(source: string): string[] {
  const phases: string[] = [];
  for (const reporter of REPORTERS) {
    let start = source.indexOf(`${reporter}{`);
    while (start >= 0) {
      let depth = 0;
      let end = start + reporter.length;
      for (; end < source.length; end++) {
        if (source[end] === "{") depth++;
        if (source[end] === "}" && --depth === 0) break;
      }
      const call = source.slice(start, end);
      if (!call.includes("userId")) {
        const marker = 'phase: "';
        const at = call.indexOf(marker);
        phases.push(
          at < 0 ? "(no phase)" : call.slice(
            at + marker.length,
            call.indexOf('"', at + marker.length),
          ),
        );
      }
      start = source.indexOf(`${reporter}{`, end);
    }
  }
  return phases.sort();
}

const read = (path: string) =>
  Deno.readTextFile(new URL(path, import.meta.url));

Deno.test(
  "update-expense reports name the user at every call site",
  async () => {
    assertEquals(
      reportsWithoutUser(await read("../update-expense/handler.ts")),
      [],
    );
  },
);

Deno.test(
  "save-wallet-transaction reports name the user once it is known",
  async () => {
    assertEquals(
      reportsWithoutUser(await read("../save-wallet-transaction/handler.ts")),
      ["configuration"],
    );
  },
);

Deno.test(
  "households-send-push-notification reports name the recipient once the event is loaded",
  async () => {
    assertEquals(
      reportsWithoutUser(
        await read("../households-send-push-notification/index.ts"),
      ),
      ["load_event"],
    );
  },
);
