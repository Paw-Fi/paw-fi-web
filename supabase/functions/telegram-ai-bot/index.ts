/// <reference lib="deno.ns" />

// Supabase Edge Function: telegram-ai-bot
// Handles Telegram messages, using Gemini AI and existing tools.

import {
  createClient,
} from "https://esm.sh/@supabase/supabase-js@2.39.7";
import { corsHeaders } from "../shared/cors.ts";
import { withEdgeErrorReporting } from "../shared/edge-error-alert.ts";
import { recordEdgeErrorAffectedUser } from "../shared/edge-error-request-scope.ts";
import { hasPlusEntitlement, PRICING_URL } from "../shared/plus-entitlement.ts";
import {
  formatInvokeError,
} from "../shared/formatting-helpers.ts";
import { insertChatMessage } from "../shared/chat-helpers.ts";
import {
  reserveIdempotency,
  updateIdempotency,
} from "../shared/bot/idempotency.ts";
import {
  buildTelegramVerificationUrl,
  REQUIRED_TELEGRAM_TOOL_NAMES,
} from "../shared/telegram-parity.ts";
import {
  getReplyLanguagePromptLabel,
  resolvePreferredReplyLanguage,
} from "../shared/detect-language.ts";
import {
  resolveInternalFunctionKey,
} from "../shared/auth.ts";
import { readAiProcessingChoice } from "../shared/ai-processing-choice.ts";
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
  reportBotBackendError,
} from "../shared/bot/error-reporting.ts";
import {
  currentTelegramAttachment,
  downloadTelegramFileBytes,
  fetchTelegramFileInfo,
  resolveTelegramAttachment,
  TELEGRAM_ATTACHMENT_TOO_LARGE_MESSAGE,
  telegramFileReference,
} from "../shared/bot/telegram-media.ts";
import { isMediaFetchError } from "../shared/bot/provider-media.ts";
import {
  type BotToolError,
  toolRefusal,
} from "../shared/bot/tool-errors.ts";
import {
  buildProcessingFailureMessage,
  truncateTextByCodePoints,
  uint8ToBase64,
} from "../shared/bot/media-utils.ts";
import {
  loadBotPreferredSpaceId,
} from "../shared/bot/preference-tools.ts";
import { buildBotSystemInstruction } from "../shared/bot/system-instruction.ts";
import {
  type BotTurnLedger,
} from "../shared/bot/turn-ledger.ts";
import {
  buildInterruptedTurnText,
} from "../shared/bot/save-receipt.ts";
import { botFunctionFetch } from "../shared/bot/bot-functions.ts";
import { createWriteTransport } from "../shared/bot/write-transport.ts";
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
import { supabaseSecretKey } from "../shared/supabase-keys.ts";

// The model that answers a turn, shared with every other chat channel. The
// fallback and the time limits live with it in shared/bot/chat-turn.ts.
const MODEL_NAME = BOT_CHAT_MODEL;
const SYSTEM_INSTRUCTION = buildBotSystemInstruction("Telegram");

// The attachment of the current message is read from the message itself
// (shared/bot/telegram-media.ts); a file id is only needed for an attachment
// an earlier message recorded.
const TELEGRAM_ANALYZE_EXPENSE_TOOL = {
  name: "analyze_expense",
  description:
    "Extract one or more transactions from text or a Telegram attachment (receipt image, audio, or file). Provide either text or media, not both: for the attachment of the current message pass only media { kind }; its caption is already in the conversation. For an attachment from an earlier message, also pass the file_id that message recorded.",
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
          file_id: { type: "STRING" },
        },
      },
    },
  },
};

function inferTelegramFileKind(filePath: string): "image" | "audio" | "file" {
  const lower = (filePath || "").toLowerCase();
  const extension = lower.includes(".") ? lower.split(".").pop() || "" : "";
  if (["jpg", "jpeg", "png", "gif", "webp", "bmp"].includes(extension)) {
    return "image";
  }
  if (["oga", "ogg", "mp3", "m4a", "wav", "aac"].includes(extension)) {
    return "audio";
  }
  return "file";
}

function guessTelegramContentType(filePath: string, kind: string): string {
  const lower = (filePath || "").toLowerCase();
  if (kind === "image") {
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".gif")) return "image/gif";
    return "image/jpeg";
  }
  if (kind === "audio") {
    if (lower.endsWith(".mp3")) return "audio/mpeg";
    if (lower.endsWith(".wav")) return "audio/wav";
    if (lower.endsWith(".m4a")) return "audio/mp4";
    return "audio/ogg";
  }
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".xlsx")) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".txt")) return "text/plain";
  return "application/octet-stream";
}

const PROCESSING_ACK_MESSAGES = [
  "I’m looking into that for you now.",
  "One moment while I process your request.",
  "I am gathering the information you requested.",
  "Just a moment while I review those details.",
  "Processing your inquiry. Stand by, please.",
  "I’m working on a response for you.",
  "Checking my records for the most accurate information.",
  "I’m analyzing your request now.",
  "One second while I pull up that information.",
  "I am currently formulating your answer.",
  "Retrieving the requested data. One moment.",
  "I'm reviewing the specifics of your message.",
  "Stand by while I finalize your request.",
  "I am cross-referencing that for you now.",
  "Just a moment while I prepare the details.",
  "I’m prioritizing your request. Please wait.",
  "Searching for the most relevant information.",
  "I will have an answer for you in just a moment.",
  "Thank you for your patience; I'm looking into this.",
  "I am currently processing your input.",
  "Just a quick second while I verify those details.",
  "Reviewing your request to ensure accuracy.",
  "I’m pulling together the information you need.",
  "One moment while I sync with the database.",
  "Briefly reviewing your input now.",
  "I am preparing a detailed response for you.",
  "Just a moment while I look into that.",
  "Processing... I'll be with you in a second.",
  "Checking the available data to assist you.",
  "I am currently working on your request.",
];
const PROCESSING_ACK_DELAY_MS = 3000;
const IDEMPOTENCY_TTL_MINUTES = 60;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const TYPING_ACTION_INTERVAL_MS = 4000;

type TelegramUpdate = {
  update_id?: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};

type TelegramInlineKeyboardButton = {
  text: string;
  url?: string;
  callback_data?: string;
};

type TelegramInlineKeyboardMarkup = {
  inline_keyboard: TelegramInlineKeyboardButton[][];
};

type TelegramChoiceOption = {
  index: number;
  label: string;
};

type TelegramCallbackQuery = {
  id: string;
  data?: string;
  message?: TelegramMessage;
  from?: { id?: number; language_code?: string };
};

type TelegramMessage = {
  message_id?: number;
  text?: string;
  caption?: string;
  chat?: { id?: number; type?: string };
  from?: { id?: number; language_code?: string };
  photo?: Array<{ file_id: string; file_size?: number }>;
  document?: {
    file_id: string;
    file_name?: string;
    mime_type?: string;
    file_size?: number;
  };
  voice?: { file_id: string; mime_type?: string; file_size?: number };
  audio?: { file_id: string; mime_type?: string; file_size?: number };
};

function pickProcessingMessage(seed?: string | null) {
  if (!PROCESSING_ACK_MESSAGES.length) {
    return "Processing your request now. ⏳";
  }
  if (!seed) {
    const idx = Math.floor(Math.random() * PROCESSING_ACK_MESSAGES.length);
    return PROCESSING_ACK_MESSAGES[idx];
  }
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash << 5) - hash + seed.charCodeAt(i);
    hash |= 0;
  }
  const idx = Math.abs(hash) % PROCESSING_ACK_MESSAGES.length;
  return PROCESSING_ACK_MESSAGES[idx];
}


async function sendTelegramMessage(
  token: string,
  chatId: number,
  text: string,
  replyMarkup?: TelegramInlineKeyboardMarkup,
) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      reply_markup: replyMarkup,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[telegram-ai-bot] sendMessage http error", {
      chatId,
      status: res.status,
      body,
    });
    return false;
  }

  const payload = await res.json().catch(() => null);
  // Telegram can reply HTTP 200 with { ok: false }, so check API payload too.
  if (!payload?.ok) {
    console.error("[telegram-ai-bot] sendMessage api error", {
      chatId,
      payload,
    });
    return false;
  }

  return true;
}

async function sendTelegramPhoto(
  token: string,
  chatId: number,
  photoUrl: string,
  caption?: string,
  replyMarkup?: TelegramInlineKeyboardMarkup,
) {
  const url = `https://api.telegram.org/bot${token}/sendPhoto`;
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    photo: photoUrl,
  };
  const cleanedCaption = (caption || "").trim();
  if (cleanedCaption) payload.caption = cleanedCaption;
  if (replyMarkup) payload.reply_markup = replyMarkup;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[telegram-ai-bot] sendPhoto http error", {
      chatId,
      status: res.status,
      photoUrl,
      body,
    });
    return false;
  }

  const apiPayload = await res.json().catch(() => null);
  // sendPhoto can also fail at Telegram API level with HTTP 200.
  if (!apiPayload?.ok) {
    console.error("[telegram-ai-bot] sendPhoto api error", {
      chatId,
      photoUrl,
      payload: apiPayload,
    });
    return false;
  }

  return true;
}

async function sendTelegramChatAction(
  token: string,
  chatId: number,
  action: "typing" | "upload_photo" = "typing",
) {
  try {
    const url = `https://api.telegram.org/bot${token}/sendChatAction`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        action,
      }),
    });
    return res.ok;
  } catch (error) {
    console.error("[telegram-ai-bot] Failed to send chat action:", error);
    return false;
  }
}

function startTelegramTypingHeartbeat(token: string, chatId: number) {
  let active = true;

  const sendTyping = async () => {
    if (!active) return;
    try {
      await sendTelegramChatAction(token, chatId, "typing");
    } catch {
      // ignored intentionally; typing indicators are best-effort
    }
  };

  void sendTyping();
  const intervalId = setInterval(() => {
    void sendTyping();
  }, TYPING_ACTION_INTERVAL_MS);

  return () => {
    active = false;
    clearInterval(intervalId);
  };
}

async function answerTelegramCallbackQuery(
  token: string,
  callbackQueryId: string,
) {
  const url = `https://api.telegram.org/bot${token}/answerCallbackQuery`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackQueryId }),
  });
  return res.ok;
}

/** A Telegram file within the size limit, or a classified failure. */
async function fetchTelegramFile(
  token: string,
  fileId: string,
): Promise<{ filePath: string; bytes: Uint8Array } | BotToolError> {
  const fileMeta = await fetchTelegramFileInfo(token, fileId);
  if ("error" in fileMeta) return fileMeta;
  const tooLarge = () =>
    toolRefusal("ATTACHMENT_TOO_LARGE", TELEGRAM_ATTACHMENT_TOO_LARGE_MESSAGE);
  if ((fileMeta.fileSize ?? 0) > MAX_MEDIA_BYTES) return tooLarge();
  const bytes = await downloadTelegramFileBytes(token, fileMeta.filePath);
  if (isMediaFetchError(bytes)) return bytes;
  return bytes.byteLength > MAX_MEDIA_BYTES
    ? tooLarge()
    : { filePath: fileMeta.filePath, bytes };
}

function normalizeText(input?: string | null) {
  return (input || "").trim();
}

function resolvePublicBaseUrl() {
  const explicitBaseUrl =
    Deno.env.get("TELEGRAM_VERIFICATION_BASE_URL") ||
    Deno.env.get("WEB_APP_URL") ||
    Deno.env.get("PUBLIC_APP_URL") ||
    Deno.env.get("NEXT_PUBLIC_APP_URL") ||
    Deno.env.get("SITE_URL");

  if (explicitBaseUrl && /^https?:\/\//i.test(explicitBaseUrl.trim())) {
    return explicitBaseUrl.trim().replace(/\/$/, "");
  }

  const allowedOrigins = (Deno.env.get("ALLOWED_ORIGINS") || "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^https?:\/\//i.test(value));

  if (allowedOrigins.length > 0) {
    return allowedOrigins[0].replace(/\/$/, "");
  }

  return "https://moneko.io";
}

function isStartVerification(text: string) {
  return normalizeText(text).toLowerCase() === "start verification";
}

function extractNumberedOptions(text: string): TelegramChoiceOption[] {
  const options: TelegramChoiceOption[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    const match = line.match(/^(\d{1,2})[.)]\s+(.+)$/);
    if (!match) continue;
    const index = Number(match[1]);
    const label = match[2].trim();
    if (!Number.isFinite(index) || index <= 0 || !label) continue;
    options.push({ index, label });
    if (options.length >= 8) break;
  }
  return options;
}

function buildChoiceKeyboard(
  text: string,
): TelegramInlineKeyboardMarkup | undefined {
  const options = extractNumberedOptions(text);
  if (!options.length) return undefined;
  return {
    inline_keyboard: options.map((option) => [
      {
        text: `${option.index}. ${option.label}`.slice(0, 64),
        callback_data: `pick_option:${option.index}`,
      },
    ]),
  };
}

function resolveTextFromCallbackChoice(
  callbackData: string,
  sourceText: string,
): string | null {
  if (!callbackData.startsWith("pick_option:")) return null;
  const index = Number(callbackData.split(":")[1]);
  if (!Number.isFinite(index)) return null;
  const options = extractNumberedOptions(sourceText);
  const option = options.find((item) => item.index === index);
  if (!option) return null;
  return `${option.index}. ${option.label}`;
}

Deno.serve(withEdgeErrorReporting("telegram-ai-bot", async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
  const TELEGRAM_WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET")!;
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SUPABASE_SERVICE_ROLE_KEY = supabaseSecretKey()!;
  const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY")!;
  const internalFunctionKey = resolveInternalFunctionKey();
  let vertexConfig: ReturnType<typeof getVertexAiConfigFromEnv>;

  const missingEnv: string[] = [];
  if (!TELEGRAM_BOT_TOKEN) missingEnv.push("TELEGRAM_BOT_TOKEN");
  if (!TELEGRAM_WEBHOOK_SECRET) missingEnv.push("TELEGRAM_WEBHOOK_SECRET");
  if (!SUPABASE_URL) missingEnv.push("SUPABASE_URL");
  if (!SUPABASE_SERVICE_ROLE_KEY) missingEnv.push("SUPABASE_SECRET_KEYS");

  if (missingEnv.length) {
    console.error(
      `[telegram-ai-bot] Missing required environment variables: ${missingEnv.join(
        ", ",
      )}`,
    );
    await reportBotBackendError({
      functionName: "telegram-ai-bot",
      phase: "missing_environment",
      error: new Error("Missing required environment variables"),
      context: {
        missingEnv,
        hasTelegramBotToken: !!TELEGRAM_BOT_TOKEN,
        hasWebhookSecret: !!TELEGRAM_WEBHOOK_SECRET,
        hasSupabaseUrl: !!SUPABASE_URL,
        hasServiceRoleKey: !!SUPABASE_SERVICE_ROLE_KEY,
      },
    });
    return jsonResponse({ error: "Server configuration error" }, 500);
  }

  try {
    vertexConfig = getVertexAiConfigFromEnv();
    // The sign-in token is fetched while the turn's context loads.
    prewarmVertexAccessToken(vertexConfig);
  } catch (error) {
    console.error("[telegram-ai-bot] Vertex AI config error", error);
    await reportBotBackendError({
      functionName: "telegram-ai-bot",
      phase: "vertex_config",
      error,
    });
    return jsonResponse({ error: "Server configuration error" }, 500);
  }

  if (!internalFunctionKey) {
    console.warn(
      "[telegram-ai-bot] INTERNAL_FUNCTION_KEY not configured; internal tool calls will fail",
    );
    await reportBotBackendError({
      functionName: "telegram-ai-bot",
      phase: "missing_internal_function_key",
      error: new Error("INTERNAL_FUNCTION_KEY not configured"),
    });
  }

  const secretHeader =
    req.headers.get("X-Telegram-Bot-Api-Secret-Token") ||
    req.headers.get("x-telegram-bot-api-secret-token");
  if (secretHeader !== TELEGRAM_WEBHOOK_SECRET) {
    return jsonResponse({ ok: true });
  }

  let update: TelegramUpdate | null = null;
  try {
    update = (await req.json()) as TelegramUpdate;
  } catch {
    return jsonResponse({ ok: true });
  }

  const callbackQuery = update?.callback_query;
  const message = update?.message ?? callbackQuery?.message;
  const callbackData = normalizeText(callbackQuery?.data || "");
  const chatId = message?.chat?.id;
  const messageId = message?.message_id ?? update?.update_id;
  if (!chatId || !messageId) {
    return jsonResponse({ ok: true });
  }

  const traceId = `${chatId}:${messageId}:${Date.now()}`;

  if (callbackQuery?.id) {
    // Only ends the button's spinner, so nothing waits for it.
    runBackgroundTask(
      answerTelegramCallbackQuery(TELEGRAM_BOT_TOKEN, callbackQuery.id).catch(
        () => {},
      ),
    );
  }

  // Watches the requests each tool call sends, so a change that got no
  // definite answer is reported as unknown, never as failed.
  const writeTransport = createWriteTransport(botFunctionFetch);
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: writeTransport.fetch },
  });
  const idempotencyKey = callbackQuery?.id
    ? `telegram:${chatId}:callback:${callbackQuery.id}`
    : `telegram:${chatId}:${messageId}`;
  const processingAckMessage = pickProcessingMessage();
  // Start before the reservation RPC so database latency never hides activity.
  const stopTypingHeartbeat = startTelegramTypingHeartbeat(
    TELEGRAM_BOT_TOKEN,
    chatId,
  );

  // Read while the message is claimed. A repeated message, which is not run,
  // leaves it unused.
  const contextRead = startBotRead(
    Promise.resolve(
      supabase
        .rpc("get_telegram_context", { p_telegram_chat_id: String(chatId) })
        .maybeSingle(),
    ),
  );
  let reserve: Awaited<ReturnType<typeof reserveIdempotency>>;
  try {
    reserve = await reserveIdempotency(
      supabase,
      idempotencyKey,
      processingAckMessage,
      IDEMPOTENCY_TTL_MINUTES,
    );
  } catch (error) {
    stopTypingHeartbeat();
    throw error;
  }
  if (reserve.status === "unavailable") {
    // The message could not be claimed, so nothing is run. A non-2xx answer
    // makes Telegram deliver the update again.
    stopTypingHeartbeat();
    return jsonResponse({ ok: false, error: "temporarily unavailable" }, 503);
  }
  if (reserve.status === "duplicate") {
    stopTypingHeartbeat();
    const cached = reserve.result;
    // Only a reply that was actually produced is sent again. A failed turn's
    // record holds an internal marker, never text for the user.
    if (
      cached?.response_text &&
      (cached.status === "done" || cached.turn_completed === true)
    ) {
      console.log("[telegram-ai-bot] idempotency duplicate", {
        chatId,
        messageId,
        idempotencyKey,
      });
      const choiceKeyboard = buildChoiceKeyboard(cached.response_text);
      if (cached.media_url) {
        await sendTelegramChatAction(
          TELEGRAM_BOT_TOKEN,
          chatId,
          "upload_photo",
        );
        const sentPhoto = await sendTelegramPhoto(
          TELEGRAM_BOT_TOKEN,
          chatId,
          cached.media_url,
          truncateTextByCodePoints(cached.response_text, 900),
          choiceKeyboard,
        );
        if (!sentPhoto) {
          // Keep duplicate replays resilient: if photo delivery fails, still return
          // the answer with a direct chart link so users are never left with silence.
          const fallbackText = [cached.response_text, cached.media_url]
            .filter((part) => typeof part === "string" && part.trim())
            .join("\n\n");
          await sendTelegramMessage(
            TELEGRAM_BOT_TOKEN,
            chatId,
            truncateTextByCodePoints(fallbackText, 3500),
            choiceKeyboard,
          );
        }
      } else {
        await sendTelegramMessage(
          TELEGRAM_BOT_TOKEN,
          chatId,
          cached.response_text,
          choiceKeyboard,
        );
      }
    } else if (cached?.status === "processing") {
      await sendTelegramChatAction(TELEGRAM_BOT_TOKEN, chatId, "typing");
    }
    return jsonResponse({ ok: true });
  }

  runBackgroundTask(
    (async () => {
      const debugNotes: string[] = [];
      let telegramResponseSent = false;
      // The current turn's ledger, visible to the error path so it never
      // reports a failure for a change that was stored.
      let interruptedLedger: BotTurnLedger | null = null;
      let replyLanguage = "en";
      // Already reported where it happened.
      let contextFailure: Error | null = null;
      try {
        // A chat that was never linked has no row: that is the unverified
        // path below, not an error.
        const { data: contextDataRaw, error: contextError } =
          await contextRead;
        const contextData: any = contextDataRaw as any;

        const contact = contextData
          ? {
              id: contextData.contact_id,
              user_id: contextData.user_id,
              verified: contextData.verified,
              preferred_currency: contextData.preferred_currency,
              preferred_language: contextData.preferred_language,
              preferred_timezone: contextData.preferred_timezone,
            }
          : null;

        replyLanguage = resolvePreferredReplyLanguage(
          contact?.preferred_language,
          contact?.preferred_currency,
        );
        // Before an account is linked there is no stored preference, so
        // notices follow the language of the sender's Telegram client.
        const noticeLanguage = contact
          ? replyLanguage
          : callbackQuery?.from?.language_code ||
            message?.from?.language_code ||
            replyLanguage;

        if (contextError) {
          debugNotes.push(`context error: ${formatInvokeError(contextError)}`);
          await reportBotBackendError({
            functionName: "telegram-ai-bot",
            phase: "context_lookup",
            error: contextError,
            traceId,
          });
          // Whether this chat is linked is unknown: a linked user must not be
          // told to verify. The turn ends as failed instead.
          replyLanguage = noticeLanguage;
          contextFailure = new Error("Telegram context lookup failed");
          throw contextFailure;
        }

        const originalMessageText = normalizeText(
          message?.text || message?.caption || "",
        );
        const callbackChoiceText = resolveTextFromCallbackChoice(
          callbackData,
          normalizeText(message?.text),
        );
        const incomingText =
          callbackData === "start_verification"
            ? "start verification"
            : callbackChoiceText ||
              (callbackData.startsWith("pick_option:")
                ? callbackData.replace("pick_option:", "").trim()
                : originalMessageText);

        console.log("[telegram-ai-bot] incoming", {
          traceId,
          chatId,
          messageId,
          idempotencyKey,
          isCallback: !!callbackQuery?.id,
          textLength: incomingText.length,
        });

        if (incomingText && isStartVerification(incomingText)) {
          const code = Math.floor(100000 + Math.random() * 900000).toString();
          const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

          const { error: clearVerificationError } = await supabase
            .from("whatsapp_verifications")
            .delete()
            .eq("channel", "telegram")
            .eq("subject", `telegram:${chatId}`)
            .eq("verified", false);
          if (clearVerificationError) throw clearVerificationError;

          const { error: createVerificationError } = await supabase
            .from("whatsapp_verifications")
            .insert({
              channel: "telegram",
              subject: `telegram:${chatId}`,
              phone_e164: null,
              verification_code: code,
              expires_at: expiresAt.toISOString(),
            });
          if (createVerificationError) throw createVerificationError;

          const baseUrl = resolvePublicBaseUrl();
          const verificationUrl = buildTelegramVerificationUrl(baseUrl, code);
          const msg = botMessage("verificationMessage", noticeLanguage, code);
          const sentVerification = await sendTelegramMessage(
            TELEGRAM_BOT_TOKEN,
            chatId,
            msg,
            {
              inline_keyboard: [
                [
                  {
                    text: botMessage("verifyButton", noticeLanguage),
                    url: verificationUrl,
                  },
                ],
              ],
            },
          );
          if (!sentVerification) {
            throw new Error("Failed to deliver Telegram verification message");
          }
          telegramResponseSent = true;
          await updateIdempotency(supabase, idempotencyKey, {
            status: "done",
            response_text: msg,
          });
          return;
        }

        if (!contact || !contact.verified || !contact.user_id) {
          const prompt = botMessage("accountNotVerified", noticeLanguage);
          const sentVerificationPrompt = await sendTelegramMessage(
            TELEGRAM_BOT_TOKEN,
            chatId,
            prompt,
            {
              inline_keyboard: [
                [
                  {
                    text: botMessage("startVerificationButton", noticeLanguage),
                    callback_data: "start_verification",
                  },
                ],
              ],
            },
          );
          if (!sentVerificationPrompt) {
            throw new Error("Failed to deliver Telegram verification prompt");
          }
          telegramResponseSent = true;
          await updateIdempotency(supabase, idempotencyKey, {
            status: "done",
            response_text: prompt,
          });
          return;
        }
        // The bound user of the chat whose webhook secret was verified.
        recordEdgeErrorAffectedUser(contact.user_id);

        let subscription = contextData
          ? {
              plan: contextData.subscription_plan,
              status: contextData.subscription_status,
              currentPeriodEnd:
                contextData.subscription_current_period_end ?? null,
            }
          : null;

        const chatHouseholds = contextData?.households || [];
        const spaceMap = new Map<
          string,
          { id: string; name: string; isPortfolio: boolean }
        >();
        for (const h of chatHouseholds as any[]) {
          if (!h) continue;
          const id = String((h as any).household_id || "");
          const name = String((h as any).name || "");
          const isPortfolio = (h as any).is_portfolio === true;
          if (id) {
            const value = { id, name, isPortfolio };
            spaceMap.set(id, value);
          }
          if (name) spaceMap.set(name.toLowerCase(), { id, name, isPortfolio });
        }

        const userIdForSubscription = String(contact.user_id || "");
        // Everything the turn reads from what the context lookup returned
        // starts here and is awaited where it is used, so these reads overlap
        // the entitlement check and each other instead of running in a row.
        const preferredSpaceRead = startBotRead(
          loadBotPreferredSpaceId({
            supabase,
            userId: userIdForSubscription,
            contactId: contact.id as string,
            spaceMap,
          }),
        );
        const earlySessionId = contextData?.chat_session_id
          ? String(contextData.chat_session_id)
          : "";
        const earlyReads = userIdForSubscription
          ? {
            aiChoice: startBotRead(
              readAiProcessingChoice(supabase, userIdForSubscription),
            ),
            currency: startBotRead(
              loadUserCurrency({
                supabase,
                userId: userIdForSubscription,
                fallbackCurrency: normalizePreferredCurrency(
                  contact.preferred_currency,
                ),
                onError: (error) =>
                  debugNotes.push(
                    `preferred currency refresh error: ${
                      formatInvokeError(error)
                    }`,
                  ),
              }),
            ),
            categories: startBotRead(
              loadBotCategoryContext({
                supabase,
                userId: userIdForSubscription,
              }),
            ),
            sessionState: earlySessionId
              ? startBotRead(
                loadSessionState(supabase, earlySessionId, debugNotes),
              )
              : null,
            history: earlySessionId
              ? startBotRead(
                loadGeminiChatHistory({ supabase, sessionId: earlySessionId }),
              )
              : null,
          }
          : null;
        if (userIdForSubscription) {
          const { data: liveSubscription, error: liveSubscriptionError } =
            await supabase
              .from("subscriptions")
              .select("plan, status, current_period_end")
              .eq("user_id", userIdForSubscription)
              .order("updated_at", { ascending: false })
              .order("created_at", { ascending: false })
              .limit(1)
              .maybeSingle();

          if (liveSubscriptionError) {
            debugNotes.push(
              `subscription lookup error: ${formatInvokeError(
                liveSubscriptionError,
              )}`,
            );
            await reportBotBackendError({
              functionName: "telegram-ai-bot",
              phase: "subscription_lookup",
              error: liveSubscriptionError,
              traceId,
            });
          } else if (liveSubscription) {
            subscription = {
              plan: liveSubscription.plan,
              status: liveSubscription.status,
              currentPeriodEnd: liveSubscription.current_period_end,
            };
          }
        }

        if (!hasPlusEntitlement(subscription)) {
          const nonSubscriberMessage = botMessage(
            "subscriptionRequired",
            noticeLanguage,
            "Telegram",
            PRICING_URL,
          );
          const sentSubscriptionRequired = await sendTelegramMessage(
            TELEGRAM_BOT_TOKEN,
            chatId,
            nonSubscriberMessage,
            {
              inline_keyboard: [
                [
                  {
                    text: botMessage("viewPricingButton", noticeLanguage),
                    url: PRICING_URL,
                  },
                ],
              ],
            },
          );
          if (!sentSubscriptionRequired) {
            throw new Error("Failed to deliver Telegram subscription prompt");
          }
          telegramResponseSent = true;
          await updateIdempotency(supabase, idempotencyKey, {
            status: "done",
            response_text: nonSubscriberMessage,
          });
          return;
        }

        const userId = contact.user_id as string;
        if ((await earlyReads?.aiChoice) === false) {
          const aiOffMessage = botMessage("aiProcessingOff", noticeLanguage);
          if (
            !(await sendTelegramMessage(
              TELEGRAM_BOT_TOKEN,
              chatId,
              aiOffMessage,
            ))
          ) {
            throw new Error("Failed to deliver the Telegram AI notice");
          }
          telegramResponseSent = true;
          await updateIdempotency(supabase, idempotencyKey, {
            status: "done",
            response_text: aiOffMessage,
          });
          return;
        }
        const userLang = resolvePreferredReplyLanguage(
          contact.preferred_language,
          contact.preferred_currency,
        );
        const userLangLabel = getReplyLanguagePromptLabel(userLang);
        const userTimezone = contact.preferred_timezone || "UTC";

        // The context lookup answers USD when none is saved, so only this read
        // tells a saved currency from the default.
        const { currency: userCurrency, isFallback: userCurrencyIsFallback } =
          await (earlyReads?.currency ??
          loadUserCurrency({
            supabase,
            userId,
            fallbackCurrency: contact.preferred_currency,
            onError: (error) =>
              debugNotes.push(
                `preferred currency refresh error: ${formatInvokeError(error)}`,
              ),
          }));

        const categoryContext = await (earlyReads?.categories ??
          loadBotCategoryContext({ supabase, userId }));
        const preferredSpaceId = await preferredSpaceRead;

        const sessionIdValue = `telegram:${chatId}`;
        let session = contextData?.chat_session_id
          ? { id: contextData.chat_session_id }
          : null;

        if (!session) {
          const { data: newSession, error: sessionError } = await supabase
            .from("chat_sessions")
            .insert({
              user_id: userId,
              session_id: sessionIdValue,
              model: MODEL_NAME,
              channel: "telegram",
            })
            .select()
            .single();
          if (sessionError || !newSession) {
            console.error("Failed to create chat session:", sessionError);
            await reportBotBackendError({
              functionName: "telegram-ai-bot",
              phase: "session_create",
              error: sessionError || new Error("Chat session was not returned"),
              traceId,
            });
            const sentSessionFailure = await sendTelegramMessage(
              TELEGRAM_BOT_TOKEN,
              chatId,
              botMessage("sessionInitFailed", noticeLanguage),
            );
            if (!sentSessionFailure) {
              throw new Error("Failed to deliver Telegram session error");
            }
            telegramResponseSent = true;
            await updateIdempotency(supabase, idempotencyKey, {
              status: "failed",
              response_text: "session_failed",
            });
            return;
          }
          session = { id: newSession.id };
        }

        const sessionId = session?.id;
        if (!sessionId) {
          await updateIdempotency(supabase, idempotencyKey, {
            status: "failed",
            response_text: "session_missing",
          });
          return;
        }

        // Already under way when the session existed before this turn; a
        // session created just now is read here.
        const sessionReadsStarted = sessionId === earlySessionId;
        const historyRead =
          (sessionReadsStarted ? earlyReads?.history : null) ??
            startBotRead(loadGeminiChatHistory({ supabase, sessionId }));
        const sessionState = await (
          (sessionReadsStarted ? earlyReads?.sessionState : null) ??
            loadSessionState(supabase, sessionId, debugNotes)
        );

        let userMessageContent = incomingText;

        // Only the user's own message carries an attachment: a button tap
        // arrives with the bot's message, whose photo is not the user's.
        const userAttachmentMessage = update?.message;
        const photo = userAttachmentMessage?.photo?.[
          userAttachmentMessage.photo.length - 1
        ];
        const doc = userAttachmentMessage?.document;
        const voice = userAttachmentMessage?.voice ||
          userAttachmentMessage?.audio;

        if (photo?.file_id) {
          const captionNote = message?.caption
            ? ` Caption: "${message.caption}".`
            : "";
          userMessageContent = `[User sent an image receipt.${captionNote} If you need to extract transactions, call analyze_expense with media { kind: "image" }. Recorded as ${telegramFileReference(photo.file_id)}.]`;
        } else if (voice?.file_id) {
          const captionNote = message?.caption
            ? ` Caption: "${message.caption}".`
            : "";
          userMessageContent = `[User sent an audio message.${captionNote} If you need to extract transactions, call analyze_expense with media { kind: "audio" }. Recorded as ${telegramFileReference(voice.file_id)}.]`;
        } else if (doc?.file_id) {
          const captionNote = message?.caption
            ? ` Caption: "${message.caption}".`
            : "";
          const nameNote = doc.file_name ? ` Name: "${doc.file_name}".` : "";
          const mimeNote = doc.mime_type ? ` Mime: "${doc.mime_type}".` : "";
          userMessageContent = `[User sent a file attachment.${nameNote}${mimeNote}${captionNote} If you need to extract transactions, call analyze_expense with media { kind: "file" }. Recorded as ${telegramFileReference(doc.file_id)}.]`;
        }

        const rawHistory = await historyRead;

        const telegramSystemInstruction = buildBotTurnSystemInstruction(
          SYSTEM_INSTRUCTION,
          {
            timezone: userTimezone,
            currency: userCurrency,
            spacesText: describeBotSpacesForPrompt(chatHouseholds as any[]),
            categoryGuide: categoryContext.categoryGuideForUser,
            language: userLang,
            languageLabel: userLangLabel,
          },
        );
        const tools = buildBotTurnTools(TELEGRAM_ANALYZE_EXPENSE_TOOL);
        if (REQUIRED_TELEGRAM_TOOL_NAMES.length > tools.length) {
          debugNotes.push("telegram tool set is below parity baseline");
        }

        // Reads the Telegram file an analyze_expense call refers to: the
        // current message's attachment, or one the history recorded.
        const currentAttachment = currentTelegramAttachment(
          userAttachmentMessage,
        );
        // Nearly every attachment is analyzed, so it is fetched while the
        // model decides. One that could not be fetched is tried again then.
        const currentFile = currentAttachment &&
            (currentAttachment.fileSize ?? 0) <= MAX_MEDIA_BYTES
          ? startBotRead(
            fetchTelegramFile(TELEGRAM_BOT_TOKEN, currentAttachment.fileId),
          )
          : null;
        const loadTelegramMedia = async (
          args: Record<string, any>,
        ): Promise<BotTurnMedia | BotToolError | null> => {
          const attachment = resolveTelegramAttachment({
            args,
            current: currentAttachment,
            history: rawHistory,
            maxBytes: MAX_MEDIA_BYTES,
          });
          if (!attachment || "error" in attachment) return attachment;
          const early = attachment === currentAttachment
            ? await currentFile?.catch(() => null)
            : null;
          const file = early && !("error" in early)
            ? early
            : await fetchTelegramFile(TELEGRAM_BOT_TOKEN, attachment.fileId);
          if ("error" in file) return file;
          const { filePath, bytes: buf } = file;
          const kind = attachment.kind ?? inferTelegramFileKind(filePath);
          return {
            kind,
            data: uint8ToBase64(buf),
            bytes: buf,
            contentType: guessTelegramContentType(filePath, kind),
            filename: filePath.split("/").pop() || "attachment",
          };
        };

        const {
          text: cleanedText,
          mediaUrl,
          groundingRecord,
          sessionSaved,
        } = await runBotTurn({
          logPrefix: "telegram-ai-bot",
          traceId,
          supabase,
          writeTransport,
          vertexConfig,
          internalFunctionKey,
          geminiApiKey: GEMINI_API_KEY,
          userId,
          contactId: contact.id as string,
          sessionId,
          operationKeyBase: idempotencyKey,
          userCurrency,
          userCurrencyIsFallback,
          userTimezone,
          userLang: replyLanguage,
          userLangLabel,
          spaceMap,
          preferredSpaceId,
          sessionState,
          categories: categoryContext,
          systemInstruction: telegramSystemInstruction,
          history: rawHistory as any,
          tools,
          userMessageContent,
          userMessage: incomingText,
          hasAttachment: !!(
            message?.photo ||
            message?.document ||
            message?.audio ||
            message?.voice
          ),
          loadMedia: loadTelegramMedia,
          debugEnabled: false,
          debugNotes,
          onLedger: (ledger) => {
            interruptedLedger = ledger;
          },
        });

        // The turn is written to the conversation history while the reply is
        // on its way, so the user does not wait for two inserts. Both rows are
        // stored, in order, before the turn is marked done below. The user
        // message is stored only now, after the model flow, so the history
        // sent to the model never echoes it.
        const turnPersisted = startBotRead((async () => {
          await insertChatMessage(
            supabase,
            sessionId,
            "user",
            userMessageContent,
            debugNotes,
            false,
          );
          // The assistant row keeps a text-free record of what the tools did,
          // so any later question about this reply can be answered from
          // evidence.
          await insertChatMessage(
            supabase,
            sessionId,
            "assistant",
            cleanedText,
            debugNotes,
            false,
            { grounding: groundingRecord.metadata },
          );
        })());

        const choiceKeyboard = buildChoiceKeyboard(cleanedText);
        console.log("[telegram-ai-bot] final", {
          traceId,
          textLen: cleanedText?.length || 0,
          usedChoiceKeyboard: !!choiceKeyboard,
          hasMedia: !!mediaUrl,
        });

        const caption = truncateTextByCodePoints(cleanedText, 900);
        if (mediaUrl) {
          await sendTelegramChatAction(
            TELEGRAM_BOT_TOKEN,
            chatId,
            "upload_photo",
          );
          const sentPhoto = await sendTelegramPhoto(
            TELEGRAM_BOT_TOKEN,
            chatId,
            mediaUrl,
            caption,
            choiceKeyboard,
          );
          if (!sentPhoto) {
            const fallbackText = [cleanedText, mediaUrl]
              .filter((part) => typeof part === "string" && part.trim())
              .join("\n\n");
            const sentFallback = await sendTelegramMessage(
              TELEGRAM_BOT_TOKEN,
              chatId,
              truncateTextByCodePoints(fallbackText, 3500),
              choiceKeyboard,
            );
            if (!sentFallback) {
              throw new Error("Failed to deliver Telegram chart response");
            }
          }
          telegramResponseSent = true;
        } else {
          const sentMessage = await sendTelegramMessage(
            TELEGRAM_BOT_TOKEN,
            chatId,
            cleanedText,
            choiceKeyboard,
          );
          if (!sentMessage) {
            throw new Error("Failed to deliver Telegram response");
          }
          telegramResponseSent = true;
        }

        await turnPersisted;
        await sessionSaved;
        await updateIdempotency(supabase, idempotencyKey, {
          status: "done",
          response_text: cleanedText,
          media_url: mediaUrl || undefined,
        });
      } catch (error) {
        console.error("[telegram-ai-bot] Handler error:", error);
        if (error !== contextFailure) {
          await reportBotBackendError({
            functionName: "telegram-ai-bot",
            phase: "process_message",
            error,
            traceId,
          });
        }
        if (!telegramResponseSent) {
          try {
            await sendTelegramMessage(
              TELEGRAM_BOT_TOKEN,
              chatId,
              buildInterruptedTurnText(
                interruptedLedger,
                replyLanguage,
                buildProcessingFailureMessage(replyLanguage),
              ),
            );
            telegramResponseSent = true;
          } catch (sendError) {
            console.error(
              "[telegram-ai-bot] Failed to send fallback Telegram message:",
              sendError,
            );
          }
        }
        await updateIdempotency(supabase, idempotencyKey, {
          status: "failed",
          response_text: "processing_failed",
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        stopTypingHeartbeat();
      }
    })(),
  );

  return jsonResponse({ ok: true });
}));
