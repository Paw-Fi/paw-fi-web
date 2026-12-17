/// <reference lib="deno.ns" />

import {
  type EdgeErrorPersistence,
  type EdgeErrorSeverity,
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
} from "../edge-error-alert.ts";
import { readInvokeErrorResponseDetails } from "../formatting-helpers.ts";

// How a bot reports failures (see shared/edge-error-alert.ts for severities):
// - a failure the model can correct or the user caused (invalid arguments,
//   an ambiguous name, a business refusal) is expected: counted only;
// - a provider timeout or a retryable backend answer is a warning;
// - anything else is an error.
// Each tool call's failure is reported once: where the backend call failed,
// otherwise from the tool result.

type ToolFailureSeverity = Extract<
  EdgeErrorSeverity,
  "error" | "warning" | "expected"
>;

export type BotToolInvokeFailureParams = {
  functionName: string;
  traceId?: string;
  toolName: string;
  targetFunction: string;
  formatted: string;
  error?: unknown;
  /** Counted as an affected user through a one-way hash only. */
  userId?: string | null;
  context?: Record<string, unknown>;
};

export type BotBackendErrorParams = {
  functionName: string;
  phase: string;
  error: unknown;
  traceId?: string;
  severity?: EdgeErrorSeverity;
  code?: string;
  retryable?: boolean;
  persistence?: EdgeErrorPersistence;
  /** Counted as an affected user through a one-way hash only. */
  userId?: string | null;
  context?: Record<string, unknown>;
};

export type BotToolResultClassification = {
  severity: ToolFailureSeverity;
  code: string;
  persistence?: EdgeErrorPersistence;
};

export function getInvokeHttpStatus(error: unknown): number | undefined {
  const candidate = error as Record<string, any> | null | undefined;
  const contextStatus = candidate?.context?.status;
  if (typeof contextStatus === "number") return contextStatus;
  const status = candidate?.status;
  return typeof status === "number" ? status : undefined;
}

export async function reportBotBackendError({
  functionName,
  phase,
  error,
  traceId,
  severity,
  code,
  retryable,
  persistence,
  userId,
  context,
}: BotBackendErrorParams): Promise<boolean> {
  try {
    return await reportEdgeFunctionError({
      functionName,
      error,
      ...(severity ? { severity } : {}),
      ...(code ? { code } : {}),
      ...(retryable !== undefined ? { retryable } : {}),
      ...(persistence ? { persistence } : {}),
      ...(userId ? { userId } : {}),
      context: {
        phase,
        ...(traceId ? { traceId } : {}),
        ...context,
      },
    });
  } catch (reportError) {
    console.error(`[${functionName}] reportEdgeFunctionError failed`, {
      phase,
      traceId,
      error: String(reportError),
    });
    return false;
  }
}

// Refusals that quote a name the user or the model gave. They are corrected
// in the conversation, so they are counted, never treated as defects.
const EXPECTED_REFUSAL_PHRASES = [
  "does not match exactly one member",
  "is listed more than once",
  "value of 0 or more",
  "a default split must give",
  "only supported between wallets with the same currency",
];

/** Message-based classification of a tool error; null when there is none. */
export function classifyBotToolResultError(
  error: unknown,
): "error" | "expected" | null {
  if (error == null) return null;
  const message = error instanceof Error
    ? error.message
    : typeof error === "string"
    ? error
    : String(error);
  if (!message.trim()) return null;
  if (looksLikeFailure(message)) return "error";
  const lower = message.toLowerCase();
  if (
    /required|invalid|not found|no matching|no pending|no updates|no longer available|select a|choose a|provide |confirmation required|do not have access|don't have access|permission|only space|already exists|cannot have|must be|unknown space|more than one wallet named/i
      .test(message) ||
    EXPECTED_REFUSAL_PHRASES.some((phrase) => lower.includes(phrase))
  ) {
    return "expected";
  }
  return "error";
}

/** True when a tool error is an application failure, not a refusal. */
export function shouldReportBotToolResultError(error: unknown): boolean {
  return classifyBotToolResultError(error) === "error";
}

/**
 * Classifies a failed tool result from its structure first (operation-guard
 * markers, the analysis status and code), then from its message. Null when
 * there is nothing to report.
 */
export function classifyBotToolResult(
  toolResult: unknown,
): BotToolResultClassification | null {
  const result = toolResult as Record<string, unknown> | null | undefined;
  if (!result || typeof result !== "object") return null;
  if (result._backend_failure_reported === true) return null;
  const error = result.error;
  if (error == null || (typeof error === "string" && !error.trim())) {
    return null;
  }
  // A different change already ran under this operation: the model repeated
  // a call with other values. Nothing new was changed.
  if (result.operation_conflict === true) {
    return {
      severity: "expected",
      code: "BOT_OPERATION_CONFLICT",
      persistence: "not_persisted",
    };
  }
  if (result.outcome_unknown === true) {
    return {
      severity: "error",
      code: "BOT_OPERATION_OUTCOME_UNKNOWN",
      persistence: "unknown",
    };
  }
  // The operation could not be claimed, so it did not run.
  if (result.not_executed === true) {
    return {
      severity: "error",
      code: "BOT_OPERATION_NOT_STARTED",
      persistence: "not_persisted",
    };
  }
  const status = typeof result.status === "number" ? result.status : null;
  const code = typeof result.code === "string" && result.code.trim()
    ? result.code.trim().slice(0, 64)
    : null;
  if (status !== null && status >= 500) {
    const transient = status === 503 || status === 504 ||
      code === "AI_TEMPORARILY_UNAVAILABLE";
    return {
      severity: transient ? "warning" : "error",
      code: code ?? `BOT_TOOL_HTTP_${status}`,
    };
  }
  if (status !== null && status >= 400) {
    // A coded refusal is about the user's input. One without a code is a
    // request this code built wrongly, such as text sent with an attachment.
    if (!code) return { severity: "error", code: "BOT_TOOL_INVALID_REQUEST" };
    return looksLikeFailure(String(error))
      ? { severity: "error", code }
      : { severity: "expected", code };
  }
  const severity = classifyBotToolResultError(error);
  if (!severity) return null;
  return {
    severity,
    code: severity === "expected" ? "BOT_TOOL_REFUSED" : "BOT_TOOL_FAILED",
  };
}

/** True when a tool result is an application failure to report as an error. */
export function shouldReportBotToolResult(toolResult: unknown): boolean {
  return classifyBotToolResult(toolResult)?.severity === "error";
}

/** Reports a failed tool result once, classified. Resolves true when reported. */
export async function reportBotToolResultError(params: {
  functionName: string;
  traceId?: string;
  toolName: string;
  toolResult: unknown;
  userId?: string | null;
}): Promise<boolean> {
  const classification = classifyBotToolResult(params.toolResult);
  if (!classification) return false;
  const { severity, code, persistence } = classification;
  if (severity === "expected") {
    // A refusal can quote names the user gave: only its code is recorded.
    reportEdgeFunctionErrorInBackground({
      functionName: params.functionName,
      error: new Error(`${params.toolName} refused the request (${code})`),
      severity,
      code,
      ...(persistence ? { persistence } : {}),
      ...(params.userId ? { userId: params.userId } : {}),
      context: {
        phase: "tool_result",
        toolName: params.toolName,
        ...(params.traceId ? { traceId: params.traceId } : {}),
      },
    });
    return true;
  }
  const rawError = (params.toolResult as Record<string, unknown>).error;
  return await reportBotBackendError({
    functionName: params.functionName,
    phase: "tool_result",
    ...(params.traceId ? { traceId: params.traceId } : {}),
    error: typeof rawError === "string" ? withoutQuotedText(rawError) : rawError,
    severity,
    code,
    ...(severity === "warning" ? { retryable: true } : {}),
    ...(persistence ? { persistence } : {}),
    userId: params.userId,
    context: { toolName: params.toolName },
  });
}

// Tool and backend messages quote what the user named (a wallet, a member, a
// merchant). Quoted spans are dropped from reported text; the rest stays as
// diagnostics. An apostrophe inside a word ("don't") is not a quote.
export function withoutQuotedText(message: string): string {
  const quotes = new Set(['"', "'", "“", "”", "‘", "’", "«", "»", "`"]);
  const characters = Array.from(message);
  const isWordCharacter = (value: string | undefined) =>
    value !== undefined && value.toLowerCase() !== value.toUpperCase();
  let result = "";
  let inside = false;
  characters.forEach((character, index) => {
    const apostrophe = (character === "'" || character === "’") &&
      isWordCharacter(characters[index - 1]) &&
      isWordCharacter(characters[index + 1]);
    if (quotes.has(character) && !apostrophe) {
      if (!inside) result += "[…]";
      inside = !inside;
      return;
    }
    if (!inside) result += character;
  });
  return result;
}

export async function reportBotToolInvokeFailure({
  functionName,
  traceId,
  toolName,
  targetFunction,
  formatted,
  error,
  userId,
  context,
}: BotToolInvokeFailureParams): Promise<boolean> {
  try {
    const responseDetails = await readInvokeErrorResponseDetails(error);
    const httpStatus = responseDetails?.status ?? getInvokeHttpStatus(error);
    const { severity, code } = classifyInvokeFailure(httpStatus, formatted);
    const targetCode = readResponseCode(responseDetails?.body);
    const report = {
      functionName,
      error: new Error(`${targetFunction} failed: ${withoutQuotedText(formatted)}`),
      severity,
      code,
      phase: `tool:${toolName}`,
      ...(severity === "warning" ? { retryable: true } : {}),
      ...(userId ? { userId } : {}),
      // The response body is not recorded: it can hold the user's
      // transactions. Its machine code is enough to find the cause.
      context: {
        ...(traceId ? { traceId } : {}),
        step: `tool:${toolName}`,
        toolName,
        targetFunction,
        httpStatus,
        ...(responseDetails?.statusText
          ? { targetStatusText: responseDetails.statusText }
          : {}),
        ...(responseDetails?.contentType
          ? { targetContentType: responseDetails.contentType }
          : {}),
        ...(targetCode ? { targetCode } : {}),
        ...context,
      },
    };
    if (severity === "expected") {
      reportEdgeFunctionErrorInBackground(report);
      return true;
    }
    return await reportEdgeFunctionError(report);
  } catch (reportError) {
    console.error(`[${functionName}] reportEdgeFunctionError failed`, {
      traceId,
      toolName,
      targetFunction,
      error: String(reportError),
    });
    return false;
  }
}

// A refusal (4xx) is expected, except a rejected internal key (401). A server
// error (5xx) is reported by the called function itself, so here it is only a
// warning. Without a status the call did not reach the function, or code
// refused it before sending: its message decides.
function classifyInvokeFailure(
  httpStatus: number | undefined,
  formatted: string,
): { severity: ToolFailureSeverity; code: string } {
  if (typeof httpStatus === "number" && httpStatus >= 500) {
    return { severity: "warning", code: "BOT_TOOL_BACKEND_SERVER_ERROR" };
  }
  if (typeof httpStatus === "number" && httpStatus === 401) {
    return { severity: "error", code: "BOT_TOOL_BACKEND_UNAUTHORIZED" };
  }
  if (typeof httpStatus === "number" && httpStatus >= 400) {
    return { severity: "expected", code: "BOT_TOOL_BACKEND_REFUSED" };
  }
  return classifyBotToolResultError(formatted) === "expected"
    ? { severity: "expected", code: "BOT_TOOL_BACKEND_REFUSED" }
    : { severity: "error", code: "BOT_TOOL_BACKEND_FAILED" };
}

function readResponseCode(body: unknown): string | null {
  if (typeof body !== "string" || !body.trim()) return null;
  try {
    const parsed = JSON.parse(body);
    const code = parsed?.code ?? parsed?.error_code;
    return typeof code === "string" && code.trim()
      ? code.trim().slice(0, 64)
      : null;
  } catch {
    return null;
  }
}

function looksLikeFailure(message: string): boolean {
  return /failed|internal|database|timeout|unexpected|configuration|not supported|\[object Object\]/i
    .test(message);
}
