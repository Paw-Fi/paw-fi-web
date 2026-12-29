// The yearly run, called every five minutes by year_review_tick_v1 and by an
// operator (20261231101000_year_in_review_yearly_run.sql says how).
//   {"action":"build","year":2026}  makes the next reports
//   {"action":"send","year":2026}   sends the next emails
//   {"action":"test","year":2026,"userId":"..."}  report and email for a test
//     user, in "language" if given (year_review_test_v1 and the dashboard on Dev)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { authenticateInternalSecret } from "../shared/auth.ts";
import { reportEdgeFunctionError, withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { isUuid } from "../shared/edge-error-request-scope.ts";
import { sendEmail } from "../shared/email-service.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";
import { YEAR_REVIEW_PICTURE, yearReviewEmail } from "../shared/year-review/email.ts";
import { yearReviewLink, yearReviewUnsubscribePage } from "../shared/year-review/links.ts";
import { callDatabase, type Database, makeReport } from "../shared/year-review/store.ts";

const FUNCTION_NAME = "year-review-worker";
/** Reports at the same time. */
const PARALLEL = 4;
/** After this many bad answers in a row the rest waits for the next call. */
const BAD_IN_A_ROW = 3;

interface ClaimedReport {
  user_id: string;
  claim_token: string;
}

interface ClaimedEmail {
  user_id: string;
  email: string;
  language: string | null;
  unsubscribe_token: string;
  attempts: number;
}

export async function makeReports(db: Database, year: number) {
  const claims = await callDatabase<ClaimedReport[]>(db, "year_review_claim_reports_v1", {
    p_year: year,
  });
  const waiting = [...claims];
  let failed = 0;
  const work = async () => {
    for (let claim = waiting.shift(); claim; claim = waiting.shift()) {
      try {
        await makeReport(db, claim.user_id, year, { claimToken: claim.claim_token });
      } catch (error) {
        failed += 1;
        // One account must not hold up the others. It is tried again later.
        await db.from("year_review_reports").update({
          status: "failed",
          last_error: codeOf(error),
          updated_at: new Date().toISOString(),
        }).eq("user_id", claim.user_id).eq("year", year).eq("claim_token", claim.claim_token);
        await reportEdgeFunctionError({
          functionName: FUNCTION_NAME,
          error,
          code: "YEAR_REVIEW_BUILD_FAILED",
          phase: "build",
          recovery: "retrying",
          persistence: "not_persisted",
          userId: claim.user_id,
        });
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, work));
  return { claimed: claims.length, failed };
}

export async function sendEmails(db: Database, year: number) {
  const claims = await callDatabase<ClaimedEmail[]>(db, "year_review_claim_emails_v1", {
    p_year: year,
  });
  const counts = { claimed: claims.length, sent: 0, skipped: 0, retry: 0, failed: 0 };
  const lastOutcomes: string[] = [];

  for (const [i, claim] of claims.entries()) {
    const outcome = await sendOne(db, year, claim);
    counts[outcome] += 1;
    lastOutcomes.push(outcome);
    const recent = lastOutcomes.slice(-BAD_IN_A_ROW);
    if (recent.length < BAD_IN_A_ROW || recent.some((o) => o === "sent" || o === "skipped")) {
      continue;
    }
    if (recent.every((o) => o === "failed")) {
      // Not these addresses are wrong, but the email. Nobody else gets it
      // until an operator has looked at it.
      await db.from("year_review_control").update({ email_enabled: false }).eq("year", year);
      await reportEdgeFunctionError({
        functionName: FUNCTION_NAME,
        error: new Error("Several emails in a row were refused; the yearly email is switched off"),
        severity: "critical",
        code: "YEAR_REVIEW_EMAIL_SWITCHED_OFF",
        phase: "send",
        context: { year, ...counts },
      });
    }
    await giveBack(db, year, claims.slice(i + 1));
    break;
  }
  return counts;
}

/**
 * Nothing was tried for these, so the next call may choose them again. One that
 * was tried earlier keeps its row: that email may have arrived.
 */
async function giveBack(db: Database, year: number, claims: ClaimedEmail[]) {
  const { error } = await db.from("year_review_emails").delete()
    .eq("year", year).eq("status", "sending").eq("attempts", 1)
    .in("user_id", claims.filter((claim) => claim.attempts === 1).map((claim) => claim.user_id));
  if (error) throw error;
}

async function sendOne(
  db: Database,
  year: number,
  claim: ClaimedEmail,
): Promise<"sent" | "skipped" | "retry" | "failed"> {
  // Asked again right before it leaves: minutes may have passed since the claim.
  const { data: user, error } = await db.from("users")
    .select("unsubscribed_from_newsletter").eq("id", claim.user_id).maybeSingle();
  if (error) throw error;
  const isWanted = user && !user.unsubscribed_from_newsletter;
  const result = isWanted ? await sendEmail(announcement(year, claim)) : null;
  const outcome = !result ? "skipped" : result.success
    ? "sent"
    // Only this answer is about the address. Everything else (a wrong key, a
    // limit, a server error, no answer) can be different next time.
    : result.providerStatus === 422
    ? "failed"
    : "retry";
  await callDatabase(db, "year_review_finish_email_v1", {
    p_user_id: claim.user_id,
    p_year: year,
    p_outcome: outcome,
    p_provider_id: result?.success ? result.id ?? null : null,
    // Not the provider's message: it can quote the address.
    p_error: result && !result.success ? `http_${result.providerStatus ?? "none"}` : null,
  });
  return outcome;
}

function announcement(year: number, claim: ClaimedEmail): Parameters<typeof sendEmail>[0] {
  const oneClick = new URL("/functions/v1/year-review-unsubscribe", Deno.env.get("SUPABASE_URL"));
  oneClick.searchParams.set("token", claim.unsubscribe_token);
  return {
    to: claim.email,
    ...yearReviewEmail({
      year,
      language: claim.language,
      link: yearReviewLink(year, claim.language),
      unsubscribeLink: yearReviewUnsubscribePage(claim.unsubscribe_token),
    }),
    attachments: [YEAR_REVIEW_PICTURE],
    replyTo: "hello@moneko.io",
    headers: {
      "List-Unsubscribe": `<${oneClick}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    // The provider sends one email per key within 24 hours.
    idempotencyKey: `year-in-review/${year}/${claim.user_id}`,
    failureReport: "caller",
  };
}

/** The report of a test user, made anew, and the email to that user only. */
export async function runTest(
  db: Database,
  year: number,
  userId: string,
  /** Instead of the one stored for the account. */
  language: string | null = null,
) {
  const { data: control, error } = await db.from("year_review_control")
    .select("test_user_ids").eq("year", year).maybeSingle();
  if (error) throw error;
  if (!(control?.test_user_ids as string[] | undefined)?.includes(userId)) {
    return { error: "NOT_A_TEST_USER" };
  }
  const report = await makeReport(db, userId, year);
  if (!report) return { error: "TOO_LITTLE_RECORDED" };

  const recipient = await callDatabase<ClaimedEmail[]>(db, "year_review_test_email_v1", {
    p_user_id: userId,
    p_year: year,
  });
  const [claim] = recipient;
  if (!claim) return { error: "NO_CONFIRMED_EMAIL" };
  const result = await sendEmail({
    ...announcement(year, { ...claim, language: language ?? claim.language }),
    idempotencyKey: `year-in-review-test/${crypto.randomUUID()}`,
  });
  return {
    scenes: report.scenes.map((scene) => scene.kind),
    email: !result.success
      ? `http_${result.providerStatus ?? "none"}`
      // EMAIL_TEST_MODE writes emails to the log instead of sending them.
      : result.test
      ? "only_logged"
      : "sent",
  };
}

/** Never the message: it can quote what someone recorded. */
const codeOf = (error: unknown): string =>
  String((error as { code?: unknown } | null)?.code ?? (error as Error | null)?.name ?? "unknown");

if (import.meta.main) {
  Deno.serve(withEdgeErrorReporting(FUNCTION_NAME, async (req) => {
    if (req.method !== "POST" || !(await authenticateInternalSecret(req)).success) {
      return new Response(null, { status: 403 });
    }
    const { action, year, userId, language } = await req.json().catch(() => ({}));
    if (!Number.isInteger(year)) return Response.json({ error: "INVALID_YEAR" }, { status: 400 });
    const db = createClient(Deno.env.get("SUPABASE_URL")!, supabaseSecretKey()!, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    switch (action) {
      case "build":
        return Response.json(await makeReports(db, year));
      case "send":
        return Response.json(await sendEmails(db, year));
      case "test":
        return isUuid(userId)
          ? Response.json(await runTest(db, year, userId, language))
          : Response.json({ error: "INVALID_USER" }, { status: 400 });
      default:
        return Response.json({ error: "INVALID_ACTION" }, { status: 400 });
    }
  }));
}
