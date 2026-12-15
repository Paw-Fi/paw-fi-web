import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { sendGeminiMessageWithRetry } from "../shared/gemini-retry.ts";
import {
  BOT_CHAT_MODEL,
  BOT_FALLBACK_MODEL,
  BOT_REPLY_VERIFIER_MODELS,
  botThinkingLevel,
} from "../shared/bot/bot-models.ts";

const noWait = { preRequestDelayMs: 0, initialRetryDelayMs: 0, jitterRatio: 0 };

Deno.test("bot turns run on the fast model and keep the strong model as fallback", () => {
  assertEquals(BOT_CHAT_MODEL, "gemini-3.5-flash-lite");
  assertEquals(BOT_FALLBACK_MODEL, "gemini-3.8-flash");
  assertEquals(BOT_REPLY_VERIFIER_MODELS, [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
  ]);
  assertEquals(botThinkingLevel(BOT_CHAT_MODEL), "MINIMAL");
  assertEquals(botThinkingLevel(BOT_FALLBACK_MODEL), "LOW");
  assertEquals(botThinkingLevel("some-other-model"), undefined);
});

Deno.test("a model that is no longer served hands the turn to the fallback at once", async () => {
  const history = [{ role: "user", parts: [{ text: "earlier" }] }];
  const calls: string[] = [];
  const switched: string[] = [];
  const result = await sendGeminiMessageWithRetry(
    {
      sendMessage: () => {
        calls.push("primary");
        // Not a retryable status: before, this failed the whole turn.
        return Promise.reject(
          Object.assign(new Error("model not found"), { status: 404 }),
        );
      },
      getHistory: () => Promise.resolve(history),
    } as any,
    "hello",
    {
      ...noWait,
      maxRetries: 1,
      fallbackModelName: "fallback-model",
      fallbackChatFactory: (modelName, receivedHistory) => {
        assertEquals(modelName, "fallback-model");
        assertEquals(receivedHistory, history);
        return {
          sendMessage: (content: unknown) => {
            calls.push("fallback");
            return Promise.resolve({ answeredTo: content });
          },
        };
      },
      onChatSwitched: (_chat, modelName) => switched.push(modelName),
    },
  );
  assertEquals(result, { answeredTo: "hello" });
  // The failing model is not tried a second time.
  assertEquals(calls, ["primary", "fallback"]);
  assertEquals(switched, ["fallback-model"]);
});

Deno.test("a throttled fallback is retried, and its last failure is reported", async () => {
  const calls: string[] = [];
  await assertRejects(
    () =>
      sendGeminiMessageWithRetry(
        {
          sendMessage: () => {
            calls.push("primary");
            return Promise.reject(
              Object.assign(new Error("throttled"), { status: 429 }),
            );
          },
        },
        "hello",
        {
          ...noWait,
          maxRetries: 1,
          fallbackModelName: "fallback-model",
          fallbackChatFactory: () => ({
            sendMessage: () => {
              calls.push("fallback");
              return Promise.reject(
                Object.assign(new Error("fallback throttled"), { status: 429 }),
              );
            },
          }),
        },
      ),
    Error,
    "fallback throttled",
  );
  assertEquals(calls, ["primary", "fallback", "fallback"]);
});

Deno.test("without a fallback model, only retryable failures are retried", async () => {
  let attempts = 0;
  await assertRejects(
    () =>
      sendGeminiMessageWithRetry(
        {
          sendMessage: () => {
            attempts++;
            return Promise.reject(
              Object.assign(new Error("bad request"), { status: 400 }),
            );
          },
        },
        "hello",
        { ...noWait, maxRetries: 1 },
      ),
    Error,
    "bad request",
  );
  assertEquals(attempts, 1);

  attempts = 0;
  const result = await sendGeminiMessageWithRetry(
    {
      sendMessage: () =>
        ++attempts === 1
          ? Promise.reject(Object.assign(new Error("busy"), { status: 503 }))
          : Promise.resolve("recovered"),
    },
    "hello",
    { ...noWait, maxRetries: 1 },
  );
  assertEquals(result, "recovered");
  assertEquals(attempts, 2);
});
