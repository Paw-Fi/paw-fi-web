import { loadFinanceSpaces } from "../shared/bot/finance-rpc.ts";
import {
  executeFinancialRead,
  financialReadTool,
} from "../shared/bot/financial-reads.ts";
/// <reference lib="deno.ns" />

// Supabase Edge Function: twilio-whatsapp-ai-bot
// Handles WhatsApp messages via Twilio, using Gemini AI and MCP-style tools.

import {
  createClient,
  type SupabaseClient as SupabaseJsClient,
} from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders } from "../shared/cors.ts";
import {
  buildVerificationPrompt,
  sendWhatsAppMessage,
  sendWhatsAppTemplate,
} from "../shared/whatsapp-helpers.ts";
import { hasPlusEntitlement, PRICING_URL } from "../shared/plus-entitlement.ts";
import { TWILIO_TEMPLATES } from "../shared/twilio-templates.ts";
import { fetchExpensesDirect } from "../shared/expenses-helpers.ts";
import type { CustomSplits } from "../shared/expenses-helpers.ts";
import {
  createOrUpdateBudget,
  resolveFinancialPeriodStartForUser,
  upsertEnvelope,
  upsertEnvelopeAllocation,
  upsertEnvelopeCategoryLink,
} from "../shared/budgets-helpers.ts";
import { insertChatMessage } from "../shared/chat-helpers.ts";
import {
  buildCategoryChart,
  debugLog,
  formatInvokeError,
  normalizeExpensesForTool,
} from "../shared/formatting-helpers.ts";
import { reportVertexAiFailure } from "../shared/report-vertex-ai-failure.ts";
import {
  isRetryableGeminiError,
  botPreRequestDelayMs,
  sendGeminiMessageWithRetry,
} from "../shared/gemini-retry.ts";
import {
  createVertexBotChatSession,
  getVertexAiConfigFromEnv,
} from "../shared/vertex-ai-chat.ts";
import { upsertUserCustomCategory } from "../shared/user-categories.ts";
import {
  buildLanguageOverride,
  getReplyLanguagePromptLabel,
  resolvePreferredReplyLanguage,
} from "../shared/detect-language.ts";
import {
  buildInternalInvokeHeaders,
  resolveInternalFunctionKey,
  resolveInternalFunctionKeyWithSource,
} from "../shared/auth.ts";
import {
  buildRecurrenceRule,
  formatDateInTimeZone,
  normalizeDateInput,
} from "../shared/bot/date-utils.ts";
import {
  getInvokeHttpStatus,
  reportBotBackendError,
  reportBotToolInvokeFailure,
  shouldReportBotToolResult,
} from "../shared/bot/error-reporting.ts";
import {
  buildGeminiHighDemandMessage,
  buildProcessingFailureMessage,
  createQuickChartShortUrl,
  decodeBase64,
  extractChartMediaUrlFromToolResult,
  extractQuickChartUrl,
  normalizeQuickChartMediaUrl,
  runAnalyzeExpenseWithTimeout,
  runBackgroundTask,
  truncateTextByCodePoints,
  uint8ToBase64,
} from "../shared/bot/media-utils.ts";
import {
  loadBotPreferredSpaceId,
  setBotPreferredCurrency,
  setBotPreferredLanguage,
  setBotPreferredSpace,
} from "../shared/bot/preference-tools.ts";
import { setBotPocketFromToolCall } from "../shared/bot/pocket-tools.ts";
import { executeManageRecurringTool } from "../shared/bot/recurring-tool.ts";
import {
  invokeTransactionDelete,
  executeTransactionSave,
  merchantIdentitySaveFields,
  normalizeTransactionToolArgs,
  resolveBotMerchantIdentityFields,
} from "../shared/bot/transaction-tool.ts";
import {
  resolveBotTransactionSelection,
  validateActiveBotTransactionId,
} from "../shared/bot/transaction-selection.ts";
import {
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
  cloneBotToolDeclarations,
} from "../shared/bot/tool-definitions.ts";
import {
  hasExplicitTransactionCurrency,
  resolveWalletForTransactionToolCall,
  resolveWalletIdInScope,
  resolveWalletTransactionCurrency,
} from "../shared/bot/wallet-scope.ts";
import {
  createBotWalletFromToolCall,
  createBotWalletTransferFromToolCall,
  listBotWallets,
  updateBotWalletFromToolCall,
} from "../shared/bot/wallet-tools.ts";
import { routeWalletMutationToolCall } from "../shared/bot/wallet-intent.ts";
import { buildBotSystemInstruction } from "../shared/bot/system-instruction.ts";
import {
  createBotSpace,
  createBotSpaceInvite,
  getBotSpaceInfo,
  updateBotSpaceSettings,
} from "../shared/bot/space-tools.ts";
import { annotateUnsavedAnalysisResult } from "../shared/bot/mutation-claim-guard.ts";
import {
  buildGroundingRecord,
  createVertexReplyAssessor,
  backendAuthoredAudit,
  groundBotReply,
  type ReplyGroundingAudit,
  resolveReplyGroundingMode,
} from "../shared/bot/reply-grounding.ts";
import {
  type BotTurnLedger,
  type BotTurnResult,
  buildTurnResult,
  createBotTurnLedger,
  recordBotToolExecution,
  recordUnexecutedToolCalls,
  summarizeBotTurn,
} from "../shared/bot/turn-ledger.ts";
import {
  appendTurnStatus,
  buildBackendTurnReply,
  buildInterruptedTurnText,
  coversWholeRequest,
} from "../shared/bot/save-receipt.ts";
import { createBotOperationKeys } from "../shared/bot/operation-key.ts";
import {
  type BotOperationClaim,
  claimBotToolCall,
} from "../shared/bot/operation-guard.ts";
import { createWriteTransport } from "../shared/bot/write-transport.ts";
import { botMessage } from "../shared/bot/bot-messages.ts";
import {
  consolidateDuplicateEnvelopesForBudget,
  normalizeEnvelopeName,
} from "../shared/bot/budget-utils.ts";
import {
  applyPreferredSpaceDefaultToToolCall,
  ensureHouseholdMember,
  hasExplicitBotSpaceScope,
  hasUnknownReadSpace,
  resolveBotSpaceScope,
  resolveHouseholdSplitConfig,
  sanitizeBotToolResultForModel,
  upsertBotSpaceMetaFromToolResult,
} from "../shared/bot/household-utils.ts";
import { jsonResponse } from "../shared/bot/http-utils.ts";
import {
  loadBotCategoryContext,
  loadGeminiChatHistory,
} from "../shared/bot/conversation-context.ts";
import { finalizeBotResponseText } from "../shared/bot/response-finalization.ts";
import {
  buildFinancialInsightArgs,
  isFinancialInsightChartRequested,
  orderFinancialInsightAfterWrites,
  shouldRouteListExpensesToFinancialInsight,
} from "../shared/bot/financial-insight-intent.ts";
import { executeBotFinancialInsight } from "../shared/bot/financial-insight-tool.ts";
import {
  buildListedTransactionRows,
  clearActiveRecurringContext,
  clearActiveTransactionContext,
  clearLastListedTransactions,
  type LastListedTransaction,
  loadSessionState,
  normalizeLastListedTransactionFromRow,
  normalizeSessionState,
  type PendingBudgetDraft,
  readActiveTransactionContext,
  readLastListedTransactions,
  saveSessionState,
  type SessionState,
  setActiveRecurringContext,
  setActiveTransactionContext,
  setLastListedTransactions,
} from "../shared/bot/session-state.ts";
import {
  loadLatestUserPreferredCurrency,
  normalizePreferredCurrency,
} from "../shared/user-preferred-currency.ts";

// --- Constants & Types ---

const MODEL_NAME = "gemini-3.1-flash-lite";
// The next supported model after the primary; gemini-2.5-flash is deprecated.
const FALLBACK_MODEL_NAME = "gemini-3.5-flash-lite";
const SYSTEM_INSTRUCTION = buildBotSystemInstruction("WhatsApp");

const PROCESSING_ACK_DELAY_MS = 1000;
const IDEMPOTENCY_TTL_MINUTES = 60;
const TWILIO_WHATSAPP_BACKLOG_CUTOFF_MS = Date.parse("2026-12-08T00:00:00Z");
const TWILIO_MESSAGE_LOOKUP_TIMEOUT_MS = 2000;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const TYPING_FOLLOW_UP_DELAY_MS = 24000;
const GEMINI_PRE_REQUEST_DELAY_MS = botPreRequestDelayMs();
const GEMINI_MAX_RETRIES = 1;
const GEMINI_REQUEST_TIMEOUT_MS = 30000;
const WHATSAPP_CHUNK_TARGET_CHARS = 1450;

type IdempotencyRecord = {
  status: "processing" | "done" | "failed";
  response_text?: string;
  media_url?: string;
  delivery?: "twiml" | "api" | "template";
  error?: string;
  // The turn ran to completion and response_text is its real reply; only
  // delivering it failed.
  turn_completed?: boolean;
  // When this message was first accepted.
  started_at?: string;
  // The structured result of a finished in-app turn, replayed with its text.
  turn?: BotTurnResult;
};

// How long a message that is still being processed is answered with
// "pending" instead of being processed a second time.
const APP_TURN_IN_FLIGHT_MS = 90_000;

function xmlResponse(xml: string, status = 200) {
  return new Response(xml, {
    status,
    headers: { "Content-Type": "text/xml" },
  });
}

function escapeXml(value: string): string {
  return (value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildTwimlMessage(message?: string | null, mediaUrl?: string | null) {
  const body = (message || "").trim();
  const media = (mediaUrl || "").trim();
  if (!body && !media) {
    return `<?xml version="1.0" encoding="UTF-8"?><Response></Response>`;
  }

  if (!media) {
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(
      body,
    )}</Message></Response>`;
  }

  const bodyXml = body ? `<Body>${escapeXml(body)}</Body>` : "";
  const mediaXml = `<Media>${escapeXml(media)}</Media>`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${bodyXml}${mediaXml}</Message></Response>`;
}

async function sendTwilioWhatsAppTypingIndicator(
  accountSid: string,
  authToken: string,
  messageId?: string | null,
) {
  if (!accountSid || !authToken || !messageId) return false;
  try {
    const formData = new URLSearchParams();
    formData.append("messageId", messageId);
    formData.append("channel", "whatsapp");

    const response = await fetch(
      "https://messaging.twilio.com/v2/Indicators/Typing.json",
      {
        method: "POST",
        headers: {
          Authorization: "Basic " + btoa(`${accountSid}:${authToken}`),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: formData.toString(),
      },
    );

    if (!response.ok) {
      const body = await response.text();
      console.error(
        "[twilio-whatsapp-ai-bot] Failed to send typing indicator:",
        body,
      );
      return false;
    }

    return true;
  } catch (error) {
    console.error(
      "[twilio-whatsapp-ai-bot] Error while sending typing indicator:",
      error,
    );
    return false;
  }
}

function scheduleTwilioTypingFollowUp(
  accountSid: string,
  authToken: string,
  messageId?: string | null,
  delayMs: number = TYPING_FOLLOW_UP_DELAY_MS,
) {
  if (!accountSid || !authToken || !messageId) {
    return () => {};
  }

  let active = true;
  const timeoutId = setTimeout(() => {
    if (!active) return;
    void sendTwilioWhatsAppTypingIndicator(
      accountSid,
      authToken,
      messageId,
    ).catch((error) => {
      console.error("[twilio-whatsapp-ai-bot] Typing follow-up failed:", error);
    });
  }, delayMs);

  return () => {
    active = false;
    clearTimeout(timeoutId);
  };
}

function splitWhatsAppMessage(
  text: string,
  maxChars: number = WHATSAPP_CHUNK_TARGET_CHARS,
): string[] {
  const normalized = (text || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const codePoints = Array.from(normalized);
  if (codePoints.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let start = 0;

  while (start < codePoints.length) {
    let end = Math.min(start + maxChars, codePoints.length);

    if (end < codePoints.length) {
      const minBreak = Math.max(start + Math.floor(maxChars * 0.5), start + 1);
      for (let i = end - 1; i >= minBreak; i--) {
        const marker = codePoints[i];
        if (marker === "\n" || marker === " ") {
          end = i + 1;
          break;
        }
      }
    }

    const part = codePoints.slice(start, end).join("").trim();
    if (part) chunks.push(part);
    start = end;
  }

  return chunks;
}

async function sendWhatsAppMessageInChunks(
  accountSid: string,
  authToken: string,
  from: string,
  to: string,
  text: string,
): Promise<
  | { success: true; totalChunks: number }
  | { success: false; error: string; sentChunks: number; totalChunks: number }
> {
  const chunks = splitWhatsAppMessage(text);
  if (!chunks.length) {
    return {
      success: false,
      error: "empty_message",
      sentChunks: 0,
      totalChunks: 0,
    };
  }
  for (let i = 0; i < chunks.length; i++) {
    const sendResult = await sendWhatsAppMessage(
      accountSid,
      authToken,
      from,
      to,
      chunks[i],
    );
    if (!sendResult.success) {
      return {
        success: false,
        error: sendResult.error || "unknown",
        sentChunks: i,
        totalChunks: chunks.length,
      };
    }
  }
  return { success: true, totalChunks: chunks.length };
}

function coerceNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim().replace(/%/g, "");
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizePercentage(value: unknown): number | null {
  const raw = coerceNumber(value);
  if (raw == null) return null;
  if (raw > 0 && raw <= 1) return raw * 100;
  return raw;
}

function normalizeCategories(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter((entry) => entry.length > 0);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  }
  return [];
}

type NormalizedPocket = {
  name: string;
  percentage: number;
  categories: string[];
  color?: string;
  icon?: string;
};

function normalizePockets(input: unknown): NormalizedPocket[] {
  const rawList: any[] = Array.isArray(input)
    ? input
    : input && typeof input === "object"
      ? Object.entries(input as Record<string, unknown>).map(
          ([name, percentage]) => ({
            name,
            percentage,
          }),
        )
      : [];

  const pockets: NormalizedPocket[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const rawName = (entry as any).name ?? (entry as any).label ?? "";
    const name = typeof rawName === "string" ? rawName.trim() : "";
    if (!name) continue;

    const rawPercent =
      (entry as any).percentage ??
      (entry as any).percent ??
      (entry as any).pct ??
      (entry as any).ratio;
    const percent = normalizePercentage(rawPercent);
    if (percent == null) continue;

    const clamped = Math.max(0, Math.min(100, percent));
    const categories = normalizeCategories((entry as any).categories);
    const colorRaw =
      (entry as any).color ?? (entry as any).hex ?? (entry as any).hex_color;
    const iconRaw = (entry as any).icon ?? (entry as any).symbol;
    const color =
      typeof colorRaw === "string" && colorRaw.trim().length > 0
        ? colorRaw.trim()
        : undefined;
    const icon =
      typeof iconRaw === "string" && iconRaw.trim().length > 0
        ? iconRaw.trim()
        : undefined;
    pockets.push({ name, percentage: clamped, categories, color, icon });
  }
  return pockets;
}

const BUDGET_DRAFT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function getPendingBudget(
  state: SessionState | null,
): PendingBudgetDraft | null {
  const draft = state?.moneko_state?.pending_budget;
  if (!draft || typeof draft !== "object") return null;
  if (
    typeof draft.amount !== "number" ||
    !Number.isFinite(draft.amount) ||
    draft.amount <= 0
  ) {
    return null;
  }
  if (!draft.currency || typeof draft.currency !== "string") return null;
  if (!draft.period_month || typeof draft.period_month !== "string") {
    return null;
  }
  if (draft.created_at) {
    const ts = Date.parse(draft.created_at);
    if (!Number.isNaN(ts)) {
      const ageMs = Date.now() - ts;
      if (ageMs > BUDGET_DRAFT_MAX_AGE_MS) return null;
    }
  }
  return draft;
}

function setPendingBudget(
  state: SessionState | null,
  draft: PendingBudgetDraft,
): SessionState {
  const base = normalizeSessionState(state);
  return {
    ...base,
    moneko_state: {
      ...(base.moneko_state || {}),
      pending_budget: draft,
    },
  };
}

function clearPendingBudget(state: SessionState | null): SessionState {
  const base = normalizeSessionState(state);
  if (!base.moneko_state?.pending_budget) return base;
  const { pending_budget: _pending, ...rest } = base.moneko_state;
  if (Object.keys(rest).length === 0) {
    const { moneko_state: _state, ...withoutState } = base;
    return withoutState;
  }
  return { ...base, moneko_state: rest };
}

async function resolveBudgetForScope(
  supabase: SupabaseJsClient,
  userId: string,
  householdId: string | null,
  period_month: string,
  currency: string,
  _isPortfolio: boolean,
) {
  const budgetMonth = `${period_month.slice(0, 7)}-01`;
  let query = supabase
    .from("budgets")
    .select("id, total_budget_cents, currency, period_month")
    .eq("currency", currency)
    .eq("period_month", budgetMonth)
    .order("updated_at", { ascending: false })
    .limit(1);

  if (householdId) {
    query = query.eq("household_id", householdId);
  } else {
    query = query.eq("user_id", userId).is("household_id", null);
  }

  return query.maybeSingle();
}

async function resolveEnvelopeByName(
  supabase: SupabaseJsClient,
  budgetId: string,
  name: string,
) {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return { data: null, error: null } as const;
  const { data, error } = await supabase
    .from("budget_envelopes")
    .select("id, name, budget_percentage, budget_amount_cents")
    .eq("budget_id", budgetId);
  if (error || !data) return { data: null, error } as const;
  const found = (data as any[]).find(
    (row) =>
      typeof row?.name === "string" && row.name.toLowerCase() === normalized,
  );
  return { data: found ?? null, error: null } as const;
}

async function reportTwilioToolInvokeFailure(params: {
  toolName: string;
  targetFunction: string;
  formatted: string;
  error?: unknown;
  context?: Record<string, unknown>;
}) {
  return await reportBotToolInvokeFailure({
    functionName: "twilio-whatsapp-ai-bot",
    ...params,
  });
}

function fingerprintSecret(secret: string): string {
  if (!secret) return "missing";
  let hash = 0;
  for (let i = 0; i < secret.length; i++) {
    hash = ((hash << 5) - hash + secret.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(16).slice(0, 8);
}

function decodeJwtPayloadMeta(token: string | null | undefined): {
  role: string | null;
  iss: string | null;
  projectRef: string | null;
} {
  const raw = (token || "").trim();
  if (!raw) return { role: null, iss: null, projectRef: null };
  let jwt = raw;
  if (
    (jwt.startsWith('"') && jwt.endsWith('"')) ||
    (jwt.startsWith("'") && jwt.endsWith("'"))
  ) {
    jwt = jwt.slice(1, -1).trim();
  }
  while (/^bearer\s+/i.test(jwt)) {
    jwt = jwt.replace(/^bearer\s+/i, "").trim();
  }
  const parts = jwt.split(".");
  if (parts.length < 2) return { role: null, iss: null, projectRef: null };
  try {
    const payloadSegment = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded =
      payloadSegment + "=".repeat((4 - (payloadSegment.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    const iss = typeof payload?.iss === "string" ? payload.iss : null;
    const role = typeof payload?.role === "string" ? payload.role : null;
    let projectRef: string | null = null;
    if (iss) {
      const match = iss.match(/^https:\/\/([a-z0-9-]+)\.supabase\.co/i);
      projectRef = match?.[1] || null;
    }
    return { role, iss, projectRef };
  } catch {
    return { role: null, iss: null, projectRef: null };
  }
}

function getTwilioMessageSid(formData: FormData): string | null {
  const candidates = ["MessageSid", "SmsMessageSid", "SmsSid"];
  for (const key of candidates) {
    const value = formData.get(key)?.toString();
    if (value) return value;
  }
  return null;
}

async function reserveTwilioIdempotency(
  supabase: SupabaseJsClient,
  key: string,
  ttlMinutes: number = IDEMPOTENCY_TTL_MINUTES,
): Promise<{
  // "unavailable": the message could not be claimed, so it must not be
  // processed; processing it unclaimed would allow it to run twice.
  status: "new" | "duplicate" | "unavailable";
  result?: IdempotencyRecord | null;
}> {
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
  const result: IdempotencyRecord = {
    status: "processing",
    started_at: new Date().toISOString(),
  };

  const { error } = await supabase
    .from("idempotency_keys")
    .insert({ key, result, expires_at: expiresAt });

  if (!error) {
    return { status: "new" };
  }
  if (error.code === "23505") {
    const { data, error: readError } = await supabase
      .from("idempotency_keys")
      .select("result")
      .eq("key", key)
      .maybeSingle();
    if (readError) {
      console.error(
        "[twilio-whatsapp-ai-bot] idempotency duplicate read error:",
        readError,
      );
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "idempotency_read_duplicate",
        error: readError,
      });
    }
    return {
      status: "duplicate",
      result: (data?.result as IdempotencyRecord) || null,
    };
  }
  console.error("[twilio-whatsapp-ai-bot] idempotency reserve error:", error);
  await reportBotBackendError({
    functionName: "twilio-whatsapp-ai-bot",
    phase: "idempotency_reserve",
    error,
  });
  return { status: "unavailable" };
}

async function updateTwilioIdempotency(
  supabase: SupabaseJsClient,
  key: string,
  result: IdempotencyRecord,
  ttlMinutes: number = IDEMPOTENCY_TTL_MINUTES,
) {
  const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000).toISOString();
  const { error } = await supabase
    .from("idempotency_keys")
    .update({ result, expires_at: expiresAt })
    .eq("key", key);
  if (error) {
    console.error("[twilio-whatsapp-ai-bot] idempotency update error:", error);
    await reportBotBackendError({
      functionName: "twilio-whatsapp-ai-bot",
      phase: "idempotency_update",
      error,
    });
  }
}

// Twilio Signature Validation
async function validateTwilioRequest(
  req: Request,
  authToken: string,
): Promise<boolean> {
  const signatureHeader =
    req.headers.get("X-Twilio-Signature") ||
    req.headers.get("x-twilio-signature");
  if (!signatureHeader) return false;

  const url = Deno.env.get("TWILIO_WEBHOOK_URL") || req.url;
  const rawBody = await req.clone().text();
  const params = new URLSearchParams(rawBody);

  const keys = Array.from(params.keys()).sort();
  let concatenated = url;
  for (const k of keys) concatenated += k + (params.get(k) ?? "");

  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    cryptoKey,
    enc.encode(concatenated),
  );
  const bytes = new Uint8Array(signature);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const expected = btoa(binary);

  const expectedBytes = enc.encode(expected);
  const actualBytes = enc.encode(signatureHeader);
  if (expectedBytes.length !== actualBytes.length) return false;
  let mismatch = 0;
  for (let i = 0; i < expectedBytes.length; i++) {
    mismatch |= expectedBytes[i] ^ actualBytes[i];
  }
  return mismatch === 0;
}

// --- Main Handler ---

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const TWILIO_AUTH_TOKEN = Deno.env.get("TWILIO_AUTH_TOKEN");
  const TWILIO_ACCOUNT_SID = Deno.env.get("TWILIO_ACCOUNT_SID");
  const TWILIO_MESSAGING_SERVICE_SID = Deno.env.get(
    "TWILIO_MESSAGING_SERVICE_SID",
  );
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY");
  const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY");
  const WHATSAPP_DEBUG =
    (Deno.env.get("WHATSAPP_DEBUG") || "").toUpperCase() === "TRUE";
  const INTERNAL_FUNCTION_KEY = resolveInternalFunctionKey();
  const internalKeyMeta = resolveInternalFunctionKeyWithSource();
  const TWILIO_SKIP_SIGNATURE =
    (Deno.env.get("TWILIO_SKIP_SIGNATURE") || "").toLowerCase() === "true";

  const twilioAccountSid = TWILIO_ACCOUNT_SID || "";
  const twilioAuthToken = TWILIO_AUTH_TOKEN || "";
  let vertexConfig: ReturnType<typeof getVertexAiConfigFromEnv>;

  try {
    vertexConfig = getVertexAiConfigFromEnv();
  } catch (error) {
    console.error("[twilio-whatsapp-ai-bot] Vertex AI config error", error);
    await reportBotBackendError({
      functionName: "twilio-whatsapp-ai-bot",
      phase: "vertex_config",
      error,
    });
    return jsonResponse({ error: "Server configuration error" }, 500);
  }

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !INTERNAL_FUNCTION_KEY) {
    console.error("Missing environment variables");
    await reportBotBackendError({
      functionName: "twilio-whatsapp-ai-bot",
      phase: "missing_environment",
      error: new Error("Missing required environment variables"),
      context: {
        hasSupabaseUrl: !!SUPABASE_URL,
        hasServiceRoleKey: !!SUPABASE_SERVICE_ROLE_KEY,
        hasInternalFunctionKey: !!INTERNAL_FUNCTION_KEY,
      },
    });
    return jsonResponse({ error: "Server configuration error" }, 500);
  }

  if (WHATSAPP_DEBUG) {
    const secretSupabaseServiceRoleApiKey =
      Deno.env.get("SECRET_SUPABASE_SERVICE_ROLE_API_KEY") || "";
    const activeInvokeJwt =
      secretSupabaseServiceRoleApiKey || SUPABASE_SERVICE_ROLE_KEY || "";
    const serviceRoleMeta = decodeJwtPayloadMeta(activeInvokeJwt);
  }

  // 1. Determine channel and optionally validate Twilio signature
  const contentType = req.headers.get("content-type") || "";
  const authHeader = req.headers.get("Authorization") || "";
  const isJsonApp = contentType.includes("application/json") && !!authHeader;

  // --- Supabase clients (used by both channels) ---
  // Watches the requests each tool call sends, so a change that got no
  // definite answer is reported as unknown, never as failed.
  const writeTransport = createWriteTransport();
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: writeTransport.fetch },
  });
  const supabaseAuthed = SUPABASE_ANON_KEY
    ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        global: { headers: { Authorization: authHeader } },
      })
    : null;

  if (isJsonApp) {
    // App mode: expects JSON { session_id?, message?, attachments?: [{filename, contentType, data(base64)}] }
    let payload: any;
    try {
      payload = await req.json();
    } catch (e) {
      return jsonResponse({ error: "Invalid JSON body" }, 400);
    }

    if (!supabaseAuthed) {
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "app_auth_configuration",
        error: new Error("Supabase auth client is not configured"),
      });
      return jsonResponse({ error: "Auth client not configured" }, 500);
    }
    const { data: userData, error: userErr } =
      await supabaseAuthed.auth.getUser();
    if (userErr || !userData?.user) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }
    const userId = userData.user.id;

    // Resolve contact_id for this user (fallback to userId)
    const { data: contactRow, error: contactError } = await supabase
      .from("user_contacts")
      .select("id, preferred_currency, preferred_language, preferred_timezone")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (contactError) {
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "app_contact_context",
        error: contactError,
      });
    }
    const contactId = contactRow?.id || userId;
    const userCurrency = normalizePreferredCurrency(
      contactRow?.preferred_currency,
    );
    const userLang = resolvePreferredReplyLanguage(
      contactRow?.preferred_language,
      contactRow?.preferred_currency,
    );
    const userLangLabel = getReplyLanguagePromptLabel(userLang);
    const userTimezone = contactRow?.preferred_timezone || "UTC";

    const {
      categoryPreferences,
      categoryRemaps,
      allowedExpenseCategories,
      allowedIncomeCategories,
      categoryGuideForUser,
    } = await loadBotCategoryContext({ supabase, userId });

    const spaceMap = new Map<
      string,
      { id: string; name: string; isPortfolio: boolean }
    >();
    try {
      const { data: ownedSpaces, error: ownedSpacesError } = await supabase
        .from("households")
        .select("id, name, is_portfolio")
        .eq("owner_id", userId);
      if (ownedSpacesError) throw ownedSpacesError;
      for (const s of ownedSpaces || []) {
        const id = (s as any)?.id;
        const name =
          typeof (s as any)?.name === "string" ? (s as any).name : "";
        if (typeof id === "string" && name) {
          const record = {
            id,
            name,
            isPortfolio: (s as any)?.is_portfolio === true,
          };
          spaceMap.set(id, record);
          spaceMap.set(name.toLowerCase(), record);
        }
      }

      const { data: memberRows, error: memberRowsError } = await supabase
        .from("household_members")
        .select("household_id")
        .eq("user_id", userId);
      if (memberRowsError) throw memberRowsError;
      const memberIds = (memberRows || [])
        .map((r: any) => r?.household_id)
        .filter((id: any) => typeof id === "string" && id.length > 0);
      if (memberIds.length) {
        const { data: memberSpaces, error: memberSpacesError } = await supabase
          .from("households")
          .select("id, name, is_portfolio")
          .in("id", memberIds);
        if (memberSpacesError) throw memberSpacesError;
        for (const s of memberSpaces || []) {
          const id = (s as any)?.id;
          const name =
            typeof (s as any)?.name === "string" ? (s as any).name : "";
          if (typeof id === "string" && name) {
            const record = {
              id,
              name,
              isPortfolio: (s as any)?.is_portfolio === true,
            };
            spaceMap.set(id, record);
            spaceMap.set(name.toLowerCase(), record);
          }
        }
      }
    } catch (error) {
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "app_space_context",
        error,
      });
    }

    let preferredSpaceId = await loadBotPreferredSpaceId({
      supabase,
      userId,
      contactId,
      spaceMap,
    });

    const resolveAppRequestedWalletId = async (
      walletName: unknown,
      householdId: string | null,
    ) => resolveWalletIdInScope(supabase, userId, householdId, walletName);

    const sessionId = payload.session_id || `app:${userId}`;
    const messageText = payload.message?.toString() || "";
    // The client's own id for this message. A request repeated with the same
    // id is answered with the reply already produced, and every save in the
    // turn keeps the same operation key, so a retry can never store a
    // transaction twice.
    const clientMessageId =
      typeof payload.client_message_id === "string"
        ? payload.client_message_id.trim().slice(0, 100)
        : "";
    // Without it a retry could not be told from a new message, so the
    // message is not accepted.
    if (!clientMessageId) {
      return jsonResponse(
        {
          error: "client_message_id is required",
          code: "CLIENT_MESSAGE_ID_REQUIRED",
        },
        400,
      );
    }
    const appIdempotencyKey = `app_chat:${userId}:${clientMessageId}`;
    {
      const reserve = await reserveTwilioIdempotency(
        supabase,
        appIdempotencyKey,
      );
      const unavailable = () =>
        jsonResponse(
          {
            error: "Temporarily unavailable. Nothing was changed.",
            code: "TEMPORARILY_UNAVAILABLE",
            retryable: true,
          },
          503,
        );
      // The message could not be claimed, so nothing is run. The client
      // keeps it and sends it again with the same id.
      if (reserve.status === "unavailable") return unavailable();
      if (reserve.status === "duplicate") {
        const earlier = reserve.result;
        if (!earlier) return unavailable();
        if (
          earlier.status === "done" &&
          typeof earlier.response_text === "string"
        ) {
          return jsonResponse({
            text: earlier.response_text,
            mediaUrl: earlier.media_url,
            turn: earlier.turn ?? null,
            replayed: true,
          });
        }
        const pending = () =>
          jsonResponse({ text: "", turn: null, pending: true });
        // The same message is still being processed by another request. It
        // is not run a second time; the client keeps it pending and asks
        // again with the same id.
        const startedAt = Date.parse(earlier.started_at ?? "");
        if (
          earlier.status === "processing" &&
          Date.now() - startedAt < APP_TURN_IN_FLIGHT_MS
        ) {
          return pending();
        }
        // The earlier request never finished. Exactly one retry takes the
        // message over; every change it repeats is protected by the same
        // operation identities as before.
        const { data: taken, error: takeError } = await supabase
          .from("idempotency_keys")
          .update({
            result: {
              status: "processing",
              started_at: new Date().toISOString(),
            },
          })
          .eq("key", appIdempotencyKey)
          .eq("result->>started_at", earlier.started_at ?? "")
          .select("key");
        if (takeError) return unavailable();
        if (!Array.isArray(taken) || taken.length === 0) return pending();
      }
    }
    const attachments: any[] = Array.isArray(payload.attachments)
      ? payload.attachments
      : [];
    const debugNotes: string[] = [];

    // Ensure chat session
    let { data: session, error: sessionLookupError } = await supabase
      .from("chat_sessions")
      .select("id")
      .eq("user_id", userId)
      .eq("session_id", sessionId)
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (sessionLookupError) {
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "app_session_lookup",
        error: sessionLookupError,
      });
    }
    if (!session) {
      const { data: newSession, error: sessionError } = await supabase
        .from("chat_sessions")
        .insert({ user_id: userId, session_id: sessionId, model: MODEL_NAME })
        .select()
        .single();
      if (sessionError || !newSession) {
        await reportBotBackendError({
          functionName: "twilio-whatsapp-ai-bot",
          phase: "app_session_create",
          error: sessionError || new Error("Chat session was not returned"),
        });
        return jsonResponse(
          { error: "Failed to initialize chat session" },
          500,
        );
      }
      session = newSession;
    }

    if (!session) {
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "app_session_missing",
        error: new Error("Chat session is missing after initialization"),
      });
      return jsonResponse({ error: "Failed to initialize chat session" }, 500);
    }

    // Handle attachments: store to storage bucket "chat-attachments" (best-effort)
    const attachmentNotes: string[] = [];
    if (attachments.length) {
      const bucket = "chat-attachments";
      for (const att of attachments.slice(0, 5)) {
        if (!att?.data || !att?.filename) continue;
        try {
          const dataBytes = decodeBase64(att.data.toString());
          const path = `${userId}/${Date.now()}_${att.filename}`;
          const { data: upRes, error: upErr } = await supabase.storage
            .from(bucket)
            .upload(path, dataBytes, {
              contentType: att.contentType || "application/octet-stream",
              upsert: false,
            });
          if (upErr) {
            await reportBotBackendError({
              functionName: "twilio-whatsapp-ai-bot",
              phase: "app_attachment_upload",
              error: upErr,
            });
            attachmentNotes.push(`Upload failed for ${att.filename}`);
            continue;
          }
          const { data: publicUrl } = supabase.storage
            .from(bucket)
            .getPublicUrl(path);
          attachmentNotes.push(
            `Stored ${att.filename}: ${publicUrl.publicUrl}`,
          );
        } catch (e) {
          await reportBotBackendError({
            functionName: "twilio-whatsapp-ai-bot",
            phase: "app_attachment_upload",
            error: e,
          });
          attachmentNotes.push(`Upload exception for ${att.filename}`);
        }
      }
    }

    // Build user content text
    const userMessageContent = [messageText, attachmentNotes.join("\n")]
      .filter(Boolean)
      .join("\n");

    // History
    const rawHistory = await loadGeminiChatHistory({
      supabase,
      sessionId: session.id,
    });

    // Persist the incoming user message AFTER loading history so Gemini doesn't see it twice.
    await insertChatMessage(
      supabase,
      session.id,
      "user",
      userMessageContent,
      debugNotes,
      WHATSAPP_DEBUG,
    );

    const appSystemInstruction =
      SYSTEM_INSTRUCTION.replace("{{DATE}}", formatDateInTimeZone(userTimezone))
        .replace("{{CURRENCY}}", userCurrency)
        .replace("{{HOUSEHOLDS}}", "None")
        .replace(
          "{{WALLETS}}",
          "Available on request for the selected space only",
        )
        .replace("{{CATEGORIES}}", categoryGuideForUser)
        .replace("{{LANGUAGE}}", userLangLabel) +
      buildLanguageOverride(userLang);
    const toolsApp = [
      {
        name: "analyze_expense",
        description:
          "Extract one or more transactions from text or an attached receipt/audio/file. Call this only if you need structured items.",
        parameters: {
          type: "OBJECT",
          properties: {
            text: { type: "STRING" },
          },
        },
      },
      buildCreateCustomCategoryTool(),
      buildAddTransactionTool({ includeMerchant: true }),
      buildAddTransactionsBatchTool({ includeMerchant: true }),
      buildCreateSpaceTool(),
      buildCreateSpaceInviteTool(),
      buildGetSpaceInfoTool(),
      buildUpdateSpaceSettingsTool(),
      ...buildWalletTools(),
      buildUpdateTransactionTool({ includeMerchant: true }),
      buildDeleteTransactionTool(),
      buildListExpensesTool(),
      buildGenerateChartUrlTool(),
      buildSetDefaultSpaceTool(),
      financialReadTool,
      buildFinancialInsightTool(),
    ];

    let activeChat = createVertexBotChatSession({
      structuredReplies: true,
      modelName: MODEL_NAME,
      systemInstruction: appSystemInstruction,
      history: rawHistory as any,
      tools: [
        { function_declarations: cloneBotToolDeclarations(toolsApp) },
      ] as any,
      vertexConfig,
    });
    let response: any = null;
    let functionCalls: any[] = [];
    let finalResponseText = "";
    let mediaUrl: string | undefined;
    let lastToolResult: any = null;
    let lastToolCallName: string | null = null;
    const toolErrorTexts: string[] = [];
    let toolSucceededAny = false;
    let modelReplyUnavailable = false;
    // Ground truth for this turn, built only from tool results.
    const turnLedger = createBotTurnLedger();
    let remainderPending = false;
    // One stable identity per requested save, so this message can never
    // store the same transaction twice.
    const operationKeys = createBotOperationKeys(appIdempotencyKey);
    const assessReply = createVertexReplyAssessor({ vertexConfig });
    const groundingMode = resolveReplyGroundingMode(
      Deno.env.get("BOT_REPLY_GROUNDING_MODE"),
    );
    let groundingAudit: ReplyGroundingAudit | null = null;
    let groundingCorrections = 0;
    let toolIterationBudget = 3;
    let lastBudgetPockets: Array<{ name: string; percentage: number }> | null =
      null;
    let toolIterations = 0;

    try {
      const result = await sendGeminiMessageWithRetry(
        activeChat as any,
        userMessageContent,
        {
          preRequestDelayMs: GEMINI_PRE_REQUEST_DELAY_MS,
          maxRetries: GEMINI_MAX_RETRIES,
          logPrefix: "twilio-whatsapp-ai-bot",
          fallbackModelName: FALLBACK_MODEL_NAME,
          fallbackChatFactory: (modelName, history) => {
            return createVertexBotChatSession({
              structuredReplies: true,
              modelName,
              systemInstruction: appSystemInstruction,
              history,
              tools: [
                { function_declarations: cloneBotToolDeclarations(toolsApp) },
              ] as any,
              vertexConfig,
            });
          },
          onChatSwitched: (chatSession) => {
            activeChat = chatSession as any;
          },
        },
      );
      response = await result.response;
      functionCalls = (response.functionCalls() as any[]) || [];
      finalResponseText = response.text();
    } catch (error) {
      console.error(
        "[twilio-whatsapp-ai-bot] Failed to get initial AI response:",
        error,
      );

      await reportVertexAiFailure({
        functionName: "twilio-whatsapp-ai-bot",
        error,
        phase: "initial_ai_response",
        modelName: MODEL_NAME,
        context: {
          message: messageText,
          hasAttachment: attachments.length > 0,
        },
      });

      if (WHATSAPP_DEBUG) {
        debugNotes.push(`initial-ai-error: ${String(error)}`);
      }
      finalResponseText = isRetryableGeminiError(error)
        ? buildGeminiHighDemandMessage(userLang)
        : buildProcessingFailureMessage(userLang);
      modelReplyUnavailable = true;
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
          userMessage: messageText,
          ledger: turnLedger,
          assess: assessReply,
          chat: activeChat as any,
          language: userLang,
          languageLabel: userLangLabel,
          // A correction is a new user turn, which the model protocol does
          // not allow while tool calls are still unanswered.
          canCorrect:
            groundingCorrections < 1 &&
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
      for (const call of functionCalls) {
        let toolResult = {};
        applyPreferredSpaceDefaultToToolCall(call, preferredSpaceId);
        const executionToolName =
          call.name === "list_expenses" &&
          shouldRouteListExpensesToFinancialInsight(call.args)
            ? "financial_insight"
            : call.name;
        // Every exit from this dispatch reaches the bookkeeping below, so each
        // call gets exactly one tool response and one entry in the turn ledger.
        // A change runs only under a durable claim of its operation, so a
        // repeat of this message can never send it a second time.
        let operationClaim: BotOperationClaim | null = null;
        toolDispatch: try {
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
          if (
            [
              "list_expenses",
              "financial_insight",
              "get_budget",
              "list_wallets",
              "get_space_info",
            ].includes(call.name) &&
            hasUnknownReadSpace(call.args, spaceMap)
          ) {
            toolResult = { error: "Unknown space." };
          } else if (
            call.name === "read_finances" ||
            call.name === "get_budget"
          ) {
            toolResult = await executeFinancialRead({
              supabase,
              userId,
              currency: userCurrency,
              timezone: userTimezone,
              args:
                call.name === "get_budget"
                  ? { ...call.args, view: "pockets", include_chart: true }
                  : call.args || {},
            });
          } else if (call.name === "analyze_expense") {
            const text =
              typeof call.args?.text === "string" ? call.args.text.trim() : "";
            const hasMedia =
              !!call.args?.media && typeof call.args.media === "object";

            if (hasMedia) {
              toolResult = {
                error:
                  "Media analysis is not available in app mode. Provide text to analyze.",
              };
            } else if (!text) {
              toolResult = { error: "No text provided to analyze." };
            } else {
              toolResult = await runAnalyzeExpenseWithTimeout(
                {
                  userId,
                  text,
                  currency: userCurrency,
                  allowedExpenseCategories,
                  allowedIncomeCategories,
                  categoryPreferences,
                  categoryRemaps,
                },
                GEMINI_API_KEY,
                30000,
                "Analysis is taking longer than expected. Please try again.",
                {
                  preferredTimezone: userTimezone,
                  merchantEnrichment: { supabase },
                  categorySpaceId: preferredSpaceId,
                },
              );
            }
            toolResult = annotateUnsavedAnalysisResult(toolResult);
          } else if (executionToolName === "list_expenses") {
            const { householdId, spaceMeta } = resolveBotSpaceScope(
              call.args,
              spaceMap,
            );
            const normalizedScope = String(
              call.args.space_scope || call.args.scope || "",
            )
              .trim()
              .toLowerCase()
              .replace(/[\s-]+/g, "_");
            const { data, error, hasMore } = await fetchExpensesDirect(
              supabase,
              userId,
              {
                limit: call.args.limit || 50,
                startDate: call.args.start_date,
                endDate: call.args.end_date,
                householdId,
                isPortfolio:
                  spaceMeta?.isPortfolio === true ||
                  normalizedScope === "private_space",

                personalOnly: ["personal", "personal_account"].includes(
                  normalizedScope,
                ),
                sharedOnly: ["shared", "shared_space"].includes(
                  normalizedScope,
                ),
                currency: call.args.currency || undefined,
                type: call.args.type || undefined,
              },
            );
            if (error) {
              toolResult = { error };
            } else {
              const memoryItems = (data || [])
                .map((row: any) => normalizeLastListedTransactionFromRow(row))
                .filter(Boolean) as LastListedTransaction[];

              let state = await loadSessionState(
                supabase,
                String(session.id),
                debugNotes,
                WHATSAPP_DEBUG,
              );
              state = setLastListedTransactions(state, memoryItems);

              // If there's exactly one transaction, set it as the active context
              // This helps with follow-up questions like "delete it" or "change the amount"
              if (memoryItems.length === 1) {
                const single = memoryItems[0];
                console.log(
                  "[twilio-whatsapp-ai-bot] auto-setting active transaction context (single result)",
                  {
                    transaction_id: single.id.slice(0, 8),
                    description: single.description,
                  },
                );
                state = setActiveTransactionContext(state, {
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
                String(session.id),
                state,
                debugNotes,
                WHATSAPP_DEBUG,
              );

              const normalized = normalizeExpensesForTool(
                data || [],
                userCurrency,
              );
              const chartUrl = buildCategoryChart(normalized);
              if (chartUrl) mediaUrl = chartUrl;
              const safeExpenses = buildListedTransactionRows(
                memoryItems,
                spaceMap,
              );
              const isTruncated =
                memoryItems.length > safeExpenses.length || hasMore;
              toolResult = {
                expenses: safeExpenses,
                returned_count: safeExpenses.length,
                truncated: isTruncated,
                ...(isTruncated
                  ? {
                      note: "This list is incomplete. Narrow start_date and end_date before concluding that a transaction is missing, and never compute totals from it.",
                    }
                  : {}),
                chart_url: chartUrl,
                has_selection_memory: true,
              };
            }
          } else if (call.name === "create_space") {
            toolResult = await createBotSpace({
              supabase,
              userId,
              args: call.args || {},
              defaultCurrency: userCurrency,
            });
            upsertBotSpaceMetaFromToolResult(toolResult, spaceMap);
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
            const updatesArgs =
              call.args?.updates &&
              typeof call.args.updates === "object" &&
              !Array.isArray(call.args.updates)
                ? call.args.updates
                : null;
            if (!updatesArgs) {
              toolResult = { error: "updates is required" };
            } else {
              let state = await loadSessionState(
                supabase,
                String(session.id),
                debugNotes,
                WHATSAPP_DEBUG,
              );
              const lastRead = readLastListedTransactions(state);
              if (!lastRead.items && lastRead.expired) {
                state = clearLastListedTransactions(state);
                await saveSessionState(
                  supabase,
                  String(session.id),
                  state,
                  debugNotes,
                  WHATSAPP_DEBUG,
                );
              }

              const items = lastRead.items || [];
              const resolved = await resolveBotTransactionSelection({
                supabase,
                userId,
                args: call.args,
                items,
                sessionState: state,
                logPrefix: "twilio-whatsapp-ai-bot",
              });
              if ("needs_disambiguation" in resolved) {
                toolResult = resolved;
              } else if ("error" in resolved) {
                toolResult = { error: resolved.error };
              } else {
                const updates: Record<string, unknown> = {};
                if (updatesArgs.amount != null) {
                  const amount = Number(updatesArgs.amount);
                  if (Number.isFinite(amount)) {
                    updates.amount_cents = Math.round(amount * 100);
                  }
                }
                if (updatesArgs.category != null) {
                  updates.category = updatesArgs.category;
                }
                if (updatesArgs.description != null) {
                  updates.raw_text = updatesArgs.description;
                }
                if (updatesArgs.merchant !== undefined) {
                  const normalizedMerchant =
                    typeof updatesArgs.merchant === "string"
                      ? updatesArgs.merchant.trim()
                      : "";
                  updates.merchant = normalizedMerchant || null;
                  const merchantIdentity =
                    await resolveBotMerchantIdentityFields({
                      transaction: {
                        merchant: normalizedMerchant,
                        currency: String(
                          updatesArgs.currency ??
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
                if (updatesArgs.currency != null) {
                  updates.currency = updatesArgs.currency;
                }
                if (updatesArgs.date != null) {
                  updates.date = normalizeDateInput(
                    updatesArgs.date,
                    formatDateInTimeZone(userTimezone),
                  );
                }
                if (updatesArgs.source != null) {
                  updates.source = updatesArgs.source;
                }

                const updateRequestBody: Record<string, unknown> = {
                  userId,
                  expenseId: resolved.candidate.id,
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
                      "twilio-whatsapp-ai-bot",
                    );
                  if (walletResolution.error) {
                    toolResult = { error: walletResolution.error };
                  } else {
                    updates.account_id = walletResolution.accountId || null;
                    const currencyResult = resolveWalletTransactionCurrency({
                      wallet: walletResolution,
                      walletName:
                        (updatesArgs as any).wallet_name ||
                        (updatesArgs as any).wallet_id ||
                        (updatesArgs as any).account_id,
                      transactionCurrency:
                        updates.currency || resolved.candidate.currency,
                      fallbackCurrency: userCurrency,
                      hasExplicitCurrency: hasExplicitTransactionCurrency(
                        updatesArgs as Record<string, unknown>,
                      ),
                    });
                    if (currencyResult.error || !currencyResult.currency) {
                      toolResult = { error: currencyResult.error };
                    } else if (walletResolution.accountId) {
                      updates.currency = currencyResult.currency;
                    }
                  }
                }

                const targetHouseholdId = scopeResult.householdId;
                if (
                  !(toolResult as any)?.error &&
                  targetHouseholdId &&
                  ((updatesArgs as any).payer_name !== undefined ||
                    (updatesArgs as any).paid_by !== undefined ||
                    Array.isArray((updatesArgs as any).member_splits))
                ) {
                  const splitConfig = await resolveHouseholdSplitConfig(
                    supabase,
                    targetHouseholdId,
                    userId,
                    typeof updatesArgs.amount === "number"
                      ? Number(updatesArgs.amount)
                      : resolved.candidate.amountMajor || 0,
                    updatesArgs,
                  );
                  if (splitConfig.payerUserId) {
                    updates.payer_user_id = splitConfig.payerUserId;
                    updateRequestBody.payerUserId = splitConfig.payerUserId;
                  }
                  if (splitConfig.customSplits) {
                    const isScopeMove =
                      targetHouseholdId !==
                      (resolved.candidate.household_id || null);
                    if (isScopeMove) {
                      updateRequestBody.customSplits = splitConfig.customSplits;
                      updateRequestBody.householdId = targetHouseholdId;
                    } else {
                      updateRequestBody.splitUpdate = splitConfig.customSplits;
                    }
                  }
                }
                if (updatesArgs.is_recurring === true) {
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
                    anchor_date:
                      typeof updates.date === "string"
                        ? updates.date
                        : resolved.candidate.date ||
                          formatDateInTimeZone(userTimezone),
                  };
                } else if (updatesArgs.is_recurring === false) {
                  updates.is_recurring = false;
                  updates.recurrence_rule = null;
                } else if (updatesArgs.recurrence_rule) {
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
                    anchor_date:
                      typeof updates.date === "string"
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
                  toolResult = { error: "No updates provided" };
                } else if (!(toolResult as any)?.error) {
                  const candidateSummary = [
                    resolved.candidate.date,
                    `${resolved.candidate.amountMajor || 0} ${
                      resolved.candidate.currency || ""
                    }`.trim(),
                    resolved.candidate.category,
                    resolved.candidate.description,
                  ]
                    .filter((v) => String(v || "").trim().length > 0)
                    .join(" | ")
                    .slice(0, 180);

                  if (!INTERNAL_FUNCTION_KEY) {
                    console.error(
                      "[twilio-whatsapp-ai-bot] update-expense invoke skipped: missing internal key",
                      {
                        updatesKeys: Object.keys(updates),
                        candidateSummary,
                      },
                    );
                    toolResult = { error: "Internal key not configured" };
                  } else {
                    const { data, error } = await supabase.functions.invoke(
                      "update-expense",
                      {
                        body: updateRequestBody,
                        headers: buildInternalInvokeHeaders(
                          INTERNAL_FUNCTION_KEY,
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
                        "[twilio-whatsapp-ai-bot] update-expense invoke failed",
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
                      if (WHATSAPP_DEBUG && Array.isArray(debugNotes)) {
                        debugNotes.push(
                          `update_transaction update-expense failed: ${formattedBase} (status: ${
                            status ?? "unknown"
                          }, code: ${code ?? "none"})`,
                        );
                      }
                      toolResult = { error: formatted };
                    }
                  }
                }
              }
            }
          } else if (call.name === "delete_transaction") {
            let state = await loadSessionState(
              supabase,
              String(session.id),
              debugNotes,
              WHATSAPP_DEBUG,
            );
            const lastRead = readLastListedTransactions(state);
            if (!lastRead.items && lastRead.expired) {
              state = clearLastListedTransactions(state);
              await saveSessionState(
                supabase,
                String(session.id),
                state,
                debugNotes,
                WHATSAPP_DEBUG,
              );
            }

            const items = lastRead.items || [];
            const resolved = await resolveBotTransactionSelection({
              supabase,
              userId,
              args: call.args,
              items,
              sessionState: state,
              logPrefix: "twilio-whatsapp-ai-bot",
            });
            if ("needs_disambiguation" in resolved) {
              toolResult = resolved;
            } else if ("error" in resolved) {
              toolResult = { error: resolved.error };
            } else {
              const deleteResult = await invokeTransactionDelete(
                supabase,
                INTERNAL_FUNCTION_KEY,
                userId,
                resolved.candidate.id,
              );
              toolResult = deleteResult.success
                ? { success: true, deleted: resolved.candidate }
                : {
                    error: deleteResult.formatted,
                  };
            }
          } else if (call.name === "create_custom_category") {
            const transactionType =
              String(call.args?.transaction_type || "expense").toLowerCase() ===
              "income"
                ? "income"
                : "expense";
            try {
              const created = await upsertUserCustomCategory({
                supabase,
                userId,
                categoryName: String(call.args?.name || ""),
                transactionType,
                colorArgb: Number.isFinite(Number(call.args?.color_argb))
                  ? Number(call.args?.color_argb)
                  : null,
                iconKey:
                  typeof call.args?.icon_key === "string"
                    ? call.args.icon_key
                    : null,
              });
              const targetList =
                transactionType === "income"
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
              toolResult = { error: formatInvokeError(error) };
            }
          } else if (call.name === "add_transaction") {
            let householdId = (call.args.space_id ||
              call.args.household_id ||
              null) as string | null;
            const householdName = (
              call.args.space_name ||
              call.args.household_name ||
              ""
            )
              .toString()
              .toLowerCase();
            if (!householdId && householdName) {
              const matchingSpace = Array.from(spaceMap.values()).find(
                (space) => space.name.toLowerCase() === householdName,
              );
              householdId = matchingSpace?.id ?? null;
            }
            const spaceMeta = householdId
              ? spaceMap.get(householdId)
              : undefined;
            const transactionResult = normalizeTransactionToolArgs(call.args, {
              date: call.args.date || formatDateInTimeZone(userTimezone),
              currency: userCurrency,
              currencyEvidenceText: userMessageContent,
            });
            if (!transactionResult.ok) {
              toolResult = { error: transactionResult.error };
              break toolDispatch;
            }
            const transaction = transactionResult.transaction;
            const canUseHouseholdSplits =
              !!householdId && spaceMeta?.isPortfolio !== true;
            const splitConfig = canUseHouseholdSplits
              ? await resolveHouseholdSplitConfig(
                  supabase,
                  householdId!,
                  userId,
                  transaction.amount,
                  call.args,
                )
              : {};
            const requestedWallet = await resolveWalletForTransactionToolCall(
              supabase,
              userId,
              householdId,
              call.args,
              "twilio-whatsapp-ai-bot",
            );
            if (requestedWallet.error) {
              toolResult = { error: requestedWallet.error };
              break toolDispatch;
            }
            const currencyResult = resolveWalletTransactionCurrency({
              wallet: requestedWallet,
              walletName: call.args.wallet_name,
              transactionCurrency: transaction.currency,
              fallbackCurrency: userCurrency,
              hasExplicitCurrency: hasExplicitTransactionCurrency(call.args),
            });
            if (currencyResult.error || !currencyResult.currency) {
              toolResult = { error: currencyResult.error };
              break toolDispatch;
            }
            console.log(
              "[twilio-whatsapp-ai-bot] add_transaction: invoking save",
              {
                type: transaction.type,
                amount: transaction.amount,
                category: transaction.category,
                currency: currencyResult.currency,
                householdId,
                isPortfolio:
                  spaceMeta?.isPortfolio ??
                  (call.args.space_type === "private_space" ||
                    call.args.is_portfolio === true),
              },
            );
            const saved = await executeTransactionSave(
              supabase,
              INTERNAL_FUNCTION_KEY,
              userId,
              {
                type: transaction.type,
                amount: transaction.amount,
                category: transaction.category,
                date: transaction.date!,
                currency: currencyResult.currency,
                description: transaction.description,
                merchant: transaction.merchant,
                merchantSourceText: userMessageContent,
                ...merchantIdentitySaveFields(transaction),
                householdId,
                isPortfolio:
                  spaceMeta?.isPortfolio ??
                  (call.args.space_type === "private_space" ||
                    call.args.is_portfolio === true),
                accountId: requestedWallet.accountId ?? undefined,
                payerUserId: splitConfig.payerUserId,
                customSplits: splitConfig.customSplits,
                isRecurring: call.args.is_recurring === true,
                recurrence_rule:
                  call.args.is_recurring === true
                    ? buildRecurrenceRule(call.args, transaction.date!) || {
                        frequency: "monthly",
                        interval: 1,
                        anchor_date: transaction.date!,
                      }
                    : undefined,
                source: call.args.source,
                ownerType: call.args.owner_type,
                privacyScope: call.args.privacy_scope,
                preferredTimezone: userTimezone,
                notifyActor: true,
                idempotencyKey: await operationKeys.saveKey({
                  item: call.args.request_item,
                  type: transaction.type,
                  amount: transaction.amount,
                  currency: currencyResult.currency,
                  date: transaction.date!,
                  householdId,
                  accountId: requestedWallet.accountId,
                  isRecurring: call.args.is_recurring === true,
                }),
              },
            );
            const { data, error } = saved;
            console.log(
              "[twilio-whatsapp-ai-bot] add_transaction: save result",
              {
                success: !error,
                hasData: !!data,
                error: error ? String(error) : null,
              },
            );
            // What the persistence function reported, and nothing else.
            toolResult = saved.result;
          } else if (call.name === "add_transactions_batch") {
            // Batch save for multiple transactions
            const rawTransactions = Array.isArray(call.args.transactions)
              ? call.args.transactions
              : [];

            if (rawTransactions.length === 0) {
              toolResult = { error: "No transactions provided" };
            } else {
              let householdId = (call.args.space_id ||
                call.args.household_id ||
                null) as string | null;
              const householdName = (
                call.args.space_name ||
                call.args.household_name ||
                ""
              )
                .toString()
                .toLowerCase();
              if (!householdId && householdName) {
                const matchingSpace = Array.from(spaceMap.values()).find(
                  (space) => space.name.toLowerCase() === householdName,
                );
                householdId = matchingSpace?.id ?? null;
              }
              const spaceMeta = householdId
                ? spaceMap.get(householdId)
                : undefined;
              const isPortfolio =
                spaceMeta?.isPortfolio ??
                (call.args.space_type === "private_space" ||
                  call.args.is_portfolio === true);

              // Build transactions array for the batch endpoint
              const batchTransactions: any[] = [];
              const defaultDate = formatDateInTimeZone(userTimezone);

              for (const [index, tx] of rawTransactions.entries()) {
                const transactionResult = normalizeTransactionToolArgs(tx, {
                  date: tx.date || defaultDate,
                  currency: userCurrency,
                  currencyEvidenceText: userMessageContent,
                });
                if (!transactionResult.ok) {
                  toolResult = {
                    error: `Transaction ${
                      index + 1
                    }: ${transactionResult.error}`,
                  };
                  break;
                }
                const transaction = transactionResult.transaction;
                const requestedWallet =
                  await resolveWalletForTransactionToolCall(
                    supabase,
                    userId,
                    householdId,
                    tx,
                    "twilio-whatsapp-ai-bot",
                  );
                if (requestedWallet.error) {
                  toolResult = { error: requestedWallet.error };
                  break;
                }
                const currencyResult = resolveWalletTransactionCurrency({
                  wallet: requestedWallet,
                  walletName: tx.wallet_name,
                  transactionCurrency: transaction.currency,
                  fallbackCurrency: userCurrency,
                  hasExplicitCurrency: hasExplicitTransactionCurrency(tx),
                });
                if (currencyResult.error || !currencyResult.currency) {
                  toolResult = { error: currencyResult.error };
                  break;
                }
                const merchantIdentity = await resolveBotMerchantIdentityFields(
                  {
                    transaction: {
                      ...transaction,
                      currency: currencyResult.currency,
                    },
                    supabase,
                    userId,
                    preferredTimezone: userTimezone,
                    sourceText: userMessageContent,
                  },
                );

                // Resolve splits for shared-space transactions.
                let payerUserId: string | undefined;
                let customSplits: CustomSplits | undefined;

                if (householdId && !isPortfolio) {
                  const splitConfig = await resolveHouseholdSplitConfig(
                    supabase,
                    householdId,
                    userId,
                    transaction.amount,
                    tx,
                  );
                  payerUserId = splitConfig.payerUserId;
                  customSplits = splitConfig.customSplits;
                }

                batchTransactions.push({
                  idempotencyKey: await operationKeys.saveKey({
                    item: tx.request_item,
                    type: transaction.type,
                    amount: transaction.amount,
                    currency: currencyResult.currency,
                    date: transaction.date!,
                    householdId,
                    accountId: requestedWallet.accountId,
                    isRecurring: tx.is_recurring === true,
                  }),
                  type: transaction.type,
                  amount: transaction.amount,
                  category: transaction.category,
                  currency: currencyResult.currency,
                  accountId: requestedWallet.accountId ?? undefined,
                  date: transaction.date!,
                  description: transaction.description,
                  merchant: transaction.merchant,
                  ...merchantIdentity,
                  source: tx.source,
                  ownerType:
                    tx.owner_type === "space"
                      ? "household"
                      : tx.owner_type || "me",
                  privacyScope: tx.privacy_scope || "full",
                  payerUserId,
                  customSplits,
                  isRecurring: tx.is_recurring === true,
                  recurrence_rule:
                    tx.is_recurring === true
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

              if ((toolResult as any)?.error) {
                break toolDispatch;
              }

              // Call save-transactions-batch via direct function invoke.
              const internalKey = INTERNAL_FUNCTION_KEY;

              const { data, error } = await supabase.functions.invoke(
                "save-transactions-batch",
                {
                  body: {
                    userId,
                    householdId,
                    isPortfolio,
                    transactions: batchTransactions,
                    actorNotification: { version: 1 },
                  },
                  headers: internalKey
                    ? buildInternalInvokeHeaders(internalKey)
                    : {},
                },
              );

              const success = !error && data?.success === true;
              if (success) {
                toolResult = {
                  success: true,
                  summary: data?.summary,
                  results: data?.results,
                };
              } else {
                toolResult = {
                  error:
                    formatInvokeError(error ?? data?.error) ||
                    "Failed to save transactions",
                  ...(data?.summary
                    ? { summary: data.summary, results: data.results }
                    : {}),
                };
              }
            }
          } else if (call.name === "list_wallets") {
            const { householdId } = resolveBotSpaceScope(call.args, spaceMap);
            toolResult = (
              await listBotWallets({
                supabase,
                internalFunctionKey: INTERNAL_FUNCTION_KEY,
                userId,
                householdId,
                includeArchived: call.args.include_archived === true,
              })
            ).result;
          } else if (call.name === "create_wallet") {
            const { householdId } = resolveBotSpaceScope(call.args, spaceMap);
            const walletResult = await createBotWalletFromToolCall({
              supabase,
              internalFunctionKey: INTERNAL_FUNCTION_KEY,
              userId,
              householdId,
              args: call.args,
            });
            toolResult = walletResult.result;
            if (walletResult.failure) {
              await reportTwilioToolInvokeFailure({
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
              internalFunctionKey: INTERNAL_FUNCTION_KEY,
              userId,
              householdId,
              args: call.args || {},
              logPrefix: "twilio-whatsapp-ai-bot",
            });
            toolResult = walletResult.result;
            if (walletResult.failure) {
              await reportTwilioToolInvokeFailure({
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
              internalFunctionKey: INTERNAL_FUNCTION_KEY,
              userId,
              spaceMap,
              args: call.args || {},
              defaultDate: formatDateInTimeZone(userTimezone),
              logPrefix: "twilio-whatsapp-ai-bot",
            });
            toolResult = walletResult.result;
            if (walletResult.failure) {
              await reportTwilioToolInvokeFailure({
                toolName: "create_wallet_transfer",
                targetFunction: walletResult.failure.targetFunction,
                formatted: walletResult.failure.formatted,
                error: walletResult.failure.error,
                context: walletResult.failure.context,
              });
            }
          } else if (call.name === "generate_chart_url") {
            const chartConfig = {
              type: call.args.chart_type,
              data: {
                labels: call.args.labels,
                datasets: [
                  {
                    label: call.args.title || "Data",
                    data: call.args.data,
                  },
                ],
              },
              options: { title: { display: true, text: call.args.title } },
            };
            const longUrl = `https://quickchart.io/chart?c=${encodeURIComponent(
              JSON.stringify(chartConfig),
            )}`;
            const url =
              (await createQuickChartShortUrl(chartConfig)) || longUrl;
            toolResult = { url };
            mediaUrl = url;
          } else if (executionToolName === "financial_insight") {
            toolResult = await executeBotFinancialInsight({
              supabase,
              userId,
              currency: userCurrency,
              timezone: userTimezone,
              args:
                call.name === "list_expenses"
                  ? buildFinancialInsightArgs(call.args)
                  : call.args || {},
              spaceMap: await loadFinanceSpaces(supabase, userId),
              logPrefix: "twilio-whatsapp-ai-bot",
              chartRequested: isFinancialInsightChartRequested(call.args),
            });
            const chartUrl = extractChartMediaUrlFromToolResult(toolResult);
            if (chartUrl) mediaUrl = chartUrl;
          } else {
            toolResult = { error: "Tool not supported in app mode" };
          }
        } catch (e) {
          toolResult = { error: String(e) };
          writeTransport.threw();
        }
        if (operationClaim?.run) {
          toolResult = await operationClaim.settle(
            toolResult ?? {},
            writeTransport.uncertain(),
          );
        }

        if (shouldReportBotToolResult(toolResult)) {
          await reportBotBackendError({
            functionName: "twilio-whatsapp-ai-bot",
            phase: "app_tool_result",
            error: (toolResult as any).error,
            context: { toolName: call.name },
          });
        }

        lastToolResult = toolResult;
        lastToolCallName = typeof call?.name === "string" ? call.name : null;
        if (typeof (toolResult as any)?.error === "string") {
          toolErrorTexts.push((toolResult as any).error);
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
        const finalResult = await sendGeminiMessageWithRetry(
          activeChat as any,
          toolResponses,
          {
            preRequestDelayMs: GEMINI_PRE_REQUEST_DELAY_MS,
            maxRetries: GEMINI_MAX_RETRIES,
            logPrefix: "twilio-whatsapp-ai-bot",
            fallbackModelName: FALLBACK_MODEL_NAME,
            fallbackChatFactory: (modelName, history) => {
              return createVertexBotChatSession({
                structuredReplies: true,
                modelName,
                systemInstruction: appSystemInstruction,
                history,
                tools: [
                  { function_declarations: cloneBotToolDeclarations(toolsApp) },
                ] as any,
                vertexConfig,
              });
            },
            onChatSwitched: (chatSession) => {
              activeChat = chatSession as any;
            },
          },
        );
        response = await finalResult.response;
        functionCalls = (response.functionCalls() as any[]) || [];
        const candidate = response.text();
        if (candidate && candidate.trim()) {
          finalResponseText = candidate;
        }
      } catch (error) {
        console.error(
          "[twilio-whatsapp-ai-bot] Failed to get final AI response:",
          error,
        );

        await reportVertexAiFailure({
          functionName: "twilio-whatsapp-ai-bot",
          error,
          phase: "final_ai_response",
          modelName: MODEL_NAME,
          context: {
            toolIterations,
            lastToolCalls: functionCalls?.length || 0,
          },
        });

        if (WHATSAPP_DEBUG) {
          debugNotes.push(`final-ai-error: ${String(error)}`);
        }
        finalResponseText = isRetryableGeminiError(error)
          ? buildGeminiHighDemandMessage(userLang)
          : buildProcessingFailureMessage(userLang);
        modelReplyUnavailable = true;
        functionCalls = [];
      }
      toolIterations++;
    }

    const appTurnFacts = summarizeBotTurn(turnLedger);
    finalResponseText = finalizeBotResponseText({
      finalResponseText,
      toolSucceededAny,
      lastBudgetPockets,
      lastToolCallName,
      lastToolResult,
      toolErrorTexts,
      writeSucceeded: appTurnFacts.writeSucceeded,
      writeFailed: appTurnFacts.writeFailed,
      language: userLang,
    });
    // What was and was not stored is stated by code from the tool outcomes,
    // in the user's own language, number and date format.
    finalResponseText = appendTurnStatus({
      text: finalResponseText,
      ledger: turnLedger,
      language: userLang,
      replyWasReplaced: groundingAudit?.replaced === true,
      remainderUnanswered:
        remainderPending &&
        (groundingAudit?.replaced === true || modelReplyUnavailable),
    });
    const appGroundingRecord = buildGroundingRecord({
      audit: groundingAudit,
      ledger: turnLedger,
      mode: groundingMode,
      corrections: groundingCorrections,
    });
    console.log(
      "[twilio-whatsapp-ai-bot] app grounding",
      appGroundingRecord.log,
    );

    await insertChatMessage(
      supabase,
      session.id,
      "assistant",
      finalResponseText,
      debugNotes,
      WHATSAPP_DEBUG,
      { grounding: appGroundingRecord.metadata },
    );

    // A replaced reply carries no chart from the turn it replaced.
    const appMediaUrl = groundingAudit?.replaced ? undefined : mediaUrl;
    // What the turn actually did, from tool outcomes only. Clients render
    // confirmed changes and refresh their data from this, never from the
    // wording of `text`.
    const appTurnResult = buildTurnResult(turnLedger);
    await updateTwilioIdempotency(supabase, appIdempotencyKey, {
      status: "done",
      response_text: finalResponseText,
      media_url: appMediaUrl,
      turn: appTurnResult,
    });
    return jsonResponse({
      text: finalResponseText,
      mediaUrl: appMediaUrl,
      turn: appTurnResult,
    });
  }

  // App-mode requests returned above. Every remaining production request must
  // be an authenticated Twilio form webhook.
  const isFormUrlEncoded = contentType.includes(
    "application/x-www-form-urlencoded",
  );
  const hasTwilioSignature = !!(
    req.headers.get("X-Twilio-Signature") ||
    req.headers.get("x-twilio-signature")
  );

  if (!TWILIO_SKIP_SIGNATURE) {
    if (!TWILIO_AUTH_TOKEN || !isFormUrlEncoded || !hasTwilioSignature) {
      console.error(
        "[twilio-whatsapp-ai-bot] Missing Twilio webhook authentication",
      );
      return jsonResponse({ error: "Invalid signature" }, 403);
    }
    const isValid = await validateTwilioRequest(req, TWILIO_AUTH_TOKEN);
    if (!isValid) {
      console.error(
        "[twilio-whatsapp-ai-bot] Invalid Twilio signature. Check TWILIO_WEBHOOK_URL configuration.",
        {
          requestUrl: req.url,
          configuredWebhookUrl: Deno.env.get("TWILIO_WEBHOOK_URL") || "unset",
        },
      );
      return jsonResponse({ error: "Invalid signature" }, 403);
    }
  }

  // Safe to consume body after optional validation
  const formData = await req.formData();
  const from = formData.get("From")?.toString().replace("whatsapp:", "") || "";
  const body = formData.get("Body")?.toString() || "";
  const numMedia = Number(formData.get("NumMedia")?.toString() || "0") || 0;
  const to = formData.get("To")?.toString() || ""; // Our number

  if (!from) return jsonResponse({ error: "Missing 'From' number" }, 400);

  const messageSid = getTwilioMessageSid(formData);
  if (!messageSid || !/^(SM|MM)[0-9a-fA-F]{32}$/.test(messageSid)) {
    return jsonResponse({ error: "Invalid Twilio message SID" }, 400);
  }

  // For inbound messages date_sent describes webhook dispatch. Use the
  // Twilio record creation time, which cannot date messages held upstream.
  try {
    if (!twilioAccountSid || !twilioAuthToken) {
      throw new Error("Missing Twilio REST credentials");
    }
    const accountPath = encodeURIComponent(twilioAccountSid);
    const messageResponse = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${accountPath}/Messages/${messageSid}.json`,
      {
        headers: {
          Authorization:
            "Basic " + btoa(`${twilioAccountSid}:${twilioAuthToken}`),
        },
        redirect: "error",
        signal: AbortSignal.timeout(TWILIO_MESSAGE_LOOKUP_TIMEOUT_MS),
      },
    );
    if (!messageResponse.ok) {
      throw new Error("Twilio message lookup failed");
    }
    const message: { date_created?: unknown } | null =
      await messageResponse.json();
    const createdAtMs =
      typeof message?.date_created === "string"
        ? Date.parse(message.date_created)
        : NaN;
    if (!Number.isFinite(createdAtMs)) {
      throw new Error("Missing Twilio creation time");
    }
    if (createdAtMs < TWILIO_WHATSAPP_BACKLOG_CUTOFF_MS) {
      return xmlResponse(buildTwimlMessage(null));
    }
  } catch {
    console.warn(
      "[twilio-whatsapp-ai-bot] Cannot verify Twilio message creation time",
    );
    return jsonResponse(
      { error: "Could not verify message creation time" },
      503,
    );
  }

  // Basic visibility log so we can confirm WhatsApp webhooks are hitting this function
  console.log("[twilio-whatsapp-ai-bot] Incoming WhatsApp webhook", {
    from,
    to,
    hasBody: !!body,
    numMedia,
  });

  const idempotencyKey = `twilio_whatsapp:${messageSid}`;
  const shouldAckEarly = numMedia > 0;

  if (idempotencyKey) {
    const reserve = await reserveTwilioIdempotency(supabase, idempotencyKey);
    if (reserve.status === "unavailable") {
      // The message could not be claimed, so nothing is run.
      return xmlResponse(buildTwimlMessage(null), 503);
    }
    if (reserve.status === "duplicate") {
      const existing = reserve.result;
      if (
        existing?.status === "failed" &&
        existing.turn_completed === true &&
        typeof existing.response_text === "string" &&
        existing.response_text.trim()
      ) {
        // The turn already ran; only its reply was not delivered. Send that
        // reply again. Running the turn again would repeat its tools.
        const resent = await sendWhatsAppMessageInChunks(
          twilioAccountSid,
          twilioAuthToken,
          to,
          from,
          existing.response_text,
        );
        if (resent.success) {
          await updateTwilioIdempotency(supabase, idempotencyKey, {
            ...existing,
            status: "done",
          });
        }
        return xmlResponse(buildTwimlMessage(null));
      }
      if (existing?.status === "failed") {
        // Only one redelivery may take a failed turn over; a concurrent one
        // finds the row already claimed and stops.
        const { data: claimed, error: claimError } = await supabase
          .from("idempotency_keys")
          .update({ result: { status: "processing" } })
          .eq("key", idempotencyKey)
          .eq("result->>status", "failed")
          .select("key");
        if (claimError || !Array.isArray(claimed) || claimed.length === 0) {
          return xmlResponse(buildTwimlMessage(null));
        }
      } else {
        if (existing?.status === "processing") {
          await sendTwilioWhatsAppTypingIndicator(
            twilioAccountSid,
            twilioAuthToken,
            messageSid,
          );
          return xmlResponse(buildTwimlMessage(null));
        }
        return xmlResponse(buildTwimlMessage(null));
      }
    }
  }

  const trimmedBody = body.trim();
  if (!trimmedBody && numMedia === 0) {
    if (idempotencyKey) {
      await updateTwilioIdempotency(supabase, idempotencyKey, {
        status: "done",
        delivery: "twiml",
        response_text: "empty_payload",
      });
    }
    return xmlResponse(buildTwimlMessage(null));
  }

  await sendTwilioWhatsAppTypingIndicator(
    twilioAccountSid,
    twilioAuthToken,
    messageSid,
  );

  const whatsappSessionId = `whatsapp:${from}`;
  const debugNotes: string[] = [];
  debugLog(WHATSAPP_DEBUG, "incoming form data", {
    from,
    to,
    body,
    numMedia,
    whatsappSessionId,
  });

  // 2. Fetch all user context in a single optimized call
  const { data: contextDataRaw, error: contextError } = await supabase
    .rpc("get_whatsapp_context", { p_phone_e164: from })
    .maybeSingle();

  const contextData: any = contextDataRaw as any;

  debugLog(WHATSAPP_DEBUG, "context lookup", { contextData, contextError });

  // Map the context data to maintain backward compatibility
  let contact = contextData
    ? {
        id: contextData.contact_id,
        user_id: contextData.user_id,
        verified: contextData.verified,
        preferred_currency: contextData.preferred_currency,
        preferred_language: contextData.preferred_language,
        preferred_timezone: contextData.preferred_timezone,
      }
    : null;
  let contactError = contextError;

  if (contactError) {
    await reportBotBackendError({
      functionName: "twilio-whatsapp-ai-bot",
      phase: "context_lookup",
      error: contactError,
    });
  }

  // Self-heal: if a user was previously verified (whatsapp_verifications) but their
  // phone-bound user_contacts row is missing, recreate/merge it so WhatsApp doesn't
  // incorrectly fall back to the verification prompt.
  if (!contact && !contactError) {
    try {
      const { data: verifiedRow, error: verifiedRowError } = await supabase
        .from("whatsapp_verifications")
        .select("user_id")
        .eq("channel", "whatsapp")
        .eq("subject", from)
        .eq("verified", true)
        .not("user_id", "is", null)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (verifiedRowError) throw verifiedRowError;

      if (verifiedRow?.user_id) {
        const verifiedUserId = String(verifiedRow.user_id);
        const nowIso = new Date().toISOString();

        const { data: phoneContact, error: phoneContactError } = await supabase
          .from("user_contacts")
          .select("id, user_id, telegram_chat_id")
          .eq("phone_e164", from)
          .maybeSingle();
        if (phoneContactError) throw phoneContactError;

        const { data: userContact, error: userContactError } = await supabase
          .from("user_contacts")
          .select("id, phone_e164, telegram_chat_id")
          .eq("user_id", verifiedUserId)
          .order("updated_at", { ascending: false })
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (userContactError) throw userContactError;

        if (phoneContact?.id) {
          const shouldMergeUserContact = Boolean(
            userContact?.id && userContact.id !== phoneContact.id,
          );
          // Allow rebind: attach this phone to the verified user.
          const { error: updatePhoneContactError } = await supabase
            .from("user_contacts")
            .update({
              ...(shouldMergeUserContact ? {} : { user_id: verifiedUserId }),
              verified: true,
              whatsapp_user_id: from,
              updated_at: nowIso,
            })
            .eq("id", phoneContact.id);
          if (updatePhoneContactError) throw updatePhoneContactError;

          if (shouldMergeUserContact && userContact?.id) {
            const { error: mergeContactError } = await supabase.rpc(
              "merge_user_contacts",
              {
                p_primary_contact_id: phoneContact.id,
                p_secondary_contact_id: userContact.id,
              },
            );
            if (mergeContactError) throw mergeContactError;
          }
        } else if (userContact?.id) {
          const { error: updateUserContactError } = await supabase
            .from("user_contacts")
            .update({
              phone_e164: from,
              whatsapp_user_id: from,
              verified: true,
              updated_at: nowIso,
            })
            .eq("id", userContact.id);
          if (updateUserContactError) throw updateUserContactError;
        } else {
          const { error: upsertContactError } = await supabase
            .from("user_contacts")
            .upsert(
              {
                phone_e164: from,
                whatsapp_user_id: from,
                user_id: verifiedUserId,
                verified: true,
                updated_at: nowIso,
              },
              { onConflict: "user_id" },
            );
          if (upsertContactError) throw upsertContactError;
        }

        // Re-fetch context after repair.
        const { data: repairedRaw, error: repairedError } = await supabase
          .rpc("get_whatsapp_context", { p_phone_e164: from })
          .maybeSingle();
        if (repairedError) throw repairedError;
        const repaired: any = repairedRaw as any;
        if (repaired) {
          contact = {
            id: repaired.contact_id,
            user_id: repaired.user_id,
            verified: repaired.verified,
            preferred_currency: repaired.preferred_currency,
            preferred_language: repaired.preferred_language,
            preferred_timezone: repaired.preferred_timezone,
          };
          contactError = null;
        }
      }
    } catch (e) {
      console.error("[twilio-whatsapp-ai-bot] self-heal failed", e);
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "contact_self_heal",
        error: e,
      });
    }
  }

  // Handle "Start Verification" command (Unauthenticated flow)
  if (body.trim().toLowerCase() === "start verification") {
    // Generate OTP.
    // 6-digit codes can theoretically collide at scale; we do a small best-effort
    // check against currently-active, unverified codes to reduce collision odds.
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 mins
    let code = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = Math.floor(100000 + Math.random() * 900000).toString();
      const { data: existing, error: existingError } = await supabase
        .from("whatsapp_verifications")
        .select("id")
        .eq("channel", "whatsapp")
        .eq("verification_code", candidate)
        .eq("verified", false)
        .gt("expires_at", nowIso)
        .limit(1);

      if (existingError) {
        await reportBotBackendError({
          functionName: "twilio-whatsapp-ai-bot",
          phase: "verification_code_collision_check",
          error: existingError,
        });
        break;
      }
      if (!existingError && (!existing || existing.length === 0)) {
        code = candidate;
        break;
      }
    }
    if (!code) {
      code = Math.floor(100000 + Math.random() * 900000).toString();
    }

    const { error: clearVerificationError } = await supabase
      .from("whatsapp_verifications")
      .delete()
      .eq("channel", "whatsapp")
      .eq("subject", from)
      .eq("verified", false);
    if (clearVerificationError) {
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "verification_reset",
        error: clearVerificationError,
      });
      if (idempotencyKey) {
        await updateTwilioIdempotency(supabase, idempotencyKey, {
          status: "failed",
          delivery: "twiml",
          response_text: "verification_reset_failed",
          error: String(clearVerificationError),
        });
      }
      return xmlResponse(
        buildTwimlMessage(buildProcessingFailureMessage("en")),
      );
    }

    const { error: createVerificationError } = await supabase
      .from("whatsapp_verifications")
      .insert({
        channel: "whatsapp",
        subject: from,
        phone_e164: from,
        verification_code: code,
        expires_at: expiresAt.toISOString(),
      });
    if (createVerificationError) {
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "verification_create",
        error: createVerificationError,
      });
      if (idempotencyKey) {
        await updateTwilioIdempotency(supabase, idempotencyKey, {
          status: "failed",
          delivery: "twiml",
          response_text: "verification_create_failed",
          error: String(createVerificationError),
        });
      }
      return xmlResponse(
        buildTwimlMessage(buildProcessingFailureMessage("en")),
      );
    }

    const verificationDelivery = await sendWhatsAppTemplate(
      twilioAccountSid,
      twilioAuthToken,
      to,
      from,
      TWILIO_TEMPLATES.VERIFICATION_CODE,
      JSON.stringify({ "1": code, CODE: code }),
      TWILIO_MESSAGING_SERVICE_SID || undefined,
    );
    if (!verificationDelivery.success) {
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "verification_code_delivery",
        error: new Error(
          verificationDelivery.error || "Failed to deliver verification code",
        ),
      });
    }

    if (idempotencyKey) {
      await updateTwilioIdempotency(supabase, idempotencyKey, {
        status: verificationDelivery.success ? "done" : "failed",
        delivery: "template",
        response_text: verificationDelivery.success
          ? "verification_code"
          : "verification_code_delivery_failed",
      });
    }
    return xmlResponse(buildTwimlMessage(null));
  }

  if (!contact || !contact.verified || !contact.user_id) {
    // Not verified: Send prompt template, fallback to TwiML if it fails
    const templateResult = await sendWhatsAppTemplate(
      twilioAccountSid,
      twilioAuthToken,
      to,
      from,
      TWILIO_TEMPLATES.VERIFICATION_PROMPT,
      undefined,
      TWILIO_MESSAGING_SERVICE_SID || undefined,
    );
    if (!templateResult.success) {
      console.error(
        "[twilio-whatsapp-ai-bot] verification template failed",
        templateResult.error,
      );
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "verification_prompt_delivery",
        error: new Error(
          templateResult.error || "Failed to deliver verification prompt",
        ),
      });
      if (idempotencyKey) {
        await updateTwilioIdempotency(supabase, idempotencyKey, {
          status: "done",
          delivery: "twiml",
          response_text: "verification_prompt_fallback",
        });
      }
      return xmlResponse(buildTwimlMessage(buildVerificationPrompt()));
    }
    if (idempotencyKey) {
      await updateTwilioIdempotency(supabase, idempotencyKey, {
        status: "done",
        delivery: "template",
        response_text: "verification_prompt",
      });
    }
    return xmlResponse(buildTwimlMessage(null));
  }

  // Use subscription data from context
  const subscription = contextData
    ? {
        plan: contextData.subscription_plan,
        status: contextData.subscription_status,
        currentPeriodEnd: contextData.subscription_current_period_end ?? null,
      }
    : null;
  debugLog(WHATSAPP_DEBUG, "subscription", { subscription });

  if (!hasPlusEntitlement(subscription)) {
    const subscriptionRequiredMessage = botMessage(
      "subscriptionRequired",
      resolvePreferredReplyLanguage(
        contact?.preferred_language,
        contact?.preferred_currency,
      ),
      "WhatsApp",
      PRICING_URL,
    );
    await sendWhatsAppMessage(
      twilioAccountSid,
      twilioAuthToken,
      to,
      from,
      subscriptionRequiredMessage,
    );
    if (idempotencyKey) {
      await updateTwilioIdempotency(supabase, idempotencyKey, {
        status: "done",
        delivery: "api",
        response_text: "subscription_required",
      });
    }
    return xmlResponse(buildTwimlMessage(null));
  }

  const userId = contact.user_id;
  let userCurrency = normalizePreferredCurrency(contact.preferred_currency);
  const userLang = resolvePreferredReplyLanguage(
    contact.preferred_language,
    contact.preferred_currency,
  );
  const userLangLabel = getReplyLanguagePromptLabel(userLang);
  const userTimezone = contact.preferred_timezone || "UTC";
  const contactId = contact.id;

  userCurrency = await loadLatestUserPreferredCurrency({
    supabase,
    userId,
    fallbackCurrency: userCurrency,
    onError: (error) =>
      debugLog(WHATSAPP_DEBUG, "preferred currency refresh failed", { error }),
  });

  const {
    categoryPreferences,
    categoryRemaps,
    allowedExpenseCategories,
    allowedIncomeCategories,
    categoryGuideForUser,
  } = await loadBotCategoryContext({ supabase, userId });

  // 3. Session Management - use session from context or create new
  let session = contextData?.chat_session_id
    ? { id: contextData.chat_session_id }
    : null;
  debugLog(WHATSAPP_DEBUG, "session from context", { session });

  if (!session) {
    const { data: newSession, error: sessionError } = await supabase
      .from("chat_sessions")
      .insert({
        user_id: userId,
        session_id: whatsappSessionId,
        model: MODEL_NAME,
        channel: "whatsapp",
      })
      .select()
      .single();

    if (sessionError || !newSession) {
      console.error("Failed to create chat session:", sessionError);
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "session_create",
        error: sessionError || new Error("Chat session was not returned"),
      });
      return jsonResponse({ error: "Failed to initialize chat session" }, 500);
    }
    session = newSession;
  }

  const sessionId = session?.id;
  if (!sessionId) {
    console.error("Session ID is missing");
    await reportBotBackendError({
      functionName: "twilio-whatsapp-ai-bot",
      phase: "session_id_missing",
      error: new Error("Chat session ID is missing"),
    });
    return jsonResponse({ error: "Failed to get session ID" }, 500);
  }
  debugLog(WHATSAPP_DEBUG, "session ready", { sessionId });

  // The current turn's ledger, visible to the delivery and error paths so
  // they never report a failure for a change that was stored.
  let twilioTurnLedger: BotTurnLedger | null = null;
  const computeTwilioResponse = async () => {
    // 4. Handle Input (Text vs Image)
    let userMessageContent = body;
    const caption = (body || "").trim();
    // Text-only messages: always pass raw caption to Gemini and let it decide.
    if (numMedia === 0) {
      userMessageContent = caption;
    }

    // If Image is present
    if (numMedia > 0) {
      console.log("[twilio-whatsapp-ai-bot] Media message detected", {
        from,
        numMedia,
      });
      const mediaUrl = formData.get("MediaUrl0")?.toString();
      const mediaType = formData.get("MediaContentType0")?.toString();

      if (mediaUrl && /^image\//i.test(mediaType || "")) {
        userMessageContent = `[User sent an image receipt.${
          caption ? ` Caption: "${caption}".` : ""
        } If you need to extract transactions, call analyze_expense with media { kind: "image", index: 0 }.]`;
      } else if (mediaUrl && /^audio\//i.test(mediaType || "")) {
        userMessageContent = `[User sent an audio message.${
          caption ? ` Caption: "${caption}".` : ""
        } If you need to extract transactions, call analyze_expense with media { kind: "audio", index: 0 }.]`;
      } else if (mediaUrl) {
        userMessageContent = `[User sent a file attachment.${
          caption ? ` Caption: "${caption}".` : ""
        } If you need to extract transactions, call analyze_expense with media { kind: "file", index: 0 }.]`;
      }
    }

    // 5. Prepare Context & History - use spaces from context
    const spaces = contextData?.spaces || contextData?.households || [];
    debugLog(WHATSAPP_DEBUG, "spaces", { spaces });

    const householdContext =
      spaces
        ?.map(
          (h: any) =>
            `${h.name || "Space"}${
              h.is_portfolio ? " (private space)" : " (shared space)"
            }`,
        )
        .join("; ") || "None";

    const spaceMap = new Map<
      string,
      { id: string; name: string; isPortfolio: boolean }
    >();
    spaces?.forEach((h: any) => {
      if (!h?.household_id) return;
      const record = {
        id: h.household_id,
        name: h.name || h.household_id,
        isPortfolio: !!h.is_portfolio,
      };
      spaceMap.set(h.household_id, record);
      if (record.name) {
        spaceMap.set(record.name.toLowerCase(), record);
      }
    });

    let preferredSpaceId = await loadBotPreferredSpaceId({
      supabase,
      userId,
      contactId,
      spaceMap,
    });

    const resolveRequestedAccountId = async (
      walletName: unknown,
      householdId: string | null,
    ) => resolveWalletIdInScope(supabase, userId, householdId, walletName);

    let sessionState = await loadSessionState(
      supabase,
      sessionId,
      debugNotes,
      WHATSAPP_DEBUG,
    );
    const pendingBudgetDraft = getPendingBudget(sessionState);
    if (!pendingBudgetDraft && sessionState?.moneko_state?.pending_budget) {
      sessionState = clearPendingBudget(sessionState);
      await saveSessionState(
        supabase,
        sessionId,
        sessionState,
        debugNotes,
        WHATSAPP_DEBUG,
      );
    }

    const lastListedRead = readLastListedTransactions(sessionState);
    if (!lastListedRead.items && lastListedRead.expired) {
      sessionState = clearLastListedTransactions(sessionState);
      await saveSessionState(
        supabase,
        sessionId,
        sessionState,
        debugNotes,
        WHATSAPP_DEBUG,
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
      const amountMajor =
        amountCandidate != null && amountCandidate > 0
          ? amountCandidate
          : (fallback?.amount ?? null);
      if (!amountMajor || amountMajor <= 0) {
        return { error: "Invalid budget amount" };
      }
      const rawDate =
        typeof args.date === "string" && args.date.trim()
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
        currency: userCurrency,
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
        return { error: "You do not have access to that space" };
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
        return { error: budgetErr ?? "Failed to save budget" };
      }

      // Case-insensitive mapping + automatic consolidation of duplicate envelopes.
      const envelopeNameMap = await consolidateDuplicateEnvelopesForBudget(
        supabase,
        budgetRow.id,
        draft.period_month,
        debugNotes,
        WHATSAPP_DEBUG,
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
          if (envErr && WHATSAPP_DEBUG) {
            debugNotes.push(
              `envelope upsert error: ${formatInvokeError(envErr)}`,
            );
          }
        }
      }
      return { budgetRow, pockets: created, notSaved };
    };

    const historyParts = await loadGeminiChatHistory({ supabase, sessionId });

    const whatsappSystemInstruction =
      SYSTEM_INSTRUCTION.replace("{{DATE}}", formatDateInTimeZone(userTimezone))
        .replace("{{CURRENCY}}", userCurrency)
        .replace("{{HOUSEHOLDS}}", householdContext)
        .replace(
          "{{WALLETS}}",
          "Available on request for the selected space only",
        )
        .replace("{{CATEGORIES}}", categoryGuideForUser)
        .replace("{{LANGUAGE}}", userLangLabel) +
      buildLanguageOverride(userLang);
    // Define Tools
    const tools = [
      {
        name: "analyze_expense",
        description:
          "Extract one or more transactions from text or an attached receipt/audio/file. Call this only if you need structured items.",
        parameters: {
          type: "OBJECT",
          properties: {
            text: { type: "STRING" },
            media: {
              type: "OBJECT",
              properties: {
                kind: {
                  type: "STRING",
                  enum: ["image", "audio", "file"],
                },
                index: {
                  type: "NUMBER",
                  description: "0-based index of the WhatsApp media attachment",
                },
              },
            },
          },
        },
      },
      buildCreateCustomCategoryTool(),
      buildAddTransactionTool({ includeMerchant: true }),
      buildAddTransactionsBatchTool({ includeMerchant: true }),
      ...buildWalletTools(),
      buildCreateSpaceTool(),
      buildCreateSpaceInviteTool(),
      buildGetSpaceInfoTool(),
      buildUpdateSpaceSettingsTool(),
      buildUpdateTransactionTool({ includeMerchant: true }),
      buildDeleteTransactionTool(),
      buildListExpensesTool(),
      buildGetBudgetTool(),
      buildDraftBudgetTool({ includePocketDetails: true }),
      buildConfirmBudgetTool({ includePocketDetails: true }),
      buildSetBudgetTool({ includePocketDetails: true }),
      buildSetPocketTool({ includeNewName: true, includeColorIcon: true }),
      buildDeletePocketTool(),
      buildSetCurrencyTool(),
      buildSetLanguageTool(),
      buildSetDefaultSpaceTool(),
      buildGenerateChartUrlTool(),
      financialReadTool,
      buildFinancialInsightTool(),
      buildManageRecurringTool({
        includeDateField: true,
        includeRecurrenceRule: true,
        includeScheduleFields: true,
      }),
    ];

    // 6. Chat Loop (Model Turn)
    // Image/receipt analysis on Vertex (Gemini) routinely takes 30-60s, and
    // can spike past 60s under load. Use a longer timeout when the user
    // attached media; keep the default for fast text-only chats.
    const hasAttachment = numMedia > 0;
    const aiInnerTimeoutMs = hasAttachment ? 110000 : 60000;
    const aiOuterTimeoutMs = hasAttachment ? 120000 : 60000;

    let activeChat = createVertexBotChatSession({
      structuredReplies: true,
      modelName: MODEL_NAME,
      systemInstruction: whatsappSystemInstruction,
      history: historyParts as any,
      tools: [
        { function_declarations: cloneBotToolDeclarations(tools) },
      ] as any,
      timeoutMs: aiInnerTimeoutMs,
      vertexConfig,
    });

    // Send message with timeout and error handling
    let response: any | null = null;
    let finalResponseText = "";
    let modelReplyUnavailable = false;
    try {
      const messagePromise = sendGeminiMessageWithRetry(
        activeChat as any,
        userMessageContent,
        {
          preRequestDelayMs: GEMINI_PRE_REQUEST_DELAY_MS,
          maxRetries: GEMINI_MAX_RETRIES,
          logPrefix: "twilio-whatsapp-ai-bot",
          fallbackModelName: FALLBACK_MODEL_NAME,
          fallbackChatFactory: (modelName, history) => {
            return createVertexBotChatSession({
              structuredReplies: true,
              modelName,
              systemInstruction: whatsappSystemInstruction,
              history,
              tools: [
                { function_declarations: cloneBotToolDeclarations(tools) },
              ] as any,
              timeoutMs: aiInnerTimeoutMs,
              vertexConfig,
            });
          },
          onChatSwitched: (chatSession) => {
            activeChat = chatSession as any;
          },
        },
      );
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `AI response timed out after ${Math.round(
                  aiOuterTimeoutMs / 1000,
                )} seconds`,
              ),
            ),
          aiOuterTimeoutMs,
        ),
      );

      const result = await Promise.race([messagePromise, timeoutPromise]);
      response = await result.response;
    } catch (e) {
      console.error("[twilio-whatsapp-ai-bot] Initial AI call failed:", e);
      await reportVertexAiFailure({
        functionName: "twilio-whatsapp-ai-bot",
        error: e,
        phase: "initial_ai_response",
        modelName: MODEL_NAME,
        context: {
          hasAttachment: numMedia > 0,
          message:
            typeof userMessageContent === "string"
              ? userMessageContent
              : "[non-string-message]",
        },
      });
      finalResponseText = isRetryableGeminiError(e)
        ? buildGeminiHighDemandMessage(userLang)
        : buildProcessingFailureMessage(userLang);
      modelReplyUnavailable = true;
      if (WHATSAPP_DEBUG) {
        debugNotes.push(`initial-ai-error: ${String(e)}`);
      }
    }

    let functionCalls: any[] | null = response
      ? (response.functionCalls() as any[])
      : null;
    try {
      const walletRouting = await routeWalletMutationToolCall({
        chat: activeChat as any,
        response,
        functionCalls,
      });
      response = walletRouting.response;
      functionCalls = walletRouting.functionCalls || [];
      if (walletRouting.routed && functionCalls && functionCalls.length > 0) {
        finalResponseText = "";
        debugLog(WHATSAPP_DEBUG, "wallet mutation tool routed", {
          routeMethod: walletRouting.routeMethod,
          reason: walletRouting.reason,
          allowedToolNames: walletRouting.allowedToolNames,
          functionCalls: functionCalls.map((call: any) => call?.name),
        });
      }
    } catch (error) {
      console.error(
        "[twilio-whatsapp-ai-bot] wallet tool routing failed:",
        error,
      );
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "wallet_tool_routing",
        error,
      });
      if (WHATSAPP_DEBUG) {
        debugNotes.push(`wallet-routing-error: ${String(error)}`);
      }
    }
    functionCalls = orderFinancialInsightAfterWrites(functionCalls);
    let persistedContent: string | undefined;

    // Tool-call loop (bounded) to support multi-round function calling.
    let toolSucceededAny = false;
    // Ground truth for this turn, built only from tool results.
    const turnLedger = createBotTurnLedger();
    let remainderPending = false;
    // One stable identity per requested save, so this message can never
    // store the same transaction twice.
    const operationKeys = createBotOperationKeys(idempotencyKey);
    twilioTurnLedger = turnLedger;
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
          userMessage: body,
          ledger: turnLedger,
          assess: assessReply,
          chat: activeChat as any,
          language: userLang,
          languageLabel: userLangLabel,
          // A correction is a new user turn, which the model protocol does
          // not allow while tool calls are still unanswered.
          canCorrect:
            groundingCorrections < 1 &&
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
      for (const call of functionCalls) {
        let toolResult = {};
        applyPreferredSpaceDefaultToToolCall(call, preferredSpaceId);
        const executionToolName =
          call.name === "list_expenses" &&
          shouldRouteListExpensesToFinancialInsight(call.args)
            ? "financial_insight"
            : call.name;
        debugLog(WHATSAPP_DEBUG, "tool call", {
          name: call.name,
          args: call.args,
        });
        // Every exit from this dispatch reaches the bookkeeping below, so each
        // call gets exactly one tool response and one entry in the turn ledger.
        // A change runs only under a durable claim of its operation, so a
        // repeat of this message can never send it a second time.
        let operationClaim: BotOperationClaim | null = null;
        toolDispatch: try {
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
          if (
            [
              "list_expenses",
              "financial_insight",
              "get_budget",
              "list_wallets",
              "get_space_info",
            ].includes(call.name) &&
            hasUnknownReadSpace(call.args, spaceMap)
          ) {
            toolResult = { error: "Unknown space." };
          } else if (
            call.name === "read_finances" ||
            call.name === "get_budget"
          ) {
            toolResult = await executeFinancialRead({
              supabase,
              userId,
              currency: userCurrency,
              timezone: userTimezone,
              args:
                call.name === "get_budget"
                  ? { ...call.args, view: "pockets", include_chart: true }
                  : call.args || {},
            });
          } else if (call.name === "analyze_expense") {
            const text =
              typeof call.args?.text === "string" ? call.args.text.trim() : "";
            const media =
              call.args?.media && typeof call.args.media === "object"
                ? call.args.media
                : null;
            const kindRaw = typeof media?.kind === "string" ? media.kind : "";
            const kind = ["image", "audio", "file"].includes(kindRaw)
              ? kindRaw
              : "";
            const index = Number.isFinite(media?.index)
              ? Math.max(0, Math.trunc(Number(media.index)))
              : 0;

            if (!kind && !text) {
              toolResult = {
                error:
                  "Provide either text, or media.kind (+ optional media.index), to analyze.",
              };
            } else if (!kind) {
              toolResult = await runAnalyzeExpenseWithTimeout(
                {
                  userId,
                  text,
                  currency: userCurrency,
                  allowedExpenseCategories,
                  allowedIncomeCategories,
                  categoryPreferences,
                  categoryRemaps,
                },
                GEMINI_API_KEY,
                30000,
                "Analysis is taking longer than expected. Please try again.",
                {
                  preferredTimezone: userTimezone,
                  merchantEnrichment: { supabase },
                  categorySpaceId: preferredSpaceId,
                },
              );
            } else {
              const mediaUrl = formData.get(`MediaUrl${index}`)?.toString();
              const mediaType = (
                formData.get(`MediaContentType${index}`)?.toString() || ""
              )
                .split(";")[0]
                .trim();

              if (!mediaUrl) {
                toolResult = {
                  error: `Missing MediaUrl${index}. Ask the user to resend the attachment.`,
                };
              } else {
                const accountSid =
                  formData.get("AccountSid")?.toString() ||
                  TWILIO_ACCOUNT_SID ||
                  "";
                const token = TWILIO_AUTH_TOKEN || "";
                if (!accountSid || !token) {
                  toolResult = { error: "Twilio credentials not configured" };
                } else {
                  const authHeader = "Basic " + btoa(`${accountSid}:${token}`);
                  const res = await fetch(mediaUrl, {
                    headers: { Authorization: authHeader },
                  });
                  if (!res.ok) {
                    toolResult = {
                      error: `Failed to download media (status ${res.status}).`,
                    };
                  } else {
                    const headerContentType =
                      res.headers.get("content-type") || mediaType || "";
                    const contentType = headerContentType.split(";")[0].trim();
                    const buf = new Uint8Array(await res.arrayBuffer());
                    if (buf.byteLength > MAX_MEDIA_BYTES) {
                      toolResult = {
                        error: `Media is too large to process (${buf.byteLength} bytes).`,
                      };
                    } else {
                      const base64Data = uint8ToBase64(buf);
                      const cleanContentType =
                        contentType ||
                        (kind === "image"
                          ? "image/jpeg"
                          : kind === "audio"
                            ? "audio/ogg"
                            : "application/octet-stream");

                      const guessExtension = (ct: string) => {
                        const lower = ct.toLowerCase();
                        if (lower.includes("pdf")) return "pdf";
                        if (lower.includes("spreadsheetml")) return "xlsx";
                        if (lower.includes("csv")) return "csv";
                        if (lower.includes("json")) return "json";
                        if (lower.startsWith("image/")) {
                          const ext = lower.split("/")[1] || "jpg";
                          return ext === "jpeg" ? "jpg" : ext;
                        }
                        if (lower.startsWith("audio/")) {
                          return lower.split("/")[1] || "ogg";
                        }
                        if (lower.startsWith("text/")) return "txt";
                        return "bin";
                      };

                      if (kind === "image") {
                        toolResult = await runAnalyzeExpenseWithTimeout(
                          {
                            userId,
                            ...(text ? { text } : {}),
                            image: {
                              data: base64Data,
                              contentType: cleanContentType,
                              bytes: buf,
                            },
                            currency: userCurrency,
                            allowedExpenseCategories,
                            allowedIncomeCategories,
                            categoryPreferences,
                            categoryRemaps,
                          },
                          GEMINI_API_KEY,
                          30000,
                          "The image is taking longer than expected to process. Please try again with a clearer photo.",
                          {
                            preferredTimezone: userTimezone,
                            merchantEnrichment: { supabase },
                            categorySpaceId: preferredSpaceId,
                          },
                        );
                      } else if (kind === "audio") {
                        toolResult = await runAnalyzeExpenseWithTimeout(
                          {
                            userId,
                            ...(text ? { text } : {}),
                            audio: {
                              data: base64Data,
                              contentType: cleanContentType,
                              bytes: buf,
                            },
                            currency: userCurrency,
                            allowedExpenseCategories,
                            allowedIncomeCategories,
                            categoryPreferences,
                            categoryRemaps,
                          },
                          GEMINI_API_KEY,
                          30000,
                          "The audio is taking longer than expected to process. Please try again by speaking clearly.",
                          {
                            preferredTimezone: userTimezone,
                            merchantEnrichment: { supabase },
                            categorySpaceId: preferredSpaceId,
                          },
                        );
                      } else {
                        const ext = guessExtension(cleanContentType);
                        const filename = `attachment.${ext}`;
                        toolResult = await runAnalyzeExpenseWithTimeout(
                          {
                            userId,
                            text,
                            currency: userCurrency,
                            allowedExpenseCategories,
                            allowedIncomeCategories,
                            categoryPreferences,
                            categoryRemaps,
                            attachments: [
                              {
                                filename,
                                contentType: cleanContentType,
                                data: base64Data,
                              },
                            ],
                          },
                          GEMINI_API_KEY,
                          30000,
                          "The file is taking longer than expected to process. Please try again with a smaller file or send a clear photo instead.",
                          {
                            preferredTimezone: userTimezone,
                            merchantEnrichment: { supabase },
                            categorySpaceId: preferredSpaceId,
                          },
                        );
                      }
                    }
                  }
                }
              }
            }
            toolResult = annotateUnsavedAnalysisResult(toolResult);
          } else if (call.name === "create_custom_category") {
            const transactionType =
              String(call.args?.transaction_type || "expense").toLowerCase() ===
              "income"
                ? "income"
                : "expense";
            try {
              const created = await upsertUserCustomCategory({
                supabase,
                userId,
                categoryName: String(call.args?.name || ""),
                transactionType,
                colorArgb: Number.isFinite(Number(call.args?.color_argb))
                  ? Number(call.args?.color_argb)
                  : null,
                iconKey:
                  typeof call.args?.icon_key === "string"
                    ? call.args.icon_key
                    : null,
              });
              const targetList =
                transactionType === "income"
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
              toolResult = { error: formatInvokeError(error) };
            }
          } else if (call.name === "add_transaction") {
            let householdId = (call.args.space_id || call.args.household_id) as
              | string
              | null;
            const householdName = (
              call.args.space_name ||
              call.args.household_name ||
              call.args.householdName ||
              ""
            )
              .toString()
              .toLowerCase();
            let spaceMeta = householdId ? spaceMap.get(householdId) : undefined;
            if (!spaceMeta && householdName && spaceMap.has(householdName)) {
              spaceMeta = spaceMap.get(householdName);
              householdId = spaceMeta?.id ?? null;
            }
            if (!spaceMeta && !householdName && spaceMap.size === 1) {
              spaceMeta = Array.from(spaceMap.values())[0];
              householdId = spaceMeta?.id ?? null;
            }

            if (
              householdId &&
              !(await ensureHouseholdMember(supabase, householdId, userId))
            ) {
              toolResult = { error: "You do not have access to that space" };
              break toolDispatch;
            }

            const requestedAccount = await resolveWalletForTransactionToolCall(
              supabase,
              userId,
              householdId,
              call.args,
              "twilio-whatsapp-ai-bot",
            );
            if (requestedAccount.error) {
              toolResult = { error: requestedAccount.error };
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
                currency: userCurrency,
                currencyEvidenceText: userMessageContent,
              },
            );
            if (!normalizedTransaction.ok) {
              toolResult = { error: normalizedTransaction.error };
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
              toolResult = { error: currencyResult.error };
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
            const canUseHouseholdSplits =
              !!householdId && spaceMeta?.isPortfolio !== true;
            const splitConfig = canUseHouseholdSplits
              ? await resolveHouseholdSplitConfig(
                  supabase,
                  householdId!,
                  userId,
                  transaction.amount,
                  call.args,
                )
              : {};

            const saved = await executeTransactionSave(
              supabase,
              INTERNAL_FUNCTION_KEY,
              userId,
              {
                amount: transaction.amount,
                category: transaction.category,
                currency: currencyResult.currency,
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
                  WHATSAPP_DEBUG,
                );
              }
            }

            if (!success) {
              if (WHATSAPP_DEBUG) {
                debugNotes.push(`add-transaction error: ${formatted}`);
              }
              console.error("[twilio-whatsapp-ai-bot] add-transaction error", {
                error,
                formatted,
                internalAuth: {
                  source: internalKeyMeta.source,
                  fingerprint: fingerprintSecret(INTERNAL_FUNCTION_KEY),
                  keyLength: INTERNAL_FUNCTION_KEY.length,
                  httpStatus: getInvokeHttpStatus(error),
                },
              });
              await reportTwilioToolInvokeFailure({
                toolName: "add_transaction",
                targetFunction:
                  type === "income" ? "save-income" : "save-expense",
                formatted,
                error: error ?? data?.error,
                context: {
                  type,
                  amount: transaction.amount,
                  category: transaction.category,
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
              toolResult = { error: "No transactions provided" };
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
              toolResult = { error: "You do not have access to that space" };
              break toolDispatch;
            }
            const isPortfolio =
              spaceMeta?.isPortfolio ??
              (call.args.space_type === "private_space" ||
                call.args.is_portfolio === true);

            // Build transactions array for the batch endpoint
            const batchTransactions: any[] = [];
            const defaultDate = formatDateInTimeZone(userTimezone);

            for (const [index, tx] of rawTransactions.entries()) {
              const transactionResult = normalizeTransactionToolArgs(tx, {
                date: tx.date || defaultDate,
                currency: userCurrency,
                currencyEvidenceText: userMessageContent,
              });
              if (!transactionResult.ok) {
                toolResult = {
                  error: `Transaction ${index + 1}: ${transactionResult.error}`,
                };
                break;
              }
              const transaction = transactionResult.transaction;
              const requestedWallet = await resolveWalletForTransactionToolCall(
                supabase,
                userId,
                householdId,
                tx,
                "twilio-whatsapp-ai-bot",
              );
              if (requestedWallet.error) {
                toolResult = { error: requestedWallet.error };
                break;
              }
              const currencyResult = resolveWalletTransactionCurrency({
                wallet: requestedWallet,
                walletName: tx.wallet_name,
                transactionCurrency: transaction.currency,
                fallbackCurrency: userCurrency,
                hasExplicitCurrency: hasExplicitTransactionCurrency(tx),
              });
              if (currencyResult.error || !currencyResult.currency) {
                toolResult = { error: currencyResult.error };
                break;
              }
              const merchantIdentity = await resolveBotMerchantIdentityFields({
                transaction: {
                  ...transaction,
                  currency: currencyResult.currency,
                },
                supabase,
                userId,
                preferredTimezone: userTimezone,
                sourceText: userMessageContent,
              });

              // Resolve splits for shared-space transactions.
              let payerUserId: string | undefined;
              let customSplits: CustomSplits | undefined;

              if (householdId && !isPortfolio) {
                const splitConfig = await resolveHouseholdSplitConfig(
                  supabase,
                  householdId,
                  userId,
                  transaction.amount,
                  tx,
                );
                payerUserId = splitConfig.payerUserId;
                customSplits = splitConfig.customSplits;
              }

              batchTransactions.push({
                idempotencyKey: await operationKeys.saveKey({
                  item: tx.request_item,
                  type: transaction.type,
                  amount: transaction.amount,
                  currency: currencyResult.currency,
                  date: transaction.date!,
                  householdId,
                  accountId: requestedWallet.accountId,
                  isRecurring: tx.is_recurring === true,
                }),
                type: transaction.type,
                amount: transaction.amount,
                category: transaction.category,
                currency: currencyResult.currency,
                accountId: requestedWallet.accountId ?? undefined,
                date: transaction.date!,
                description: transaction.description,
                merchant: transaction.merchant,
                ...merchantIdentity,
                source: tx.source,
                ownerType:
                  tx.owner_type === "space"
                    ? "household"
                    : tx.owner_type || "me",
                privacyScope: tx.privacy_scope || "full",
                payerUserId,
                customSplits,
                isRecurring: tx.is_recurring === true,
                recurrence_rule:
                  tx.is_recurring === true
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

            if ((toolResult as any)?.error) {
              break toolDispatch;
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
              `[twilio-whatsapp-ai-bot] add_transactions_batch: saving ${batchTransactions.length} transactions`,
              { householdId, isPortfolio },
            );

            const { data, error } = await supabase.functions.invoke(
              "save-transactions-batch",
              {
                body: batchPayload,
                headers: buildInternalInvokeHeaders(INTERNAL_FUNCTION_KEY),
              },
            );

            const success = !error && data?.success === true;
            console.log(
              "[twilio-whatsapp-ai-bot] add_transactions_batch: save result",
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
            } else {
              const formatted = formatInvokeError(error ?? data?.error);
              if (WHATSAPP_DEBUG) {
                debugNotes.push(`add_transactions_batch error: ${formatted}`);
              }
              console.error(
                "[twilio-whatsapp-ai-bot] add_transactions_batch error",
                { error, formatted },
              );
              await reportTwilioToolInvokeFailure({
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
              internalFunctionKey: INTERNAL_FUNCTION_KEY,
              userId,
              householdId,
              includeArchived: call.args.include_archived === true,
            });
            toolResult = walletResult.result;
            if (walletResult.failure) {
              await reportTwilioToolInvokeFailure({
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
              internalFunctionKey: INTERNAL_FUNCTION_KEY,
              userId,
              householdId,
              args: call.args,
            });
            toolResult = walletResult.result;
            if (walletResult.failure) {
              await reportTwilioToolInvokeFailure({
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
              internalFunctionKey: INTERNAL_FUNCTION_KEY,
              userId,
              householdId,
              args: call.args || {},
              logPrefix: "twilio-whatsapp-ai-bot",
            });
            toolResult = walletResult.result;
            if (walletResult.failure) {
              await reportTwilioToolInvokeFailure({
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
              internalFunctionKey: INTERNAL_FUNCTION_KEY,
              userId,
              spaceMap,
              args: call.args || {},
              defaultDate: formatDateInTimeZone(userTimezone),
              logPrefix: "twilio-whatsapp-ai-bot",
            });
            toolResult = walletResult.result;
            if (walletResult.failure) {
              await reportTwilioToolInvokeFailure({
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
            const updatesArgs =
              call.args?.updates &&
              typeof call.args.updates === "object" &&
              !Array.isArray(call.args.updates)
                ? call.args.updates
                : null;
            if (!updatesArgs) {
              toolResult = { error: "updates is required" };
            } else {
              const lastRead = readLastListedTransactions(sessionState);
              if (!lastRead.items && lastRead.expired) {
                sessionState = clearLastListedTransactions(sessionState);
                await saveSessionState(
                  supabase,
                  sessionId,
                  sessionState,
                  debugNotes,
                  WHATSAPP_DEBUG,
                );
              }

              const spaceNameByHouseholdId = (
                householdId: string | null | undefined,
              ) =>
                householdId ? spaceMap.get(householdId)?.name || null : null;

              const resolved = await resolveBotTransactionSelection({
                supabase,
                userId,
                args: call.args,
                items: lastRead.items || [],
                spaceNameByHouseholdId,
              });

              if ("needs_disambiguation" in resolved) {
                toolResult = resolved;
              } else if ("error" in resolved) {
                toolResult = { error: resolved.error };
              } else {
                const expenseId = resolved.candidate.id;
                const { data: expenseRow, error: expenseFetchError } =
                  await supabase
                    .from("expenses")
                    .select("id, user_id, household_id")
                    .eq("id", expenseId)
                    .is("deleted_at", null)
                    .maybeSingle();

                if (expenseFetchError || !expenseRow) {
                  toolResult = {
                    error:
                      "No matching transaction found. Ask user to list recent transactions first or provide more details.",
                  };
                } else {
                  const expenseHouseholdId = (expenseRow as any)
                    .household_id as string | null;
                  if (!expenseHouseholdId) {
                    if ((expenseRow as any).user_id !== userId) {
                      toolResult = {
                        error:
                          "You don't have permission to edit this transaction.",
                      };
                    }
                  } else {
                    const isMember = await ensureHouseholdMember(
                      supabase,
                      expenseHouseholdId,
                      userId,
                    );
                    if (!isMember) {
                      toolResult = {
                        error:
                          "You don't have permission to edit this transaction.",
                      };
                    }
                  }

                  if (!(toolResult as any).error) {
                    const updates: Record<string, unknown> = {};
                    if (updatesArgs.amount != null) {
                      const amount = Number((updatesArgs as any).amount);
                      if (Number.isFinite(amount)) {
                        updates.amount_cents = Math.round(amount * 100);
                      }
                    }
                    if ((updatesArgs as any).category != null) {
                      updates.category = (updatesArgs as any).category;
                    }
                    if ((updatesArgs as any).description != null) {
                      updates.raw_text = (updatesArgs as any).description;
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
                              (updatesArgs as any).currency ??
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
                    if ((updatesArgs as any).currency != null) {
                      updates.currency = (updatesArgs as any).currency;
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
                    const hasScopeUpdate =
                      hasExplicitBotSpaceScope(updatesArgs);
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
                          "twilio-whatsapp-ai-bot",
                        );
                      if (walletResolution.error) {
                        toolResult = { error: walletResolution.error };
                      } else {
                        updates.account_id = walletResolution.accountId || null;
                        const currencyResult = resolveWalletTransactionCurrency(
                          {
                            wallet: walletResolution,
                            walletName:
                              (updatesArgs as any).wallet_name ||
                              (updatesArgs as any).wallet_id ||
                              (updatesArgs as any).account_id,
                            transactionCurrency:
                              updates.currency || resolved.candidate.currency,
                            fallbackCurrency: userCurrency,
                            hasExplicitCurrency: hasExplicitTransactionCurrency(
                              updatesArgs as Record<string, unknown>,
                            ),
                          },
                        );
                        if (currencyResult.error || !currencyResult.currency) {
                          toolResult = { error: currencyResult.error };
                        } else if (walletResolution.accountId) {
                          updates.currency = currencyResult.currency;
                        }
                      }
                    }

                    const targetHouseholdId = scopeResult.householdId;
                    if (
                      !(toolResult as any)?.error &&
                      targetHouseholdId &&
                      ((updatesArgs as any).payer_name !== undefined ||
                        (updatesArgs as any).paid_by !== undefined ||
                        Array.isArray((updatesArgs as any).member_splits))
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
                      if (splitConfig.payerUserId) {
                        updates.payer_user_id = splitConfig.payerUserId;
                        updateRequestBody.payerUserId = splitConfig.payerUserId;
                      }
                      if (splitConfig.customSplits) {
                        const isScopeMove =
                          targetHouseholdId !==
                          (resolved.candidate.household_id || null);
                        if (isScopeMove) {
                          updateRequestBody.customSplits =
                            splitConfig.customSplits;
                          updateRequestBody.householdId = targetHouseholdId;
                        } else {
                          updateRequestBody.splitUpdate =
                            splitConfig.customSplits;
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
                        anchor_date:
                          typeof updates.date === "string"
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
                        anchor_date:
                          typeof updates.date === "string"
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
                      toolResult = { error: "No updates provided" };
                    } else if (!(toolResult as any)?.error) {
                      const candidateSummary = [
                        resolved.candidate.date,
                        `${resolved.candidate.amountMajor || 0} ${
                          resolved.candidate.currency || ""
                        }`.trim(),
                        resolved.candidate.category,
                        resolved.candidate.description,
                        resolved.candidate.household_id
                          ? `(${
                              spaceMap.get(resolved.candidate.household_id)
                                ?.name || ""
                            })`
                          : "",
                      ]
                        .filter((v) => String(v || "").trim().length > 0)
                        .join(" | ")
                        .slice(0, 180);

                      if (!INTERNAL_FUNCTION_KEY) {
                        console.error(
                          "[twilio-whatsapp-ai-bot] update-expense invoke skipped: missing internal key",
                          {
                            updatesKeys: Object.keys(updates),
                            candidateSummary,
                          },
                        );
                        toolResult = { error: "Internal key not configured" };
                      } else {
                        const { data, error } = await supabase.functions.invoke(
                          "update-expense",
                          {
                            body: updateRequestBody,
                            headers: buildInternalInvokeHeaders(
                              INTERNAL_FUNCTION_KEY,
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
                            "[twilio-whatsapp-ai-bot] update-expense invoke failed",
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
                          if (WHATSAPP_DEBUG && Array.isArray(debugNotes)) {
                            debugNotes.push(
                              `update_transaction update-expense failed: ${formattedBase} (status: ${
                                status ?? "unknown"
                              }, code: ${code ?? "none"})`,
                            );
                          }
                          const backendFailureReported =
                            await reportTwilioToolInvokeFailure({
                              toolName: "update_transaction",
                              targetFunction: "update-expense",
                              formatted,
                              error: error ?? (data as any)?.error,
                              context: {
                                status,
                                code,
                                backendMessage: (data as any)?.error,
                                updatesKeys: Object.keys(updates),
                                candidateSummary,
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
                WHATSAPP_DEBUG,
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
              spaceNameByHouseholdId,
            });
            if ("needs_disambiguation" in resolved) {
              toolResult = resolved;
            } else if ("error" in resolved) {
              toolResult = { error: resolved.error };
            } else {
              const expenseId = resolved.candidate.id;
              const deleteResult = await invokeTransactionDelete(
                supabase,
                INTERNAL_FUNCTION_KEY,
                userId,
                expenseId,
              );
              toolResult = deleteResult.success
                ? { success: true, deleted: resolved.candidate }
                : { error: deleteResult.formatted };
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
              toolResult = { error: "You do not have access to that space" };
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
              isPortfolio:
                spaceMeta?.isPortfolio === true ||
                normalizedScope === "private_space",

              personalOnly: ["personal", "personal_account"].includes(
                normalizedScope,
              ),
              sharedOnly: ["shared", "shared_space"].includes(normalizedScope),
              currency: call.args.currency,
              type,
            };
            debugLog(WHATSAPP_DEBUG, "list-expenses payload", listPayload);
            // fetchExpensesDirect returns snake_case fields from DB (amount_cents, raw_text, etc.)
            // normalizeExpensesForTool handles both snake_case and camelCase field names
            const { data, error, hasMore } = await fetchExpensesDirect(
              supabase,
              userId,
              listPayload,
            );
            if (error) {
              const formatted = formatInvokeError(error);
              if (WHATSAPP_DEBUG) {
                debugNotes.push(`list-expenses direct error: ${formatted}`);
              }
              console.error(
                "[twilio-whatsapp-ai-bot] list-expenses direct query error",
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
              await saveSessionState(
                supabase,
                sessionId,
                sessionState,
                debugNotes,
                WHATSAPP_DEBUG,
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
              const isTruncated =
                memoryItems.length > safeExpenses.length || hasMore;
              toolResult = {
                expenses: safeExpenses,
                returned_count: safeExpenses.length,
                truncated: isTruncated,
                ...(isTruncated
                  ? {
                      note: "This list is incomplete. Narrow start_date and end_date before concluding that a transaction is missing, and never compute totals from it.",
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
            }
            if (preferenceResult.failure) {
              if (WHATSAPP_DEBUG) {
                debugNotes.push(
                  `set-currency error: ${preferenceResult.failure.formatted}`,
                );
              }
              console.error("[twilio-whatsapp-ai-bot] set-currency error", {
                error: preferenceResult.failure.error,
                formatted: preferenceResult.failure.formatted,
              });
            }
          } else if (call.name === "set_language") {
            const language = (call.args.language || "").toString().trim();
            const preferenceResult = await setBotPreferredLanguage({
              supabase,
              internalFunctionKey: INTERNAL_FUNCTION_KEY,
              userId,
              language,
            });
            toolResult = preferenceResult.result;
            if (preferenceResult.failure) {
              if (WHATSAPP_DEBUG) {
                debugNotes.push(
                  `set-language error: ${preferenceResult.failure.formatted}`,
                );
              }
              console.error("[twilio-whatsapp-ai-bot] set-language error", {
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
            const { draft, error } = await buildBudgetDraftFromArgs(call.args);
            if (!draft || error) {
              toolResult = { error: error || "Invalid budget draft" };
            } else {
              sessionState = setPendingBudget(sessionState, draft);
              await saveSessionState(
                supabase,
                sessionId,
                sessionState,
                debugNotes,
                WHATSAPP_DEBUG,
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
              toolResult = { error: "Confirmation required" };
            } else {
              const pending = getPendingBudget(sessionState);
              const { draft, error } = await buildBudgetDraftFromArgs(
                call.args,
                pending,
              );
              if (!draft || error) {
                toolResult = {
                  error: pending
                    ? error || "Invalid budget draft"
                    : "No pending budget to confirm",
                };
              } else {
                const res = await applyBudgetDraft(draft);
                if (res.error) {
                  const formatted = formatInvokeError(res.error);
                  toolResult = { error: res.error ?? "Failed to save budget" };
                  if (WHATSAPP_DEBUG) {
                    debugNotes.push(`confirm-budget error: ${formatted}`);
                  }
                  console.error(
                    "[twilio-whatsapp-ai-bot] confirm-budget error",
                    { error: res.error, formatted },
                  );
                } else {
                  toolResult = {
                    success: true,
                    budget: res.budgetRow,
                    pockets: res.pockets,
                    ...(res.notSaved?.length
                      ? { not_saved: res.notSaved }
                      : {}),
                  };
                  sessionState = clearPendingBudget(sessionState);
                  await saveSessionState(
                    supabase,
                    sessionId,
                    sessionState,
                    debugNotes,
                    WHATSAPP_DEBUG,
                  );
                }
              }
            }
          } else if (call.name === "set_budget") {
            // Create or update budget + envelopes/pockets
            const pending = getPendingBudget(sessionState);
            const { draft, error } = await buildBudgetDraftFromArgs(
              call.args,
              pending,
            );
            if (!draft || error) {
              toolResult = { error: error || "Invalid budget amount" };
            } else {
              const res = await applyBudgetDraft(draft);
              if (res.error) {
                const formatted = formatInvokeError(res.error);
                toolResult = { error: res.error ?? "Failed to save budget" };
                if (WHATSAPP_DEBUG) {
                  debugNotes.push(`set-budget error: ${formatted}`);
                }
                console.error("[twilio-whatsapp-ai-bot] set-budget error", {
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
                  WHATSAPP_DEBUG,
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
              debugEnabled: WHATSAPP_DEBUG,
            });
            toolResult = pocketResult.result;
          } else if (call.name === "delete_pocket") {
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
              toolResult = { error: "You do not have access to that space" };
            } else {
              const { data: budgetRow, error: budgetErr } =
                await resolveBudgetForScope(
                  supabase,
                  userId,
                  householdId,
                  period_month,
                  userCurrency,
                  isPortfolio,
                );
              if (budgetErr || !budgetRow) {
                toolResult = {
                  error: "Please set a budget first for this month",
                };
              } else {
                const name = (call.args.name || "").toString().trim();
                if (!name) {
                  toolResult = { error: "Pocket name is required" };
                } else {
                  const { data: envelope } = await resolveEnvelopeByName(
                    supabase,
                    budgetRow.id,
                    name,
                  );
                  if (!envelope?.id) {
                    toolResult = { error: "Pocket not found" };
                  } else {
                    const { error: deleteErr } = await supabase
                      .from("budget_envelopes")
                      .delete()
                      .eq("id", envelope.id);
                    if (deleteErr) {
                      toolResult = { error: deleteErr };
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
            const longUrl = `https://quickchart.io/chart?c=${encodeURIComponent(
              JSON.stringify(chartConfig),
            )}`;
            const url =
              (await createQuickChartShortUrl(chartConfig)) || longUrl;
            toolResult = { url };
            lastGeneratedChartUrl = url;
          } else if (call.name === "manage_recurring") {
            toolResult = await executeManageRecurringTool({
              operationKeys,
              supabase,
              internalFunctionKey: INTERNAL_FUNCTION_KEY,
              userId,
              userCurrency,
              userTimezone,
              userMessageContent,
              args: call.args || {},
              spaceMap,
              lastListedTransactions:
                readLastListedTransactions(sessionState).items || [],
              sessionState,
              logPrefix: "twilio-whatsapp-ai-bot",
              reportFailure: reportTwilioToolInvokeFailure,
              rememberListedTransactions: async (items) => {
                sessionState = setLastListedTransactions(sessionState, items);
                await saveSessionState(
                  supabase,
                  sessionId,
                  sessionState,
                  debugNotes,
                  WHATSAPP_DEBUG,
                );
              },
              setActiveRecurring: async (context) => {
                sessionState = setActiveRecurringContext(sessionState, context);
                await saveSessionState(
                  supabase,
                  sessionId,
                  sessionState,
                  debugNotes,
                  WHATSAPP_DEBUG,
                );
              },
              clearActiveRecurring: async () => {
                sessionState = clearActiveRecurringContext(sessionState);
                await saveSessionState(
                  supabase,
                  sessionId,
                  sessionState,
                  debugNotes,
                  WHATSAPP_DEBUG,
                );
              },
            });
          } else if (executionToolName === "financial_insight") {
            toolResult = await executeBotFinancialInsight({
              supabase,
              userId,
              currency: userCurrency,
              timezone: userTimezone,
              args:
                call.name === "list_expenses"
                  ? buildFinancialInsightArgs(call.args)
                  : call.args || {},
              spaceMap: await loadFinanceSpaces(supabase, userId),
              logPrefix: "twilio-whatsapp-ai-bot",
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
                WHATSAPP_DEBUG,
              );
            }
            if (toolResult && typeof toolResult === "object") {
              delete (toolResult as any)._recurring_selection_items;
            }
          }
        } catch (e) {
          toolResult = { error: String(e) };
          writeTransport.threw();
          if (WHATSAPP_DEBUG) {
            debugNotes.push(`tool exception (${call.name}): ${String(e)}`);
          }
        }
        if (operationClaim?.run) {
          toolResult = await operationClaim.settle(
            toolResult ?? {},
            writeTransport.uncertain(),
          );
        }

        debugLog(WHATSAPP_DEBUG, "tool result", {
          name: call.name,
          success: (toolResult as any)?.success === true,
          error: (toolResult as any)?.error || null,
        });

        if (shouldReportBotToolResult(toolResult)) {
          await reportBotBackendError({
            functionName: "twilio-whatsapp-ai-bot",
            phase: "tool_result",
            error: (toolResult as any).error,
            context: { toolName: call.name },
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
        const nextResult = await sendGeminiMessageWithRetry(
          activeChat as any,
          toolResponses,
          {
            preRequestDelayMs: GEMINI_PRE_REQUEST_DELAY_MS,
            maxRetries: GEMINI_MAX_RETRIES,
            logPrefix: "twilio-whatsapp-ai-bot",
            fallbackModelName: FALLBACK_MODEL_NAME,
            fallbackChatFactory: (modelName, history) => {
              return createVertexBotChatSession({
                structuredReplies: true,
                modelName,
                systemInstruction: whatsappSystemInstruction,
                history,
                tools: [
                  { function_declarations: cloneBotToolDeclarations(tools) },
                ] as any,
                vertexConfig,
              });
            },
            onChatSwitched: (chatSession) => {
              activeChat = chatSession as any;
            },
          },
        );
        response = await nextResult.response;
        functionCalls = (response.functionCalls() as any[]) || [];
        const candidate = response.text();
        if (candidate && candidate.trim()) {
          finalResponseText = candidate;
        }
      } catch (e) {
        console.error(
          "[twilio-whatsapp-ai-bot] Failed to get final AI response:",
          e,
        );
        await reportVertexAiFailure({
          functionName: "twilio-whatsapp-ai-bot",
          error: e,
          phase: "final_ai_response",
          modelName: MODEL_NAME,
          context: {
            toolIterations,
            lastToolCalls: functionCalls?.length || 0,
          },
        });
        finalResponseText = isRetryableGeminiError(e)
          ? buildGeminiHighDemandMessage(userLang)
          : buildProcessingFailureMessage(userLang);
        modelReplyUnavailable = true;
        if (WHATSAPP_DEBUG) debugNotes.push(`AI response error: ${String(e)}`);
        functionCalls = null;
      }

      toolIterations++;
    }

    // 7. Finalize Response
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
      remainderUnanswered:
        remainderPending &&
        (groundingAudit?.replaced === true || modelReplyUnavailable),
    });
    const groundingRecord = buildGroundingRecord({
      audit: groundingAudit,
      ledger: turnLedger,
      mode: groundingMode,
      corrections: groundingCorrections,
    });
    console.log("[twilio-whatsapp-ai-bot] grounding", groundingRecord.log);

    persistedContent = cleanedText;
    const bodyToSend = truncateTextByCodePoints(
      cleanedText,
      Math.min(WHATSAPP_CHUNK_TARGET_CHARS, 1500),
    );

    // Persist the incoming user message AFTER model/tool flow so Gemini doesn't see it twice.
    await insertChatMessage(
      supabase,
      sessionId,
      "user",
      userMessageContent,
      debugNotes,
      WHATSAPP_DEBUG,
    );

    // Save assistant message with final content (for context), together with
    // a text-free record of what the tools did on this turn.
    await insertChatMessage(
      supabase,
      sessionId,
      "assistant",
      persistedContent,
      debugNotes,
      WHATSAPP_DEBUG,
      { grounding: groundingRecord.metadata },
    );

    // If we're sending a chart, respond quickly then send media via Twilio API asynchronously
    const immediateText = bodyToSend;
    debugLog(WHATSAPP_DEBUG, "final response", {
      immediateText,
      persistedContent,
    });

    return {
      bodyToSend,
      persistedContent,
      immediateText,
      finalResponseText: cleanedText,
      mediaUrl,
    };
  };

  const deliverTwilioResponse = async (
    computed: {
      bodyToSend: string;
      persistedContent: string;
      immediateText: string;
      mediaUrl?: string | null;
    },
    deliveryMode: "twiml" | "api",
  ): Promise<Response> => {
    const { bodyToSend, persistedContent, immediateText, mediaUrl } = computed;

    if (mediaUrl) {
      // Always deliver media through the Twilio Messages API path so we can
      // observe send failures and apply a deterministic fallback/idempotency state.
      await sendTwilioWhatsAppTypingIndicator(
        twilioAccountSid,
        twilioAuthToken,
        messageSid,
      );
      const mediaBody = truncateTextByCodePoints(
        bodyToSend || immediateText,
        Math.min(WHATSAPP_CHUNK_TARGET_CHARS, 1500),
      );
      const sendResult = await sendWhatsAppMessage(
        twilioAccountSid,
        twilioAuthToken,
        to,
        from,
        mediaBody,
        mediaUrl,
      );

      if (!sendResult.success) {
        console.error(
          "[twilio-whatsapp-ai-bot] Failed to send media WhatsApp message:",
          { error: sendResult.error, deliveryMode },
        );
        const fallbackResult = await sendWhatsAppMessage(
          twilioAccountSid,
          twilioAuthToken,
          to,
          from,
          buildInterruptedTurnText(
            twilioTurnLedger,
            userLang,
            botMessage("deliveryFailed", userLang),
          ),
        );
        if (!fallbackResult.success) {
          console.error(
            "[twilio-whatsapp-ai-bot] Failed to send fallback WhatsApp message:",
            fallbackResult.error,
          );
        }
        if (idempotencyKey) {
          await updateTwilioIdempotency(supabase, idempotencyKey, {
            status: "failed",
            delivery: "api",
            turn_completed: true,
            response_text: persistedContent,
            media_url: mediaUrl || undefined,
            error: sendResult.error || "unknown",
          });
        }
        return xmlResponse(buildTwimlMessage(null));
      }

      if (idempotencyKey) {
        await updateTwilioIdempotency(supabase, idempotencyKey, {
          status: "done",
          delivery: "api",
          response_text: persistedContent,
          media_url: mediaUrl || undefined,
        });
      }

      return xmlResponse(buildTwimlMessage(null));
    }

    if (deliveryMode === "api") {
      const sendResult = await sendWhatsAppMessageInChunks(
        twilioAccountSid,
        twilioAuthToken,
        to,
        from,
        bodyToSend,
      );
      if (!sendResult.success) {
        console.error(
          "[twilio-whatsapp-ai-bot] Failed to send WhatsApp message:",
          {
            error: sendResult.error,
            sentChunks: (sendResult as any).sentChunks,
            totalChunks: (sendResult as any).totalChunks,
          },
        );
        const fallbackResult = await sendWhatsAppMessage(
          twilioAccountSid,
          twilioAuthToken,
          to,
          from,
          buildInterruptedTurnText(
            twilioTurnLedger,
            userLang,
            botMessage("deliveryFailed", userLang),
          ),
        );
        if (!fallbackResult.success) {
          console.error(
            "[twilio-whatsapp-ai-bot] Failed to send fallback WhatsApp message:",
            fallbackResult.error,
          );
        }
        if (idempotencyKey) {
          await updateTwilioIdempotency(supabase, idempotencyKey, {
            status: "failed",
            delivery: "api",
            turn_completed: true,
            response_text: persistedContent,
            media_url: mediaUrl || undefined,
            error: sendResult.error || "unknown",
          });
        }
        return xmlResponse(buildTwimlMessage(null));
      }
      if (idempotencyKey) {
        await updateTwilioIdempotency(supabase, idempotencyKey, {
          status: "done",
          delivery: "api",
          response_text: persistedContent,
          media_url: mediaUrl || undefined,
        });
      }
      return xmlResponse(buildTwimlMessage(null));
    }

    if (Array.from(immediateText).length > WHATSAPP_CHUNK_TARGET_CHARS) {
      const sendResult = await sendWhatsAppMessageInChunks(
        twilioAccountSid,
        twilioAuthToken,
        to,
        from,
        immediateText,
      );
      if (!sendResult.success) {
        console.error(
          "[twilio-whatsapp-ai-bot] Failed to send long TwiML response via API:",
          {
            error: sendResult.error,
            sentChunks: sendResult.sentChunks,
            totalChunks: sendResult.totalChunks,
          },
        );
        const fallbackResult = await sendWhatsAppMessage(
          twilioAccountSid,
          twilioAuthToken,
          to,
          from,
          buildInterruptedTurnText(
            twilioTurnLedger,
            userLang,
            botMessage("deliveryFailed", userLang),
          ),
        );
        if (!fallbackResult.success) {
          console.error(
            "[twilio-whatsapp-ai-bot] Failed to send fallback WhatsApp message:",
            fallbackResult.error,
          );
        }
        if (idempotencyKey) {
          await updateTwilioIdempotency(supabase, idempotencyKey, {
            status: "failed",
            delivery: "api",
            turn_completed: true,
            response_text: persistedContent,
            media_url: mediaUrl || undefined,
            error: sendResult.error || "unknown",
          });
        }
        return xmlResponse(buildTwimlMessage(null));
      }

      if (idempotencyKey) {
        await updateTwilioIdempotency(supabase, idempotencyKey, {
          status: "done",
          delivery: "api",
          response_text: persistedContent,
          media_url: mediaUrl || undefined,
        });
      }
      return xmlResponse(buildTwimlMessage(null));
    }

    if (idempotencyKey) {
      await updateTwilioIdempotency(supabase, idempotencyKey, {
        status: "done",
        delivery: "twiml",
        response_text: persistedContent,
        media_url: mediaUrl || undefined,
      });
    }

    // Return TwiML with immediate response (no media)
    return xmlResponse(buildTwimlMessage(immediateText, mediaUrl || null));
  };

  if (shouldAckEarly) {
    await sendTwilioWhatsAppTypingIndicator(
      twilioAccountSid,
      twilioAuthToken,
      messageSid,
    );
    const cancelTypingFollowUp = scheduleTwilioTypingFollowUp(
      twilioAccountSid,
      twilioAuthToken,
      messageSid,
    );
    runBackgroundTask(
      (async () => {
        try {
          const computed = await computeTwilioResponse();
          await deliverTwilioResponse(computed, "api");
        } catch (error) {
          console.error(
            "[twilio-whatsapp-ai-bot] Async processing failed:",
            error,
          );
          const errorMessage = buildInterruptedTurnText(
            twilioTurnLedger,
            userLang,
            isRetryableGeminiError(error)
              ? buildGeminiHighDemandMessage(userLang)
              : buildProcessingFailureMessage(userLang),
          );
          await sendWhatsAppMessage(
            twilioAccountSid,
            twilioAuthToken,
            to,
            from,
            errorMessage,
          );
          if (idempotencyKey) {
            await updateTwilioIdempotency(supabase, idempotencyKey, {
              status: "failed",
              delivery: "api",
              response_text: "async_processing_failed",
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } finally {
          cancelTypingFollowUp();
        }
      })(),
    );
    return xmlResponse(buildTwimlMessage(null));
  }

  const computePromise = computeTwilioResponse()
    .then((data) => ({ type: "done" as const, data }))
    .catch((error) => ({ type: "error" as const, error }));

  const timeoutPromise = new Promise<{ type: "timeout" }>((resolve) =>
    setTimeout(() => resolve({ type: "timeout" }), PROCESSING_ACK_DELAY_MS),
  );

  const raceResult = await Promise.race([computePromise, timeoutPromise]);

  if (raceResult.type === "done") {
    try {
      return await deliverTwilioResponse(raceResult.data, "twiml");
    } catch (error) {
      console.error("[twilio-whatsapp-ai-bot] Delivery failed:", error);
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "deliver_twiml_response",
        error,
        context: {
          idempotencyKey,
        },
      });
      if (idempotencyKey) {
        await updateTwilioIdempotency(supabase, idempotencyKey, {
          status: "failed",
          delivery: "twiml",
          response_text: "processing_failed",
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return xmlResponse(
        buildTwimlMessage(
          buildInterruptedTurnText(
            twilioTurnLedger,
            userLang,
            isRetryableGeminiError(error)
              ? buildGeminiHighDemandMessage(userLang)
              : buildProcessingFailureMessage(userLang),
          ),
        ),
      );
    }
  }

  if (raceResult.type === "error") {
    console.error(
      "[twilio-whatsapp-ai-bot] Processing failed:",
      raceResult.error,
    );
    await reportBotBackendError({
      functionName: "twilio-whatsapp-ai-bot",
      phase: "process_request",
      error: raceResult.error,
      context: {
        idempotencyKey,
      },
    });
    if (idempotencyKey) {
      await updateTwilioIdempotency(supabase, idempotencyKey, {
        status: "failed",
        delivery: "twiml",
        response_text: "processing_failed",
        error:
          raceResult.error instanceof Error
            ? raceResult.error.message
            : String(raceResult.error),
      });
    }
    return xmlResponse(
      buildTwimlMessage(
        buildInterruptedTurnText(
          twilioTurnLedger,
          userLang,
          isRetryableGeminiError(raceResult.error)
            ? buildGeminiHighDemandMessage(userLang)
            : buildProcessingFailureMessage(userLang),
        ),
      ),
    );
  }

  await sendTwilioWhatsAppTypingIndicator(
    twilioAccountSid,
    twilioAuthToken,
    messageSid,
  );
  const cancelTypingFollowUp = scheduleTwilioTypingFollowUp(
    twilioAccountSid,
    twilioAuthToken,
    messageSid,
  );
  runBackgroundTask(
    (async () => {
      try {
        const result = await computePromise;
        if (result.type === "done") {
          await deliverTwilioResponse(result.data, "api");
        } else {
          const errorMessage = buildInterruptedTurnText(
            twilioTurnLedger,
            userLang,
            isRetryableGeminiError(result.error)
              ? buildGeminiHighDemandMessage(userLang)
              : buildProcessingFailureMessage(userLang),
          );
          await sendWhatsAppMessage(
            twilioAccountSid,
            twilioAuthToken,
            to,
            from,
            errorMessage,
          );
          if (idempotencyKey) {
            await updateTwilioIdempotency(supabase, idempotencyKey, {
              status: "failed",
              delivery: "api",
              response_text: "processing_failed",
              error:
                result.error instanceof Error
                  ? result.error.message
                  : String(result.error),
            });
          }
        }
      } catch (error) {
        console.error("[twilio-whatsapp-ai-bot] Async delivery failed:", error);
        await reportBotBackendError({
          functionName: "twilio-whatsapp-ai-bot",
          phase: "deliver_async_response",
          error,
          context: {
            idempotencyKey,
          },
        });
        if (idempotencyKey) {
          await updateTwilioIdempotency(supabase, idempotencyKey, {
            status: "failed",
            delivery: "api",
            response_text: "processing_failed",
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        cancelTypingFollowUp();
      }
    })(),
  );

  return xmlResponse(buildTwimlMessage(null));
});
