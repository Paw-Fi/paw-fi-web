import { isTransientBankNetworkError } from "./bank-retry.ts";
import { PlaidError } from "./plaid-client.ts";
import { requiresPlaidRelinkForError } from "./plaid-update-mode.ts";

/**
 * Report classification for a failed Plaid or bank-transport operation.
 *
 * - expected: the Item needs the user (Link update mode); nothing is broken.
 * - warning: Plaid, the institution or the network failed transiently; the
 *   caller or the job queue retries.
 * - error: anything else needs investigation.
 */
export interface PlaidFailureClassification {
  severity: "expected" | "warning" | "error";
  retryable: boolean;
  /** Plaid error code when the failure came from Plaid. */
  plaidCode: string | null;
}

// Plaid error_type values that describe Plaid or institution availability,
// not a defect in the request.
const PROVIDER_SIDE_PLAID_ERROR_TYPES = new Set([
  "API_ERROR",
  "INSTITUTION_ERROR",
  "RATE_LIMIT_EXCEEDED",
]);
const RETRYABLE_PLAID_ERROR_CODES = new Set(["PRODUCT_NOT_READY"]);

export function classifyPlaidFailure(
  error: unknown,
): PlaidFailureClassification {
  if (error instanceof PlaidError) {
    const plaidCode = error.code?.trim() || null;
    if (requiresPlaidRelinkForError(plaidCode)) {
      return { severity: "expected", retryable: false, plaidCode };
    }
    const errorType = error.type?.trim().toUpperCase() || "";
    if (
      PROVIDER_SIDE_PLAID_ERROR_TYPES.has(errorType) ||
      RETRYABLE_PLAID_ERROR_CODES.has(plaidCode?.toUpperCase() || "")
    ) {
      return { severity: "warning", retryable: true, plaidCode };
    }
    return { severity: "error", retryable: false, plaidCode };
  }
  if (isTransientBankNetworkError(error)) {
    return { severity: "warning", retryable: true, plaidCode: null };
  }
  return { severity: "error", retryable: false, plaidCode: null };
}
