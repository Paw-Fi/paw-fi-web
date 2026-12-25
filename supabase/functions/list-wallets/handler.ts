import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { assertScopeAccessStrict, sanitizeUuid } from "../shared/accounts.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { walletLedgerToday } from "../shared/wallet-ledger-today.ts";
import { bankWalletHistoryStarts } from "../shared/bank-wallet-history-start.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface RequestBody {
  householdId?: string;
  // Several Spaces in one request; null is Personal. The reply holds, per
  // Space, the status and the answer a request for it alone would get.
  householdIds?: Array<string | null>;
  userId?: string;
  includeArchived?: boolean;
  currency?: string;
  currencies?: string[];
  monthStart?: string;
  currentMonthStart?: string;
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface WalletLedgerTotals {
  expenseOut: Record<string, number>;
  incomeIn: Record<string, number>;
  transferOut: Record<string, number>;
  transferIn: Record<string, number>;
}

interface WalletLedgerScope {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  userId: string;
  householdId: string | null;
  accountIds: string[];
  today: string;
}

// One aggregate statement per request. The migration that adds it is applied
// before this function is deployed; there is no row-by-row fallback.
async function readWalletLedgerTotals(
  scope: WalletLedgerScope & { selectedCurrency: string | null },
): Promise<WalletLedgerTotals> {
  const { data, error } = await scope.supabase.rpc(
    "get_wallet_ledger_totals_v1",
    {
      p_user_id: scope.userId,
      p_household_id: scope.householdId,
      p_account_ids: scope.accountIds,
      p_selected_currency: scope.selectedCurrency,
      p_today: scope.today,
    },
  );
  if (error) throw error;
  if (!Array.isArray(data)) throw new Error("Wallet ledger totals missing");
  const totals: WalletLedgerTotals = {
    expenseOut: {},
    incomeIn: {},
    transferOut: {},
    transferIn: {},
  };
  // deno-lint-ignore no-explicit-any
  for (const row of data as any[]) {
    const accountId = row.account_id as string;
    totals.expenseOut[accountId] = Number(row.expense_out_cents || 0);
    totals.incomeIn[accountId] = Number(row.income_in_cents || 0);
    totals.transferOut[accountId] = Number(row.transfer_out_cents || 0);
    totals.transferIn[accountId] = Number(row.transfer_in_cents || 0);
  }
  return totals;
}

function toMap(rows: Array<{ account_id: string; amount_cents: number }>) {
  const result: Record<string, number> = {};
  for (const row of rows) {
    result[row.account_id] = Number(row.amount_cents || 0);
  }
  return result;
}

function normalizeCurrency(value?: string | null): string | null {
  const normalized = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

function normalizeCurrencies(values?: string[] | null): string[] | null {
  if (values == null) return null;
  if (values.length > 20) return null;

  const currencies = values.map((value) => normalizeCurrency(value));
  if (currencies.some((value) => value == null)) return null;

  const normalized = Array.from(
    new Set(currencies.filter((value): value is string => value != null)),
  ).sort();
  return normalized.length > 0 ? normalized : null;
}

function normalizeDate(value?: string | null): string | null {
  const trimmed = (value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const parsed = new Date(`${trimmed}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return null;
  return trimmed;
}

const maxSpacesPerRequest = 50;

function isSpaceList(values: unknown): values is Array<string | null> {
  return Array.isArray(values) && values.length > 0 &&
    values.length <= maxSpacesPerRequest &&
    values.every((value) => value === null || typeof value === "string");
}

interface WalletListReply {
  status: number;
  body: Record<string, unknown>;
}

const invalidSpace: WalletListReply = {
  status: 400,
  body: {
    success: false,
    error: "Invalid householdId",
    code: "VALIDATION_ERROR",
  },
};

const listFailure: WalletListReply = {
  status: 500,
  body: {
    success: false,
    error: "Failed to list accounts",
    code: "SERVER_ERROR",
  },
};

/** The balance the bank reports, per linked bank account that has one. */
async function readBankBalances(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  bankAccountIds: string[],
): Promise<Map<string, number>> {
  const balances = new Map<string, number>();
  if (bankAccountIds.length === 0) return balances;
  const { data, error } = await supabase
    .from("bank_accounts")
    .select("id, type, provider_balance_current_cents")
    .in("id", bankAccountIds);
  if (error) throw error;
  // deno-lint-ignore no-explicit-any
  for (const bankAccount of (data ?? []) as any[]) {
    if (bankAccount.provider_balance_current_cents == null) continue;
    const current = Number(bankAccount.provider_balance_current_cents);
    const type = String(bankAccount.type ?? "").toLowerCase();
    // Plaid reports what is owed as positive and an overpaid card as
    // negative.
    balances.set(
      bankAccount.id,
      type === "credit" || type === "loan" ? -current : current,
    );
  }
  return balances;
}

/** What a request for the wallets of one Space gets. */
async function listSpaceWallets({
  supabase,
  userId,
  householdId,
  today,
  selectedCurrency,
  selectedCurrencies,
  includeArchived,
}: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  userId: string;
  householdId: string | null;
  today: Promise<string>;
  selectedCurrency: string | null;
  selectedCurrencies: string[] | null;
  includeArchived: boolean;
}): Promise<WalletListReply> {
  let accountsQuery = supabase
    .from("accounts")
    .select(
      "id, user_id, household_id, name, icon, color, logo_url, currency, opening_balance_cents, goal_amount_cents, is_default, is_system, is_archived, exclude_from_analytics, linked_bank_account_id, created_at, updated_at",
    )
    .order("is_default", { ascending: false })
    .order("is_system", { ascending: false })
    .order("name", { ascending: true });

  if (!includeArchived) {
    accountsQuery = accountsQuery.eq("is_archived", false);
  }

  if (householdId) {
    accountsQuery = accountsQuery.eq("household_id", householdId);
  } else {
    accountsQuery = accountsQuery
      .eq("user_id", userId)
      .is("household_id", null);
  }

  if (selectedCurrencies != null) {
    accountsQuery = accountsQuery.in("currency", selectedCurrencies);
  }

  // None of these waits for another. What was read is only answered to
  // someone who may see the Space.
  const [access, wallets, day] = await Promise.allSettled([
    assertScopeAccessStrict(supabase, userId, householdId),
    accountsQuery,
    today,
  ]);
  if (access.status === "rejected") throw access.reason;
  if (!access.value) {
    return {
      status: 403,
      body: { success: false, error: "Forbidden scope", code: "UNAUTHORIZED" },
    };
  }
  if (wallets.status === "rejected") throw wallets.reason;
  const { data: accounts, error: accountsError } = wallets.value;
  if (accountsError) {
    await reportEdgeFunctionError({
      functionName: "list-wallets",
      error: accountsError,
      code: "WALLET_LIST_READ_FAILED",
      phase: "read_accounts",
      retryable: true,
      userId,
    });
    return listFailure;
  }

  const accountIds = (accounts ?? []).map((row: any) => row.id as string);
  if (accountIds.length === 0) {
    return { status: 200, body: { success: true, data: [] } };
  }
  if (day.status === "rejected") throw day.reason;

  const linked = (accounts ?? []).filter((row: any) =>
    Boolean(row.linked_bank_account_id)
  );
  const [ledger, bankBalances, historyStarts] = await Promise.all([
    readWalletLedgerTotals({
      supabase,
      userId,
      householdId,
      accountIds,
      today: day.value,
      selectedCurrency,
    }),
    readBankBalances(
      supabase,
      linked.map((row: any) => row.linked_bank_account_id as string),
    ),
    bankWalletHistoryStarts(supabase, linked.map((row: any) => row.id)),
  ]);
  const { expenseOut, incomeIn, transferOut, transferIn } = ledger;

  const data = (accounts ?? []).map((row: any) => {
    const accountId = row.id as string;
    const opening = Number(row.opening_balance_cents || 0);
    const fallbackBalanceCents = opening +
      (incomeIn[accountId] ?? 0) -
      (expenseOut[accountId] ?? 0) +
      (transferIn[accountId] ?? 0) -
      (transferOut[accountId] ?? 0);
    const bankBalanceCents = row.linked_bank_account_id
      ? bankBalances.get(row.linked_bank_account_id)
      : undefined;

    return {
      ...row,
      current_balance_cents: bankBalanceCents ?? fallbackBalanceCents,
      has_provider_balance: bankBalanceCents !== undefined,
      // Past balances are worked out backwards from the bank's; before this
      // day they are unknown.
      bank_history_start: bankBalanceCents === undefined
        ? null
        : historyStarts.get(accountId) ?? null,
      transfer_summary: {
        total_in_cents: transferIn[accountId] ?? 0,
        total_out_cents: transferOut[accountId] ?? 0,
      },
    };
  });

  return { status: 200, body: { success: true, data } };
}

export const handler = withEdgeErrorReporting<void>("list-wallets", withCors(async (req: Request) => {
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
    if (body.currencies != null && !Array.isArray(body.currencies)) {
      return jsonResponse(
        {
          success: false,
          error: "currencies must be an array",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }
    const householdId = sanitizeUuid(body.householdId ?? null);
    if (body.householdId && !householdId) {
      return jsonResponse(invalidSpace.body, invalidSpace.status);
    }
    const householdIds = body.householdIds;
    if (householdIds != null && !isSpaceList(householdIds)) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid householdIds",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }
    const selectedCurrency = normalizeCurrency(body.currency);
    const selectedCurrencies = normalizeCurrencies(body.currencies) ??
      (selectedCurrency ? [selectedCurrency] : null);
    if (body.currency && !selectedCurrency) {
      return jsonResponse(
        {
          success: false,
          error: "Invalid currency",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }
    if (body.currencies != null && selectedCurrencies == null) {
      return jsonResponse(
        {
          success: false,
          error: body.currencies.length > 20
            ? "Too many currencies"
            : "Invalid currencies",
          code: "VALIDATION_ERROR",
        },
        400,
      );
    }
    if (body.monthStart || body.currentMonthStart) {
      const normalizedMonthStart = normalizeDate(
        body.monthStart ?? body.currentMonthStart,
      );
      if (!normalizedMonthStart) {
        return jsonResponse(
          {
            success: false,
            error: "Invalid monthStart",
            code: "VALIDATION_ERROR",
          },
          400,
        );
      }
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: { headers: { "X-Client-Info": "moneko-list-accounts" } },
    });

    const auth = await authenticateUserOrInternalSecret(req, supabase);
    if (!auth.success) {
      return jsonResponse(
        {
          success: false,
          error: auth.error ?? "Unauthorized",
          code: auth.statusCode === 401 ? "UNAUTHORIZED" : "VALIDATION_ERROR",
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

    const today = walletLedgerToday(supabase, userId);
    let failureReported = false;
    const listSpace = async (householdId: string | null) => {
      try {
        return await listSpaceWallets({
          supabase,
          userId: userId!,
          householdId,
          today,
          selectedCurrency,
          selectedCurrencies,
          includeArchived: body.includeArchived === true,
        });
      } catch (error) {
        console.error("[list-accounts]", error);
        if (!failureReported) {
          failureReported = true;
          await reportEdgeFunctionError({
            functionName: "list-wallets",
            error,
            code: "WALLET_LIST_FAILED",
            phase: "list_wallets",
            retryable: true,
            userId,
          });
        }
        return listFailure;
      }
    };

    if (householdIds != null) {
      // One Space that cannot be read does not take the others with it.
      const replies = await Promise.all(householdIds.map((value) => {
        const householdId = sanitizeUuid(value);
        return value && !householdId
          ? invalidSpace
          : listSpace(householdId);
      }));
      return jsonResponse({
        success: true,
        data: replies.map(({ status, body }, index) => ({
          householdId: householdIds[index],
          status,
          ...body,
        })),
      });
    }
    const reply = await listSpace(householdId);
    return jsonResponse(reply.body, reply.status);
  } catch (error) {
    console.error("[list-accounts]", error);
    await reportEdgeFunctionError({
      functionName: "list-wallets",
      error,
      code: "WALLET_LIST_FAILED",
      phase: "list_wallets",
      retryable: true,
      userId,
    });
    return jsonResponse(
      {
        success: false,
        error: "Failed to list accounts",
        code: "SERVER_ERROR",
      },
      500,
    );
  }
}));
