/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const read = (path: string) =>
  Deno.readTextFile(new URL(path, import.meta.url));
const [
  manual,
  batch,
  wallet,
  bank,
  edit,
  email,
  whatsapp,
  telegram,
  notification,
  plaid,
  bankWriter,
  botTurn,
] = await Promise.all([
  read("../save-expense/handler.ts"),
  read("../save-transactions-batch/index.ts"),
  read("../save-wallet-transaction/handler.ts"),
  read("../shared/bank-sync.ts"),
  read("../update-expense/handler.ts"),
  read("../resend-inbound-webhook/index.ts"),
  read("../twilio-whatsapp-ai-bot/index.ts"),
  read("../telegram-ai-bot/index.ts"),
  read("../classify-notification-capture/index.ts"),
  read("../shared/plaid-client.ts"),
  read("../../migrations/20261229110200_bank_sync_keeps_every_payment.sql"),
  read("../shared/bot/bot-turn.ts"),
]);

Deno.test(
  "semantic producer paths persist structured merchant evidence",
  () => {
    for (const source of [manual, batch, wallet, bank]) {
      assertStringIncludes(source, "merchant_structured_name");
    }
    assertStringIncludes(
      edit,
      "updates.merchant_structured_name = updates.merchant",
    );
    // These semantic sources route their saves through the tested writers.
    assertStringIncludes(email, "saveTransactionsBatchInternal");
    assertStringIncludes(batch, "merchantStructuredName?: string;");
    assertStringIncludes(
      batch,
      "tx.merchantStructuredName.trim().slice(0, 255)",
    );
    // Both bots save batches through the shared turn.
    assertStringIncludes(whatsapp, "runBotTurn({");
    assertStringIncludes(telegram, "runBotTurn({");
    assertStringIncludes(botTurn, "save-transactions-batch");
    assertStringIncludes(notification, "save-wallet-transaction");
  },
);

Deno.test(
  "Plaid stores only its explicit merchant_name as structured evidence",
  async () => {
    assertStringIncludes(plaid, "merchant_structured_name: string | null");
    assertStringIncludes(
      plaid,
      "merchant_structured_name: txn.merchant_name?.trim() || null",
    );
    assertStringIncludes(
      bankWriter,
      "'merchant_structured_name', p_payment -> 'merchant_structured_name'",
    );
    // The same statement, however the formatter wraps it.
    assertEquals(
      /const structuredMerchantForStorage =\s*typeof tx\.merchantName === "string"/.test(
        wallet,
      ),
      true,
    );
    assertStringIncludes(bank, "structuredMerchant: string | null;");
    assertStringIncludes(
      await read("../shared/plaid-recurring.ts"),
      "structuredMerchant: stream.merchant_name?.trim() || null",
    );
    assertStringIncludes(
      bank,
      "merchant_structured_name: candidate.structuredMerchant",
    );
  },
);

Deno.test(
  "income and recurring occurrence writes align structured evidence",
  async () => {
    const income = await read("../save-income/handler.ts");
    const migration = await read(
      "../../migrations-archive/20260915130000_merchant_identity_resolution.sql",
    );
    const start = income.indexOf("merchant_structured_name:");
    const end = income.indexOf("merchant_id:", start);
    assertEquals(start >= 0 && end > start, true);
    const mapping = income.slice(start, end);
    assertStringIncludes(
      mapping,
      "body.merchantStructuredName.trim().slice(0, 255)",
    );
    assertStringIncludes(mapping, ": normalizedMerchant");
    assertStringIncludes(
      migration,
      "new.merchant_structured_name := nullif(btrim(new.merchant), '')",
    );
    assertStringIncludes(
      migration,
      "align_recurring_occurrence_merchant_evidence",
    );
  },
);
