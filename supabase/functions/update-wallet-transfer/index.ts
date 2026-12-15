import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { getAccountOrNull, sanitizeUuid } from "../shared/accounts.ts";
import { normalizeCalendarDateString } from "../shared/date-normalization.ts";
import { normalizeWalletTransferTime } from "../shared/wallet-transfer-time.ts";
import * as editBaseline from "../shared/transaction-edit-baseline.ts";

interface RequestBody {
  transferId: string;
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  currency: string;
  date: string;
  time?: string | null;
  note?: string | null;
  userId?: string;
  /** The stored values this edit was made from, keyed by column. */
  baseline?: unknown;
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function normalizeCurrency(value?: string | null): string | null {
  const normalized = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

/** Columns an edit's `baseline` may describe, in `conflicts` order. */
const BASELINE_FIELDS = [
  "from_account_id",
  "to_account_id",
  "amount_cents",
  "currency",
  "date",
  "time",
  "note",
] as const;

/** Equality as stored: formatting the database does not keep is ignored. */
function sameTransferValue(field: string, left: unknown, right: unknown) {
  if (field === "time") {
    // The API's HH:MM:SS clock; no recorded time (null) equals null.
    const clock = normalizeWalletTransferTime(left);
    return clock !== undefined && clock === normalizeWalletTransferTime(right);
  }
  const rule =
    field === "from_account_id" || field === "to_account_id"
      ? "account_id"
      : field;
  return editBaseline.sameStoredValue(rule, left, right);
}

function matchesRequestedTransfer(
  changes: Record<string, unknown>,
  stored: Record<string, unknown>,
) {
  return Object.entries(changes).every(([field, value]) =>
    sameTransferValue(field, value, stored[field]),
  );
}

/**
 * The baseline fields whose stored value changed after the client's
 * baseline. A transfer moves money between two wallets as one unit, so any
 * of them keeps the whole transfer as stored. Empty when the edit applies:
 * every requested value is already stored (a replay), or nothing the edit
 * was made from has changed since.
 */
function staleBaselineFields(
  changes: Record<string, unknown>,
  baseline: Record<string, unknown>,
  stored: Record<string, unknown>,
): string[] {
  if (matchesRequestedTransfer(changes, stored)) return [];
  return BASELINE_FIELDS.filter(
    (field) =>
      Object.hasOwn(baseline, field) &&
      !sameTransferValue(field, baseline[field], stored[field]),
  );
}

function missingTransfer() {
  return jsonResponse(
    { success: false, error: "Transfer not found", code: "NOT_FOUND" },
    404,
  );
}

function transferConflict(data: unknown, conflicts: readonly string[]) {
  return jsonResponse({ success: true, applied: false, data, conflicts });
}

Deno.serve(
  withCors(async (req: Request) => {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }
    if (req.method !== "POST") {
      return jsonResponse(
        {
          success: false,
          error: "Method not allowed",
          code: "VALIDATION_ERROR",
        },
        405,
      );
    }

    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return jsonResponse(
        {
          success: false,
          error: "Server configuration error",
          code: "SERVER_ERROR",
        },
        500,
      );
    }

    try {
      const body = (await req.json()) as RequestBody;
      const transferId = sanitizeUuid(body.transferId ?? null);
      const fromAccountId = sanitizeUuid(body.fromAccountId ?? null);
      const toAccountId = sanitizeUuid(body.toAccountId ?? null);
      if (
        !transferId ||
        !fromAccountId ||
        !toAccountId ||
        fromAccountId === toAccountId
      ) {
        return jsonResponse(
          {
            success: false,
            error: "Invalid transfer or account ids",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }

      const amountCents = Math.round(Number(body.amountCents));
      if (!Number.isFinite(amountCents) || amountCents <= 0) {
        return jsonResponse(
          {
            success: false,
            error: "amountCents must be > 0",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }

      const normalizedDate = normalizeCalendarDateString(body.date);
      if (!normalizedDate) {
        return jsonResponse(
          { success: false, error: "Invalid date", code: "VALIDATION_ERROR" },
          400,
        );
      }
      const time = normalizeWalletTransferTime(body.time);
      if (time === undefined) {
        return jsonResponse(
          { success: false, error: "Invalid time", code: "VALIDATION_ERROR" },
          400,
        );
      }
      const currency = normalizeCurrency(body.currency);
      if (!currency) {
        return jsonResponse(
          {
            success: false,
            error: "Invalid currency",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }

      const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
          detectSessionInUrl: false,
        },
        global: {
          headers: { "X-Client-Info": "moneko-update-account-transfer" },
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

      const userId = auth.isInternalService
        ? sanitizeUuid(body.userId ?? null)
        : auth.userId;
      if (!userId) {
        return jsonResponse(
          {
            success: false,
            error: "Valid userId is required",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }

      const { data: existingTransfer, error: transferError } = await supabase
        .from("account_transfers")
        .select("id, created_by_user_id, household_id")
        .eq("id", transferId)
        .maybeSingle();

      if (transferError) {
        console.error("[update-account-transfer] load transfer", transferError);
        return jsonResponse(
          {
            success: false,
            error: "Failed to load transfer",
            code: "SERVER_ERROR",
          },
          500,
        );
      }

      if (!existingTransfer) {
        return missingTransfer();
      }

      if (existingTransfer.created_by_user_id !== userId) {
        return jsonResponse(
          { success: false, error: "Forbidden", code: "UNAUTHORIZED" },
          403,
        );
      }

      const fromAccount = await getAccountOrNull(supabase, fromAccountId);
      const toAccount = await getAccountOrNull(supabase, toAccountId);
      if (
        !fromAccount ||
        !toAccount ||
        fromAccount.is_archived ||
        toAccount.is_archived
      ) {
        return jsonResponse(
          { success: false, error: "Account not found", code: "NOT_FOUND" },
          404,
        );
      }

      const sameScope =
        (fromAccount.household_id == null &&
          toAccount.household_id == null &&
          fromAccount.user_id === userId &&
          toAccount.user_id === userId &&
          existingTransfer.household_id == null) ||
        (fromAccount.household_id != null &&
          fromAccount.household_id === toAccount.household_id &&
          fromAccount.household_id === existingTransfer.household_id);

      if (!sameScope) {
        return jsonResponse(
          {
            success: false,
            error: "Cross-scope transfers are not allowed",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }

      const fromCurrency = String(fromAccount.currency ?? "")
        .trim()
        .toUpperCase();
      const toCurrency = String(toAccount.currency ?? "")
        .trim()
        .toUpperCase();
      if (fromCurrency !== currency || toCurrency !== currency) {
        return jsonResponse(
          {
            success: false,
            error: "Transfer currency must match both wallet currencies",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }

      if (fromAccount.household_id != null) {
        const { data: membership } = await supabase
          .from("household_members")
          .select("id")
          .eq("household_id", fromAccount.household_id)
          .eq("user_id", userId)
          .maybeSingle();
        if (!membership) {
          return jsonResponse(
            { success: false, error: "Forbidden", code: "UNAUTHORIZED" },
            403,
          );
        }
      }

      const changes = {
        from_account_id: fromAccountId,
        to_account_id: toAccountId,
        amount_cents: amountCents,
        currency,
        date: normalizedDate,
        // Older clients omit time; only an explicit value/null may replace it.
        ...(body.time !== undefined ? { time } : {}),
        note: body.note?.trim() || null,
      };

      // A late edit (a queued edit replayed after a lost reply, or an offline
      // edit that arrives after another device's newer one) must not undo a
      // newer confirmed change. Clients that queue edits send, as `baseline`,
      // the stored values the edit was made from; requests without one write
      // as before. Checked only after every authorization check above, so the
      // stored transfer never reaches a caller those checks refuse.
      const baseline =
        typeof body.baseline === "object" &&
        body.baseline !== null &&
        !Array.isArray(body.baseline)
          ? (body.baseline as Record<string, unknown>)
          : null;
      const comparedFields = baseline
        ? BASELINE_FIELDS.filter((field) => Object.hasOwn(baseline, field))
        : [];
      const householdId = existingTransfer.household_id;
      const loadCurrent = () => {
        const read = supabase
          .from("account_transfers")
          .select()
          .eq("id", transferId)
          .eq("created_by_user_id", userId);
        return (
          householdId == null
            ? read.is("household_id", null)
            : read.eq("household_id", householdId)
        ).maybeSingle();
      };
      const write = supabase
        .from("account_transfers")
        .update(changes)
        .eq("id", transferId)
        .eq("created_by_user_id", userId);
      if (householdId == null) write.is("household_id", null);
      else write.eq("household_id", householdId);

      if (baseline && comparedFields.length > 0) {
        const { data: stored, error } = await loadCurrent();
        if (error) throw error;
        if (!stored) return missingTransfer();
        const conflicts = staleBaselineFields(changes, baseline, stored);
        if (conflicts.length > 0) return transferConflict(stored, conflicts);

        // Check the compared values inside UPDATE. PostgreSQL rechecks these
        // predicates after a concurrent writer releases the row lock.
        for (const field of comparedFields) {
          if (stored[field] === null) write.is(field, null);
          else write.eq(field, stored[field]);
        }
      }

      const { data, error } = await write.select().maybeSingle();
      if (error) throw error;
      if (data) return jsonResponse({ success: true, data });
      if (!baseline || comparedFields.length === 0) return missingTransfer();

      // The guarded write never ran. Another device may already have applied
      // the same edit, or it may have committed an incompatible change.
      const { data: current, error: readError } = await loadCurrent();
      if (readError) throw readError;
      if (!current) return missingTransfer();
      if (matchesRequestedTransfer(changes, current)) {
        return jsonResponse({ success: true, data: current });
      }
      const conflicts = staleBaselineFields(changes, baseline, current);
      return transferConflict(
        current,
        conflicts.length > 0 ? conflicts : comparedFields,
      );
    } catch (error) {
      console.error("[update-account-transfer]", error);
      return jsonResponse(
        {
          success: false,
          error: "Failed to update transfer",
          code: "SERVER_ERROR",
        },
        500,
      );
    }
  }),
);
