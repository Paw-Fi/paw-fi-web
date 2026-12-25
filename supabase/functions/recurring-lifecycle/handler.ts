import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { authenticateUserOrInternalSecret } from "../shared/auth.ts";
import { corsHeaders, withCors } from "../shared/cors.ts";
import {
  recurringLifecycleActor,
  recurringLifecycleRequest,
} from "../shared/recurring-lifecycle-request.ts";
import { recurringOccurrenceDatabaseFailure } from "../shared/recurring-occurrence-errors.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { recurringFailureResponse } from "../shared/recurring-failure-reporting.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const FUNCTION_NAME = "recurring-lifecycle";

// Stop, replace and reminder completion commands for recurring series. The
// database functions authorize the actor and own idempotency.
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: corsHeaders });

const handleRequest = withEdgeErrorReporting(
  FUNCTION_NAME,
  async (req: Request) => {
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }
    if (req.method !== "POST") {
      return json({ success: false, code: "METHOD_NOT_ALLOWED" }, 405);
    }
    const url = Deno.env.get("SUPABASE_URL");
    const key = supabaseSecretKey();
    if (!url || !key)
      return json({ success: false, code: "SERVER_ERROR" }, 503);
    const db = createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const auth = await authenticateUserOrInternalSecret(req, db);
    const input = await req.json().catch(() => null);
    // The internal key (chat bots) may only stop a series for its user.
    const actor = recurringLifecycleActor(auth, input);
    if (!actor) {
      return json({ success: false, code: "UNAUTHORIZED" }, 401);
    }
    const operation = recurringLifecycleRequest(input, actor);
    if (!operation) {
      return json({ success: false, code: "VALIDATION_ERROR" }, 400);
    }
    const { data, error } = await db.rpc(operation.rpc, operation.args);
    if (error) {
      return await recurringFailureResponse(
        recurringOccurrenceDatabaseFailure(error),
        json,
        {
          functionName: FUNCTION_NAME,
          phase: operation.rpc,
          error,
          userId: actor,
        },
      );
    }
    return json({ success: true, data });
  },
);

// The reporter runs inside CORS so it sees the handler's own responses,
// including the ones already marked as reported.
export const handler = withCors((req) => handleRequest(req, undefined));
