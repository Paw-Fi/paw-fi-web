import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { readWalletLedgerPages } from "../shared/wallet-ledger-pages.ts";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { assertScopeAccess, sanitizeUuid } from "../shared/accounts.ts";

interface RequestBody {
  householdId?: string;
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

// One aggregate statement per request. Returns null when the database does
// not have the function yet; the caller then reads the ledger page by page.
async function readWalletLedgerTotals(
  scope: WalletLedgerScope & { selectedCurrency: string | null },
): Promise<WalletLedgerTotals | null> {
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
  if (error) {
    if (error.code === "PGRST202" || error.code === "42883") return null;
    throw error;
  }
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

async function readWalletLedgerTotalsByPaging(
  { supabase, userId, householdId, accountIds, today, accountCurrencyById }:
    & WalletLedgerScope
    & { accountCurrencyById: Map<string, string> },
): Promise<WalletLedgerTotals> {
  const expenseRows = await readWalletLedgerPages((afterId) => {
    let query = supabase
      .from("expenses")
      .select(
        "id, account_id, amount_cents, type, is_recurring, currency, analytics_is_final",
      )
      .in("account_id", accountIds)
      .eq("is_recurring", false)
      .lte("date", today)
      .is("deleted_at", null)
      .order("id", { ascending: true }).limit(500);
    query = householdId
      ? query.eq("household_id", householdId).or(
        `user_id.eq.${userId},privacy_scope.in.(full,balances_only)`,
      )
      : query.is("household_id", null);
    if (afterId) query = query.gt("id", afterId);
    return query;
  });

  const expenseOut: Record<string, number> = {};
  const incomeIn: Record<string, number> = {};
  for (const row of (expenseRows ?? []) as any[]) {
    if (row.is_recurring === true || row.analytics_is_final === false) {
      continue;
    }
    const accountId = row.account_id as string;
    const walletCurrency = accountCurrencyById.get(accountId);
    const rowCurrency = String(row.currency ?? "")
      .trim()
      .toUpperCase();
    if (walletCurrency && rowCurrency !== walletCurrency) continue;
    const amount = Number(row.amount_cents || 0);
    const type = String(row.type ?? "expense").toLowerCase();
    if (type === "income") {
      incomeIn[accountId] = (incomeIn[accountId] ?? 0) + amount;
    } else {
      expenseOut[accountId] = (expenseOut[accountId] ?? 0) + amount;
    }
  }

  const transferOutRows = await readWalletLedgerPages((afterId) => {
    let query = supabase
      .from("account_transfers")
      .select("id, from_account_id, amount_cents, currency")
      .in("from_account_id", accountIds)
      .order("id", { ascending: true }).limit(500);
    if (afterId) query = query.gt("id", afterId);
    return query;
  });
  const transferInRows = await readWalletLedgerPages((afterId) => {
    let query = supabase
      .from("account_transfers")
      .select("id, to_account_id, amount_cents, currency")
      .in("to_account_id", accountIds)
      .order("id", { ascending: true }).limit(500);
    if (afterId) query = query.gt("id", afterId);
    return query;
  });

  const transferOut: Record<string, number> = {};
  for (const row of (transferOutRows ?? []) as any[]) {
    const key = row.from_account_id as string;
    const walletCurrency = accountCurrencyById.get(key);
    const rowCurrency = String(row.currency ?? "")
      .trim()
      .toUpperCase();
    if (walletCurrency && rowCurrency !== walletCurrency) continue;
    transferOut[key] = (transferOut[key] ?? 0) +
      Number(row.amount_cents || 0);
  }

  const transferIn: Record<string, number> = {};
  for (const row of (transferInRows ?? []) as any[]) {
    const key = row.to_account_id as string;
    const walletCurrency = accountCurrencyById.get(key);
    const rowCurrency = String(row.currency ?? "")
      .trim()
      .toUpperCase();
    if (walletCurrency && rowCurrency !== walletCurrency) continue;
    transferIn[key] = (transferIn[key] ?? 0) + Number(row.amount_cents || 0);
  }

  return { expenseOut, incomeIn, transferOut, transferIn };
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

Deno.serve(withCors(async (req: Request) => {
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
      return jsonResponse(
        {
          success: false,
          error: "Invalid householdId",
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

    const canAccess = await assertScopeAccess(supabase, userId, householdId);
    if (!canAccess) {
      return jsonResponse(
        { success: false, error: "Forbidden scope", code: "UNAUTHORIZED" },
        403,
      );
    }

    const includeArchived = body.includeArchived === true;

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

    const { data: accounts, error: accountsError } = await accountsQuery;
    if (accountsError) {
      return jsonResponse(
        {
          success: false,
          error: "Failed to list accounts",
          code: "SERVER_ERROR",
        },
        500,
      );
    }

    const accountIds = (accounts ?? []).map((row: any) => row.id as string);
    const accountCurrencyById = new Map<string, string>();
    for (const row of (accounts ?? []) as any[]) {
      accountCurrencyById.set(
        row.id as string,
        String(row.currency ?? selectedCurrency ?? "USD")
          .trim()
          .toUpperCase(),
      );
    }
    if (accountIds.length === 0) {
      return jsonResponse({ success: true, data: [] });
    }

    const today = new Date().toISOString().slice(0, 10);
    const ledger = { supabase, userId, householdId, accountIds, today };
    const { expenseOut, incomeIn, transferOut, transferIn } =
      (await readWalletLedgerTotals({ ...ledger, selectedCurrency })) ??
        (await readWalletLedgerTotalsByPaging({
          ...ledger,
          accountCurrencyById,
        }));

    const linkedBankAccountIds = (accounts ?? [])
      .map((row: any) => row.linked_bank_account_id as string | null)
      .filter((id: string | null): id is string => Boolean(id));
    const providerBalanceByBankAccountId = new Map<string, number>();
    if (linkedBankAccountIds.length > 0) {
      const { data: bankAccountRows, error: bankAccountError } = await supabase
        .from("bank_accounts")
        .select("id, type, provider_balance_current_cents")
        .in("id", linkedBankAccountIds);
      if (bankAccountError) throw bankAccountError;
      for (const bankAccount of (bankAccountRows ?? []) as any[]) {
        if (bankAccount.provider_balance_current_cents == null) continue;
        const current = Number(bankAccount.provider_balance_current_cents);
        const type = String(bankAccount.type ?? "").toLowerCase();
        providerBalanceByBankAccountId.set(
          bankAccount.id,
          type === "credit" || type === "loan" ? -Math.abs(current) : current,
        );
      }
    }

    const payload = (accounts ?? []).map((row: any) => {
      const accountId = row.id as string;
      const opening = Number(row.opening_balance_cents || 0);
      const fallbackBalanceCents = opening +
        (incomeIn[accountId] ?? 0) -
        (expenseOut[accountId] ?? 0) +
        (transferIn[accountId] ?? 0) -
        (transferOut[accountId] ?? 0);
      const currentBalanceCents = row.linked_bank_account_id
        ? (providerBalanceByBankAccountId.get(row.linked_bank_account_id) ??
          fallbackBalanceCents)
        : fallbackBalanceCents;

      return {
        ...row,
        current_balance_cents: currentBalanceCents,
        has_provider_balance: row.linked_bank_account_id
          ? providerBalanceByBankAccountId.has(row.linked_bank_account_id)
          : false,
        transfer_summary: {
          total_in_cents: transferIn[accountId] ?? 0,
          total_out_cents: transferOut[accountId] ?? 0,
        },
      };
    });

    return jsonResponse({ success: true, data: payload });
  } catch (error) {
    console.error("[list-accounts]", error);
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
