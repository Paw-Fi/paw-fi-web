// Supabase Edge Function: list-expenses
// Returns recent expenses for a user (optionally filtered by date range)

import { corsHeaders, withCors } from "../shared/cors.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { detectGptRequest, ensureGuestIdentity } from "../shared/gpt-guests.ts";
import {
  assistantClaimMatches,
  resolveBodyNamedCaller,
} from "../shared/body-named-caller.ts";
import {
  normalizeCategoryForStorage,
  sanitizeCategoryName,
} from "../shared/category-colors.ts";
import { validateCurrency } from "../shared/currency-validator.ts";
import { visibleToCallerFilter } from "../shared/transaction-privacy.ts";
import { reportEdgeFunctionError } from "../shared/edge-error-alert.ts";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
function sanitizeUuid(value?: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

interface RequestBody {
  userId?: string;
  limit?: number;
  offset?: number; // NEW: For pagination
  startDate?: string;
  endDate?: string;
  currency?: string;
  householdId?: string; // If provided, fetch space expenses
  isPortfolio?: boolean; // When householdId is provided, indicates whether the space is a portfolio

  // Recurring filters (NEW - for proper data separation)
  includeRecurring?: boolean; // If true, ONLY fetch recurring transactions
  excludeRecurring?: boolean; // If true, EXCLUDE recurring transactions

  // Household filters (NEW - for proper data separation)
  personalOnly?: boolean; // If true, only fetch personal (split_group_id IS NULL)
  householdOnly?: boolean; // If true, only fetch household (split_group_id IS NOT NULL)
}

function uniqueStrings(values: unknown[]): string[] {
  const seen: Record<string, true> = {};
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string" || !v) continue;
    if (seen[v]) continue;
    seen[v] = true;
    out.push(v);
  }
  return out;
}

interface ExpenseRecord {
  id: string;
  user_id: string;
  account_id: string | null;
  amount_cents: number;
  currency: string;
  category: string;
  date: string;
  raw_text: string | null;
  receipt_image_url: string | null;
  created_at: string;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

Deno.serve(withCors(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    if (req.method !== "POST") {
      return new Response(
        JSON.stringify({ error: "Method not allowed. Use POST." }),
        {
          status: 405,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const body = (await req.json()) as RequestBody;

    console.log("[list-expenses] Incoming request body:", body);

    const detection = detectGptRequest(req);

    let userId = sanitizeUuid(body.userId ?? null);

    if (body.userId && !userId) {
      console.warn(
        "[list-expenses] Ignoring invalid userId provided in payload",
        {
          provided: body.userId,
          conversationId: detection.conversationId,
        },
      );
    }

    if (!userId && !detection.isGpt) {
      return new Response(JSON.stringify({ error: "userId is required" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const limit = Math.max(1, Math.min(body.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      await reportEdgeFunctionError({
        functionName: "list-expenses",
        error: new Error("Supabase configuration missing"),
        code: "SERVER_CONFIG_MISSING",
        phase: "configuration",
      });
      return new Response(
        JSON.stringify({ error: "Server configuration error" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
      global: { headers: { "X-Client-Info": "moneko-list-expenses" } },
    });

    // A body userId is never trusted on its own: a signed-in caller reads only
    // their own data, the internal service names its user, and an assistant
    // request reads only its conversation's guest.
    const caller = await resolveBodyNamedCaller(req, supabase, {
      isAssistantRequest: detection.isGpt,
      bodyUserId: userId,
    });
    if (!caller.ok) {
      return new Response(JSON.stringify({ error: caller.error }), {
        status: caller.status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }
    userId = caller.userId;

    if (!userId && detection.isGpt) {
      if (!detection.conversationId) {
        return new Response(
          JSON.stringify({ error: "conversationId required for GPT requests" }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
      try {
        const guestIdentity = await ensureGuestIdentity({
          supabase,
          conversationId: detection.conversationId,
        });
        if (!assistantClaimMatches(caller.claimedUserId, guestIdentity.userId)) {
          return new Response(
            JSON.stringify({
              error: "Guest account does not match this conversation",
            }),
            {
              status: 403,
              headers: { ...corsHeaders, "Content-Type": "application/json" },
            },
          );
        }
        userId = guestIdentity.userId;
        console.log("[list-expenses] Resolved GPT guest identity", {
          conversationId: detection.conversationId,
          userId,
        });
      } catch (guestError) {
        console.error(
          "[list-expenses] Failed to resolve GPT guest identity:",
          guestError,
        );
        await reportEdgeFunctionError({
          functionName: "list-expenses",
          error: guestError,
          code: "GUEST_IDENTITY_FAILED",
          phase: "resolve_guest_identity",
        });
        return new Response(
          JSON.stringify({ error: "Failed to prepare GPT guest user" }),
          {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
    }

    if (!userId) {
      return new Response(JSON.stringify({ error: "Unable to resolve user" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const resolvedMeta: Record<string, unknown> = {};
    if (detection.conversationId) {
      resolvedMeta.conversationId = detection.conversationId;
    }
    if (detection.ephemeralUserId) {
      resolvedMeta.ephemeralUserId = detection.ephemeralUserId;
    }

    const offset = body.offset || 0;

    const safeHouseholdId = sanitizeUuid(body.householdId ?? null);
    if (body.householdId && !safeHouseholdId) {
      return new Response(JSON.stringify({ error: "Invalid householdId" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    // Resolve the user's spaces so we can build safe portfolio/non-portfolio filters.
    // No SQL interpolation; everything is done with `.eq`/`.in`.
    const { data: ownedSpaces, error: ownedSpacesError } = await supabase
      .from("households")
      .select("id, is_portfolio")
      .eq("owner_id", userId);

    const { data: memberRows, error: memberRowsError } = await supabase
      .from("household_members")
      .select("household_id")
      .eq("user_id", userId);

    const memberSpaceIds = uniqueStrings(
      (memberRows || []).map((r: any) => r?.household_id),
    );

    const { data: memberSpaces, error: memberSpacesError } = memberSpaceIds
        .length
      ? await supabase
        .from("households")
        .select("id, is_portfolio")
        .in("id", memberSpaceIds)
      : { data: [], error: null };

    // Without the caller's Spaces the filters below would silently drop
    // portfolio rows, or refuse a Space the caller belongs to as not found.
    const spacesError = ownedSpacesError ?? memberRowsError ??
      memberSpacesError;
    if (spacesError) {
      await reportEdgeFunctionError({
        functionName: "list-expenses",
        error: spacesError,
        code: "SPACE_ACCESS_READ_FAILED",
        phase: "load_spaces",
        retryable: true,
        userId,
      });
      return new Response(
        JSON.stringify({ error: "Failed to fetch expenses" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    const allSpaces = [...(ownedSpaces || []), ...(memberSpaces || [])];
    const portfolioSpaceIds = uniqueStrings(
      allSpaces
        .filter((h: any) => h?.is_portfolio === true)
        .map((h: any) => h?.id),
    );
    const nonPortfolioSpaceIds = uniqueStrings(
      allSpaces
        .filter((h: any) => h?.is_portfolio !== true)
        .map((h: any) => h?.id),
    );

    // A space is read only when the caller owns it or is a member of it.
    if (
      safeHouseholdId &&
      portfolioSpaceIds.indexOf(safeHouseholdId) === -1 &&
      nonPortfolioSpaceIds.indexOf(safeHouseholdId) === -1
    ) {
      return new Response(
        JSON.stringify({ error: "householdId not found" }),
        {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    if (safeHouseholdId && typeof body.isPortfolio === "boolean") {
      const isInPortfolio = portfolioSpaceIds.indexOf(safeHouseholdId) !== -1;
      if (body.isPortfolio === true && !isInPortfolio) {
        return new Response(
          JSON.stringify({ error: "householdId is not a portfolio space" }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
      if (body.isPortfolio === false && isInPortfolio) {
        return new Response(
          JSON.stringify({ error: "householdId is a portfolio space" }),
          {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json" },
          },
        );
      }
    }

    // Start building query
    let query = supabase
      .from("expenses")
      .select(
        "id, type, date, category, raw_text, merchant, merchant_id, merchant_structured_name, amount_cents, currency, receipt_image_url, split_group_id, household_id, account_id, is_recurring, recurrence_rule, attachments, created_at, contact_id, user_id, accounts(name, icon, color), merchants(domain, logo_identifier)",
        { count: "exact" },
      )
      .eq("type", "expense") // CRITICAL: Only fetch expenses (not income)
      .is("deleted_at", null) // Exclude soft-deleted transactions
      .order("date", { ascending: false })
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1); // Pagination support

    // Apply recurring filters (NEW)
    if (body.includeRecurring === true) {
      // ONLY recurring transactions
      query = query.eq("is_recurring", true);
    } else if (body.excludeRecurring === true) {
      // EXCLUDE recurring transactions (for home page)
      query = query.or("is_recurring.is.false,is_recurring.is.null");
    }

    // Apply household filters (NEW)
    // CRITICAL:
    // - Personal view = personal + portfolio
    // - Regular shared space view = space expenses only (non-portfolio)
    if (body.personalOnly === true) {
      // ONLY personal expenses
      query = query.eq("user_id", userId).is("household_id", null);
    } else if (body.householdOnly === true) {
      // ONLY regular (non-portfolio) shared space expenses
      if (nonPortfolioSpaceIds.length) {
        query = query
          .in("household_id", nonPortfolioSpaceIds)
          .or(visibleToCallerFilter(userId));
      } else {
        query = query.eq("id", "00000000-0000-0000-0000-000000000000");
      }
    } else if (safeHouseholdId) {
      // Specific space
      query = query
        .eq("household_id", safeHouseholdId)
        .or(visibleToCallerFilter(userId));
    } else {
      if (body.isPortfolio === true) {
        // Portfolio-only view (still user-scoped)
        query = query.eq("user_id", userId);
        if (portfolioSpaceIds.length) {
          query = query.in("household_id", portfolioSpaceIds);
        } else {
          query = query.eq("id", "00000000-0000-0000-0000-000000000000");
        }
      } else {
        // Default personal view: personal + portfolio
        query = query.eq("user_id", userId);
        if (portfolioSpaceIds.length) {
          query = query.or(
            `household_id.is.null,household_id.in.(${
              portfolioSpaceIds.join(
                ",",
              )
            })`,
          );
        } else {
          query = query.is("household_id", null);
        }
      }
    }

    // Apply date filters if provided
    if (body.startDate) {
      query = query.gte("date", body.startDate);
    }
    if (body.endDate) {
      query = query.lte("date", body.endDate);
    }

    // Apply currency filter if provided
    if (body.currency) {
      query = query.eq("currency", validateCurrency(body.currency));
    }

    const { data: expenses, error, count } = await query;

    if (error) {
      console.error("[list-expenses] Database error:", error);
      await reportEdgeFunctionError({
        functionName: "list-expenses",
        error,
        code: "EXPENSES_READ_FAILED",
        phase: "load_expenses",
        retryable: true,
        userId,
      });
      return new Response(
        JSON.stringify({ error: "Failed to fetch expenses" }),
        {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    }

    console.log(
      `[list-expenses] Fetched ${expenses.length} expenses, total: ${count}`,
    );

    // Transform and normalize data
    // IMPORTANT: Use snake_case keys to match mobile ExpenseEntry.fromJson expectations
    const data = expenses.map((expense) => {
      // Parse recurrence_rule if it's a string (JSONB sometimes comes as string)
      let recurrenceRule = expense.recurrence_rule;
      if (typeof recurrenceRule === "string") {
        try {
          recurrenceRule = JSON.parse(recurrenceRule);
        } catch (e) {
          console.warn("[list-expenses] Failed to parse recurrence_rule:", e);
          recurrenceRule = null;
        }
      }

      // Parse attachments if it's a string
      let attachments = expense.attachments || [];
      if (typeof attachments === "string") {
        try {
          attachments = JSON.parse(attachments);
        } catch (e) {
          console.warn("[list-expenses] Failed to parse attachments:", e);
          attachments = [];
        }
      }

      const accountRow = (expense as any).accounts as {
        name?: string | null;
        icon?: string | null;
        color?: string | null;
      } | null;
      return {
        id: expense.id,
        type: expense.type || "expense",
        date: expense.date,
        category: sanitizeCategoryName(expense.category ?? "") ??
          normalizeCategoryForStorage(expense.category),
        raw_text: expense.raw_text,
        merchant: expense.merchant,
        merchant_id: expense.merchant_id,
        merchant_domain: (expense as any).merchants?.domain ?? null,
        merchant_logo_url: (expense as any).merchants?.logo_identifier ?? null,
        merchant_structured_name: expense.merchant_structured_name,
        amount_cents: expense.amount_cents, // Keep as cents, mobile divides by 100
        currency: validateCurrency(expense.currency || "USD"),
        receipt_image_url: expense.receipt_image_url,
        split_group_id: expense.split_group_id,
        household_id: expense.household_id,
        account_id: expense.account_id,
        account_name: accountRow?.name ?? null,
        account_icon: accountRow?.icon ?? null,
        account_color: accountRow?.color ?? null,
        is_recurring: expense.is_recurring || false,
        recurrence_rule: recurrenceRule,
        attachments: attachments,
        created_at: expense.created_at,
        contact_id: expense.contact_id,
        user_id: expense.user_id,
      };
    });

    return new Response(
      JSON.stringify({
        success: true,
        data,
        resolvedUserId: userId,
        meta: {
          count: data.length, // Items in this response
          total: count || 0, // Total matching items (NEW)
          limit,
          offset: offset, // Current offset (NEW)
          hasMore: offset + data.length < (count || 0), // Has more pages (NEW)
          filters: {
            startDate: body.startDate || null,
            endDate: body.endDate || null,
            currency: body.currency || null,
            includeRecurring: body.includeRecurring || false,
            excludeRecurring: body.excludeRecurring || false,
            personalOnly: body.personalOnly || false,
            householdOnly: body.householdOnly || false,
            householdId: safeHouseholdId,
            isPortfolio: body.isPortfolio || false,
          },
          identity: resolvedMeta,
        },
      }),
      {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  } catch (error) {
    console.error("[list-expenses] Error:", error);
    await reportEdgeFunctionError({
      functionName: "list-expenses",
      error,
      code: "LIST_EXPENSES_FAILED",
      phase: "list_expenses",
    });
    return new Response(
      JSON.stringify({
        success: false,
        error: "Failed to fetch expenses",
        details: error instanceof Error ? error.message : String(error),
      }),
      {
        status: 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      },
    );
  }
}));
