import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

import { corsHeaders } from "../shared/cors.ts";
import { authenticateUser } from "../shared/auth.ts";
import {
  createOrUpdateBudget,
  getBudgetStatusDirect,
  type SupabaseClient as BudgetSupabaseClient,
} from "../shared/budgets-helpers.ts";
import {
  amountPrecisionIssue,
  currencyMinorUnits,
} from "../shared/currency-precision.ts";
import { getCurrencySymbol } from "../shared/currency-symbols.ts";
import { VALID_CURRENCIES } from "../shared/currency-validator.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { findImportCurrency } from "../shared/user-preferred-currency.ts";
import {
  makeBudgetConfirmation,
  readBudgetConfirmation,
  type SiriBudgetTarget,
} from "./budget-confirmation.ts";
import {
  resolveSiriRequest,
  type SiriAssistantRequest,
  type SiriPeriod,
  SiriResolutionError,
} from "./request-resolution.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type SiriAssistantAction =
  | "budget.set_total"
  | "budget.status"
  | "spend.total"
  | "spend.analysis";

interface SiriAssistantRequestBody extends SiriAssistantRequest {
  resolvedPeriod?: SiriPeriod;
}

interface ResolvedScope {
  householdId: string | null;
  isPortfolio: boolean;
  displayName: string;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function errorResponse(message: string, status = 400, details?: unknown) {
  return jsonResponse({ success: false, error: message, details }, status);
}

function currencyCode(value: unknown): string | null {
  if (value == null) return null;
  if (
    typeof value !== "string" ||
    !VALID_CURRENCIES.includes(value.trim().toUpperCase())
  ) {
    throw new SiriResolutionError("Provide a supported ISO currency code.");
  }
  return value.trim().toUpperCase();
}

function sanitizeUuid(value?: string | null): string | null {
  if (value == null) return null;
  if (typeof value !== "string") {
    throw new SiriResolutionError("Invalid destination Space.");
  }
  const trimmed = value.trim();
  if (!UUID_REGEX.test(trimmed)) {
    throw new SiriResolutionError("Invalid destination Space.");
  }
  return trimmed;
}

function formatMoney(amountCents: number, currency: string): string {
  const symbol = getCurrencySymbol(currency) || currency.toUpperCase();
  if (!Number.isSafeInteger(amountCents)) {
    throw new Error("Amount exceeds supported precision.");
  }
  const absolute = BigInt(Math.abs(amountCents));
  // Yen and other currencies without decimals: "1500", not "1500.00".
  const minor = absolute % 100n === 0n && currencyMinorUnits(currency) === 0
    ? ""
    : `.${String(absolute % 100n).padStart(2, "0")}`;
  return `${symbol}${amountCents < 0 ? "-" : ""}${absolute / 100n}${minor}`;
}

function titleCaseCategory(value: string): string {
  return value
    .replace(/[_-]+/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

async function loadUserContext(supabase: BudgetSupabaseClient, userId: string) {
  const { data, error } = await supabase
    .from("user_contacts")
    .select(
      "id, preferred_currency, preferred_timezone, preferred_language, financial_month_start_day",
    )
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  // Reported once, by the request handler.
  if (error) {
    throw new Error(`Failed to load user context: ${error.message}`);
  }

  return {
    contactId: (data?.id as string | undefined) ?? null,
    preferredCurrency: currencyCode(
      data?.preferred_currency as string | undefined,
    ),
    timezone: typeof data?.preferred_timezone === "string"
      ? data.preferred_timezone
      : null,
    language: typeof data?.preferred_language === "string"
      ? data.preferred_language
      : "en",
    financialStartDay: typeof data?.financial_month_start_day === "number"
      ? data.financial_month_start_day
      : 1,
  };
}

async function resolveScope(
  supabase: BudgetSupabaseClient,
  userId: string,
  requestedHouseholdId?: string,
): Promise<ResolvedScope> {
  const householdId = sanitizeUuid(requestedHouseholdId);
  if (!householdId) {
    return {
      householdId: null,
      isPortfolio: false,
      displayName: "your personal account",
    };
  }

  const { data: household, error: householdError } = await supabase
    .from("households")
    .select("id, name, owner_id, is_portfolio")
    .eq("id", householdId)
    .maybeSingle();

  if (householdError) {
    throw new Error(`Failed to resolve space: ${householdError.message}`);
  }

  if (!household) {
    throw new Error("The requested space no longer exists.");
  }

  if (household.owner_id !== userId) {
    const { data: membership, error: membershipError } = await supabase
      .from("household_members")
      .select("id")
      .eq("household_id", householdId)
      .eq("user_id", userId)
      .maybeSingle();

    if (membershipError) {
      throw new Error(
        `Failed to verify space access: ${membershipError.message}`,
      );
    }

    if (!membership) {
      throw new Error("You do not have access to that space.");
    }
  }

  const displayName = typeof household.name === "string"
    ? household.name
    : "that space";

  return {
    householdId,
    isPortfolio: household.is_portfolio === true,
    displayName,
  };
}

interface SpendingCategory {
  currency: string;
  category: string;
  transactionCount: number;
  spendingCents: bigint;
  cycleCents: bigint;
}

function safeCents(value: bigint): number {
  const cents = Number(value);
  if (!Number.isSafeInteger(cents)) {
    throw new Error("Spending total exceeds supported precision.");
  }
  return cents;
}

async function spendingSnapshot(
  supabase: BudgetSupabaseClient,
  userId: string,
  scope: ResolvedScope,
  period: SiriPeriod,
  currency: string | null,
  includeBudget: boolean,
): Promise<SpendingCategory[]> {
  const { data, error } = await supabase.rpc("siri_spending_snapshot_v1", {
    p_actor: userId,
    p_space: scope.householdId,
    p_start: period.startDate,
    p_end: period.endDate,
    p_budget_end: includeBudget ? period.budgetEndDate : null,
    p_currency: currency,
  });
  if (!error && data === null) {
    throw new Error("You do not have access to that space.");
  }
  if (error || !Array.isArray(data)) {
    throw new Error("Unable to load complete spending data.");
  }
  return data.map((row) => {
    const code = currencyCode(row.currency);
    if (
      !code || row.valid !== true ||
      typeof row.category !== "string" ||
      typeof row.spending_cents !== "string" ||
      typeof row.cycle_cents !== "string" ||
      !Number.isSafeInteger(row.transaction_count) || row.transaction_count < 0
    ) {
      throw new Error("Invalid spending data.");
    }
    return {
      currency: code,
      category: row.category,
      transactionCount: row.transaction_count,
      spendingCents: BigInt(row.spending_cents),
      cycleCents: BigInt(row.cycle_cents),
    };
  });
}

function budgetReadOptions(
  period: SiriPeriod,
  rows: SpendingCategory[],
  currency: string,
) {
  const next = new Date(`${period.budgetEndDate}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const byCategory: Record<string, number> = Object.create(null);
  let total = 0n;
  for (const row of rows) {
    if (row.currency !== currency) continue;
    total += row.cycleCents;
    byCategory[row.category] = safeCents(row.cycleCents);
  }
  return {
    monthStartStr: period.budgetPeriod!,
    nextMonthStr: next.toISOString().slice(0, 10),
    spending: { totalCents: safeCents(total), byCategory },
  };
}

function requestedCurrency(body: SiriAssistantRequest) {
  // Unversioned spending reads without a currency are in USD. Untargeted v2
  // spending can describe multiple currencies. A budget without one is in the
  // user's own currency (budgetCurrency).
  return currencyCode(body.currency) ??
    (body.resolutionVersion == null && !body.action?.startsWith("budget.")
      ? "USD"
      : null);
}

/**
 * The currency said for a budget, else the user's own, as in other entries.
 * Null when there is none: Siri then asks, and never uses a default.
 */
async function budgetCurrency(
  supabase: BudgetSupabaseClient,
  userId: string,
  requested: string | null,
  preferredCurrency: string | null,
): Promise<string | null> {
  return await findImportCurrency({
    supabase,
    userId,
    chosenCurrency: requested,
  }) ?? preferredCurrency;
}

function budgetAmountCents(amount: unknown, currency: string) {
  if (
    typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 ||
    !Number.isSafeInteger(Math.round(amount * 100)) ||
    Math.round(amount * 100) <= 0 ||
    amountPrecisionIssue(amount, currency)
  ) {
    throw new SiriResolutionError(
      "Provide a positive budget amount that can be recorded exactly in that currency.",
    );
  }
  return Math.round(amount * 100);
}

async function buildBudgetStatusResponse(
  supabase: BudgetSupabaseClient,
  userId: string,
  scope: ResolvedScope,
  currency: string,
  contactId: string | null,
  body: SiriAssistantRequestBody,
) {
  const period = body.resolvedPeriod!;
  const periodMonth = period.budgetPeriod!;
  const rows = await spendingSnapshot(
    supabase,
    userId,
    scope,
    period,
    currency,
    true,
  );
  const budgetStatus = await getBudgetStatusDirect(
    supabase,
    userId,
    scope.householdId,
    periodMonth,
    currency,
    scope.isPortfolio,
    contactId ?? undefined,
    budgetReadOptions(period, rows, currency),
  );

  if ((budgetStatus as { error?: { message?: string } }).error) {
    throw new Error(
      (budgetStatus as { error?: { message?: string } }).error?.message ||
        "Failed to fetch budget status.",
    );
  }

  if (!budgetStatus.budget) {
    return {
      success: true,
      data: {
        speech:
          `You do not have a ${currency} budget set for ${scope.displayName} ${
            body.resolvedPeriod!.label
          }.`,
        shouldOpenApp: false,
      },
    };
  }

  const totals = budgetStatus.totals;
  const remaining = formatMoney(totals.remaining_cents, currency);
  const budget = formatMoney(totals.budget_cents, currency);
  const spent = formatMoney(totals.spent_cents, currency);
  const leadEnvelope = (budgetStatus.envelopes || [])
    .slice()
    .sort((left: any, right: any) => right.spent_cents - left.spent_cents)[0];

  let speech = `For ${scope.displayName} ${
    body.resolvedPeriod!.label
  }, you have ${remaining} left out of ${budget}. You have spent ${spent}.`;
  if (leadEnvelope?.name) {
    speech += ` ${leadEnvelope.name} is your biggest pocket right now.`;
  }

  return {
    success: true,
    data: {
      speech,
      shouldOpenApp: false,
      totals,
      budgetId: budgetStatus.budget.id,
    },
  };
}

async function buildSpendTotalResponse(
  supabase: BudgetSupabaseClient,
  userId: string,
  scope: ResolvedScope,
  preferredCurrency: string | null,
  body: SiriAssistantRequestBody,
) {
  const normalizedCurrency = requestedCurrency(body);
  const period = body.resolvedPeriod!;
  const snapshot = await spendingSnapshot(
    supabase,
    userId,
    scope,
    period,
    normalizedCurrency,
    body.action === "spend.analysis",
  );
  const rows = snapshot.filter((row) => row.transactionCount > 0);
  if (rows.length === 0) {
    return {
      response: {
        success: true,
        data: {
          speech:
            `I could not find any expenses for ${scope.displayName} ${period.label}.`,
          shouldOpenApp: false,
        },
      },
    };
  }

  const currencies = Array.from(new Set(rows.map((row) => row.currency)));
  if (!normalizedCurrency && currencies.length > 1) {
    const fallbackCurrency =
      preferredCurrency && currencies.includes(preferredCurrency)
        ? preferredCurrency
        : currencies[0];

    return {
      response: {
        success: true,
        data: {
          speech:
            `You spent in ${currencies.length} currencies for ${scope.displayName} ${period.label}. Open Moneko for the full breakdown, or ask again in ${fallbackCurrency}.`,
          shouldOpenApp: false,
        },
      },
    };
  }

  const currency = normalizedCurrency || currencies[0];
  const totalCents = safeCents(
    rows.reduce((sum, row) => sum + row.spendingCents, 0n),
  );
  const transactionCount = rows.reduce(
    (sum, row) => sum + row.transactionCount,
    0,
  );
  const categories = rows.map((row) => {
    const amountCents = safeCents(row.spendingCents);
    return {
      category: row.category,
      amountCents,
      share: totalCents > 0 ? amountCents / totalCents : 0,
    };
  }).sort((left, right) => right.amountCents - left.amountCents);
  const topCategory = categories[0];
  let speech = `${period.label} you spent ${
    formatMoney(
      totalCents,
      currency,
    )
  } across ${transactionCount} expense${
    transactionCount == 1 ? "" : "s"
  } in ${scope.displayName}.`;
  if (topCategory) {
    speech += ` ${
      titleCaseCategory(topCategory.category)
    } was your top category.`;
  }

  return {
    snapshot,
    total: { currency, totalCents, categories },
    response: {
      success: true,
      data: {
        speech,
        shouldOpenApp: false,
        totalCents,
        currency,
        transactionCount,
        categories,
      },
    },
  };
}

async function buildSpendAnalysisResponse(
  supabase: BudgetSupabaseClient,
  userId: string,
  scope: ResolvedScope,
  preferredCurrency: string | null,
  contactId: string | null,
  body: SiriAssistantRequestBody,
) {
  const { total, response, snapshot } = await buildSpendTotalResponse(
    supabase,
    userId,
    scope,
    preferredCurrency,
    body,
  );
  if (!total || !snapshot) {
    return {
      success: true,
      data: { speech: response.data.speech, shouldOpenApp: true },
    };
  }

  const period = body.resolvedPeriod!;
  const categories = total.categories.slice(0, 3);

  let budgetMessage = "";
  const budgetStatus = period.budgetPeriod
    ? await getBudgetStatusDirect(
      supabase,
      userId,
      scope.householdId,
      period.budgetPeriod,
      total.currency,
      scope.isPortfolio,
      contactId ?? undefined,
      budgetReadOptions(period, snapshot, total.currency),
    )
    : {};
  const analysisBudget = budgetStatus as {
    budget?: { id: string } | null;
    totals?: { remaining_cents: number };
  };
  if (analysisBudget.budget && analysisBudget.totals) {
    const remaining = formatMoney(
      analysisBudget.totals.remaining_cents,
      total.currency,
    );
    budgetMessage = ` You have ${remaining} left in budget.`;
  }

  const categoryMessage = categories
    .map(
      (entry) =>
        `${titleCaseCategory(entry.category)} at ${
          Math.round(
            entry.share * 100,
          )
        }%`,
    )
    .join(", ");

  let speech = `${period.label[0].toUpperCase()}${
    period.label.slice(
      1,
    )
  } you spent ${
    formatMoney(
      total.totalCents,
      total.currency,
    )
  } in ${scope.displayName}.`;
  if (categoryMessage) {
    speech += ` Your top categories were ${categoryMessage}.`;
  }
  speech += budgetMessage;

  return {
    success: true,
    data: {
      speech,
      shouldOpenApp: true,
      currency: total.currency,
      totalCents: total.totalCents,
    },
  };
}

Deno.serve(withEdgeErrorReporting("siri-assistant", async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return errorResponse("Method not allowed", 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = supabaseSecretKey();
  if (!supabaseUrl || !serviceRoleKey) {
    return errorResponse("Server not configured", 500);
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: { headers: { "X-Client-Info": "moneko-siri-assistant" } },
  });
  const budgetSupabase = supabase as unknown as BudgetSupabaseClient;

  const authResult = await authenticateUser(req, supabase);
  if (!authResult.success || !authResult.userId) {
    return errorResponse(
      authResult.error || "Unauthorized",
      authResult.statusCode || 401,
    );
  }

  let body: SiriAssistantRequestBody;
  try {
    body = await req.json();
  } catch {
    return errorResponse("Invalid JSON body", 400);
  }

  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    typeof body.action !== "string"
  ) {
    return errorResponse("Invalid Siri request", 400);
  }
  const versioned = body.action.startsWith("v2.");
  const action = versioned ? body.action.slice(3) : body.action;
  const actions: SiriAssistantAction[] = [
    "budget.set_total",
    "budget.status",
    "spend.total",
    "spend.analysis",
  ];
  if (
    !actions.includes(action as SiriAssistantAction) ||
    (versioned && body.resolutionVersion !== 1) ||
    (!versioned && body.resolutionVersion != null)
  ) {
    return errorResponse("Unsupported Siri assistant contract", 400);
  }
  body = { ...body, action };

  try {
    const userId = authResult.userId;
    if (
      !versioned &&
      [body.periodText, body.scopeText, body.answers, body.deviceTimeZone]
        .some((value) => value != null)
    ) {
      throw new SiriResolutionError(
        "Use the versioned Siri contract for unstructured requests.",
      );
    }
    let target: SiriBudgetTarget | undefined;
    if (body.budgetConfirmation != null) {
      if (
        !versioned || action !== "budget.set_total" ||
        [
          body.householdId,
          body.scopeText,
          body.periodText,
          body.amount,
          body.currency,
          body.answers,
        ]
          .some((value) => value != null)
      ) {
        throw new SiriResolutionError("Invalid budget confirmation.");
      }
      target = await readBudgetConfirmation(
        body.budgetConfirmation,
        userId,
        serviceRoleKey,
      );
    }
    if (
      versioned &&
      [body.startDate, body.endDate, body.periodMonth, body.periodLabel].some(
        (value) => value != null,
      )
    ) {
      throw new SiriResolutionError(
        "Use the original period text with this Siri contract.",
      );
    }
    const explicitCurrency = requestedCurrency(body);
    sanitizeUuid(body.householdId);
    const profile = target
      ? null
      : await loadUserContext(budgetSupabase, userId);
    const contactId = profile?.contactId ?? null;
    const preferredCurrency = profile?.preferredCurrency ?? null;
    const isBudget = action.startsWith("budget.");
    const ownCurrency = profile && isBudget
      ? await budgetCurrency(
        budgetSupabase,
        userId,
        explicitCurrency,
        preferredCurrency,
      )
      : null;
    const resolved = profile
      ? await resolveSiriRequest({
        body,
        profile,
        supabase,
        userId,
        needsCurrency: isBudget && !ownCurrency,
      })
      : target!;
    if ("clarification" in resolved && resolved.clarification) {
      if (!versioned) {
        return errorResponse(resolved.clarification.question, 422);
      }
      return jsonResponse({
        success: true,
        data: {
          resolutionVersion: 1,
          status: "needs_clarification",
          field: resolved.clarification.field,
          question: resolved.clarification.question,
        },
      });
    }
    if (!resolved.period) throw new Error("Missing resolved period.");
    const period = resolved.period;
    body.resolvedPeriod = period;
    const scope = await resolveScope(
      budgetSupabase,
      userId,
      resolved.spaceId === "personal" ? undefined : resolved.spaceId,
    );
    const respond = (payload: { success: boolean; data: object }) =>
      jsonResponse({
        ...payload,
        data: {
          ...payload.data,
          resolutionVersion: 1,
          status: "complete",
          startDate: period.startDate,
          endDate: period.endDate,
        },
      });

    switch (action) {
      case "budget.set_total": {
        const currency = currencyCode(resolved.currency) ?? ownCurrency!;
        const amountCents = target?.amountCents ??
          budgetAmountCents(body.amount, currency);
        const periodMonth = period.budgetPeriod!;
        if (
          !target && versioned && "usesInterpretation" in resolved &&
          resolved.usesInterpretation
        ) {
          const confirmation = await makeBudgetConfirmation({
            actor: userId,
            spaceId: resolved.spaceId,
            period,
            currency,
            amountCents,
          }, serviceRoleKey);
          return jsonResponse({
            success: true,
            data: {
              resolutionVersion: 1,
              status: "needs_confirmation",
              question:
                `Set the ${currency} budget for ${scope.displayName} to ${
                  formatMoney(
                    amountCents,
                    currency,
                  )
                } for ${period.label}?`,
              budgetConfirmation: confirmation,
            },
          });
        }
        const budgetResponse = await createOrUpdateBudget(
          budgetSupabase,
          userId,
          scope.householdId,
          periodMonth,
          currency,
          amountCents,
          scope.isPortfolio,
          periodMonth,
        );

        if (budgetResponse.error || !budgetResponse.data?.id) {
          const cause = budgetResponse.error as { message?: unknown } | null;
          throw new Error(
            `Failed to save budget: ${
              typeof cause?.message === "string"
                ? cause.message
                : cause
                ? String(cause)
                : "no budget row returned"
            }`,
          );
        }

        return respond({
          success: true,
          data: {
            speech: `Set the ${currency} budget for ${scope.displayName} to ${
              formatMoney(
                amountCents,
                currency,
              )
            } for ${period.label}.`,
            shouldOpenApp: false,
            budgetId: budgetResponse.data.id,
          },
        });
      }
      case "budget.status":
        return respond(
          await buildBudgetStatusResponse(
            budgetSupabase,
            authResult.userId,
            scope,
            currencyCode(resolved.currency) ?? ownCurrency!,
            contactId,
            body,
          ),
        );
      case "spend.total":
        return respond(
          (await buildSpendTotalResponse(
            budgetSupabase,
            authResult.userId,
            scope,
            preferredCurrency,
            body,
          )).response,
        );
      case "spend.analysis":
        return respond(
          await buildSpendAnalysisResponse(
            budgetSupabase,
            authResult.userId,
            scope,
            preferredCurrency,
            contactId,
            body,
          ),
        );
      default:
        return errorResponse("Unsupported Siri assistant action", 400);
    }
  } catch (error) {
    console.error(
      "[siri-assistant] request failed",
      error instanceof SiriResolutionError
        ? "invalid_resolution"
        : "request_failed",
    );
    let safeMessage = "I could not complete that Siri request right now.";
    let status = 500;

    if (error instanceof SiriResolutionError) {
      safeMessage = error.message;
      status = 422;
    } else if (error instanceof Error) {
      if (error.message == "You do not have access to that space.") {
        safeMessage = error.message;
        status = 403;
      } else if (error.message == "The requested space no longer exists.") {
        safeMessage = error.message;
        status = 404;
      }
    }
    if (status === 500) {
      await reportEdgeFunctionError({
        functionName: "siri-assistant",
        error,
        code: "SIRI_REQUEST_FAILED",
        phase: action,
        persistence: action === "budget.set_total" ? "unknown" : undefined,
        userId: authResult.userId,
      });
    }

    return errorResponse(safeMessage, status);
  }
}));
