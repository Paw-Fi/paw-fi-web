import type { SupabaseClient } from "../budgets-helpers.ts";
import {
  getBudgetStatusDirect,
  resolveFinancialPeriodStartForUser,
  resolvePocketPercentageForUpsert,
  upsertEnvelope,
  upsertEnvelopeAllocation,
  upsertEnvelopeCategoryLink,
} from "../budgets-helpers.ts";
import { formatInvokeError } from "../formatting-helpers.ts";
import { resolveBudgetCurrency } from "./budget-draft.ts";
import {
  consolidateDuplicateEnvelopesForBudget,
  normalizeEnvelopeName,
} from "./budget-utils.ts";
import { normalizeDateInput } from "./date-utils.ts";
import {
  ensureHouseholdMember,
  resolveBotSpaceScope,
  type BotSpaceMeta,
} from "./household-utils.ts";
import { toolFailure, toolRefusal } from "./tool-errors.ts";

export type BotPocketToolResult = {
  result: Record<string, unknown>;
};

function refused(code: string, error: string): BotPocketToolResult {
  return { result: { ...toolRefusal(code, error) } };
}

function failed(code: string, error: string): BotPocketToolResult {
  return { result: { ...toolFailure(code, error) } };
}

function normalizePocketCategories(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const categories: string[] = [];
  for (const item of value) {
    const category = String(item || "")
      .trim()
      .toLowerCase();
    if (!category || seen.has(category)) continue;
    seen.add(category);
    categories.push(category);
  }
  return categories;
}

function normalizePocketText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function rebalancePocketPercentages(
  desiredPct: number,
  others: Array<{ id: string; percentage: number }>,
): Record<string, number> {
  const precision = 4;
  const roundedDesired = Number(desiredPct.toFixed(precision));
  const totalOther = others.reduce((sum, p) => sum + (p.percentage || 0), 0);
  const currentTotal = roundedDesired + totalOther;
  const updated: Record<string, number> = {};

  if (currentTotal > 100 + 0.0001) {
    const availableForOthers = Math.max(0, 100 - roundedDesired);
    if (totalOther <= 0) {
      for (const p of others) updated[p.id] = 0;
    } else {
      let assigned = 0;
      others.forEach((p, index) => {
        const isLast = index === others.length - 1;
        const next = isLast
          ? Number((availableForOthers - assigned).toFixed(precision))
          : Number(
              ((p.percentage / totalOther) * availableForOthers).toFixed(
                precision,
              ),
            );
        updated[p.id] = Math.max(0, next);
        assigned += updated[p.id];
      });
    }
  }

  return updated;
}

export async function setBotPocketFromToolCall(params: {
  supabase: SupabaseClient;
  userId: string;
  contactId: string;
  userCurrency: string;
  currentDate: string;
  args?: Record<string, unknown> | null;
  spaceMap: Map<string, BotSpaceMeta>;
  debugNotes: string[];
  debugEnabled?: boolean;
}): Promise<BotPocketToolResult> {
  const args = params.args ?? {};
  const name = normalizePocketText(args.name);
  if (!name) {
    return refused("INVALID_ARGUMENT", "Pocket name is required");
  }
  const budgetCurrency = resolveBudgetCurrency(
    args.currency,
    params.userCurrency,
  );
  if ("error" in budgetCurrency) return { result: { ...budgetCurrency } };
  const { currency } = budgetCurrency;

  const dateStr = normalizeDateInput(args.date, params.currentDate);
  const periodMonth = await resolveFinancialPeriodStartForUser(
    params.supabase,
    params.userId,
    dateStr,
  );
  const { householdId, spaceMeta } = resolveBotSpaceScope(
    args,
    params.spaceMap,
  );
  if (
    householdId &&
    !(await ensureHouseholdMember(params.supabase, householdId, params.userId))
  ) {
    return refused(
      "SPACE_ACCESS_DENIED",
      "You do not have access to that space",
    );
  }

  const budgetRes = await getBudgetStatusDirect(
    params.supabase,
    params.userId,
    householdId,
    periodMonth,
    currency,
    spaceMeta?.isPortfolio ?? args.is_portfolio === true,
    params.contactId,
  );
  if ((budgetRes as any)?.error) {
    return failed(
      "BUDGET_READ_FAILED",
      formatInvokeError((budgetRes as any).error) || "Failed to load budget",
    );
  }

  const budget = (budgetRes as any)?.budget;
  const budgetId = budget?.id;
  if (!budgetId) {
    return refused(
      "BUDGET_REQUIRED",
      `Please set a ${currency} budget first for this month`,
    );
  }

  const envelopeNameMap = await consolidateDuplicateEnvelopesForBudget(
    params.supabase,
    budgetId,
    periodMonth,
    params.debugNotes,
    params.debugEnabled ?? true,
  );
  const canonical = envelopeNameMap.get(normalizeEnvelopeName(name));
  const newName = normalizePocketText(args.new_name);
  // As in the apps: a new name may not be another Pocket's.
  const named =
    newName && envelopeNameMap.get(normalizeEnvelopeName(newName));
  if (named && named.id !== canonical?.id) {
    return refused(
      "POCKET_NAME_TAKEN",
      "Another pocket in this month already has that name",
    );
  }
  const nameToUse = newName || canonical?.name || name;
  const hasPercentageArg = Object.prototype.hasOwnProperty.call(
    args,
    "percentage",
  );
  const resolvedPercentage = resolvePocketPercentageForUpsert({
    hasPercentageArg,
    providedPercentage: args.percentage,
    existingPercentage: canonical?.budget_percentage,
  });
  if (resolvedPercentage.error || resolvedPercentage.percentage == null) {
    return refused(
      "INVALID_ARGUMENT",
      resolvedPercentage.error || "Pocket percentage is required",
    );
  }

  const percentage = Number(resolvedPercentage.percentage.toFixed(4));
  const totalBudgetCents = Number(budget?.total_budget_cents) || 0;
  const amountCents = Math.round((percentage / 100) * totalBudgetCents);
  const color = normalizePocketText(args.color);
  const icon = normalizePocketText(args.icon);

  const { data: envelopeRows, error: envelopeRowsError } = await params.supabase
    .from("budget_envelopes")
    .select("id, name, budget_percentage, budget_amount_cents")
    .eq("budget_id", budgetId);
  if (envelopeRowsError) {
    return failed(
      "POCKET_READ_FAILED",
      formatInvokeError(envelopeRowsError) || "Failed to load pockets",
    );
  }

  let pocketId = canonical?.id as string | undefined;
  // A rename or a change of categories says nothing about the limit, so the
  // stored one stays. It cannot be worked out from the stored percentage:
  // Pockets made in the apps store an amount and percentage 0.
  const keepsStoredLimit = Boolean(pocketId) && !hasPercentageArg;
  let savedPocket: Record<string, unknown> | null = null;
  if (pocketId) {
    const { data, error } = await params.supabase
      .from("budget_envelopes")
      .update({
        name: nameToUse,
        ...(keepsStoredLimit
          ? {}
          : {
            budget_percentage: percentage,
            budget_amount_cents: amountCents,
          }),
        updated_at: new Date().toISOString(),
        ...(color ? { color } : {}),
        ...(icon ? { icon } : {}),
      })
      .eq("id", pocketId)
      .select()
      .maybeSingle();
    if (error || !data?.id) {
      return failed(
        "POCKET_SAVE_FAILED",
        formatInvokeError(error) || "Failed to save pocket",
      );
    }
    savedPocket = data;
  } else {
    const { data, error } = await upsertEnvelope(
      params.supabase,
      budgetId,
      params.userId,
      householdId,
      nameToUse,
      percentage,
      currency,
      totalBudgetCents,
      { color, icon },
    );
    if (error || !data?.id) {
      return failed(
        "POCKET_SAVE_FAILED",
        formatInvokeError(error) || "Failed to save pocket",
      );
    }
    pocketId = data.id as string;
    savedPocket = data;
  }

  if (!pocketId) {
    return failed("POCKET_SAVE_FAILED", "Failed to save pocket");
  }

  const hasCategoriesArg = Object.prototype.hasOwnProperty.call(
    args,
    "categories",
  );
  if (hasCategoriesArg) {
    await params.supabase
      .from("envelope_category_links")
      .delete()
      .eq("envelope_id", pocketId);
    const categories = normalizePocketCategories(args.categories);
    for (const category of categories) {
      await upsertEnvelopeCategoryLink(params.supabase, pocketId, category);
    }
  }

  if (!keepsStoredLimit) {
    await upsertEnvelopeAllocation(
      params.supabase,
      pocketId,
      periodMonth,
      amountCents,
    );
  }

  const updatedPockets: Array<{
    id: string;
    name: string;
    percentage: number;
  }> = [
    { id: pocketId, name: String(savedPocket?.name || nameToUse), percentage },
  ];
  // Other pockets whose rebalanced share the database did not store. They
  // are reported, never listed as updated.
  const notSaved: string[] = [];
  if (hasPercentageArg) {
    // Only Pockets with a percentage make room. The limit of a Pocket made in
    // the apps is an amount with percentage 0, and it stays as it is.
    const others = (envelopeRows || [])
      .filter((p: any) =>
        p.id !== pocketId && Number(p.budget_percentage) > 0
      )
      .map((p: any) => ({
        id: p.id as string,
        name: String(p.name || "Pocket"),
        percentage: Number(p.budget_percentage),
      }));
    const adjustedOthers =
      percentage >= 100
        ? Object.fromEntries(others.map((p) => [p.id, 0]))
        : rebalancePocketPercentages(percentage, others);
    for (const other of others) {
      if (!Object.prototype.hasOwnProperty.call(adjustedOthers, other.id)) {
        continue;
      }
      const adjustedPct = Number((adjustedOthers[other.id] || 0).toFixed(4));
      const adjustedAmountCents = Math.round(
        (adjustedPct / 100) * totalBudgetCents,
      );
      const { error: rebalanceError } = await params.supabase
        .from("budget_envelopes")
        .update({
          budget_percentage: adjustedPct,
          budget_amount_cents: adjustedAmountCents,
          updated_at: new Date().toISOString(),
        })
        .eq("id", other.id);
      const { error: allocationError } = rebalanceError
        ? { error: rebalanceError }
        : await upsertEnvelopeAllocation(
          params.supabase,
          other.id,
          periodMonth,
          adjustedAmountCents,
        );
      if (allocationError) {
        notSaved.push(other.name);
        continue;
      }
      updatedPockets.push({
        id: other.id,
        name: other.name,
        percentage: adjustedPct,
      });
    }
  }

  return {
    result: {
      success: true,
      pocket: savedPocket || { id: pocketId, name: nameToUse, percentage },
      updated_pockets: updatedPockets,
      ...(notSaved.length > 0 ? { not_saved: notSaved } : {}),
    },
  };
}
