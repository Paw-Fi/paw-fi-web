import {
  AI_PROCESSING_OFF,
  readAiProcessingChoice,
} from "../shared/ai-processing-choice.ts";
import { authenticateInternalSecret } from "../shared/auth.ts";
// Supabase Edge Function: analyze-expense
// Analyzes text or image to extract transaction data (expense or income) WITHOUT saving to database
// Used by clients to extract structured transactions before logging
// Supports SSE streaming for real-time progress updates (opt-in via ?stream=true query param)

import {
  type AnalysisExecutionOptions,
  runWithTimeout,
} from "../shared/async-timeout.ts";
import {
  createVertexGenerativeAI,
  getVertexAiConfigFromEnv,
  prewarmVertexAccessToken,
  type VertexThinkingLevelForModel,
} from "../shared/vertex-ai-chat.ts";
import { corsHeaders, withCors } from "../shared/cors.ts";
import type {
  AnalyzeExpenseExecutionOptions,
  AnalyzeRequestBody,
  ProgressCallback,
  ProgressEvent,
} from "../shared/analyze-core.ts";
import { normalizePreferredTimezone } from "../shared/merchant-regional-selection.ts";
import type { MerchantAnalysisContext } from "../shared/merchant-analysis.ts";
import { reportVertexAiFailure } from "../shared/report-vertex-ai-failure.ts";
import { reportEdgeFunctionError } from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import { isRetryableGeminiError } from "../shared/gemini-retry.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import {
  fetchConfirmedCategoryPreferences,
  fetchUserCategoryPreferences,
  fetchUserCategoryRemaps,
  fetchUserCustomCategories,
  fetchUserHiddenCategories,
  mergeAllowedCategories,
  UserCategoryPreferenceRow,
  type UserCategoryRow,
  type UserHiddenCategoryRow,
  UserCategoryRemapRow,
} from "../shared/user-categories.ts";
import {
  findImportCurrency,
  loadUserCurrency,
} from "../shared/user-preferred-currency.ts";
import {
  type CategoryResolverSession,
  openCategoryResolverSession,
} from "../shared/category-resolution.ts";
import {
  type InteractiveRequest,
  parseInteractiveDestinationPolicy,
  parseInteractiveRequest,
  parseInteractiveSource,
} from "../shared/interactive-transaction-contract.ts";
import {
  type InteractiveDestinationCatalog,
  loadInteractiveDestinationCatalog,
  loadInteractiveTransactionContext,
} from "../shared/interactive-transaction-context.ts";
import {
  createInteractiveCompletion,
  enrichVerifiedInteractiveItems,
  interactiveAnalysisFailure,
  InteractiveClarificationError,
  INTERACTIVE_ANALYSIS_REVISION,
  runInteractiveTransactionAnalysis,
} from "../shared/interactive-transaction-analysis.ts";
import {
  completeDeferredMerchantIdentity,
  enrichSourceVerifiedMerchantItems,
  type InteractiveMerchantLookup,
  type MerchantSourceVerdict,
  resolveInteractiveMerchantIdentity,
  verifyMerchantSources,
} from "../shared/merchant-source-verification.ts";
import {
  type InternalMerchantLookup,
  lookupInternalMerchantIdentity,
} from "../shared/merchant-analysis.ts";
import { VALID_CURRENCIES } from "../shared/currency-validator.ts";
import { unresolvedCurrencyMarkerInText } from "../shared/ocr-currency-resolver.ts";
import { resolveAiResponseLanguage } from "../shared/ai-response-language.ts";
import { formatDateInTimeZone } from "../shared/bot/date-utils.ts";
import { loadHouseholdMembersWithNames } from "../shared/bot/household-utils.ts";

import {
  type AiCaptureDefaults,
  applyAiCaptureDefaults,
  parseAiCaptureDefaults,
} from "../shared/ai-capture-defaults.ts";
import { supabasePublishableKey, supabaseSecretKey } from "../shared/supabase-keys.ts";

const analyzeExpenseThinkingLevel: VertexThinkingLevelForModel = (model) => {
  switch (model) {
    case "gemini-3.5-flash-lite":
      return "MINIMAL";
    case "gemini-3.8-flash":
      return "LOW";
  }
};

// Voice/text/image requests do not initialize PDF/OCR/spreadsheet runtimes.
async function runEnrichedTransactionAnalysis(
  params: Parameters<
    typeof import("../shared/analyzed-merchant-enrichment.ts").runEnrichedTransactionAnalysis
  >[0],
) {
  const legacy = await import("../shared/analyzed-merchant-enrichment.ts");
  return legacy.runEnrichedTransactionAnalysis({
    ...params,
    execution: {
      ...params.execution,
      thinkingLevelForModel: analyzeExpenseThinkingLevel,
    },
  });
}

/**
 * The `sub` claim of an unexpired `authenticated`-role bearer JWT, decoded
 * without verification. It only selects which RLS-scoped reads start early;
 * those reads carry the same JWT, so PostgREST verifies it and RLS limits
 * them to its real owner. Auth still confirms the caller before any result is
 * used, and no privileged (service-role) read ever starts from this value.
 */
function bearerTokenSubject(authorization: string): string | null {
  const prefix = "Bearer ";
  if (!authorization.startsWith(prefix)) return null;
  const parts = authorization.slice(prefix.length).trim().split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const base64 = parts[1].replaceAll("-", "+").replaceAll("_", "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const claims = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(padded), (char) => char.charCodeAt(0)),
      ),
    );
    const live =
      typeof claims?.exp === "number" && claims.exp * 1000 > Date.now();
    return live &&
      claims?.role === "authenticated" &&
      typeof claims?.sub === "string" &&
      claims.sub.trim()
      ? claims.sub
      : null;
  } catch {
    return null;
  }
}

// Merchant identity after approval runs the unchanged source-gated pipeline
// without external discovery and is awaited at most this long; a merchant
// that needs discovery is finished in the background. Internal lookups
// (reads only) start as soon as the primary proposal is validated.
const INTERACTIVE_MERCHANT_INLINE_BUDGET_MS = 1500;
// How long an approved transaction waits for merchant evidence that is not in
// yet. Beyond it the transaction is answered and identity follows.
const INTERACTIVE_MERCHANT_EVIDENCE_GRACE_MS = 150;
const INTERACTIVE_MERCHANT_BACKGROUND_BUDGET_MS = 10_000;
// The previous behaviour (INTERACTIVE_MERCHANT_DEFERRAL=off): the whole
// pipeline, discovery included, inside the request for at most this long.
const INTERACTIVE_MERCHANT_BLOCKING_BUDGET_MS = 3000;

/**
 * Operational switch for interactive analysis. It controls exactly the
 * behaviour it names and nothing else.
 *
 * - INTERACTIVE_MERCHANT_DEFERRAL=off: merchant discovery inside the request
 *   with the previous three second budget, nothing in the background.
 *
 * Approval itself has no switch: the input is read twice in parallel and the
 * server saves only what both readings agree on (see
 * shared/interactive-transaction-analysis.ts). Every decision comes from what
 * the models understood, compared and validated as structured data. Nothing
 * here inspects the user's words.
 */
function interactiveSwitch(name: string): string {
  return (Deno.env.get(name) ?? "").trim().toLowerCase();
}

/**
 * Where, and on which capacity, the interactive readers run. Both are opt-in
 * and change nothing for any other function:
 *
 * - INTERACTIVE_VERTEX_PRIORITY=on asks the provider for priority
 *   pay-as-you-go capacity (billed at a premium; any Provisioned Throughput
 *   is still used first). The provider serves it on the global endpoint only.
 * - INTERACTIVE_VERTEX_LOCATION=<region> calls that region's own endpoint
 *   instead of the configured location.
 *
 * Which capacity actually served a call is the `traffic` value in the logs.
 */
function interactiveVertexOptions() {
  const location = (Deno.env.get("INTERACTIVE_VERTEX_LOCATION") ?? "")
    .trim()
    .toLowerCase();
  const priority =
    !location && interactiveSwitch("INTERACTIVE_VERTEX_PRIORITY") === "on";
  return {
    client: {
      ...(location ? { location, regionalHost: true } : {}),
      ...(priority
        ? {
            requestHeaders: {
              "X-Vertex-AI-LLM-Shared-Request-Type": "priority",
            },
          }
        : {}),
    },
    log: { location: location || "configured", priority: priority ? 1 : 0 },
  };
}

function runInBackground(task: Promise<unknown>) {
  const handled = task.catch(() => {});
  try {
    (
      globalThis as {
        EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void };
      }
    ).EdgeRuntime?.waitUntil?.(handled);
  } catch {
    // Background completion is best effort; the response is already correct.
  }
}

/**
 * Digest classification of a failed analysis. Nothing was saved and the
 * client may try again: provider timeouts, rate limits and 5xx are warnings;
 * a refused credential, a missing model or a code defect is an error.
 */
function analysisFailureSeverity(error: unknown): "warning" | "error" {
  return isRetryableGeminiError(error) ? "warning" : "error";
}

async function reportInteractiveAnalysisFailure(params: {
  error: unknown;
  code: string;
  stream: boolean;
  userId: string;
  signal?: AbortSignal;
}): Promise<void> {
  // An unrecordable input is the expected answer, and a caller that went
  // away needs no alert.
  if (params.code === "AI_INPUT_NOT_RECORDABLE" || params.signal?.aborted) {
    return;
  }
  await reportVertexAiFailure({
    functionName: "analyze-expense",
    error: params.error,
    phase: "interactive_analysis",
    severity:
      params.code === "AI_TEMPORARILY_UNAVAILABLE"
        ? analysisFailureSeverity(params.error)
        : "warning",
    code: params.code,
    retryable: true,
    persistence: "not_persisted",
    userId: params.userId,
    context: {
      stream: params.stream,
      // Why the readings reached no decision: outcomes and field names only.
      ...(params.error instanceof InteractiveClarificationError &&
      params.error.quorum
        ? {
            quorumReadings: params.error.quorum.readings,
            quorumDisagreement: params.error.quorum.disagreement,
          }
        : {}),
    },
  });
}

/** A 5xx analysis result is a provider outage (503) or a defect (500). */
async function reportAnalyzeResultFailure(
  result: { error?: string; status?: number; code?: string },
  params: { stream: boolean; userId: string },
): Promise<void> {
  const status = result.status ?? 400;
  if (status < 500) return;
  const code = resolveAnalyzeResultCode(result);
  await reportVertexAiFailure({
    functionName: "analyze-expense",
    error: new Error(result.error || code),
    phase: "analysis_result",
    modelName: ANALYZE_PRIMARY_MODEL_NAME,
    severity: status === 503 ? "warning" : "error",
    code,
    retryable: true,
    persistence: "not_persisted",
    userId: params.userId,
    context: { stream: params.stream, status },
  });
}

/** One read-only internal lookup per merchant text. */
function memoizedMerchantLookup(
  merchantContext: MerchantAnalysisContext,
): InteractiveMerchantLookup {
  const lookups = new Map<string, Promise<InternalMerchantLookup>>();
  return (merchant) => {
    let lookup = lookups.get(merchant);
    if (!lookup) {
      lookup = lookupInternalMerchantIdentity({
        supabase: merchantContext.supabase,
        userId: merchantContext.userId,
        merchant,
      });
      lookup.catch(() => {}); // A prefetch may never be awaited.
      lookups.set(merchant, lookup);
    }
    return lookup;
  };
}

interface InteractiveAnalyzeBody extends AnalyzeRequestBody {
  captureContext?: unknown;
  /** The same capture clock under the name the desktop app sends. */
  captureDefaults?: unknown;
  interactive?: unknown;
  accountId?: string;
  /**
   * Sent by a capture that reviews rows without a currency: its document
   * (PDF, CSV or Excel) is then read like an import, and no row is given USD.
   */
  reviewMissingCurrency?: unknown;
  /** Home/Pocket FAB: Space and explicit wallet bind the analysis. */
  destinationPolicy?: unknown;
}

async function interactiveAnalysisResponse(
  body: InteractiveAnalyzeBody,
  request: InteractiveRequest,
  supabaseAuthed: Parameters<
    typeof loadInteractiveTransactionContext
  >[0]["supabase"],
  merchantContext: MerchantAnalysisContext,
  defaultCurrency: string | undefined,
  /** Nobody chose `body.currency`; it is only the default. */
  currencyIsFallback: boolean,
  stream: boolean,
  execution: AnalysisExecutionOptions & { deadlineAt: number },
  categoryResolver: CategoryResolverSession | null,
  catalog: Promise<InteractiveDestinationCatalog> | undefined,
  requestStartedAt: number,
): Promise<Response> {
  const streamAbort = new AbortController();
  const parentSignal = execution.signal
    ? AbortSignal.any([execution.signal, streamAbort.signal])
    : streamAbort.signal;
  let closed = false;
  const requestId = crypto.randomUUID();
  const diagnosticContext = {
    requestId,
    analysisRevision: INTERACTIVE_ANALYSIS_REVISION,
  };
  const run = async (signal: AbortSignal) => {
    const startedAt = Date.now();
    console.log("[analyze-expense][interactive]", {
      ...diagnosticContext,
      stage: "request",
      accountIdProvided: Object.prototype.hasOwnProperty.call(
        body,
        "accountId",
      ),
      walletSelected:
        typeof body.accountId === "string" && !!body.accountId.trim(),
      householdIdProvided: Object.prototype.hasOwnProperty.call(
        body,
        "householdId",
      ),
      answerCount: request.answers.length,
      hasClientClockIssue: request.clientIssue != null,
    });
    // Learned preferences for the selected Space load while extraction runs.
    categoryResolver?.prefetch?.(body.householdId || null);
    // Home/Pocket FAB selections bind the analysis; a destination the user
    // chose when asked about a conflict replaces them. Older apps send no
    // policy and keep omission defaults.
    const destinationPolicy = parseInteractiveDestinationPolicy(
      body.destinationPolicy,
    );
    // A resolution only ever names a wallet: the app's Space is
    // authoritative and is never changed through the conversation.
    const resolved = destinationPolicy
      ? request.resolvedDestination
      : undefined;
    const resolvesWallet =
      resolved != null && Object.hasOwn(resolved, "walletId");
    const context = await loadInteractiveTransactionContext({
      catalog,
      supabase: supabaseAuthed,
      userId: merchantContext.userId,
      defaultSpaceId: body.householdId || "personal",
      defaultWalletId: resolvesWallet
        ? (resolved!.walletId ?? null)
        : body.accountId || null,
      currency:
        defaultCurrency && VALID_CURRENCIES.includes(defaultCurrency)
          ? defaultCurrency
          : body.currency || "USD",
      date: body.date || formatDateInTimeZone(body.preferredTimezone),
      language: body.language || "en",
      preferredTimezone: body.preferredTimezone,
      expenseCategories: body.allowedExpenseCategories!,
      incomeCategories: body.allowedIncomeCategories!,
    });
    if (currencyIsFallback && context.defaultSpaceId === "personal") {
      // The one currency of all the user's Personal wallets is no guess.
      const [currency, ...others] = new Set(
        context.wallets
          .filter((wallet) => wallet.spaceId === "personal")
          .map((wallet) => wallet.currency.trim().toUpperCase()),
      );
      if (VALID_CURRENCIES.includes(currency) && !others.length) {
        context.currency = currency;
        currencyIsFallback = false;
      }
    }
    if (destinationPolicy) {
      // A stale resolution (wallet removed or moved) is discarded so the
      // conflict is asked again with current choices.
      const resolutionValid =
        resolved == null ||
        (context.spaces.some((space) => space.id === context.defaultSpaceId) &&
          (context.defaultWalletId == null ||
            context.wallets.some(
              (wallet) =>
                wallet.id === context.defaultWalletId &&
                wallet.spaceId === context.defaultSpaceId,
            )));
      if (!resolutionValid) context.defaultWalletId = body.accountId || null;
      context.destinationPolicy = {
        ...destinationPolicy,
        walletLocked:
          destinationPolicy.walletLocked || (resolutionValid && resolvesWallet),
        resolved: resolutionValid && resolved != null,
      };
    }
    console.log("[analyze-expense][interactive]", {
      ...diagnosticContext,
      stage: "context",
      elapsedMs: Date.now() - startedAt,
      walletSelected: context.defaultWalletId !== null,
      selectedWalletAvailable:
        context.defaultWalletId === null ||
        context.wallets.some(
          (wallet) =>
            wallet.id === context.defaultWalletId &&
            wallet.spaceId === context.defaultSpaceId,
        ),
      personalSpace: context.defaultSpaceId === "personal",
      selectedSpaceAvailable: context.spaces.some(
        (space) => space.id === context.defaultSpaceId,
      ),
    });
    signal.throwIfAborted();
    const source = parseInteractiveSource(body);
    const deferMerchantDiscovery =
      interactiveSwitch("INTERACTIVE_MERCHANT_DEFERRAL") !== "off";
    const merchantLookup = deferMerchantDiscovery
      ? memoizedMerchantLookup(merchantContext)
      : undefined;
    const contextElapsedMs = Date.now() - startedAt;
    const analysisStartedAt = Date.now();
    const vertex = interactiveVertexOptions();
    const readerCalls: Array<Record<string, string | number>> = [];
    const merchantOf = (item: Record<string, unknown>) =>
      typeof item.merchant === "string" ? item.merchant.trim() : "";
    // Whether a merchant is really named by the source is read by a separate
    // fast call. It starts with the first validated reading and overlaps the
    // slower reader, so neither reading is lengthened by it.
    let evidence:
      | {
          merchants: string[];
          startedAtMs: number;
          elapsedMs?: number;
          verdicts: Promise<Array<MerchantSourceVerdict | null>>;
        }
      | undefined;
    const result = await runInteractiveTransactionAnalysis({
      source,
      timing: { deadlineAt: execution.deadlineAt },
      signal,
      // Readings that still differ on a value the user can settle become a
      // question with both values instead of a retry that fails the same way.
      askWhenReadingsDisagree: true,
      // Read-only work on the unapproved first reading; nothing it produces
      // is used unless the same merchants are approved.
      onProposal: (items) => {
        const merchants = items.map(merchantOf);
        for (const merchant of merchants) {
          if (merchant) merchantLookup?.(merchant);
        }
        if (!deferMerchantDiscovery || !merchants.some(Boolean)) return;
        const started = Date.now();
        const entry: NonNullable<typeof evidence> = {
          merchants,
          startedAtMs: started - analysisStartedAt,
          verdicts: verifyMerchantSources({
            body,
            items,
            answers: request.answers,
            thinkingLevelForModel: analyzeExpenseThinkingLevel,
            signal,
          }),
        };
        entry.verdicts.then(
          () => {
            entry.elapsedMs = Date.now() - started;
          },
          () => {},
        );
        evidence = entry;
      },
      // Stage, outcome and field names only; never a value from the input.
      onDiagnostic: (diagnostic) =>
        console.log("[analyze-expense][interactive]", {
          ...diagnosticContext,
          stage: "approval_check",
          check: diagnostic.stage,
          outcome: diagnostic.outcome,
          fields: diagnostic.fields.join(","),
        }),
      complete: createInteractiveCompletion(
        source,
        createVertexGenerativeAI({
          ...getVertexAiConfigFromEnv(),
          ...vertex.client,
          signal,
          deadlineAt: execution.deadlineAt,
          // Outer cap only: each reading has its own, source-dependent
          // budget (interactiveTiming).
          requestTimeoutMs: 45000,
          thinkingLevelForModel: analyzeExpenseThinkingLevel,
        }),
        {
          signal,
          deadlineAt: execution.deadlineAt,
          onAttempt: (diagnostic) => {
            readerCalls.push({
              reading: diagnostic.reading ?? "",
              model: diagnostic.model,
              doneAtMs: Date.now() - analysisStartedAt,
              ms: diagnostic.elapsedMs,
              outcome: diagnostic.outcome,
              ...(diagnostic.hinted ? { secondLook: 1 } : {}),
              systemChars: diagnostic.systemChars,
              promptTokens: diagnostic.promptTokenCount ?? -1,
              cachedTokens: diagnostic.cachedContentTokenCount ?? 0,
              outputTokens: diagnostic.candidatesTokenCount ?? -1,
              thoughtTokens: diagnostic.thoughtsTokenCount ?? 0,
              traffic: diagnostic.trafficType ?? "unreported",
            });
            console.log("[analyze-expense][interactive]", {
              ...diagnosticContext,
              source: source.audio ? "audio" : source.image ? "image" : "text",
              ...diagnostic,
            });
          },
        },
      ),
      request,
      context,
      categoryResolver,
      categoryContext: {
        allowedExpenseSet: new Set(body.allowedExpenseCategories),
        allowedIncomeSet: new Set(body.allowedIncomeCategories),
        supportedExpenseSet: new Set(body.supportedExpenseCategories),
        supportedIncomeSet: new Set(body.supportedIncomeCategories),
        automaticExpenseSet: new Set(body.automaticExpenseCategories),
        automaticIncomeSet: new Set(body.automaticIncomeCategories),
        preferences: [],
        confirmedPreferences: body.confirmedCategoryPreferences ?? [],
        remaps: body.categoryRemaps ?? [],
      },
    });
    const { approvalPath, ...publicResult } = {
      approvalPath: undefined,
      ...result,
    };
    const merchantStartedAt = Date.now();
    const analysisElapsedMs = merchantStartedAt - analysisStartedAt;
    let merchant: { items: Record<string, unknown>[]; outcome: string };
    let evidenceUse = "none";
    if (result.requireCorrection) {
      merchant = { items: [], outcome: "none" };
    } else if (!deferMerchantDiscovery) {
      // The previous in-request pipeline, with its own source check.
      merchant = {
        items: await enrichVerifiedInteractiveItems(
          result.items,
          (items) =>
            enrichSourceVerifiedMerchantItems({
              body,
              items,
              answers: request.answers,
              merchantContext,
              deadlineAt: Math.min(
                execution.deadlineAt - 1000,
                Date.now() + INTERACTIVE_MERCHANT_BLOCKING_BUDGET_MS,
              ),
              signal,
            }),
          true,
        ),
        outcome: "blocking",
      };
    } else {
      const approved = result.items.map(merchantOf);
      const named = approved.flatMap((merchant, index) =>
        merchant ? [index] : [],
      );
      // Evidence counts only for exactly the merchants that were approved.
      const overlapped =
        evidence !== undefined &&
        evidence.merchants.length === approved.length &&
        evidence.merchants.every(
          (merchant, index) => merchant === approved[index],
        );
      const verdictsPromise = !named.length
        ? Promise.resolve(result.items.map(() => null))
        : overlapped
          ? evidence!.verdicts
          : verifyMerchantSources({
              body,
              items: result.items,
              answers: request.answers,
              thinkingLevelForModel: analyzeExpenseThinkingLevel,
            });
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      const verdicts = await Promise.race([
        verdictsPromise,
        new Promise<null>((resolve) => {
          graceTimer = setTimeout(
            () => resolve(null),
            INTERACTIVE_MERCHANT_EVIDENCE_GRACE_MS,
          );
        }),
      ]);
      clearTimeout(graceTimer);
      evidenceUse = !named.length
        ? "none"
        : verdicts === null
          ? "background"
          : overlapped
            ? "overlapped"
            : "after_approval";
      const since = new Date(requestStartedAt).toISOString();
      if (verdicts === null) {
        // The transaction is answered now; its merchant identity is settled
        // on the saved row once the evidence is in.
        runInBackground(
          verdictsPromise.then((late) =>
            completeDeferredMerchantIdentity({
              items: result.items,
              verdicts: late,
              deferred: named,
              merchantContext,
              lookup: merchantLookup,
              since,
              timeoutMs: INTERACTIVE_MERCHANT_BACKGROUND_BUDGET_MS,
            }),
          ),
        );
        merchant = { items: result.items, outcome: "deferred" };
      } else {
        let deferred: number[] = [];
        const items = await enrichVerifiedInteractiveItems(
          result.items,
          async (items) => {
            const resolved = await resolveInteractiveMerchantIdentity({
              items,
              verdicts,
              merchantContext,
              lookup: merchantLookup,
              budgetMs: Math.min(
                INTERACTIVE_MERCHANT_INLINE_BUDGET_MS,
                execution.deadlineAt - 1000 - Date.now(),
              ),
            });
            deferred = resolved.deferred;
            return resolved.items;
          },
          true,
        );
        if (deferred.length) {
          runInBackground(
            completeDeferredMerchantIdentity({
              items: result.items,
              verdicts,
              deferred,
              merchantContext,
              lookup: merchantLookup,
              since,
              timeoutMs: INTERACTIVE_MERCHANT_BACKGROUND_BUDGET_MS,
            }),
          );
        }
        merchant = {
          items,
          outcome: deferred.length ? "deferred" : "completed",
        };
      }
    }
    // USD that stands in for a currency nobody chose is marked, so that the
    // save does not store it as the user's own.
    const items = currencyIsFallback
      ? merchant.items.map((item, index) => {
          const { amount, explicitFields, destination } = result.items[index];
          const spaceId = destination.householdId ?? "personal";
          // A text that only shows "$" does not state USD, unless the user
          // has been asked since.
          const isStated = explicitFields.includes("currency") &&
            (item.currency !== context.currency ||
              request.answers.length > 0 ||
              !unresolvedCurrencyMarkerInText({
                text: source.text,
                currency: context.currency,
                contextCurrency: null,
                transactionAmount: { amount },
              }));
          return isStated ||
              destination.accountId !== null ||
              context.wallets.some(
                (wallet) =>
                  wallet.id === context.defaultWalletId &&
                  wallet.spaceId === spaceId,
              )
            ? item
            : { ...item, currencyIsFallback: true };
        })
      : merchant.items;
    const path = typeof approvalPath === "string" ? approvalPath : "none";
    console.log("[analyze-expense][interactive]", {
      ...diagnosticContext,
      stage: "complete",
      elapsedMs: Date.now() - startedAt,
      requestElapsedMs: Date.now() - requestStartedAt,
      // Where the time went: setup before this handler, the destination
      // context, the model readings, then merchant identity.
      setupElapsedMs: startedAt - requestStartedAt,
      contextElapsedMs,
      analysisElapsedMs,
      modelCalls: readerCalls.length,
      merchantElapsedMs: Date.now() - merchantStartedAt,
      merchantOutcome: merchant.outcome,
      approvalPath: path,
      itemCount: items.length,
      correction: result.requireCorrection,
    });
    // TEMPORARY (speed check): one line per request showing whether each
    // speed measure did its part. Numbers and fixed enums only; never input,
    // output or names. Remove once the timings are confirmed.
    console.log(
      "[analyze-expense][speed]",
      JSON.stringify({
        requestId,
        source: source.audio ? "audio" : source.image ? "image" : "text",
        totalMs: Date.now() - requestStartedAt,
        setupMs: startedAt - requestStartedAt,
        contextMs: contextElapsedMs,
        analysisMs: analysisElapsedMs,
        merchantMs: Date.now() - merchantStartedAt,
        path,
        // Per model call: when it finished, how long it took, how large its
        // rules and token counts were, and which capacity served it.
        readers: readerCalls,
        // The merchant side call: started this long into the analysis, took
        // this long, and whether it was ready when the readers agreed.
        merchantEvidence: {
          use: evidenceUse,
          startedAtMs: evidence?.startedAtMs ?? -1,
          ms: evidence?.elapsedMs ?? -1,
          outcome: merchant.outcome,
        },
        vertex: vertex.log,
      }),
    );
    return {
      success: true,
      data: { ...publicResult, items, isAnalyzed: !result.requireCorrection },
    };
  };
  if (!stream) {
    try {
      return new Response(
        JSON.stringify(
          await awaitWithHardTimeout(
            run,
            execution.deadlineAt - Date.now(),
            "Analysis timed out",
            parentSignal,
          ),
        ),
        {
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    } catch (error) {
      const failure = interactiveAnalysisFailure(error);
      console.error(
        "[analyze-expense] Interactive analysis failed:",
        {
          ...diagnosticContext,
          code: failure.code,
          status: failure.status,
        },
        error,
      );
      await reportInteractiveAnalysisFailure({
        error,
        code: failure.code,
        stream: false,
        userId: merchantContext.userId,
        signal: execution.signal,
      });
      return errorResponse(failure.error, failure.status, failure.code);
    }
  }
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          controller.enqueue(
            encoder.encode(
              formatSSEEvent("progress", {
                stage: "started",
                message: "Checking transaction details...",
              }),
            ),
          );
          const result = await awaitWithHardTimeout(
            run,
            execution.deadlineAt - Date.now(),
            "Analysis timed out",
            parentSignal,
          );
          if (closed) return;
          controller.enqueue(
            encoder.encode(formatSSEEvent("complete", result)),
          );
        } catch (error) {
          if (closed) return;
          const failure = interactiveAnalysisFailure(error);
          console.error(
            "[analyze-expense] Interactive streaming analysis failed:",
            {
              ...diagnosticContext,
              code: failure.code,
              status: failure.status,
            },
            error,
          );
          controller.enqueue(encoder.encode(formatSSEEvent("error", failure)));
          await reportInteractiveAnalysisFailure({
            error,
            code: failure.code,
            stream: true,
            userId: merchantContext.userId,
            signal: execution.signal,
          });
        } finally {
          if (!closed) {
            closed = true;
            controller.close();
          }
        }
      },
      cancel() {
        closed = true;
        streamAbort.abort(new DOMException("Stream cancelled", "AbortError"));
      },
    }),
    {
      headers: {
        ...corsHeaders,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      },
    },
  );
}

const CATEGORY_CACHE_TTL_MS = 2 * 60 * 1000;
const PREFERENCE_CACHE_TTL_MS = 60 * 1000;

const allowedCategoriesCache = new Map<
  string,
  {
    customCategories: UserCategoryRow[];
    hiddenCategories: UserHiddenCategoryRow[];
    expiresAt: number;
  }
>();

const categoryPreferencesCache = new Map<
  string,
  {
    preferences: UserCategoryPreferenceRow[];
    expiresAt: number;
  }
>();

const ANALYZE_PRIMARY_MODEL_NAME = "gemini-3.5-flash-lite";
// Reported with legacy analysis failures: the next model that path tries.
const ANALYZE_FALLBACK_MODEL_NAME = "gemini-3.8-flash";

/**
 * Formats an SSE event message
 */
function formatSSEEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function resolveProgressMessage(
  event: ProgressEvent,
  body: AnalyzeRequestBody,
): string {
  if (typeof event.message === "string" && event.message.trim().length > 0) {
    return event.message;
  }

  if (body.image) {
    switch (event.type) {
      case "started":
        return "Reading receipt image...";
      case "processing_vision":
        return "Analyzing receipt details...";
      default:
        return "Analyzing receipt...";
    }
  }

  switch (event.type) {
    case "started":
      return "Starting analysis...";
    case "extracting_text":
      return "Extracting text...";
    case "analyzing_chunk":
      return "Analyzing transactions...";
    case "processing_vision":
      return "Analyzing scanned document...";
    case "complete":
      return "Finalizing results...";
    default:
      return "Processing...";
  }
}

function mapProgressEvent(
  event: ProgressEvent,
  body: AnalyzeRequestBody,
): Record<string, unknown> {
  return {
    stage: event.type,
    message: resolveProgressMessage(event, body),
    currentItem: event.current,
    totalItems: event.total,
  };
}

/** Read as the attachment analysis reads it: by type, else by file name. */
function isPdfAttachment(attachments: AnalyzeRequestBody["attachments"]) {
  const attachment = Array.isArray(attachments) ? attachments[0] : undefined;
  return (
    String(attachment?.contentType ?? "")
      .toLowerCase()
      .includes("application/pdf") ||
    String(attachment?.filename ?? "").toLowerCase().endsWith(".pdf")
  );
}

function collapseReceiptItems(
  items: any[] | undefined,
  _body: AnalyzeRequestBody,
): any[] | undefined {
  // Source extraction establishes single-receipt versus distinct-payment rows.
  // Description words and arithmetic cannot authorize merging financial rows.
  return items;
}

function resolveErrorCode(status: number): string {
  if (status === 401 || status === 403) return "UNAUTHORIZED";
  if (status === 404) return "NOT_FOUND";
  if (status === 503) return "AI_TEMPORARILY_UNAVAILABLE";
  if (status >= 500) return "SERVER_ERROR";
  return "VALIDATION_ERROR";
}

function errorResponse(message: string, status = 400, code?: string): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error: message,
      code: code ?? resolveErrorCode(status),
      status,
    }),
    {
      status,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    },
  );
}

function statusForErrorCode(code?: string): number {
  switch (code) {
    case "UNAUTHORIZED":
      return 401;
    case "NOT_FOUND":
      return 404;
    case "AI_TEMPORARILY_UNAVAILABLE":
      return 503;
    case "SERVER_ERROR":
      return 500;
    default:
      return 400;
  }
}

function resolveAnalyzeResultCode(result: AnalyzeRequestBody | any): string {
  if (typeof result?.code === "string" && result.code.trim().length > 0) {
    return result.code.trim().toUpperCase();
  }
  return resolveErrorCode(result?.status ?? 400);
}

function getElapsedMs(startedAt: number): number {
  return Date.now() - startedAt;
}

function logStage(stage: string, startedAt: number) {
  console.log(
    `[analyze-expense][timing] stage=${stage} elapsed_ms=${getElapsedMs(
      startedAt,
    )}`,
  );
}

async function awaitWithHardTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  signal?: AbortSignal,
): Promise<T> {
  return await runWithTimeout({ operation, timeoutMs, timeoutMessage, signal });
}

async function getCategoryRowsCached(params: {
  supabase: any;
  userId: string;
}): Promise<{
  customCategories: UserCategoryRow[];
  hiddenCategories: UserHiddenCategoryRow[];
}> {
  const now = Date.now();
  const cached = allowedCategoriesCache.get(params.userId);
  if (cached && cached.expiresAt > now) return cached;

  const [customCategories, hiddenCategories] = await Promise.all([
    fetchUserCustomCategories({
      supabase: params.supabase,
      userId: params.userId,
    }),
    fetchUserHiddenCategories({
      supabase: params.supabase,
      userId: params.userId,
    }),
  ]);
  const result = {
    customCategories,
    hiddenCategories,
    expiresAt: now + CATEGORY_CACHE_TTL_MS,
  };
  allowedCategoriesCache.set(params.userId, result);
  return result;
}

async function getCategoryPreferencesCached(params: {
  supabase: any;
  userId: string;
}): Promise<UserCategoryPreferenceRow[]> {
  const now = Date.now();
  const cached = categoryPreferencesCache.get(params.userId);
  if (cached && cached.expiresAt > now) {
    return [...cached.preferences];
  }

  let preferences: UserCategoryPreferenceRow[];
  try {
    preferences = await fetchUserCategoryPreferences({
      supabase: params.supabase,
      userId: params.userId,
      limit: 60,
      failOnError: true,
    });
  } catch {
    // A failed read says nothing about the user. It is answered as "none",
    // as before, but never kept: the read may have been made with a token
    // nobody has verified yet (see bearerTokenSubject), and a kept empty
    // answer would hide this user's preferences from their own next request.
    return [];
  }

  categoryPreferencesCache.set(params.userId, {
    preferences,
    expiresAt: now + PREFERENCE_CACHE_TTL_MS,
  });

  return [...preferences];
}

async function getCategoryRemaps(params: {
  supabase: any;
  userId: string;
}): Promise<UserCategoryRemapRow[]> {
  return fetchUserCategoryRemaps({
    supabase: params.supabase,
    userId: params.userId,
    limit: 80,
  });
}

/**
 * Creates a readable stream that sends SSE events during analysis
 */
function createSSEStream(
  body: AnalyzeRequestBody,
  geminiApiKey: string,
  merchantContext: MerchantAnalysisContext,
  execution: AnalyzeExpenseExecutionOptions & { deadlineAt: number },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const streamAbort = new AbortController();
  const parentSignal = execution.signal
    ? AbortSignal.any([execution.signal, streamAbort.signal])
    : streamAbort.signal;
  let closed = false;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        // Create progress callback that sends SSE events
        const onProgress: ProgressCallback = (event: ProgressEvent) => {
          if (closed) return;
          const payload = mapProgressEvent(event, body);
          const sseMessage = formatSSEEvent("progress", payload);
          controller.enqueue(encoder.encode(sseMessage));
        };

        // Run analysis with progress callback and a hard timeout.
        const result = await awaitWithHardTimeout(
          (signal) =>
            runEnrichedTransactionAnalysis({
              execution: {
                deadlineAt: execution.deadlineAt,
                signal,
                categoryResolver: execution.categoryResolver,
                ...(execution.importCurrency === undefined
                  ? {}
                  : { importCurrency: execution.importCurrency }),
              },
              body,
              apiKey: geminiApiKey,
              merchantContext,
              merchantDeadlineAt: execution.deadlineAt - 1000,
              onProgress,
              transformItems: (items) => {
                return collapseReceiptItems(items, body) ?? items;
              },
            }),
          execution.deadlineAt - Date.now(),
          "Analysis timed out after 180 seconds",
          parentSignal,
        );

        if (closed) return;
        // Send final result as complete event
        if (result.success) {
          const completeData = {
            success: true,
            data: {
              items: result.items,
              isAnalyzed: true,
              language: result.language,
              diagnostics: result.diagnostics,
            },
          };
          controller.enqueue(
            encoder.encode(formatSSEEvent("complete", completeData)),
          );
        } else {
          const code = resolveAnalyzeResultCode(result);
          controller.enqueue(
            encoder.encode(
              formatSSEEvent("error", {
                success: false,
                error: result.error,
                code,
                status: result.status ?? statusForErrorCode(code),
              }),
            ),
          );
          await reportAnalyzeResultFailure(
            { ...result, status: result.status ?? statusForErrorCode(code) },
            { stream: true, userId: merchantContext.userId },
          );
          if (closed) return;
        }

        closed = true;
        controller.close();
      } catch (error) {
        if (closed) return;
        const message = error instanceof Error ? error.message : String(error);
        await reportVertexAiFailure({
          functionName: "analyze-expense",
          error,
          phase: "streaming_analysis",
          modelName: ANALYZE_PRIMARY_MODEL_NAME,
          severity: analysisFailureSeverity(error),
          code: message.includes("timed out")
            ? "ANALYSIS_TIMEOUT"
            : "ANALYSIS_FAILED",
          retryable: true,
          persistence: "not_persisted",
          userId: merchantContext.userId,
          context: {
            fallbackModelName: ANALYZE_FALLBACK_MODEL_NAME,
            stream: true,
            hasImage: !!body.image,
            hasAudio: !!body.audio,
            hasAttachments:
              Array.isArray(body.attachments) && body.attachments.length > 0,
            hasText:
              typeof body.text === "string" && body.text.trim().length > 0,
          },
        });
        if (closed) return;
        const code = resolveErrorCode(500);
        controller.enqueue(
          encoder.encode(
            formatSSEEvent("error", {
              success: false,
              error: message,
              code,
              status: statusForErrorCode(code),
            }),
          ),
        );
        closed = true;
        controller.close();
      }
    },
    cancel() {
      closed = true;
      streamAbort.abort(new DOMException("Stream cancelled", "AbortError"));
    },
  });
}

Deno.serve(
  withCors(async (req: Request) => {
    // Handle CORS preflight
    if (req.method === "OPTIONS") {
      return new Response("ok", { headers: corsHeaders });
    }

    try {
      const requestStartedAt = Date.now();
      if (req.method !== "POST") {
        return errorResponse("Method not allowed. Use POST.", 405);
      }

      const url = new URL(req.url);
      const isStreamMode = url.searchParams.get("stream") === "true";
      const analysisDeadlineAt =
        requestStartedAt + (isStreamMode ? 180000 : 140000);

      let body: InteractiveAnalyzeBody;
      let interactive: InteractiveRequest | null;
      let captureDefaults: AiCaptureDefaults | null;
      let legacyCaptureDefaults: AiCaptureDefaults | null = null;
      try {
        body = await req.json();
        captureDefaults = parseAiCaptureDefaults(body.captureContext);
        if (!captureDefaults && body.captureDefaults != null) {
          // Desktop names the same capture clock `captureDefaults`. It was
          // ignored before, so an unusable value is still ignored, not rejected.
          try {
            legacyCaptureDefaults = parseAiCaptureDefaults(
              body.captureDefaults,
            );
          } catch {
            legacyCaptureDefaults = null;
          }
        }
        interactive = parseInteractiveRequest(body.interactive);
        if (interactive) parseInteractiveSource(body);
        parseInteractiveDestinationPolicy(body.destinationPolicy);
      } catch (_error) {
        return errorResponse("Invalid analysis request", 400);
      }
      const interactiveDefaultCurrency =
        (captureDefaults ?? legacyCaptureDefaults)?.currency ??
        body.currency?.trim().toUpperCase();

      const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY");
      const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
      const SUPABASE_ANON_KEY = supabasePublishableKey();
      const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();

      if (
        (!interactive && !GEMINI_API_KEY) ||
        !SUPABASE_URL ||
        !SUPABASE_ANON_KEY
      ) {
        await reportEdgeFunctionError({
          functionName: "analyze-expense",
          error: new Error("Server configuration error"),
          code: "SERVER_CONFIGURATION_MISSING",
          phase: "configuration",
        });
        return errorResponse("Server configuration error", 500);
      }

      const jobRequest = body as typeof body & {
        fileImportJobId?: string;
        fileImportLease?: string;
      };
      const authHeader = req.headers.get("Authorization") || "";
      // The import worker has no session: it proves itself below with the
      // internal key and its lease on the job. Everyone else needs a session.
      if (!authHeader && !jobRequest.fileImportJobId) {
        return errorResponse("Unauthorized", 401, "UNAUTHORIZED");
      }

      // Verify the caller and enrich context safely under RLS.
      let supabaseAuthed = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
          detectSessionInUrl: false,
        },
        global: {
          headers: authHeader ? { Authorization: authHeader } : {},
        },
      });

      let callerId: string;
      const preferredCurrencyReader = SUPABASE_SERVICE_ROLE_KEY
        ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
            auth: {
              autoRefreshToken: false,
              persistSession: false,
              detectSessionInUrl: false,
            },
            global: {
              headers: { "X-Client-Info": "moneko-analyze-expense" },
            },
          })
        : supabaseAuthed;
      // Reads made with the caller's own JWT: PostgREST verifies it and RLS
      // limits every row to its owner. Do not load automatic category history
      // for the source-verified path, which never uses it.
      const loadUserScopedReads = (
        userId: string,
        authed: typeof supabaseAuthed,
      ) => {
        const reads = Promise.all([
          getCategoryRowsCached({ supabase: authed, userId }),
          interactive
            ? Promise.resolve([])
            : getCategoryPreferencesCached({ supabase: authed, userId }),
          getCategoryRemaps({ supabase: authed, userId }),
          fetchConfirmedCategoryPreferences({ supabase: authed, userId }),
        ] as const);
        reads.catch(() => {}); // Awaited (and surfaced) below.
        return reads;
      };
      const loadCatalog = (userId: string) => {
        if (!interactive) return undefined;
        const catalog = loadInteractiveDestinationCatalog(
          supabaseAuthed,
          userId,
        );
        catalog.catch(() => {}); // Awaited (and surfaced) by the analysis run.
        return catalog;
      };
      // RLS-scoped reads start concurrently with the Auth user check, keyed by
      // the token's own subject. Nothing they return is used unless Auth
      // confirms the same caller; privileged reads wait for that confirmation.
      const claimedUserId = jobRequest.fileImportJobId
        ? null
        : bearerTokenSubject(authHeader);
      const early = claimedUserId
        ? {
            userId: claimedUserId,
            userScoped: loadUserScopedReads(claimedUserId, supabaseAuthed),
            catalog: loadCatalog(claimedUserId),
          }
        : null;
      try {
        prewarmVertexAccessToken(getVertexAiConfigFromEnv());
      } catch {
        // Missing configuration is reported by the first model call.
      }
      if (jobRequest.fileImportJobId) {
        const internal = await authenticateInternalSecret(req);
        if (
          !internal.success ||
          !SUPABASE_SERVICE_ROLE_KEY ||
          interactive ||
          body.attachments?.length !== 1 ||
          body.attachments[0].contentType !== "application/pdf"
        ) {
          return errorResponse(
            "Unauthorized import worker",
            403,
            "UNAUTHORIZED",
          );
        }
        const workerClient = createClient(
          SUPABASE_URL,
          SUPABASE_SERVICE_ROLE_KEY,
          {
            auth: {
              persistSession: false,
              autoRefreshToken: false,
              detectSessionInUrl: false,
            },
          },
        );
        const { data: job, error } = await workerClient
          .from("file_import_jobs")
          .select("user_id")
          .eq("id", jobRequest.fileImportJobId)
          .eq("lease", jobRequest.fileImportLease ?? "")
          .eq("format", "pdf")
          .eq("status", "processing")
          .gt("lease_until", new Date().toISOString())
          .maybeSingle();
        if (error || !job)
          return errorResponse("Import lease expired", 403, "UNAUTHORIZED");
        callerId = job.user_id;
        supabaseAuthed = workerClient;
      } else {
        // Naming the token keeps the check off the client's session lock, for
        // which the reads above would wait.
        const { data, error } = await supabaseAuthed.auth.getUser(
          claimedUserId ? authHeader.slice("Bearer ".length).trim() : undefined,
        );
        if (error || !data.user?.id)
          return errorResponse("Unauthorized", 401, "UNAUTHORIZED");
        callerId = data.user.id;
      }
      // A verified session, or the stored owner of the leased import job.
      recordEdgeErrorAffectedUser(callerId);
      logStage("auth_get_user", requestStartedAt);
      if (body.userId && body.userId !== callerId) {
        return errorResponse("userId mismatch", 401, "UNAUTHORIZED");
      }
      const confirmedEarly = early?.userId === callerId ? early : null;
      if (early && !confirmedEarly) {
        // Never reuse anything read for an unconfirmed identity, including a
        // cache entry its still-running read would write after this point.
        const evict = () => {
          allowedCategoriesCache.delete(early.userId);
          categoryPreferencesCache.delete(early.userId);
        };
        evict();
        early.userScoped.then(evict, evict);
      }
      const userScoped =
        confirmedEarly?.userScoped ??
        loadUserScopedReads(callerId, supabaseAuthed);
      const catalog = confirmedEarly
        ? confirmedEarly.catalog
        : loadCatalog(callerId);
      body.userId = callerId;
      body.preferredTimezone = undefined;
      const logoDevSecretKey = Deno.env.get("LOGO_DEV_SECRET_KEY") ?? "";
      // The import wizards and the import worker send a PDF alone. Its rows
      // are read in the currency chosen for the import, else the saved one,
      // else none: they are not given USD. A capture on Home, which carries
      // its context, has to say that it reviews such rows; without that it
      // would lose them.
      const isDocumentImport =
        !interactive &&
        (body.reviewMissingCurrency === true
          ? Array.isArray(body.attachments) && body.attachments.length > 0
          : !captureDefaults &&
            !legacyCaptureDefaults &&
            isPdfAttachment(body.attachments));
      let currencyReadError: unknown = null;
      const onCurrencyError = (error: unknown) => {
        currencyReadError = error;
        console.warn(
          "[analyze-expense] Preferred currency lookup failed",
          error,
        );
      };
      // A document without a conversation keeps its own order: the saved
      // currency before a bare `currency`.
      const chosenCurrency =
        !interactive && Array.isArray(body.attachments) && body.attachments.length > 0
          ? undefined
          : interactiveDefaultCurrency;
      // Privileged reads start only now, for the caller Auth confirmed.
      const [
        currencyRead,
        preferenceRead,
        categoryRead,
        aiChoiceRead,
      ] = await runWithTimeout(
        {
          timeoutMs: Math.min(15000, analysisDeadlineAt - Date.now()),
          timeoutMessage: "Analysis context timed out",
          signal: req.signal,
          operation: () =>
            Promise.allSettled([
              isDocumentImport
                ? findImportCurrency({
                    supabase: preferredCurrencyReader,
                    userId: callerId,
                    chosenCurrency: interactiveDefaultCurrency,
                    onError: onCurrencyError,
                  }).then((currency) => ({ currency, isFallback: false }))
                : loadUserCurrency({
                    supabase: preferredCurrencyReader,
                    userId: callerId,
                    chosenCurrency,
                    fallbackCurrency: body.currency,
                    onError: onCurrencyError,
                  }),
              preferredCurrencyReader
                .from("user_contacts")
                .select("preferred_timezone, preferred_language")
                .eq("user_id", callerId)
                .order("id", { ascending: false })
                .limit(1)
                .maybeSingle(),
              Promise.all([
                userScoped,
                // Null, without reading anything, unless the category
                // resolver is switched on for this user.
                openCategoryResolverSession({
                  supabase: preferredCurrencyReader,
                  userId: callerId,
                }),
              ]).then(
                ([[rows, preferences, remaps, confirmed], resolver]) =>
                  [rows, preferences, remaps, confirmed, resolver] as const,
              ),
              readAiProcessingChoice(preferredCurrencyReader, callerId),
            ] as const),
        },
      );
      if (aiChoiceRead.status === "rejected") throw aiChoiceRead.reason;
      if (aiChoiceRead.value === false) {
        return errorResponse(
          "AI processing is turned off for this account.",
          403,
          AI_PROCESSING_OFF,
        );
      }
      if (currencyRead.status === "rejected") throw currencyRead.reason;
      const importCurrency = isDocumentImport
        ? { importCurrency: currencyRead.value.currency }
        : {};
      body.currency = currencyRead.value.currency ?? undefined;
      // An unread currency is not "none": a conversation retries rather than
      // reading the entry in USD.
      const preferenceError =
        (preferenceRead.status === "rejected"
          ? preferenceRead.reason
          : preferenceRead.value.error) ??
        (interactive ? currencyReadError : null);
      const contact =
        preferenceRead.status === "fulfilled"
          ? preferenceRead.value.data
          : null;
      if (preferenceError) {
        console.warn(
          "[analyze-expense] Language/timezone preference lookup failed",
          preferenceError,
        );
        if (interactive) {
          await reportEdgeFunctionError({
            functionName: "analyze-expense",
            error: preferenceError,
            severity: "warning",
            code: "PREFERENCE_READ_FAILED",
            phase: "preference_read",
            retryable: true,
            persistence: "not_persisted",
            userId: callerId,
          });
          return errorResponse(
            "Unable to load analysis language preference",
            503,
            "AI_TEMPORARILY_UNAVAILABLE",
          );
        }
      } else {
        body.language = resolveAiResponseLanguage(
          contact?.preferred_language,
          body.language,
        );
        body.preferredTimezone = normalizePreferredTimezone(
          contact?.preferred_timezone,
        );
      }
      body = applyAiCaptureDefaults(
        body,
        captureDefaults ??
          (legacyCaptureDefaults && {
            ...legacyCaptureDefaults,
            // Keep the stored timezone when the desktop clock carries none.
            preferredTimezone:
              legacyCaptureDefaults.preferredTimezone ?? body.preferredTimezone,
          }),
      );
      if (categoryRead.status === "rejected") {
        console.error(
          "[analyze-expense] Failed to load user categories/preferences:",
          categoryRead.reason,
        );
        await reportEdgeFunctionError({
          functionName: "analyze-expense",
          error: categoryRead.reason,
          severity: "warning",
          code: "CATEGORY_CONTEXT_UNAVAILABLE",
          phase: "category_context",
          retryable: true,
          persistence: "not_persisted",
          userId: callerId,
        });
        return errorResponse(
          "Category context is temporarily unavailable. Please retry.",
          503,
          "CATEGORY_CONTEXT_UNAVAILABLE",
        );
      }
      const [
        categoryRows,
        preferences,
        remaps,
        confirmedPreferences,
        categoryResolver,
      ] = categoryRead.value;
      const merged = mergeAllowedCategories({ ...categoryRows, remaps });
      body.allowedExpenseCategories = merged.expenseCategories;
      body.allowedIncomeCategories = merged.incomeCategories;
      body.supportedExpenseCategories = [...merged.supportedExpenseSet];
      body.supportedIncomeCategories = [...merged.supportedIncomeSet];
      body.automaticExpenseCategories = [...merged.automaticExpenseSet];
      body.automaticIncomeCategories = [...merged.automaticIncomeSet];
      body.categoryPreferences = preferences;
      body.categoryRemaps = remaps;
      body.confirmedCategoryPreferences = confirmedPreferences;
      logStage("category_context_loading", requestStartedAt);

      if (interactive) {
        return await interactiveAnalysisResponse(
          body,
          interactive,
          supabaseAuthed,
          {
            supabase: preferredCurrencyReader,
            userId: callerId,
            logoDevSecretKey,
            preferredTimezone: body.preferredTimezone,
          },
          interactiveDefaultCurrency,
          currencyRead.value.isFallback,
          isStreamMode,
          { deadlineAt: requestStartedAt + 140000, signal: req.signal },
          categoryResolver,
          catalog,
          requestStartedAt,
        );
      }

      // Learned preferences and past choices belong to one space. The requested
      // household is used for them only once this request has proved the caller
      // is a member; until then the space is unknown (undefined).
      let verifiedHouseholdId: string | null | undefined = body.householdId
        ? undefined
        : null;
      let membershipChecked = false;

      // In household mode, provide the household member list to the model so it can
      // reliably resolve payer/splits by userId (without exposing IDs to end users).
      if (
        body.householdId &&
        !body.isPortfolio &&
        (!Array.isArray(body.householdMembers) ||
          body.householdMembers.length === 0)
      ) {
        const { data: membership, error: membershipError } =
          await supabaseAuthed
            .from("household_members")
            .select("id")
            .eq("household_id", body.householdId)
            .eq("user_id", callerId)
            .maybeSingle();
        membershipChecked = true;

        if (!membershipError && membership?.id) {
          if (typeof body.householdId === "string") {
            verifiedHouseholdId = body.householdId;
          }
          const canAdminRead = !!SUPABASE_SERVICE_ROLE_KEY;
          const reader = canAdminRead
            ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY!, {
                auth: {
                  autoRefreshToken: false,
                  persistSession: false,
                  detectSessionInUrl: false,
                },
                global: {
                  headers: { "X-Client-Info": "moneko-analyze-expense" },
                },
              })
            : supabaseAuthed;

          // household_members.user_id references auth.users, so the names
          // cannot be embedded from it; the helper reads them separately.
          const members = await loadHouseholdMembersWithNames(
            reader,
            body.householdId,
          );
          if (members && members.length > 0) {
            body.householdMembers = members.map((member) => ({
              userId: member.user_id,
              userName: member.users?.full_name ?? null,
            }));
          }
          logStage("household_enrichment", requestStartedAt);
        }
      }

      if (
        categoryResolver &&
        !membershipChecked &&
        typeof body.householdId === "string" &&
        body.householdId
      ) {
        // The check above is skipped for portfolio spaces and client-supplied
        // member lists; the resolver still needs the space verified.
        const { data: membership, error: membershipError } =
          await supabaseAuthed
            .from("household_members")
            .select("id")
            .eq("household_id", body.householdId)
            .eq("user_id", callerId)
            .maybeSingle();
        if (!membershipError && membership?.id) {
          verifiedHouseholdId = body.householdId;
        }
      }
      const categoryResolverExecution = categoryResolver
        ? {
            categoryResolver: {
              session: categoryResolver,
              householdId: verifiedHouseholdId,
            },
          }
        : {};

      if (isStreamMode) {
        console.log("[analyze-expense] Starting SSE streaming mode");

        const stream = createSSEStream(
          body,
          GEMINI_API_KEY!,
          {
            supabase: preferredCurrencyReader,
            userId: callerId,
            logoDevSecretKey,
            preferredTimezone: body.preferredTimezone,
          },
          {
            deadlineAt: analysisDeadlineAt,
            signal: req.signal,
            ...categoryResolverExecution,
            ...importCurrency,
          },
        );
        return new Response(stream, {
          status: 200,
          headers: {
            ...corsHeaders,
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      }

      let result: any;
      try {
        result = await awaitWithHardTimeout(
          (signal) =>
            runEnrichedTransactionAnalysis({
              body,
              apiKey: GEMINI_API_KEY!,
              execution: {
                deadlineAt: analysisDeadlineAt,
                signal,
                ...categoryResolverExecution,
                ...importCurrency,
              },
              merchantDeadlineAt: analysisDeadlineAt - 1000,
              merchantContext: {
                supabase: preferredCurrencyReader,
                userId: callerId,
                logoDevSecretKey,
                preferredTimezone: body.preferredTimezone,
              },
              transformItems: (items) => {
                logStage("final_category_mapping", requestStartedAt);
                return collapseReceiptItems(items, body) ?? items;
              },
            }),
          analysisDeadlineAt - Date.now(),
          "Analysis timed out after 140 seconds",
          req.signal,
        );
        logStage("analyze_core", requestStartedAt);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = message.includes("timed out") ? 504 : 500;
        if (req.signal.aborted) return errorResponse(message, status);
        await reportVertexAiFailure({
          functionName: "analyze-expense",
          error,
          phase: "analysis_response",
          modelName: ANALYZE_PRIMARY_MODEL_NAME,
          severity: analysisFailureSeverity(error),
          code: status === 504 ? "ANALYSIS_TIMEOUT" : "ANALYSIS_FAILED",
          retryable: true,
          persistence: "not_persisted",
          userId: callerId,
          context: {
            fallbackModelName: ANALYZE_FALLBACK_MODEL_NAME,
            stream: false,
            hasImage: !!body.image,
            hasAudio: !!body.audio,
            hasAttachments:
              Array.isArray(body.attachments) && body.attachments.length > 0,
            hasText:
              typeof body.text === "string" && body.text.trim().length > 0,
          },
        });
        return errorResponse(message, status);
      }

      if (!result.success) {
        const status = result.status || 400;
        await reportAnalyzeResultFailure(
          { ...result, status },
          { stream: false, userId: callerId },
        );
        return errorResponse(
          result.error ?? "Failed to analyze expense",
          status,
          resolveAnalyzeResultCode(result),
        );
      }

      logStage("total", requestStartedAt);

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            items: result.items,
            isAnalyzed: true,
            language: result.language,
            diagnostics: result.diagnostics,
          },
        }),
        {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json" },
        },
      );
    } catch (error) {
      console.error("[analyze-expense] Error:", error);
      await reportEdgeFunctionError({
        functionName: "analyze-expense",
        error,
        code: "UNHANDLED_EXCEPTION",
        phase: "request",
        persistence: "not_persisted",
      });
      return errorResponse("Failed to analyze expense", 500, "SERVER_ERROR");
    }
  }),
);
