/// <reference lib="deno.ns" />

// A failed bot tool result carries its classification as data, so reporting
// never reads its wording (shared/bot/error-reporting.ts):
// - refusal: the request cannot be done as asked, and the model or the user
//   corrects it (invalid arguments, an unknown name, a business rule, an
//   unresolved currency). Counted as expected.
// - transient: a provider or network failure a later attempt can pass. A
//   warning; a persistent one still alerts.
// - failure: an application, data or configuration defect. An error.
// A result with an error but no kind is reported as a failure, so a new
// unclassified error is never hidden.

export const BOT_TOOL_ERROR_KIND = {
  refusal: "refusal",
  transient: "transient",
  failure: "failure",
} as const;

export type BotToolErrorKind =
  (typeof BOT_TOOL_ERROR_KIND)[keyof typeof BOT_TOOL_ERROR_KIND];

export interface BotToolError {
  error: string;
  /** Stable UPPER_SNAKE_CASE code; never a value from the conversation. */
  code: string;
  error_kind: BotToolErrorKind;
  /**
   * Provider status and sanitized description for the error report. Never
   * user content.
   */
  diagnostics?: Record<string, string | number>;
}

export function toolRefusal(code: string, error: string): BotToolError {
  return { error, code, error_kind: BOT_TOOL_ERROR_KIND.refusal };
}

export function toolTransientFailure(
  code: string,
  error: string,
  diagnostics?: Record<string, string | number>,
): BotToolError {
  return {
    error,
    code,
    error_kind: BOT_TOOL_ERROR_KIND.transient,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

export function toolFailure(
  code: string,
  error: string,
  diagnostics?: Record<string, string | number>,
): BotToolError {
  return {
    error,
    code,
    error_kind: BOT_TOOL_ERROR_KIND.failure,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

export function isBotToolErrorKind(value: unknown): value is BotToolErrorKind {
  return (
    value === BOT_TOOL_ERROR_KIND.refusal ||
    value === BOT_TOOL_ERROR_KIND.transient ||
    value === BOT_TOOL_ERROR_KIND.failure
  );
}

/**
 * The error of a helper's result as a tool result, keeping its code and
 * kind. [prefix] names the item of a batch the error belongs to.
 */
export function toolErrorOf(
  source: {
    error?: string | null;
    code?: unknown;
    error_kind?: unknown;
    diagnostics?: unknown;
  },
  prefix?: string,
): { error: string } & Partial<BotToolError> {
  const message = source.error ?? "";
  const error = prefix ? `${prefix}: ${message}` : message;
  if (!isBotToolErrorKind(source.error_kind)) return { error };
  return {
    error,
    ...(typeof source.code === "string" ? { code: source.code } : {}),
    error_kind: source.error_kind,
    ...(source.diagnostics && typeof source.diagnostics === "object"
      ? { diagnostics: source.diagnostics as Record<string, string | number> }
      : {}),
  };
}
