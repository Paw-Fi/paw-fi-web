import {
  botPreRequestDelayMs,
  sendGeminiMessageWithRetry,
} from "../gemini-retry.ts";
import { createVertexBotChatSession } from "../vertex-ai-chat.ts";
import {
  BOT_CHAT_MODEL,
  BOT_CHAT_TIMEOUT_MS,
  BOT_FALLBACK_MODEL,
  BOT_FALLBACK_TIMEOUT_MS,
} from "./bot-models.ts";
import { cloneBotToolDeclarations } from "./tool-definitions.ts";

type BotChatSessionOptions = Parameters<typeof createVertexBotChatSession>[0];

/** One user turn's conversation with the chat model. */
export type BotChatTurn = {
  /** The session answering now: the fallback model's once it has taken over. */
  readonly chat: ReturnType<typeof createVertexBotChatSession>;
  /** Sends the user's message or the tool results and returns the model's answer. */
  send(message: unknown): Promise<any>;
};

/**
 * Starts the model conversation for one bot turn. Every channel (Telegram,
 * WhatsApp, in-app chat) talks to the model through this, so they share one
 * policy: the fast model answers within a short time limit, and the fallback
 * model takes over at once, with the conversation so far, when the fast model
 * fails or does not answer in time. Once the fallback has taken over it
 * answers the rest of the turn.
 */
export function startBotChatTurn(options: {
  logPrefix: string;
  systemInstruction: string;
  history: BotChatSessionOptions["history"];
  tools: Parameters<typeof cloneBotToolDeclarations>[0];
  vertexConfig: BotChatSessionOptions["vertexConfig"];
}): BotChatTurn {
  const openSession = (
    modelName: string,
    history: BotChatSessionOptions["history"],
    timeoutMs: number,
  ) =>
    createVertexBotChatSession({
      structuredReplies: true,
      modelName,
      systemInstruction: options.systemInstruction,
      history,
      tools: [
        { function_declarations: cloneBotToolDeclarations(options.tools) },
      ],
      timeoutMs,
      vertexConfig: options.vertexConfig,
    });

  let chat = openSession(BOT_CHAT_MODEL, options.history, BOT_CHAT_TIMEOUT_MS);
  return {
    get chat() {
      return chat;
    },
    send: (message) =>
      sendGeminiMessageWithRetry(chat, message, {
        preRequestDelayMs: botPreRequestDelayMs(),
        maxRetries: 1,
        logPrefix: options.logPrefix,
        fallbackModelName: BOT_FALLBACK_MODEL,
        fallbackChatFactory: (modelName, history) =>
          openSession(modelName, history, BOT_FALLBACK_TIMEOUT_MS),
        onChatSwitched: (session) => {
          chat = session as typeof chat;
        },
      }),
  };
}
