// Supabase Edge Function: set-budget
// Simple API to set/update daily budget for a user (no AI involved, direct database operation)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders } from "../shared/cors.ts";
import {
  parseSupportedCurrency,
  validateCurrency,
} from "../shared/currency-validator.ts";
import { getCurrencySymbol } from "../shared/currency-symbols.ts";
import {
  detectGptRequest,
  ensureGuestIdentity,
  guestPhoneForConversation,
} from "../shared/gpt-guests.ts";
import {
  assistantClaimMatches,
  resolveBodyNamedCaller,
} from "../shared/body-named-caller.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";

// Types
interface SetBudgetRequest {
  phone?: string; // E.164 format (optional if userId provided)
  userId?: string; // User ID (optional if phone provided)
  amount: number; // Budget amount (in dollars/currency units, not cents)
  date?: string; // ISO date like 2025-01-07; default today (UTC)
  currency?: string; // Optional currency code, default USD
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function errorResponse(message: string, status = 400, details?: unknown) {
  return jsonResponse({ error: message, details }, status);
}

Deno.serve(withEdgeErrorReporting("set-budget", async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return errorResponse("Method not allowed", 405);

  const detection = detectGptRequest(req);
  const conversationId = detection.conversationId ?? null;
  const ephemeralUserId = detection.ephemeralUserId ?? null;

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return errorResponse("Server not configured", 500);
  }

  let payload: SetBudgetRequest;
  try {
    payload = await req.json();
  } catch (e) {
    return errorResponse("Invalid JSON body", 400);
  }

  const {
    phone,
    userId,
    amount,
    date: inputDate,
    currency: inputCurrency,
  } = payload || {};

  // Validate: either phone or userId must be provided unless this is a GPT request
  if (!phone && !userId && !detection.isGpt) {
    return errorResponse("Either 'phone' or 'userId' must be provided", 400);
  }
  if (phone && typeof phone !== "string") {
    return errorResponse("'phone' must be a string", 400);
  }
  if (userId && typeof userId !== "string") {
    return errorResponse("'userId' must be a string", 400);
  }
  if (typeof amount !== "number" || amount <= 0) {
    return errorResponse("'amount' must be a positive number", 400);
  }

  if (detection.isGpt && !inputDate) {
    return errorResponse("'date' is required for GPT requests", 400);
  }
  const date = inputDate ? new Date(inputDate) : new Date();
  if (Number.isNaN(date.getTime())) {
    return errorResponse("Invalid date format", 400);
  }
  const dateStr = date.toISOString().slice(0, 10); // YYYY-MM-DD
  const providedCurrency = validateCurrency(inputCurrency);

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: { headers: { "X-Client-Info": "moneko-set-budget" } },
  });

  // A body userId or phone is never trusted on its own: a signed-in caller
  // acts as themselves, only the internal service may name a user (by id or
  // phone), and an assistant request acts only as its conversation's guest.
  const caller = await resolveBodyNamedCaller(req, supabase, {
    isAssistantRequest: detection.isGpt,
    bodyUserId: userId?.trim() || null,
  });
  if (!caller.ok) return errorResponse(caller.error, caller.status);
  if (
    caller.kind === "assistant" &&
    phone &&
    phone !== guestPhoneForConversation(conversationId ?? "")
  ) {
    return errorResponse("Guest account does not match this conversation", 403);
  }
  const lookupPhone = caller.kind === "internal" ? phone : undefined;

  let identityMeta: Record<string, unknown> = {};
  let resolvedUserId: string | null = caller.userId;
  let contactId: string | null = null;
  let contact: any = null;

  if (caller.kind === "assistant") {
    if (!conversationId) {
      return errorResponse("Unable to resolve session identity", 400);
    }
    try {
      const identity = await ensureGuestIdentity({
        supabase,
        conversationId,
        // Only a currency the request names becomes the guest's own.
        currency: parseSupportedCurrency(inputCurrency),
      });
      if (!assistantClaimMatches(caller.claimedUserId, identity.userId)) {
        return errorResponse(
          "Guest account does not match this conversation",
          403,
        );
      }
      resolvedUserId = identity.userId;
      contactId = identity.contactId;
      identityMeta = {
        conversationId,
        ephemeralUserId,
        guest: {
          contactId: identity.contactId,
          createdUser: identity.createdUser,
          createdContact: identity.createdContact,
        },
      };
    } catch (identityError) {
      console.error("set-budget identity error", identityError);
      await reportEdgeFunctionError({
        functionName: "set-budget",
        error: identityError,
        context: {
          operation: "user_contacts.ensure_guest_identity",
          conversationId,
          ephemeralUserId,
        },
      });
      return errorResponse("Failed to resolve GPT session", 500);
    }
  }

  // Find or create contact - search by phone if provided, otherwise by userId
  let contactErr: any = null;

  if (!contactId && lookupPhone) {
    // Search by phone number (handle duplicates by getting most recent)
    const result = await supabase
      .from("user_contacts")
      .select("id, user_id, preferred_currency")
      .eq("phone_e164", lookupPhone)
      .order("id", { ascending: false })
      .limit(1);
    contact = result.data?.[0] ?? null;
    contactErr = result.error;
    contactId = contact?.id ?? contactId;
    resolvedUserId = resolvedUserId ?? contact?.user_id ?? null;
  } else if (!contactId && resolvedUserId) {
    // Search by user_id (handle duplicates by getting most recent)
    const result = await supabase
      .from("user_contacts")
      .select("id, user_id, preferred_currency, phone_e164")
      .eq("user_id", resolvedUserId)
      .order("id", { ascending: false })
      .limit(1);
    contact = result.data?.[0] ?? null;
    contactErr = result.error;
    contactId = contact?.id ?? contactId;
  }

  if (contactErr) {
    console.error("contact select error", contactErr);
    await reportEdgeFunctionError({
      functionName: "set-budget",
      error: contactErr,
      context: {
        operation: "user_contacts.select",
        hasPhone: Boolean(phone),
        hasUserId: Boolean(resolvedUserId),
        conversationId,
      },
    });
    return errorResponse("Failed to fetch contact", 500);
  }

  // FIX: Prioritize incoming currency over contact's preferred (for per-currency budgets)
  // If we have a contact id from identity but no contact details yet, fetch the row for preferred currency and user link.
  if (!contact && contactId) {
    const { data: contactRow, error: contactFetchErr } = await supabase
      .from("user_contacts")
      .select("id, user_id, preferred_currency, phone_e164")
      .eq("id", contactId)
      .single();
    if (contactFetchErr) {
      // Without the contact the budget would silently fall back to USD.
      await reportEdgeFunctionError({
        functionName: "set-budget",
        error: contactFetchErr,
        code: "CONTACT_READ_FAILED",
        phase: "user_contacts.select_by_id",
        persistence: "not_persisted",
        userId: resolvedUserId,
        context: { operation: "user_contacts.select_by_id", contactId },
      });
      return errorResponse("Failed to fetch contact", 500);
    }
    contact = contactRow;
    resolvedUserId = resolvedUserId ?? contactRow?.user_id ?? null;
  }

  const budgetCurrency =
    providedCurrency ||
    validateCurrency(contact?.preferred_currency as string | null);

  if (!contactId) {
    console.error("set-budget could not resolve contact id", {
      hasPhone: Boolean(phone),
      hasUserId: Boolean(resolvedUserId),
      conversationId,
    });
    await reportEdgeFunctionError({
      functionName: "set-budget",
      error: new Error("Failed to resolve user_contacts contact id"),
      context: {
        operation: "user_contacts.resolve_contact_id",
        hasPhone: Boolean(phone),
        hasUserId: Boolean(resolvedUserId),
        conversationId,
      },
    });
    return errorResponse("Failed to resolve contact", 500);
  }

  if (resolvedUserId) {
    identityMeta.userId = resolvedUserId;
  }

  if (!contactId) {
    // Create new contact using UPSERT to prevent duplicates
    if (lookupPhone) {
      // If phone provided, upsert contact with phone (prevents duplicates on phone_e164)
      const { data: upserted, error: upsertErr } = await supabase
        .from("user_contacts")
        .upsert(
          {
            phone_e164: lookupPhone,
            user_id: resolvedUserId || null,
            preferred_currency: budgetCurrency,
            updated_at: new Date().toISOString(),
          },
          { onConflict: resolvedUserId ? "user_id" : "phone_e164" },
        )
        .select("id")
        .single();
      if (upsertErr) {
        console.error("contact upsert error", upsertErr);
        await reportEdgeFunctionError({
          functionName: "set-budget",
          error: upsertErr,
          context: {
            operation: "user_contacts.upsert_by_phone",
            hasUserId: Boolean(resolvedUserId),
            conversationId,
          },
        });
        return errorResponse("Failed to create contact", 500);
      }
      contactId = upserted.id;
    } else if (resolvedUserId) {
      // If only userId provided, upsert on user_id to prevent duplicate contacts.
      const { data: inserted, error: insertErr } = await supabase
        .from("user_contacts")
        .upsert(
          {
            user_id: resolvedUserId,
            preferred_currency: budgetCurrency,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id" },
        )
        .select("id")
        .single();
      if (insertErr) {
        console.error("contact insert error", insertErr);
        await reportEdgeFunctionError({
          functionName: "set-budget",
          error: insertErr,
          userId: resolvedUserId,
          context: {
            operation: "user_contacts.upsert_by_user_id",
            conversationId,
          },
        });
        return errorResponse("Failed to create contact", 500);
      }
      contactId = inserted.id;
    }
  }

  // Convert amount to cents
  const budgetCents = Math.round(amount * 100);

  // Upsert budget using new multi-currency constraint
  const { error: upsertErr } = await supabase.from("daily_budgets").upsert(
    [
      {
        contact_id: contactId,
        date: dateStr,
        amount_cents: budgetCents,
        currency: budgetCurrency,
        updated_at: new Date().toISOString(),
      },
    ],
    { onConflict: "contact_id,date,currency" }, // Updated: now includes currency
  );

  if (upsertErr) {
    console.error("budget upsert error", upsertErr);
    await reportEdgeFunctionError({
      functionName: "set-budget",
      error: upsertErr,
      code: "DAILY_BUDGET_SAVE_FAILED",
      phase: "daily_budgets.upsert",
      persistence: "not_persisted",
      userId: resolvedUserId,
    });
    return errorResponse("Failed to save budget", 500);
  }

  // Get totals for today - ONLY sum expenses matching the budget currency
  const { data: expenseRows, error: expenseErr } = await supabase
    .from("expenses")
    .select(
      "amount_cents,currency,analytics_is_final,analytics_spending_multiplier",
    )
    .eq("contact_id", contactId)
    .eq("date", dateStr)
    .eq("currency", budgetCurrency)
    .eq("analytics_is_final", true)
    .is("deleted_at", null);
  if (expenseErr) {
    // The budget is saved; only today's spent figure in the reply is missing.
    await reportEdgeFunctionError({
      functionName: "set-budget",
      error: expenseErr,
      severity: "warning",
      code: "BUDGET_SPENDING_READ_FAILED",
      phase: "expenses.select",
      recovery: "degraded",
      persistence: "persisted",
      userId: resolvedUserId,
    });
  }

  const totalSpentCents = (expenseRows || []).reduce(
    (sum, r: any) =>
      sum +
      Math.abs(Number(r.amount_cents || 0)) *
        Number(r.analytics_spending_multiplier || 0),
    0,
  );
  const remainingCents = Math.max(budgetCents - totalSpentCents, 0);

  // Prepare response
  const results = {
    date: dateStr,
    currency: budgetCurrency,
    budget_set: {
      amount_cents: budgetCents,
      date: dateStr,
      currency: budgetCurrency,
    },
    totals: {
      budget_cents: budgetCents,
      spent_cents: totalSpentCents,
      remaining_cents: remainingCents,
      currency: budgetCurrency,
    },
  };

  // Simple text reply
  const sym = getCurrencySymbol(budgetCurrency);
  const toMoney = (cents: number) => (cents / 100).toFixed(2);
  const reply = `Budget set to ${sym}${toMoney(
    budgetCents,
  )}. Today: spent ${sym}${toMoney(totalSpentCents)} / budget ${sym}${toMoney(
    budgetCents,
  )}. Remaining: ${sym}${toMoney(remainingCents)}.`;

  if (detection.isGpt) {
    return new Response(reply, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  return jsonResponse({ ok: true, results, reply, meta: identityMeta });
}));
