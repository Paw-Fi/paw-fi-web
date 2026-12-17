import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

/**
 * Edge error reporting. Every report is classified so the digest can decide
 * whether it needs the operator's attention:
 *
 * - critical: security, data loss or corruption, inconsistent financial state,
 *   or a severe service failure. Emailed within a minute.
 * - error: an unexpected application failure that needs investigation.
 * - warning: a recoverable failure (provider timeout, degraded result,
 *   retryable 503). Emailed only when frequent, widespread or persistent.
 * - expected: a validation failure, permission refusal or business conflict
 *   working as designed. Counted; emailed only at regression-level volume.
 * - info: an ordinary operational event or a successful recovery. Logged,
 *   never stored or emailed.
 *
 * Reports never contain secrets, tokens, raw user text, receipts, merchant
 * names, amounts or user ids: those context keys are redacted, user ids are
 * replaced by a one-way hash (public.edge_error_user_hash resolves a known id).
 */

export type EdgeErrorSeverity =
  | "critical"
  | "error"
  | "warning"
  | "expected"
  | "info";

/** What happened to the operation after the failure. */
export type EdgeErrorRecovery =
  | "none"
  | "retrying"
  | "recovered"
  | "degraded"
  | "failed";

/** Whether the intended business write was stored. */
export type EdgeErrorPersistence =
  | "persisted"
  | "not_persisted"
  | "rolled_back"
  | "partial"
  | "unknown";

export interface ReportEdgeFunctionErrorInput {
  functionName: string;
  error: unknown;
  context?: Record<string, unknown>;
  /** Defaults from recovery/persistence, otherwise "error". */
  severity?: EdgeErrorSeverity;
  /** Stable machine code; part of the fingerprint. */
  code?: string | null;
  /** Execution phase; falls back to context.phase or context.stage. */
  phase?: string | null;
  retryable?: boolean;
  recovery?: EdgeErrorRecovery;
  persistence?: EdgeErrorPersistence;
  /** Counted as an affected user through a one-way hash only. */
  userId?: string | null;
}

export interface EdgeErrorRecord {
  windowStart: string;
  functionName: string;
  fingerprint: string;
  message: string;
  stack: string;
  context: Record<string, unknown>;
  severity: Exclude<EdgeErrorSeverity, "info">;
  code: string | null;
  phase: string | null;
  retryable: boolean | null;
  recovery: EdgeErrorRecovery | null;
  persistence: EdgeErrorPersistence | null;
  backendRevision: string | null;
  userHash: string | null;
}

type EdgeErrorTransport = (record: EdgeErrorRecord) => Promise<void>;

interface RequestScope {
  functionName: string;
  requestId: string | null;
  client: string | null;
  /** An error or critical report was made while handling this request. */
  reportedFailure: boolean;
}

interface ScopeStorage {
  run<R>(store: RequestScope, callback: () => R): R;
  getStore(): RequestScope | undefined;
}

const REPORT_TIMEOUT_MS = 1200;
const SEVERITY_RANK: Record<EdgeErrorSeverity, number> = {
  info: 0,
  expected: 1,
  warning: 2,
  error: 3,
  critical: 4,
};

// Request metadata follows each request through awaits. Loaded without a
// top-level await (test loaders compile this module as a script); until it
// is ready, or where it is unavailable, the reporter still works, only
// without request metadata and with possible duplicate generic reports.
let requestScopes: ScopeStorage | null = null;
const requestScopesReady: Promise<void> = import("node:async_hooks")
  .then((module) => {
    requestScopes = new module.AsyncLocalStorage<RequestScope>() as ScopeStorage;
  })
  .catch(() => {});

let transportOverride: EdgeErrorTransport | null = null;
const reportedResponses = new WeakSet<Response>();

/** Test seam: replaces the database write. Pass null to restore it. */
export function setEdgeErrorTransportForTests(
  transport: EdgeErrorTransport | null,
) {
  transportOverride = transport;
}

/**
 * Marks a response whose cause was already reported, so the request wrapper
 * does not report it again as a generic server error.
 */
export function markEdgeErrorReported(response: Response): Response {
  reportedResponses.add(response);
  // Request-scoped as well: wrappers such as withCors rebuild the Response.
  const scope = requestScopes?.getStore();
  if (scope) scope.reportedFailure = true;
  return response;
}

export function resolveEdgeErrorSeverity(
  input: Pick<
    ReportEdgeFunctionErrorInput,
    "severity" | "recovery" | "persistence"
  >,
): EdgeErrorSeverity {
  // A partial write leaves financial state inconsistent whatever the caller
  // thought of the failure.
  if (input.persistence === "partial") return "critical";
  if (input.severity) return input.severity;
  if (input.recovery === "recovered") return "info";
  if (input.recovery === "degraded" || input.recovery === "retrying") {
    return "warning";
  }
  return "error";
}

/**
 * Builds the stored record. Pure apart from hashing; exported for tests.
 */
export async function buildEdgeErrorRecord(
  input: ReportEdgeFunctionErrorInput,
  now = new Date(),
): Promise<EdgeErrorRecord | null> {
  const severity = resolveEdgeErrorSeverity(input);
  if (severity === "info") return null;
  const scope = requestScopes?.getStore();
  const normalized = normalizeError(input.error);
  const message = scrubSensitiveText(
    truncate(normalized.message || "Unknown error", 2000),
  );
  const stack = scrubSensitiveText(truncate(normalized.stack || "", 8000));
  const rawContext = input.context ?? {};
  const code =
    cleanLabel(input.code) ?? cleanLabel(rawContext.code) ?? normalized.code;
  const phase =
    cleanLabel(input.phase) ??
    cleanLabel(rawContext.phase) ??
    cleanLabel(rawContext.stage);
  const recovery = input.recovery ?? null;
  const userId = input.userId ?? null;
  const context = await sanitizeContext({
    ...rawContext,
    ...(normalized.details ? { errorDetails: normalized.details } : {}),
    ...(scope?.requestId ? { requestId: scope.requestId } : {}),
    ...(scope?.client ? { client: scope.client } : {}),
    ...(readEnv("SB_REGION") ? { region: readEnv("SB_REGION") } : {}),
  });
  const fingerprint = buildEdgeErrorFingerprint({
    functionName: input.functionName,
    severity,
    code,
    phase,
    recovery,
    name: normalized.name,
    message,
    stack,
  });
  return {
    windowStart: floorToFiveMinuteWindow(now).toISOString(),
    functionName: input.functionName,
    fingerprint,
    message,
    stack,
    context,
    severity,
    code,
    phase,
    retryable: typeof input.retryable === "boolean" ? input.retryable : null,
    recovery,
    persistence: input.persistence ?? null,
    backendRevision: readEnv("DENO_DEPLOYMENT_ID"),
    userHash: isUuid(userId) ? await hashEdgeErrorUser(userId) : null,
  };
}

/**
 * Records a classified error for the digest. Never throws; resolves false when
 * the report could not be stored (the failure is logged under a stable tag).
 */
export async function reportEdgeFunctionError(
  input: ReportEdgeFunctionErrorInput,
): Promise<boolean> {
  const severity = resolveEdgeErrorSeverity(input);
  // Synchronous on purpose: a report started in the background still
  // suppresses the generic report of the same request.
  const scope = requestScopes?.getStore();
  if (scope && SEVERITY_RANK[severity] >= SEVERITY_RANK.error) {
    scope.reportedFailure = true;
  }
  try {
    if (severity === "info") {
      console.info(`[${input.functionName}] recovered`, {
        code: cleanLabel(input.code),
        phase: cleanLabel(input.phase),
        recovery: input.recovery ?? null,
      });
      return true;
    }
    const record = await buildEdgeErrorRecord(input);
    if (!record) return true;
    const transport = transportOverride ?? databaseTransport;
    await withTimeout(transport(record), REPORT_TIMEOUT_MS);
    return true;
  } catch (reportError) {
    // Stable tag for log-based alerting: the database path itself failed.
    console.error("[edge-error-alert] REPORT_FAILED", {
      functionName: input.functionName,
      severity,
      reportError:
        reportError instanceof Error
          ? reportError.message
          : String(reportError),
    });
    return false;
  }
}

/**
 * Reports without delaying the response. The runtime keeps the isolate alive
 * until the write settles.
 */
export function reportEdgeFunctionErrorInBackground(
  input: ReportEdgeFunctionErrorInput,
): void {
  const reporting = reportEdgeFunctionError(input);
  const runtime = (
    globalThis as {
      EdgeRuntime?: { waitUntil?: (task: Promise<unknown>) => void };
    }
  ).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(reporting);
}

/**
 * Wraps a Deno.serve handler. Reports an unhandled exception (and answers
 * 500) and any 5xx response whose cause the handler did not report itself.
 * 503/504 count as warnings: the client retries them.
 */
export function withEdgeErrorReporting<Info>(
  functionName: string,
  handler: (request: Request, info: Info) => Response | Promise<Response>,
): (request: Request, info: Info) => Promise<Response> {
  return async (request, info) => {
    // Settled after the first request of an isolate; then immediate.
    await requestScopesReady;
    const scope: RequestScope = {
      functionName,
      requestId: firstHeader(request, [
        "x-request-id",
        "x-correlation-id",
        "sb-request-id",
      ]),
      client: firstHeader(request, ["x-client-info"]),
      reportedFailure: false,
    };
    const run = async (): Promise<Response> => {
      let response: Response;
      try {
        response = await handler(request, info);
      } catch (error) {
        // A helper that reported its failure and then threw is reported once.
        if (!scope.reportedFailure) {
          await reportEdgeFunctionError({
            functionName,
            error,
            severity: "error",
            code: "UNHANDLED_EXCEPTION",
            phase: "unhandled_exception",
            persistence: "unknown",
            context: { method: request.method },
          });
        }
        return new Response(
          JSON.stringify({
            success: false,
            code: "SERVER_ERROR",
            error: "Internal server error",
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        );
      }
      if (
        response.status >= 500 &&
        !scope.reportedFailure &&
        !reportedResponses.has(response)
      ) {
        const described = await describeErrorResponse(response);
        const retryable = response.status === 503 || response.status === 504;
        await reportEdgeFunctionError({
          functionName,
          error: new Error(described.message ?? `HTTP ${response.status}`),
          severity: retryable ? "warning" : "error",
          code: described.code ?? `HTTP_${response.status}`,
          phase: "handled_server_error",
          retryable,
          context: { status: response.status, method: request.method },
        });
      }
      return response;
    };
    const scopes = requestScopes as ScopeStorage | null;
    return await (scopes ? scopes.run(scope, run) : run());
  };
}

/** One-way hash shared with public.edge_error_user_hash. */
export async function hashEdgeErrorUser(userId: string): Promise<string> {
  const bytes = new TextEncoder().encode(
    `moneko-edge-error:${userId.toLowerCase()}`,
  );
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest.slice(0, 8))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Stable across deploys and request data: line numbers, ids, amounts and
 * other digits never change the fingerprint; severity, code, phase and
 * recovery always do.
 */
export function buildEdgeErrorFingerprint(parts: {
  functionName: string;
  severity: string;
  code: string | null;
  phase: string | null;
  recovery: string | null;
  name: string;
  message: string;
  stack: string;
}): string {
  const source = [
    parts.functionName,
    parts.severity,
    parts.code ?? "",
    parts.phase ?? "",
    parts.recovery ?? "",
    parts.name,
    normalizeForFingerprint(parts.message),
    stackSignature(parts.stack),
  ].join("|");
  return hashFNV1a(source).toString(16).padStart(8, "0");
}

/** Redacts secrets, personal and financial values. Exported for tests. */
export async function sanitizeContext(
  context?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (!context || typeof context !== "object") return {};
  try {
    return (await sanitizeValue(
      context,
      undefined,
      new WeakSet<object>(),
      0,
    )) as Record<string, unknown>;
  } catch {
    return { context_error: "sanitize_failed" };
  }
}

export function scrubSensitiveText(value: string): string {
  const scrubbed = value
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [REDACTED]")
    .replace(
      /(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g,
      "[REDACTED_JWT]",
    );
  return redactTokens(scrubbed);
}

// Context keys whose values are secrets.
const SECRET_KEY_PARTS = [
  "token",
  "secret",
  "password",
  "authorization",
  "apikey",
  "cookie",
  "credential",
  "privatekey",
  "signature",
  "accesskey",
];

// Context keys whose values are user content, contact details or money.
const PERSONAL_KEYS = new Set([
  "text",
  "body",
  "caption",
  "content",
  "prompt",
  "transcript",
  "note",
  "notes",
  "description",
  "merchant",
  "payee",
  "amount",
  "balance",
  "image",
  "audio",
  "attachment",
  "attachments",
  "receipt",
  "address",
  "email",
  "phone",
  "displayname",
  "username",
  "fullname",
  "firstname",
  "lastname",
  "subject",
  "html",
]);
const PERSONAL_KEY_SUFFIXES = [
  "rawtext",
  "sourcetext",
  "usertext",
  "messagetext",
  "responsebody",
  "requestbody",
  "merchantname",
  "amountcents",
  "email",
  "phone",
  "phonenumber",
  "caption",
  "transcript",
  "receipt",
];
const USER_ID_KEYS = new Set([
  "userid",
  "actoruserid",
  "owneruserid",
  "payeruserid",
  "targetuserid",
  "recipientuserid",
  "memberuserid",
  "inviteduserid",
  "authuserid",
]);

function normalizeKey(key: string) {
  let normalized = "";
  for (const character of key.toLowerCase()) {
    if (character !== "_" && character !== "-" && character !== " ") {
      normalized += character;
    }
  }
  return normalized;
}

function classifyKey(key: string): "secret" | "personal" | "user" | null {
  const normalized = normalizeKey(key);
  if (SECRET_KEY_PARTS.some((part) => normalized.includes(part))) {
    return "secret";
  }
  if (USER_ID_KEYS.has(normalized)) return "user";
  if (
    PERSONAL_KEYS.has(normalized) ||
    PERSONAL_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
  ) {
    return "personal";
  }
  return null;
}

async function sanitizeValue(
  value: unknown,
  keyHint: string | undefined,
  seen: WeakSet<object>,
  depth: number,
): Promise<unknown> {
  if (depth > 6) return "[MAX_DEPTH_REACHED]";
  const keyClass = keyHint ? classifyKey(keyHint) : null;
  if (keyClass === "secret") return "[REDACTED]";
  if (keyClass === "personal" && value != null) return "[REDACTED_PERSONAL]";
  if (keyClass === "user" && typeof value === "string") {
    return isUuid(value)
      ? `user:${await hashEdgeErrorUser(value)}`
      : "[REDACTED]";
  }
  if (typeof value === "string") {
    return scrubSensitiveText(truncate(value, 500));
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value.slice(0, 50)) {
      items.push(await sanitizeValue(item, keyHint, seen, depth + 1));
    }
    return items;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubSensitiveText(truncate(value.message, 500)),
    };
  }
  if (value && typeof value === "object") {
    if (seen.has(value as object)) return "[CIRCULAR_REFERENCE]";
    seen.add(value as object);
    const entries = Object.entries(value as Record<string, unknown>);
    const result: Record<string, unknown> = {};
    for (const [nestedKey, nestedValue] of entries.slice(0, 100)) {
      result[nestedKey] = await sanitizeValue(
        nestedValue,
        nestedKey,
        seen,
        depth + 1,
      );
    }
    if (entries.length > 100) result.__truncated_keys = entries.length - 100;
    return result;
  }
  return value;
}

// Replaces e-mail addresses and long digit runs (card, account or phone
// numbers) inside free text, token by token.
function redactTokens(value: string): string {
  let result = "";
  let token = "";
  const flush = () => {
    result += redactToken(token);
    token = "";
  };
  for (const character of value) {
    if (character === " " || character === "\n" || character === "\t") {
      flush();
      result += character;
    } else {
      token += character;
    }
  }
  flush();
  return result;
}

function redactToken(token: string): string {
  if (!token) return token;
  const at = token.indexOf("@");
  if (at > 0 && token.indexOf(".", at) > at + 1) return "[REDACTED_EMAIL]";
  let digits = 0;
  let longest = 0;
  for (const character of token) {
    if (character >= "0" && character <= "9") {
      digits += 1;
      longest = Math.max(longest, digits);
    } else if (character !== "-" && character !== " " && character !== "+") {
      digits = 0;
    }
  }
  return longest >= 9 ? "[REDACTED_NUMBER]" : token;
}

function normalizeForFingerprint(message: string): string {
  return message
    .slice(0, 300)
    .split(" ")
    .map((token) => {
      for (const character of token) {
        if (character >= "0" && character <= "9") return "#";
      }
      return token;
    })
    .join(" ");
}

// The first three frames' function names and files, without line numbers.
function stackSignature(stack: string): string {
  return stack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .filter((line) => !line.includes("edge-error-alert"))
    .slice(0, 3)
    .map((line) => {
      const frame = line.slice(3);
      const open = frame.indexOf(" (");
      if (open > 0) return frame.slice(0, open);
      const parts = frame.split(":");
      while (parts.length > 1 && isDigits(parts[parts.length - 1])) parts.pop();
      return parts.join(":").split("/").pop() ?? "";
    })
    .join(">");
}

function normalizeError(error: unknown): {
  name: string;
  message: string;
  stack: string;
  code: string | null;
  details: string | null;
} {
  if (error instanceof Error) {
    const withCode = error as Error & { code?: unknown };
    return {
      name: error.name || "Error",
      message: error.message || "Unknown error",
      stack: typeof error.stack === "string" ? error.stack : "",
      code: cleanLabel(withCode.code),
      details: null,
    };
  }
  if (typeof error === "string") {
    return {
      name: "Error",
      message: error,
      stack: "",
      code: null,
      details: null,
    };
  }
  // PostgREST and Supabase errors are plain objects with code/message.
  if (error && typeof error === "object") {
    const candidate = error as Record<string, unknown>;
    if (typeof candidate.message === "string" && candidate.message) {
      const details = [candidate.details, candidate.hint]
        .filter((part): part is string => typeof part === "string" && !!part)
        .join(" | ");
      return {
        name: typeof candidate.name === "string" ? candidate.name : "Error",
        message: candidate.message,
        stack: "",
        code: cleanLabel(candidate.code),
        details: details ? scrubSensitiveText(truncate(details, 300)) : null,
      };
    }
  }
  return {
    name: "Error",
    message: (() => {
      try {
        return JSON.stringify(error);
      } catch {
        return String(error);
      }
    })(),
    stack: "",
    code: null,
    details: null,
  };
}

async function databaseTransport(record: EdgeErrorRecord): Promise<void> {
  const supabaseUrl = readEnv("SUPABASE_URL");
  const serviceRoleKey = readEnv("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Supabase configuration missing");
  }
  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
  const { error } = await supabase.rpc("record_edge_error_aggregate_v2", {
    p_window_start: record.windowStart,
    p_function_name: record.functionName,
    p_fingerprint: record.fingerprint,
    p_message: record.message,
    p_stack: record.stack,
    p_context: record.context,
    p_severity: record.severity,
    p_error_code: record.code,
    p_phase: record.phase,
    p_retryable: record.retryable,
    p_recovery: record.recovery,
    p_persistence: record.persistence,
    p_backend_revision: record.backendRevision,
    p_user_hash: record.userHash,
  });
  if (!error) return;
  // Before the migration is applied only the original function exists.
  if (error.code !== "PGRST202") throw error;
  const legacy = await supabase.rpc("record_edge_error_aggregate", {
    p_window_start: record.windowStart,
    p_function_name: record.functionName,
    p_fingerprint: record.fingerprint,
    p_message: record.message,
    p_stack: record.stack,
    p_context: {
      ...record.context,
      severity: record.severity,
      code: record.code,
      phase: record.phase,
    },
  });
  if (legacy.error) throw legacy.error;
}

async function describeErrorResponse(
  response: Response,
): Promise<{ message: string | null; code: string | null }> {
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return { message: null, code: null };
  }
  try {
    const body = await withTimeout(response.clone().json(), 500);
    const record =
      body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const message =
      typeof record.error === "string"
        ? record.error
        : typeof record.message === "string"
          ? record.message
          : null;
    return {
      message: message ? truncate(message, 300) : null,
      code: cleanLabel(record.code),
    };
  } catch {
    return { message: null, code: null };
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: number | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("edge error report timeout")),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function firstHeader(request: Request, names: string[]): string | null {
  for (const name of names) {
    const value = request.headers.get(name)?.trim();
    if (value) return truncate(value, 80);
  }
  return null;
}

function cleanLabel(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const label = String(value).trim();
  return label ? truncate(label, 120) : null;
}

function readEnv(name: string): string | null {
  try {
    return Deno.env.get(name)?.trim() || null;
  } catch {
    return null;
  }
}

function isUuid(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 36) return false;
  for (let index = 0; index < value.length; index++) {
    const character = value[index].toLowerCase();
    const isDash = index === 8 || index === 13 || index === 18 || index === 23;
    if (isDash ? character !== "-" : !isHex(character)) return false;
  }
  return true;
}

function isHex(character: string) {
  return (
    (character >= "0" && character <= "9") ||
    (character >= "a" && character <= "f")
  );
}

function isDigits(value: string) {
  if (!value) return false;
  for (const character of value) {
    if (character < "0" || character > "9") return false;
  }
  return true;
}

function floorToFiveMinuteWindow(date: Date) {
  const fiveMinutes = 5 * 60 * 1000;
  return new Date(Math.floor(date.getTime() / fiveMinutes) * fiveMinutes);
}

function hashFNV1a(value: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash =
      (hash +
        ((hash << 1) +
          (hash << 4) +
          (hash << 7) +
          (hash << 8) +
          (hash << 24))) >>>
      0;
  }
  return hash >>> 0;
}

function truncate(value: string, maxLength: number) {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(1, maxLength - 3))}...`;
}
