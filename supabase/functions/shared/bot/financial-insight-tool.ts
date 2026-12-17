import { resolveFinancialPeriodRangeForUser } from "../budgets-helpers.ts";
import { formatAmount } from "../formatting-helpers.ts";
import { formatDateInTimeZone } from "./date-utils.ts";
import { readChatFinance } from "./finance-rpc.ts";
import {
  type BotSpaceMeta,
  ensureHouseholdMember,
  hasUnknownReadSpace,
  listBotSpaceIds,
  resolveBotSpaceScope,
} from "./household-utils.ts";
import {
  type BotToolError,
  toolErrorOf,
  toolFailure,
  toolRefusal,
} from "./tool-errors.ts";
import { resolveWalletIdInScope } from "./wallet-scope.ts";

interface SupabaseLike {
  from(table: string): any;
  rpc: Parameters<typeof readChatFinance>[0]["rpc"];
}

export interface FinancialInsightDateRange {
  startDate: string;
  endDate: string;
  period: string;
  includesFutureRecurring: boolean;
}

export interface FinancialInsightSnapshot {
  totalExpense: number;
  totalIncome: number;
  net: number;
  startDate: string;
  endDate: string;
  period: string;
  currency: string;
  categories: { category: string; amount_cents: number }[];
  budget_cents: number | null;
  includes_projected_recurring: boolean;
  projected_recurring_count: number | null;
  projected_recurring: Array<{
    date: string;
    amount_cents: number;
    currency: string;
    category: string;
    type: string;
  }>;
  chart_url?: string;
}

export async function resolveFinancialInsightDateRange(params: {
  args?: Record<string, unknown> | null;
  today: string;
  resolveFinancialPeriod: (
    date: string,
  ) => Promise<{ monthStartStr: string; nextMonthStr: string }>;
}): Promise<FinancialInsightDateRange | BotToolError> {
  const args = params.args || {};
  const today = parseDateOnly(params.today);
  if (!today) {
    return toolFailure("DATE_UNAVAILABLE", "Unable to resolve the current date");
  }

  const explicitStart = parseDateOnly(args.start_date);
  const explicitEnd = parseDateOnly(args.end_date);
  if (args.start_date != null || args.end_date != null) {
    if (!explicitStart || !explicitEnd) {
      return toolRefusal(
        "INVALID_ARGUMENT",
        "Both start_date and end_date must be valid dates",
      );
    }
    if (explicitEnd.getTime() < explicitStart.getTime()) {
      return toolRefusal(
        "INVALID_ARGUMENT",
        "end_date must be on or after start_date",
      );
    }
    return buildRange(explicitStart, explicitEnd, "custom", today);
  }

  const periodMonth = parseYearMonth(args.period_month);
  if (periodMonth) {
    return buildRange(
      periodMonth,
      endOfMonth(periodMonth),
      "calendar_month",
      today,
    );
  }

  const period = normalizePeriod(args.period ?? args.scope);
  switch (period) {
    case "today":
      return buildRange(today, today, period, today);
    case "yesterday": {
      const yesterday = addDays(today, -1);
      return buildRange(yesterday, yesterday, period, today);
    }
    case "this_month":
      return buildRange(startOfMonth(today), endOfMonth(today), period, today);
    case "last_month": {
      const previousMonth = startOfMonth(addMonths(today, -1));
      return buildRange(
        previousMonth,
        endOfMonth(previousMonth),
        period,
        today,
      );
    }
    case "this_week": {
      const weekStart = startOfWeek(today);
      return buildRange(weekStart, addDays(weekStart, 6), period, today);
    }
    case "last_week": {
      const weekStart = addDays(startOfWeek(today), -7);
      return buildRange(weekStart, addDays(weekStart, 6), period, today);
    }
    case "last_30_days":
      return buildRange(addDays(today, -29), today, period, today);
    case "this_year":
      return buildRange(
        new Date(Date.UTC(today.getUTCFullYear(), 0, 1)),
        new Date(Date.UTC(today.getUTCFullYear(), 11, 31)),
        period,
        today,
      );
    case "all_time":
      return buildRange(new Date(Date.UTC(1970, 0, 1)), today, period, today);
    case "last_financial_period": {
      const current = await params.resolveFinancialPeriod(params.today);
      const previousPeriodDate = addDays(
        parseDateOnly(current.monthStartStr)!,
        -1,
      );
      const previous = await params.resolveFinancialPeriod(
        formatDateOnly(previousPeriodDate),
      );
      return buildFinancialPeriodRange(previous, period, today);
    }
    default: {
      const date = parseDateOnly(args.date) ?? today;
      const range = await params.resolveFinancialPeriod(formatDateOnly(date));
      return buildFinancialPeriodRange(
        range,
        "current_financial_period",
        today,
      );
    }
  }
}

export async function executeBotFinancialInsight(params: {
  supabase: SupabaseLike;
  userId: string;
  currency: string;
  timezone?: string | null;
  args?: Record<string, unknown> | null;
  spaceMap: Map<string, BotSpaceMeta>;
  logPrefix: string;
  chartRequested?: boolean;
  includeRecurringSelectionItems?: boolean;
}): Promise<Record<string, unknown>> {
  try {
    const args = params.args || {};
    const today = formatDateInTimeZone(params.timezone);
    const range = await resolveFinancialInsightDateRange({
      args,
      today,
      resolveFinancialPeriod: (date) =>
        resolveFinancialPeriodRangeForUser(
          params.supabase as any,
          params.userId,
          date,
        ),
    });
    if ("error" in range) return { ...range };

    const scope = await resolveInsightScope({
      supabase: params.supabase,
      userId: params.userId,
      args,
      spaceMap: params.spaceMap,
    });
    if (scope.error) return toolErrorOf({ ...scope, error: scope.error });
    const householdId =
      !scope.isAggregate && scope.householdIds.length === 1
        ? scope.householdIds[0]
        : null;

    const walletName =
      typeof args.wallet_name === "string" ? args.wallet_name.trim() : "";
    if (walletName && scope.isAggregate) {
      return {
        ...toolRefusal(
          "SPACE_REQUIRED",
          "Please choose one specific space before selecting a wallet.",
        ),
      };
    }
    const wallet = await resolveInsightWallet({
      supabase: params.supabase,
      userId: params.userId,
      householdId,
      walletName,
      logPrefix: params.logPrefix,
    });
    if (wallet.error) return toolErrorOf({ ...wallet, error: wallet.error });
    const requestedCurrency = normalizeCurrency(args.currency);
    const currency = (wallet.currency || requestedCurrency || params.currency)
      .trim()
      .toUpperCase();

    const spaces = [
      ...(scope.includePersonal ? [null] : []),
      ...scope.householdIds,
    ];
    const options = {
      start_date: range.startDate,
      end_date: range.endDate,
      currency,
      account_id: wallet.accountId,
      category: args.category,
      search: args.search,
    };
    const includeSchedule =
      Date.parse(range.endDate) - Date.parse(range.startDate) <= 730 * 86400000;
    const pages = await Promise.all(spaces.map(async (space) => {
      const [posted, schedule] = await Promise.all([
        readChatFinance(
          params.supabase,
          params.userId,
          "summary",
          space,
          options,
        ),
        includeSchedule
          ? readChatFinance(
            params.supabase,
            params.userId,
            "projections",
            space,
            options,
          )
          : null,
      ]);
      if (
        !Number.isSafeInteger(posted.expense_total_cents) ||
        !Number.isSafeInteger(posted.income_total_cents) ||
        !Array.isArray(posted.categories) ||
        (includeSchedule && (!Number.isSafeInteger(schedule?.count) ||
          !Array.isArray(schedule?.items)))
      ) throw new Error("Incomplete financial snapshot");
      return { posted, schedule };
    }));
    const categories = new Map<string, number>();
    let totalIncome = 0, totalExpense = 0, projectedCount = 0;
    const projected: Record<string, any>[] = [];
    for (const { posted, schedule } of pages) {
      totalIncome += posted.income_total_cents;
      totalExpense += posted.expense_total_cents;
      for (const row of posted.categories) {
        if (!Number.isSafeInteger(row.amount_cents)) {
          throw new Error("Invalid category amount");
        }
        const category = sanitizeToolLabel(String(row.category || "other"));
        categories.set(
          category,
          (categories.get(category) ?? 0) + row.amount_cents,
        );
      }
      projectedCount += schedule?.count ?? 0;
      projected.push(...(schedule?.items ?? []));
    }
    projected.sort((a, b) =>
      a.date.localeCompare(b.date) || a.id.localeCompare(b.id)
    );
    if (
      ![
        totalIncome,
        totalExpense,
        totalIncome - totalExpense,
        ...categories.values(),
      ].every(Number.isSafeInteger)
    ) throw new Error("Total outside the supported precision");
    const totals = {
      totalIncome,
      totalExpense,
      net: totalIncome - totalExpense,
      categories: [...categories].map(([category, amount_cents]) => ({
        category,
        amount_cents,
      }))
        .sort((a, b) => b.amount_cents - a.amount_cents).slice(0, 5),
    };
    const budgetCents =
      wallet.accountId || scope.isAggregate
        ? null
        : await loadBudgetCents({
            supabase: params.supabase,
            userId: params.userId,
            householdId,
            currency,
            range,
          });
    const chartUrl =
      params.chartRequested === true
        ? args.chart_kind === "income_vs_expenses"
          ? buildIncomeExpenseChart(totals, currency, range)
          : buildFinancialInsightChart(totals.categories)
        : undefined;
    const snapshot: FinancialInsightSnapshot = {
      ...totals,
      startDate: range.startDate,
      endDate: range.endDate,
      period: range.period,
      currency,
      budget_cents: budgetCents,
      includes_projected_recurring: false,
      projected_recurring_count: includeSchedule ? projectedCount : null,
      projected_recurring: projected.slice(0, 25).map((row) => ({
        date: row.date,
        amount_cents: row.amount_cents,
        currency: row.currency,
        category: sanitizeToolLabel(String(row.category || "other")),
        type: String(row.type || "expense"),
      })),
      ...(chartUrl ? { chart_url: chartUrl } : {}),
    };

    const recurringSelectionItems = [
      ...new Map(projected.slice(0, 25).map((row) => [row.recurring_id, row]))
        .values(),
    ]
      .map((row) => ({
        id: row.recurring_id as string,
        amountMajor: (Number(row.amount_cents) || 0) / 100,
        currency: String(row.currency || currency).toUpperCase(),
        date: String(row.template_date || row.date).slice(0, 10),
        category: sanitizeToolLabel(String(row.category || "other")),
        description: sanitizeToolLabel(String(row.raw_text || "")),
        type:
          String(row.type || "expense").toLowerCase() === "income"
            ? "income"
            : "expense",
        household_id:
          typeof row.household_id === "string" ? row.household_id : null,
      }));

    return {
      success: true,
      snapshot,
      // Internal bot state only. Opt-in callers must remove this before
      // sending the tool response to the model so IDs are never exposed.
      ...(params.includeRecurringSelectionItems
        ? { _recurring_selection_items: recurringSelectionItems }
        : {}),
      chart_url: chartUrl,
      summary: buildFinancialInsightSummary(
        snapshot,
        range.includesFutureRecurring,
      ),
      scope: {
        household_id: householdId,
        space_name: scope.spaceName,
        wallet_name: wallet.name ?? null,
      },
    };
  } catch (error) {
    console.error(`[${params.logPrefix}] financial insight failed`, { error });
    return {
      ...toolFailure(
        "FINANCE_READ_FAILED",
        "Unable to load financial insight right now.",
      ),
    };
  }
}

function normalizePeriod(value: unknown): string {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const aliases: Record<string, string> = {
    month: "this_month",
    current_month: "this_month",
    previous_month: "last_month",
    year: "this_year",
    current_year: "this_year",
    financial_period: "current_financial_period",
    pay_period: "current_financial_period",
  };
  return aliases[normalized] || normalized || "current_financial_period";
}

function buildFinancialPeriodRange(
  range: { monthStartStr: string; nextMonthStr: string },
  period: string,
  today: Date,
): FinancialInsightDateRange {
  return buildRange(
    parseDateOnly(range.monthStartStr)!,
    addDays(parseDateOnly(range.nextMonthStr)!, -1),
    period,
    today,
  );
}

function buildRange(
  start: Date,
  end: Date,
  period: string,
  today: Date,
): FinancialInsightDateRange {
  return {
    startDate: formatDateOnly(start),
    endDate: formatDateOnly(end),
    period,
    includesFutureRecurring: end.getTime() > today.getTime(),
  };
}

function refusedScope(code: string, error: string) {
  return {
    householdIds: [],
    spaceName: null,
    includePersonal: false,
    isAggregate: false,
    ...toolRefusal(code, error),
  };
}

async function resolveInsightScope(params: {
  supabase: SupabaseLike;
  userId: string;
  args: Record<string, unknown>;
  spaceMap: Map<string, BotSpaceMeta>;
}): Promise<{
  householdIds: string[];
  spaceName: string | null;
  includePersonal: boolean;
  isAggregate: boolean;
  error?: string;
} & Partial<Omit<BotToolError, "error">>> {
  const normalizedScope = String(params.args.space_scope || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (hasUnknownReadSpace(params.args, params.spaceMap)) {
    return refusedScope("NOT_FOUND", "Unknown space");
  }
  if (["personal", "personal_account"].includes(normalizedScope)) {
    return {
      householdIds: [],
      spaceName: null,
      includePersonal: true,
      isAggregate: false,
    };
  }

  const resolved = resolveBotSpaceScope(params.args, params.spaceMap);
  const isAllSpaces = ["all", "all_spaces"].includes(normalizedScope);
  let householdIds: string[] = [];
  let includePersonal = false;
  if (resolved.householdId) {
    if (!params.spaceMap.has(resolved.householdId)) {
      return refusedScope("NOT_FOUND", "Unknown space");
    }
    householdIds = [resolved.householdId];
  } else if (!normalizedScope || isAllSpaces) {
    includePersonal = true;
    householdIds = listBotSpaceIds(params.spaceMap);
  } else if (
    ["shared", "shared_space", "private_space"].includes(normalizedScope)
  ) {
    const wantsPrivate = normalizedScope === "private_space";
    householdIds = listBotSpaceIds(
      params.spaceMap,
      wantsPrivate ? "private" : "shared",
    );
    if (!householdIds.length) {
      return refusedScope(
        "NOT_FOUND",
        wantsPrivate
          ? "No private spaces are available."
          : "No shared spaces are available.",
      );
    }
  }

  if (!includePersonal && !householdIds.length) {
    return refusedScope("INVALID_ARGUMENT", "Unknown space scope");
  }

  for (const householdId of householdIds) {
    if (
      !(await ensureHouseholdMember(
        params.supabase,
        householdId,
        params.userId,
      ))
    ) {
      return refusedScope(
        "SPACE_ACCESS_DENIED",
        "You do not have access to that space",
      );
    }
  }

  const isAggregate = includePersonal || householdIds.length > 1;
  const spaceName = includePersonal
    ? "All spaces"
    : householdIds.length === 1
      ? (params.spaceMap.get(householdIds[0])?.name ?? null)
      : householdIds.length > 1
        ? normalizedScope === "private_space"
          ? "All private spaces"
          : "All shared spaces"
        : null;
  return { householdIds, spaceName, includePersonal, isAggregate };
}

export async function resolveInsightWallet(params: {
  supabase: SupabaseLike;
  userId: string;
  householdId: string | null;
  walletName: string;
  logPrefix: string;
}): Promise<{
  accountId?: string;
  currency?: string;
  name?: string;
  error?: string;
} & Partial<Omit<BotToolError, "error">>> {
  if (!params.walletName) return {};
  // A wallet the user actually named that way always wins. The reserved
  // values below are the tool's own way to ask for the primary wallet, not a
  // reading of the user's words.
  const resolved = await resolveWalletIdInScope(
    params.supabase,
    params.userId,
    params.householdId,
    params.walletName,
    params.logPrefix,
  );
  if (!resolved.error && resolved.accountId) {
    return {
      accountId: resolved.accountId,
      currency: resolved.currency,
      name: params.walletName,
    };
  }
  if (
    !["primary", "primary wallet", "default", "default wallet"].includes(
      params.walletName.trim().toLowerCase(),
    )
  ) {
    return resolved.error
      ? toolErrorOf({ ...resolved, error: resolved.error })
      : { currency: resolved.currency, name: params.walletName };
  }
  let query = params.supabase
    .from("accounts")
    .select("id, name, currency")
    .eq("is_default", true)
    .eq("is_archived", false);
  query = params.householdId
    ? query.eq("household_id", params.householdId)
    : query.eq("user_id", params.userId).is("household_id", null);
  const { data, error } = await query.limit(1).maybeSingle();
  if (error) {
    console.error(`[${params.logPrefix}] primary wallet lookup failed`, {
      error,
    });
    return toolFailure(
      "WALLET_LOOKUP_FAILED",
      "Unable to resolve that wallet right now.",
    );
  }
  if (!data) {
    return toolRefusal(
      "NOT_FOUND",
      "No primary wallet was found in this scope.",
    );
  }
  return { accountId: data.id, currency: data.currency, name: data.name };
}

async function loadBudgetCents(params: {
  supabase: SupabaseLike;
  userId: string;
  householdId: string | null;
  currency: string;
  range: FinancialInsightDateRange;
}): Promise<number | null> {
  if (
    !["current_financial_period", "last_financial_period"].includes(
      params.range.period,
    )
  ) {
    return null;
  }
  const data = await readChatFinance(
    params.supabase,
    params.userId,
    "pockets",
    params.householdId,
    {
      start_date: params.range.startDate,
      currency: params.currency,
    },
  );
  return data.total_budget_cents ?? null;
}

function buildIncomeExpenseChart(
  totals: Pick<FinancialInsightSnapshot, "totalIncome" | "totalExpense">,
  currency: string,
  range: FinancialInsightDateRange,
): string {
  const amounts = [totals.totalIncome / 100, totals.totalExpense / 100];
  const chartConfig = {
    type: "bar",
    data: {
      labels: ["Income", "Expenses"].map((label, index) => [
        label,
        formatAmount(amounts[index], currency),
      ]),
      datasets: [
        {
          label: currency,
          data: amounts,
          backgroundColor: ["#16856C", "#C25747"],
        },
      ],
    },
    options: {
      plugins: {
        legend: { display: false },
        title: {
          display: true,
          text: [
            "Posted income vs. expenses",
            `${range.startDate} – ${range.endDate} · ${currency}`,
          ],
        },
      },
      scales: { y: { beginAtZero: true } },
    },
  };
  return `https://quickchart.io/chart?version=4&c=${encodeURIComponent(JSON.stringify(chartConfig))}`;
}

function buildFinancialInsightChart(
  categories: { category: string; amount_cents: number }[],
): string | undefined {
  if (!categories.length) return undefined;
  const chartConfig = {
    type: "radar",
    data: {
      labels: categories.map((entry) => entry.category),
      datasets: [
        {
          label: "Spend",
          data: categories.map((entry) => Math.round(entry.amount_cents / 100)),
          backgroundColor: "rgba(75,192,192,0.3)",
          borderColor: "#4BC0C0",
        },
      ],
    },
    options: {
      plugins: {
        legend: { display: false },
        title: { display: true, text: "Top spending categories" },
      },
    },
  };
  return `https://quickchart.io/chart?c=${encodeURIComponent(
    JSON.stringify(chartConfig),
  )}`;
}

function buildFinancialInsightSummary(
  snapshot: FinancialInsightSnapshot,
  includesFutureRecurring: boolean,
): string {
  const lines = [
    `Posted totals: ${snapshot.startDate} to ${snapshot.endDate} (${snapshot.currency} only)`,
    `Income: ${formatAmount(snapshot.totalIncome / 100, snapshot.currency)}`,
    `Spending: ${formatAmount(snapshot.totalExpense / 100, snapshot.currency)}`,
    `Net: ${formatAmount(snapshot.net / 100, snapshot.currency)}`,
  ];
  if (snapshot.totalIncome === 0) {
    lines.push(`No posted ${snapshot.currency} income in this period.`);
  }
  if (snapshot.categories.length) {
    lines.push("", "Top categories:");
    snapshot.categories.forEach((entry, index) => {
      lines.push(
        `${index + 1}. ${entry.category}: ${formatAmount(
          entry.amount_cents / 100,
          snapshot.currency,
        )}`,
      );
    });
  }
  if (snapshot.budget_cents != null) {
    lines.push(
      "",
      `Budget: ${formatAmount(
        snapshot.budget_cents / 100,
        snapshot.currency,
      )} | Remaining: ${formatAmount(
        (snapshot.budget_cents - snapshot.totalExpense) / 100,
        snapshot.currency,
      )}`,
    );
  }
  if (snapshot.projected_recurring_count === null) {
    lines.push("Scheduled occurrences were not loaded for this date range.");
  }
  if (
    snapshot.projected_recurring_count && snapshot.projected_recurring_count > 0
  ) {
    lines.push(
      "",
      includesFutureRecurring
        ? `Separate from the posted totals: ${snapshot.projected_recurring_count} scheduled recurring occurrence(s), including future projections through ${snapshot.endDate}.`
        : `Separate from the posted totals: ${snapshot.projected_recurring_count} recurring occurrence(s) scheduled in this period.`,
    );
  }
  return lines.join("\n");
}

function normalizeCurrency(value: unknown): string | null {
  const normalized = String(value || "")
    .trim()
    .toUpperCase();
  return /^[A-Z]{3}$/.test(normalized) ? normalized : null;
}

/**
 * A user-defined label passed to the model as data. Only its shape is
 * normalized: control characters removed, spacing collapsed, length bounded.
 * Its words are never altered or redacted, in any language. The model is told
 * that labels inside tool results are data and not instructions, and every
 * tool enforces its own authorization regardless of what a label says.
 */
export function sanitizeToolLabel(value: string): string {
  const sanitized = value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return sanitized || "other";
}

function parseDateOnly(value: unknown): Date | null {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const date = new Date(
    Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])),
  );
  return date.getUTCFullYear() === Number(match[1]) &&
    date.getUTCMonth() === Number(match[2]) - 1 &&
    date.getUTCDate() === Number(match[3])
    ? date
    : null;
}

function parseYearMonth(value: unknown): Date | null {
  const match = String(value || "").match(/^(\d{4})-(\d{2})$/);
  if (!match) return null;
  return parseDateOnly(`${match[1]}-${match[2]}-01`);
}

function formatDateOnly(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function addDays(value: Date, days: number): Date {
  return new Date(value.getTime() + days * 86400000);
}

function addMonths(value: Date, months: number): Date {
  return new Date(
    Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + months, 1),
  );
}

function startOfMonth(value: Date): Date {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), 1));
}

function endOfMonth(value: Date): Date {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0));
}

function startOfWeek(value: Date): Date {
  const daysSinceMonday = (value.getUTCDay() + 6) % 7;
  return addDays(value, -daysSinceMonday);
}
