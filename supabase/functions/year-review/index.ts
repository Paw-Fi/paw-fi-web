// The signed-in user's Year in Review: read it, bring it up to date, do one
// thing with one tap and take it back. The database functions trust their
// caller, so every call here passes the user of the verified session.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import {
  authenticateUser,
  buildInternalInvokeHeaders,
  resolveAnyInternalFunctionKey,
} from "../shared/auth.ts";
import { corsHeaders, withCors } from "../shared/cors.ts";
import {
  markEdgeErrorReported,
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";
import { isDevProject } from "../shared/year-review/links.ts";
import type { YearReport, YearReviewAnswer } from "../shared/year-review/report.ts";
import { type YearReviewRequest, yearReviewRequest } from "../shared/year-review/request.ts";
import {
  callDatabase,
  type Database,
  isUsable,
  loadActions,
  loadFacts,
  loadStored,
  makeReport,
} from "../shared/year-review/store.ts";

const FUNCTION_NAME = "year-review";

const json = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    // Private figures: no cache on the way may keep them.
    headers: { ...corsHeaders, "Cache-Control": "no-store" },
  });

const handleRequest = withEdgeErrorReporting(FUNCTION_NAME, async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, code: "METHOD_NOT_ALLOWED" }, 405);
  const url = Deno.env.get("SUPABASE_URL");
  const key = supabaseSecretKey();
  if (!url || !key) return json({ success: false, code: "SERVER_ERROR" }, 503);

  const db = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const auth = await authenticateUser(req, db);
  if (!auth.success || !auth.userId) return json({ success: false, code: "UNAUTHORIZED" }, 401);
  const input = yearReviewRequest(await req.json().catch(() => null));
  if (!input) return json({ success: false, code: "VALIDATION_ERROR" }, 400);

  try {
    return json({ success: true, data: await answer(db, auth.userId, input) });
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal) return json({ success: false, code: refusal.code }, refusal.status);
    await reportEdgeFunctionError({
      functionName: FUNCTION_NAME,
      error,
      code: "YEAR_REVIEW_FAILED",
      phase: input.action,
      retryable: true,
      persistence: "not_persisted",
      userId: auth.userId,
    });
    return markEdgeErrorReported(json({ success: false, code: "SERVER_ERROR" }, 503));
  }
});

export async function answer(
  db: Database,
  userId: string,
  input: YearReviewRequest,
): Promise<YearReviewAnswer | null> {
  const { year } = input;
  if (input.action === "test") return await tryOut(db, userId, input);
  const isVisible = await callDatabase<boolean>(db, "year_review_is_visible_v1", {
    p_user_id: userId,
    p_year: year,
  });
  if (!isVisible) return { state: "not_yet" };

  switch (input.action) {
    case "read":
      return await readReport(db, userId, year);
    case "refresh": {
      const [stored, facts] = await Promise.all([
        loadStored(db, userId, year),
        loadFacts(db, userId, year),
      ]);
      if (facts.digest === stored?.source_digest) return null;
      const report = await makeReport(db, userId, year, { facts });
      return await envelope(db, userId, year, report);
    }
    case "update":
      return await freshReport(db, userId, year);
    case "mark":
      await callDatabase(db, "year_review_mark_v1", {
        p_user_id: userId,
        p_year: year,
        p_event: input.event,
        p_source: input.source,
      });
      return null;
    case "confirm_payments":
      await callDatabase(db, "year_review_confirm_payments_v1", {
        p_user_id: userId,
        p_year: year,
        p_paid: input.paid,
        p_not_paid: input.notPaid,
      });
      return await freshReport(db, userId, year);
    case "raise_pocket": {
      const { report } = await requireReport(db, userId, year);
      const scene = report.scenes.find((s) => s.kind === "revisit_pocket");
      // Only what the user saw and agreed to.
      if (scene?.kind !== "revisit_pocket" || scene.suggested !== input.limit) throw changed();
      await callDatabase(db, "year_review_raise_pocket_v1", {
        p_user_id: userId,
        p_year: year,
        p_lineage_id: scene.pocket.id,
        p_currency: scene.currency,
        p_limit_cents: scene.suggested,
      });
      return await readReport(db, userId, year);
    }
    case "create_pocket": {
      const { report } = await requireReport(db, userId, year);
      const scene = report.scenes.find((s) => s.kind === "first_pocket");
      if (scene?.kind !== "first_pocket" || scene.suggested !== input.limit) throw changed();
      await callDatabase(db, "year_review_create_pocket_v1", {
        p_user_id: userId,
        p_year: year,
        p_name: input.name,
        p_categories: scene.categories,
        p_currency: scene.currency,
        p_limit_cents: scene.suggested,
        p_icon: input.icon,
        p_color: input.color,
      });
      return await readReport(db, userId, year);
    }
    case "undo": {
      const undone = await callDatabase<{ kind: string }>(db, "year_review_undo_v1", {
        p_user_id: userId,
        p_action_id: input.actionId,
      });
      // Payments change the figures of the year. A Pocket's limit today does not.
      return undone.kind === "confirm_payments"
        ? await freshReport(db, userId, year)
        : await readReport(db, userId, year);
    }
  }
}

/**
 * The test switch in the dashboard (components/test-panel.tsx), for the account
 * that is signed in. An operator can do the same for any account and in any
 * project with year_review_test_v1.
 */
async function tryOut(
  db: Database,
  userId: string,
  { year, step, language }: Extract<YearReviewRequest, { action: "test" }>,
): Promise<null> {
  if (!isDevProject()) throw refused("YEAR_REVIEW_TEST_ONLY_ON_DEV");
  if (step !== "email") {
    await callDatabase(db, "year_review_set_test_user_v1", {
      p_user_id: userId,
      p_year: year,
      p_on: step === "on",
    });
    return null;
  }
  const response = await fetch(
    `${Deno.env.get("SUPABASE_URL")}/functions/v1/year-review-worker`,
    {
      method: "POST",
      headers: {
        ...buildInternalInvokeHeaders(resolveAnyInternalFunctionKey()),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "test", year, userId, language }),
    },
  );
  const result = await response.json().catch(() => null);
  const outcome = result?.email ?? result?.error ?? `http_${response.status}`;
  if (outcome !== "sent") throw refused(`YEAR_REVIEW_EMAIL_NOT_SENT: ${outcome}`);
  return null;
}

/** The stored report, or a new one when there is none to show. */
async function readReport(db: Database, userId: string, year: number): Promise<YearReviewAnswer> {
  const stored = await loadStored(db, userId, year);
  const report = await isUsable(db, userId, year, stored)
    ? stored!.report
    : await makeReport(db, userId, year);
  return await envelope(db, userId, year, report);
}

async function freshReport(db: Database, userId: string, year: number): Promise<YearReviewAnswer> {
  return await envelope(db, userId, year, await makeReport(db, userId, year));
}

async function envelope(
  db: Database,
  userId: string,
  year: number,
  report: YearReport | null,
): Promise<YearReviewAnswer> {
  if (!report) return { state: "empty" };
  return { state: "ready", report, actions: await loadActions(db, userId, year) };
}

async function requireReport(db: Database, userId: string, year: number) {
  const current = await readReport(db, userId, year);
  if (current.state !== "ready") throw changed();
  return current;
}

const refused = (message: string) => Object.assign(new Error(message), { code: "P0001" });
const changed = () => refused("YEAR_REVIEW_CHANGED");

/**
 * Answers that are not failures: the records are no longer as the user saw
 * them. The apps load the report again and say so.
 */
function refusalOf(error: unknown): { code: string; status: number } | null {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  if (code === "P0002" || code === "22023") {
    return message?.startsWith("YEAR_REVIEW_")
      ? { code: message, status: code === "P0002" ? 404 : 400 }
      : null;
  }
  // Raised by this feature, or by the functions of the apps it calls: a
  // payment recorded meanwhile, a Pocket edited on another device.
  return code === "P0001"
    ? { code: message?.startsWith("YEAR_REVIEW_") ? message : "YEAR_REVIEW_CHANGED", status: 409 }
    : null;
}

if (import.meta.main) {
  // The reporter runs inside CORS so it sees the handler's own responses,
  // including the ones already marked as reported.
  Deno.serve(withCors((req) => handleRequest(req, undefined)));
}
