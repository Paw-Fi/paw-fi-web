import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders } from "./cors.ts";
import { authenticateUserOrInternalSecret } from "./auth.ts";
import { sanitizeUuid } from "./accounts.ts";
import { parseSupportedCurrency } from "./currency-validator.ts";
import { normalizeCalendarDateString } from "./date-normalization.ts";
import { normalizeWalletTransferTime } from "./wallet-transfer-time.ts";
import {
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
} from "./edge-error-alert.ts";
import { supabaseSecretKey } from "./supabase-keys.ts";

// create-, update- and delete-wallet-transfer validate the request here and
// write through `mutate_wallet_transfer_v2`: both legs and the optional fee
// expense commit in one database transaction.
//
// Contract version 1 (every app before cross-currency transfers): one amount
// and one currency for both wallets. Version 2 (`transferContractVersion: 2`)
// adds the received principal, its currency, the confirmed exchange rate and
// an optional fee in the source currency.

export type WalletTransferOperation = "create" | "update" | "delete";

interface Failure {
  status: number;
  code: string;
  error: string;
}

const failures: Record<string, Failure> = {
  VALIDATION_ERROR: {
    status: 400,
    code: "VALIDATION_ERROR",
    error: "Invalid transfer",
  },
  TRANSFER_NOT_FOUND: {
    status: 404,
    code: "NOT_FOUND",
    error: "Transfer not found",
  },
  ACCOUNT_NOT_FOUND: {
    status: 404,
    code: "NOT_FOUND",
    error: "Account not found",
  },
  UNAUTHORIZED: { status: 403, code: "UNAUTHORIZED", error: "Forbidden" },
  CROSS_SCOPE: {
    status: 400,
    code: "VALIDATION_ERROR",
    error: "Cross-scope transfers are not allowed",
  },
  CURRENCY_MISMATCH: {
    status: 400,
    code: "VALIDATION_ERROR",
    error: "Transfer currency must match both wallet currencies",
  },
  AMOUNT_MISMATCH: {
    status: 400,
    code: "VALIDATION_ERROR",
    error: "The received amount must equal the amount times the exchange rate",
  },
  IDEMPOTENCY_CONFLICT: {
    status: 409,
    code: "IDEMPOTENCY_CONFLICT",
    error: "clientRecordId was already used for a different transfer",
  },
  TRANSFER_CLIENT_UPDATE_REQUIRED: {
    status: 409,
    code: "TRANSFER_CLIENT_UPDATE_REQUIRED",
    error: "This transfer has a received amount or fee this app cannot edit",
  },
  TRANSFER_FEE_CONFLICT: {
    status: 409,
    code: "TRANSFER_FEE_CONFLICT",
    error: "The transfer fee is no longer linked to this transfer",
  },
  // The fee expense was split in its Space and a settlement payment is
  // recorded against it: it cannot be deleted (20261217101000), so neither
  // can the transfer or its fee. Final, like delete-expense and delete-wallet.
  SETTLED_EXPENSE_LOCKED: {
    status: 422,
    code: "SETTLED_EXPENSE_LOCKED",
    error: "This transfer's fee has a recorded settlement payment",
  },
  // A create replayed with the key of a transfer deleted since (after a lost
  // reply): final, so the queued create is dropped instead of moving the
  // money again (20261219115000). 409 would be retried by Desktop.
  TRANSFER_DELETED: {
    status: 410,
    code: "TRANSFER_DELETED",
    error: "This transfer was deleted",
  },
  TRANSFER_FEE_SPLIT: {
    status: 422,
    code: "TRANSFER_FEE_SPLIT",
    error: "This transfer's fee is split in its Space; change its split first",
  },
  // Wallet balances count every transfer, whatever its date. Today is the
  // caller's own day (20261226050000).
  TRANSFER_DATE_IN_FUTURE: {
    status: 422,
    code: "TRANSFER_DATE_IN_FUTURE",
    error:
      "A transfer can't be dated in the future. Choose today or an earlier date.",
  },
};

// The Space split guard on the fee expense refuses a new amount, currency or
// Space for a split fee outside a split write. Final: a retry cannot succeed.
const SPLIT_FEE_REFUSALS = [
  "settlement_split_parent_requires_atomic_write",
  "settlement_split_group_with_payments_is_immutable",
  "settlement_split_parent_account_scope_mismatch",
];

// Final business refusals counted as expected: a sudden volume points to a
// client or server regression (replays, stale edits, settled fees).
const COUNTED_REFUSALS = new Set([
  "IDEMPOTENCY_CONFLICT",
  "TRANSFER_CLIENT_UPDATE_REQUIRED",
  "TRANSFER_FEE_CONFLICT",
  "SETTLED_EXPENSE_LOCKED",
  "TRANSFER_DELETED",
  "TRANSFER_FEE_SPLIT",
  "TRANSFER_DATE_IN_FUTURE",
]);

/** Fields an edit's `baseline` may describe, as the database compares them. */
export const WALLET_TRANSFER_BASELINE_FIELDS = [
  "from_account_id",
  "to_account_id",
  "amount_cents",
  "currency",
  "to_amount_cents",
  "to_currency",
  "exchange_rate",
  "fee_amount_cents",
  "date",
  "time",
  "note",
] as const;

// A value that never equals a stored one: an unreadable baseline value
// means the edit was made from something this server cannot confirm.
const UNREADABLE = "\u0000unreadable";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function fail(key: string, error?: string): Response {
  const failure = failures[key] ?? failures.VALIDATION_ERROR;
  return jsonResponse(
    {
      success: false,
      error: error ?? failure.error,
      code: failure.code,
    },
    failure.status,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uuid(value: unknown): string | null {
  return typeof value === "string" ? sanitizeUuid(value) : null;
}

function isDigit(character: string | undefined) {
  return character !== undefined && character >= "0" && character <= "9";
}

function stripLeadingZeros(digits: string) {
  let index = 0;
  while (index < digits.length - 1 && digits[index] === "0") index++;
  return digits.slice(index);
}

function stripTrailingZeros(digits: string) {
  let end = digits.length;
  while (end > 0 && digits[end - 1] === "0") end--;
  return digits.slice(0, end);
}

/**
 * A positive decimal in canonical form (`1.075`, `160`, `0.0062`), or null.
 * Accepts a JSON number or a decimal string, with an optional exponent.
 * Canonical form equals PostgreSQL's `trim_scale(numeric)::text`.
 */
export function canonicalPositiveDecimal(value: unknown): string | null {
  const raw =
    typeof value === "number"
      ? Number.isFinite(value)
        ? String(value)
        : ""
      : typeof value === "string"
        ? value.trim()
        : "";
  if (!raw || raw.length > 64) return null;
  let index = raw[0] === "+" ? 1 : 0;
  let digits = "";
  let point = -1;
  for (; index < raw.length; index++) {
    const character = raw[index];
    if (isDigit(character)) digits += character;
    else if (character === "." && point < 0) point = digits.length;
    else break;
  }
  if (!digits) return null;
  let exponent = 0;
  if (index < raw.length) {
    if (raw[index] !== "e" && raw[index] !== "E") return null;
    index++;
    const negative = raw[index] === "-";
    if (raw[index] === "-" || raw[index] === "+") index++;
    let exponentDigits = "";
    for (; index < raw.length; index++) {
      if (!isDigit(raw[index])) return null;
      exponentDigits += raw[index];
    }
    if (!exponentDigits || exponentDigits.length > 3) return null;
    exponent = (negative ? -1 : 1) * Number(exponentDigits);
  }
  const integerLength = (point < 0 ? digits.length : point) + exponent;
  let integer: string;
  let fraction: string;
  if (integerLength <= 0) {
    integer = "0";
    fraction = "0".repeat(-integerLength) + digits;
  } else if (integerLength >= digits.length) {
    integer = digits + "0".repeat(integerLength - digits.length);
    fraction = "";
  } else {
    integer = digits.slice(0, integerLength);
    fraction = digits.slice(integerLength);
  }
  integer = stripLeadingZeros(integer);
  fraction = stripTrailingZeros(fraction);
  if (integer === "0" && !fraction) return null;
  if (integer.length > 20 || fraction.length > 40) return null;
  return fraction ? `${integer}.${fraction}` : integer;
}

/** An exact positive (or, with allowZero, non-negative) integer count of cents. */
function exactCents(value: unknown, allowZero = false): number | null {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value.trim())
        : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= (allowZero ? 0 : 1)
    ? parsed
    : null;
}

/** The source amount as version 1 always read it: any number, rounded. */
function legacyCents(value: unknown): number | null {
  const parsed = Math.round(Number(value));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function text(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed === "" ? null : trimmed;
}

/** The baseline in the text form `wallet_transfer_baseline_values_v2` uses. */
export function canonicalWalletTransferBaseline(
  value: unknown,
): Record<string, string | null> | null {
  if (!isRecord(value)) return null;
  const baseline: Record<string, string | null> = {};
  for (const field of WALLET_TRANSFER_BASELINE_FIELDS) {
    if (!Object.hasOwn(value, field)) continue;
    const raw = value[field];
    switch (field) {
      case "from_account_id":
      case "to_account_id":
        baseline[field] = text(raw)?.toLowerCase() ?? null;
        break;
      case "amount_cents":
      case "to_amount_cents":
      case "fee_amount_cents": {
        if (raw === null || raw === undefined) {
          baseline[field] = null;
          break;
        }
        const parsed = Number(raw);
        baseline[field] = Number.isSafeInteger(parsed)
          ? String(parsed)
          : UNREADABLE;
        break;
      }
      case "currency":
      case "to_currency":
        baseline[field] = text(raw)?.toUpperCase() ?? null;
        break;
      case "exchange_rate":
        baseline[field] =
          raw === null || raw === undefined
            ? null
            : (canonicalPositiveDecimal(raw) ?? UNREADABLE);
        break;
      case "date":
        baseline[field] = text(raw)?.slice(0, 10) ?? null;
        break;
      case "time": {
        const clock = normalizeWalletTransferTime(raw);
        baseline[field] = clock === undefined ? UNREADABLE : clock;
        break;
      }
      default:
        baseline[field] = text(raw);
    }
  }
  return baseline;
}

/**
 * The request as the database function expects it, or the failure key and
 * message to reply with.
 */
export function normalizeWalletTransferRequest(
  body: Record<string, unknown>,
  operation: WalletTransferOperation,
): { payload: Record<string, unknown> } | { failure: string; error: string } {
  const invalid = (error: string) => ({ failure: "VALIDATION_ERROR", error });
  const transferId = uuid(body.transferId);
  if (operation !== "create" && !transferId) {
    return invalid(
      operation === "delete"
        ? "transferId is required"
        : "Invalid transfer or account ids",
    );
  }
  if (operation === "delete") return { payload: { transferId } };

  const fromAccountId = uuid(body.fromAccountId);
  const toAccountId = uuid(body.toAccountId);
  if (!fromAccountId || !toAccountId || fromAccountId === toAccountId) {
    return invalid(
      operation === "create"
        ? "Invalid account ids"
        : "Invalid transfer or account ids",
    );
  }
  const version = body.transferContractVersion ?? 1;
  if (version !== 1 && version !== 2) {
    return invalid("Unsupported transferContractVersion");
  }
  const amountCents =
    version === 2
      ? exactCents(body.amountCents)
      : legacyCents(body.amountCents);
  if (amountCents === null) return invalid("amountCents must be > 0");
  const date =
    typeof body.date === "string"
      ? normalizeCalendarDateString(body.date)
      : null;
  if (!date) return invalid("Invalid date");
  const time = normalizeWalletTransferTime(body.time);
  if (time === undefined) return invalid("Invalid time");
  const currency = parseSupportedCurrency(body.currency);
  if (!currency) return invalid("Invalid currency");
  if (body.note != null && typeof body.note !== "string") {
    return invalid("note must be a string");
  }

  let toAmountCents = amountCents;
  let toCurrency = currency;
  let exchangeRate = "1";
  let feeAmountCents = 0;
  const versionTwoFields = [
    "toAmountCents",
    "toCurrency",
    "exchangeRate",
    "feeAmountCents",
  ];
  if (version === 1) {
    // A version 1 request cannot carry the received side or a fee: the
    // server must not drop what the caller asked for.
    if (versionTwoFields.some((field) => body[field] !== undefined)) {
      return invalid("Send transferContractVersion 2 with received amounts");
    }
  } else {
    const received = exactCents(body.toAmountCents);
    const target = parseSupportedCurrency(body.toCurrency);
    const rate = canonicalPositiveDecimal(body.exchangeRate);
    const fee =
      body.feeAmountCents === undefined || body.feeAmountCents === null
        ? 0
        : exactCents(body.feeAmountCents, true);
    if (received === null) return invalid("toAmountCents must be > 0");
    if (!target) return invalid("Invalid toCurrency");
    if (!rate) return invalid("exchangeRate must be > 0");
    if (fee === null) return invalid("feeAmountCents must be >= 0");
    if (!Number.isSafeInteger(amountCents + fee)) {
      return invalid("amountCents plus feeAmountCents is too large");
    }
    if (target === currency && (received !== amountCents || rate !== "1")) {
      return {
        failure: "AMOUNT_MISMATCH",
        error: "A same-currency transfer receives its amount at rate 1",
      };
    }
    toAmountCents = received;
    toCurrency = target;
    exchangeRate = rate;
    feeAmountCents = fee;
  }

  const payload: Record<string, unknown> = {
    fromAccountId,
    toAccountId,
    amountCents: String(amountCents),
    currency,
    toAmountCents: String(toAmountCents),
    toCurrency,
    exchangeRate,
    feeAmountCents: String(feeAmountCents),
    transferContractVersion: version,
    date,
    note: typeof body.note === "string" ? body.note.trim() || null : null,
  };
  // Older apps omit time on edits; only an explicit value or null replaces it.
  if (operation === "create" || body.time !== undefined) payload.time = time;

  if (operation === "create") {
    if (
      body.clientRecordId !== undefined &&
      (typeof body.clientRecordId !== "string" || !body.clientRecordId.trim())
    ) {
      return invalid("clientRecordId must be a non-empty string");
    }
    const clientRecordId =
      typeof body.clientRecordId === "string" ? body.clientRecordId.trim() : "";
    if (clientRecordId.length > 128) {
      return invalid("clientRecordId must be 128 characters or fewer");
    }
    if (clientRecordId) payload.clientRecordId = clientRecordId;
  } else {
    payload.transferId = transferId;
    const baseline = canonicalWalletTransferBaseline(body.baseline);
    if (baseline) payload.baseline = baseline;
  }
  return { payload };
}

export async function handleWalletTransferMutation(
  req: Request,
  operation: WalletTransferOperation,
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse(
      { success: false, error: "Method not allowed", code: "VALIDATION_ERROR" },
      405,
    );
  }
  const url = Deno.env.get("SUPABASE_URL");
  const key = supabaseSecretKey();
  if (!url || !key) {
    return jsonResponse(
      {
        success: false,
        error: "Server configuration error",
        code: "SERVER_ERROR",
      },
      500,
    );
  }
  const functionName = `${operation}-wallet-transfer`;
  const label = `[${functionName}]`;
  let userId: string | null | undefined = null;
  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return fail("VALIDATION_ERROR", "Invalid JSON body");
    }
    if (!isRecord(body)) return fail("VALIDATION_ERROR", "Invalid JSON body");
    const normalized = normalizeWalletTransferRequest(body, operation);
    if ("failure" in normalized) {
      return fail(normalized.failure, normalized.error);
    }

    const supabase = createClient(url, key, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: {
        headers: { "X-Client-Info": `moneko-${operation}-account-transfer` },
      },
    });
    const auth = await authenticateUserOrInternalSecret(req, supabase);
    if (!auth.success) {
      return jsonResponse(
        {
          success: false,
          error: auth.error ?? "Unauthorized",
          code: "UNAUTHORIZED",
        },
        auth.statusCode ?? 401,
      );
    }
    userId = auth.isInternalService ? uuid(body.userId) : auth.userId;
    if (!userId) return fail("VALIDATION_ERROR", "Valid userId is required");
    const refused = (key: string) => {
      if (COUNTED_REFUSALS.has(key)) {
        reportEdgeFunctionErrorInBackground({
          functionName,
          error: key,
          severity: "expected",
          code: key,
          phase: "mutate_wallet_transfer",
          retryable: false,
          persistence: "not_persisted",
          userId,
          context: { operation },
        });
      }
      return fail(key);
    };

    const { data, error } = await supabase.rpc("mutate_wallet_transfer_v2", {
      p_actor_user_id: userId,
      p_operation: operation,
      p_payload: normalized.payload,
    });
    if (error) {
      if (failures[error.message]) return refused(error.message);
      if (SPLIT_FEE_REFUSALS.some((code) => error.message?.includes(code))) {
        return refused("TRANSFER_FEE_SPLIT");
      }
      // A wallet check in the table trigger (a wallet archived or moved
      // between the function's checks and its write).
      if (error.code === "23503") return fail("ACCOUNT_NOT_FOUND");
      if (error.code === "23514" || error.code === "22023") {
        return fail("VALIDATION_ERROR");
      }
      if (error.code === "42501") return fail("UNAUTHORIZED");
      console.error(
        `${label} atomic mutation failed`,
        error.code,
        error.message,
      );
      // The database function is one transaction: a database error rolled
      // both legs and the fee back. Without a code (network) it is unknown.
      await reportEdgeFunctionError({
        functionName,
        error,
        code: "WALLET_TRANSFER_RPC_FAILED",
        phase: "mutate_wallet_transfer",
        retryable: true,
        persistence: error.code ? "rolled_back" : "unknown",
        userId,
        context: { operation, dbCode: error.code ?? null },
      });
      return jsonResponse(
        {
          success: false,
          error: `Failed to ${operation} transfer`,
          code: "SERVER_ERROR",
        },
        500,
      );
    }
    if (!isRecord(data) || !isRecord(data.data)) {
      console.error(`${label} empty mutation result`);
      // The transaction committed, but the reply cannot tell what it did.
      await reportEdgeFunctionError({
        functionName,
        error: new Error("mutate_wallet_transfer_v2 returned no transfer"),
        code: "WALLET_TRANSFER_EMPTY_RESULT",
        phase: "mutate_wallet_transfer",
        persistence: "unknown",
        userId,
        context: { operation },
      });
      return jsonResponse(
        {
          success: false,
          error: `Failed to ${operation} transfer`,
          code: "SERVER_ERROR",
        },
        500,
      );
    }
    if (data.applied === false) {
      return jsonResponse({
        success: true,
        applied: false,
        data: data.data,
        conflicts: Array.isArray(data.conflicts) ? data.conflicts : [],
      });
    }
    return jsonResponse({ success: true, data: data.data });
  } catch (error) {
    console.error(label, error instanceof Error ? error.message : error);
    await reportEdgeFunctionError({
      functionName,
      error,
      code: "WALLET_TRANSFER_UNHANDLED",
      phase: "handle_wallet_transfer",
      persistence: "unknown",
      userId,
      context: { operation },
    });
    return jsonResponse(
      {
        success: false,
        error: `Failed to ${operation} transfer`,
        code: "SERVER_ERROR",
      },
      500,
    );
  }
}
