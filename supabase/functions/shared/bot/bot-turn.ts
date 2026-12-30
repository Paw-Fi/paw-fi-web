import type { SupabaseClient as SupabaseJsClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { fetchExpensesDirect } from "../expenses-helpers.ts";
import type { CustomSplits } from "../expenses-helpers.ts";
import {
  createOrUpdateBudget,
  resolveFinancialPeriodStartForUser,
  upsertEnvelope,
  upsertEnvelopeAllocation,
  upsertEnvelopeCategoryLink,
} from "../budgets-helpers.ts";
import {
  buildCategoryChart,
  debugLog,
  formatInvokeError,
  normalizeExpensesForTool,
} from "../formatting-helpers.ts";
import { reportVertexAiFailure } from "../report-vertex-ai-failure.ts";
import { isRetryableGeminiError } from "../gemini-retry.ts";
import { buildInternalInvokeHeaders } from "../auth.ts";
import {
  RESERVED_CUSTOM_CATEGORY_NAMES,
  upsertUserCustomCategory,
} from "../user-categories.ts";
import { sanitizeCategoryName } from "../category-colors.ts";
import { normalizePreferredCurrency } from "../user-preferred-currency.ts";
import { BOT_CHAT_MODEL } from "./bot-models.ts";
import { startBotChatTurn } from "./chat-turn.ts";
import { loadFinanceSpaces } from "./finance-rpc.ts";
import { executeFinancialRead, financialReadTool } from "./financial-reads.ts";
import {
  buildRecurrenceRule,
  formatDateInTimeZone,
  normalizeDateInput,
} from "./date-utils.ts";
import {
  getInvokeHttpStatus,
  reportBotBackendError,
  reportBotToolInvokeFailure,
  reportBotToolResultError,
} from "./error-reporting.ts";
import {
  buildGeminiHighDemandMessage,
  buildProcessingFailureMessage,
  createQuickChartShortUrl,
  extractChartMediaUrlFromToolResult,
  extractQuickChartUrl,
  normalizeQuickChartMediaUrl,
  runAnalyzeExpenseWithTimeout,
} from "./media-utils.ts";
import {
  setBotPreferredCurrency,
  setBotPreferredLanguage,
  setBotPreferredSpace,
} from "./preference-tools.ts";
import { setBotPocketFromToolCall } from "./pocket-tools.ts";
import { executeManageRecurringTool } from "./recurring-tool.ts";
import { currencyMarkerOf } from "../currency-normalize.ts";
import {
  addBotMerchantIdentity,
  executeTransactionSave,
  invokeTransactionDelete,
  merchantIdentityBeforeCheck,
  merchantIdentitySaveFields,
  normalizeTransactionToolArgs,
  resolveBotMerchantIdentityFields,
  resolveTransactionToolCurrency,
  resolveTransactionUpdateCurrency,
  savedNotAccessibleInvokeResult,
  saveWaitsForMerchant,
} from "./transaction-tool.ts";
import { runBackgroundTask } from "./http-utils.ts";
import {
  IMPORT_AI_CONCURRENCY,
  mapWithConcurrency,
} from "../bounded-concurrency.ts";
import {
  resolveBotTransactionSelection,
  selectionRefusalResult,
  withSelectedTransaction,
} from "./transaction-selection.ts";
import {
  type BotToolDeclaration,
  buildAddTransactionsBatchTool,
  buildAddTransactionTool,
  buildConfirmBudgetTool,
  buildCreateCustomCategoryTool,
  buildCreateSpaceInviteTool,
  buildCreateSpaceTool,
  buildDeletePocketTool,
  buildDeleteTransactionTool,
  buildDraftBudgetTool,
  buildFinancialInsightTool,
  buildGenerateChartUrlTool,
  buildGetBudgetTool,
  buildGetSpaceInfoTool,
  buildListExpensesTool,
  buildManageRecurringTool,
  buildSetBudgetTool,
  buildSetCurrencyTool,
  buildSetDefaultSpaceTool,
  buildSetLanguageTool,
  buildSetPocketTool,
  buildUpdateSpaceSettingsTool,
  buildUpdateTransactionTool,
  buildWalletTools,
} from "./tool-definitions.ts";
import { buildLanguageOverride } from "../detect-language.ts";
import {
  chosenCurrency,
  hasExplicitTransactionCurrency,
  resolveWalletForTransactionToolCall,
  resolveWalletTransactionCurrency,
} from "./wallet-scope.ts";
import {
  createBotWalletFromToolCall,
  createBotWalletTransferFromToolCall,
  listBotWallets,
  updateBotWalletFromToolCall,
} from "./wallet-tools.ts";
import { routeWalletMutationToolCall } from "./wallet-intent.ts";
import {
  createBotSpace,
  createBotSpaceInvite,
  getBotSpaceInfo,
  updateBotSpaceSettings,
} from "./space-tools.ts";
import { annotateUnsavedAnalysisResult } from "./mutation-claim-guard.ts";
import {
  backendAuthoredAudit,
  buildGroundingRecord,
  createVertexReplyAssessor,
  groundBotReply,
  type ReplyGroundingAudit,
  resolveReplyGroundingMode,
} from "./reply-grounding.ts";
import {
  type BotTurnLedger,
  createBotTurnLedger,
  recordBotToolExecution,
  recordUnexecutedToolCalls,
  summarizeBotTurn,
} from "./turn-ledger.ts";
import {
  appendTurnStatus,
  buildBackendTurnReply,
  coversWholeRequest,
  receiptTransactions,
} from "./save-receipt.ts";
import { createBotOperationKeys } from "./operation-key.ts";
import { type BotOperationClaim, claimBotToolCall } from "./operation-guard.ts";
import type { WriteTransport } from "./write-transport.ts";
import { botMessage } from "./bot-messages.ts";
import {
  toolErrorOf,
  toolFailure,
  toolRefusal,
} from "./tool-errors.ts";
import {
  consolidateDuplicateEnvelopesForBudget,
  normalizeEnvelopeName,
} from "./budget-utils.ts";
import {
  clearPendingBudget,
  coerceNumber,
  getPendingBudget,
  normalizePockets,
  resolveBudgetCurrency,
  resolveBudgetForScope,
  resolveEnvelopeByName,
  setPendingBudget,
} from "./budget-draft.ts";
import {
  applyPreferredSpaceDefaultToToolCall,
  type BotSpaceMeta,
  ensureHouseholdMember,
  hasExplicitBotSpaceScope,
  hasSplitRequest,
  resolveBotSpaceScope,
  resolveHouseholdSplitConfig,
  sanitizeBotToolResultForModel,
  unknownSpaceRefusal,
  upsertBotSpaceMetaFromToolResult,
} from "./household-utils.ts";
import {
  type loadBotCategoryContext,
  startBotRead,
} from "./conversation-context.ts";
import { finalizeBotResponseText } from "./response-finalization.ts";
import {
  buildFinancialInsightArgs,
  isFinancialInsightChartRequested,
  orderFinancialInsightAfterWrites,
  shouldRouteListExpensesToFinancialInsight,
} from "./financial-insight-intent.ts";
import { executeBotFinancialInsight } from "./financial-insight-tool.ts";
import {
  buildListedTransactionRows,
  clearActiveRecurringContext,
  clearLastListedTransactions,
  type LastListedTransaction,
  normalizeLastListedTransactionFromRow,
  type PendingBudgetDraft,
  readLastListedTransactions,
  readLastSavedTransactions,
  saveSessionState,
  type SessionState,
  setActiveRecurringContext,
  setActiveTransactionContext,
  setLastListedTransactions,
  setLastSavedTransactions,
} from "./session-state.ts";

// One chat bot turn, the same on every channel (Telegram, WhatsApp and the
// in-app chat): the model call, the tool loop, the reply check and the final
// text. A channel supplies what only it knows (its context, the tools it
// offers and how to read an attachment) and delivers the outcome.

/** Rows of one batch save whose wallet and split are read at the same time. */
const BATCH_ROWS_READ_AT_ONCE = 10;

/** An attachment the channel has downloaded for analyze_expense. */
export interface BotTurnMedia {
  kind: "image" | "audio" | "file";
  /** Base64 of the file. */
  data: string;
  bytes: Uint8Array;
  contentType: string;
  filename: string;
}

export interface BotTurnOptions {
  /** Function name used in logs and error reports. */
  logPrefix: string;
  traceId?: string;
  supabase: SupabaseJsClient;
  writeTransport: WriteTransport;
  vertexConfig: Parameters<typeof startBotChatTurn>[0]["vertexConfig"];
  internalFunctionKey: string;
  internalKeySource?: string;
  geminiApiKey: string;
  userId: string;
  contactId: string;
  /** The chat_sessions row of this conversation. */
  sessionId: string;
  /** The idempotency key of the incoming message: saves derive their keys from it. */
  operationKeyBase: string;
  userCurrency: string;
  /** Nobody chose `userCurrency`; it is only the default. */
  userCurrencyIsFallback?: boolean;
  userTimezone: string;
  userLang: string;
  userLangLabel: string;
  spaceMap: Map<string, BotSpaceMeta>;
  preferredSpaceId: string | null;
  sessionState: SessionState;
  categories: Awaited<ReturnType<typeof loadBotCategoryContext>>;
  systemInstruction: string;
  history: Parameters<typeof startBotChatTurn>[0]["history"];
  tools: BotToolDeclaration[];
  /** What the model receives as the user's message (with attachment notes). */
  userMessageContent: string;
  /** The user's own words, which the reply check compares the reply with. */
  userMessage: string;
  hasAttachment: boolean;
  /** Reads the attachment an analyze_expense call refers to; null when it refers to none. */
  loadMedia?: (
    args: Record<string, any>,
  ) => Promise<BotTurnMedia | { error: string } | null>;
  debugEnabled: boolean;
  debugNotes: string[];
  /** Receives the turn's ledger as soon as it exists, for interrupted-turn notices. */
  onLedger?: (ledger: BotTurnLedger) => void;
}

export interface BotTurnOutcome {
  /** The reply, with the status lines stating what was and was not stored. */
  text: string;
  /** A chart to send with the reply. */
  mediaUrl: string | null;
  groundingRecord: ReturnType<typeof buildGroundingRecord>;
  ledger: BotTurnLedger;
  /** The turn's state is being stored; the reply does not wait for it. */
  sessionSaved: Promise<void>;
}

export async function runBotTurn(
  options: BotTurnOptions,
): Promise<BotTurnOutcome> {
  const {
    logPrefix,
    traceId,
    supabase,
    writeTransport,
    vertexConfig,
    internalFunctionKey,
    internalKeySource,
    geminiApiKey,
    userId,
    contactId,
    sessionId,
    operationKeyBase,
    userTimezone,
    userLang,
    userLangLabel,
    spaceMap,
    systemInstruction,
    history,
    tools,
    userMessageContent,
    userMessage,
    hasAttachment,
    loadMedia,
    debugEnabled,
    debugNotes,
  } = options;
  const {
    categoryPreferences,
    categoryRemaps,
    allowedExpenseCategories,
    allowedIncomeCategories,
  } = options.categories;
  let { userCurrency, preferredSpaceId, sessionState } = options;
  let userCurrencyIsFallback = options.userCurrencyIsFallback === true;
  const declaredToolNames = new Set(tools.map((tool) => tool.name));
  // A tool call's failure is reported once: where its backend call failed,
  // otherwise from its result.
  let toolCallFailureReported = false;
  const reportToolInvokeFailure = (
    params: Omit<
      Parameters<typeof reportBotToolInvokeFailure>[0],
      "functionName" | "traceId" | "userId"
    >,
  ) => {
    toolCallFailureReported = true;
    return reportBotToolInvokeFailure({
      functionName: logPrefix,
      ...(traceId ? { traceId } : {}),
      userId,
      ...params,
    });
  };

  // Drafts and listed rows a past turn left behind expire; they are cleared
  // before this turn can act on them.
  if (
    !getPendingBudget(sessionState) &&
    sessionState?.moneko_state?.pending_budget
  ) {
    sessionState = clearPendingBudget(sessionState);
    await saveSessionState(
      supabase,
      sessionId,
      sessionState,
      debugNotes,
      debugEnabled,
    );
  }
  const listedAtStart = readLastListedTransactions(sessionState);
  if (!listedAtStart.items && listedAtStart.expired) {
    sessionState = clearLastListedTransactions(sessionState);
    await saveSessionState(
      supabase,
      sessionId,
      sessionState,
      debugNotes,
      debugEnabled,
    );
  }

  const resolveBudgetScope = (
    args: any,
    fallback?: PendingBudgetDraft | null,
  ) => {
    let householdId = (args.space_id ??
      args.spaceId ??
      args.household_id ??
      fallback?.household_id ??
      null) as string | null;
    const householdName = (
      args.space_name ||
      args.spaceName ||
      args.household_name ||
      args.householdName ||
      fallback?.household_name ||
      ""
    )
      .toString()
      .toLowerCase();
    let spaceMeta = householdId ? spaceMap.get(householdId) : undefined;
    if (!spaceMeta && householdName && spaceMap.has(householdName)) {
      spaceMeta = spaceMap.get(householdName);
      householdId = spaceMeta?.id ?? null;
    }
    const resolvedName = spaceMeta?.name || householdName || undefined;
    const isPortfolio = householdId
      ? (spaceMeta?.isPortfolio ?? fallback?.is_portfolio ?? false)
      : false;
    return { householdId, resolvedName, isPortfolio };
  };

  const buildBudgetDraftFromArgs = async (
    args: any,
    fallback?: PendingBudgetDraft | null,
  ) => {
    const amountCandidate = coerceNumber(args.amount);
    const amountMajor = amountCandidate != null && amountCandidate > 0
      ? amountCandidate
      : (fallback?.amount ?? null);
    if (!amountMajor || amountMajor <= 0) {
      return {
        error: "Invalid budget amount",
        failure: toolRefusal("INVALID_ARGUMENT", "Invalid budget amount"),
      };
    }
    // Read as a transaction's currency is. A draft keeps its own until the
    // user names another, also when the model fills in their default one.
    const currency = resolveTransactionToolCurrency(
      fallback && !hasExplicitTransactionCurrency(args)
        ? { ...args, currency: undefined }
        : args,
      {
        currency: fallback?.currency ?? userCurrency,
        currencyEvidenceText: userMessageContent,
      },
    );
    if ("error" in currency) {
      return { error: currency.error, failure: currency };
    }
    const rawDate = typeof args.date === "string" && args.date.trim()
      ? args.date.trim()
      : fallback?.date || formatDateInTimeZone(userTimezone);
    const dateStr = rawDate.slice(0, 10);
    const period_month = await resolveFinancialPeriodStartForUser(
      supabase,
      userId,
      dateStr,
    );
    const { householdId, resolvedName, isPortfolio } = resolveBudgetScope(
      args,
      fallback,
    );
    const pockets = normalizePockets(
      args.pockets ??
        args.pocket_splits ??
        args.envelopes ??
        fallback?.pockets ??
        [],
    );
    const draft: PendingBudgetDraft = {
      amount: amountMajor,
      currency: currency.currency ?? userCurrency,
      date: dateStr,
      period_month,
      household_id: householdId,
      household_name: resolvedName,
      is_portfolio: isPortfolio,
      pockets: pockets.length ? pockets : undefined,
      created_at: new Date().toISOString(),
    };
    return { draft };
  };

  const applyBudgetDraft = async (draft: PendingBudgetDraft) => {
    if (
      draft.household_id &&
      !(await ensureHouseholdMember(supabase, draft.household_id, userId))
    ) {
      return {
        error: "You do not have access to that space",
        failure: toolRefusal(
          "SPACE_ACCESS_DENIED",
          "You do not have access to that space",
        ),
      };
    }

    const total_cents = Math.round(draft.amount * 100);
    const { data: budgetRow, error: budgetErr } = await createOrUpdateBudget(
      supabase,
      userId,
      draft.household_id,
      draft.period_month,
      draft.currency || userCurrency,
      total_cents,
      draft.household_id ? draft.is_portfolio === true : false,
    );
    if (budgetErr || !budgetRow) {
      return {
        error: budgetErr ?? "Failed to save budget",
        failure: toolFailure("BUDGET_SAVE_FAILED", "Failed to save budget"),
      };
    }

    // Case-insensitive mapping + automatic consolidation of duplicate envelopes.
    const envelopeNameMap = await consolidateDuplicateEnvelopesForBudget(
      supabase,
      budgetRow.id,
      draft.period_month,
      debugNotes,
      debugEnabled,
    );

    const pockets = Array.isArray(draft.pockets) ? draft.pockets : [];
    const created: any[] = [];
    // Pockets the database did not store. They are reported, never dropped.
    const notSaved: string[] = [];
    for (const p of pockets) {
      const canonical = envelopeNameMap.get(normalizeEnvelopeName(p.name));
      const pocketName = canonical?.name || p.name;
      const { data: env, error: envErr } = await upsertEnvelope(
        supabase,
        budgetRow.id,
        userId,
        draft.household_id,
        pocketName,
        p.percentage,
        draft.currency || userCurrency,
      );
      if (env && env.id) {
        created.push({ name: pocketName, percentage: p.percentage });
        if (p.color || p.icon) {
          await supabase
            .from("budget_envelopes")
            .update({
              ...(p.color ? { color: p.color } : {}),
              ...(p.icon ? { icon: p.icon } : {}),
              updated_at: new Date().toISOString(),
            })
            .eq("id", env.id);
        }
        for (const cat of p.categories || []) {
          await upsertEnvelopeCategoryLink(supabase, env.id, cat);
        }
        const alloc_cents = Math.round((p.percentage / 100) * total_cents);
        await upsertEnvelopeAllocation(
          supabase,
          env.id,
          draft.period_month,
          alloc_cents,
        );
      } else {
        notSaved.push(pocketName);
        if (envErr && debugEnabled) {
          debugNotes.push(
            `envelope upsert error: ${formatInvokeError(envErr)}`,
          );
        }
      }
    }
    return { budgetRow, pockets: created, notSaved };
  };

  const botChat = startBotChatTurn({
    logPrefix,
    systemInstruction,
    history,
    tools,
    vertexConfig,
  });

  // Send message with timeout and error handling
  let response: any | null = null;
  let finalResponseText = "";
  let modelReplyUnavailable = false;
  try {
    const result = await botChat.send(userMessageContent);
    response = await result.response;
  } catch (e) {
    console.error(`[${logPrefix}] Initial AI call failed:`, e);
    // The user's message is not recorded, only its size.
    await reportVertexAiFailure({
      functionName: logPrefix,
      error: e,
      phase: "initial_ai_response",
      modelName: BOT_CHAT_MODEL,
      ...(isRetryableGeminiError(e)
        ? { severity: "warning" as const, retryable: true }
        : {}),
      userId,
      context: {
        hasAttachment,
        messageLength: typeof userMessageContent === "string"
          ? userMessageContent.length
          : null,
      },
    });
    finalResponseText = isRetryableGeminiError(e)
      ? buildGeminiHighDemandMessage(userLang)
      : buildProcessingFailureMessage(userLang);
    modelReplyUnavailable = true;
    if (debugEnabled) {
      debugNotes.push(`initial-ai-error: ${String(e)}`);
    }
  }

  let functionCalls: any[] | null = response
    ? (response.functionCalls() as any[])
    : null;
  try {
    const walletRouting = await routeWalletMutationToolCall({
      chat: botChat.chat as any,
      response,
      functionCalls,
    });
    response = walletRouting.response;
    functionCalls = walletRouting.functionCalls || [];
    if (walletRouting.routed && functionCalls && functionCalls.length > 0) {
      finalResponseText = "";
      debugLog(debugEnabled, "wallet mutation tool routed", {
        routeMethod: walletRouting.routeMethod,
        reason: walletRouting.reason,
        allowedToolNames: walletRouting.allowedToolNames,
        functionCalls: functionCalls.map((call: any) => call?.name),
      });
    }
  } catch (error) {
    console.error(
      `[${logPrefix}] wallet tool routing failed:`,
      error,
    );
    await reportBotBackendError({
      functionName: logPrefix,
      phase: "wallet_tool_routing",
      ...(traceId ? { traceId } : {}),
      error,
    });
    if (debugEnabled) {
      debugNotes.push(`wallet-routing-error: ${String(error)}`);
    }
  }
  functionCalls = orderFinancialInsightAfterWrites(functionCalls);

  // Tool-call loop (bounded) to support multi-round function calling.
  let toolSucceededAny = false;
  // Ground truth for this turn, built only from tool results.
  const turnLedger = createBotTurnLedger();
  let remainderPending = false;
  // One stable identity per requested save, so this message can never
  // store the same transaction twice.
  const operationKeys = createBotOperationKeys(operationKeyBase);
  options.onLedger?.(turnLedger);
  const assessReply = createVertexReplyAssessor({ vertexConfig });
  const groundingMode = resolveReplyGroundingMode(
    Deno.env.get("BOT_REPLY_GROUNDING_MODE"),
  );
  let groundingAudit: ReplyGroundingAudit | null = null;
  let groundingCorrections = 0;
  let toolIterationBudget = 3;
  let lastToolResult: any = null;
  let lastToolCallName: string | null = null;
  const toolErrorTexts: string[] = [];
  let lastGeneratedChartUrl: string | null = null;
  let lastBudgetPockets: Array<{ name: string; percentage: number }> | null =
    null;
  let toolIterations = 0;
  // The merchant checks of what this turn saved, by merchant. Those of one
  // merchant run one after another, so the next finds what the first looked up.
  const merchantChecks = new Map<string, () => Promise<void>>();
  const addMerchantCheck = (
    name: string | undefined,
    check: () => Promise<void>,
  ) => {
    const merchant = name?.trim().toLowerCase() ?? "";
    const earlier = merchantChecks.get(merchant);
    merchantChecks.set(merchant, earlier ? () => earlier().then(check) : check);
  };

  if (!finalResponseText && response) {
    finalResponseText = response.text();
  }
  if (functionCalls && functionCalls.length > 0) {
    // Ignore optimistic model text while tools are still pending. The durable
    // source of truth for write actions is the tool result, not the first
    // model draft.
    finalResponseText = "";
  }
  while (true) {
    if (
      !functionCalls ||
      functionCalls.length === 0 ||
      toolIterations >= toolIterationBudget
    ) {
      if (functionCalls && functionCalls.length > 0) {
        // The turn's tool limit was reached. These calls never ran: they
        // are recorded as not executed, and the text the model wrote
        // alongside them, before anything happened, is not a reply.
        recordUnexecutedToolCalls(turnLedger, functionCalls);
        finalResponseText = "";
      }
      // No reply reaches the user until an independent multilingual
      // verifier has compared it with what the tools actually did.
      const grounding = await groundBotReply({
        replyText: finalResponseText,
        userMessage,
        ledger: turnLedger,
        assess: assessReply,
        chat: botChat.chat as any,
        language: userLang,
        languageLabel: userLangLabel,
        // A correction is a new user turn, which the model protocol does
        // not allow while tool calls are still unanswered.
        canCorrect: groundingCorrections < 1 &&
          !(functionCalls && functionCalls.length > 0),
        mode: groundingMode,
        modelReplyUnavailable,
        declaredKind: response?.replyKind,
      });
      groundingAudit = grounding.audit;
      if (grounding.status === "tool_calls") {
        groundingCorrections++;
        response = grounding.response;
        functionCalls = grounding.functionCalls;
        finalResponseText = "";
        toolIterationBudget = Math.max(
          toolIterationBudget,
          toolIterations + 1,
        );
        continue;
      }
      finalResponseText = grounding.text;
      break;
    }
    const toolResponses: any[] = [];
    operationKeys.beginModelResponse();
    // Text the model wrote alongside tool calls was written before any of
    // them ran. It is never delivered.
    finalResponseText = "";
    // Transactions found by searching for what the user described. The user's
    // number picks from them once these calls, which still count in the list
    // the user saw before, have run.
    const foundTransactions: LastListedTransaction[] = [];
    const numberFound = (selection: {
      needs_disambiguation: true;
      choices: Array<{ index: number; summary: string }>;
      found?: LastListedTransaction[];
    }) => {
      const { found, ...result } = selection;
      if (!found) return result;
      const offset = foundTransactions.length;
      foundTransactions.push(...found);
      return {
        ...result,
        choices: result.choices.map((choice) => ({
          ...choice,
          index: choice.index + offset,
        })),
      };
    };
    for (const call of functionCalls) {
      let toolResult = {};
      toolCallFailureReported = false;
      applyPreferredSpaceDefaultToToolCall(call, preferredSpaceId);
      const executionToolName = call.name === "list_expenses" &&
          shouldRouteListExpensesToFinancialInsight(call.args)
        ? "financial_insight"
        : call.name;
      debugLog(debugEnabled, "tool call", {
        name: call.name,
        args: call.args,
      });
      // Every exit from this dispatch reaches the bookkeeping below, so each
      // call gets exactly one tool response and one entry in the turn ledger.
      // A change runs only under a durable claim of its operation, so a
      // repeat of this message can never send it a second time.
      let operationClaim: BotOperationClaim | null = null;
      toolDispatch: try {
        if (!declaredToolNames.has(call.name)) {
          toolResult = toolRefusal(
            "TOOL_NOT_AVAILABLE",
            "This tool is not available here.",
          );
          break toolDispatch;
        }
        operationClaim = await claimBotToolCall({
          supabase,
          operationKeys,
          call,
        });
        if (!operationClaim.run) {
          toolResult = operationClaim.result ?? {};
          break toolDispatch;
        }
        writeTransport.begin();
        const unknownSpace = unknownSpaceRefusal(
          call.name,
          call.args,
          spaceMap,
        );
        if (unknownSpace) {
          toolResult = unknownSpace;
        } else if (
          call.name === "read_finances" ||
          call.name === "get_budget"
        ) {
          toolResult = await executeFinancialRead({
            supabase,
            userId,
            currency: userCurrency,
            timezone: userTimezone,
            args: call.name === "get_budget"
              ? { ...call.args, view: "pockets", include_chart: true }
              : call.args || {},
          });
        } else if (call.name === "analyze_expense") {
          const text = typeof call.args?.text === "string"
            ? call.args.text.trim()
            : "";
          // The channel reads the attachment the call refers to; a channel
          // without attachments (the in-app chat) has none to offer.
          const media: BotTurnMedia | { error: string } | null = loadMedia
            ? await loadMedia(call.args || {})
            : call.args?.media && typeof call.args.media === "object"
            ? toolRefusal(
              "MEDIA_UNAVAILABLE",
              "Media analysis is not available here. Provide text to analyze.",
            )
            : null;
          if (media && "error" in media) {
            toolResult = toolErrorOf(media);
          } else if (!media && !text) {
            toolResult = toolRefusal(
              "INVALID_ARGUMENT",
              "Provide either text or an attachment to analyze.",
            );
          } else {
            toolResult = await runAnalyzeExpenseWithTimeout(
              {
                userId,
                // analyze-core reads exactly one input and refuses text with
                // an attachment. A caption is already in the conversation, so
                // the model applies it when it saves the draft.
                ...(media ? analysisMediaFields(media) : { text }),
                currency: userCurrency,
                allowedExpenseCategories,
                allowedIncomeCategories,
                categoryPreferences,
                categoryRemaps,
              },
              geminiApiKey,
              30000,
              ANALYSIS_TIMEOUT_MESSAGES[media ? media.kind : "text"],
              {
                logPrefix,
                preferredTimezone: userTimezone,
                merchantEnrichment: { supabase },
                categorySpaceId: preferredSpaceId,
              },
            );
          }
          toolResult = annotateUnsavedAnalysisResult(toolResult);
        } else if (call.name === "create_custom_category") {
          const transactionType =
            String(call.args?.transaction_type || "expense").toLowerCase() ===
                "income"
              ? "income"
              : "expense";
          const categoryName = sanitizeCategoryName(
            String(call.args?.name || ""),
          );
          if (
            !categoryName ||
            RESERVED_CUSTOM_CATEGORY_NAMES.has(categoryName)
          ) {
            toolResult = toolRefusal(
              "INVALID_ARGUMENT",
              "Invalid category name",
            );
            break toolDispatch;
          }
          try {
            const created = await upsertUserCustomCategory({
              supabase,
              userId,
              categoryName: String(call.args?.name || ""),
              transactionType,
              colorArgb: Number.isFinite(Number(call.args?.color_argb))
                ? Number(call.args?.color_argb)
                : null,
              iconKey: typeof call.args?.icon_key === "string"
                ? call.args.icon_key
                : null,
            });
            const targetList = transactionType === "income"
              ? allowedIncomeCategories
              : allowedExpenseCategories;
            if (!targetList.includes(created.name)) {
              targetList.push(created.name);
              targetList.sort();
            }
            toolResult = {
              success: true,
              category: created.name,
              transaction_type: created.transactionType,
            };
          } catch (error) {
            toolResult = toolFailure(
              "CATEGORY_SAVE_FAILED",
              formatInvokeError(error),
            );
          }
        } else if (call.name === "add_transaction") {
          const { householdId, spaceMeta } = resolveBotSpaceScope(
            call.args,
            spaceMap,
          );

          if (
            householdId &&
            !(await ensureHouseholdMember(supabase, householdId, userId))
          ) {
            toolResult = toolRefusal(
              "SPACE_ACCESS_DENIED",
              "You do not have access to that space",
            );
            break toolDispatch;
          }

          const requestedAccount = await resolveWalletForTransactionToolCall(
            supabase,
            userId,
            householdId,
            call.args,
            logPrefix,
          );
          if (requestedAccount.error) {
            toolResult = toolErrorOf(requestedAccount);
            break toolDispatch;
          }

          const dateStr = normalizeDateInput(
            call.args.date,
            formatDateInTimeZone(userTimezone),
          );
          const normalizedTransaction = normalizeTransactionToolArgs(
            call.args,
            {
              date: dateStr,
              // A marker several currencies share is read against the chosen
              // wallet's currency, otherwise the user's default one.
              currency: chosenCurrency(requestedAccount, userCurrency),
              currencyIsFallback: userCurrencyIsFallback &&
                !requestedAccount.accountId,
              currencyEvidenceText: userMessageContent,
            },
          );
          if (!normalizedTransaction.ok) {
            toolResult = toolErrorOf(normalizedTransaction);
            break toolDispatch;
          }
          const transaction = normalizedTransaction.transaction;
          const currencyResult = resolveWalletTransactionCurrency({
            wallet: requestedAccount,
            walletName: call.args.wallet_name,
            transactionCurrency: transaction.currency,
            fallbackCurrency: userCurrency,
            hasExplicitCurrency: hasExplicitTransactionCurrency(call.args),
          });
          if (currencyResult.error || !currencyResult.currency) {
            toolResult = toolErrorOf(currencyResult);
            break toolDispatch;
          }
          const recurrenceRule = call.args.is_recurring
            ? buildRecurrenceRule(call.args, transaction.date!) || {
              frequency: "monthly",
              interval: 1,
              anchor_date: transaction.date!,
            }
            : null;
          const type = transaction.type;
          const canUseHouseholdSplits = !!householdId &&
            spaceMeta?.isPortfolio !== true;
          const splitConfig = canUseHouseholdSplits
            ? await resolveHouseholdSplitConfig(
              supabase,
              householdId!,
              userId,
              transaction.amount,
              call.args,
            )
            : {};
          if ("error" in splitConfig) {
            toolResult = splitConfig;
            break toolDispatch;
          }

          const saved = await executeTransactionSave(
            supabase,
            internalFunctionKey,
            userId,
            {
              amount: transaction.amount,
              category: transaction.category,
              currency: currencyResult.currency,
              currencyIsFallback: transaction.currencyIsFallback,
              date: transaction.date!,
              description: transaction.description,
              merchant: transaction.merchant,
              merchantSourceText: userMessageContent,
              ...merchantIdentitySaveFields(transaction),
              type,
              householdId,
              isPortfolio: spaceMeta?.isPortfolio ?? false,
              accountId: requestedAccount.accountId ?? undefined,
              payerUserId: splitConfig.payerUserId,
              customSplits: splitConfig.customSplits,
              isRecurring: !!call.args.is_recurring,
              recurrence_rule: recurrenceRule || undefined,
              source: call.args.source,
              ownerType: call.args.owner_type,
              privacyScope: call.args.privacy_scope,
              preferredTimezone: userTimezone,
              notifyActor: true,
              idempotencyKey: await operationKeys.saveKey({
                item: call.args.request_item,
                type: type,
                amount: transaction.amount,
                currency: currencyResult.currency,
                date: transaction.date!,
                householdId,
                accountId: requestedAccount.accountId,
                isRecurring: !!call.args.is_recurring,
              }),
            },
          );
          if (saved.merchantCheck) {
            addMerchantCheck(transaction.merchant, saved.merchantCheck);
          }
          const { data, error } = saved;
          const success = "success" in saved.result;
          const formatted = success
            ? ""
            : formatInvokeError(error ?? data?.error) ||
              "Failed to save transaction";
          // The model is given what the persistence function reported,
          // never the transport error.
          toolResult = saved.result;

          // If this was a recurring transaction, set active recurring context
          // so follow-up operations like "remind me 4 days before" work
          if (success && call.args.is_recurring) {
            const newRecurringId = data?.data?.id || data?.id;
            if (newRecurringId) {
              sessionState = setActiveRecurringContext(sessionState, {
                recurring_id: String(newRecurringId),
                description: transaction.description,
                category: transaction.category,
                amount: transaction.amount,
                currency: currencyResult.currency,
              });
              await saveSessionState(
                supabase,
                sessionId,
                sessionState,
                debugNotes,
                debugEnabled,
              );
            }
          }

          // A save refused before sending is reported from its result.
          if (!success && !saved.refusedBeforeSend) {
            if (debugEnabled) {
              debugNotes.push(`add-transaction error: ${formatted}`);
            }
            console.error(`[${logPrefix}] add-transaction error`, {
              error,
              formatted,
              internalAuth: {
                source: internalKeySource,
                fingerprint: fingerprintSecret(internalFunctionKey),
                keyLength: internalFunctionKey.length,
                httpStatus: getInvokeHttpStatus(error),
              },
            });
            await reportToolInvokeFailure({
              toolName: "add_transaction",
              targetFunction: type === "income"
                ? "save-income"
                : "save-expense",
              formatted,
              error: error ?? data?.error,
              context: {
                type,
                householdId,
              },
            });
          }
        } else if (call.name === "add_transactions_batch") {
          // Batch save for multiple transactions (from receipts, bank statements, etc.)
          const rawTransactions = Array.isArray(call.args.transactions)
            ? call.args.transactions
            : [];

          if (rawTransactions.length === 0) {
            toolResult = toolRefusal(
              "INVALID_ARGUMENT",
              "No transactions provided",
            );
            break toolDispatch;
          }

          // Resolve household context
          const { householdId, spaceMeta } = resolveBotSpaceScope(
            call.args,
            spaceMap,
          );
          if (
            householdId &&
            !(await ensureHouseholdMember(supabase, householdId, userId))
          ) {
            toolResult = toolRefusal(
              "SPACE_ACCESS_DENIED",
              "You do not have access to that space",
            );
            break toolDispatch;
          }
          const isPortfolio = spaceMeta?.isPortfolio ??
            (call.args.space_type === "private_space" ||
              call.args.is_portfolio === true);

          // Each row's wallet and split are read at the same time. The first
          // row that cannot be saved as asked decides the answer.
          const defaultDate = formatDateInTimeZone(userTimezone);
          const prepareRow = async (tx: any, index: number) => {
            const requestedWallet = await resolveWalletForTransactionToolCall(
              supabase,
              userId,
              householdId,
              tx,
              logPrefix,
            );
            if (requestedWallet.error) {
              return { refusal: toolErrorOf(requestedWallet) };
            }
            const transactionResult = normalizeTransactionToolArgs(tx, {
              date: tx.date || defaultDate,
              currency: chosenCurrency(requestedWallet, userCurrency),
              currencyEvidenceText: userMessageContent,
            });
            if (!transactionResult.ok) {
              return {
                refusal: toolErrorOf(
                  transactionResult,
                  `Transaction ${index + 1}`,
                ),
              };
            }
            const transaction = transactionResult.transaction;
            const currencyResult = resolveWalletTransactionCurrency({
              wallet: requestedWallet,
              walletName: tx.wallet_name,
              transactionCurrency: transaction.currency,
              fallbackCurrency: userCurrency,
              hasExplicitCurrency: hasExplicitTransactionCurrency(tx),
            });
            if (currencyResult.error || !currencyResult.currency) {
              return { refusal: toolErrorOf(currencyResult) };
            }

            // Resolve splits for shared-space transactions.
            let split: { payerUserId?: string; customSplits?: CustomSplits } =
              {};
            if (householdId && !isPortfolio) {
              const splitConfig = await resolveHouseholdSplitConfig(
                supabase,
                householdId,
                userId,
                transaction.amount,
                tx,
              );
              if ("error" in splitConfig) {
                return {
                  refusal: toolErrorOf(
                    splitConfig,
                    `Transaction ${index + 1}`,
                  ),
                };
              }
              split = splitConfig;
            }
            return {
              row: {
                transaction,
                currency: currencyResult.currency,
                accountId: requestedWallet.accountId,
                split,
              },
            };
          };
          const prepared = await mapWithConcurrency(
            rawTransactions,
            BATCH_ROWS_READ_AT_ONCE,
            prepareRow,
          );
          const refused = prepared.find((item) => item?.refusal);
          if (refused?.refusal) {
            toolResult = refused.refusal;
            break toolDispatch;
          }

          // Build transactions array for the batch endpoint
          const batchTransactions: any[] = [];
          const uncheckedMerchants = new Map<
            number,
            Parameters<typeof addBotMerchantIdentity>[0]
          >();
          for (const [index, tx] of rawTransactions.entries()) {
            const { transaction, currency, accountId, split } = prepared[index]!
              .row!;
            const merchantCheck = {
              transaction: { ...transaction, currency },
              supabase,
              userId,
              preferredTimezone: userTimezone,
              sourceText: userMessageContent,
            };
            let merchantIdentity;
            if (saveWaitsForMerchant(tx.is_recurring === true)) {
              merchantIdentity = await resolveBotMerchantIdentityFields(
                merchantCheck,
              );
            } else {
              const { fields, unchecked } = merchantIdentityBeforeCheck(
                merchantCheck,
              );
              merchantIdentity = fields;
              if (unchecked) uncheckedMerchants.set(index, merchantCheck);
            }

            batchTransactions.push({
              idempotencyKey: await operationKeys.saveKey({
                item: tx.request_item,
                type: transaction.type,
                amount: transaction.amount,
                currency,
                date: transaction.date!,
                householdId,
                accountId,
                isRecurring: tx.is_recurring === true,
              }),
              type: transaction.type,
              amount: transaction.amount,
              category: transaction.category,
              currency,
              accountId: accountId ?? undefined,
              date: transaction.date!,
              description: transaction.description,
              merchant: transaction.merchant,
              ...merchantIdentity,
              source: tx.source,
              ownerType: tx.owner_type === "space"
                ? "household"
                : tx.owner_type || "me",
              privacyScope: tx.privacy_scope || "full",
              payerUserId: split.payerUserId,
              customSplits: split.customSplits,
              isRecurring: tx.is_recurring === true,
              recurrence_rule: tx.is_recurring === true
                ? buildRecurrenceRule(tx, transaction.date!) || {
                  frequency: (tx.frequency || "monthly")
                    .toString()
                    .toLowerCase(),
                  interval: 1,
                  anchor_date: transaction.date!,
                }
                : undefined,
            });
          }

          // Call save-transactions-batch
          const batchPayload = {
            userId,
            householdId,
            isPortfolio,
            transactions: batchTransactions,
            actorNotification: { version: 1 },
          };

          console.log(
            `[${logPrefix}] add_transactions_batch: saving ${batchTransactions.length} transactions`,
            { householdId, isPortfolio },
          );

          const { data, error } = await supabase.functions.invoke(
            "save-transactions-batch",
            {
              body: batchPayload,
              headers: buildInternalInvokeHeaders(internalFunctionKey),
            },
          );

          // Rows that were stored, now or by an earlier delivery of this
          // message, name their transaction.
          for (const result of data?.results ?? []) {
            const check = uncheckedMerchants.get(result.index);
            if (!check || !result.id) continue;
            addMerchantCheck(check.transaction.merchant, () =>
              addBotMerchantIdentity(check, {
                id: result.id,
                merchant: result.data?.merchant ?? check.transaction.merchant,
              })
            );
          }

          const success = !error && data?.success === true;
          const stored = await savedNotAccessibleInvokeResult(error);
          console.log(
            `[${logPrefix}] add_transactions_batch: save result`,
            {
              success,
              count: batchTransactions.length,
              succeeded: data?.summary?.succeeded,
              failed: data?.summary?.failed,
              error: error ? String(error) : null,
            },
          );
          if (success) {
            toolResult = {
              success: true,
              summary: data?.summary,
              results: data?.results,
            };
          } else if (stored) {
            toolResult = stored;
          } else {
            const formatted = formatInvokeError(error ?? data?.error);
            if (debugEnabled) {
              debugNotes.push(`add_transactions_batch error: ${formatted}`);
            }
            console.error(
              `[${logPrefix}] add_transactions_batch error`,
              { error, formatted },
            );
            await reportToolInvokeFailure({
              toolName: "add_transactions_batch",
              targetFunction: "save-transactions-batch",
              formatted,
              error: error ?? data?.error,
              context: {
                count: batchTransactions.length,
                householdId,
                isPortfolio,
              },
            });
            toolResult = {
              error: formatted || "Failed to save transactions",
              ...(data?.summary
                ? { summary: data.summary, results: data.results }
                : {}),
            };
          }
        } else if (call.name === "list_wallets") {
          const { householdId } = resolveBotSpaceScope(call.args, spaceMap);
          const walletResult = await listBotWallets({
            supabase,
            internalFunctionKey: internalFunctionKey,
            userId,
            householdId,
            includeArchived: call.args.include_archived === true,
          });
          toolResult = walletResult.result;
          if (walletResult.failure) {
            await reportToolInvokeFailure({
              toolName: "list_wallets",
              targetFunction: walletResult.failure.targetFunction,
              formatted: walletResult.failure.formatted,
              error: walletResult.failure.error,
              context: walletResult.failure.context,
            });
          }
        } else if (call.name === "create_wallet") {
          const { householdId } = resolveBotSpaceScope(call.args, spaceMap);
          const walletResult = await createBotWalletFromToolCall({
            supabase,
            internalFunctionKey: internalFunctionKey,
            userId,
            householdId,
            args: call.args,
            logPrefix,
          });
          toolResult = walletResult.result;
          if (walletResult.failure) {
            await reportToolInvokeFailure({
              toolName: "create_wallet",
              targetFunction: walletResult.failure.targetFunction,
              formatted: walletResult.failure.formatted,
              error: walletResult.failure.error,
              context: walletResult.failure.context,
            });
          }
        } else if (call.name === "update_wallet") {
          const { householdId } = resolveBotSpaceScope(call.args, spaceMap);
          const walletResult = await updateBotWalletFromToolCall({
            supabase,
            internalFunctionKey: internalFunctionKey,
            userId,
            householdId,
            args: call.args || {},
            logPrefix,
          });
          toolResult = walletResult.result;
          if (walletResult.failure) {
            await reportToolInvokeFailure({
              toolName: "update_wallet",
              targetFunction: walletResult.failure.targetFunction,
              formatted: walletResult.failure.formatted,
              error: walletResult.failure.error,
              context: walletResult.failure.context,
            });
          }
        } else if (call.name === "create_wallet_transfer") {
          const walletResult = await createBotWalletTransferFromToolCall({
            operationKey: operationClaim?.key,
            supabase,
            internalFunctionKey: internalFunctionKey,
            userId,
            spaceMap,
            args: call.args || {},
            defaultDate: formatDateInTimeZone(userTimezone),
            logPrefix,
          });
          toolResult = walletResult.result;
          if (walletResult.failure) {
            await reportToolInvokeFailure({
              toolName: "create_wallet_transfer",
              targetFunction: walletResult.failure.targetFunction,
              formatted: walletResult.failure.formatted,
              error: walletResult.failure.error,
              context: walletResult.failure.context,
            });
          }
        } else if (call.name === "create_space") {
          toolResult = await createBotSpace({
            supabase,
            userId,
            args: call.args || {},
            defaultCurrency: userCurrency,
          });
          upsertBotSpaceMetaFromToolResult(toolResult, spaceMap);
        } else if (call.name === "create_space_invite") {
          toolResult = await createBotSpaceInvite({
            supabase,
            userId,
            args: call.args || {},
            spaceMap,
          });
        } else if (call.name === "get_space_info") {
          toolResult = await getBotSpaceInfo({
            supabase,
            userId,
            args: call.args || {},
            spaceMap,
          });
        } else if (call.name === "update_space_settings") {
          toolResult = await updateBotSpaceSettings({
            supabase,
            userId,
            args: call.args || {},
            spaceMap,
          });
          upsertBotSpaceMetaFromToolResult(toolResult, spaceMap);
        } else if (call.name === "update_transaction") {
          const updatesArgs = call.args?.updates &&
              typeof call.args.updates === "object" &&
              !Array.isArray(call.args.updates)
            ? call.args.updates
            : null;
          if (!updatesArgs) {
            toolResult = toolRefusal("INVALID_ARGUMENT", "updates is required");
          } else {
            const lastRead = readLastListedTransactions(sessionState);
            if (!lastRead.items && lastRead.expired) {
              sessionState = clearLastListedTransactions(sessionState);
              await saveSessionState(
                supabase,
                sessionId,
                sessionState,
                debugNotes,
                debugEnabled,
              );
            }

            const spaceNameByHouseholdId = (
              householdId: string | null | undefined,
            ) => householdId ? spaceMap.get(householdId)?.name || null : null;

            const resolved = await resolveBotTransactionSelection({
              supabase,
              userId,
              args: call.args,
              items: lastRead.items || [],
              sessionState,
              logPrefix,
              spaceNameByHouseholdId,
              lastSaved: readLastSavedTransactions(sessionState),
            });

            if ("needs_disambiguation" in resolved) {
              toolResult = withChoicesText(numberFound(resolved), userLang);
            } else if ("error" in resolved) {
              toolResult = selectionRefusalResult(resolved);
            } else {
              const expenseId = resolved.candidate.id;
              const { data: expenseRow, error: expenseFetchError } =
                await supabase
                  .from("expenses")
                  .select(
                    "id, user_id, household_id, account_id, split_group_id",
                  )
                  .eq("id", expenseId)
                  .is("deleted_at", null)
                  .maybeSingle();

              if (expenseFetchError) {
                toolResult = toolFailure(
                  "TRANSACTION_LOOKUP_FAILED",
                  "Unable to load that transaction right now. Nothing was changed.",
                );
              } else if (!expenseRow) {
                toolResult = toolRefusal(
                  "NOT_FOUND",
                  "No matching transaction found. Ask user to list recent transactions first or provide more details.",
                );
              } else {
                const expenseHouseholdId = (expenseRow as any)
                  .household_id as string | null;
                if (!expenseHouseholdId) {
                  if ((expenseRow as any).user_id !== userId) {
                    toolResult = toolRefusal(
                      "PERMISSION_DENIED",
                      "You don't have permission to edit this transaction.",
                    );
                  }
                } else {
                  const isMember = await ensureHouseholdMember(
                    supabase,
                    expenseHouseholdId,
                    userId,
                  );
                  if (!isMember) {
                    toolResult = toolRefusal(
                      "PERMISSION_DENIED",
                      "You don't have permission to edit this transaction.",
                    );
                  }
                }

                if (!(toolResult as any).error) {
                  const updates: Record<string, unknown> = {};
                  if (updatesArgs.amount != null) {
                    const amount = Number((updatesArgs as any).amount);
                    // update-expense decides whether 0 is allowed (it is for
                    // reminder templates); a negative amount never is.
                    if (!Number.isFinite(amount) || amount < 0) {
                      toolResult = toolRefusal(
                        "INVALID_ARGUMENT",
                        "Invalid amount. Use a value of 0 or more.",
                      );
                    } else {
                      updates.amount_cents = Math.round(amount * 100);
                    }
                  }
                  if ((updatesArgs as any).category != null) {
                    updates.category = (updatesArgs as any).category;
                  }
                  if ((updatesArgs as any).description != null) {
                    updates.raw_text = (updatesArgs as any).description;
                  }
                  // A currency that names one is its code now; a marker
                  // several currencies share ("$") is read below against the
                  // chosen wallet's currency.
                  const updateCurrencyArg = (updatesArgs as any).currency;
                  const updateCurrencyMarker = updateCurrencyArg != null
                    ? currencyMarkerOf(String(updateCurrencyArg))
                    : null;
                  if (updateCurrencyArg != null && !updateCurrencyMarker) {
                    const named = resolveTransactionUpdateCurrency({
                      currency: updateCurrencyArg,
                      contextCurrency: null,
                    });
                    if ("currency" in named) {
                      updates.currency = named.currency;
                    } else if (!(toolResult as any).error) {
                      toolResult = named;
                    }
                  }
                  if ((updatesArgs as any).merchant !== undefined) {
                    const normalizedMerchant =
                      typeof (updatesArgs as any).merchant === "string"
                        ? (updatesArgs as any).merchant.trim()
                        : "";
                    updates.merchant = normalizedMerchant || null;
                    const merchantIdentity =
                      await resolveBotMerchantIdentityFields({
                        transaction: {
                          merchant: normalizedMerchant,
                          currency: String(
                            updates.currency ??
                              resolved.candidate.currency ??
                              userCurrency,
                          ),
                        },
                        supabase,
                        userId,
                        preferredTimezone: userTimezone,
                      });
                    updates.merchant_id = merchantIdentity.merchantId ?? null;
                    updates.merchant_structured_name =
                      merchantIdentity.merchantStructuredName ??
                        (normalizedMerchant || null);
                  }
                  if ((updatesArgs as any).date != null) {
                    updates.date = normalizeDateInput(
                      (updatesArgs as any).date,
                      formatDateInTimeZone(userTimezone),
                    );
                  }
                  if ((updatesArgs as any).source != null) {
                    updates.source = (updatesArgs as any).source;
                  }

                  const updateRequestBody: Record<string, unknown> = {
                    userId,
                    expenseId,
                    updates,
                  };
                  const hasScopeUpdate = hasExplicitBotSpaceScope(updatesArgs);
                  const scopeResult = hasScopeUpdate
                    ? resolveBotSpaceScope(updatesArgs, spaceMap)
                    : {
                      householdId: resolved.candidate.household_id || null,
                      spaceMeta: undefined,
                    };
                  if (hasScopeUpdate) {
                    updates.household_id = scopeResult.householdId;
                    updateRequestBody.householdId = scopeResult.householdId;
                  }

                  if (
                    (updatesArgs as any).wallet_id !== undefined ||
                    (updatesArgs as any).account_id !== undefined ||
                    (updatesArgs as any).wallet_name !== undefined
                  ) {
                    const walletResolution =
                      await resolveWalletForTransactionToolCall(
                        supabase,
                        userId,
                        scopeResult.householdId,
                        updatesArgs as Record<string, unknown>,
                        logPrefix,
                      );
                    if (walletResolution.error) {
                      toolResult = toolErrorOf(walletResolution);
                    } else {
                      updates.account_id = walletResolution.accountId || null;
                      const markerReading = updateCurrencyMarker
                        ? resolveTransactionUpdateCurrency({
                          currency: updateCurrencyArg,
                          contextCurrency: chosenCurrency(
                            walletResolution,
                            userCurrency,
                          ),
                        })
                        : null;
                      if (markerReading && "currency" in markerReading) {
                        updates.currency = markerReading.currency;
                      }
                      const currencyResult = resolveWalletTransactionCurrency(
                        {
                          wallet: walletResolution,
                          walletName: (updatesArgs as any).wallet_name ||
                            (updatesArgs as any).wallet_id ||
                            (updatesArgs as any).account_id,
                          transactionCurrency: updates.currency ||
                            resolved.candidate.currency,
                          fallbackCurrency: userCurrency,
                          hasExplicitCurrency: hasExplicitTransactionCurrency(
                            updatesArgs as Record<string, unknown>,
                          ),
                        },
                      );
                      if (markerReading && !("currency" in markerReading)) {
                        toolResult = markerReading;
                      } else if (
                        currencyResult.error || !currencyResult.currency
                      ) {
                        toolResult = toolErrorOf(currencyResult);
                      } else if (walletResolution.accountId) {
                        updates.currency = currencyResult.currency;
                      }
                    }
                  }

                  // Without a wallet chosen in this change, a marker is read
                  // against the transaction's wallet, otherwise the user's
                  // default currency.
                  if (
                    updateCurrencyMarker &&
                    updates.currency === undefined &&
                    !(toolResult as any).error
                  ) {
                    const transactionAccountId = (expenseRow as any)
                      .account_id as string | null;
                    let transactionWalletCurrency: string | null = null;
                    if (transactionAccountId) {
                      const { data: account, error: accountError } =
                        await supabase
                          .from("accounts")
                          .select("currency")
                          .eq("id", transactionAccountId)
                          .maybeSingle();
                      if (accountError) {
                        toolResult = toolFailure(
                          "WALLET_LOOKUP_FAILED",
                          "Unable to load this transaction's wallet right now. Nothing was changed.",
                        );
                      } else if (typeof account?.currency === "string") {
                        transactionWalletCurrency = account.currency;
                      }
                    }
                    if (!(toolResult as any).error) {
                      const reading = resolveTransactionUpdateCurrency({
                        currency: updateCurrencyArg,
                        contextCurrency: transactionWalletCurrency ??
                          userCurrency,
                      });
                      if ("currency" in reading) {
                        updates.currency = reading.currency;
                      } else {
                        toolResult = reading;
                      }
                    }
                  }

                  const targetHouseholdId = scopeResult.householdId;
                  if (
                    !(toolResult as any)?.error &&
                    targetHouseholdId &&
                    ((updatesArgs as any).payer_name !== undefined ||
                      (updatesArgs as any).paid_by !== undefined ||
                      hasSplitRequest(updatesArgs as Record<string, unknown>))
                  ) {
                    const splitConfig = await resolveHouseholdSplitConfig(
                      supabase,
                      targetHouseholdId,
                      userId,
                      typeof (updatesArgs as any).amount === "number"
                        ? Number((updatesArgs as any).amount)
                        : resolved.candidate.amountMajor || 0,
                      updatesArgs,
                    );
                    if ("error" in splitConfig) {
                      toolResult = splitConfig;
                    } else if (splitConfig.payerUserId) {
                      updates.payer_user_id = splitConfig.payerUserId;
                      updateRequestBody.payerUserId = splitConfig.payerUserId;
                    }
                    if (!("error" in splitConfig) && splitConfig.customSplits) {
                      // A stored split is changed in its own Space only; a
                      // first split, or one in a new Space, is created.
                      if (
                        (expenseRow as any).split_group_id &&
                        targetHouseholdId === expenseHouseholdId
                      ) {
                        updateRequestBody.splitUpdate =
                          splitConfig.customSplits;
                        // Without it a new amount keeps the stored split.
                        updateRequestBody.reSplitRequested = true;
                      } else {
                        updateRequestBody.customSplits =
                          splitConfig.customSplits;
                        updateRequestBody.householdId = targetHouseholdId;
                      }
                    }
                  }
                  if ((updatesArgs as any).is_recurring === true) {
                    updates.is_recurring = true;
                    updates.recurrence_rule = buildRecurrenceRule(
                      updatesArgs,
                      typeof updates.date === "string"
                        ? updates.date
                        : resolved.candidate.date ||
                          formatDateInTimeZone(userTimezone),
                    ) || {
                      frequency: "monthly",
                      interval: 1,
                      anchor_date: typeof updates.date === "string"
                        ? updates.date
                        : resolved.candidate.date ||
                          formatDateInTimeZone(userTimezone),
                    };
                  } else if ((updatesArgs as any).is_recurring === false) {
                    updates.is_recurring = false;
                    updates.recurrence_rule = null;
                  } else if ((updatesArgs as any).recurrence_rule) {
                    updates.is_recurring = true;
                    updates.recurrence_rule = buildRecurrenceRule(
                      updatesArgs,
                      typeof updates.date === "string"
                        ? updates.date
                        : resolved.candidate.date ||
                          formatDateInTimeZone(userTimezone),
                    ) || {
                      frequency: "monthly",
                      interval: 1,
                      anchor_date: typeof updates.date === "string"
                        ? updates.date
                        : resolved.candidate.date ||
                          formatDateInTimeZone(userTimezone),
                    };
                  }

                  if (
                    !(toolResult as any)?.error &&
                    Object.keys(updates).length === 0 &&
                    !(updateRequestBody as any).customSplits &&
                    !(updateRequestBody as any).splitUpdate &&
                    !(updateRequestBody as any).payerUserId
                  ) {
                    toolResult = toolRefusal("NO_CHANGES", "No updates provided");
                  } else if (!(toolResult as any)?.error) {
                    // No description or Space name: logs carry no user text.
                    const candidateSummary = [
                      String(resolved.candidate.id || "").slice(0, 8),
                      resolved.candidate.date,
                      `${resolved.candidate.amountMajor || 0} ${
                        resolved.candidate.currency || ""
                      }`.trim(),
                      resolved.candidate.category,
                    ]
                      .filter((v) => String(v || "").trim().length > 0)
                      .join(" | ")
                      .slice(0, 180);

                    if (!internalFunctionKey) {
                      console.error(
                        `[${logPrefix}] update-expense invoke skipped: missing internal key`,
                        {
                          updatesKeys: Object.keys(updates),
                          candidateSummary,
                        },
                      );
                      toolResult = toolFailure(
                        "INTERNAL_KEY_MISSING",
                        "Internal key not configured",
                      );
                    } else {
                      const { data, error } = await supabase.functions.invoke(
                        "update-expense",
                        {
                          body: updateRequestBody,
                          headers: buildInternalInvokeHeaders(
                            internalFunctionKey,
                          ),
                        },
                      );
                      const success = !error && data?.success === true;

                      if (success) {
                        // The stored row, as the update function returned it.
                        toolResult = { success: true, updated: data?.data };
                      } else {
                        const status = (error as any)?.status;
                        const formattedBase = error
                          ? formatInvokeError(error)
                          : typeof (data as any)?.error === "string"
                          ? (data as any).error
                          : "Failed to update transaction";
                        const code = (data as any)?.code;
                        const formatted = code
                          ? `${formattedBase} (code: ${code})`
                          : formattedBase;

                        console.error(
                          `[${logPrefix}] update-expense invoke failed`,
                          {
                            status,
                            formatted,
                            hasData: !!data,
                            code: (data as any)?.code,
                            message: (data as any)?.error,
                            updatesKeys: Object.keys(updates),
                            candidateSummary,
                          },
                        );
                        if (debugEnabled && Array.isArray(debugNotes)) {
                          debugNotes.push(
                            `update_transaction update-expense failed: ${formattedBase} (status: ${
                              status ?? "unknown"
                            }, code: ${code ?? "none"})`,
                          );
                        }
                        const backendFailureReported =
                          await reportToolInvokeFailure({
                            toolName: "update_transaction",
                            targetFunction: "update-expense",
                            formatted,
                            error: error ?? (data as any)?.error,
                            context: {
                              status,
                              code,
                              updatesKeys: Object.keys(updates),
                              expenseId,
                            },
                          });
                        toolResult = {
                          error: formatted,
                          ...(backendFailureReported
                            ? { _backend_failure_reported: true }
                            : {}),
                        };
                      }
                    }
                  }
                }
              }
              toolResult = withSelectedTransaction(toolResult, expenseId);
            }
          }
        } else if (call.name === "delete_transaction") {
          const lastRead = readLastListedTransactions(sessionState);
          if (!lastRead.items && lastRead.expired) {
            sessionState = clearLastListedTransactions(sessionState);
            await saveSessionState(
              supabase,
              sessionId,
              sessionState,
              debugNotes,
              debugEnabled,
            );
          }

          const spaceNameByHouseholdId = (
            householdId: string | null | undefined,
          ) => (householdId ? spaceMap.get(householdId)?.name || null : null);

          const resolved = await resolveBotTransactionSelection({
            supabase,
            userId,
            args: call.args,
            items: lastRead.items || [],
            sessionState,
            logPrefix,
            spaceNameByHouseholdId,
            lastSaved: readLastSavedTransactions(sessionState),
          });
          if ("needs_disambiguation" in resolved) {
            toolResult = withChoicesText(numberFound(resolved), userLang);
          } else if ("error" in resolved) {
            toolResult = selectionRefusalResult(resolved);
          } else {
            const expenseId = resolved.candidate.id;
            const deleteResult = await invokeTransactionDelete(
              supabase,
              internalFunctionKey,
              userId,
              expenseId,
            );
            toolResult = deleteResult.success
              ? { success: true, deleted: resolved.candidate }
              : withSelectedTransaction(
                {
                  ...(deleteResult.toolError ??
                    { error: deleteResult.formatted }),
                },
                expenseId,
              );
            // A delete refused before sending is reported from its result.
            if (!deleteResult.success && !deleteResult.toolError) {
              await reportToolInvokeFailure({
                toolName: "delete_transaction",
                targetFunction: "delete-expense",
                formatted: deleteResult.formatted,
                error: deleteResult.error,
                context: { expenseId },
              });
            }
          }
        } else if (executionToolName === "list_expenses") {
          const { householdId, spaceMeta } = resolveBotSpaceScope(
            call.args,
            spaceMap,
          );
          if (
            householdId &&
            !(await ensureHouseholdMember(supabase, householdId, userId))
          ) {
            toolResult = toolRefusal(
              "SPACE_ACCESS_DENIED",
              "You do not have access to that space",
            );
            break toolDispatch;
          }
          const type = call.args.type || undefined;
          const normalizedScope = String(
            call.args.space_scope || call.args.scope || "",
          )
            .trim()
            .toLowerCase()
            .replace(/[\s-]+/g, "_");
          const listPayload = {
            limit: call.args.limit || 10,
            startDate: call.args.start_date,
            endDate: call.args.end_date,
            householdId,
            isPortfolio: spaceMeta?.isPortfolio === true ||
              normalizedScope === "private_space",

            personalOnly: ["personal", "personal_account"].includes(
              normalizedScope,
            ),
            sharedOnly: ["shared", "shared_space"].includes(normalizedScope),
            currency: call.args.currency,
            type,
          };
          debugLog(debugEnabled, "list-expenses payload", listPayload);
          // fetchExpensesDirect returns snake_case fields from DB (amount_cents, raw_text, etc.)
          // normalizeExpensesForTool handles both snake_case and camelCase field names
          const { data, error, hasMore } = await fetchExpensesDirect(
            supabase,
            userId,
            listPayload,
          );
          if (error) {
            const formatted = formatInvokeError(error);
            if (debugEnabled) {
              debugNotes.push(`list-expenses direct error: ${formatted}`);
            }
            console.error(
              `[${logPrefix}] list-expenses direct query error`,
              { error, formatted },
            );
            toolResult = { error };
          } else {
            const memoryItems = (data || [])
              .map((row: any) => normalizeLastListedTransactionFromRow(row))
              .filter(Boolean) as LastListedTransaction[];

            sessionState = setLastListedTransactions(
              sessionState,
              memoryItems,
            );
            if (memoryItems.length === 1) {
              const single = memoryItems[0];
              sessionState = setActiveTransactionContext(sessionState, {
                transaction_id: single.id,
                description: single.description,
                category: single.category,
                amount: single.amountMajor,
                currency: single.currency,
                date: single.date,
                type: single.type,
                household_id: single.household_id,
              });
            }
            await saveSessionState(
              supabase,
              sessionId,
              sessionState,
              debugNotes,
              debugEnabled,
            );

            const normalized = normalizeExpensesForTool(
              data || [],
              userCurrency,
            );
            const chartUrl = buildCategoryChart(normalized);
            const safeExpenses = buildListedTransactionRows(
              memoryItems,
              spaceMap,
            );
            const isTruncated = memoryItems.length > safeExpenses.length ||
              hasMore;
            toolResult = {
              expenses: safeExpenses,
              returned_count: safeExpenses.length,
              truncated: isTruncated,
              ...(isTruncated
                ? {
                  note:
                    "This list is incomplete. Narrow start_date and end_date before concluding that a transaction is missing, and never compute totals from it.",
                }
                : {}),
              chart_url: chartUrl,
              has_selection_memory: true,
            };
          }
        } else if (call.name === "set_currency") {
          const currency = (call.args.currency || "")
            .toString()
            .toUpperCase();
          const preferenceResult = await setBotPreferredCurrency({
            supabase,
            contactId,
            currency,
          });
          toolResult = preferenceResult.result;
          if ((toolResult as any)?.success) {
            userCurrency = normalizePreferredCurrency(
              (toolResult as any).currency || currency || userCurrency,
              userCurrency,
            );
            userCurrencyIsFallback = false;
          }
          if (preferenceResult.failure) {
            if (debugEnabled) {
              debugNotes.push(
                `set-currency error: ${preferenceResult.failure.formatted}`,
              );
            }
            console.error(`[${logPrefix}] set-currency error`, {
              error: preferenceResult.failure.error,
              formatted: preferenceResult.failure.formatted,
            });
          }
        } else if (call.name === "set_language") {
          const language = (call.args.language || "").toString().trim();
          const preferenceResult = await setBotPreferredLanguage({
            supabase,
            internalFunctionKey: internalFunctionKey,
            userId,
            language,
          });
          toolResult = preferenceResult.result;
          if (preferenceResult.failure) {
            if (debugEnabled) {
              debugNotes.push(
                `set-language error: ${preferenceResult.failure.formatted}`,
              );
            }
            console.error(`[${logPrefix}] set-language error`, {
              error: preferenceResult.failure.error,
              formatted: preferenceResult.failure.formatted,
            });
          }
        } else if (call.name === "set_default_space") {
          const preferenceResult = await setBotPreferredSpace({
            supabase,
            userId,
            contactId,
            args: call.args || {},
            spaceMap,
          });
          toolResult = preferenceResult.result;
          if ((toolResult as any)?.success) {
            preferredSpaceId =
              ((toolResult as any).preferred_space_id as string | null) ||
              null;
          }
        } else if (call.name === "draft_budget") {
          const { draft, error, failure } = await buildBudgetDraftFromArgs(
            call.args,
          );
          if (!draft || error) {
            toolResult = failure ?? toolRefusal(
              "INVALID_ARGUMENT",
              error || "Invalid budget draft",
            );
          } else {
            sessionState = setPendingBudget(sessionState, draft);
            await saveSessionState(
              supabase,
              sessionId,
              sessionState,
              debugNotes,
              debugEnabled,
            );
            toolResult = {
              success: true,
              pending_budget: {
                amount: draft.amount,
                currency: draft.currency,
                period_month: draft.period_month,
                pockets: draft.pockets || [],
                household_name: draft.household_name,
              },
            };
          }
        } else if (call.name === "confirm_budget") {
          if (call.args.confirm === false) {
            toolResult = toolRefusal(
              "CONFIRMATION_REQUIRED",
              "Confirmation required",
            );
          } else {
            const pending = getPendingBudget(sessionState);
            const { draft, error, failure } = await buildBudgetDraftFromArgs(
              call.args,
              pending,
            );
            if (!draft || error) {
              toolResult = pending || failure?.code !== "INVALID_ARGUMENT"
                ? failure ?? toolRefusal(
                  "INVALID_ARGUMENT",
                  error || "Invalid budget draft",
                )
                : toolRefusal("NOT_FOUND", "No pending budget to confirm");
            } else {
              const res = await applyBudgetDraft(draft);
              if (res.error) {
                const formatted = formatInvokeError(res.error);
                toolResult = res.failure;
                if (debugEnabled) {
                  debugNotes.push(`confirm-budget error: ${formatted}`);
                }
                console.error(
                  `[${logPrefix}] confirm-budget error`,
                  { error: res.error, formatted },
                );
              } else {
                toolResult = {
                  success: true,
                  budget: res.budgetRow,
                  pockets: res.pockets,
                  ...(res.notSaved?.length ? { not_saved: res.notSaved } : {}),
                };
                sessionState = clearPendingBudget(sessionState);
                await saveSessionState(
                  supabase,
                  sessionId,
                  sessionState,
                  debugNotes,
                  debugEnabled,
                );
              }
            }
          }
        } else if (call.name === "set_budget") {
          // Create or update budget + envelopes/pockets
          const pending = getPendingBudget(sessionState);
          const { draft, error, failure } = await buildBudgetDraftFromArgs(
            call.args,
            pending,
          );
          if (!draft || error) {
            toolResult = failure ?? toolRefusal(
              "INVALID_ARGUMENT",
              error || "Invalid budget amount",
            );
          } else {
            const res = await applyBudgetDraft(draft);
            if (res.error) {
              const formatted = formatInvokeError(res.error);
              toolResult = res.failure;
              if (debugEnabled) {
                debugNotes.push(`set-budget error: ${formatted}`);
              }
              console.error(`[${logPrefix}] set-budget error`, {
                error: res.error,
                formatted,
              });
            } else {
              toolResult = {
                success: true,
                budget: res.budgetRow,
                pockets: res.pockets,
                ...(res.notSaved?.length ? { not_saved: res.notSaved } : {}),
              };
              sessionState = clearPendingBudget(sessionState);
              await saveSessionState(
                supabase,
                sessionId,
                sessionState,
                debugNotes,
                debugEnabled,
              );
            }
          }
        } else if (call.name === "set_pocket") {
          const pocketResult = await setBotPocketFromToolCall({
            supabase,
            userId,
            contactId,
            userCurrency,
            currentDate: formatDateInTimeZone(userTimezone),
            args: call.args,
            spaceMap,
            debugNotes,
            debugEnabled: debugEnabled,
          });
          toolResult = pocketResult.result;
        } else if (call.name === "delete_pocket") {
          const budgetCurrency = resolveBudgetCurrency(
            call.args.currency,
            userCurrency,
          );
          if ("error" in budgetCurrency) {
            toolResult = budgetCurrency;
            break toolDispatch;
          }
          const dateStr = normalizeDateInput(
            call.args.date,
            formatDateInTimeZone(userTimezone),
          );
          const period_month = await resolveFinancialPeriodStartForUser(
            supabase,
            userId,
            dateStr,
          );
          const { householdId, isPortfolio } = resolveBudgetScope(call.args);
          if (
            householdId &&
            !(await ensureHouseholdMember(supabase, householdId, userId))
          ) {
            toolResult = toolRefusal(
              "SPACE_ACCESS_DENIED",
              "You do not have access to that space",
            );
          } else {
            const { data: budgetRow, error: budgetErr } =
              await resolveBudgetForScope(
                supabase,
                userId,
                householdId,
                period_month,
                budgetCurrency.currency,
                isPortfolio,
              );
            if (budgetErr) {
              toolResult = toolFailure(
                "BUDGET_LOOKUP_FAILED",
                "Unable to load the budget right now. Nothing was changed.",
              );
            } else if (!budgetRow) {
              toolResult = toolRefusal(
                "BUDGET_REQUIRED",
                `Please set a ${budgetCurrency.currency} budget first for this month`,
              );
            } else {
              const name = (call.args.name || "").toString().trim();
              if (!name) {
                toolResult = toolRefusal(
                  "INVALID_ARGUMENT",
                  "Pocket name is required",
                );
              } else {
                const { data: envelope } = await resolveEnvelopeByName(
                  supabase,
                  budgetRow.id,
                  name,
                );
                if (!envelope?.id) {
                  toolResult = toolRefusal("NOT_FOUND", "Pocket not found");
                } else {
                  const { error: deleteErr } = await supabase
                    .from("budget_envelopes")
                    .delete()
                    .eq("id", envelope.id);
                  if (deleteErr) {
                    toolResult = toolFailure(
                      "POCKET_DELETE_FAILED",
                      "Failed to delete pocket",
                    );
                  } else {
                    toolResult = { success: true };
                  }
                }
              }
            }
          }
        } else if (call.name === "generate_chart_url") {
          // Generate QuickChart URL
          const chartConfig = {
            type: call.args.chart_type,
            data: {
              labels: call.args.labels,
              datasets: [
                {
                  label: call.args.title || "Data",
                  data: call.args.data,
                  backgroundColor: [
                    "#FF6384",
                    "#36A2EB",
                    "#FFCE56",
                    "#4BC0C0",
                    "#9966FF",
                  ],
                },
              ],
            },
            options: { title: { display: true, text: call.args.title } },
          };
          const longUrl = `https://quickchart.io/chart?c=${
            encodeURIComponent(
              JSON.stringify(chartConfig),
            )
          }`;
          const url = (await createQuickChartShortUrl(chartConfig)) || longUrl;
          toolResult = { url };
          lastGeneratedChartUrl = url;
        } else if (call.name === "manage_recurring") {
          toolResult = await executeManageRecurringTool({
            userCurrencyIsFallback,
            operationKeys,
            supabase,
            internalFunctionKey: internalFunctionKey,
            userId,
            userCurrency,
            userTimezone,
            userMessageContent,
            args: call.args || {},
            spaceMap,
            lastListedTransactions:
              readLastListedTransactions(sessionState).items || [],
            sessionState,
            logPrefix,
            reportFailure: reportToolInvokeFailure,
            rememberListedTransactions: async (items) => {
              sessionState = setLastListedTransactions(sessionState, items);
              await saveSessionState(
                supabase,
                sessionId,
                sessionState,
                debugNotes,
                debugEnabled,
              );
            },
            setActiveRecurring: async (context) => {
              sessionState = setActiveRecurringContext(sessionState, context);
              await saveSessionState(
                supabase,
                sessionId,
                sessionState,
                debugNotes,
                debugEnabled,
              );
            },
            clearActiveRecurring: async () => {
              sessionState = clearActiveRecurringContext(sessionState);
              await saveSessionState(
                supabase,
                sessionId,
                sessionState,
                debugNotes,
                debugEnabled,
              );
            },
          });
          if ("choices" in toolResult && "found" in toolResult) {
            toolResult = numberFound(toolResult as any);
          }
        } else if (executionToolName === "financial_insight") {
          toolResult = await executeBotFinancialInsight({
            supabase,
            userId,
            currency: userCurrency,
            timezone: userTimezone,
            args: call.name === "list_expenses"
              ? buildFinancialInsightArgs(call.args)
              : call.args || {},
            spaceMap: await loadFinanceSpaces(supabase, userId),
            logPrefix,
            chartRequested: isFinancialInsightChartRequested(call.args),
            includeRecurringSelectionItems: true,
          });

          // Financial insight can display projected recurring rows. Preserve
          // their real source transaction IDs in session state so a later
          // "update the first one" resolves to an active transaction rather
          // than the synthetic projected occurrence shown by the model.
          const recurringSelectionItems = Array.isArray(
              (toolResult as any)?._recurring_selection_items,
            )
            ? (toolResult as any)._recurring_selection_items
            : [];
          if (
            toolResult &&
            typeof toolResult === "object" &&
            "_recurring_selection_items" in toolResult
          ) {
            sessionState = setLastListedTransactions(
              sessionState,
              recurringSelectionItems,
            );
            await saveSessionState(
              supabase,
              sessionId,
              sessionState,
              debugNotes,
              debugEnabled,
            );
          }
          if (toolResult && typeof toolResult === "object") {
            delete (toolResult as any)._recurring_selection_items;
          }
        }
      } catch (e) {
        toolResult = { error: String(e) };
        writeTransport.threw();
        if (debugEnabled) {
          debugNotes.push(`tool exception (${call.name}): ${String(e)}`);
        }
      }
      if (operationClaim?.run) {
        toolResult = await operationClaim.settle(
          toolResult ?? {},
          writeTransport.uncertain(),
        );
      }

      debugLog(debugEnabled, "tool result", {
        name: call.name,
        success: (toolResult as any)?.success === true,
        error: (toolResult as any)?.error || null,
      });

      if (!toolCallFailureReported) {
        await reportBotToolResultError({
          functionName: logPrefix,
          ...(traceId ? { traceId } : {}),
          toolName: call.name,
          toolResult,
          userId,
        });
      }

      lastToolResult = toolResult;
      lastToolCallName = typeof call?.name === "string" ? call.name : null;
      if (typeof (toolResult as any)?.error === "string") {
        toolErrorTexts.push((toolResult as any).error);
      }
      // Promote chart URLs from tool payloads so media still attaches when
      // the model follows instructions and does not echo the URL in text.
      const chartFromTool = extractChartMediaUrlFromToolResult(toolResult);
      if (chartFromTool) {
        lastGeneratedChartUrl = chartFromTool;
      }

      const succeeded = recordBotToolExecution(
        turnLedger,
        call.name,
        toolResult,
        call.args,
      );
      if (succeeded) {
        toolSucceededAny = true;
        if (call.name === "confirm_budget" || call.name === "set_budget") {
          const pocketsRaw = Array.isArray((toolResult as any)?.pockets)
            ? ((toolResult as any).pockets as any[])
            : [];
          lastBudgetPockets = pocketsRaw.map((p) => ({
            name: String(p?.name || "").trim(),
            percentage: Number(p?.percentage) || 0,
          }));
        }
      }
      toolResponses.push({
        functionResponse: {
          name: call.name,
          response: sanitizeBotToolResultForModel(toolResult),
        },
      });
    }

    if (foundTransactions.length > 0) {
      sessionState = setLastListedTransactions(sessionState, foundTransactions);
      await saveSessionState(
        supabase,
        sessionId,
        sessionState,
        debugNotes,
        debugEnabled,
      );
    }

    // Send tool outputs back to Gemini with error handling
    // When the turn only asked to save transactions and code can state the
    // outcome by itself, the reply is written by the backend from the
    // stored rows. No model writes it and none needs to review it.
    const backendReply = buildBackendTurnReply(turnLedger, userLang);
    // The model said these calls are not the whole request. It answers
    // the rest; if no such answer is delivered, the user is told so.
    if (backendReply && !coversWholeRequest(functionCalls)) {
      remainderPending = true;
    }
    if (backendReply && !remainderPending) {
      finalResponseText = backendReply.text;
      groundingAudit = backendAuthoredAudit(
        groundingMode,
        backendReply.replacesStatus,
      );
      break;
    }
    try {
      const nextResult = await botChat.send(toolResponses);
      response = await nextResult.response;
      functionCalls = (response.functionCalls() as any[]) || [];
      const candidate = response.text();
      if (candidate && candidate.trim()) {
        finalResponseText = candidate;
      }
    } catch (e) {
      console.error(
        `[${logPrefix}] Failed to get final AI response:`,
        e,
      );
      await reportVertexAiFailure({
        functionName: logPrefix,
        error: e,
        phase: "final_ai_response",
        modelName: BOT_CHAT_MODEL,
        ...(isRetryableGeminiError(e)
          ? { severity: "warning" as const, retryable: true }
          : {}),
        userId,
        context: {
          toolIterations,
          lastToolCalls: functionCalls?.length || 0,
        },
      });
      finalResponseText = isRetryableGeminiError(e)
        ? buildGeminiHighDemandMessage(userLang)
        : buildProcessingFailureMessage(userLang);
      modelReplyUnavailable = true;
      if (debugEnabled) debugNotes.push(`AI response error: ${String(e)}`);
      functionCalls = null;
    }

    toolIterations++;
  }

  // The reply does not wait for the shops' identities. They are looked up
  // once every change of the turn is done: a lookup that fails must not make
  // a change that is under way look unconfirmed (write-transport.ts).
  if (merchantChecks.size > 0) {
    runBackgroundTask(
      mapWithConcurrency(
        [...merchantChecks.values()],
        IMPORT_AI_CONCURRENCY,
        (check) => check(),
      ),
    );
  }

  // The transactions this turn's receipt itemizes, in its order, so a later
  // turn can undo or correct them by receipt position without listing first.
  // A turn that itemizes none (for example a redelivered message whose rows
  // were all stored before) keeps the list of the turn that itemized them.
  let sessionSaved = Promise.resolve();
  const receipted = receiptTransactions(turnLedger.savedTransactions);
  if (receipted.length > 0) {
    sessionState = setLastSavedTransactions(
      sessionState,
      receipted.map((fact) => ({
        id: fact.id,
        amountMajor: fact.amount as number,
        currency: fact.currency as string,
        date: fact.date as string,
        category: fact.category,
        description: fact.label,
        type: fact.type,
        ...(fact.recurring ? { recurring: true } : {}),
      })),
    );
    sessionSaved = startBotRead(
      saveSessionState(
        supabase,
        sessionId,
        sessionState,
        debugNotes,
        debugEnabled,
      ),
    );
  }

  // 7. Finalize Response
  if (
    (!finalResponseText || !finalResponseText.trim()) &&
    lastToolResult?.needs_disambiguation === true &&
    typeof lastToolResult?.choices_text === "string" &&
    lastToolResult.choices_text.trim()
  ) {
    finalResponseText = lastToolResult.choices_text;
  }
  const turnFacts = summarizeBotTurn(turnLedger);
  finalResponseText = finalizeBotResponseText({
    finalResponseText,
    toolSucceededAny,
    lastBudgetPockets,
    lastToolCallName,
    lastToolResult,
    toolErrorTexts,
    writeSucceeded: turnFacts.writeSucceeded,
    writeFailed: turnFacts.writeFailed,
    language: userLang,
  });
  const chartFromText = extractQuickChartUrl(finalResponseText);
  // A chart belongs to the reply that explained it. When that reply was
  // replaced by a notice, the chart is not sent either.
  let mediaUrl: string | null = groundingAudit?.replaced
    ? null
    : chartFromText.url || lastGeneratedChartUrl;
  let cleanedText = chartFromText.cleanedText || finalResponseText;

  if (mediaUrl) {
    mediaUrl = await normalizeQuickChartMediaUrl(mediaUrl);
  }

  if (mediaUrl && !cleanedText) {
    cleanedText = botMessage("chartAttached", userLang);
  }

  // What was and was not stored is stated by code from the tool outcomes,
  // in the user's own language, number and date format.
  cleanedText = appendTurnStatus({
    text: cleanedText,
    ledger: turnLedger,
    language: userLang,
    replyWasReplaced: groundingAudit?.replaced === true,
    remainderUnanswered: remainderPending &&
      (groundingAudit?.replaced === true || modelReplyUnavailable),
  });
  const groundingRecord = buildGroundingRecord({
    audit: groundingAudit,
    ledger: turnLedger,
    mode: groundingMode,
    corrections: groundingCorrections,
    traceId,
  });
  console.log(`[${logPrefix}] grounding`, groundingRecord.log);

  return {
    text: cleanedText,
    mediaUrl,
    groundingRecord,
    ledger: turnLedger,
    sessionSaved,
  };
}

/**
 * The tools every channel offers, with short descriptions so each model call
 * carries less. Only analyze_expense differs per channel, because each
 * channel refers to attachments its own way. The in-app chat offers a
 * subset: no budgets, pockets, preferences or recurring series.
 */
export function buildBotTurnTools(
  analyzeExpenseTool: BotToolDeclaration,
  surface: "chat" | "app" = "chat",
): BotToolDeclaration[] {
  const descriptionMode = "minimal" as const;
  const common = [
    analyzeExpenseTool,
    buildCreateCustomCategoryTool(),
    buildAddTransactionTool({ descriptionMode, includeMerchant: true }),
    buildAddTransactionsBatchTool({ descriptionMode, includeMerchant: true }),
    ...buildWalletTools({ descriptionMode }),
    buildCreateSpaceTool(),
    buildCreateSpaceInviteTool({ descriptionMode }),
    buildGetSpaceInfoTool(),
    buildUpdateSpaceSettingsTool(),
    buildUpdateTransactionTool({ descriptionMode, includeMerchant: true }),
    buildDeleteTransactionTool({ descriptionMode }),
    buildListExpensesTool({ descriptionMode, includeSpaceScope: true }),
    buildGenerateChartUrlTool({ descriptionMode }),
    buildSetDefaultSpaceTool({ descriptionMode }),
    financialReadTool,
    buildFinancialInsightTool({ descriptionMode }),
  ];
  if (surface === "app") return common;
  return [
    ...common,
    buildGetBudgetTool({ descriptionMode }),
    buildDraftBudgetTool({ descriptionMode, includePocketDetails: true }),
    buildConfirmBudgetTool({ descriptionMode, includePocketDetails: true }),
    buildSetBudgetTool({ descriptionMode, includePocketDetails: true }),
    buildSetPocketTool({
      descriptionMode,
      includeNewName: true,
      includeColorIcon: true,
    }),
    buildDeletePocketTool({ descriptionMode }),
    buildSetCurrencyTool({ descriptionMode }),
    buildSetLanguageTool({ descriptionMode }),
    buildManageRecurringTool({
      descriptionMode,
      includeDateField: true,
      includeRecurrenceRule: true,
      includeScheduleFields: true,
    }),
  ];
}

/** Fills a channel's system instruction template for one turn. */
export function buildBotTurnSystemInstruction(
  template: string,
  params: {
    timezone: string;
    currency: string;
    spacesText: string;
    categoryGuide: string;
    language: string;
    languageLabel: string;
  },
): string {
  return template
    .replace("{{DATE}}", formatDateInTimeZone(params.timezone))
    .replace("{{CURRENCY}}", params.currency)
    .replace("{{HOUSEHOLDS}}", params.spacesText)
    .replace("{{WALLETS}}", "Available on request for the selected space only")
    .replace("{{CATEGORIES}}", params.categoryGuide)
    .replace("{{LANGUAGE}}", params.languageLabel) +
    buildLanguageOverride(params.language);
}

/** The user's Spaces as the model sees them: name and kind. */
export function describeBotSpacesForPrompt(
  spaces: Array<{ name?: string | null; is_portfolio?: boolean | null }>,
): string {
  return spaces
    .map((space) =>
      `${space.name || "Space"}${
        space.is_portfolio ? " (private space)" : " (shared space)"
      }`
    )
    .join("; ") || "None";
}

const ANALYSIS_TIMEOUT_MESSAGES = {
  text: "Analysis is taking longer than expected. Please try again.",
  image:
    "The image is taking longer than expected to process. Please try again with a clearer photo.",
  audio:
    "The audio is taking longer than expected to process. Please try again by speaking clearly.",
  file:
    "The file is taking longer than expected to process. Please try again with a smaller file or send a clear photo instead.",
} as const;

function analysisMediaFields(media: BotTurnMedia) {
  const file = {
    data: media.data,
    contentType: media.contentType,
    bytes: media.bytes,
  };
  if (media.kind === "image") return { image: file };
  if (media.kind === "audio") return { audio: file };
  return {
    attachments: [
      {
        filename: media.filename,
        contentType: media.contentType,
        data: media.data,
      },
    ],
  };
}

/** Numbered choices for an ambiguous pick, which a channel can show as buttons. */
function withChoicesText(
  resolved: {
    needs_disambiguation: true;
    choices: Array<{ index: number; summary: string }>;
  },
  language: string,
) {
  const choices = resolved.choices
    .map((choice) => ({
      index: Math.trunc(Number(choice?.index)),
      summary: String(choice?.summary || ""),
    }))
    .filter((choice) => Number.isFinite(choice.index) && choice.index > 0)
    .slice(0, 8)
    .map((choice) => ({
      index: choice.index,
      summary: truncateLabel(choice.summary, 60),
    }));
  return {
    needs_disambiguation: true as const,
    choices,
    choices_text: [
      botMessage("whichOne", language),
      ...choices.map((choice) => `${choice.index}. ${choice.summary}`),
    ].join("\n"),
  };
}

function truncateLabel(value: string, maxLen: number): string {
  const cleaned = String(value || "").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen - 3).trimEnd() + "...";
}

function fingerprintSecret(secret: string): string {
  if (!secret) return "missing";
  let hash = 0;
  for (let i = 0; i < secret.length; i++) {
    hash = ((hash << 5) - hash + secret.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(16).slice(0, 8);
}
