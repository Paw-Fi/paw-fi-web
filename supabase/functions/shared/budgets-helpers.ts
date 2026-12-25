import type { SupabaseClient as SupabaseJsClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { formatMoneyNumber, getCurrencySymbol } from "./currency-symbols.ts";
import { reportEdgeFunctionError } from "./edge-error-alert.ts";

export type SupabaseClient = SupabaseJsClient;

export type ResolvePocketPercentageResult = {
  percentage: number | null;
  usedExistingPercentage: boolean;
  error: string | null;
};

export type PocketRolloverBreakdownCents = {
  baseBudgetCents: number;
  rolloverFromPreviousCents: number;
  openingRolloverCents: number;
  availableBudgetCents: number;
  spentCents: number;
  remainingCents: number;
  carryToNextPeriodCents: number;
};

function isMissingRolloverSchemaError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  const message = `${record.code ?? ""} ${record.message ?? ""} ${
    record.details ?? ""
  } ${record.hint ?? ""}`.toLowerCase();
  const mentionsRolloverColumn =
    message.includes("rollover_group_id") ||
    message.includes("rollover_enabled") ||
    message.includes("rollover_negative") ||
    message.includes("rollover_cap_cents") ||
    message.includes("opening_rollover_cents");
  const mentionsResolver = message.includes(
    "resolve_budget_envelope_rollover_lineage_v1",
  );
  return (
    (mentionsRolloverColumn &&
      (record.code === "42703" || record.code === "PGRST204")) ||
    (mentionsResolver &&
      (record.code === "42883" || record.code === "PGRST202"))
  );
}

function buildRolloverLineagePayload(
  lineage: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!lineage?.rollover_group_id) return {};
  return {
    rollover_group_id: lineage.rollover_group_id,
    rollover_enabled: lineage.rollover_enabled === true,
    rollover_negative: lineage.rollover_negative === true,
    rollover_cap_cents: lineage.rollover_cap_cents ?? null,
    opening_rollover_cents: 0,
  };
}

export function calculatePocketRolloverBreakdownCents({
  baseBudgetCents,
  incomingRolloverCents,
  openingRolloverCents,
  spentCents,
  rolloverEnabled,
  rolloverNegative,
  rolloverCapCents,
}: {
  baseBudgetCents: number;
  incomingRolloverCents: number;
  openingRolloverCents: number;
  spentCents: number;
  rolloverEnabled: boolean;
  rolloverNegative: boolean;
  rolloverCapCents: number | null;
}): PocketRolloverBreakdownCents {
  const sanitizedBase = Math.max(0, Math.round(baseBudgetCents || 0));
  const sanitizedSpent = Math.max(0, Math.round(spentCents || 0));
  const sanitizedOpening = rolloverEnabled
    ? Math.round(openingRolloverCents || 0)
    : 0;
  const positiveCap =
    rolloverCapCents == null
      ? null
      : Math.max(0, Math.round(rolloverCapCents || 0));
  const capPositive = (value: number) => {
    if (positiveCap == null || value <= 0) return value;
    return Math.min(value, positiveCap);
  };

  if (!rolloverEnabled) {
    const remaining = sanitizedBase - sanitizedSpent;
    return {
      baseBudgetCents: sanitizedBase,
      rolloverFromPreviousCents: 0,
      openingRolloverCents: 0,
      availableBudgetCents: sanitizedBase,
      spentCents: sanitizedSpent,
      remainingCents: remaining,
      carryToNextPeriodCents: 0,
    };
  }

  const incoming = Math.round(incomingRolloverCents || 0);
  const available = sanitizedBase + incoming + sanitizedOpening;
  const remaining = available - sanitizedSpent;
  const carry = remaining < 0 && !rolloverNegative ? 0 : capPositive(remaining);

  return {
    baseBudgetCents: sanitizedBase,
    rolloverFromPreviousCents: incoming,
    openingRolloverCents: sanitizedOpening,
    availableBudgetCents: available,
    spentCents: sanitizedSpent,
    remainingCents: remaining,
    carryToNextPeriodCents: carry,
  };
}

function normalizeFinancialMonthStartDay(value: unknown): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value.trim())
        ? Number.parseInt(value.trim(), 10)
        : NaN;
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 31 ? parsed : 1;
}

function lastDayOfMonthUtc(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function cycleStartForYearMonthUtc(
  year: number,
  month: number,
  startDay: number,
): Date {
  const safeDay = Math.min(startDay, lastDayOfMonthUtc(year, month));
  return new Date(Date.UTC(year, month - 1, safeDay));
}

function financialCycleStartForDateUtc(
  year: number,
  month: number,
  day: number,
  startDay: number,
): Date {
  const anchor = new Date(Date.UTC(year, month - 1, day));
  const thisMonthStart = cycleStartForYearMonthUtc(year, month, startDay);
  if (anchor >= thisMonthStart) {
    return thisMonthStart;
  }
  const previousAnchor = new Date(Date.UTC(year, month - 2, 1));
  return cycleStartForYearMonthUtc(
    previousAnchor.getUTCFullYear(),
    previousAnchor.getUTCMonth() + 1,
    startDay,
  );
}

export function parseFinancialPeriodRangeUtc(
  periodMonth: string | undefined | null,
  financialMonthStartDay: unknown = 1,
  options: { fullDateIsDateInPeriod?: boolean } = {},
): {
  monthStartStr: string;
  nextMonthStr: string;
} {
  const now = new Date();
  const startDay = normalizeFinancialMonthStartDay(financialMonthStartDay);
  const trimmed = typeof periodMonth === "string" ? periodMonth.trim() : "";
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(trimmed);
  const year = Number(match?.[1] ?? now.getUTCFullYear());
  const month = Number(match?.[2] ?? now.getUTCMonth() + 1);
  const safeYear =
    Number.isInteger(year) && year >= 1970 && year <= 9999
      ? year
      : now.getUTCFullYear();
  const safeMonth =
    Number.isInteger(month) && month >= 1 && month <= 12
      ? month
      : now.getUTCMonth() + 1;
  const day =
    match?.[3] == null
      ? startDay
      : Math.min(
          Math.max(Number(match[3]) || startDay, 1),
          lastDayOfMonthUtc(safeYear, safeMonth),
        );

  const start =
    match?.[3] != null && options.fullDateIsDateInPeriod
      ? financialCycleStartForDateUtc(safeYear, safeMonth, day, startDay)
      : new Date(Date.UTC(safeYear, safeMonth - 1, day));
  const nextAnchor = new Date(
    Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1),
  );
  const next = cycleStartForYearMonthUtc(
    nextAnchor.getUTCFullYear(),
    nextAnchor.getUTCMonth() + 1,
    startDay,
  );

  return {
    monthStartStr: start.toISOString().slice(0, 10),
    nextMonthStr: next.toISOString().slice(0, 10),
  };
}

function budgetAnchorMonth(periodStart: string): string {
  return `${periodStart.slice(0, 7)}-01`;
}

export async function resolveFinancialMonthStartDay(
  supabase: SupabaseClient,
  userId: string,
): Promise<number> {
  const { data, error } = await supabase
    .from("user_contacts")
    .select("financial_month_start_day")
    .eq("user_id", userId)
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return normalizeFinancialMonthStartDay(
    (data as { financial_month_start_day?: unknown } | null)
      ?.financial_month_start_day,
  );
}

export async function resolveFinancialPeriodRangeForUser(
  supabase: SupabaseClient,
  userId: string,
  dateInPeriod: string,
): Promise<{ monthStartStr: string; nextMonthStr: string }> {
  const financialMonthStartDay = await resolveFinancialMonthStartDay(
    supabase,
    userId,
  );
  return parseFinancialPeriodRangeUtc(dateInPeriod, financialMonthStartDay, {
    fullDateIsDateInPeriod: true,
  });
}

export async function resolveFinancialPeriodStartForUser(
  supabase: SupabaseClient,
  userId: string,
  dateInPeriod: string,
): Promise<string> {
  return (
    await resolveFinancialPeriodRangeForUser(supabase, userId, dateInPeriod)
  ).monthStartStr;
}

function clampPercentage(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function resolvePocketPercentageForUpsert({
  hasPercentageArg,
  providedPercentage,
  existingPercentage,
}: {
  hasPercentageArg: boolean;
  providedPercentage: unknown;
  existingPercentage: unknown;
}): ResolvePocketPercentageResult {
  if (hasPercentageArg) {
    const parsed = Number(providedPercentage);
    if (!Number.isFinite(parsed)) {
      return {
        percentage: null,
        usedExistingPercentage: false,
        error: "Pocket percentage must be a valid number",
      };
    }
    return {
      percentage: clampPercentage(parsed),
      usedExistingPercentage: false,
      error: null,
    };
  }

  if (
    typeof existingPercentage === "number" &&
    Number.isFinite(existingPercentage)
  ) {
    return {
      percentage: clampPercentage(existingPercentage),
      usedExistingPercentage: true,
      error: null,
    };
  }

  return {
    percentage: null,
    usedExistingPercentage: false,
    error: "percentage is required",
  };
}

export async function createOrUpdateBudget(
  supabase: SupabaseClient,
  userId: string,
  householdId: string | null,
  period_month: string,
  currency: string,
  total_budget_cents: number,
  _isPortfolio: boolean = false,
  resolvedPeriodStart?: string,
) {
  const financialPeriodStart = resolvedPeriodStart ??
    (await resolveFinancialPeriodRangeForUser(supabase, userId, period_month))
      .monthStartStr;
  const normalizedPeriodMonth = budgetAnchorMonth(financialPeriodStart);
  const updatedAt = new Date().toISOString();
  const payload: any = {
    user_id: userId,
    household_id: householdId,
    period_month: normalizedPeriodMonth,
    currency,
    total_budget_cents,
    updated_at: updatedAt,
  };

  const buildExistingQuery = (periodMonth = normalizedPeriodMonth) => {
    let query = supabase
      .from("budgets")
      .select("id")
      .eq("currency", currency)
      .eq("period_month", periodMonth)
      .order("updated_at", { ascending: false })
      .limit(1);

    if (householdId) {
      query = query.eq("household_id", householdId);
    } else {
      query = query.eq("user_id", userId).is("household_id", null);
    }

    return query;
  };

  let { data: existing, error: existingErr } =
    await buildExistingQuery().maybeSingle();
  if (existingErr) {
    return { data: null, error: existingErr } as const;
  }

  if (!existing?.id && financialPeriodStart !== normalizedPeriodMonth) {
    const legacyResult =
      await buildExistingQuery(financialPeriodStart).maybeSingle();
    existing = legacyResult.data;
    existingErr = legacyResult.error;
    if (existingErr) {
      return { data: null, error: existingErr } as const;
    }
  }

  if (existing?.id) {
    return supabase
      .from("budgets")
      .update({
        period_month: normalizedPeriodMonth,
        total_budget_cents,
        updated_at: updatedAt,
      })
      .eq("id", existing.id)
      .select()
      .maybeSingle();
  }

  const insertRes = await supabase
    .from("budgets")
    .insert(payload)
    .select()
    .maybeSingle();

  if (!insertRes.error || insertRes.error.code !== "23505") {
    return insertRes;
  }

  // Concurrent insert won the race. Re-read and update target row.
  const { data: winner, error: winnerErr } =
    await buildExistingQuery().maybeSingle();
  if (winnerErr || !winner?.id) {
    return { data: null, error: winnerErr ?? insertRes.error } as const;
  }

  return supabase
    .from("budgets")
    .update({ total_budget_cents, updated_at: updatedAt })
    .eq("id", winner.id)
    .select()
    .maybeSingle();
}

export async function upsertEnvelope(
  supabase: SupabaseClient,
  budgetId: string,
  userId: string,
  householdId: string | null,
  name: string,
  percentage: number,
  currency: string,
  totalBudgetCents?: number | null,
  options: { color?: unknown; icon?: unknown } = {},
) {
  // Compute budget_amount_cents if total is known
  // This ensures the canonical amount is set, not just derived by trigger
  const budgetAmountCents =
    totalBudgetCents != null && Number.isFinite(totalBudgetCents)
      ? Math.round((percentage / 100) * totalBudgetCents)
      : undefined;
  const color =
    typeof options.color === "string" && options.color.trim()
      ? options.color.trim()
      : undefined;
  const icon =
    typeof options.icon === "string" && options.icon.trim()
      ? options.icon.trim()
      : undefined;
  const normalizedName = name.trim().toLowerCase();
  const normalizedCurrency = currency.trim().toUpperCase() || "USD";
  let rolloverPayload: Record<string, unknown> = {};

  const { data: resolvedLineage, error: resolvedLineageError } = await supabase
    .rpc("resolve_budget_envelope_rollover_lineage_v1", {
      p_user_id: userId,
      p_household_id: householdId,
      p_currency: normalizedCurrency,
      p_envelope_name: name,
    })
    .maybeSingle();
  if (!resolvedLineageError) {
    rolloverPayload = buildRolloverLineagePayload(
      resolvedLineage as Record<string, unknown> | null,
    );
  } else if (!isMissingRolloverSchemaError(resolvedLineageError)) {
    return { data: null, error: resolvedLineageError } as const;
  } else if (isMissingRolloverSchemaError(resolvedLineageError)) {
    let lineageQuery = supabase
      .from("budget_envelopes")
      .select(
        "name,rollover_group_id,rollover_enabled,rollover_negative,rollover_cap_cents",
      )
      .eq("user_id", userId)
      .ilike("currency", normalizedCurrency)
      .order("updated_at", { ascending: false });
    lineageQuery =
      householdId == null
        ? lineageQuery.is("household_id", null)
        : lineageQuery.eq("household_id", householdId);
    const { data: lineageCandidates, error: lineageError } = await lineageQuery;
    if (!lineageError) {
      const lineage = (lineageCandidates ?? []).find(
        (row) =>
          typeof row.name === "string" &&
          row.name.trim().toLowerCase() === normalizedName,
      );
      rolloverPayload = buildRolloverLineagePayload(lineage);
    } else if (!isMissingRolloverSchemaError(lineageError)) {
      return { data: null, error: lineageError } as const;
    }
  }

  const payload: any = {
    budget_id: budgetId,
    user_id: userId,
    household_id: householdId,
    name,
    budget_percentage: percentage,
    currency,
    updated_at: new Date().toISOString(),
    ...(color ? { color } : {}),
    ...(icon ? { icon } : {}),
    ...rolloverPayload,
    // Only include budget_amount_cents if we have a valid value
    ...(budgetAmountCents !== undefined
      ? { budget_amount_cents: budgetAmountCents }
      : {}),
  };
  return supabase
    .from("budget_envelopes")
    .upsert(payload, { onConflict: "budget_id,name" })
    .select()
    .maybeSingle();
}

export async function upsertEnvelopeAllocation(
  supabase: SupabaseClient,
  envelopeId: string,
  period_month: string,
  amount_cents: number,
) {
  const normalizedPeriodMonth = budgetAnchorMonth(
    parseFinancialPeriodRangeUtc(period_month).monthStartStr,
  );
  return supabase.from("envelope_allocations").upsert(
    {
      envelope_id: envelopeId,
      period_month: normalizedPeriodMonth,
      amount_cents,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "envelope_id,period_month" },
  );
}

export async function upsertEnvelopeCategoryLink(
  supabase: SupabaseClient,
  envelopeId: string,
  category: string,
) {
  if (typeof category !== "string") {
    return { data: null, error: null } as const;
  }
  const normalized = category.trim().toLowerCase();
  if (!normalized) {
    return { data: null, error: null } as const;
  }
  return supabase.from("envelope_category_links").upsert(
    {
      envelope_id: envelopeId,
      category: normalized,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "envelope_id,category" },
  );
}

export async function getBudgetStatusDirect(
  supabase: SupabaseClient,
  userId: string,
  householdId: string | null,
  period_month: string,
  currency: string,
  isPortfolio: boolean = false,
  contactId?: string,
  resolved?: {
    monthStartStr: string;
    nextMonthStr: string;
    spending: { totalCents: number; byCategory: Record<string, number> };
  },
) {
  const { monthStartStr, nextMonthStr } = resolved ??
    await resolveFinancialPeriodRangeForUser(supabase, userId, period_month);
  const budgetPeriodMonth = budgetAnchorMonth(monthStartStr);
  // Persistent Pockets: a Space nobody opened this cycle still has its plan.
  await ensurePocketMonthsForSpace(supabase, userId, householdId);

  const loadBudget = async (storageMonth: string) => {
    let query = supabase
      .from("budgets")
      .select("id, total_budget_cents, currency, period_month")
      .eq("currency", currency)
      .eq("period_month", storageMonth)
      .order("updated_at", { ascending: false })
      .limit(1);
    query = householdId
      ? query.eq("household_id", householdId)
      : query.eq("user_id", userId).is("household_id", null);
    return query;
  };

  let { data: budgetRows, error: budgetErr } =
    await loadBudget(budgetPeriodMonth);
  if (
    !budgetErr &&
    (!budgetRows || budgetRows.length === 0) &&
    monthStartStr !== budgetPeriodMonth
  ) {
    const legacyResult = await loadBudget(monthStartStr);
    budgetRows = legacyResult.data;
    budgetErr = legacyResult.error;
  }
  if (budgetErr) return { error: budgetErr };
  const budget = (budgetRows || [])[0];
  if (!budget) return { budget: null };

  const { data: envelopes, error: envErr } = await supabase
    .from("budget_envelopes")
    .select(
      "id, name, budget_percentage, budget_amount_cents, currency, rollover_group_id, rollover_enabled, rollover_negative, rollover_cap_cents, opening_rollover_cents, carry_override_cents",
    )
    .eq("budget_id", budget.id);
  if (envErr) return { error: envErr };

  const envIds = (envelopes || []).map((e: any) => e.id);

  const { data: allocs, error: allocErr } = envIds.length
    ? await supabase
        .from("envelope_allocations")
        .select("envelope_id, amount_cents, period_month")
        .in("envelope_id", envIds)
        .eq("period_month", budget.period_month)
    : { data: [], error: null };
  if (allocErr) return { error: allocErr };

  let totalSpent = resolved?.spending.totalCents ?? 0;
  if (!resolved) {
    // Fetch expenses for the month to compute spending
    let expensesQuery = supabase
      .from("expenses")
      .select(
        "amount_cents, category, currency, date, household_id, user_id, contact_id, type, privacy_scope, analytics_is_final, analytics_spending_multiplier",
      )
      .eq("currency", currency)
      .eq("analytics_is_final", true)
      .is("deleted_at", null)
      .gte("date", monthStartStr)
      .lt("date", nextMonthStr);

    if (householdId) {
      expensesQuery = expensesQuery.eq("household_id", householdId);
      // Portfolio spaces behave like personal (user-scoped), regular household spaces aggregate by household.
      if (isPortfolio === true) {
        expensesQuery = expensesQuery.eq("user_id", userId);
      }
    } else {
      expensesQuery = expensesQuery
        .eq("contact_id", contactId ?? userId)
        .is("household_id", null);
    }

    const { data: expenses, error: expErr } = await expensesQuery;
    if (expErr) return { error: expErr };

    (expenses || []).forEach((e: any) => {
      const amt = Math.abs(Number(e.amount_cents) || 0) *
        Number(e.analytics_spending_multiplier || 0);
      if (amt === 0) return;
      totalSpent += amt;
    });
  }

  // The Pockets and spending the app shows for this month. Unavailable is an
  // error, never a guess.
  const pocketSpent = envIds.length === 0
    ? { ok: true as const, spentByEnvelopeId: new Map<string, number>() }
    : await loadPocketSpentCents(supabase, {
      userId,
      scope: householdId
        ? (isPortfolio ? "portfolio" : "household")
        : "personal",
      householdId,
      budgetMonth: budgetPeriodMonth,
      currency,
    });
  if (!pocketSpent.ok) {
    console.error("[budgets] Pocket spending unavailable", {
      budgetId: budget.id,
    });
    return { error: pocketSpent.error };
  }
  const spentMap: Record<string, number> = Object.fromEntries(
    pocketSpent.spentByEnvelopeId,
  );
  // Only the Pockets the app shows (stray rows of another currency or owner
  // are not part of this month's Pockets).
  const shownEnvelopes = (envelopes || []).filter((e: any) =>
    pocketSpent.spentByEnvelopeId.has(e.id)
  );

  const allocMap: Record<string, number> = {};
  for (const a of allocs || []) {
    const envId = String((a as any).envelope_id || "");
    if (!envId) continue;
    allocMap[envId] = Number((a as any).amount_cents) || 0;
  }

  const rolloverScope = householdId
    ? isPortfolio
      ? "portfolio"
      : "household"
    : "personal";
  const envelopeStatus: any[] = [];
  for (const e of shownEnvelopes) {
    // Read precedence: allocation(period_month) -> budget_amount_cents -> derived from percentage
    const alloc =
      allocMap[e.id] != null
        ? allocMap[e.id]
        : e.budget_amount_cents != null
          ? Number(e.budget_amount_cents)
          : Math.round(
              ((e.budget_percentage || 0) / 100) *
                (budget.total_budget_cents || 0),
            );
    const spent = spentMap[e.id] != null ? spentMap[e.id] : 0;
    let incomingRolloverCents = 0;

    if (e.rollover_enabled === true && e.carry_override_cents != null) {
      // A carry-over the user set replaces the calculated one and the
      // opening, as in the month the apps show.
      incomingRolloverCents = Number(e.carry_override_cents) -
        (Number(e.opening_rollover_cents) || 0);
    } else if (e.rollover_enabled === true) {
      let { data: rolloverData, error: rolloverErr } = await supabase.rpc(
        "calculate_pocket_rollover_carry_v2",
        {
          p_user_id: userId,
          p_scope: rolloverScope,
          p_household_id: householdId,
          p_currency: currency,
          p_envelope_name: e.name ?? "",
          p_rollover_group_id: e.rollover_group_id ?? null,
          p_budget_month: budgetPeriodMonth,
        },
      );

      if (rolloverErr?.code === "42883") {
        const fallback = await supabase.rpc(
          "calculate_pocket_rollover_carry_v1",
          {
            p_user_id: userId,
            p_scope: rolloverScope,
            p_household_id: householdId,
            p_currency: currency,
            p_envelope_name: e.name ?? "",
            p_rollover_group_id: e.rollover_group_id ?? null,
            p_period_month: monthStartStr,
          },
        );
        rolloverData = fallback.data;
        rolloverErr = fallback.error;
      }

      if (!rolloverErr) {
        incomingRolloverCents = Number(rolloverData) || 0;
      } else {
        console.error("[budgets] Failed to calculate pocket rollover", {
          envelopeId: e.id,
          rolloverGroupId: e.rollover_group_id ?? null,
          periodMonth: monthStartStr,
          error: rolloverErr,
        });
        return { error: rolloverErr };
      }
    }

    const rollover = calculatePocketRolloverBreakdownCents({
      baseBudgetCents: alloc,
      incomingRolloverCents,
      openingRolloverCents: Number(e.opening_rollover_cents) || 0,
      spentCents: spent,
      rolloverEnabled: e.rollover_enabled === true,
      rolloverNegative: e.rollover_negative === true,
      rolloverCapCents:
        e.rollover_cap_cents == null ? null : Number(e.rollover_cap_cents),
    });
    envelopeStatus.push({
      id: e.id,
      name: e.name,
      rollover_group_id: e.rollover_group_id ?? null,
      allocated_cents: alloc,
      base_budget_cents: alloc,
      rollover_from_previous_cents: rollover.rolloverFromPreviousCents,
      opening_rollover_cents: rollover.openingRolloverCents,
      available_budget_cents: rollover.availableBudgetCents,
      spent_cents: spent,
      remaining_cents: rollover.remainingCents,
      rollover_enabled: e.rollover_enabled === true,
      rollover_negative: e.rollover_negative === true,
      rollover_cap_cents:
        e.rollover_cap_cents == null ? null : Number(e.rollover_cap_cents),
    });
  }

  const totalAllocated = envelopeStatus.reduce(
    (s: number, e: any) => s + (e.allocated_cents || 0),
    0,
  );
  const totalSpentAll = totalSpent;
  const totalAvailableBudget = envelopeStatus.reduce(
    (s: number, e: any) => s + (e.available_budget_cents || 0),
    0,
  );
  const hasRolloverEnabled = envelopeStatus.some(
    (e: any) => e.rollover_enabled === true,
  );
  const displayBudgetCents = hasRolloverEnabled
    ? totalAvailableBudget || budget.total_budget_cents || 0
    : budget.total_budget_cents || 0;

  return {
    budget,
    envelopes: envelopeStatus,
    totals: {
      budget_cents: displayBudgetCents,
      allocated_cents: totalAllocated,
      spent_cents: totalSpentAll,
      remaining_cents: Math.max(displayBudgetCents - totalSpentAll, 0),
    },
    chart: buildBudgetGauge(
      budget.total_budget_cents || 0,
      totalSpentAll,
      currency,
    ),
  };
}

export function buildBudgetGauge(
  total_cents: number,
  spent_cents: number,
  currency: string,
) {
  if (!total_cents) return null;
  const totalMajor = Math.max(total_cents / 100, 0);
  const spentMajor = Math.max(spent_cents / 100, 0);
  const remainingMajor = Math.max(totalMajor - spentMajor, 0);
  const sym = getCurrencySymbol(currency) || currency.toUpperCase();

  // Define three segments: safe (0-50%), watch (50-80%), warning (80-100%)
  const seg1 = totalMajor * 0.5;
  const seg2 = totalMajor * 0.3;
  const seg3 = Math.max(totalMajor - seg1 - seg2, 0);

  const chartConfig = {
    type: "gauge",
    data: {
      datasets: [
        {
          value: spentMajor,
          data: [seg1, seg2, seg3],
          backgroundColor: ["#4BC0C0", "#F7C948", "#F7729B"],
          borderWidth: 2,
        },
      ],
    },
    options: {
      valueLabel: {
        fontSize: 18,
        backgroundColor: "transparent",
        color: "#000",
        formatter: (value: number) => `${sym}${value.toFixed(2)}`,
        bottomMarginPercentage: 10,
      },
      title: {
        display: true,
        text: `Remaining: ${sym}${
          formatMoneyNumber(Math.max(total_cents - spent_cents, 0), currency)
        }`,
        fontSize: 14,
      },
    },
  };

  const qs = encodeURIComponent(JSON.stringify(chartConfig));
  // Force gauge plugin (Chart.js 2 gauge)
  return `https://quickchart.io/chart?c=${qs}&chartjs=2.9.4&devicePixelRatio=2`;
}

/**
 * The Pockets the apps show for a month and currency, with their actual
 * spending exactly as the apps compute it (`get_pockets_month_v3` without
 * forecasts, run for the user by `get_pocket_month_for_actor_v1`; service
 * role only). It applies explicit decisions, expenses saved with a Pocket and
 * currency conversion, counts each transaction once per Pocket and continues
 * the Space's plan. A failed read is reported, never replaced by another
 * calculation.
 */
export async function loadPocketSpentCents(
  supabase: SupabaseClient,
  options: {
    userId: string;
    scope: "personal" | "portfolio" | "household";
    householdId: string | null;
    budgetMonth: string;
    currency: string;
  },
): Promise<
  | { ok: true; spentByEnvelopeId: Map<string, number> }
  | { ok: false; error: unknown }
> {
  const { data, error } = await supabase.rpc("get_pocket_month_for_actor_v1", {
    p_actor: options.userId,
    p_scope: options.scope,
    p_budget_month: options.budgetMonth,
    p_household_id: options.householdId,
    p_currency: options.currency.toUpperCase(),
  });
  if (error) return { ok: false, error };
  const envelopes = (data as { envelopes?: unknown } | null)?.envelopes;
  if (!Array.isArray(envelopes)) {
    return { ok: false, error: new Error("Missing Pocket month") };
  }
  const spentByEnvelopeId = new Map<string, number>();
  for (const envelope of envelopes as Record<string, unknown>[]) {
    const cents = Number(envelope.spent_cents);
    if (typeof envelope.id !== "string" || !Number.isFinite(cents)) {
      return { ok: false, error: new Error("Invalid Pocket month") };
    }
    spentByEnvelopeId.set(envelope.id, cents);
  }
  return { ok: true, spentByEnvelopeId };
}

/**
 * Continues a Space's saved Pocket configuration into the reader's current
 * financial cycle, as opening the app would. For readers that otherwise read
 * without writing (bots, Siri, notifications). Best effort: without it the
 * read shows the months that exist.
 */
export async function ensurePocketMonthsForSpace(
  supabase: SupabaseClient,
  userId: string,
  spaceId: string | null,
): Promise<void> {
  try {
    const { error } = await supabase.rpc("ensure_pocket_months_for_space_v1", {
      p_user_id: userId,
      p_space_id: spaceId,
    });
    if (error) {
      console.warn("[pockets] continuation skipped", {
        code: (error as { code?: string }).code ?? null,
      });
      await reportPocketContinuationSkipped(error, userId);
    }
  } catch (error) {
    console.warn("[pockets] continuation skipped", {
      message: error instanceof Error ? error.message : String(error),
    });
    await reportPocketContinuationSkipped(error, userId);
  }
}

// Best effort, but a continuation that keeps failing leaves bots, Siri and
// notifications reading last cycle's Pockets.
async function reportPocketContinuationSkipped(
  error: unknown,
  userId: string,
): Promise<void> {
  await reportEdgeFunctionError({
    functionName: "shared/budgets-helpers",
    error,
    severity: "warning",
    code: "POCKET_CONTINUATION_FAILED",
    phase: "ensure_pocket_months_for_space",
    recovery: "degraded",
    userId,
  });
}
