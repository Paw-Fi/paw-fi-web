// Supabase Edge Function: update-preferred-language
// Update user's preferred language code in user_contacts (or create contact if missing)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { normalizePreferredLanguage } from "../shared/currency-helpers.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface RequestBody {
  phone?: string;
  userId?: string;
  language?: string | null; // e.g., "en", "zh"; null clears preference
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function error(message: string, status = 400, details?: unknown) {
  return json({ error: message, details }, status);
}

// Very permissive validator: allow a-z 2-8 chars (e.g., en, zh, pt, es, fr, de)
function normalizeLanguage(input?: string | null): string | null {
  if (input == null) return null; // explicit clear
  return normalizePreferredLanguage(String(input));
}

export const handler = withEdgeErrorReporting<void>("update-preferred-language", withCors(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") return error("Method not allowed", 405);

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    return error("Server not configured", 500);
  }

  let payload: RequestBody;
  try {
    payload = await req.json();
  } catch {
    return error("Invalid JSON body", 400);
  }

  const { phone, userId: requestedUserId } = payload || {};
  const rawLanguage = payload?.language;
  const preferredLanguage = normalizeLanguage(rawLanguage ?? undefined);

  if (phone && typeof phone !== "string") {
    return error("'phone' must be a string", 400);
  }
  if (requestedUserId && typeof requestedUserId !== "string") {
    return error("'userId' must be a string", 400);
  }
  if (rawLanguage != null && preferredLanguage == null) {
    return error("Invalid language", 400);
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { "X-Client-Info": "moneko-update-preferred-language" },
    },
  });

  const authResult = await authenticateUserOrInternalSecret(req, supabase);
  if (!authResult.success) {
    return error(
      authResult.error ?? "Unauthorized",
      authResult.statusCode ?? 401,
    );
  }

  const userId = authResult.isInternalService
    ? requestedUserId
    : authResult.userId;
  const effectivePhone = authResult.isInternalService ? phone : undefined;

  if (!effectivePhone && !userId) {
    return error("Either 'phone' or 'userId' must be provided", 400);
  }

  // find existing contact
  let contact: any = null;
  let contactErr: any = null;
  if (effectivePhone) {
    const r = await supabase
      .from("user_contacts")
      .select("id, user_id, preferred_language")
      .eq("phone_e164", effectivePhone)
      .order("id", { ascending: false })
      .limit(1);
    contact = r.data?.[0] ?? null;
    contactErr = r.error;
  } else if (userId) {
    const r = await supabase
      .from("user_contacts")
      .select("id, user_id, preferred_language")
      .eq("user_id", userId)
      .order("id", { ascending: false })
      .limit(1);
    contact = r.data?.[0] ?? null;
    contactErr = r.error;
  }

  if (contactErr) {
    console.error("contact select error", contactErr);
    await reportEdgeFunctionError({
      functionName: "update-preferred-language",
      error: contactErr,
      context: {
        operation: "user_contacts.select",
        hasPhone: Boolean(effectivePhone),
        hasUserId: Boolean(userId),
      },
    });
    return error("Failed to fetch contact", 500);
  }

  // create if missing
  let contactId: string | null = contact?.id ?? null;
  if (!contactId) {
    if (effectivePhone) {
      const { data: upserted, error: upsertErr } = await supabase
        .from("user_contacts")
        .upsert(
          {
            phone_e164: effectivePhone,
            user_id: userId || null,
            preferred_language: preferredLanguage,
            updated_at: new Date().toISOString(),
          },
          { onConflict: userId ? "user_id" : "phone_e164" },
        )
        .select("id")
        .single();
      if (upsertErr) {
        await reportEdgeFunctionError({
          functionName: "update-preferred-language",
          error: upsertErr,
          context: {
            operation: "user_contacts.upsert_by_phone",
            hasUserId: Boolean(userId),
          },
        });
        return error("Failed to create contact", 500, upsertErr);
      }
      contactId = upserted.id;
    } else if (userId) {
      const { data: inserted, error: insertErr } = await supabase
        .from("user_contacts")
        .upsert(
          {
            user_id: userId,
            preferred_language: preferredLanguage,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id" },
        )
        .select("id")
        .single();
      if (insertErr) {
        await reportEdgeFunctionError({
          functionName: "update-preferred-language",
          error: insertErr,
          userId,
          context: { operation: "user_contacts.upsert_by_user_id" },
        });
        return error("Failed to create contact", 500, insertErr);
      }
      contactId = inserted.id;
    }
  }

  // update preference (allow null to clear)
  const updateQuery = supabase
    .from("user_contacts")
    .update({ preferred_language: preferredLanguage });
  const { error: updateErr } = userId && !effectivePhone
    ? await updateQuery.eq("user_id", userId)
    : await updateQuery.eq("id", contactId!);
  if (updateErr) {
    await reportEdgeFunctionError({
      functionName: "update-preferred-language",
      error: updateErr,
      context: {
        operation: "user_contacts.update_preferred_language",
        contactId,
      },
      userId,
    });
    return error("Failed to update contact", 500, updateErr);
  }

  return json({ ok: true, results: { contactId, preferredLanguage } });
}));
