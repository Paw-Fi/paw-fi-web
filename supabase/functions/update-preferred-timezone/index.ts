// Supabase Edge Function: update-preferred-timezone
// Update user's preferred timezone in user_contacts (or create contact if missing).
// Accepts IANA timezones (e.g., "Asia/Singapore", "UTC") or UTC offsets (e.g., "UTC+08:00").

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

interface RequestBody {
  phone?: string;
  userId?: string;
  timezone?: string | null; // null clears preference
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

// IANA names, or fixed offsets stored as canonical "UTC±HH:MM".
function normalizeTimezone(input?: string | null): string | null {
  if (input == null) return null; // explicit clear
  const tz = String(input).trim();
  if (!tz) return null;
  const upper = tz.toUpperCase();
  const prefix = upper.slice(0, 3);
  if ((prefix === "UTC" || prefix === "GMT") && upper.length > 3) {
    const sign = upper[3];
    return sign === "+" || sign === "-"
      ? canonicalOffset(sign, upper.slice(4))
      : timeZoneName(tz);
  }
  return timeZoneName(tz);
}

// "UTC+5:30", "UTC+0530", "GMT-3" → "UTC+05:30", "UTC+05:30", "UTC-03:00".
// "+" is ahead of (east of) UTC, the ISO 8601 sign every recurring SQL path
// reads through user_wall_time_v1. At most 14:00; minutes 00–59.
function canonicalOffset(sign: string, digits: string): string | null {
  const parts = digits.split(":");
  const [hours, minutes] = parts.length === 2
    ? parts
    : parts.length === 1 && digits.length <= 2
    ? [digits, "00"]
    : parts.length === 1 && digits.length <= 4
    ? [digits.slice(0, -2), digits.slice(-2)]
    : [];
  if (
    hours === undefined || minutes === undefined ||
    hours.length < 1 || hours.length > 2 || minutes.length !== 2 ||
    ![...hours, ...minutes].every((char) => char >= "0" && char <= "9")
  ) {
    return null;
  }
  const hourValue = Number(hours);
  const minuteValue = Number(minutes);
  const total = hourValue * 60 + minuteValue;
  if (minuteValue > 59 || total > 14 * 60) return null;
  return `UTC${total === 0 ? "+" : sign}${hours.padStart(2, "0")}:${minutes}`;
}

// Any zone name the runtime's IANA database knows, with or without a slash
// ("Asia/Singapore", "Japan", "UTC"). Names of UTC itself ("GMT", "Etc/UTC")
// are stored as "UTC", the value both apps send for a zero offset.
function timeZoneName(tz: string): string | null {
  // A bare offset ("+08:00") is not a zone name, and PostgreSQL would read it
  // with the POSIX sign convention (east as west).
  if (tz.startsWith("+") || tz.startsWith("-")) return null;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: tz })
      .resolvedOptions().timeZone;
    return resolved === "UTC" ? "UTC" : tz;
  } catch {
    return null; // RangeError: not a time zone
  }
}

Deno.serve(withEdgeErrorReporting("update-preferred-timezone", withCors(async (req: Request) => {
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
  const rawTimezone = payload?.timezone;
  const preferredTimezone = normalizeTimezone(rawTimezone ?? undefined);

  if (phone && typeof phone !== "string") {
    return error("'phone' must be a string", 400);
  }
  if (requestedUserId && typeof requestedUserId !== "string") {
    return error("'userId' must be a string", 400);
  }
  if (rawTimezone != null && preferredTimezone == null) {
    return error("Invalid timezone", 400);
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { "X-Client-Info": "moneko-update-preferred-timezone" },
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
      .select("id, user_id, preferred_timezone")
      .eq("phone_e164", effectivePhone)
      .order("id", { ascending: false })
      .limit(1);
    contact = r.data?.[0] ?? null;
    contactErr = r.error;
  } else if (userId) {
    const r = await supabase
      .from("user_contacts")
      .select("id, user_id, preferred_timezone")
      .eq("user_id", userId)
      .order("id", { ascending: false })
      .limit(1);
    contact = r.data?.[0] ?? null;
    contactErr = r.error;
  }

  if (contactErr) {
    console.error("contact select error", contactErr);
    await reportEdgeFunctionError({
      functionName: "update-preferred-timezone",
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
            preferred_timezone: preferredTimezone,
            updated_at: new Date().toISOString(),
          },
          { onConflict: userId ? "user_id" : "phone_e164" },
        )
        .select("id")
        .single();
      if (upsertErr) {
        await reportEdgeFunctionError({
          functionName: "update-preferred-timezone",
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
            preferred_timezone: preferredTimezone,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id" },
        )
        .select("id")
        .single();
      if (insertErr) {
        await reportEdgeFunctionError({
          functionName: "update-preferred-timezone",
          error: insertErr,
          userId,
          context: { operation: "user_contacts.upsert_by_user_id" },
        });
        return error("Failed to create contact", 500, insertErr);
      }
      contactId = inserted.id;
    }
  }

  const updateQuery = supabase
    .from("user_contacts")
    .update({ preferred_timezone: preferredTimezone });
  const { error: updateErr } = userId && !effectivePhone
    ? await updateQuery.eq("user_id", userId)
    : await updateQuery.eq("id", contactId!);
  if (updateErr) {
    await reportEdgeFunctionError({
      functionName: "update-preferred-timezone",
      error: updateErr,
      context: {
        operation: "user_contacts.update_preferred_timezone",
        contactId,
      },
      userId,
    });
    return error("Failed to update contact", 500, updateErr);
  }

  return json({ ok: true, results: { contactId, preferredTimezone } });
})));
