/// <reference lib="deno.ns" />

// Supabase Edge Function: twilio-whatsapp-ai-bot
// Handles WhatsApp messages via Twilio, using Gemini AI and MCP-style tools.

import {
  createClient,
  type SupabaseClient as SupabaseJsClient,
} from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders } from "../shared/cors.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import {
  buildVerificationPrompt,
  sendWhatsAppMessage,
  sendWhatsAppTemplate,
} from "../shared/whatsapp-helpers.ts";
import { hasPlusEntitlement, PRICING_URL } from "../shared/plus-entitlement.ts";
import { TWILIO_TEMPLATES } from "../shared/twilio-templates.ts";
import { insertChatMessage } from "../shared/chat-helpers.ts";
import {
  debugLog,
} from "../shared/formatting-helpers.ts";
import {
  isRetryableGeminiError,
} from "../shared/gemini-retry.ts";
import {
  getVertexAiConfigFromEnv,
  prewarmVertexAccessToken,
} from "../shared/vertex-ai-chat.ts";
import { BOT_CHAT_MODEL } from "../shared/bot/bot-models.ts";
import {
  type BotTurnMedia,
  buildBotTurnSystemInstruction,
  buildBotTurnTools,
  describeBotSpacesForPrompt,
  runBotTurn,
} from "../shared/bot/bot-turn.ts";
import {
  getReplyLanguagePromptLabel,
  resolvePreferredReplyLanguage,
} from "../shared/detect-language.ts";
import {
  resolveInternalFunctionKey,
  resolveInternalFunctionKeyWithSource,
} from "../shared/auth.ts";
import {
  aiProcessingOffBody,
  readAiProcessingChoice,
} from "../shared/ai-processing-choice.ts";
import {
  reportBotBackendError,
} from "../shared/bot/error-reporting.ts";
import {
  buildGeminiHighDemandMessage,
  buildProcessingFailureMessage,
  decodeBase64,
  truncateTextByCodePoints,
  uint8ToBase64,
} from "../shared/bot/media-utils.ts";
import {
  loadBotPreferredSpaceId,
} from "../shared/bot/preference-tools.ts";
import { buildBotSystemInstruction } from "../shared/bot/system-instruction.ts";
import {
  type BotTurnLedger,
  type BotTurnResult,
  buildTurnResult,
} from "../shared/bot/turn-ledger.ts";
import {
  buildInterruptedTurnText,
} from "../shared/bot/save-receipt.ts";
import { botFunctionFetch } from "../shared/bot/bot-functions.ts";
import { createWriteTransport } from "../shared/bot/write-transport.ts";
import { downloadTwilioMedia } from "../shared/bot/provider-media.ts";
import type { BotToolError } from "../shared/bot/tool-errors.ts";
import { botMessage } from "../shared/bot/bot-messages.ts";
import {
  jsonResponse,
  runBackgroundTask,
} from "../shared/bot/http-utils.ts";
import {
  loadBotCategoryContext,
  loadGeminiChatHistory,
  startBotRead,
} from "../shared/bot/conversation-context.ts";
import {
  loadSessionState,
} from "../shared/bot/session-state.ts";
import {
  loadUserCurrency,
  normalizePreferredCurrency,
} from "../shared/user-preferred-currency.ts";
import { supabasePublishableKey, supabaseSecretKey } from "../shared/supabase-keys.ts";

// --- Constants & Types ---

// The model that answers a turn, shared with every other chat channel. The
// fallback and the time limits live with it in shared/bot/chat-turn.ts.
const MODEL_NAME = BOT_CHAT_MODEL;
const SYSTEM_INSTRUCTION = buildBotSystemInstruction("WhatsApp");

const PROCESSING_ACK_DELAY_MS = 1000;
const IDEMPOTENCY_TTL_MINUTES = 60;
const TWILIO_WHATSAPP_BACKLOG_CUTOFF_MS = Date.parse("2026-12-08T00:00:00Z");
const TWILIO_MESSAGE_LOOKUP_TIMEOUT_MS = 2000;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const TYPING_FOLLOW_UP_DELAY_MS = 24000;
const WHATSAPP_CHUNK_TARGET_CHARS = 1450;

// WhatsApp refers to attachments by their position in the message.
const WHATSAPP_ANALYZE_EXPENSE_TOOL = {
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
};

// The in-app chat analyzes text only; its attachments are stored, not read.
const APP_ANALYZE_EXPENSE_TOOL = {
  name: "analyze_expense",
  description:
    "Extract one or more transactions from text or an attached receipt/audio/file. Call this only if you need structured items.",
  parameters: {
    type: "OBJECT",
    properties: {
      text: { type: "STRING" },
    },
  },
};

function guessAttachmentExtension(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes("pdf")) return "pdf";
  if (lower.includes("spreadsheetml")) return "xlsx";
  if (lower.includes("csv")) return "csv";
  if (lower.includes("json")) return "json";
  if (lower.startsWith("image/")) {
    const ext = lower.split("/")[1] || "jpg";
    return ext === "jpeg" ? "jpg" : ext;
  }
  if (lower.startsWith("audio/")) return lower.split("/")[1] || "ogg";
  if (lower.startsWith("text/")) return "txt";
  return "bin";
}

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
  // Twilio signs the address it calls. That may name the region to run in.
  const regionalUrl = new URL(url);
  regionalUrl.searchParams.set("forceFunctionRegion", "us-east-1");
  const rawBody = await req.clone().text();
  const params = new URLSearchParams(rawBody);

  const keys = Array.from(params.keys()).sort();
  let signedFields = "";
  for (const k of keys) signedFields += k + (params.get(k) ?? "");

  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(authToken),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const isSignatureOf = async (address: string) => {
    const signature = await crypto.subtle.sign(
      "HMAC",
      cryptoKey,
      enc.encode(address + signedFields),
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
  };
  return await isSignatureOf(url) || await isSignatureOf(regionalUrl.href);
}

// --- Main Handler ---

Deno.serve(withEdgeErrorReporting("twilio-whatsapp-ai-bot", async (req: Request) => {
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
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey();
  const SUPABASE_ANON_KEY = supabasePublishableKey();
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
    // The sign-in token is fetched while the turn's context loads.
    prewarmVertexAccessToken(vertexConfig);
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
  const writeTransport = createWriteTransport(botFunctionFetch);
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
    recordEdgeErrorAffectedUser(userId);
    if ((await readAiProcessingChoice(supabase, userId)) === false) {
      return jsonResponse(aiProcessingOffBody(), 403);
    }

    // Nothing has been claimed or changed yet, so the client keeps the
    // message and sends it again with the same id.
    const appUnavailable = () =>
      jsonResponse(
        {
          error: "Temporarily unavailable. Nothing was changed.",
          code: "TEMPORARILY_UNAVAILABLE",
          retryable: true,
        },
        503,
      );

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
      // Without the contact its preferred Space is unknown; answering
      // anyway would save into Personal.
      return appUnavailable();
    }
    const contactId = contactRow?.id || userId;
    const userCurrency = normalizePreferredCurrency(
      contactRow?.preferred_currency,
    );
    const userCurrencyIsFallback = !contactRow?.preferred_currency;
    const userLang = resolvePreferredReplyLanguage(
      contactRow?.preferred_language,
      contactRow?.preferred_currency,
    );
    const userLangLabel = getReplyLanguagePromptLabel(userLang);
    const userTimezone = contactRow?.preferred_timezone || "UTC";

    const appCategoryContext = await loadBotCategoryContext({
      supabase,
      userId,
    });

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

    let preferredSpaceId: string | null;
    try {
      preferredSpaceId = await loadBotPreferredSpaceId({
        supabase,
        userId,
        contactId,
        spaceMap,
      });
    } catch (error) {
      await reportBotBackendError({
        functionName: "twilio-whatsapp-ai-bot",
        phase: "app_preferred_space",
        error,
      });
      return appUnavailable();
    }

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
      const unavailable = appUnavailable;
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

    // The session state is read while attachments are stored.
    const appSessionStateRead = startBotRead(
      loadSessionState(supabase, String(session.id), debugNotes, WHATSAPP_DEBUG),
    );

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

    const appSystemInstruction = buildBotTurnSystemInstruction(
      SYSTEM_INSTRUCTION,
      {
        timezone: userTimezone,
        currency: userCurrency,
        spacesText: "None",
        categoryGuide: appCategoryContext.categoryGuideForUser,
        language: userLang,
        languageLabel: userLangLabel,
      },
    );

    const {
      text: finalResponseText,
      mediaUrl: appTurnMediaUrl,
      groundingRecord: appGroundingRecord,
      ledger: turnLedger,
      sessionSaved: appSessionSaved,
    } = await runBotTurn({
      logPrefix: "twilio-whatsapp-ai-bot",
      supabase,
      writeTransport,
      vertexConfig,
      internalFunctionKey: INTERNAL_FUNCTION_KEY,
      internalKeySource: internalKeyMeta.source,
      geminiApiKey: GEMINI_API_KEY || "",
      userId,
      contactId,
      sessionId: String(session.id),
      operationKeyBase: appIdempotencyKey,
      userCurrency,
      userCurrencyIsFallback,
      userTimezone,
      userLang,
      userLangLabel,
      spaceMap,
      preferredSpaceId,
      sessionState: await appSessionStateRead,
      categories: appCategoryContext,
      systemInstruction: appSystemInstruction,
      history: rawHistory as any,
      tools: buildBotTurnTools(APP_ANALYZE_EXPENSE_TOOL, "app"),
      userMessageContent,
      userMessage: messageText,
      hasAttachment: attachments.length > 0,
      debugEnabled: WHATSAPP_DEBUG,
      debugNotes,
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
    await appSessionSaved;

    // A replaced reply carries no chart from the turn it replaced.
    const appMediaUrl = appTurnMediaUrl ?? undefined;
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

  // Read while Twilio is asked about the message and the message is claimed.
  // One that is not run leaves it unused.
  const contextRead = startBotRead(
    Promise.resolve(
      supabase
        .rpc("get_whatsapp_context", { p_phone_e164: from })
        .maybeSingle(),
    ),
  );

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
    messageSid,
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
        if (claimError) {
          // The failed turn stays failed and this redelivery is dropped.
          await reportBotBackendError({
            functionName: "twilio-whatsapp-ai-bot",
            phase: "idempotency_retake_failed_turn",
            error: claimError,
          });
        }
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

  // Shown while the turn starts; the turn does not wait for Twilio to
  // acknowledge it (the helper reports its own failures).
  void sendTwilioWhatsAppTypingIndicator(
    twilioAccountSid,
    twilioAuthToken,
    messageSid,
  );

  const whatsappSessionId = `whatsapp:${from}`;
  const debugNotes: string[] = [];
  debugLog(WHATSAPP_DEBUG, "incoming form data", {
    bodyLength: body.length,
    numMedia,
  });

  // 2. Fetch all user context in a single optimized call
  const { data: contextDataRaw, error: contextError } = await contextRead;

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
  // Whether the sender is linked could not be established. Only a successful
  // read that finds no verified link means "not verified".
  let contactUnavailable = Boolean(contactError);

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
      contactUnavailable = true;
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

  if (contactUnavailable) {
    // A verified sender must not be told to verify again. The message stays
    // unfinished, so a redelivery of it is processed.
    if (idempotencyKey) {
      await updateTwilioIdempotency(supabase, idempotencyKey, {
        status: "failed",
        delivery: "twiml",
        response_text: "context_unavailable",
      });
    }
    return xmlResponse(
      buildTwimlMessage(buildProcessingFailureMessage("en")),
    );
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
  // The bound user of the sender, once the Twilio signature was verified.
  if (!TWILIO_SKIP_SIGNATURE) recordEdgeErrorAffectedUser(contact.user_id);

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
  const userLang = resolvePreferredReplyLanguage(
    contact.preferred_language,
    contact.preferred_currency,
  );
  const userLangLabel = getReplyLanguagePromptLabel(userLang);
  const userTimezone = contact.preferred_timezone || "UTC";
  const contactId = contact.id;

  // Use spaces from context
  const spaces = contextData?.spaces || contextData?.households || [];
  debugLog(WHATSAPP_DEBUG, "spaces", { spaces });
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

  // What the turn reads from what the context lookup returned starts here and
  // is awaited where it is used, so these reads run together.
  const aiChoiceRead = startBotRead(readAiProcessingChoice(supabase, userId));
  const categoryContextRead = startBotRead(
    loadBotCategoryContext({ supabase, userId }),
  );
  const preferredSpaceRead = startBotRead(
    loadBotPreferredSpaceId({ supabase, userId, contactId, spaceMap }),
  );
  const readSessionState = (id: string) =>
    startBotRead(loadSessionState(supabase, id, debugNotes, WHATSAPP_DEBUG));
  const readHistory = (id: string) =>
    startBotRead(loadGeminiChatHistory({ supabase, sessionId: id }));
  const earlySessionId = contextData?.chat_session_id
    ? String(contextData.chat_session_id)
    : "";
  const earlySessionState = earlySessionId
    ? readSessionState(earlySessionId)
    : null;
  const earlyHistory = earlySessionId ? readHistory(earlySessionId) : null;
  // The context lookup answers USD when none is saved, so only this read tells
  // a saved currency from the default.
  const { currency: userCurrency, isFallback: userCurrencyIsFallback } =
    await loadUserCurrency({
      supabase,
      userId,
      fallbackCurrency: contact.preferred_currency,
      onError: (error) =>
        debugLog(WHATSAPP_DEBUG, "preferred currency refresh failed", { error }),
    });

  let aiChoice: boolean | null;
  try {
    aiChoice = await aiChoiceRead;
  } catch (error) {
    // Nothing is sent to AI while the choice is unknown. The message stays
    // unfinished, so a redelivery of it is processed.
    await reportBotBackendError({
      functionName: "twilio-whatsapp-ai-bot",
      phase: "ai_choice_lookup",
      error,
    });
    if (idempotencyKey) {
      await updateTwilioIdempotency(supabase, idempotencyKey, {
        status: "failed",
        delivery: "twiml",
        response_text: "ai_choice_unavailable",
      });
    }
    return xmlResponse(
      buildTwimlMessage(buildProcessingFailureMessage(userLang)),
    );
  }
  if (aiChoice === false) {
    await sendWhatsAppMessage(
      twilioAccountSid,
      twilioAuthToken,
      to,
      from,
      botMessage("aiProcessingOff", userLang),
    );
    if (idempotencyKey) {
      await updateTwilioIdempotency(supabase, idempotencyKey, {
        status: "done",
        delivery: "api",
        response_text: "ai_processing_off",
      });
    }
    return xmlResponse(buildTwimlMessage(null));
  }
  const categoryContext = await categoryContextRead;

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

    // 5. Prepare Context & History
    const householdContext = describeBotSpacesForPrompt(spaces || []);

    // A session created just now is read here.
    const sessionStateRead = earlySessionState ?? readSessionState(sessionId);
    const historyRead = earlyHistory ?? readHistory(sessionId);
    const preferredSpaceId = await preferredSpaceRead;

    const sessionState = await sessionStateRead;
    const historyParts = await historyRead;

    const whatsappSystemInstruction = buildBotTurnSystemInstruction(
      SYSTEM_INSTRUCTION,
      {
        timezone: userTimezone,
        currency: userCurrency,
        spacesText: householdContext,
        categoryGuide: categoryContext.categoryGuideForUser,
        language: userLang,
        languageLabel: userLangLabel,
      },
    );

    const downloadMedia = (index: number) =>
      downloadTwilioMedia({
        index,
        mediaUrl: formData.get(`MediaUrl${index}`)?.toString(),
        accountSid: formData.get("AccountSid")?.toString() ||
          TWILIO_ACCOUNT_SID || "",
        authToken: TWILIO_AUTH_TOKEN || "",
        maxBytes: MAX_MEDIA_BYTES,
      });
    // Nearly every attachment is analyzed, so it is fetched while the model
    // decides. One that could not be fetched is tried again then.
    const firstMedia = numMedia > 0 ? startBotRead(downloadMedia(0)) : null;

    // Reads the WhatsApp attachment an analyze_expense call refers to.
    const loadWhatsAppMedia = async (
      args: Record<string, any>,
    ): Promise<BotTurnMedia | BotToolError | null> => {
      const media = args.media && typeof args.media === "object"
        ? args.media
        : null;
      const kindRaw = typeof media?.kind === "string" ? media.kind : "";
      const kind = kindRaw === "image" || kindRaw === "audio" ||
          kindRaw === "file"
        ? kindRaw
        : null;
      if (!kind) return null;
      const index = Number.isFinite(media?.index)
        ? Math.max(0, Math.trunc(Number(media.index)))
        : 0;
      const mediaType = (
        formData.get(`MediaContentType${index}`)?.toString() || ""
      )
        .split(";")[0]
        .trim();
      const early = index === 0 ? await firstMedia?.catch(() => null) : null;
      const downloaded = early && !("error" in early)
        ? early
        : await downloadMedia(index);
      if ("error" in downloaded) return downloaded;
      const buf = downloaded.bytes;
      const contentType = downloaded.contentType || mediaType;
      const cleanContentType = contentType ||
        (kind === "image"
          ? "image/jpeg"
          : kind === "audio"
          ? "audio/ogg"
          : "application/octet-stream");
      return {
        kind,
        data: uint8ToBase64(buf),
        bytes: buf,
        contentType: cleanContentType,
        filename: `attachment.${guessAttachmentExtension(cleanContentType)}`,
      };
    };

    const {
      text: cleanedText,
      mediaUrl,
      groundingRecord,
      sessionSaved,
    } = await runBotTurn({
      logPrefix: "twilio-whatsapp-ai-bot",
      supabase,
      writeTransport,
      vertexConfig,
      internalFunctionKey: INTERNAL_FUNCTION_KEY,
      internalKeySource: internalKeyMeta.source,
      geminiApiKey: GEMINI_API_KEY || "",
      userId,
      contactId,
      sessionId,
      operationKeyBase: idempotencyKey,
      userCurrency,
      userCurrencyIsFallback,
      userTimezone,
      userLang,
      userLangLabel,
      spaceMap,
      preferredSpaceId,
      sessionState,
      categories: categoryContext,
      systemInstruction: whatsappSystemInstruction,
      history: historyParts as any,
      tools: buildBotTurnTools(WHATSAPP_ANALYZE_EXPENSE_TOOL),
      userMessageContent,
      userMessage: body,
      hasAttachment: numMedia > 0,
      loadMedia: loadWhatsAppMedia,
      debugEnabled: WHATSAPP_DEBUG,
      debugNotes,
      onLedger: (ledger) => {
        twilioTurnLedger = ledger;
      },
    });

    const persistedContent = cleanedText;
    const bodyToSend = truncateTextByCodePoints(
      cleanedText,
      Math.min(WHATSAPP_CHUNK_TARGET_CHARS, 1500),
    );

    // The turn is written to the conversation history while the reply is on
    // its way; both rows are stored, in order, before the turn is marked done.
    const turnPersisted = startBotRead((async () => {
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
      await sessionSaved;
    })());

    // If we're sending a chart, respond quickly then send media via Twilio API asynchronously
    const immediateText = bodyToSend;
    debugLog(WHATSAPP_DEBUG, "final response", {
      immediateTextLength: immediateText.length,
      persistedContentLength: persistedContent.length,
    });

    return {
      bodyToSend,
      persistedContent,
      immediateText,
      finalResponseText: cleanedText,
      mediaUrl,
      turnPersisted,
    };
  };

  const deliverTwilioResponse = async (
    computed: {
      bodyToSend: string;
      persistedContent: string;
      immediateText: string;
      mediaUrl?: string | null;
      turnPersisted: Promise<void>;
    },
    deliveryMode: "twiml" | "api",
  ): Promise<Response> => {
    const { bodyToSend, persistedContent, immediateText, mediaUrl } = computed;
    const finishTurn = async (result: IdempotencyRecord) => {
      await computed.turnPersisted;
      await updateTwilioIdempotency(supabase, idempotencyKey, result);
    };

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
        await reportBotBackendError({
          functionName: "twilio-whatsapp-ai-bot",
          phase: "deliver_media_reply",
          error: new Error(sendResult.error || "WhatsApp delivery failed"),
          severity: "warning",
          code: "WHATSAPP_REPLY_DELIVERY_FAILED",
          context: { deliveryMode },
        });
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
        await finishTurn({
          status: "failed",
          delivery: "api",
          turn_completed: true,
          response_text: persistedContent,
          media_url: mediaUrl || undefined,
          error: sendResult.error || "unknown",
        });
        return xmlResponse(buildTwimlMessage(null));
      }

      await finishTurn({
        status: "done",
        delivery: "api",
        response_text: persistedContent,
        media_url: mediaUrl || undefined,
      });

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
        await reportBotBackendError({
          functionName: "twilio-whatsapp-ai-bot",
          phase: "deliver_api_reply",
          error: new Error(sendResult.error || "WhatsApp delivery failed"),
          severity: "warning",
          code: "WHATSAPP_REPLY_DELIVERY_FAILED",
          context: { deliveryMode },
        });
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
        await finishTurn({
          status: "failed",
          delivery: "api",
          turn_completed: true,
          response_text: persistedContent,
          media_url: mediaUrl || undefined,
          error: sendResult.error || "unknown",
        });
        return xmlResponse(buildTwimlMessage(null));
      }
      await finishTurn({
        status: "done",
        delivery: "api",
        response_text: persistedContent,
        media_url: mediaUrl || undefined,
      });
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
        await reportBotBackendError({
          functionName: "twilio-whatsapp-ai-bot",
          phase: "deliver_long_reply",
          error: new Error(sendResult.error || "WhatsApp delivery failed"),
          severity: "warning",
          code: "WHATSAPP_REPLY_DELIVERY_FAILED",
          context: { deliveryMode },
        });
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
        await finishTurn({
          status: "failed",
          delivery: "api",
          turn_completed: true,
          response_text: persistedContent,
          media_url: mediaUrl || undefined,
          error: sendResult.error || "unknown",
        });
        return xmlResponse(buildTwimlMessage(null));
      }

      await finishTurn({
        status: "done",
        delivery: "api",
        response_text: persistedContent,
        media_url: mediaUrl || undefined,
      });
      return xmlResponse(buildTwimlMessage(null));
    }

    await finishTurn({
      status: "done",
      delivery: "twiml",
      response_text: persistedContent,
      media_url: mediaUrl || undefined,
    });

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
          await reportBotBackendError({
            functionName: "twilio-whatsapp-ai-bot",
            phase: "process_async_request",
            error,
            ...(isRetryableGeminiError(error)
              ? { severity: "warning" as const, retryable: true }
              : {}),
            context: { idempotencyKey },
          });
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
          console.error(
            "[twilio-whatsapp-ai-bot] Processing failed:",
            result.error,
          );
          await reportBotBackendError({
            functionName: "twilio-whatsapp-ai-bot",
            phase: "process_request",
            error: result.error,
            ...(isRetryableGeminiError(result.error)
              ? { severity: "warning" as const, retryable: true }
              : {}),
            context: { idempotencyKey },
          });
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
}));
