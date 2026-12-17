/// <reference lib="deno.ns" />

// How the chat bots classify and report failures (shared/bot/error-reporting.ts):
// each failed tool call is reported once, refusals the conversation corrects
// are only counted, provider timeouts are warnings, and no report carries the
// user's text, names or the called function's response body.

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  type EdgeErrorRecord,
  setEdgeErrorTransportForTests,
} from "../shared/edge-error-alert.ts";
import {
  classifyBotToolResult,
  reportBotToolInvokeFailure,
  reportBotToolResultError,
} from "../shared/bot/error-reporting.ts";
import { runAnalyzeExpenseWithTimeout } from "../shared/bot/media-utils.ts";
import {
  e2e,
  type Json,
  loadWebhookHandler,
  SAVE_ARGS,
  type WebhookHandler,
  withBotBackend,
} from "./bot_e2e_harness.ts";

const USER = "674a78c1-0000-4000-8000-0000000000ff";

// Captures reports, including background ones.
async function captured(run: () => Promise<void>): Promise<EdgeErrorRecord[]> {
  const records: EdgeErrorRecord[] = [];
  const runtime = globalThis as unknown as { EdgeRuntime?: unknown };
  const prior = runtime.EdgeRuntime;
  const background: Promise<unknown>[] = [];
  runtime.EdgeRuntime = {
    waitUntil: (task: Promise<unknown>) => background.push(task),
  };
  setEdgeErrorTransportForTests(async (record) => {
    records.push(record);
  });
  try {
    await run();
    await Promise.all(background);
  } finally {
    setEdgeErrorTransportForTests(null);
    runtime.EdgeRuntime = prior;
  }
  return records;
}

function httpError(status: number, body: Json) {
  return {
    name: "FunctionsHttpError",
    message: "Edge Function returned a non-2xx status code",
    context: new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  };
}

Deno.test("tool results are classified by structure before wording", () => {
  // Production 2026-12-17: text sent with an attachment. A request this code
  // built wrongly stays an error.
  assertEquals(
    classifyBotToolResult({
      success: false,
      error: "Cannot process multiple input types simultaneously",
      status: 400,
    }),
    { severity: "error", code: "BOT_TOOL_INVALID_REQUEST" },
  );
  // A coded refusal of the user's file is counted only.
  assertEquals(
    classifyBotToolResult({
      success: false,
      error: "Image too large. Maximum 10MB",
      code: "FILE_TOO_LARGE",
      status: 400,
    }),
    { severity: "expected", code: "FILE_TOO_LARGE" },
  );
  // A coded 400 whose text reports a failure stays an error.
  assertEquals(
    classifyBotToolResult({
      success: false,
      error: "gemini-pro failed: unexpected response",
      code: "VALIDATION_ERROR",
      status: 400,
    })?.severity,
    "error",
  );
  assertEquals(
    classifyBotToolResult({
      success: false,
      error: "AI service is temporarily experiencing high demand.",
      code: "AI_TEMPORARILY_UNAVAILABLE",
      status: 503,
    }),
    { severity: "warning", code: "AI_TEMPORARILY_UNAVAILABLE" },
  );
  // Operation-guard outcomes.
  assertEquals(
    classifyBotToolResult({
      error: "A different change was already made.",
      outcome_unknown: true,
      operation_conflict: true,
    })?.severity,
    "expected",
  );
  assertEquals(
    classifyBotToolResult({ error: "Not confirmed.", outcome_unknown: true }),
    {
      severity: "error",
      code: "BOT_OPERATION_OUTCOME_UNKNOWN",
      persistence: "unknown",
    },
  );
  assertEquals(
    classifyBotToolResult({ error: "Not started.", not_executed: true })?.code,
    "BOT_OPERATION_NOT_STARTED",
  );
  // Wording: refusals the model corrects are counted; failures are errors.
  assertEquals(
    classifyBotToolResult({
      error: "More than one wallet named 'Cash' exists in the selected scope.",
    })?.severity,
    "expected",
  );
  assertEquals(
    classifyBotToolResult({
      error: '"Ana" does not match exactly one member of this space.',
    })?.severity,
    "expected",
  );
  assertEquals(
    classifyBotToolResult({ error: "Failed to save budget" })?.severity,
    "error",
  );
  assertEquals(
    classifyBotToolResult({ error: "x", _backend_failure_reported: true }),
    null,
  );
  assertEquals(classifyBotToolResult({ success: true }), null);
});

Deno.test("a refusal is counted without the names it quotes", async () => {
  const records = await captured(async () => {
    await reportBotToolResultError({
      functionName: "telegram-ai-bot",
      toolName: "update_wallet",
      toolResult: {
        error: "Wallet 'Ana savings' was not found in the selected scope.",
      },
      userId: USER,
    });
  });
  assertEquals(records.length, 1);
  assertEquals(records[0].severity, "expected");
  assertEquals(records[0].code, "BOT_TOOL_REFUSED");
  assertEquals(records[0].message.includes("Ana"), false);
  assert(records[0].userHash, "the affected user is counted");
});

Deno.test(
  "a backend call is classified by its status and never records the body",
  async () => {
    const body = {
      success: false,
      code: "VALIDATION_ERROR",
      error: "Invalid category",
      data: { merchant: "Baluard", amount_cents: 145 },
    };
    const records = await captured(async () => {
      for (const status of [422, 500, 401]) {
        await reportBotToolInvokeFailure({
          functionName: "telegram-ai-bot",
          toolName: "add_transaction",
          targetFunction: "save-expense",
          formatted: "Invalid category",
          error: httpError(status, body),
          userId: USER,
        });
      }
      // Not sent: the network failed before the function answered.
      await reportBotToolInvokeFailure({
        functionName: "telegram-ai-bot",
        toolName: "delete_transaction",
        targetFunction: "delete-expense",
        formatted: "Failed to send a request to the Edge Function",
        error: { name: "FunctionsFetchError", message: "fetch failed" },
      });
      // Refused by code before anything was sent.
      await reportBotToolInvokeFailure({
        functionName: "telegram-ai-bot",
        toolName: "delete_transaction",
        targetFunction: "delete-expense",
        formatted: "Invalid transaction id.",
        error: "Invalid transaction id.",
      });
    });
    const byStatus = (status: number) =>
      records.find((record) => record.context.httpStatus === status);
    assertEquals(byStatus(422)?.severity, "expected");
    assertEquals(byStatus(422)?.context.targetCode, "VALIDATION_ERROR");
    // The called function reports its own server error.
    assertEquals(byStatus(500)?.severity, "warning");
    // A rejected internal key is a configuration failure.
    assertEquals(byStatus(401)?.severity, "error");
    const deletes = records.filter(
      (record) => record.context.toolName === "delete_transaction",
    );
    assertEquals(deletes.map((record) => record.severity).sort(), [
      "error",
      "expected",
    ]);
    for (const record of records) {
      assertEquals("targetResponseBody" in record.context, false);
      assertEquals(JSON.stringify(record).includes("Baluard"), false);
    }
  },
);

Deno.test({
  name: "an analysis timeout is a warning of the bot that ran it",
  // The analysis left running is abandoned, as in production.
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const timeoutText =
      "The image is taking longer than expected to process. Please try again with a clearer photo.";
    let result: Record<string, unknown> = {};
    const records = await captured(async () => {
      result = await runAnalyzeExpenseWithTimeout(
        {
          userId: USER,
          image: { data: "", contentType: "image/jpeg" },
        },
        undefined,
        10,
        timeoutText,
        {
          logPrefix: "telegram-ai-bot",
          merchantEnrichment: {
            supabase: {
              from: () => {
                throw new Error("resolver switch unavailable");
              },
              rpc: () => Promise.resolve({ data: null, error: null }),
            },
          },
          // deno-lint-ignore no-explicit-any
          analyze: (() => new Promise(() => {})) as any,
        },
      );
    });
    assertEquals(result.error, timeoutText);
    assertEquals(records.length, 1);
    assertEquals(records[0].functionName, "telegram-ai-bot");
    assertEquals(records[0].severity, "warning");
    assertEquals(records[0].code, "BOT_ANALYSIS_TIMEOUT");
    // Reported where it happened, so the tool result is not reported again.
    assertEquals(classifyBotToolResult(result), null);
  },
});

Deno.test(
  "an unlinked Telegram chat is not a context lookup error",
  async () => {
    const source = await Deno.readTextFile(
      new URL("../telegram-ai-bot/index.ts", import.meta.url),
    );
    const lookup = source.indexOf('.rpc("get_telegram_context"');
    assert(lookup >= 0);
    const call = source.slice(lookup, source.indexOf(";", lookup));
    // .single() turns "no row" into PGRST116, reported for every new user.
    assert(call.includes(".maybeSingle()"), call);
  },
);

let whatsapp: WebhookHandler | null = null;

e2e(
  "a refused save is reported once, as expected, without the response body",
  async () => {
    const records = await captured(async () => {
      await withBotBackend(
        {
          model: [
            { calls: [{ name: "add_transaction", args: SAVE_ARGS }] },
            { text: "No se pudo guardar." },
          ],
          verifier: [{}],
          saveExpense: {
            status: 422,
            body: {
              success: false,
              code: "VALIDATION_ERROR",
              error: "Invalid category",
            },
          },
        },
        async () => {
          whatsapp ??= await loadWebhookHandler(
            "../twilio-whatsapp-ai-bot/index.ts",
          );
          const response = await whatsapp(
            new Request("https://bot.test.invalid/twilio-whatsapp-ai-bot", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer test-user-jwt",
              },
              body: JSON.stringify({
                client_message_id: crypto.randomUUID(),
                message: "Baluard, 1,45 €",
              }),
            }),
          );
          assertEquals(response.status, 200);
          await response.body?.cancel();
        },
      );
    });
    const saveReports = records.filter(
      (record) => record.context.toolName === "add_transaction",
    );
    assertEquals(saveReports.length, 1, JSON.stringify(saveReports));
    assertEquals(saveReports[0].severity, "expected");
    assertEquals(saveReports[0].code, "BOT_TOOL_BACKEND_REFUSED");
    assertEquals("targetResponseBody" in saveReports[0].context, false);
  },
);

Deno.test("reported tool errors drop quoted names but keep the diagnostic", async () => {
  const { withoutQuotedText } = await import("../shared/bot/error-reporting.ts");
  assertEquals(
    withoutQuotedText(`Failed to update wallet "Ahorro de Ana": database timeout`),
    "Failed to update wallet […]: database timeout",
  );
  assertEquals(withoutQuotedText("Can't move 'Привет' to «Café»"), "Can't move […] to […]");
  assertEquals(withoutQuotedText("Database unavailable"), "Database unavailable");
});
