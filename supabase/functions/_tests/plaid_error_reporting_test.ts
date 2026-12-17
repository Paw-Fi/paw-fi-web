/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import { PlaidError } from "../shared/plaid-client.ts";
import { classifyPlaidFailure } from "../shared/plaid-error-report.ts";

Deno.test("Plaid user-action states are expected, not errors", () => {
  for (const code of ["ITEM_LOGIN_REQUIRED", "NO_ACCOUNTS", "ITEM_LOCKED"]) {
    assertEquals(
      classifyPlaidFailure(new PlaidError("relink", code, "ITEM_ERROR")),
      { severity: "expected", retryable: false, plaidCode: code },
    );
  }
});

Deno.test("Plaid and institution outages are retryable warnings", () => {
  assertEquals(
    classifyPlaidFailure(
      new PlaidError("down", "INSTITUTION_DOWN", "INSTITUTION_ERROR"),
    ),
    { severity: "warning", retryable: true, plaidCode: "INSTITUTION_DOWN" },
  );
  assertEquals(
    classifyPlaidFailure(
      new PlaidError("rate", "INSTITUTION_RATE_LIMIT", "RATE_LIMIT_EXCEEDED"),
    ).severity,
    "warning",
  );
  assertEquals(
    classifyPlaidFailure(
      new PlaidError("internal", "INTERNAL_SERVER_ERROR", "API_ERROR"),
    ).severity,
    "warning",
  );
  assertEquals(
    classifyPlaidFailure(
      new PlaidError("not ready", "PRODUCT_NOT_READY", "ITEM_ERROR"),
    ).severity,
    "warning",
  );
});

Deno.test("Plaid request defects and unknown failures are errors", () => {
  assertEquals(
    classifyPlaidFailure(
      new PlaidError("bad", "INVALID_FIELD", "INVALID_REQUEST"),
    ),
    { severity: "error", retryable: false, plaidCode: "INVALID_FIELD" },
  );
  assertEquals(
    classifyPlaidFailure({ code: "23505", message: "duplicate key" }),
    { severity: "error", retryable: false, plaidCode: null },
  );
  assertEquals(classifyPlaidFailure(new Error("boom")).severity, "error");
});

Deno.test("bank transport failures are retryable warnings", () => {
  assertEquals(
    classifyPlaidFailure(new TypeError("error sending request: fetch failed")),
    { severity: "warning", retryable: true, plaidCode: null },
  );
});

const read = (path: string) =>
  Deno.readTextFile(new URL(path, import.meta.url));

function reportBlockAfter(source: string, marker: string): string {
  const start = source.indexOf(marker);
  assert(start >= 0, `missing marker: ${marker}`);
  const report = source.indexOf("reportEdgeFunctionError", start);
  assert(report >= 0, `no report after: ${marker}`);
  return source.slice(report, source.indexOf("});", report));
}

Deno.test(
  "sync transport failure is a retrying warning; exhaustion is an error",
  async () => {
    const syncSource = await read("../plaid-sync-transactions/index.ts");
    const transport = reportBlockAfter(
      syncSource,
      'summary.errorCode = "SYNC_NETWORK_ERROR"',
    );
    assertStringIncludes(transport, "Bank sync transport failed after retries");
    assertStringIncludes(transport, 'severity: "warning"');
    assertStringIncludes(transport, 'recovery: "retrying"');
    assertStringIncludes(transport, "retryable: true");

    const timeout = reportBlockAfter(
      syncSource,
      'summary.errorCode = "SYNC_DATABASE_TIMEOUT"',
    );
    assertStringIncludes(timeout, 'severity: "warning"');

    const cursorReset = reportBlockAfter(
      syncSource,
      'summary.errorCode = "CURSOR_RESET_FAILED"',
    );
    assertStringIncludes(cursorReset, 'code: "CURSOR_RESET_FAILED"');

    const lock = reportBlockAfter(
      syncSource,
      'summary.errorCode = "LOCK_ACQUIRE_FAILED"',
    );
    assertStringIncludes(lock, 'code: "LOCK_ACQUIRE_FAILED"');

    const processorSource = await read("../bank-sync-processor/index.ts");
    const exhausted = reportBlockAfter(
      processorSource,
      'failureUpdate.status === "failed"',
    );
    assertStringIncludes(exhausted, 'severity: "error"');
    assertStringIncludes(exhausted, 'code: "BANK_SYNC_JOB_EXHAUSTED"');
    assertStringIncludes(exhausted, 'recovery: "failed"');
  },
);

Deno.test(
  "invalid webhook signatures are counted as expected refusals",
  async () => {
    const webhookSource = await read("../plaid-webhook/index.ts");
    const refusal = webhookSource.slice(
      webhookSource.indexOf("if (!verificationResult.valid)"),
      webhookSource.indexOf("Invalid webhook signature"),
    );
    assertStringIncludes(refusal, "reportEdgeFunctionErrorInBackground");
    assertStringIncludes(refusal, 'severity: "expected"');
    assertStringIncludes(refusal, "PLAID_WEBHOOK_SIGNATURE_INVALID");
  },
);

Deno.test(
  "Plaid edge functions are wrapped by the request reporter",
  async () => {
    for (const name of [
      "bank-sync-processor",
      "plaid-create-link-token",
      "plaid-exchange-public-token",
      "plaid-item-control",
      "plaid-maintenance",
      "plaid-sync-transactions",
      "plaid-user-offboarding-cleanup",
      "plaid-webhook",
    ]) {
      const source = await read(`../${name}/index.ts`);
      // Inside withCors where present: withCors rebuilds the Response and
      // would drop markEdgeErrorReported.
      assert(
        source.includes(`Deno.serve(withEdgeErrorReporting("${name}"`) ||
          source.includes(
            `Deno.serve(withCors(withEdgeErrorReporting<void>("${name}"`,
          ),
        `${name} is not wrapped`,
      );
    }
  },
);
