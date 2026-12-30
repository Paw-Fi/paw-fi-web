import {
  resolveCategoryColor,
  sanitizeCategoryName,
} from "./category-colors.ts";
import { DEFAULT_CATEGORY_LABELS } from "./default-categories.ts";
import { formatMoneyNumber, getCurrencySymbol } from "./currency-symbols.ts";

export function debugLog(enabled: boolean, note: string, data?: unknown) {
  if (!enabled) return;
  if (data !== undefined) {
    console.log(`[whatsapp-ai-bot][debug] ${note}`, data);
  } else {
    console.log(`[whatsapp-ai-bot][debug] ${note}`);
  }
}

export function formatInvokeError(err: unknown): string {
  if (!err) return "unknown error";
  try {
    const e = err as Record<string, any>;
    const parts: string[] = [];
    if (e.name) parts.push(`name=${e.name}`);
    if (e.message) parts.push(`message=${e.message}`);
    if (e.context) {
      const contextIsResponse = isResponseLike(e.context);
      const ctx = e.context as Record<string, any>;
      const ctxParts: string[] = [];
      if (ctx.status) ctxParts.push(`status=${ctx.status}`);
      if (ctx.body && !contextIsResponse) {
        ctxParts.push(`body=${JSON.stringify(ctx.body)}`);
      }
      const response = ctx.response;
      if (response) {
        const resp = response as Record<string, any>;
        if (resp.status) ctxParts.push(`respStatus=${resp.status}`);
        if (resp.statusText) ctxParts.push(`respStatusText=${resp.statusText}`);
      }
      if (ctxParts.length > 0) parts.push(`context(${ctxParts.join(",")})`);
    }
    if (parts.length === 0) return JSON.stringify(err);
    return parts.join(" | ");
  } catch {
    return String(err);
  }
}

export interface InvokeErrorResponseDetails {
  status?: number;
  statusText?: string;
  contentType?: string;
  body?: string;
}

function isResponseLike(value: unknown): value is Response {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.text === "function" &&
    typeof candidate.status === "number";
}

function truncateInvokeBody(value: string, maxLength = 1200): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...`;
}

function normalizeInvokeBodyText(text: string, contentType: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (!contentType.toLowerCase().includes("json")) {
    return truncateInvokeBody(trimmed);
  }
  try {
    return truncateInvokeBody(JSON.stringify(JSON.parse(trimmed)));
  } catch {
    return truncateInvokeBody(trimmed);
  }
}

function getInvokeErrorResponse(err: unknown): Response | null {
  const context = (err as Record<string, any> | null | undefined)?.context;
  if (isResponseLike(context)) return context;
  if (isResponseLike(context?.response)) return context.response;
  return null;
}

export async function readInvokeErrorResponseDetails(
  err: unknown,
): Promise<InvokeErrorResponseDetails | null> {
  const response = getInvokeErrorResponse(err);
  if (!response) return null;

  const contentType = response.headers?.get("Content-Type") ?? "";
  const details: InvokeErrorResponseDetails = {
    status: response.status,
    statusText: response.statusText || undefined,
    contentType: contentType || undefined,
  };

  try {
    const text = await response.clone().text();
    const body = normalizeInvokeBodyText(text, contentType);
    if (body) details.body = body;
  } catch {
    // The response body may already be consumed by another formatter.
  }

  return details;
}

export async function formatInvokeErrorWithResponseBody(
  err: unknown,
): Promise<string> {
  const base = formatInvokeError(err);
  const responseDetails = await readInvokeErrorResponseDetails(err);
  if (!responseDetails) return base;

  const parts = [base];
  if (responseDetails.statusText) {
    parts.push(`responseStatusText=${responseDetails.statusText}`);
  }
  if (responseDetails.contentType) {
    parts.push(`responseContentType=${responseDetails.contentType}`);
  }
  if (responseDetails.body) {
    parts.push(`responseBody=${responseDetails.body}`);
  }
  return parts.join(" | ");
}

export function asCurrencySymbol(iso?: string | null): string {
  if (!iso) return "";
  return getCurrencySymbol(iso) || iso;
}

export function formatAmount(amount: number, currency: string): string {
  const sym = asCurrencySymbol(currency);
  return `${sym}${formatMoneyNumber(Math.round(amount * 100), currency)}`;
}

export function sanitizeText(str?: string | null): string {
  if (!str) return "";
  return str.replace(/\*/g, "").trim();
}

export type NormalizedExpense = {
  id?: string;
  date?: string;
  category?: string | null;
  description?: string | null;
  amountMajor: number;
  /** 1 for spending, -1 for a refund, 0 for what does not count. */
  spendingMultiplier: number;
  currency: string;
  currency_symbol: string;
  formatted_amount: string;
};

export function normalizeExpensesForTool(
  raw: any[] | undefined,
  defaultCurrency: string,
): NormalizedExpense[] {
  if (!raw) return [];
  return raw.map((e) => {
    const currency = e.currency || defaultCurrency;
    const amountMajor =
      e.amountMajor ??
      (typeof e.amount_cents === "number"
        ? e.amount_cents / 100
        : Number(e.amount) || 0);
    const currencySymbol = asCurrencySymbol(currency);
    return {
      id: e.id,
      date: e.date,
      category: e.category,
      description: e.description ?? e.raw_text ?? null,
      amountMajor,
      spendingMultiplier: Number(e.spending_multiplier) || 0,
      currency,
      currency_symbol: currencySymbol,
      formatted_amount: formatAmount(amountMajor, currency),
    };
  });
}

/** The spending in a list, when it is all in one currency. */
export function buildCategoryChart(expenses: NormalizedExpense[]) {
  const spending = expenses.filter((e) => e.spendingMultiplier !== 0);
  if (new Set(spending.map((e) => e.currency)).size !== 1) return undefined;
  const totals = new Map<string, number>();
  spending.forEach((e) => {
    const cat = (e.category || "uncategorized").toString().toLowerCase();
    totals.set(
      cat,
      (totals.get(cat) || 0) + e.amountMajor * e.spendingMultiplier,
    );
  });
  const slices = Array.from(totals).filter(([, total]) => total > 0);
  if (!slices.length) return undefined;
  const labels = slices.map(([category]) => category);
  const data = slices.map(([, total]) => total);
  const chartConfig = {
    type: "doughnut",
    data: {
      labels,
      datasets: [
        {
          data,
          backgroundColor: [
            "#FF6384",
            "#36A2EB",
            "#FFCE56",
            "#4BC0C0",
            "#9966FF",
            "#FF9F40",
          ],
        },
      ],
    },
    options: {
      plugins: {
        title: { display: true, text: "Spending by Category" },
        legend: { position: "bottom" },
      },
    },
  };
  return `https://quickchart.io/chart?c=${encodeURIComponent(JSON.stringify(chartConfig))}`;
}

/**
 * Occurrence data point for building time-series bar charts of recurring payment history.
 */
export interface OccurrenceDataPoint {
  /** Scheduled date in YYYY-MM-DD format */
  date: string;
  /** Amount in major units (e.g., 100.50 for $100.50) */
  amount: number;
  /** Currency code */
  currency: string;
  /** Status: 'confirmed', 'pending', 'skipped' */
  status: string;
}

/**
 * Analytics computed from occurrence history.
 */
export interface OccurrenceAnalytics {
  /** Highest confirmed payment */
  max: { amount: number; date: string } | null;
  /** Lowest confirmed payment */
  min: { amount: number; date: string } | null;
  /** Average confirmed payment */
  average: number | null;
  /** Total of all confirmed payments */
  total: number;
  /** Count of confirmed payments */
  confirmedCount: number;
  /** Count of skipped occurrences */
  skippedCount: number;
  /** Count of pending occurrences */
  pendingCount: number;
  /** Trend direction: 'increasing', 'decreasing', 'stable', or null if insufficient data */
  trend: "increasing" | "decreasing" | "stable" | null;
  /** Currency used */
  currency: string;
}

/**
 * Computes analytics from occurrence history data points.
 */
export function computeOccurrenceAnalytics(
  occurrences: OccurrenceDataPoint[],
): OccurrenceAnalytics {
  const confirmed = occurrences.filter((o) => o.status === "confirmed");
  const skipped = occurrences.filter((o) => o.status === "skipped");
  const pending = occurrences.filter((o) => o.status === "pending");

  // Sort confirmed by date ascending for trend analysis
  const sortedConfirmed = [...confirmed].sort((a, b) =>
    a.date.localeCompare(b.date)
  );

  let max: { amount: number; date: string } | null = null;
  let min: { amount: number; date: string } | null = null;
  let total = 0;

  for (const occ of confirmed) {
    total += occ.amount;
    if (max === null || occ.amount > max.amount) {
      max = { amount: occ.amount, date: occ.date };
    }
    if (min === null || occ.amount < min.amount) {
      min = { amount: occ.amount, date: occ.date };
    }
  }

  const average = confirmed.length > 0 ? total / confirmed.length : null;

  // Compute trend: compare first half average to second half average
  let trend: "increasing" | "decreasing" | "stable" | null = null;
  if (sortedConfirmed.length >= 4) {
    const midpoint = Math.floor(sortedConfirmed.length / 2);
    const firstHalf = sortedConfirmed.slice(0, midpoint);
    const secondHalf = sortedConfirmed.slice(midpoint);
    const firstAvg =
      firstHalf.reduce((sum, o) => sum + o.amount, 0) / firstHalf.length;
    const secondAvg =
      secondHalf.reduce((sum, o) => sum + o.amount, 0) / secondHalf.length;

    const changePercent = ((secondAvg - firstAvg) / firstAvg) * 100;
    if (changePercent > 5) {
      trend = "increasing";
    } else if (changePercent < -5) {
      trend = "decreasing";
    } else {
      trend = "stable";
    }
  }

  return {
    max,
    min,
    average,
    total,
    confirmedCount: confirmed.length,
    skippedCount: skipped.length,
    pendingCount: pending.length,
    trend,
    currency: occurrences[0]?.currency || "",
  };
}

/**
 * Builds a bar chart URL showing occurrence amounts over time.
 * Uses QuickChart.io for rendering.
 */
export function buildOccurrenceHistoryBarChart(
  occurrences: OccurrenceDataPoint[],
  options?: {
    title?: string;
    highlightMax?: boolean;
    highlightMin?: boolean;
    showPending?: boolean;
    currency?: string;
  },
): string | undefined {
  // Filter to confirmed + optionally pending, sorted by date ascending
  const showPending = options?.showPending ?? false;
  const dataPoints = occurrences
    .filter((o) => o.status === "confirmed" || (showPending && o.status === "pending"))
    .sort((a, b) => a.date.localeCompare(b.date));

  if (dataPoints.length === 0) return undefined;

  const analytics = computeOccurrenceAnalytics(occurrences);
  const currency = options?.currency || analytics.currency || "";

  // Format labels as month abbreviations (Jan, Feb, etc.)
  const labels = dataPoints.map((o) => {
    const [year, month] = o.date.split("-");
    const monthNames = [
      "Jan", "Feb", "Mar", "Apr", "May", "Jun",
      "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    const monthIndex = parseInt(month, 10) - 1;
    return `${monthNames[monthIndex] || month} ${year.slice(2)}`;
  });

  const data = dataPoints.map((o) => o.amount);

  // Generate colors: highlight max/min if requested
  const defaultColor = "#36A2EB";
  const maxColor = "#FF6384";
  const minColor = "#4BC0C0";
  const pendingColor = "#CCCCCC";

  const backgroundColors = dataPoints.map((o) => {
    if (o.status === "pending") return pendingColor;
    if (options?.highlightMax && analytics.max && o.date === analytics.max.date) {
      return maxColor;
    }
    if (options?.highlightMin && analytics.min && o.date === analytics.min.date) {
      return minColor;
    }
    return defaultColor;
  });

  const title = options?.title || `Payment History${currency ? ` (${currency})` : ""}`;

  const chartConfig = {
    type: "bar",
    data: {
      labels,
      datasets: [
        {
          label: currency ? `Amount (${currency})` : "Amount",
          data,
          backgroundColor: backgroundColors,
          borderColor: backgroundColors.map((c) =>
            c === pendingColor ? "#999999" : c
          ),
          borderWidth: 1,
        },
      ],
    },
    options: {
      plugins: {
        title: { display: true, text: title },
        legend: { display: false },
      },
      scales: {
        y: {
          beginAtZero: true,
          title: { display: true, text: currency || "Amount" },
        },
        x: {
          title: { display: true, text: "Month" },
        },
      },
    },
  };

  return `https://quickchart.io/chart?c=${encodeURIComponent(JSON.stringify(chartConfig))}`;
}

export function formatExpensesSummary(
  expenses: NormalizedExpense[],
  includeChartNote: boolean,
  opts?: { limit?: number; startDate?: string; endDate?: string },
): string {
  if (!expenses.length) return "I couldn't find any expenses for that range.";
  const lines: string[] = [];
  const limit = opts?.limit || expenses.length;
  const header =
    opts?.startDate || opts?.endDate
      ? `Here are transactions${opts?.startDate ? ` from ${opts.startDate}` : ""}${opts?.endDate ? ` to ${opts.endDate}` : ""}:`
      : `Here are your ${Math.min(expenses.length, limit)} most recent transactions:`;
  lines.push(header);

  let total = 0;
  expenses.slice(0, limit).forEach((e, idx) => {
    const cat = sanitizeText(e.category || "other");
    const amount = e.amountMajor ?? 0;
    total += amount;
    const amountText = e.formatted_amount;
    const date = e.date ? ` (${e.date})` : "";
    const note = sanitizeText(e.description || "");
    const notePart = note ? ` - ${note}` : "";
    lines.push(`${idx + 1}. *${cat}*: ${amountText}${date}${notePart}`);
  });

  const currency = expenses[0]?.currency || "";
  lines.push(
    "",
    `Total shown (${Math.min(expenses.length, limit)} items): ${formatAmount(total, currency)}`,
  );
  if (includeChartNote) {
    lines.push("Chart attached. 🔍");
  }
  lines.push(
    "Need a monthly total, budget, or recurring setup? I can help! 🎯",
  );
  return lines.join("\n");
}

/**
 * The categories the bot may use, as "name (colour)" entries.
 *
 * Every name is listed exactly as it is stored (sanitised). A user's own
 * category is never rewritten to a built-in by alias or substring matching:
 * the model has to see, and send back, the name the user actually has.
 */
export function buildCategoryGuide(categories?: string[] | null): string {
  const source = Array.isArray(categories)
    ? categories
    : Object.keys(DEFAULT_CATEGORY_LABELS);

  const set = new Set<string>();
  for (const entry of source) {
    const name = typeof entry === "string" ? sanitizeCategoryName(entry) : null;
    if (!name) continue;
    // Reserved placeholders are never categories of their own.
    set.add(name === "default" || name === "unknown" ? "other" : name);
  }

  return Array.from(set)
    .sort()
    .map((name) => `${name} (${resolveCategoryColor(name)})`)
    .join("; ");
}

export const CATEGORY_GUIDE = buildCategoryGuide();
