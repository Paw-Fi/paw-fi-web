// Supabase Edge Function: update-preferred-currency
// Simple API to update preferred currency for a user (direct database operation)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { validateCurrency } from "../shared/currency-validator.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import { supabasePublishableKey, supabaseSecretKey } from "../shared/supabase-keys.ts";

// Types
interface SetBudgetRequest {
  userId?: string; // The signed-in user's own id, if sent
  currency: string; // currency code, default USD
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

Deno.serve(withEdgeErrorReporting("update-preferred-currency", withCors(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return errorResponse("Method not allowed", 405);

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_ANON_KEY = supabasePublishableKey();
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return errorResponse("Server not configured", 500);
  }

  // The caller must be signed in, and the request is locked to that user. A
  // user id or phone number in the body is never trusted.
  const authHeader = req.headers.get("Authorization") ?? "";
  const bearerToken = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : null;
  if (!bearerToken) {
    return errorResponse("Unauthorized", 401);
  }
  if (!SUPABASE_ANON_KEY) {
    return errorResponse("Server not configured", 500);
  }
  const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { "X-Client-Info": "moneko-update-preferred-currency" },
    },
  });
  const { data, error } = await authClient.auth.getUser(bearerToken);
  if (error || !data?.user?.id) {
    return errorResponse("Unauthorized", 401);
  }
  const userId: string = data.user.id;
  recordEdgeErrorAffectedUser(userId);

  let payload: SetBudgetRequest;
  try {
    payload = await req.json();
  } catch (e) {
    return errorResponse("Invalid JSON body", 400);
  }

  const { userId: requestedUserId, currency: inputCurrency } = payload || {};

  if (requestedUserId && requestedUserId !== userId) {
    return errorResponse("Forbidden", 403);
  }

  const providedCurrency = validateCurrency(inputCurrency);

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { "X-Client-Info": "moneko-update-preferred-currency" },
    },
  });

  // Find or create the user's contact (handle duplicates by getting most recent)
  const result = await supabase
    .from("user_contacts")
    .select("id, user_id, preferred_currency, phone_e164")
    .eq("user_id", userId)
    .order("id", { ascending: false })
    .limit(1);
  const contact: any = result.data?.[0] ?? null;
  const contactErr: any = result.error;

  let contactId: string | null = contact?.id ?? null;
  if (contactErr) {
    console.error("contact select error", contactErr);
    await reportEdgeFunctionError({
      functionName: "update-preferred-currency",
      error: contactErr,
      userId,
      context: { operation: "user_contacts.select" },
    });
    return errorResponse("Failed to fetch contact", 500);
  }

  if (!contactId) {
    // Upsert on user_id to prevent duplicate contacts.
    const { data: inserted, error: insertErr } = await supabase
      .from("user_contacts")
      .upsert(
        {
          user_id: userId,
          preferred_currency: providedCurrency,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id" },
      )
      .select("id")
      .single();
    if (insertErr) {
      console.error("contact insert error", insertErr);
      await reportEdgeFunctionError({
        functionName: "update-preferred-currency",
        error: insertErr,
        userId,
        context: { operation: "user_contacts.upsert_by_user_id" },
      });
      return errorResponse("Failed to create contact", 500);
    }
    contactId = inserted.id;
  }

  const updatedAt = new Date().toISOString();
  const { error: updateErr } = await supabase
    .from("user_contacts")
    .update({ preferred_currency: providedCurrency, updated_at: updatedAt })
    .eq("id", contactId);

  if (updateErr) {
    console.error("contact update error", updateErr);
    await reportEdgeFunctionError({
      functionName: "update-preferred-currency",
      error: updateErr,
      userId,
      context: {
        operation: "user_contacts.update_preferred_currency",
        contactId,
      },
    });
    return errorResponse("Failed to update contact", 500);
  }

  const syncUserId = userId || contact?.user_id || null;
  if (syncUserId) {
    const { error: syncErr } = await supabase
      .from("user_contacts")
      .update({ preferred_currency: providedCurrency, updated_at: updatedAt })
      .eq("user_id", syncUserId);

    if (syncErr) {
      console.error("contact currency sync error", syncErr);
      await reportEdgeFunctionError({
        functionName: "update-preferred-currency",
        error: syncErr,
        userId: syncUserId,
        context: {
          operation: "user_contacts.sync_preferred_currency_by_user",
        },
      });
      return errorResponse("Failed to sync contact currency", 500);
    }
  }

  const results = {
    contactId,
    preferredCurrency: providedCurrency,
  };

  return jsonResponse({ ok: true, results });
})));
