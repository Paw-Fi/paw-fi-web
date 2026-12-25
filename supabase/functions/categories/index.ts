// Supabase Edge Function: categories
// Manage expense categories per contact (add/list) bound to expenses table usage.
// Categories are stored in public.expense_categories and referenced by name in expenses.category.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { getExpenseCategories } from "../shared/category-colors.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(
  withEdgeErrorReporting("categories", withCors(async (req) => {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }
    if (req.method !== "POST")
      return json({ error: "Method not allowed" }, 405);

    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return json({ error: "Server not configured" }, 500);
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false },
      global: { headers: { "X-Client-Info": "moneko-categories" } },
    });

    // The phone number comes from the body and every write uses the service
    // role, so only Moneko's own services may call this. A signed-in user, or
    // anyone with the public key, must not read or write another number's
    // categories. No app or website calls it.
    const auth = await authenticateUserOrInternalSecret(req, supabase);
    if (!auth.success || !auth.isInternalService) {
      return json({ error: "Forbidden" }, 403);
    }

    let payload: any;
    try {
      payload = await req.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }

    const action = String(payload?.action || "").toLowerCase();
    const phone = String(payload?.phone || "").trim();
    const name = typeof payload?.name === "string" ? payload.name.trim() : "";

    if (!phone) return json({ error: "Missing phone" }, 400);
    if (!["add", "list"].includes(action)) {
      return json({ error: "Invalid action" }, 400);
    }

    // Ensure contact (handle duplicates by getting most recent)
    const contactResult = await supabase
      .from("user_contacts")
      .select("id")
      .eq("phone_e164", phone)
      .order("id", { ascending: false })
      .limit(1);
    if (contactResult.error) {
      await reportEdgeFunctionError({
        functionName: "categories",
        error: contactResult.error,
        code: "CONTACT_LOOKUP_FAILED",
        phase: "user_contacts.select_by_phone",
      });
      return json({ error: "Contact lookup failed" }, 500);
    }
    let contactId = contactResult.data?.[0]?.id as string | undefined;
    if (!contactId) {
      // Use UPSERT to prevent duplicates on phone_e164
      const { data: upserted, error: upsertErr } = await supabase
        .from("user_contacts")
        .upsert(
          { phone_e164: phone, updated_at: new Date().toISOString() },
          { onConflict: "phone_e164" },
        )
        .select("id")
        .single();
      if (upsertErr || !upserted?.id) {
        await reportEdgeFunctionError({
          functionName: "categories",
          error: upsertErr ?? new Error("Missing upserted contact id"),
          code: "CONTACT_CREATE_FAILED",
          phase: "user_contacts.upsert_by_phone",
        });
        return json({ error: "Contact create failed" }, 500);
      }
      contactId = upserted.id;
    }

    if (action === "add") {
      if (!name) return json({ error: "Missing name" }, 400);
      // Basic validation: 1-40 chars, letters/numbers/spaces/-/_
      if (!/^[\w\s\-]{1,40}$/.test(name)) {
        return json({ error: "Invalid category name" }, 400);
      }

      const { error: insErr } = await supabase
        .from("expense_categories")
        .insert({ contact_id: contactId, name, is_default: false });
      if (insErr) {
        if (
          String(insErr.message || "")
            .toLowerCase()
            .includes("duplicate")
        ) {
          return json({ ok: true, message: "Category already exists" });
        }
        return json({ error: "Failed to add category" }, 500);
      }
      return json({ ok: true, message: "Category added", name });
    }

    // list
    const { data: custom, error: uErr } = await supabase
      .from("expense_categories")
      .select("name, is_default")
      .eq("contact_id", contactId)
      .order("name", { ascending: true });
    if (uErr) return json({ error: "Failed to fetch categories" }, 500);
    const defaults = getExpenseCategories();
    const defaultKeys = new Set(defaults);

    return json({
      ok: true,
      categories: [
        ...defaults.map((name) => ({ name, is_default: true })),
        ...(custom || []).filter(
          ({ name }) => !defaultKeys.has(name.trim().toLowerCase()),
        ),
      ],
    });
  })),
);
