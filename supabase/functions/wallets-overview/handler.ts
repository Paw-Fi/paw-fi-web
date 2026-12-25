import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { assertScopeAccessStrict, sanitizeUuid } from "../shared/accounts.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { VALID_CURRENCIES } from "../shared/currency-validator.ts";
import { walletLedgerToday } from "../shared/wallet-ledger-today.ts";
import { readWalletLedgerPages } from "../shared/wallet-ledger-pages.ts";
import { bankWalletHistoryStarts } from "../shared/bank-wallet-history-start.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface RequestBody {
  householdId?: string;
  userId?: string;
  selectedCurrency?: string;
  currentMonthStart?: string;
  monthStarts?: string[];
}

interface WalletRow {
  id: string;
  user_id: string;
  household_id: string | null;
  name: string;
  icon: string;
  color: string;
  logo_url: string | null;
  opening_balance_cents: number;
  goal_amount_cents: number | null;
  currency: string;
  is_default: boolean;
  is_system: boolean;
  is_archived: boolean;
  linked_bank_account_id: string | null;
  exclude_from_analytics: boolean;
  current_balance_cents?: number;
  has_provider_balance?: boolean;
  bank_history_start?: string | null;
}

interface WalletTransaction {
  id: string;
  userId: string | null;
  householdId: string | null;
  date: Date;
  amountCents: number;
  currency: string;
  category: string | null;
  rawText: string | null;
  splitGroupId: string | null;
  walletId: string | null;
  bankAccountId: string | null;
  type: string;
  analyticsIsFinal: boolean;
  analyticsSpendingMultiplier: number;
  analyticsCountsTowardIncome: boolean;
}

interface WalletTransfer {
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  /** What the destination wallet received, in its own currency. */
  toAmountCents: number;
  date: Date;
}

interface WalletSnapshot {
  totalIncomeCents: number;
  totalSpentCents: number;
  /** Null when a counted bank wallet's balance is not known for that month. */
  netWorthCents: number | null;
  /** Null: a bank wallet before its first imported entry. */
  walletBalances: Record<string, number | null>;
}

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function parseDateOnly(value: unknown): Date | null {
  const raw = `${value ?? ""}`.trim();
  if (!raw) return null;

  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;

  const [, yearRaw, monthRaw, dayRaw] = match;
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  if (
    !Number.isFinite(year) ||
    !Number.isFinite(month) ||
    !Number.isFinite(day)
  ) {
    return null;
  }

  return new Date(year, month - 1, day);
}

function formatDateOnly(value: Date): string {
  const year = value.getFullYear().toString().padStart(4, "0");
  const month = `${value.getMonth() + 1}`.padStart(2, "0");
  const day = `${value.getDate()}`.padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function normalizeMonthStart(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), 1);
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveTransactionWalletId(
  transaction: WalletTransaction,
  _wallets: WalletRow[],
): string | null {
  const rawWalletId = transaction.walletId?.trim();
  if (rawWalletId) return rawWalletId;
  return null;
}

function buildWalletAvailableMonths(
  now: Date,
  transactions: WalletTransaction[],
): Date[] {
  const currentMonth = normalizeMonthStart(now);
  if (transactions.length === 0) {
    return [currentMonth];
  }

  let earliest = currentMonth;
  for (const transaction of transactions) {
    const transactionMonth = normalizeMonthStart(transaction.date);
    if (transactionMonth.getTime() < earliest.getTime()) {
      earliest = transactionMonth;
    }
  }

  const months: Date[] = [];
  let cursor = currentMonth;
  while (cursor.getTime() >= earliest.getTime()) {
    months.push(cursor);
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1);
  }
  return months;
}

/**
 * A bank wallet's balance at [endExclusive], worked out backwards from the
 * balance the bank reports today; null before its first imported entry.
 *
 * Only the bank's own rows move its balance: rows added by hand and transfers
 * recorded in the app are left out. Rows older than the current link no longer
 * name their bank account (the bank was reconnected), so those all count.
 */
function pastBankWalletBalance(
  wallet: WalletRow,
  transactions: WalletTransaction[],
  endExclusive: Date,
): number | null {
  const start = parseDateOnly(wallet.bank_history_start);
  if (!start || start.getTime() >= endExclusive.getTime()) return null;
  const rows = transactions.filter((row) => row.walletId === wallet.id);
  const isLinked = (row: WalletTransaction) =>
    row.bankAccountId != null &&
    row.bankAccountId === wallet.linked_bank_account_id;
  const linkedSince = rows.filter(isLinked).reduce(
    (first, row) => Math.min(first, row.date.getTime()),
    Infinity,
  );
  let balanceCents = toNumber(wallet.current_balance_cents);
  for (const row of rows) {
    if (!row.analyticsIsFinal || row.date.getTime() < endExclusive.getTime()) {
      continue;
    }
    if (!isLinked(row) && row.date.getTime() >= linkedSince) continue;
    const amountCents = Math.abs(row.amountCents);
    balanceCents += row.type.toLowerCase() === "income"
      ? -amountCents
      : amountCents;
  }
  return balanceCents;
}

// Balances are cumulative up to the end of the month; income and spending
// count only that month (Mobile's buildWalletSnapshot with periodStart).
function buildWalletSnapshot(
  wallets: WalletRow[],
  transactions: WalletTransaction[],
  transfers: WalletTransfer[],
  periodStart: Date,
  endExclusive: Date,
): WalletSnapshot {
  const excludedWalletIds = new Set(
    wallets
      .filter((wallet) => wallet.exclude_from_analytics)
      .map((wallet) => wallet.id),
  );
  const filteredTransactions = transactions.filter(
    (transaction) => transaction.date.getTime() < endExclusive.getTime(),
  );

  let totalIncomeCents = 0;
  let totalSpentCents = 0;
  for (const transaction of filteredTransactions) {
    if (transaction.date.getTime() < periodStart.getTime()) continue;
    if (!transaction.analyticsIsFinal) continue;
    const resolvedWalletId = resolveTransactionWalletId(transaction, wallets);
    if (resolvedWalletId && excludedWalletIds.has(resolvedWalletId)) continue;
    if (transaction.analyticsCountsTowardIncome) {
      totalIncomeCents += Math.abs(transaction.amountCents);
    }
    if (transaction.analyticsSpendingMultiplier !== 0) {
      totalSpentCents +=
        Math.abs(transaction.amountCents) *
        transaction.analyticsSpendingMultiplier;
    }
  }

  const ledgerBalances: Record<string, number> = {};
  for (const wallet of wallets) {
    ledgerBalances[wallet.id] = toNumber(wallet.opening_balance_cents);
  }

  for (const transaction of filteredTransactions) {
    const resolvedWalletId = resolveTransactionWalletId(transaction, wallets);
    if (!resolvedWalletId || !(resolvedWalletId in ledgerBalances)) {
      continue;
    }

    const amountCents = Math.abs(transaction.amountCents);
    if (transaction.type.toLowerCase() === "income") {
      ledgerBalances[resolvedWalletId] += amountCents;
    } else {
      ledgerBalances[resolvedWalletId] -= amountCents;
    }
  }

  // Transfer principals move money between wallets; they are neither
  // income nor spending.
  for (const transfer of transfers) {
    if (transfer.date.getTime() >= endExclusive.getTime()) continue;
    if (transfer.fromAccountId in ledgerBalances) {
      ledgerBalances[transfer.fromAccountId] -= transfer.amountCents;
    }
    if (transfer.toAccountId in ledgerBalances) {
      ledgerBalances[transfer.toAccountId] += transfer.toAmountCents;
    }
  }

  const walletBalances: Record<string, number | null> = { ...ledgerBalances };
  for (const wallet of wallets) {
    if (!wallet.has_provider_balance) continue;
    walletBalances[wallet.id] = pastBankWalletBalance(
      wallet,
      transactions,
      endExclusive,
    );
  }
  return {
    totalIncomeCents,
    totalSpentCents,
    netWorthCents: sumWalletBalances(walletBalances, excludedWalletIds),
    walletBalances,
  };
}

/** A total without one of its wallets would read as 0 for that wallet. */
function sumWalletBalances(
  walletBalances: Record<string, number | null>,
  excludedWalletIds: Set<string>,
): number | null {
  return Object.entries(walletBalances).reduce<number | null>(
    (sum, [walletId, value]) =>
      excludedWalletIds.has(walletId)
        ? sum
        : sum == null || value == null
        ? null
        : sum + value,
    0,
  );
}

function applyCurrentWalletBalances(
  snapshot: WalletSnapshot,
  wallets: WalletRow[],
): WalletSnapshot {
  const excludedWalletIds = new Set(
    wallets
      .filter((wallet) => wallet.exclude_from_analytics)
      .map((wallet) => wallet.id),
  );
  const walletBalances = { ...snapshot.walletBalances };
  for (const wallet of wallets) {
    if (wallet.current_balance_cents != null) {
      walletBalances[wallet.id] = wallet.current_balance_cents;
    }
  }
  return {
    ...snapshot,
    walletBalances,
    netWorthCents: sumWalletBalances(walletBalances, excludedWalletIds),
  };
}

function normalizeDate(value: Date): Date {
  return new Date(value.getFullYear(), value.getMonth(), value.getDate());
}

function walletSnapshotEndExclusive(monthStart: Date, now: Date): Date {
  const normalizedMonthStart = normalizeMonthStart(monthStart);
  const currentMonthStart = normalizeMonthStart(now);
  if (normalizedMonthStart.getTime() === currentMonthStart.getTime()) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  }
  return new Date(
    normalizedMonthStart.getFullYear(),
    normalizedMonthStart.getMonth() + 1,
    1,
  );
}

export const handler = withEdgeErrorReporting<void>("wallets-overview", withCors(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ success: false, error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = supabaseSecretKey();
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse(
      { success: false, error: "Server configuration error" },
      500,
    );
  }

  let userId: string | null | undefined = null;
  try {
    const body = (await req.json()) as RequestBody;
    const householdId = sanitizeUuid(body.householdId ?? null);
    if (body.householdId && !householdId) {
      return jsonResponse(
        { success: false, error: "Invalid householdId" },
        400,
      );
    }

    const selectedCurrency = `${body.selectedCurrency ?? ""}`
      .trim()
      .toUpperCase();
    if (!VALID_CURRENCIES.includes(selectedCurrency)) {
      return jsonResponse(
        { success: false, error: "selectedCurrency is required" },
        400,
      );
    }

    const currentMonthStart = parseDateOnly(body.currentMonthStart);
    if (currentMonthStart == null) {
      return jsonResponse(
        { success: false, error: "currentMonthStart is required" },
        400,
      );
    }

    const requestedMonthStarts = (body.monthStarts ?? [])
      .map(parseDateOnly)
      .filter((value): value is Date => value != null)
      .map(normalizeMonthStart);
    const requestedMonths =
      requestedMonthStarts.length > 0
        ? requestedMonthStarts
        : [normalizeMonthStart(currentMonthStart)];

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: { headers: { "X-Client-Info": "moneko-wallets-overview" } },
    });

    const auth = await authenticateUserOrInternalSecret(req, supabase);
    if (!auth.success) {
      return jsonResponse(
        { success: false, error: auth.error ?? "Unauthorized" },
        auth.statusCode ?? 401,
      );
    }

    userId = auth.isInternalService
      ? sanitizeUuid(body.userId ?? null)
      : auth.userId;
    if (!userId) {
      return jsonResponse(
        { success: false, error: "Valid userId is required" },
        400,
      );
    }

    let accountsQuery = supabase
      .from("accounts")
      .select(
        "id, user_id, household_id, name, icon, color, logo_url, currency, opening_balance_cents, goal_amount_cents, is_default, is_system, is_archived, exclude_from_analytics, linked_bank_account_id",
      )
      .eq("is_archived", false)
      .order("is_default", { ascending: false })
      .order("is_system", { ascending: false })
      .order("name", { ascending: true });

    if (householdId) {
      accountsQuery = accountsQuery.eq("household_id", householdId);
    } else {
      accountsQuery = accountsQuery
        .eq("user_id", userId)
        .is("household_id", null);
    }

    accountsQuery = accountsQuery.eq("currency", selectedCurrency);

    // None of these waits for another. What was read is only answered to
    // someone who may see the Space.
    const [access, today, accountRows] = await Promise.allSettled([
      assertScopeAccessStrict(supabase, userId, householdId),
      walletLedgerToday(supabase, userId),
      accountsQuery,
    ]);
    if (access.status === "rejected") throw access.reason;
    if (!access.value) {
      return jsonResponse({ success: false, error: "Forbidden scope" }, 403);
    }

    // "Today" is the user's own day (their preferred time zone), as in the
    // apps: rows dated after it do not count yet.
    if (today.status === "rejected") throw today.reason;
    const userToday = today.value;
    const now = parseDateOnly(userToday);
    if (now == null) throw new Error("The user's today is unavailable");

    if (accountRows.status === "rejected") throw accountRows.reason;
    const { data: accounts, error: accountsError } = accountRows.value;
    if (accountsError) {
      throw accountsError;
    }

    const wallets = ((accounts ?? []) as WalletRow[]).map((wallet) => ({
      ...wallet,
    }));
    const accountIds = wallets.map((wallet) => wallet.id);
    const linkedWallets = wallets.filter((wallet) =>
      Boolean(wallet.linked_bank_account_id)
    );

    // Everything else is read side by side.
    const noRows = { data: [], error: null };
    const readTransfers = (column: string) =>
      accountIds.length === 0
        ? Promise.resolve([])
        : readWalletLedgerPages((afterId) => {
          let page = supabase
            .from("account_transfers")
            .select(
              "id, from_account_id, to_account_id, amount_cents, to_amount_cents, date",
            )
            .in(column, accountIds);
          if (afterId) page = page.gt("id", afterId);
          return page.order("id", { ascending: true });
        });
    const [
      { data: ledgerRows, error: ledgerError },
      sentTransfers,
      receivedTransfers,
      { data: providerBalanceRows, error: providerBalanceError },
      historyStarts,
      actualRows,
    ] = await Promise.all([
      // Current balances come from the wallet ledger that list-wallets reads,
      // so both apply the same row rules, including which rows of other
      // Space members count.
      accountIds.length === 0 ? noRows : supabase.rpc(
        "get_wallet_ledger_totals_v1",
        {
          p_user_id: userId,
          p_household_id: householdId,
          p_account_ids: accountIds,
          p_selected_currency: selectedCurrency,
          p_today: userToday,
        },
      ),
      readTransfers("from_account_id"),
      readTransfers("to_account_id"),
      linkedWallets.length === 0 ? noRows : supabase
        .from("bank_accounts")
        .select("id, type, provider_balance_current_cents")
        .in("id", linkedWallets.map((wallet) => wallet.linked_bank_account_id)),
      bankWalletHistoryStarts(
        supabase,
        linkedWallets.map((wallet) => wallet.id),
      ),
      // Only recorded rows: a recurring payment counts once it is confirmed.
      readWalletLedgerPages((afterId) => {
        let page = supabase
          .from("expenses")
          .select(
            "id, user_id, household_id, date, amount_cents, currency, category, raw_text, split_group_id, account_id, bank_account_id, type, analytics_is_final, analytics_spending_multiplier, analytics_counts_toward_income, privacy_scope",
          )
          .eq("is_recurring", false)
          .is("deleted_at", null)
          .eq("currency", selectedCurrency)
          .lte("date", userToday);
        page = householdId
          ? page.eq("household_id", householdId)
          : page.eq("user_id", userId).is("household_id", null);
        if (afterId) page = page.gt("id", afterId);
        return page.order("id", { ascending: true });
      }),
    ]);

    const transfers: WalletTransfer[] = [];
    if (accountIds.length > 0) {
      if (ledgerError) throw ledgerError;
      const ledgerByWallet = new Map(
        ((ledgerRows ?? []) as Array<Record<string, unknown>>).map(
          (row) => [`${row.account_id}`, row] as const,
        ),
      );
      for (const wallet of wallets) {
        const ledger = ledgerByWallet.get(wallet.id);
        wallet.current_balance_cents = toNumber(wallet.opening_balance_cents) +
          toNumber(ledger?.income_in_cents) -
          toNumber(ledger?.expense_out_cents) +
          toNumber(ledger?.transfer_in_cents) -
          toNumber(ledger?.transfer_out_cents);
        wallet.has_provider_balance = false;
      }

      // Dated transfers for the month-end balances. A transfer between two
      // listed wallets is returned by both reads.
      const transferRows = new Map<string, Record<string, unknown>>();
      for (const row of [...sentTransfers, ...receivedTransfers]) {
        transferRows.set(row.id, row);
      }
      // Only wallets of the selected currency are listed and each leg is in
      // its own wallet's currency: the source wallet sends amount_cents, the
      // destination receives to_amount_cents. A leg on a wallet that is not
      // listed is skipped when the balances are built.
      for (const row of transferRows.values()) {
        const date = parseDateOnly(row.date);
        if (date == null) continue;
        transfers.push({
          fromAccountId: `${row.from_account_id}`,
          toAccountId: `${row.to_account_id}`,
          amountCents: toNumber(row.amount_cents),
          toAmountCents: toNumber(row.to_amount_cents ?? row.amount_cents),
          date: normalizeDate(date),
        });
      }

      if (linkedWallets.length > 0) {
        if (providerBalanceError) throw providerBalanceError;
        const providerBalances = new Map(
          ((providerBalanceRows ?? []) as Array<Record<string, unknown>>)
            .filter((row) => row.provider_balance_current_cents != null)
            .map((row) => {
              const current = toNumber(row.provider_balance_current_cents);
              const accountType = `${row.type ?? ""}`.toLowerCase();
              // Plaid reports what is owed as positive and an overpaid card
              // as negative.
              const displayBalance =
                accountType === "credit" || accountType === "loan"
                  ? -current
                  : current;
              return [`${row.id}`, displayBalance] as const;
            }),
        );
        for (const wallet of wallets) {
          const providerBalance = wallet.linked_bank_account_id
            ? providerBalances.get(wallet.linked_bank_account_id)
            : null;
          if (providerBalance != null) {
            wallet.current_balance_cents = providerBalance;
            wallet.has_provider_balance = true;
          }
        }
        for (const wallet of wallets) {
          wallet.bank_history_start = wallet.has_provider_balance
            ? historyStarts.get(wallet.id) ?? null
            : null;
        }
      }
    }

    // The wallet ledger's rule: in a Shared Space, the caller's own rows and
    // other members' rows that are not private.
    const visibleToCaller = (row: Record<string, unknown>) =>
      householdId == null ||
      row.user_id === userId ||
      row.privacy_scope === "full" ||
      row.privacy_scope === "balances_only";

    const actualTransactions: WalletTransaction[] = (
      actualRows as Array<Record<string, unknown>>
    ).filter(visibleToCaller).map((row) => ({
      id: `${row.id ?? ""}`,
      userId: row.user_id == null ? null : `${row.user_id}`,
      householdId: row.household_id == null ? null : `${row.household_id}`,
      date: normalizeDate(parseDateOnly(row.date) ?? new Date(1970, 0, 1)),
      amountCents: toNumber(row.amount_cents),
      currency: `${row.currency ?? selectedCurrency}`,
      category: row.category == null ? null : `${row.category}`,
      rawText: row.raw_text == null ? null : `${row.raw_text}`,
      splitGroupId: row.split_group_id == null ? null : `${row.split_group_id}`,
      walletId: row.account_id == null ? null : `${row.account_id}`,
      bankAccountId: row.bank_account_id == null
        ? null
        : `${row.bank_account_id}`,
      type: `${row.type ?? "expense"}`,
      analyticsIsFinal: row.analytics_is_final != false,
      analyticsSpendingMultiplier: toNumber(row.analytics_spending_multiplier),
      analyticsCountsTowardIncome: row.analytics_counts_toward_income == true,
    }));

    const availableMonths = buildWalletAvailableMonths(
      now,
      actualTransactions,
    );
    const netWorthSeries = [...availableMonths].reverse().map((monthStart) => {
      const baseSnapshot = buildWalletSnapshot(
        wallets,
        actualTransactions,
        transfers,
        monthStart,
        walletSnapshotEndExclusive(monthStart, now),
      );
      const snapshot =
        monthStart.getTime() === normalizeMonthStart(now).getTime()
          ? applyCurrentWalletBalances(baseSnapshot, wallets)
          : baseSnapshot;
      return {
        month_start: formatDateOnly(monthStart),
        net_worth_cents: snapshot.netWorthCents,
      };
    });

    const monthSnapshots = requestedMonths.map((monthStart) => {
      const baseSnapshot = buildWalletSnapshot(
        wallets,
        actualTransactions,
        transfers,
        monthStart,
        walletSnapshotEndExclusive(monthStart, now),
      );
      const snapshot =
        monthStart.getTime() === normalizeMonthStart(now).getTime()
          ? applyCurrentWalletBalances(baseSnapshot, wallets)
          : baseSnapshot;
      return {
        month_start: formatDateOnly(monthStart),
        month_end_exclusive: formatDateOnly(
          walletSnapshotEndExclusive(monthStart, now),
        ),
        income_total_cents: snapshot.totalIncomeCents,
        spent_total_cents: snapshot.totalSpentCents,
        net_worth_cents: snapshot.netWorthCents,
        wallet_balances: Object.entries(snapshot.walletBalances).map(
          ([walletId, balanceCents]) => ({
            wallet_id: walletId,
            balance_cents: balanceCents,
          }),
        ),
      };
    });

    return jsonResponse({
      success: true,
      data: {
        wallets,
        history: {
          available_months: availableMonths.map(formatDateOnly),
          net_worth_series: netWorthSeries,
        },
        month_snapshots: monthSnapshots,
      },
    });
  } catch (error) {
    console.error("[wallets-overview]", error);
    await reportEdgeFunctionError({
      functionName: "wallets-overview",
      error,
      code: "WALLETS_OVERVIEW_FAILED",
      phase: "wallets_overview",
      retryable: true,
      userId,
    });
    return jsonResponse(
      { success: false, error: "Failed to load wallet overview" },
      500,
    );
  }
}));
