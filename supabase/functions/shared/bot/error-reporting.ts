/// <reference lib="deno.ns" />

import {
  type EdgeErrorPersistence,
  type EdgeErrorSeverity,
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  scrubSensitiveText,
} from "../edge-error-alert.ts";
import { readInvokeErrorResponseDetails } from "../formatting-helpers.ts";
import { BOT_TOOL_ERROR_KIND } from "./tool-errors.ts";

// How a bot reports failures (see shared/edge-error-alert.ts for severities),
// always from structure, never from the wording of a message:
// - a refusal the model or the user corrects (error_kind "refusal", or a
//   called function's coded 4xx) is expected: counted only;
// - a transient provider failure (error_kind "transient", a 503/504, an
//   unreachable function) is a warning;
// - anything else, including an error without a classification, is an error.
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

/**
 * Classifies a failed tool result from its structure: operation-guard
 * markers, the tool's own classification (shared/bot/tool-errors.ts), then a
 * called function's status and code. Null when there is nothing to report.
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
  switch (result.error_kind) {
    case BOT_TOOL_ERROR_KIND.refusal:
      return { severity: "expected", code: code ?? "BOT_TOOL_REFUSED" };
    case BOT_TOOL_ERROR_KIND.transient:
      return { severity: "warning", code: code ?? "BOT_TOOL_TRANSIENT" };
    case BOT_TOOL_ERROR_KIND.failure:
      return { severity: "error", code: code ?? "BOT_TOOL_FAILED" };
  }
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
    return code
      ? { severity: "expected", code }
      : { severity: "error", code: "BOT_TOOL_INVALID_REQUEST" };
  }
  // An error nobody classified is never hidden.
  return { severity: "error", code: code ?? "BOT_TOOL_FAILED" };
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
  const result = params.toolResult as Record<string, unknown>;
  const rawError = result.error;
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
    context: {
      toolName: params.toolName,
      ...toolDiagnostics(result.diagnostics),
    },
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
    const { severity, code } = classifyInvokeFailure(httpStatus, error);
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
// warning. Without a status the request did not reach the function: a
// network or relay failure is transient, anything else is a defect.
function classifyInvokeFailure(
  httpStatus: number | undefined,
  error: unknown,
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
  const name = (error as { name?: unknown } | null | undefined)?.name;
  return name === "FunctionsFetchError" || name === "FunctionsRelayError"
    ? { severity: "warning", code: "BOT_TOOL_BACKEND_UNREACHABLE" }
    : { severity: "error", code: "BOT_TOOL_BACKEND_FAILED" };
}

// Diagnostics a tool attached (a provider's status and description): scalar
// values only, bounded, strings sanitized. The reporter sanitizes them again.
function toolDiagnostics(value: unknown): Record<string, string | number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string | number> = {};
  for (const [key, entry] of Object.entries(value).slice(0, 8)) {
    if (typeof entry === "number" && Number.isFinite(entry)) out[key] = entry;
    if (typeof entry === "string") {
      const text = sanitizeProviderDescription(entry);
      if (text) out[key] = text;
    }
  }
  return out;
}

const PROVIDER_DESCRIPTION_MAX_LENGTH = 120;
const PROVIDER_WORD_MAX_LENGTH = 24;

/**
 * A provider's error description fit for a report: quoted spans, words with
 * digits (ids, numbers, amounts) and long opaque words (file ids, tokens) are
 * replaced, whitespace is collapsed and the text is bounded. Undefined when
 * nothing remains.
 */
export function sanitizeProviderDescription(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const spaced = Array.from(withoutQuotedText(value))
    .map((character) => (character.trim() === "" ? " " : character))
    .join("");
  const words = spaced.split(" ").filter((word) => word.length > 0).map(
    (word) =>
      word.length > PROVIDER_WORD_MAX_LENGTH ||
        Array.from(word).some((character) =>
          character >= "0" && character <= "9"
        )
        ? "[…]"
        : word,
  );
  const text = scrubSensitiveText(words.join(" "))
    .slice(0, PROVIDER_DESCRIPTION_MAX_LENGTH)
    .trim();
  return text || undefined;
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

