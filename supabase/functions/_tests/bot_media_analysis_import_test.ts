/// <reference lib="deno.ns" />

import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

Deno.test(
  "bot media analysis is included in the static module graph",
  async () => {
    const mediaUtilsSource = await Deno.readTextFile(
      new URL("../shared/bot/media-utils.ts", import.meta.url),
    );

    assert(mediaUtilsSource.includes("runEnrichedTransactionAnalysis"));
    assertEquals(
      mediaUtilsSource.includes('await import("../analyze-core.ts")'),
      false,
    );
  },
);

Deno.test(
  "bot media analysis reports swallowed infrastructure errors",
  async () => {
    const mediaUtilsSource = await Deno.readTextFile(
      new URL("../shared/bot/media-utils.ts", import.meta.url),
    );

    assert(mediaUtilsSource.includes("reportEdgeFunctionError"));
    assert(mediaUtilsSource.includes("_backend_failure_reported"));
    assert(
      mediaUtilsSource.includes('error.message === "timeout"'),
      "Expected timeout errors to remain excluded from infrastructure alerts",
    );
  },
);

Deno.test("Telegram and WhatsApp share the media analysis helper", async () => {
  const [telegram, whatsapp, turn] = await Promise.all([
    Deno.readTextFile(new URL("../telegram-ai-bot/index.ts", import.meta.url)),
    Deno.readTextFile(
      new URL("../twilio-whatsapp-ai-bot/index.ts", import.meta.url),
    ),
    Deno.readTextFile(new URL("../shared/bot/bot-turn.ts", import.meta.url)),
  ]);

  // Both bots analyze through the shared turn.
  for (const bot of [telegram, whatsapp]) {
    assert(bot.includes("runBotTurn({"));
  }
  assert(turn.includes("runAnalyzeExpenseWithTimeout"));
  assert(turn.includes("preferredTimezone: userTimezone"));
  assert(turn.includes("merchantEnrichment: { supabase }"));
});

Deno.test(
  "all direct transaction analyzers apply shared merchant enrichment",
  async () => {
    const [mediaUtilsSource, analyzeSource, emailSource] = await Promise.all([
      Deno.readTextFile(
        new URL("../shared/bot/media-utils.ts", import.meta.url),
      ),
      Deno.readTextFile(
        new URL("../analyze-expense/index.ts", import.meta.url),
      ),
      Deno.readTextFile(
        new URL("../resend-inbound-webhook/index.ts", import.meta.url),
      ),
    ]);

    assert(mediaUtilsSource.includes("runEnrichedTransactionAnalysis"));
    assert(analyzeSource.includes("runEnrichedTransactionAnalysis"));
    assert(emailSource.includes("runEnrichedTransactionAnalysis"));
    assert(emailSource.includes("preferredTimezone: owner.preferredTimezone"));
    assert(emailSource.includes("analyzedMerchantSaveFields(item)"));
  },
);
