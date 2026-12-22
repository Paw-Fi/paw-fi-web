/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
  assertNotEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  buildEdgeErrorRecord,
  type EdgeErrorRecord,
  hashEdgeErrorUser,
  markEdgeErrorReported,
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  resolveEdgeErrorSeverity,
  sanitizeContext,
  setEdgeErrorTransportForTests,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";

const USER = "00000000-0000-4000-8000-0000000000aa";

async function captured(
  run: (records: EdgeErrorRecord[]) => Promise<void>,
  transport?: (record: EdgeErrorRecord) => Promise<void>,
) {
  const records: EdgeErrorRecord[] = [];
  setEdgeErrorTransportForTests(
    transport ??
      (async (record) => {
        records.push(record);
      }),
  );
  try {
    await run(records);
  } finally {
    setEdgeErrorTransportForTests(null);
  }
  return records;
}

function withStack(message: string, line: number) {
  const error = new Error(message);
  error.stack = `Error: ${message}\n    at saveExpense (file:///srv/save-expense/index.ts:${line}:11)\n    at handler (file:///srv/save-expense/index.ts:${
    line + 40
  }:5)`;
  return error;
}

const fingerprintOf = async (
  input: Parameters<typeof buildEdgeErrorRecord>[0],
) => (await buildEdgeErrorRecord(input))!.fingerprint;

Deno.test("severity follows the caller, recovery and persistence", () => {
  assertEquals(resolveEdgeErrorSeverity({}), "error");
  assertEquals(resolveEdgeErrorSeverity({ recovery: "recovered" }), "info");
  assertEquals(resolveEdgeErrorSeverity({ recovery: "degraded" }), "warning");
  assertEquals(resolveEdgeErrorSeverity({ recovery: "retrying" }), "warning");
  assertEquals(
    resolveEdgeErrorSeverity({ severity: "expected", recovery: "degraded" }),
    "expected",
  );
  // A partial write is critical whatever the caller said.
  assertEquals(
    resolveEdgeErrorSeverity({ severity: "warning", persistence: "partial" }),
    "critical",
  );
});

Deno.test("info is logged only; nothing is stored", async () => {
  const records = await captured(async () => {
    assertEquals(
      await reportEdgeFunctionError({
        functionName: "save-expense",
        error: new Error("retried"),
        recovery: "recovered",
      }),
      true,
    );
  });
  assertEquals(records, []);
});

Deno.test(
  "fingerprints ignore line numbers and ids but separate scenarios",
  async () => {
    const base = { functionName: "save-expense", code: "INSERT_FAILED" };
    const a = await fingerprintOf({
      ...base,
      error: withStack(
        "insert 1b0e5c1a-0000-4000-8000-000000000001 failed",
        120,
      ),
    });
    const b = await fingerprintOf({
      ...base,
      error: withStack(
        "insert 9f9e5c1a-0000-4000-8000-000000000002 failed",
        155,
      ),
    });
    assertEquals(a, b, "a redeploy or another row must not split the incident");
    const error = withStack("insert failed", 120);
    const variants = await Promise.all([
      fingerprintOf({ ...base, error }),
      fingerprintOf({ ...base, error, severity: "warning" }),
      fingerprintOf({ ...base, error, code: "OTHER_CODE" }),
      fingerprintOf({ ...base, error, phase: "pocket_assignment" }),
      fingerprintOf({ ...base, error, recovery: "degraded" }),
      fingerprintOf({ ...base, error, functionName: "save-income" }),
    ]);
    assertEquals(new Set(variants).size, variants.length);
  },
);

Deno.test(
  "contexts never carry secrets, personal or financial values",
  async () => {
    const context = await sanitizeContext({
      token: "abc",
      Authorization: "Bearer abc.def.ghi",
      apiKey: "k",
      userId: USER,
      merchantName: "Corner Shop",
      amount_cents: 1250,
      text: "lunch with Ana 12.50",
      nested: { email: "ana@example.com", caption: "receipt", walletId: "w-1" },
      detail:
        "contact ana@example.com about card 4111 1111 1111 1111 or 41111111111111",
      expenseId: "e-1",
    });
    assertEquals(context.token, "[REDACTED]");
    assertEquals(context.Authorization, "[REDACTED]");
    assertEquals(context.apiKey, "[REDACTED]");
    assertEquals(context.userId, `user:${await hashEdgeErrorUser(USER)}`);
    assertEquals(context.merchantName, "[REDACTED_PERSONAL]");
    assertEquals(context.amount_cents, "[REDACTED_PERSONAL]");
    assertEquals(context.text, "[REDACTED_PERSONAL]");
    assertEquals(context.nested, {
      email: "[REDACTED_PERSONAL]",
      caption: "[REDACTED_PERSONAL]",
      walletId: "w-1",
    });
    const detail = String(context.detail);
    assertEquals(detail.includes("ana@example.com"), false);
    assertEquals(detail.includes("41111111111111"), false);
    assertEquals(context.expenseId, "e-1");
  },
);

Deno.test("the user hash matches public.edge_error_user_hash", async () => {
  // Same pinned value as the local suite's SQL assertion.
  assertEquals(await hashEdgeErrorUser(USER), "e8761072d36e9011");
});

Deno.test(
  "records carry classification, a hashed user and the error code",
  async () => {
    const record = await buildEdgeErrorRecord({
      functionName: "delete-expense",
      error: {
        code: "23503",
        message: "update or delete violates foreign key",
        details: "Key (id)=(42) is still referenced; owner ana@example.com",
      },
      phase: "delete_row",
      retryable: false,
      persistence: "not_persisted",
      userId: USER,
      context: { expenseId: "e-1", message: "plain diagnostic" },
    });
    assert(record);
    assertEquals(record.severity, "error");
    assertEquals(record.code, "23503");
    assertEquals(record.phase, "delete_row");
    assertEquals(record.persistence, "not_persisted");
    assertEquals(record.retryable, false);
    assertEquals(record.userHash, "e8761072d36e9011");
    assertEquals(record.message, "update or delete violates foreign key");
    assertEquals(JSON.stringify(record).includes(USER), false);
    assertEquals(JSON.stringify(record).includes("ana@example.com"), false);
    assertEquals(record.windowStart.endsWith(":00.000Z"), true);
  },
);

Deno.test(
  "a failing or hanging store never throws into the caller",
  async () => {
    const logged: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => logged.push(args);
    try {
      await captured(
        async () => {
          assertEquals(
            await reportEdgeFunctionError({ functionName: "x", error: "boom" }),
            false,
          );
        },
        async () => {
          throw new Error("database down");
        },
      );
      await captured(
        async () => {
          assertEquals(
            await reportEdgeFunctionError({ functionName: "x", error: "boom" }),
            false,
          );
        },
        () => new Promise(() => {}),
      );
    } finally {
      console.error = originalError;
    }
    assertEquals(
      logged.map((args) => args[0]),
      ["[edge-error-alert] REPORT_FAILED", "[edge-error-alert] REPORT_FAILED"],
    );
  },
);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const request = (headers: Record<string, string> = {}) =>
  new Request("https://edge.test/fn", { method: "POST", headers });

Deno.test(
  "the wrapper answers and reports an unhandled exception once",
  async () => {
    const records = await captured(async () => {
      const handler = withEdgeErrorReporting("fn", () => {
        throw new TypeError("undefined is not a function");
      });
      const response = await handler(
        request({
          "x-request-id": "req-1",
          "x-client-info": "supabase-flutter/2.8.0",
        }),
        undefined,
      );
      assertEquals(response.status, 500);
      assertEquals((await response.json()).code, "SERVER_ERROR");
    });
    assertEquals(records.length, 1);
    assertEquals(records[0].code, "UNHANDLED_EXCEPTION");
    assertEquals(records[0].severity, "error");
    assertEquals(records[0].context.requestId, "req-1");
    assertEquals(records[0].context.client, "supabase-flutter/2.8.0");
  },
);

Deno.test("a 5xx whose cause was reported is not reported again", async () => {
  const records = await captured(async () => {
    const handler = withEdgeErrorReporting("fn", async () => {
      await reportEdgeFunctionError({
        functionName: "fn",
        error: new Error("wallet RPC failed"),
        code: "WALLET_RPC_FAILED",
      });
      return json(500, { code: "SERVER_ERROR", error: "Failed" });
    });
    assertEquals((await handler(request(), undefined)).status, 500);
  });
  assertEquals(
    records.map((record) => record.code),
    ["WALLET_RPC_FAILED"],
  );
});

Deno.test(
  "an unreported 5xx is reported with its code; 503 is a retryable warning",
  async () => {
    const records = await captured(async () => {
      await withEdgeErrorReporting("fn", () =>
        json(500, { code: "SPLIT_FAILED", error: "Failed to finalize splits" }),
      )(request(), undefined);
      await withEdgeErrorReporting("fn", () =>
        json(503, { code: "SERVER_ERROR", error: "Temporary failure" }),
      )(request(), undefined);
      await withEdgeErrorReporting("fn", () =>
        markEdgeErrorReported(json(500, { error: "already reported" })),
      )(request(), undefined);
      await withEdgeErrorReporting("fn", () => json(422, { code: "LOCKED" }))(
        request(),
        undefined,
      );
    });
    assertEquals(
      records.map((record) => [
        record.code,
        record.severity,
        record.retryable,
        record.message,
      ]),
      [
        ["SPLIT_FAILED", "error", false, "Failed to finalize splits"],
        ["SERVER_ERROR", "warning", true, "Temporary failure"],
      ],
    );
  },
);

Deno.test(
  "expected or background reports keep the right generic behaviour",
  async () => {
    const pending: Promise<unknown>[] = [];
    const runtime = globalThis as unknown as { EdgeRuntime?: unknown };
    const prior = runtime.EdgeRuntime;
    runtime.EdgeRuntime = {
      waitUntil: (task: Promise<unknown>) => pending.push(task),
    };
    try {
      const records = await captured(async () => {
        // An expected refusal does not explain a later 500.
        await withEdgeErrorReporting("fn", async () => {
          await reportEdgeFunctionError({
            functionName: "fn",
            error: "LOCKED",
            severity: "expected",
            code: "LOCKED",
          });
          return json(500, { code: "SERVER_ERROR" });
        })(request(), undefined);
        // A background error report does.
        await withEdgeErrorReporting("fn", () => {
          reportEdgeFunctionErrorInBackground({
            functionName: "fn",
            error: "RPC failed",
            code: "BACKGROUND",
          });
          return json(500, { code: "SERVER_ERROR" });
        })(request(), undefined);
        await Promise.all(pending);
      });
      assertEquals(
        records.map((record) => [record.code, record.severity]),
        [
          ["LOCKED", "expected"],
          ["SERVER_ERROR", "error"],
          ["BACKGROUND", "error"],
        ],
      );
    } finally {
      runtime.EdgeRuntime = prior;
    }
  },
);

Deno.test("concurrent requests keep their own reporting state", async () => {
  let releaseFirst: () => void = () => {};
  const firstReported = new Promise<void>(
    (resolve) => (releaseFirst = resolve),
  );
  const records = await captured(async () => {
    const handler = withEdgeErrorReporting("fn", async (req: Request) => {
      if (req.headers.get("x-request-id") === "a") {
        await reportEdgeFunctionError({
          functionName: "fn",
          error: "A failed",
          code: "A",
        });
        releaseFirst();
        return json(500, { code: "A_RESPONSE" });
      }
      await firstReported;
      return json(500, { code: "B_RESPONSE" });
    });
    await Promise.all([
      handler(request({ "x-request-id": "a" }), undefined),
      handler(request({ "x-request-id": "b" }), undefined),
    ]);
  });
  assertEquals(
    records.map((record) => [record.code, record.context.requestId]).sort(),
    [
      ["A", "a"],
      ["B_RESPONSE", "b"],
    ],
  );
});

Deno.test("a failing report never changes the response", async () => {
  await captured(
    async () => {
      const originalError = console.error;
      console.error = () => {};
      try {
        const response = await withEdgeErrorReporting("fn", () =>
          json(500, { code: "SERVER_ERROR" }),
        )(request(), undefined);
        assertEquals(response.status, 500);
        assertNotEquals(await response.text(), "");
      } finally {
        console.error = originalError;
      }
    },
    async () => {
      throw new Error("store unavailable");
    },
  );
});

Deno.test("a helper that reports and then throws is reported once", async () => {
  const records = await captured(async () => {
    const response = await withEdgeErrorReporting("fn", async () => {
      await reportEdgeFunctionError({ functionName: "fn", error: "guest lookup failed", code: "GUEST_LOOKUP_FAILED" });
      throw new Error("guest lookup failed");
    })(request(), undefined);
    assertEquals(response.status, 500);
  });
  assertEquals(records.map((record) => record.code), ["GUEST_LOOKUP_FAILED"]);
});

Deno.test("a mark survives a wrapper that rebuilds the response", async () => {
  const records = await captured(async () => {
    const rebuild = (inner: (req: Request) => Promise<Response>) => async (req: Request) => {
      const response = await inner(req);
      return new Response(response.body, { status: response.status, headers: response.headers });
    };
    await withEdgeErrorReporting("fn", rebuild(async () => {
      await reportEdgeFunctionError({ functionName: "fn", error: "AI unavailable", severity: "warning", code: "AI_DOWN" });
      return markEdgeErrorReported(json(503, { code: "AI_DOWN" }));
    }))(request(), undefined);
  });
  assertEquals(records.map((record) => record.code), ["AI_DOWN"]);
});

Deno.test(
  "a warning that explains the failure suppresses the generic 5xx report; degraded, info and expected reports do not",
  async () => {
    const reportThen = (
      severity: "warning" | "info" | "expected",
      recovery: "retrying" | "degraded" | undefined,
      answer: () => Response | Promise<Response>,
    ) =>
      withEdgeErrorReporting("fn", async () => {
        await reportEdgeFunctionError({
          functionName: "fn",
          error: new Error(`${severity} ${recovery ?? "none"}`),
          severity,
          code: `${severity.toUpperCase()}_${recovery ?? "NONE"}`.toUpperCase(),
          recovery,
        });
        return await answer();
      })(request(), undefined);
    const records = await captured(async () => {
      // The handler's warning is the report of this 503: stored once.
      await reportThen("warning", "retrying", () => json(503, { code: "SERVER_ERROR" }));
      await reportThen("warning", undefined, () => json(500, { code: "SERVER_ERROR" }));
      // A degraded fallback happened earlier and the request went on: it does
      // not explain a later failure.
      await reportThen("warning", "degraded", () => json(500, { code: "LATER_500" }));
      await reportThen("info", undefined, () => json(503, { code: "LATER_503" }));
      await reportThen("expected", undefined, () => json(500, { code: "LATER_AFTER_REFUSAL" }));
      // A thrown exception is still reported after any warning.
      await reportThen("warning", "degraded", () => {
        throw new Error("crashed after a fallback");
      });
      await reportThen("warning", "retrying", () => {
        throw new Error("crashed after a retryable warning");
      });
    });
    assertEquals(
      records.map((record) => [record.code, record.phase]),
      [
        ["WARNING_RETRYING", null],
        ["WARNING_NONE", null],
        ["WARNING_DEGRADED", null],
        ["LATER_500", "handled_server_error"],
        // An info report is logged only, never stored.
        ["LATER_503", "handled_server_error"],
        ["EXPECTED_NONE", null],
        ["LATER_AFTER_REFUSAL", "handled_server_error"],
        ["WARNING_DEGRADED", null],
        ["UNHANDLED_EXCEPTION", "unhandled_exception"],
        ["WARNING_RETRYING", null],
        ["UNHANDLED_EXCEPTION", "unhandled_exception"],
      ],
    );
  },
);
