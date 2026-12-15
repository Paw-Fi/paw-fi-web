/** The fast model every AI feature tries first. */
export const GEMINI_FAST_MODEL = "gemini-3.5-flash-lite";
/** Slower and more expensive: only used when the fast model fails. */
export const GEMINI_FALLBACK_MODEL = "gemini-3.8-flash";

export const GEMINI_MODEL_FALLBACKS = [
  GEMINI_FAST_MODEL,
  GEMINI_FALLBACK_MODEL,
] as const;

const GEMINI_MODEL_FALLBACK_SET = new Set<string>(GEMINI_MODEL_FALLBACKS);

export function resolveGeminiModelFallbacks(
  configured?: string | null,
): string[] {
  const models = configured
    ?.split(",")
    .map((value) => value.trim())
    .filter((value) => GEMINI_MODEL_FALLBACK_SET.has(value));
  return models?.length ? [...new Set(models)] : [...GEMINI_MODEL_FALLBACKS];
}
