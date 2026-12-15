import { GEMINI_FALLBACK_MODEL, GEMINI_FAST_MODEL } from "../gemini-models.ts";

// The models every chat bot turn uses, on every channel (Telegram, WhatsApp,
// in-app chat). They are defined once so the channels cannot drift apart.

/** Answers every turn: the fast model. */
export const BOT_CHAT_MODEL: string = GEMINI_FAST_MODEL;
/**
 * Slower and more expensive: used only when the fast model fails or does not
 * answer in time, never as part of a normal turn.
 */
export const BOT_FALLBACK_MODEL: string = GEMINI_FALLBACK_MODEL;

/** The reply verifier tries the fast model first, then the fallback. */
export const BOT_REPLY_VERIFIER_MODELS: readonly string[] = [
  BOT_CHAT_MODEL,
  BOT_FALLBACK_MODEL,
];

/**
 * How long the fast model may take on one request before the fallback model
 * takes over. A normal answer arrives in a few seconds, and waiting a full
 * minute would leave the fallback no time to answer.
 */
export const BOT_CHAT_TIMEOUT_MS = 25_000;
/** How long the fallback model may take on one request. */
export const BOT_FALLBACK_TIMEOUT_MS = 30_000;

/**
 * Thinking effort per bot model, set explicitly so a change in a model's own
 * default cannot slow the bots down: minimal on the fast model, low on the
 * fallback. Other models keep their default.
 */
export function botThinkingLevel(
  model: string,
): "MINIMAL" | "LOW" | undefined {
  if (model === BOT_CHAT_MODEL) return "MINIMAL";
  if (model === BOT_FALLBACK_MODEL) return "LOW";
  return undefined;
}
