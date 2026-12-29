import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { getCorsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import {
  buildEmailImportReviewItem,
  buildEmailImportReviewSource,
  emailImportDestinationAction,
  emailImportReviewAccess,
  isEmailImportDestinationAvailable,
  isValidReviewToken,
} from "../shared/email-import-review.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const url = Deno.env.get("SUPABASE_URL") || "";
const serviceKey = supabaseSecretKey() || "";
const MAX_REQUEST_BYTES = 4 * 1024;

serve(withEdgeErrorReporting("email-import-review-inspect", async (request) => {
  const headers = {
    ...getCorsHeaders(request.headers.get("origin") || ""),
    "Content-Type": "application/json",
    "Referrer-Policy": "no-referrer",
  };
  if (request.method === "OPTIONS") return new Response("", { headers });
  if (
    request.method !== "POST" ||
    !request.headers.get("content-type")?.includes("application/json")
  ) {
    return invalidResponse(headers, 405);
  }
  try {
    const body = await readBoundedJson(request, MAX_REQUEST_BYTES);
    if (
      !body ||
      !isUuid(body?.reviewId) ||
      (body.token != null && !isValidReviewToken(body.token))
    ) {
      return invalidResponse(headers);
    }
    const supabase = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const access = await emailImportReviewAccess(request, supabase, body.token);
    if (!access) return invalidResponse(headers, 401);
    const { error: cleanupError } = await supabase.rpc(
      "expire_email_import_review_evidence",
    );
    if (cleanupError) throw cleanupError;
    const { data: review, error: reviewError } = await supabase
      .from("email_import_reviews")
      .select(
        "id, email_import_event_id, user_id, status, version, expires_at, completed_at, declined_at, last_error",
      )
      .eq("id", body.reviewId)
      .eq(...access)
      .maybeSingle();
    if (reviewError) throw reviewError;
    if (!review) return invalidResponse(headers);
    // The stored owner of the review.
    recordEdgeErrorAffectedUser(review.user_id);
    if (
      new Date(review.expires_at).getTime() <= Date.now() &&
      review.status === "pending"
    ) {
      await supabase
        .from("email_import_reviews")
        .update({ status: "expired", updated_at: new Date().toISOString() })
        .eq("id", review.id)
        .eq("status", "pending");
      return new Response(
        JSON.stringify({ status: "expired", expiresAt: review.expires_at }),
        { headers },
      );
    }
    const [
      { data: items, error: itemsError },
      { data: event, error: eventError },
    ] = await Promise.all([
      supabase
        .from("email_import_review_items")
        .select(
          "id, candidate, issues, options, selected_option_ids, resolved_transaction, save_status, save_result",
        )
        .eq("review_id", review.id)
        .order("source_index"),
      supabase
        .from("email_import_events")
        .select("sender_email, created_at, result")
        .eq("id", review.email_import_event_id)
        .maybeSingle(),
    ]);
    if (itemsError) throw itemsError;
    if (eventError) throw eventError;
    // A pending review whose Space the user has left asks where to save its
    // unsaved items. Items already saved stay where they are.
    const householdId = event?.result?.importContext?.householdId;
    const hasUnsavedItem = (items ?? []).some(
      (item: { save_status?: unknown }) =>
        !["saved", "duplicate", "declined", "failed"].includes(
          String(item.save_status ?? "pending"),
        ),
    );
    const destinationAction =
      review.status === "pending" &&
      hasUnsavedItem &&
      !(await isEmailImportDestinationAvailable({
        supabase,
        userId: review.user_id,
        householdId: isUuid(householdId) ? householdId : null,
      }))
        ? await emailImportDestinationAction({
            supabase,
            userId: review.user_id,
          })
        : {};
    return new Response(
      JSON.stringify({
        status: review.status,
        version: review.version,
        expiresAt: review.expires_at,
        source: buildEmailImportReviewSource(event),
        items: (items ?? []).map((item: Record<string, unknown>) =>
          buildEmailImportReviewItem(item),
        ),
        ...destinationAction,
      }),
      { headers },
    );
  } catch (error) {
    // A server failure is not an invalid link: the reviewer can try again.
    await reportEdgeFunctionError({
      functionName: "email-import-review-inspect",
      error,
      code: "EMAIL_IMPORT_REVIEW_INSPECT_FAILED",
      phase: "inspect",
      retryable: true,
    });
    return new Response(JSON.stringify({ status: "retryable_failure" }), {
      status: 503,
      headers,
    });
  }
}));

function invalidResponse(headers: Record<string, string>, status = 404) {
  return new Response(JSON.stringify({ status: "invalid" }), {
    status,
    headers,
  });
}

function isUuid(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}

async function readBoundedJson(
  request: Request,
  maxBytes: number,
): Promise<Record<string, any> | null> {
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > maxBytes) return null;
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > maxBytes) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch (_) {
    return null;
  }
}
