import type { SupabaseClient as SupabaseJsClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { ensurePocketMonthsForSpace } from "../budgets-helpers.ts";
import {
  normalizeSessionState,
  type PendingBudgetDraft,
  type SessionState,
} from "./session-state.ts";
import type { BotToolError } from "./tool-errors.ts";
import { resolveTransactionUpdateCurrency } from "./transaction-tool.ts";

// Budget drafts the chat bots keep between messages, and the lookups their
// budget and pocket tools share.

export function coerceNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim().replace(/%/g, "");
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function normalizePercentage(value: unknown): number | null {
  const raw = coerceNumber(value);
  if (raw == null) return null;
  if (raw > 0 && raw <= 1) return raw * 100;
  return raw;
}

export function normalizeCategories(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter((entry) => entry.length > 0);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

export type NormalizedPocket = {
  name: string;
  percentage: number;
  categories: string[];
  color?: string;
  icon?: string;
};

export function normalizePockets(input: unknown): NormalizedPocket[] {
  const rawList: any[] = Array.isArray(input)
    ? input
    : input && typeof input === "object"
    ? Object.entries(input as Record<string, unknown>).map(
      ([name, percentage]) => ({
        name,
        percentage,
      }),
    )
    : [];

  const pockets: NormalizedPocket[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const rawName = (entry as any).name ?? (entry as any).label ?? "";
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name) continue;

    const rawPercent = (entry as any).percentage ??
      (entry as any).percent ??
      (entry as any).pct ??
      (entry as any).ratio;
    const percent = normalizePercentage(rawPercent);
    if (percent == null) continue;

    const clamped = Math.max(0, Math.min(100, percent));
    const categories = normalizeCategories((entry as any).categories);
    const colorRaw = (entry as any).color ?? (entry as any).hex ??
      (entry as any).hex_color;
    const iconRaw = (entry as any).icon ?? (entry as any).symbol;
    const color = typeof colorRaw === "string" && colorRaw.trim().length > 0
      ? colorRaw.trim()
      : undefined;
    const icon = typeof iconRaw === "string" && iconRaw.trim().length > 0
      ? iconRaw.trim()
      : undefined;
    pockets.push({ name, percentage: clamped, categories, color, icon });
  }
  return pockets;
}

const BUDGET_DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function getPendingBudget(
  state: SessionState | null,
): PendingBudgetDraft | null {
  const draft = state?.moneko_state?.pending_budget;
  if (!draft || typeof draft !== "object") return null;
  if (
    typeof draft.amount !== "number" ||
    !Number.isFinite(draft.amount) ||
    draft.amount <= 0
  ) {
    return null;
  }
  if (!draft.currency || typeof draft.currency !== "string") return null;
  if (!draft.period_month || typeof draft.period_month !== "string") {
    return null;
  }
  if (draft.created_at) {
    const ts = Date.parse(draft.created_at);
    if (!Number.isNaN(ts)) {
      const ageMs = Date.now() - ts;
      if (ageMs > BUDGET_DRAFT_MAX_AGE_MS) return null;
    }
  }
  return draft;
}

export function setPendingBudget(
  state: SessionState | null,
  draft: PendingBudgetDraft,
): SessionState {
  const base = normalizeSessionState(state);
  return {
    ...base,
    moneko_state: {
      ...(base.moneko_state || {}),
      pending_budget: draft,
    },
  };
}

export function clearPendingBudget(state: SessionState | null): SessionState {
  const base = normalizeSessionState(state);
  if (!base.moneko_state?.pending_budget) return base;
  const { pending_budget: _pending, ...rest } = base.moneko_state;
  if (Object.keys(rest).length === 0) {
    const { moneko_state: _state, ...withoutState } = base;
    return withoutState;
  }
  return { ...base, moneko_state: rest };
}

/**
 * The currency of the budget a Pocket call means (a month has one budget per
 * currency): the one it names, otherwise the user's own. One that cannot be
 * told is asked about, never replaced.
 */
export function resolveBudgetCurrency(
  named: unknown,
  userCurrency: string,
): { currency: string } | BotToolError {
  return named == null || named === ""
    ? { currency: userCurrency }
    : resolveTransactionUpdateCurrency({
      currency: named,
      contextCurrency: userCurrency,
    });
}

export async function resolveBudgetForScope(
  supabase: SupabaseJsClient,
  userId: string,
  householdId: string | null,
  period_month: string,
  currency: string,
  _isPortfolio: boolean,
) {
  const budgetMonth = `${period_month.slice(0, 7)}-01`;
  // Persistent Pockets: a Space nobody opened this cycle still has its plan.
  await ensurePocketMonthsForSpace(supabase as any, userId, householdId);
  let query = supabase
    .from("budgets")
    .select("id, total_budget_cents, currency, period_month")
    .eq("currency", currency)
    .eq("period_month", budgetMonth)
    .order("updated_at", { ascending: false })
    .limit(1);

  if (householdId) {
    query = query.eq("household_id", householdId);
  } else {
    query = query.eq("user_id", userId).is("household_id", null);
  }

  return query.maybeSingle();
}

export async function resolveEnvelopeByName(
  supabase: SupabaseJsClient,
  budgetId: string,
  name: string,
) {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return { data: null, error: null } as const;
  const { data, error } = await supabase
    .from("budget_envelopes")
    .select("id, name, budget_percentage, budget_amount_cents")
    .eq("budget_id", budgetId);
  if (error || !data) return { data: null, error } as const;
  const found = (data as any[]).find(
    (row) =>
      typeof row?.name === "string" && row.name.toLowerCase() === normalized,
  );
  return { data: found ?? null, error: null } as const;
}
