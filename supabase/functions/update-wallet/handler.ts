import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { getAccountOrNull, sanitizeUuid } from "../shared/accounts.ts";
import {
  reportEdgeFunctionError,
  reportEdgeFunctionErrorInBackground,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface RequestBody {
  userId?: string;
  accountId: string;
  name?: string;
  icon?: string;
  color?: string;
  logoUrl?: string | null;
  currency?: string;
  openingBalanceCents?: number;
  goalAmountCents?: number | null;
  isDefault?: boolean;
  excludeFromAnalytics?: boolean;
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Database failures a retry can get past (no response, connection, pool,
// timeout, lock or serialization). Anything else is the database refusing
// this edit, which a retry repeats.
const TRANSIENT_DB_CODE_PREFIXES = ["08", "53", "57P", "PGRST00"];
const TRANSIENT_DB_CODES = new Set(["40001", "40P01", "55P03", "57014"]);

function isTransientDbError(error: { code?: string | null }): boolean {
  const code = String(error.code ?? "");
  return (
    code === "" ||
    TRANSIENT_DB_CODES.has(code) ||
    TRANSIENT_DB_CODE_PREFIXES.some((prefix) => code.startsWith(prefix))
  );
}

function normalizeCurrency(value?: string | null): string | null {
  const normalized = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

interface OptionalLogoUrlResult {
  ok: boolean;
  value: string | null;
  error?: string;
}

function parseOptionalLogoUrl(
  value: unknown,
  supabaseUrl: string,
  userId: string,
): OptionalLogoUrlResult {
  if (value == null) return { ok: true, value: null };
  if (typeof value !== "string") {
    return { ok: false, value: null, error: "Invalid logo URL" };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  try {
    const url = new URL(trimmed);
    const projectUrl = new URL(supabaseUrl);
    const isLocalProject = ["localhost", "127.0.0.1"].includes(
      projectUrl.hostname,
    );
    const hasAllowedProtocol =
      url.protocol === "https:" || (isLocalProject && url.protocol === "http:");
    const expectedPrefix = `/storage/v1/object/public/public/${userId}/wallet-logos/`;
    if (
      !hasAllowedProtocol ||
      url.host !== projectUrl.host ||
      !decodeURIComponent(url.pathname).startsWith(expectedPrefix)
    ) {
      return { ok: false, value: null, error: "Invalid logo URL" };
    }
    return { ok: true, value: trimmed };
  } catch (_) {
    return { ok: false, value: null, error: "Invalid logo URL" };
  }
}

export const handler = withEdgeErrorReporting<void>("update-wallet", withCors(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      { success: false, error: "Method not allowed", code: "VALIDATION_ERROR" },
      405,
    );
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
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

  let userId: string | null | undefined = null;
  try {
    const body = (await req.json()) as RequestBody;
    const accountId = sanitizeUuid(body.accountId ?? null);
    if (!accountId) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid accountId",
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
      global: { headers: { "X-Client-Info": "moneko-update-account" } },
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

    userId = auth.isInternalService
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

    const account = await getAccountOrNull(supabase, accountId);
    if (!account || account.is_archived) {
      return jsonResponse(
        { success: false, error: "Account not found", code: "NOT_FOUND" },
        404,
      );
    }

    const householdId = account.household_id as string | null;
    if (!householdId && account.user_id !== userId) {
      return jsonResponse(
        { success: false, error: "Forbidden", code: "UNAUTHORIZED" },
        403,
      );
    }

    if (householdId) {
      const { data: membership, error: membershipError } = await supabase
        .from("household_members")
        .select("id")
        .eq("household_id", householdId)
        .eq("user_id", userId)
        .maybeSingle();
      // A failed read is not a refusal: 403 would drop a queued edit.
      if (membershipError) throw membershipError;
      if (!membership) {
        return jsonResponse(
          { success: false, error: "Forbidden", code: "UNAUTHORIZED" },
          403,
        );
      }
    }

    // Bank-linked balances are managed by the bank sync, as in
    // update-wallet-balance. Desktop resends the stored opening balance with
    // every edit, so only a different value is refused.
    if (
      account.linked_bank_account_id &&
      Number.isFinite(body.openingBalanceCents) &&
      Math.round(Number(body.openingBalanceCents)) !==
        Number(account.opening_balance_cents ?? 0)
    ) {
      return jsonResponse(
        {
          success: false,
          error: "Linked bank balances are managed by the bank sync",
          code: "BANK_LINKED_BALANCE_MANAGED",
        },
        409,
      );
    }

    const updates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if (typeof body.name === "string" && body.name.trim().length > 0) {
      updates.name = body.name.trim();
    }
    if (typeof body.icon === "string" && body.icon.trim().length > 0) {
      updates.icon = body.icon.trim();
    }
    if (typeof body.color === "string" && body.color.trim().length > 0) {
      updates.color = body.color.trim();
    }
    if ("logoUrl" in body) {
      const logoUrlResult = parseOptionalLogoUrl(
        body.logoUrl,
        SUPABASE_URL,
        userId,
      );
      if (!logoUrlResult.ok) {
        return jsonResponse(
          {
            success: false,
            error: logoUrlResult.error ?? "Invalid logo URL",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }
      updates.logo_url = logoUrlResult.value;
    }
    if (body.currency != null) {
      const currency = normalizeCurrency(body.currency);
      if (!currency) {
        return jsonResponse(
          {
            success: false,
            error: "Valid currency is required",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }
      const currentCurrency = normalizeCurrency(String(account.currency ?? ""));
      if (currency !== currentCurrency) {
        return jsonResponse(
          {
            success: false,
            error: "Wallet currency cannot be changed after creation",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }
      updates.currency = currency;
    }
    if (Number.isFinite(body.openingBalanceCents)) {
      updates.opening_balance_cents = Math.round(
        Number(body.openingBalanceCents),
      );
    }
    if (
      body.goalAmountCents === null ||
      Number.isFinite(body.goalAmountCents)
    ) {
      updates.goal_amount_cents =
        body.goalAmountCents == null
          ? null
          : Math.round(Number(body.goalAmountCents));
    }
    if (typeof body.isDefault === "boolean") {
      updates.is_default = body.isDefault;
    }
    if (
      body.excludeFromAnalytics != null &&
      typeof body.excludeFromAnalytics !== "boolean"
    ) {
      return jsonResponse(
        {
          success: false,
          error: "excludeFromAnalytics must be a boolean",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }
    if (typeof body.excludeFromAnalytics === "boolean") {
      updates.exclude_from_analytics = body.excludeFromAnalytics;
    }

    let demotedDefaultIds: string[] = [];
    if (body.isDefault === true) {
      const accountCurrency = normalizeCurrency(String(account.currency ?? ""));
      if (!accountCurrency) {
        return jsonResponse(
          {
            success: false,
            error: "Wallet currency is invalid",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }
      let resetQuery = supabase
        .from("accounts")
        .update({ is_default: false })
        .eq("is_default", true)
        .eq("is_archived", false)
        .eq("currency", accountCurrency);
      if (householdId) {
        resetQuery = resetQuery.eq("household_id", householdId);
      } else {
        resetQuery = resetQuery.eq("user_id", userId).is("household_id", null);
      }
      const { data: demoted, error: resetError } = await resetQuery.select(
        "id",
      );
      demotedDefaultIds = (demoted ?? []).map(({ id }) => String(id));
      if (resetError) {
        await reportEdgeFunctionError({
          functionName: "update-wallet",
          error: resetError,
          code: "WALLET_DEFAULT_RESET_FAILED",
          phase: "reset_default_wallet",
          retryable: true,
          persistence: "not_persisted",
          userId,
          context: { wallet_id: accountId },
        });
        return jsonResponse(
          {
            success: false,
            error: "Failed to update default",
            code: "SERVER_ERROR",
          },
          500,
        );
      }
    }

    const { data, error } = await supabase
      .from("accounts")
      .update(updates)
      .eq("id", accountId)
      .select()
      .single();

    if (error || !data) {
      console.error("[update-account]", error);
      // The handover was the first of two writes: a refused edit must not
      // leave the currency without its default wallet.
      if (demotedDefaultIds.length > 0) {
        const { error: restoreError } = await supabase
          .from("accounts")
          .update({ is_default: true })
          .in("id", demotedDefaultIds)
          .eq("is_archived", false);
        if (restoreError) {
          console.error("[update-account] default restore", restoreError);
          // The currency's previous default stays demoted: no default.
          await reportEdgeFunctionError({
            functionName: "update-wallet",
            error: restoreError,
            severity: "critical",
            code: "WALLET_DEFAULT_RESTORE_FAILED",
            phase: "restore_default_wallet",
            persistence: "partial",
            userId,
            context: { wallet_id: accountId, demoted_wallet_ids: demotedDefaultIds },
          });
        }
      }
      // A transient database failure is retryable (500); only the database
      // refusing this edit is final (400).
      const isServerFailure = error == null || isTransientDbError(error);
      if (isServerFailure) {
        await reportEdgeFunctionError({
          functionName: "update-wallet",
          error: error ?? "Wallet update returned no row",
          code: "WALLET_UPDATE_FAILED",
          phase: "update_wallet",
          retryable: true,
          persistence: "not_persisted",
          userId,
          context: { wallet_id: accountId, dbCode: error?.code ?? null },
        });
      } else {
        // Constraint, data and trigger refusals are business refusals; any
        // other final database error (e.g. a missing column) is a defect.
        const dbCode = String(error.code ?? "");
        const isRefusal = ["22", "23", "P0"].some((prefix) =>
          dbCode.startsWith(prefix)
        ) || dbCode === "PGRST116";
        reportEdgeFunctionErrorInBackground({
          functionName: "update-wallet",
          error,
          severity: isRefusal ? "expected" : "error",
          code: "WALLET_UPDATE_REFUSED",
          phase: "update_wallet",
          retryable: false,
          persistence: "not_persisted",
          userId,
          context: { wallet_id: accountId, dbCode: error.code ?? null },
        });
      }
      return jsonResponse(
        {
          success: false,
          error: isServerFailure
            ? "Failed to update account"
            : "Wallet update is not allowed for the current state",
          code: isServerFailure ? "SERVER_ERROR" : "VALIDATION_ERROR",
        },
        isServerFailure ? 500 : 400,
      );
    }

    return jsonResponse({ success: true, data });
  } catch (error) {
    console.error("[update-account]", error);
    await reportEdgeFunctionError({
      functionName: "update-wallet",
      error,
      code: "WALLET_UPDATE_UNHANDLED",
      phase: "update_wallet",
      persistence: "unknown",
      userId,
    });
    return jsonResponse(
      {
        success: false,
        error: "Failed to update account",
        code: "SERVER_ERROR",
      },
      500,
    );
  }
}));
