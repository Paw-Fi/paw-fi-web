/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertStrictEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

import {
  markServerErrorReported,
  recordServerErrorResponse,
  withServerErrorReporting,
} from "../update-expense/server-error-reporting.ts";

interface CapturedReport {
  functionName: string;
  error: unknown;
  context?: Record<string, unknown>;
}

function captureReports() {
  const reports: CapturedReport[] = [];
  const report = (input: CapturedReport) => {
    reports.push(input);
    return Promise.resolve(true);
  };
  return { reports, report };
}

function jsonError(status: number, error: string, code: string) {
  return recordServerErrorResponse(
    new Response(JSON.stringify({ success: false, error, code }), { status }),
    { message: error, code },
  );
}

const request = new Request("https://example.test/update-expense", {
  method: "POST",
});

Deno.test(
  "handled 5xx responses are reported once with safe context",
  async () => {
    const { reports, report } = captureReports();
    const original = jsonError(500, "Failed to update expense", "SERVER_ERROR");
    const handler = withServerErrorReporting(() => original, report);

    const response = await handler(request);

    assertStrictEquals(response, original);
    assertEquals(response.status, 500);
    assertEquals(await response.json(), {
      success: false,
      error: "Failed to update expense",
      code: "SERVER_ERROR",
    });
    assertEquals(reports.length, 1);
    assertEquals(reports[0].functionName, "update-expense");
    assertEquals(
      (reports[0].error as Error).message,
      "Failed to update expense",
    );
    assertEquals(reports[0].context, {
      phase: "handled_server_error",
      status: 500,
      code: "SERVER_ERROR",
    });
  },
);

Deno.test("untagged 5xx responses are still reported by status", async () => {
  const { reports, report } = captureReports();
  const handler = withServerErrorReporting(
    () => new Response("boom", { status: 503 }),
    report,
  );

  const response = await handler(request);

  assertEquals(response.status, 503);
  assertEquals(reports.length, 1);
  assertEquals((reports[0].error as Error).message, "HTTP 503");
  assertEquals(reports[0].context, {
    phase: "handled_server_error",
    status: 503,
    code: null,
  });
});

Deno.test(
  "responses already reported at their source are not reported again",
  async () => {
    const { reports, report } = captureReports();
    const handler = withServerErrorReporting(
      () =>
        markServerErrorReported(
          jsonError(500, "Failed to finalize expense splits", "SERVER_ERROR"),
        ),
      report,
    );

    const response = await handler(request);

    assertEquals(response.status, 500);
    assertEquals(reports.length, 0);
  },
);

Deno.test("success and client-error responses are not reported", async () => {
  for (const status of [200, 400, 401, 403, 404, 405, 409, 422]) {
    const { reports, report } = captureReports();
    const handler = withServerErrorReporting(
      () => jsonError(status, "Validation failed", "VALIDATION_ERROR"),
      report,
    );

    const response = await handler(request);

    assertEquals(response.status, status);
    assertEquals(reports.length, 0, `status ${status} must not report`);
  }
});

Deno.test(
  "a failing reporter never changes the response contract",
  async () => {
    const original = jsonError(500, "Failed to update expense", "SERVER_ERROR");
    const handler = withServerErrorReporting(
      () => original,
      () => Promise.reject(new Error("alert sink down")),
    );

    const response = await handler(request);

    assertStrictEquals(response, original);
    assertEquals(response.status, 500);
  },
);

const updateExpenseSource = await Deno.readTextFile(
  new URL("../update-expense/handler.ts", import.meta.url),
);

Deno.test("update-expense wires handled 5xx reporting inside CORS", () => {
  assertStringIncludes(
    updateExpenseSource,
    "withCors(\n    withServerErrorReporting(",
  );
  assertStringIncludes(updateExpenseSource, "recordServerErrorResponse(");
});

Deno.test(
  "update-expense reports the split commit failure with its RPC error",
  () => {
    const splitFailure = updateExpenseSource.slice(
      updateExpenseSource.indexOf("if (commitSplitError) {"),
      updateExpenseSource.indexOf("} else if (shouldCleanupPreviousSplitGroup"),
    );
    assertStringIncludes(splitFailure, "await reportEdgeFunctionError({");
    assertStringIncludes(splitFailure, "error: commitSplitError,");
    assertStringIncludes(splitFailure, 'phase: "commit_split_write"');
    assertStringIncludes(splitFailure, "markServerErrorReported(");
    assertStringIncludes(splitFailure, '"Failed to finalize expense splits"');
  },
);

Deno.test(
  "update-expense marks the unhandled-error report to avoid duplicates",
  () => {
    const catchBlock = updateExpenseSource.slice(
      updateExpenseSource.indexOf('step: "unhandled"'),
    );
    assertStringIncludes(catchBlock, "markServerErrorReported(");
  },
);
