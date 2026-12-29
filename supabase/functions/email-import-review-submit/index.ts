import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { getCorsHeaders } from "../shared/cors.ts";
import {
  reportEdgeFunctionError,
  withEdgeErrorReporting,
} from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import {
  buildInternalInvokeHeaders,
  resolveInternalFunctionKey,
} from "../shared/auth.ts";
import {
  buildEmailImportReviewItem,
  buildEmailImportReviewSource,
  EMAIL_IMPORT_PERSONAL_DESTINATION,
  EMAIL_IMPORT_REVIEW_MAX_ITEMS,
  emailImportDestinationAction,
  emailImportReviewAccess,
  isEmailImportDestinationAvailable,
  loadEmailImportSpaceIsPortfolio,
  loadSavedEmailImportRows,
  isHeldEmailImportReviewItem,
  isValidReviewToken,
  resolveStoredReviewDecision,
  reviewAmountEvidence,
  reviewDecisionOptionIds,
  reviewItemSaveStatus,
  validateStoredReviewDecisions,
  withoutHeldMarker,
} from "../shared/email-import-review.ts";
import { sanitizeTransactionSourceGrounding } from "../shared/analyze-core.ts";
import { createEmailImportAccountResolver } from "../shared/email-import-account.ts";
import { saveTransactionsBatchInternal } from "../save-transactions-batch/index.ts";
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

const url = Deno.env.get("SUPABASE_URL") || "";
const serviceKey = supabaseSecretKey() || "";
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_REVIEW_ITEMS = EMAIL_IMPORT_REVIEW_MAX_ITEMS;

serve(withEdgeErrorReporting("email-import-review-submit", async (request) => {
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
    return invalid(headers, 405);
  }
  let claimedContext: {
    supabase: any;
    reviewId: string;
    tokenHash: string;
    attemptCount: number;
    userId: string;
    householdId: string | null;
  } | null = null;
  try {
    const body = await readBoundedJson(request, MAX_REQUEST_BYTES);
    if (
      !body ||
      !isUuid(body?.reviewId) ||
      (body.token != null && !isValidReviewToken(body.token)) ||
      !Number.isInteger(body?.version) ||
      !Array.isArray(body?.decisions) ||
      body.decisions.length > MAX_REVIEW_ITEMS ||
      // Optional: where to save when the import's Space is no longer
      // available. Personal, or a Space the user belongs to (checked below).
      (body.destinationId !== undefined &&
        body.destinationId !== EMAIL_IMPORT_PERSONAL_DESTINATION &&
        !isUuid(body.destinationId))
    ) {
      return invalid(headers);
    }
    const supabase = createClient(url, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const access = await emailImportReviewAccess(request, supabase, body.token);
    if (!access) return invalid(headers, 401);
    const { data: existing, error: existingError } = await supabase
      .from("email_import_reviews")
      .select(
        "id, email_import_event_id, user_id, token_hash, status, version, expires_at",
      )
      .eq("id", body.reviewId)
      .eq(...access)
      .maybeSingle();
    if (existingError) throw existingError;
    if (!existing || new Date(existing.expires_at).getTime() <= Date.now()) {
      return invalid(headers);
    }
    // The stored owner of the review.
    recordEdgeErrorAffectedUser(existing.user_id);
    if (["completed", "declined", "failed"].includes(existing.status)) {
      return inspectTerminal(supabase, existing.id, headers);
    }
    if (existing.version !== body.version) {
      return new Response(JSON.stringify({ status: "stale" }), {
        status: 409,
        headers,
      });
    }
    const { data: items, error: itemsError } = await supabase
      .from("email_import_review_items")
      .select(
        "id, source_index, candidate, evidence_text, issues, options, selected_option_ids, resolved_transaction, save_status, save_idempotency_key",
      )
      .eq("review_id", existing.id)
      .order("source_index");
    if (itemsError || !items) {
      throw itemsError ?? new Error("EMAIL_IMPORT_REVIEW_ITEMS_INVALID");
    }
    // A review never holds more; refused whole, as a final answer.
    if (items.length > MAX_REVIEW_ITEMS) return invalid(headers, 422);
    // The answer of an interrupted save stands only if its transaction was
    // stored. Otherwise the answer given now counts.
    const interruptedItems = items.filter(
      (item: any) =>
        item.save_status === "processing" &&
        body.decisions.some((decision: any) => decision?.itemId === item.id),
    );
    const storedRows = await loadSavedEmailImportRows({
      supabase,
      userId: existing.user_id,
      requestKeys: interruptedItems.map((item: any) => item.save_idempotency_key),
    });
    for (const item of interruptedItems) {
      if (!storedRows.has(item.save_idempotency_key)) item.save_status = "pending";
    }
    const validatedDecisions = validateStoredReviewDecisions(
      items as Array<any>,
      body.decisions,
    );
    if (!validatedDecisions) {
      return invalid(headers, 400);
    }

    const { data: importEvent, error: importEventError } = await supabase
      .from("email_import_events")
      .select("result")
      .eq("id", existing.email_import_event_id)
      .maybeSingle();
    if (importEventError) throw importEventError;
    const { isChosenSpace, ...savedContext } = reviewSaveContext(
      importEvent?.result?.importContext,
      body.destinationId,
    );
    let importContext = savedContext;
    const savesSomething = validatedDecisions.some(
      (decision) => !decision.decline,
    );
    // A Space the user no longer belongs to can never be saved to. Nothing is
    // claimed or saved and nothing falls back to Personal: the review stays
    // pending, with its transactions, until the user chooses an available
    // destination or declines them.
    let isDestinationAvailable =
      !savesSomething ||
      (await isEmailImportDestinationAvailable({
        supabase,
        userId: existing.user_id,
        householdId: importContext.householdId,
      }));
    // A chosen Space saves with its own Portfolio setting (Portfolio Spaces
    // do not split among members), read from that Space. A failed read throws
    // before anything is claimed; a Space that no longer exists is
    // unavailable.
    if (savesSomething && isDestinationAvailable && isChosenSpace) {
      const isPortfolio = await loadEmailImportSpaceIsPortfolio({
        supabase,
        householdId: importContext.householdId!,
      });
      if (isPortfolio === null) isDestinationAvailable = false;
      else importContext = { ...importContext, isPortfolio };
    }
    if (!isDestinationAvailable) {
      return inspectTerminal(
        supabase,
        existing.id,
        headers,
        await emailImportDestinationAction({
          supabase,
          userId: existing.user_id,
        }),
      );
    }

    const { data: claimed, error: claimError } = await supabase.rpc("claim_email_import_review", {
      p_review_id: existing.id,
      p_token_hash: existing.token_hash,
      p_version: body.version,
    });
    if (claimError) throw claimError;
    if (!claimed) {
      return new Response(JSON.stringify({ status: "processing" }), {
        status: 202,
        headers,
      });
    }
    const claimedRow = Array.isArray(claimed) ? claimed[0] : claimed;
    const claimedAttemptCount = Number(claimedRow?.processing_attempt_count);
    if (!Number.isInteger(claimedAttemptCount)) {
      throw new Error("EMAIL_IMPORT_REVIEW_CLAIM_INVALID");
    }
    claimedContext = {
      supabase,
      reviewId: existing.id,
      tokenHash: existing.token_hash,
      attemptCount: claimedAttemptCount,
      userId: existing.user_id,
      householdId: importContext.householdId,
    };

    const resolveImportAccountId = createEmailImportAccountResolver({
      supabase,
      userId: existing.user_id,
      householdId: importContext.householdId,
      accountId: importContext.accountId,
    });

    const decisions = new Map(
      validatedDecisions.map((decision) => [decision.itemId, decision]),
    );
    const resolved = [] as Array<Record<string, unknown>>;
    for (const item of items as Array<any>) {
      const decision = decisions.get(item.id)!;
      if (
        ["saved", "duplicate", "declined", "failed"].includes(item.save_status)
      ) {
        continue;
      }
      if (decision?.decline === true) {
        const { error: declineError } = await supabase
          .from("email_import_review_items")
          .update({
            save_status: "declined",
            selected_option_ids: [],
            evidence_expires_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("id", item.id)
          .in("save_status", ["pending", "processing"]);
        if (declineError) throw declineError;
        continue;
      }
      const optionIds = reviewDecisionOptionIds({ item, decision });
      const transaction =
        item.save_status === "processing" &&
        item.resolved_transaction &&
        typeof item.resolved_transaction === "object"
          ? item.resolved_transaction
          : resolveStoredReviewDecision({
              candidate: item.candidate,
              issues: item.issues,
              optionIds,
            });
      const grounded =
        transaction &&
        (isHeldEmailImportReviewItem(item)
          ? { grounded: true, item: withoutHeldMarker(transaction) }
          : sanitizeTransactionSourceGrounding({
              sourceText: item.evidence_text,
              item: {
                ...transaction,
                amountEvidence: reviewAmountEvidence(item, optionIds),
              },
            }));
      if (!grounded?.grounded) {
        const { error: groundingError } = await supabase
          .from("email_import_review_items")
          .update({
            save_status: "failed",
            save_result: { code: "GROUNDING_FAILED" },
            evidence_expires_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("id", item.id);
        if (groundingError) throw groundingError;
        continue;
      }
      const accountId = await resolveImportAccountId(grounded.item.currency);
      resolved.push({
        ...grounded.item,
        ...analyzedMerchantSaveFields(grounded.item),
        ...(accountId ? { accountId } : {}),
        idempotencyKey: item.save_idempotency_key,
      });
      const { error: processingError } = await supabase
        .from("email_import_review_items")
        .update({
          save_status: "processing",
          selected_option_ids: optionIds,
          resolved_transaction: grounded.item,
          updated_at: new Date().toISOString(),
        })
        .eq("id", item.id)
        .in("save_status", ["pending", "processing"]);
      if (processingError) throw processingError;
    }
    if (resolved.length > 0) {
      const result = await saveTransactionsBatchInternal(
        new Request(url, {
          headers: buildInternalInvokeHeaders(resolveInternalFunctionKey()),
        }),
        {
          userId: existing.user_id,
          manualImportMode: true,
          skipSemanticDuplicates: true,
          debugTraceId: `email-review:${existing.id}`,
          ...(importContext.householdId
            ? { householdId: importContext.householdId }
            : {}),
          ...(importContext.householdId
            ? { isPortfolio: importContext.isPortfolio }
            : {}),
          transactions: resolved as any,
        },
      );
      let isInterrupted = false;
      for (const resultItem of result.results) {
        const transaction = resolved[resultItem.index];
        if (!transaction) continue;
        // Neither saved nor refused: "failed" would be final.
        if (resultItem.retryable) {
          isInterrupted = true;
          continue;
        }
        // An unrecorded result leaves the review retryable: the retry finds
        // the stored transaction by its idempotency key.
        const { error: resultError } = await supabase
          .from("email_import_review_items")
          .update({
            save_status: reviewItemSaveStatus(resultItem),
            save_result: resultItem,
            evidence_expires_at: new Date(
              Date.now() + 60 * 60 * 1000,
            ).toISOString(),
            updated_at: new Date().toISOString(),
          })
          .eq("save_idempotency_key", transaction.idempotencyKey);
        if (resultError) throw resultError;
      }
      if (isInterrupted) throw new Error("EMAIL_IMPORT_REVIEW_SAVE_INTERRUPTED");
    }
    // Without the item statuses the review must not be finalized: an empty
    // list would otherwise read as every item settled.
    const { data: pending, error: pendingError } = await supabase
      .from("email_import_review_items")
      .select("id, save_status")
      .eq("review_id", existing.id);
    if (pendingError || !pending) {
      throw pendingError ?? new Error("EMAIL_IMPORT_REVIEW_ITEMS_UNREADABLE");
    }
    const itemStatuses = (pending ?? []).map((item: any) => item.save_status);
    const isDeclined =
      itemStatuses.length > 0 &&
      itemStatuses.every((status: string) => status === "declined");
    const hasFailed = itemStatuses.includes("failed");
    const isTerminal = itemStatuses.every((status: string) =>
      ["saved", "duplicate", "declined", "failed"].includes(status),
    );
    if (!isTerminal) {
      return new Response(JSON.stringify({ status: "processing" }), {
        status: 202,
        headers,
      });
    }
    const reviewStatus = isDeclined
      ? "declined"
      : hasFailed
        ? "failed"
        : "completed";
    const { data: finalizedReview, error: finalizeError } = await supabase
      .from("email_import_reviews")
      .update({
        status: reviewStatus,
        completed_at: new Date().toISOString(),
        declined_at: isDeclined ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id)
      .eq("status", "processing")
      .eq("processing_attempt_count", claimedAttemptCount)
      .select("id");
    if (finalizeError) throw finalizeError;
    if (!finalizedReview?.length) {
      return new Response(JSON.stringify({ status: "processing" }), {
        status: 202,
        headers,
      });
    }
    const reviewSummary = {
      savedCount: itemStatuses.filter((status: string) => status === "saved")
        .length,
      duplicateCount: itemStatuses.filter(
        (status: string) => status === "duplicate",
      ).length,
      declinedCount: itemStatuses.filter(
        (status: string) => status === "declined",
      ).length,
      failedCount: itemStatuses.filter((status: string) => status === "failed")
        .length,
    };
    // The review is final and its transactions are stored; a failure to
    // record the summary on the import event is reported, not retried.
    const { data: parentEvent, error: parentEventError } = await supabase
      .from("email_import_events")
      .select("result")
      .eq("id", existing.email_import_event_id)
      .maybeSingle();
    const { error: eventUpdateError } = parentEventError
      ? { error: parentEventError }
      : await supabase
      .from("email_import_events")
      .update({
        status: hasFailed ? "failed" : "processed",
        processed_at: new Date().toISOString(),
        result: {
          ...(parentEvent?.result && typeof parentEvent.result === "object"
            ? parentEvent.result
            : {}),
          reviewSummary,
        },
      })
      .eq("id", existing.email_import_event_id)
      .eq("status", "awaiting_review");
    if (eventUpdateError) {
      await reportEdgeFunctionError({
        functionName: "email-import-review-submit",
        error: eventUpdateError,
        severity: "warning",
        code: "EMAIL_IMPORT_EVENT_SUMMARY_FAILED",
        phase: "finalize_event",
        recovery: "degraded",
        persistence: "persisted",
        userId: existing.user_id,
        context: { reviewId: existing.id },
      });
    }
    return inspectTerminal(supabase, existing.id, headers);
  } catch (error) {
    if (claimedContext) {
      // The user may have left the Space while this submission was saving.
      // That failure is not retried: the review asks for a destination.
      let isDestinationLost = false;
      try {
        isDestinationLost = !(await isEmailImportDestinationAvailable({
          supabase: claimedContext.supabase,
          userId: claimedContext.userId,
          householdId: claimedContext.householdId,
        }));
      } catch {
        // Unknown: report the retryable failure below.
      }
      try {
        await claimedContext.supabase
          .from("email_import_reviews")
          .update({
            status: "pending",
            processing_started_at: null,
            last_error: isDestinationLost
              ? "DESTINATION_UNAVAILABLE"
              : "RETRYABLE_SUBMISSION_FAILURE",
            updated_at: new Date().toISOString(),
          })
          .eq("id", claimedContext.reviewId)
          .eq("token_hash", claimedContext.tokenHash)
          .eq("status", "processing")
          .eq("processing_attempt_count", claimedContext.attemptCount);
      } catch {
        // The processing lease still permits a safe retry after it becomes stale.
      }
      if (isDestinationLost) {
        try {
          return await inspectTerminal(
            claimedContext.supabase,
            claimedContext.reviewId,
            headers,
            await emailImportDestinationAction({
              supabase: claimedContext.supabase,
              userId: claimedContext.userId,
            }),
          );
        } catch {
          // Report the retryable failure below; inspect shows the action.
        }
      }
    }
    await reportEdgeFunctionError({
      functionName: "email-import-review-submit",
      error,
      code: "EMAIL_IMPORT_REVIEW_SUBMIT_FAILED",
      phase: claimedContext ? "after_claim" : "before_claim",
      retryable: true,
      // Saved items keep their idempotency keys; a retry stores none twice.
      persistence: claimedContext ? "unknown" : "not_persisted",
      userId: claimedContext?.userId ?? null,
      context: { reviewId: claimedContext?.reviewId ?? null },
    });
    return new Response(JSON.stringify({ status: "retryable_failure" }), {
      status: 503,
      headers,
    });
  }
}));

/**
 * Where this submission saves: the import's own destination, or the one the
 * reviewer chose. The import's wallet belongs to its own destination and is
 * kept only there. A chosen Space (isChosenSpace) takes its Portfolio
 * setting from that Space, which the caller reads; isPortfolio is false until
 * then.
 */
function reviewSaveContext(
  rawImportContext: any,
  destinationId: unknown,
): {
  householdId: string | null;
  isPortfolio: boolean;
  accountId: string | null;
  isChosenSpace: boolean;
} {
  const original = {
    householdId: isUuid(rawImportContext?.householdId)
      ? rawImportContext.householdId
      : null,
    isPortfolio: rawImportContext?.isPortfolio === true,
    accountId: isUuid(rawImportContext?.accountId)
      ? rawImportContext.accountId
      : null,
    isChosenSpace: false,
  };
  if (destinationId === undefined) return original;
  const householdId = isUuid(destinationId) ? destinationId : null;
  if (householdId === original.householdId) return original;
  return {
    householdId,
    isPortfolio: false,
    accountId: null,
    isChosenSpace: householdId !== null,
  };
}

async function inspectTerminal(
  supabase: any,
  reviewId: string,
  headers: Record<string, string>,
  destinationAction: Record<string, unknown> = {},
) {
  const { data: review } = await supabase
    .from("email_import_reviews")
    .select("status, version, expires_at, email_import_event_id")
    .eq("id", reviewId)
    .single();
  const [{ data: items }, { data: event }] = await Promise.all([
    supabase
      .from("email_import_review_items")
      .select(
        "id, candidate, issues, options, selected_option_ids, save_status, save_result, resolved_transaction",
      )
      .eq("review_id", reviewId)
      .order("source_index"),
    supabase
      .from("email_import_events")
      .select("sender_email, created_at, result")
      .eq("id", review.email_import_event_id)
      .maybeSingle(),
  ]);
  return new Response(
    JSON.stringify({
      status: review.status,
      version: review.version,
      expiresAt: review.expires_at,
      source: buildEmailImportReviewSource(event),
      items: (items ?? []).map((item: Record<string, unknown>) =>
        buildEmailImportReviewItem(item),
      ),
      ...(review.status === "pending" ? destinationAction : {}),
    }),
    { headers },
  );
}

function invalid(headers: Record<string, string>, status = 404) {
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
import { analyzedMerchantSaveFields } from "../shared/merchant-auto-resolution-policy.ts";
