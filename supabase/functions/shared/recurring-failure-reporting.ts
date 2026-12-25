import {
  type EdgeErrorPersistence,
  markEdgeErrorReported,
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
} from "./edge-error-alert.ts";

// Database conditions that clear on their own: serialization conflicts,
// deadlocks, lock and statement timeouts, server shutdown, and PostgREST's
// connection and pool failures. Classes 08 (connection exception) and 53
// (insufficient resources) are transient as a whole.
const TRANSIENT_DATABASE_CODES = new Set([
  "40001",
  "40P01",
  "55P03",
  "57014",
  "57P01",
  "57P02",
  "57P03",
  "PGRST000",
  "PGRST001",
  "PGRST002",
  "PGRST003",
]);
const TRANSIENT_DATABASE_CLASSES = ["08", "53"];

/**
 * Whether a retry can get past this database error. Without a code the
 * database gave no answer at all.
 */
export function isTransientDatabaseError(error: unknown): boolean {
  const code = databaseCode(error);
  return (
    !code ||
    TRANSIENT_DATABASE_CODES.has(code) ||
    TRANSIENT_DATABASE_CLASSES.some((prefix) => code.startsWith(prefix))
  );
}

export interface RecurringFailureAnswer {
  /** HTTP status answered to the client. */
  status: number;
  /** Machine code answered to the client. */
  code: string;
  /**
   * The answer is a final business refusal working as designed. Defaults to
   * status below 500; reads that answer an unexpected failure with 400 pass
   * false.
   */
  refusal?: boolean;
}

export interface RecurringFailureClassification {
  severity: "expected" | "warning" | "error";
  code: string;
  retryable: boolean;
  persistence: EdgeErrorPersistence;
}

/**
 * Classifies a recurring failure by how it was answered and what caused it.
 * A final domain refusal is expected. A retryable failure is a warning while
 * the database is briefly unavailable or unreachable; anything else (a
 * defect, an unknown database error, an exception) is an error, because the
 * client keeps retrying a request that cannot succeed.
 */
export function classifyRecurringFailure(
  error: unknown,
  answer: RecurringFailureAnswer,
): RecurringFailureClassification {
  const retryable = answer.status >= 500;
  if (answer.refusal ?? answer.status < 500) {
    return {
      severity: "expected",
      code: answer.code,
      retryable: false,
      persistence: "not_persisted",
    };
  }
  if (error == null || typeof error !== "object" || error instanceof Error) {
    return {
      severity: "error",
      code: "RECURRING_UNEXPECTED_EXCEPTION",
      retryable,
      persistence: "unknown",
    };
  }
  const code = databaseCode(error);
  if (!code) {
    // No database answer (network or gateway failure): a write may or may
    // not have committed. Retries are idempotent.
    return {
      severity: "warning",
      code: "RECURRING_DATABASE_UNREACHABLE",
      retryable,
      persistence: "unknown",
    };
  }
  // The database answered with an error, so the statement rolled back.
  if (isTransientDatabaseError(error)) {
    return {
      severity: "warning",
      code: "RECURRING_DATABASE_UNAVAILABLE",
      retryable,
      persistence: "not_persisted",
    };
  }
  return {
    severity: "error",
    code: "RECURRING_DATABASE_FAILURE",
    retryable,
    persistence: "not_persisted",
  };
}

/**
 * Reports a recurring failure exactly once. Expected refusals are counted in
 * the background (a sudden rise reveals a client or server regression);
 * unexpected failures are stored before the response is sent.
 */
export async function reportRecurringFailure(
  input: RecurringFailureAnswer & {
    functionName: string;
    phase: string;
    error: unknown;
    userId?: string | null;
  },
): Promise<void> {
  const classification = classifyRecurringFailure(input.error, input);
  const databaseErrorCode = databaseCode(input.error);
  const report = {
    functionName: input.functionName,
    error: reportableError(input.error),
    severity: classification.severity,
    code: classification.code,
    phase: input.phase,
    retryable: classification.retryable,
    recovery:
      classification.severity === "expected"
        ? ("none" as const)
        : classification.retryable
          ? ("retrying" as const)
          : ("failed" as const),
    persistence: classification.persistence,
    userId: input.userId ?? null,
    context: {
      status: input.status,
      responseCode: input.code,
      ...(databaseErrorCode ? { databaseCode: databaseErrorCode } : {}),
    },
  };
  if (classification.severity === "expected") {
    reportEdgeFunctionErrorInBackground(report);
    return;
  }
  await reportEdgeFunctionError(report);
}

/**
 * Reports the failure, then answers it. The response is marked as reported so
 * the request wrapper does not report it again.
 */
export async function recurringFailureResponse(
  failure: { status: number; body: Record<string, unknown> & { code: string } },
  respond: (body: unknown, status: number) => Response,
  report: {
    functionName: string;
    phase: string;
    error: unknown;
    userId?: string | null;
  },
): Promise<Response> {
  await reportRecurringFailure({
    ...report,
    status: failure.status,
    code: failure.body.code,
  });
  return markEdgeErrorReported(respond(failure.body, failure.status));
}

function databaseCode(error: unknown): string | null {
  if (error == null || typeof error !== "object" || error instanceof Error) {
    return null;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.trim() ? code.trim() : null;
}

// PostgREST error details can quote the failing row (amounts, merchant,
// notes), so only the code, message and hint are reported.
function reportableError(error: unknown): unknown {
  if (error == null || typeof error !== "object" || error instanceof Error) {
    return error;
  }
  const source = error as Record<string, unknown>;
  return {
    name: "DatabaseError",
    code: typeof source.code === "string" ? source.code : undefined,
    message:
      typeof source.message === "string" && source.message
        ? source.message
        : "Database request failed",
    hint: typeof source.hint === "string" ? source.hint : undefined,
  };
}
