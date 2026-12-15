/// <reference lib="deno.ns" />

import { assertStringIncludes } from "https://deno.land/std@0.168.0/testing/asserts.ts";

Deno.test(
  "WhatsApp and Telegram use the shared financial insight pipeline",
  async () => {
    const [whatsapp, telegram, turn] = await Promise.all([
      Deno.readTextFile(
        new URL("../twilio-whatsapp-ai-bot/index.ts", import.meta.url),
      ),
      Deno.readTextFile(
        new URL("../telegram-ai-bot/index.ts", import.meta.url),
      ),
      Deno.readTextFile(new URL("../shared/bot/bot-turn.ts", import.meta.url)),
    ]);

    // Both bots run their tools through the shared turn.
    for (const source of [whatsapp, telegram]) {
      assertStringIncludes(source, "runBotTurn({");
    }
    assertStringIncludes(turn, 'from "./financial-insight-tool.ts"');
    assertStringIncludes(turn, "executeBotFinancialInsight({");
    assertStringIncludes(
      turn,
      "shouldRouteListExpensesToFinancialInsight(call.args)",
    );
    assertStringIncludes(
      whatsapp,
      "!TWILIO_AUTH_TOKEN || !isFormUrlEncoded || !hasTwilioSignature",
    );
  },
);
