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
import { bankWalletHistoryStarts } from "../shared/bank-wallet-history-start.ts";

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

interface RecurringRule {
  frequency: string;
  interval: number;
  anchorDate: Date;
  endDate: Date | null;
  excludedDates: Date[];
  projectionEnabled: boolean;
}

interface RecurringTransaction {
  id: string;
  userId: string | null;
  householdId: string | null;
  date: Date;
  amountCents: number;
  currency: string;
  category: string | null;
  description: string | null;
  splitGroupId: string | null;
  accountId: string | null;
  type: string;
  recurrenceRule: RecurringRule | null;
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

const projectedRecurringExpenseIdPattern = /^recurring_(.+)_([0-9]{8})$/;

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

function monthKey(value: Date): string {
  return formatDateOnly(normalizeMonthStart(value));
}

function dateKey(value: Date): string {
  const year = value.getFullYear().toString().padStart(4, "0");
  const month = `${value.getMonth() + 1}`.padStart(2, "0");
  const day = `${value.getDate()}`.padStart(2, "0");
  return `${year}${month}${day}`;
}

function buildProjectedRecurringExpenseId(
  recurringTransactionId: string,
  occurrenceDate: Date,
): string {
  return `recurring_${recurringTransactionId}_${dateKey(occurrenceDate)}`;
}

function extractRecurringTransactionIdFromProjectedExpenseId(
  expenseId: string,
): string | null {
  const match = projectedRecurringExpenseIdPattern.exec(expenseId);
  return match?.[1] ?? null;
}

function toNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function clampDayOfMonth(year: number, month: number, day: number): number {
  return new Date(year, month, 0).getDate() < day
    ? new Date(year, month, 0).getDate()
    : day;
}

function buildDatePreservingTime(
  anchor: Date,
  year: number,
  month: number,
  day: number,
): Date {
  return new Date(
    year,
    month - 1,
    day,
    anchor.getHours(),
    anchor.getMinutes(),
    anchor.getSeconds(),
    anchor.getMilliseconds(),
  );
}

function addMonthsFromAnchor(anchor: Date, monthsToAdd: number): Date {
  const newMonth = anchor.getMonth() + 1 + monthsToAdd;
  const newYear = anchor.getFullYear() + Math.floor((newMonth - 1) / 12);
  const adjustedMonth = ((((newMonth - 1) % 12) + 12) % 12) + 1;
  const adjustedDay = clampDayOfMonth(newYear, adjustedMonth, anchor.getDate());
  return buildDatePreservingTime(anchor, newYear, adjustedMonth, adjustedDay);
}

function addYearsFromAnchor(anchor: Date, yearsToAdd: number): Date {
  const newYear = anchor.getFullYear() + yearsToAdd;
  const adjustedDay = clampDayOfMonth(
    newYear,
    anchor.getMonth() + 1,
    anchor.getDate(),
  );
  return buildDatePreservingTime(
    anchor,
    newYear,
    anchor.getMonth() + 1,
    adjustedDay,
  );
}

function minDate(a: Date, b: Date | null): Date {
  if (b == null) return a;
  return a.getTime() <= b.getTime() ? a : b;
}

function firstOnOrAfterDayStep(
  anchor: Date,
  rangeStart: Date,
  stepDays: number,
): Date {
  if (stepDays <= 0) return anchor;
  if (rangeStart.getTime() <= anchor.getTime()) return anchor;

  const diffDays = Math.floor(
    (rangeStart.getTime() - anchor.getTime()) / 86400000,
  );
  const offsetDays = diffDays % stepDays;
  const deltaDays =
    offsetDays === 0 ? diffDays : diffDays + (stepDays - offsetDays);
  return new Date(anchor.getTime() + deltaDays * 86400000);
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
  const rows = transactions.filter(
    (row) =>
      row.walletId === wallet.id &&
      extractRecurringTransactionIdFromProjectedExpenseId(row.id) == null,
  );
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

function parseRecurringRule(value: unknown): RecurringRule | null {
  if (value == null) return null;

  let raw: Record<string, unknown> | null = null;
  if (typeof value === "string") {
    try {
      raw = JSON.parse(value) as Record<string, unknown>;
    } catch {
      raw = null;
    }
  } else if (typeof value === "object") {
    raw = value as Record<string, unknown>;
  }

  if (raw == null) return null;

  const frequency = `${raw.frequency ?? ""}`.trim().toLowerCase();
  const anchorDate = parseDateOnly(raw.anchorDate ?? raw.anchor_date);
  if (!frequency || anchorDate == null) {
    return null;
  }

  const excludedDatesRaw = Array.isArray(raw.excludedDates)
    ? raw.excludedDates
    : Array.isArray(raw.excluded_dates)
      ? raw.excluded_dates
      : [];

  return {
    frequency,
    interval: Math.max(1, Math.trunc(toNumber(raw.interval) || 1)),
    anchorDate,
    endDate: parseDateOnly(raw.endDate ?? raw.end_date),
    projectionEnabled: raw.projection_enabled !== false,
    excludedDates: excludedDatesRaw
      .map(parseDateOnly)
      .filter((value): value is Date => value != null),
  };
}

function projectRecurringTransactions(
  recurringTransactions: RecurringTransaction[],
  rangeStart: Date,
  rangeEnd: Date,
  selectedCurrency: string,
): WalletTransaction[] {
  if (rangeEnd.getTime() < rangeStart.getTime()) {
    return [];
  }

  const startDay = normalizeDate(rangeStart);
  const endDay = normalizeDate(rangeEnd);
  const currencyFilter = selectedCurrency.trim().toUpperCase();
  const result: WalletTransaction[] = [];

  for (const recurring of recurringTransactions) {
    if (recurring.currency.trim().toUpperCase() !== currencyFilter) {
      continue;
    }

    const rule = recurring.recurrenceRule;
    if (rule?.projectionEnabled === false) {
      continue;
    }
    const anchor = normalizeDate(rule?.anchorDate ?? recurring.date);
    const endLocal = rule?.endDate ? normalizeDate(rule.endDate) : null;
    if (endLocal != null && endLocal.getTime() < startDay.getTime()) {
      continue;
    }

    const effectiveEnd = normalizeDate(minDate(endDay, endLocal));
    if (anchor.getTime() > effectiveEnd.getTime()) {
      continue;
    }

    const excludedKeys = new Set(
      (rule?.excludedDates ?? []).map((value) => dateKey(normalizeDate(value))),
    );
    const occurrences: Date[] = [];

    if (rule == null) {
      if (
        anchor.getTime() >= startDay.getTime() &&
        anchor.getTime() <= effectiveEnd.getTime()
      ) {
        occurrences.push(anchor);
      }
    } else {
      switch (rule.frequency) {
        case "daily": {
          const stepDays = Math.max(1, rule.interval);
          let current = firstOnOrAfterDayStep(anchor, startDay, stepDays);
          while (current.getTime() <= effectiveEnd.getTime()) {
            occurrences.push(normalizeDate(current));
            current = new Date(current.getTime() + stepDays * 86400000);
          }
          break;
        }
        case "weekly": {
          const stepDays = Math.max(1, rule.interval) * 7;
          let current = firstOnOrAfterDayStep(anchor, startDay, stepDays);
          while (current.getTime() <= effectiveEnd.getTime()) {
            occurrences.push(normalizeDate(current));
            current = new Date(current.getTime() + stepDays * 86400000);
          }
          break;
        }
        case "biweekly": {
          let current = firstOnOrAfterDayStep(anchor, startDay, 14);
          while (current.getTime() <= effectiveEnd.getTime()) {
            occurrences.push(normalizeDate(current));
            current = new Date(current.getTime() + 14 * 86400000);
          }
          break;
        }
        case "monthly": {
          const stepMonths = Math.max(1, rule.interval);
          const monthsBetween =
            (startDay.getFullYear() - anchor.getFullYear()) * 12 +
            (startDay.getMonth() - anchor.getMonth());
          let n =
            monthsBetween <= 0 ? 0 : Math.floor(monthsBetween / stepMonths);
          let current = addMonthsFromAnchor(anchor, n * stepMonths);
          while (normalizeDate(current).getTime() < startDay.getTime()) {
            n += 1;
            current = addMonthsFromAnchor(anchor, n * stepMonths);
          }
          while (normalizeDate(current).getTime() <= effectiveEnd.getTime()) {
            occurrences.push(normalizeDate(current));
            n += 1;
            current = addMonthsFromAnchor(anchor, n * stepMonths);
          }
          break;
        }
        case "yearly": {
          const stepYears = Math.max(1, rule.interval);
          const yearsBetween = startDay.getFullYear() - anchor.getFullYear();
          let n = yearsBetween <= 0 ? 0 : Math.floor(yearsBetween / stepYears);
          let current = addYearsFromAnchor(anchor, n * stepYears);
          while (normalizeDate(current).getTime() < startDay.getTime()) {
            n += 1;
            current = addYearsFromAnchor(anchor, n * stepYears);
          }
          while (normalizeDate(current).getTime() <= effectiveEnd.getTime()) {
            occurrences.push(normalizeDate(current));
            n += 1;
            current = addYearsFromAnchor(anchor, n * stepYears);
          }
          break;
        }
        default: {
          if (
            anchor.getTime() >= startDay.getTime() &&
            anchor.getTime() <= effectiveEnd.getTime()
          ) {
            occurrences.push(anchor);
          }
        }
      }
    }

    for (const day of occurrences) {
      if (excludedKeys.has(dateKey(day))) {
        continue;
      }

      result.push({
        id: buildProjectedRecurringExpenseId(recurring.id, day),
        userId: recurring.userId,
        householdId: recurring.householdId,
        date: day,
        amountCents: recurring.amountCents,
        currency: recurring.currency,
        category: recurring.category,
        rawText: recurring.description,
        splitGroupId: recurring.splitGroupId,
        walletId: recurring.accountId,
        bankAccountId: null,
        type: recurring.type,
        analyticsIsFinal: true,
        analyticsSpendingMultiplier:
          recurring.type.toLowerCase() === "income" ? 0 : 1,
        analyticsCountsTowardIncome: recurring.type.toLowerCase() === "income",
      });
    }
  }

  return result;
}

function projectedExpenseComparisonKey(transaction: WalletTransaction): string {
  return [
    formatDateOnly(transaction.date),
    transaction.amountCents,
    transaction.currency,
    transaction.category ?? "",
    transaction.walletId ?? "",
    transaction.splitGroupId ?? "",
  ].join("|");
}

function dedupeProjectedRecurringTransactions(
  projectedTransactions: WalletTransaction[],
  actualTransactions: WalletTransaction[],
): WalletTransaction[] {
  if (projectedTransactions.length === 0 || actualTransactions.length === 0) {
    return projectedTransactions;
  }

  const actualKeys = new Set(
    actualTransactions
      .filter((transaction) => transaction.type.toLowerCase() !== "income")
      .map(projectedExpenseComparisonKey),
  );

  return projectedTransactions.filter(
    (transaction) =>
      !actualKeys.has(projectedExpenseComparisonKey(transaction)),
  );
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

function resolveProjectionRangeStart(
  actualTransactions: WalletTransaction[],
  recurringTransactions: RecurringTransaction[],
  fallbackMonthStart: Date,
): Date {
  let earliest = normalizeMonthStart(fallbackMonthStart);

  for (const transaction of actualTransactions) {
    const transactionMonth = normalizeMonthStart(transaction.date);
    if (transactionMonth.getTime() < earliest.getTime()) {
      earliest = transactionMonth;
    }
  }

  for (const recurring of recurringTransactions) {
    const anchor = recurring.recurrenceRule?.anchorDate ?? recurring.date;
    const recurringMonth = normalizeMonthStart(anchor);
    if (recurringMonth.getTime() < earliest.getTime()) {
      earliest = recurringMonth;
    }
  }

  return earliest;
}

Deno.serve(withEdgeErrorReporting("wallets-overview", withCors(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ success: false, error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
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

    const canAccess = await assertScopeAccessStrict(
      supabase,
      userId,
      householdId,
    );
    if (!canAccess) {
      return jsonResponse({ success: false, error: "Forbidden scope" }, 403);
    }

    // "Today" is the user's own day (their preferred time zone), as in the
    // apps: rows dated after it do not count yet.
    const userToday = await walletLedgerToday(supabase, userId);
    const now = parseDateOnly(userToday);
    if (now == null) throw new Error("The user's today is unavailable");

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

    const { data: accounts, error: accountsError } = await accountsQuery;
    if (accountsError) {
      throw accountsError;
    }

    const wallets = ((accounts ?? []) as WalletRow[]).map((wallet) => ({
      ...wallet,
    }));
    const accountIds = wallets.map((wallet) => wallet.id);

    const transfers: WalletTransfer[] = [];
    if (accountIds.length > 0) {
      // Current balances come from the wallet ledger that list-wallets reads,
      // so both apply the same row rules, including which rows of other
      // Space members count.
      const { data: ledgerRows, error: ledgerError } = await supabase.rpc(
        "get_wallet_ledger_totals_v1",
        {
          p_user_id: userId,
          p_household_id: householdId,
          p_account_ids: accountIds,
          p_selected_currency: selectedCurrency,
          p_today: userToday,
        },
      );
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
      for (const column of ["from_account_id", "to_account_id"]) {
        const { data, error } = await supabase
          .from("account_transfers")
          .select("id, from_account_id, to_account_id, amount_cents, to_amount_cents, date")
          .in(column, accountIds);
        if (error) throw error;
        for (const row of (data ?? []) as Array<Record<string, unknown>>) {
          transferRows.set(`${row.id}`, row);
        }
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

      const linkedBankAccountIds = wallets
        .map((wallet) => wallet.linked_bank_account_id)
        .filter((id): id is string => Boolean(id));
      if (linkedBankAccountIds.length > 0) {
        const { data: providerBalanceRows, error: providerBalanceError } =
          await supabase
            .from("bank_accounts")
            .select("id, type, provider_balance_current_cents")
            .in("id", linkedBankAccountIds);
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
        const historyStarts = await bankWalletHistoryStarts(
          supabase,
          wallets.filter((wallet) => wallet.has_provider_balance)
            .map((wallet) => wallet.id),
        );
        for (const wallet of wallets) {
          wallet.bank_history_start = historyStarts.get(wallet.id) ?? null;
        }
      }
    }

    let actualTransactionsQuery = supabase
      .from("expenses")
      .select(
        "id, user_id, household_id, date, amount_cents, currency, category, raw_text, split_group_id, account_id, bank_account_id, type, analytics_is_final, analytics_spending_multiplier, analytics_counts_toward_income, privacy_scope",
      )
      .eq("is_recurring", false)
      .is("deleted_at", null)
      .eq("currency", selectedCurrency)
      .lte("date", userToday);

    if (householdId) {
      actualTransactionsQuery = actualTransactionsQuery.eq(
        "household_id",
        householdId,
      );
    } else {
      actualTransactionsQuery = actualTransactionsQuery
        .eq("user_id", userId)
        .is("household_id", null);
    }

    const { data: actualRows, error: actualError } =
      await actualTransactionsQuery;
    if (actualError) {
      throw actualError;
    }

    // The wallet ledger's rule: in a Shared Space, the caller's own rows and
    // other members' rows that are not private.
    const visibleToCaller = (row: Record<string, unknown>) =>
      householdId == null ||
      row.user_id === userId ||
      row.privacy_scope === "full" ||
      row.privacy_scope === "balances_only";

    const actualTransactions: WalletTransaction[] = (
      (actualRows ?? []) as Array<Record<string, unknown>>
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

    let recurringQuery = supabase
      .from("expenses")
      .select(
        "id, user_id, household_id, date, amount_cents, currency, category, raw_text, split_group_id, account_id, recurrence_rule, type, privacy_scope",
      )
      .eq("is_recurring", true)
      // A series converted between reminder and transaction may have
      // historical terms in this currency; the projection RPC resolves them.
      .or(
        `currency.eq.${selectedCurrency},recurrence_rule->>has_dated_terms.eq.true`,
      )
      .is("deleted_at", null);

    if (householdId) {
      recurringQuery = recurringQuery.eq("household_id", householdId);
    } else {
      recurringQuery = recurringQuery
        .eq("user_id", userId)
        .is("household_id", null);
    }

    const { data: recurringRows, error: recurringError } = await recurringQuery;
    if (recurringError) {
      throw recurringError;
    }
    const visibleRecurringRows = (
      (recurringRows ?? []) as Array<Record<string, unknown>>
    ).filter(visibleToCaller);
    const datedIds = new Set(
      visibleRecurringRows.flatMap((row) =>
        (row.recurrence_rule as Record<string, unknown> | null)
            ?.has_dated_terms === true
          ? [`${row.id}`]
          : []
      ),
    );

    const recurringTransactions: RecurringTransaction[] = visibleRecurringRows
      .map((row) => ({
      id: `${row.id ?? ""}`,
      userId: row.user_id == null ? null : `${row.user_id}`,
      householdId: row.household_id == null ? null : `${row.household_id}`,
      date: normalizeDate(parseDateOnly(row.date) ?? new Date(1970, 0, 1)),
      amountCents: toNumber(row.amount_cents),
      currency: `${row.currency ?? selectedCurrency}`,
      category: row.category == null ? null : `${row.category}`,
      description: row.raw_text == null ? null : `${row.raw_text}`,
      splitGroupId: row.split_group_id == null ? null : `${row.split_group_id}`,
      accountId: row.account_id == null ? null : `${row.account_id}`,
      type: `${row.type ?? "expense"}`,
      recurrenceRule: parseRecurringRule(row.recurrence_rule),
    }));

    const projectionRangeStart = resolveProjectionRangeStart(
      actualTransactions,
      recurringTransactions,
      normalizeMonthStart(currentMonthStart),
    );
    const projectedTransactions = dedupeProjectedRecurringTransactions(
      projectRecurringTransactions(
        recurringTransactions.filter((row) => !datedIds.has(row.id)),
        projectionRangeStart,
        now,
        selectedCurrency,
      ),
      actualTransactions,
    );
    const datedProjections: WalletTransaction[] = [];
    if (datedIds.size > 0) {
      const { data: projected, error: projectedError } = await supabase.rpc(
        "get_projected_scoped_recurring_expenses_v1",
        {
          p_user_id: userId,
          p_scope: householdId ? "household" : "personal",
          p_household_id: householdId,
          p_currency: selectedCurrency,
          p_range_start: formatDateOnly(projectionRangeStart),
          p_range_end: formatDateOnly(now),
        },
      );
      if (projectedError) throw projectedError;
      for (const row of (projected ?? []) as Array<Record<string, unknown>>) {
        const date = parseDateOnly(row.date);
        if (!date || !datedIds.has(`${row.recurring_id}`)) continue;
        const income = row.type === "income";
        datedProjections.push({
          id: `${row.id}`,
          userId: row.user_id == null ? null : `${row.user_id}`,
          householdId: row.household_id == null ? null : `${row.household_id}`,
          date,
          amountCents: toNumber(row.amount_cents),
          currency: `${row.currency}`,
          category: row.category == null ? null : `${row.category}`,
          rawText: row.raw_text == null ? null : `${row.raw_text}`,
          splitGroupId: row.split_group_id == null
            ? null
            : `${row.split_group_id}`,
          walletId: row.account_id == null ? null : `${row.account_id}`,
          bankAccountId: null,
          type: `${row.type ?? "expense"}`,
          analyticsIsFinal: true,
          analyticsSpendingMultiplier: income ? 0 : 1,
          analyticsCountsTowardIncome: income,
        });
      }
    }

    const recurringAwareTransactions = [
      ...actualTransactions,
      ...projectedTransactions,
      ...datedProjections,
    ];
    const availableMonths = buildWalletAvailableMonths(
      now,
      recurringAwareTransactions,
    );
    const netWorthSeries = [...availableMonths].reverse().map((monthStart) => {
      const baseSnapshot = buildWalletSnapshot(
        wallets,
        recurringAwareTransactions,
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
        recurringAwareTransactions,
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
})));
