// "Unsubscribe" in the yearly email. No sign-in: the random token of that email
// is all it takes, and it reveals nothing. Mail apps send a POST to the address
// in the List-Unsubscribe header (RFC 8058); the page on moneko.io does the
// same. Opening the address in a browser leads to that page.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders, withCors } from "../shared/cors.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { isUuid } from "../shared/edge-error-request-scope.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";
import { yearReviewUnsubscribePage } from "../shared/year-review/links.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: corsHeaders });

const handleRequest = withEdgeErrorReporting(
  "year-review-unsubscribe",
  async (req: Request) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
    const token = new URL(req.url).searchParams.get("token");
    if (!isUuid(token)) return json({ success: false, code: "VALIDATION_ERROR" }, 400);
    // Link checkers open every address in an email, so this alone changes nothing.
    if (req.method === "GET") return Response.redirect(yearReviewUnsubscribePage(token), 303);
    if (req.method !== "POST") return json({ success: false, code: "METHOD_NOT_ALLOWED" }, 405);

    const db = createClient(Deno.env.get("SUPABASE_URL")!, supabaseSecretKey()!, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data, error } = await db.rpc("year_review_unsubscribe_v1", { p_token: token });
    if (error) throw error;
    return data ? json({ success: true }) : json({ success: false, code: "NOT_FOUND" }, 404);
  },
);

if (import.meta.main) Deno.serve(withCors((req) => handleRequest(req, undefined)));
