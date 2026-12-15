interface GeminiRetryOptions {
  preRequestDelayMs?: number;
  maxRetries?: number;
  initialRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  jitterRatio?: number;
  logPrefix?: string;
  fallbackModelName?: string;
  fallbackChatFactory?: (
    modelName: string,
    history: any[],
  ) => { sendMessage: (content: unknown) => Promise<any> };
  onChatSwitched?: (
    chat: { sendMessage: (content: unknown) => Promise<any> },
    modelName: string,
  ) => void;
}

const DEFAULT_OPTIONS: Omit<
  Required<GeminiRetryOptions>,
  "fallbackModelName" | "fallbackChatFactory" | "onChatSwitched"
> = {
  preRequestDelayMs: 1200,
  maxRetries: 3,
  initialRetryDelayMs: 900,
  maxRetryDelayMs: 8000,
  jitterRatio: 0.25,
  logPrefix: "gemini",
};

/**
 * Pause before each bot model turn. The bots used to sleep 1.2 s before every
 * turn as a blanket guard against rate limits; a throttled call already
 * moves to the fallback model, which is retried with backoff, so there is no
 * pause by default. BOT_GEMINI_PRE_REQUEST_DELAY_MS (milliseconds, at most
 * 5000) restores one without a deploy.
 */
export function botPreRequestDelayMs(
  configured: string | undefined = Deno.env.get(
    "BOT_GEMINI_PRE_REQUEST_DELAY_MS",
  ),
): number {
  const value = Number((configured ?? "").trim() || "0");
  return Number.isFinite(value) ? Math.min(Math.max(Math.trunc(value), 0), 5000) : 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractStatusCode(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;

  const candidates: unknown[] = [
    (error as any).status,
    (error as any).statusCode,
    (error as any).code,
    (error as any)?.response?.status,
    (error as any)?.error?.code,
  ];

  for (const value of candidates) {
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      value >= 100 &&
      value <= 599
    ) {
      return Math.trunc(value);
    }
    if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
      const status = Number(value.trim());
      if (status >= 100 && status <= 599) return status;
    }
  }

  return null;
}

function normalizeErrorText(error: unknown): string {
  if (!error) return "";

  if (typeof error === "string") return error.toLowerCase();

  if (error instanceof Error) {
    return `${error.name} ${error.message}`.toLowerCase();
  }

  try {
    return JSON.stringify(error).toLowerCase();
  } catch {
    return String(error).toLowerCase();
  }
}

export function isRetryableGeminiError(error: unknown): boolean {
  const statusCode = extractStatusCode(error);
  if (statusCode != null) {
    if (statusCode === 408 || statusCode === 429) return true;
    if ([500, 502, 503, 504].includes(statusCode)) return true;
    return false;
  }

  const text = normalizeErrorText(error);
  if (!text) return false;

  const retryablePhrases = [
    "on demand",
    "try again later",
    "resource_exhausted",
    "quota",
    "rate limit",
    "temporarily unavailable",
    "unavailable",
    "overloaded",
    "deadline exceeded",
    "internal error",
    "service unavailable",
    "aborterror",
    "aborted",
    "signal has been aborted",
    "fetch failed",
    "failed to fetch",
    "network request failed",
    "error sending request",
    "connection reset",
    "connection closed",
    "econnreset",
    "timeout",
    "timed out",
  ];

  return retryablePhrases.some((phrase) => text.includes(phrase));
}

export async function sendGeminiMessageWithRetry(
  chat: { sendMessage: (content: unknown) => Promise<any> },
  content: unknown,
  options: GeminiRetryOptions = {},
): Promise<any> {
  const config = {
    ...DEFAULT_OPTIONS,
    ...options,
  };

  if (config.preRequestDelayMs > 0) {
    await sleep(config.preRequestDelayMs);
  }

  let activeChat = chat;
  let usedFallbackModel = false;

  let attempt = 0;
  for (;;) {
    try {
      return await activeChat.sendMessage(content);
    } catch (error) {
      // A caller that names a fallback model gets it at once, whatever the
      // failure was: waiting to retry a model that is throttled, timing out
      // or no longer served only delays the answer. Retries with backoff are
      // for the model that is left.
      const canFallback =
        !usedFallbackModel &&
        Boolean(config.fallbackModelName) &&
        Boolean(config.fallbackChatFactory);

      if (canFallback) {
        let history: any[] = [];
        if (typeof (activeChat as any)?.getHistory === "function") {
          try {
            const loaded = await (activeChat as any).getHistory();
            if (!Array.isArray(loaded)) {
              throw new Error("Gemini chat history is not an array");
            }
            history = loaded;
          } catch {
            throw error;
          }
        }
        console.warn(
          `[${config.logPrefix}] switching Gemini model fallback`,
          {
            from: "primary",
            to: config.fallbackModelName,
            statusCode: extractStatusCode(error),
            error:
              error instanceof Error
                ? `${error.name}: ${error.message}`
                : String(error),
          },
        );
        activeChat = config.fallbackChatFactory!(
          config.fallbackModelName!,
          history,
        );
        usedFallbackModel = true;
        if (typeof config.onChatSwitched === "function") {
          config.onChatSwitched(activeChat, config.fallbackModelName!);
        }
        continue;
      }

      const shouldRetry =
        attempt < config.maxRetries && isRetryableGeminiError(error);
      if (!shouldRetry) throw error;

      const backoffBase = Math.min(
        config.initialRetryDelayMs * 2 ** attempt,
        config.maxRetryDelayMs,
      );
      const jitter = Math.floor(
        backoffBase * config.jitterRatio * Math.random(),
      );
      const delayMs = backoffBase + jitter;

      console.warn(`[${config.logPrefix}] retrying Gemini call`, {
        attempt: attempt + 1,
        nextDelayMs: delayMs,
        statusCode: extractStatusCode(error),
        error:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : String(error),
      });

      await sleep(delayMs);
      attempt += 1;
    }
  }
}
