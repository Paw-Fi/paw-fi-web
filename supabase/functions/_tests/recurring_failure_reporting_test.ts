import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type EdgeErrorRecord,
  setEdgeErrorTransportForTests,
} from "../shared/edge-error-alert.ts";
import { classifyRecurringFailure } from "../shared/recurring-failure-reporting.ts";

Deno.test(
  "recurring failures: refusals are expected, outages warnings, defects errors",
  () => {
    const answer = { status: 503, code: "SERVER_ERROR" };
    assertEquals(
      classifyRecurringFailure(
        { code: "P0001", message: "OCCURRENCE_CONFLICT" },
        { status: 400, code: "OCCURRENCE_CONFLICT" },
      ),
      {
        severity: "expected",
        code: "OCCURRENCE_CONFLICT",
        retryable: false,
        persistence: "not_persisted",
      },
    );
    for (const code of [
      "40001",
      "40P01",
      "57014",
      "08006",
      "53300",
      "PGRST003",
    ]) {
      assertEquals(
        classifyRecurringFailure({ code, message: "busy" }, answer),
        {
          severity: "warning",
          code: "RECURRING_DATABASE_UNAVAILABLE",
          retryable: true,
          persistence: "not_persisted",
        },
        code,
      );
    }
    // No database answer: the write may have committed.
    assertEquals(
      classifyRecurringFailure(
        { message: "FetchError: down", code: "" },
        answer,
      ),
      {
        severity: "warning",
        code: "RECURRING_DATABASE_UNREACHABLE",
        retryable: true,
        persistence: "unknown",
      },
    );
    // Retried forever although it can never succeed.
    for (const error of [
      { code: "P0001", message: "OCCURRENCE_FAILED" },
      { code: "P0001", message: "RECURRING_STOPPED_RULE_CHANGE" },
      { code: "PGRST202", message: "function not found" },
      { code: "23514", message: "violates check constraint" },
    ]) {
      assertEquals(
        classifyRecurringFailure(error, answer).severity,
        "error",
        error.code,
      );
    }
    assertEquals(classifyRecurringFailure(new TypeError("bug"), answer), {
      severity: "error",
      code: "RECURRING_UNEXPECTED_EXCEPTION",
      retryable: true,
      persistence: "unknown",
    });
    // A read that answers an unexpected failure with 400 is not a refusal.
    assertEquals(
      classifyRecurringFailure(
        { code: "57014", message: "timeout" },
        { status: 400, code: "OCCURRENCE_FAILED", refusal: false },
      ).severity,
      "warning",
    );
  },
);

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const urlOf = (input: string | URL | Request) =>
  typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;

Deno.test(
  "recurring HTTP handlers report each failure once, classified, without row data",
  async () => {
    const originalServe = Deno.serve;
    const originalFetch = globalThis.fetch;
    const env = [
      "SUPABASE_URL",
      "SUPABASE_SERVICE_ROLE_KEY",
      "INTERNAL_SERVICE_SECRET",
    ];
    const prior = env.map((name) => Deno.env.get(name));
    let handler: (req: Request) => Response | Promise<Response> = () =>
      new Response();
    Deno.serve = ((callback: typeof handler) => {
      handler = callback;
    }) as typeof Deno.serve;
    Deno.env.set("SUPABASE_URL", "https://test.invalid");
    Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-only-service-key");
    Deno.env.set("INTERNAL_SERVICE_SECRET", "test-only-internal-secret");
    const records: EdgeErrorRecord[] = [];
    setEdgeErrorTransportForTests((record) => {
      records.push(record);
      return Promise.resolve();
    });
    const user = "00000000-0000-4000-8000-000000000001";
    const series = "00000000-0000-4000-8000-000000000002";
    const body = {
      userId: user,
      recurringId: series,
      scheduledOccurrenceDate: "2024-09-24",
      paidDate: "2024-09-23",
      amount: 117.6,
      idempotencyKey: "test-occurrence",
    };
    const request = (payload: unknown) =>
      new Request("https://test.invalid", {
        method: "POST",
        headers: { "X-Moneko-Internal-Key": "test-only-internal-secret" },
        body: typeof payload === "string" ? payload : JSON.stringify(payload),
      });
    const answer = (status: number, payload: unknown) => () =>
      Promise.resolve(json(payload, status));
    // Background reports settle within a few ticks; wait, then take them all.
    const take = async () => {
      for (let tick = 0; tick < 20; tick++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      return records.splice(0);
    };

    try {
      for (const [path, phase] of [
        ["confirm-recurring-occurrence", "confirm_occurrence"],
        ["update-recurring-occurrence", "update_occurrence"],
        ["unconfirm-recurring-occurrence", "unconfirm_occurrence"],
        ["skip-recurring-occurrence", "skip_occurrence"],
        ["save-recurring-occurrence-override", "save_occurrence_override"],
      ]) {
        await import(new URL(`../${path}/index.ts`, import.meta.url).href);

        globalThis.fetch = answer(500, {
          code: "40001",
          message: "serialization",
        });
        assertEquals((await handler(request(body))).status, 503, path);
        let reports = await take();
        assertEquals(
          reports.length,
          1,
          `${path}: one report, no generic duplicate`,
        );
        assertEquals(reports[0].functionName, path);
        assertEquals(reports[0].severity, "warning", path);
        assertEquals(reports[0].code, "RECURRING_DATABASE_UNAVAILABLE", path);
        assertEquals(reports[0].phase, phase, path);
        assertEquals(reports[0].persistence, "not_persisted", path);
        assertEquals(reports[0].retryable, true, path);

        globalThis.fetch = () => Promise.reject(new Error("transport down"));
        assertEquals((await handler(request(body))).status, 503, path);
        reports = await take();
        assertEquals(reports.length, 1, path);
        assertEquals(reports[0].severity, "warning", path);
        assertEquals(reports[0].persistence, "unknown", path);

        globalThis.fetch = answer(400, {
          code: "23514",
          message: "new row violates check constraint",
          details: "Failing row contains (Secret Merchant, 11760).",
        });
        assertEquals((await handler(request(body))).status, 503, path);
        reports = await take();
        assertEquals(reports.length, 1, path);
        assertEquals(reports[0].severity, "error", path);
        assertEquals(reports[0].code, "RECURRING_DATABASE_FAILURE", path);
        assertEquals(
          JSON.stringify(reports[0]).includes("Secret Merchant"),
          false,
          `${path}: failing row data is not reported`,
        );

        globalThis.fetch = answer(400, {
          code: "P0001",
          message: "OCCURRENCE_CONFLICT",
        });
        const conflict = await handler(request(body));
        assertEquals(conflict.status, 400, path);
        assertEquals((await conflict.json()).code, "OCCURRENCE_CONFLICT", path);
        reports = await take();
        assertEquals(reports.length, 1, path);
        assertEquals(reports[0].severity, "expected", path);
        assertEquals(reports[0].code, "OCCURRENCE_CONFLICT", path);

        globalThis.fetch = answer(200, { duplicate: false });
        assertEquals((await handler(request(body))).status, 200, path);
        assertEquals((await handler(request("{"))).status, 400, path);
        assertEquals(await take(), [], `${path}: success and bad input`);
      }

      await import(
        new URL("../list-recurring-occurrences/index.ts", import.meta.url).href
      );
      globalThis.fetch = answer(500, { code: "57014", message: "timeout" });
      const batch = await handler(
        request({
          userId: user,
          recurringIds: [
            series,
            "00000000-0000-4000-8000-000000000003",
            "00000000-0000-4000-8000-000000000004",
          ],
        }),
      );
      assertEquals(batch.status, 200);
      let reports = await take();
      assertEquals(reports.length, 1, "one report per failed batch");
      assertEquals(reports[0].severity, "warning");
      assertEquals(reports[0].phase, "list_occurrences");
      globalThis.fetch = answer(400, {
        code: "P0001",
        message: "OCCURRENCE_UNAUTHORIZED",
      });
      assertEquals(
        (await handler(request({ userId: user, recurringId: series }))).status,
        403,
      );
      assertEquals(await take(), [], "read refusals are not reported");

      await import(new URL("../recurring-read/index.ts", import.meta.url).href);
      globalThis.fetch = (input) =>
        Promise.resolve(
          urlOf(input).includes("list_recurring_series_lifecycle_context_v1")
            ? json({ code: "08006", message: "connection lost" }, 503)
            : json({ id: series, recurrence_rule: {} }, 200),
        );
      const detail = await handler(
        request({
          operation: "getSeries",
          userId: user,
          recurringId: series,
        }),
      );
      assertEquals(detail.status, 503);
      assertEquals(await detail.json(), {
        success: false,
        code: "SERVER_ERROR",
      });
      reports = await take();
      assertEquals(
        reports.length,
        1,
        "lifecycle context failure reported once",
      );
      assertEquals(reports[0].severity, "warning");
      assertEquals(reports[0].phase, "read_lifecycle_context");
      assertEquals(reports[0].context.databaseCode, "08006");

      await import(
        new URL("../delete-recurring-template/index.ts", import.meta.url).href
      );
      assertEquals((await handler(request("{"))).status, 400);
      assertEquals(await take(), [], "malformed delete is a bad request");
      globalThis.fetch = answer(500, { code: "40P01", message: "deadlock" });
      assertEquals(
        (await handler(request({ userId: user, recurringId: series }))).status,
        500,
      );
      reports = await take();
      assertEquals(reports.length, 1);
      assertEquals(reports[0].severity, "warning");
      assertEquals(reports[0].phase, "delete_series");
    } finally {
      setEdgeErrorTransportForTests(null);
      Deno.serve = originalServe;
      globalThis.fetch = originalFetch;
      env.forEach((name, i) =>
        prior[i] == null
          ? Deno.env.delete(name)
          : Deno.env.set(name, prior[i]!),
      );
    }
  },
);
