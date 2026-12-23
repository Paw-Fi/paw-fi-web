/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  buildEmailImportAiModelConfig,
  classifyEmailImportWithAi,
  EMAIL_IMPORT_DECISION_MODELS,
  emailImportAiFailureCode,
  emailImportSafeRejectionCodes,
  EmailImportTooManyTransactionsError,
  parseEmailImportAiDecisionToolCalls,
  shouldEscalateEmailImportAiFailure,
  shouldTryNextEmailImportDecisionModel,
  shouldTryNextEmailImportDecisionResult,
  validateEmailImportAiDecisions,
} from "../shared/email-import-ai-decision.ts";

const baseParams = {
  receivedDate: "2026-08-09T01:46:44Z",
  preferredCurrency: "USD",
  allowedExpenseCategories: ["transport", "other"],
  allowedIncomeCategories: ["other"],
  rejectedCandidates: [],
};

Deno.test(
  "email import AI decision accepts a multilingual native-currency receipt",
  () => {
    const sourceText = `E-Receipt/Abbreviated Tax Invoice
Saver Bike
Picked up on 09 August 2026
Grabtaxi (Thailand) Co.,Ltd.
Total Paid
฿37
การบริการดีเยี่ยม`;
    const decisions = validateEmailImportAiDecisions(
      {
        decisions: [
          {
            action: "accept",
            candidate: {
              type: "expense",
              amount: 37,
              currency: "THB",
              date: "2026-08-09",
              category: "transport",
              merchant: "Grabtaxi (Thailand) Co.,Ltd.",
              typeEvidence: "Total Paid",
              dateEvidence: "09 August 2026",
              amountEvidence: "฿37",
              currencyEvidence: "฿",
            },
            reasonCodes: ["GROUNDED_RECEIPT_TOTAL"],
          },
        ],
      },
      { ...baseParams, sourceText },
    );

    assertEquals(decisions.length, 1);
    assertEquals(decisions[0].kind, "accept");
    if (decisions[0].kind === "accept") {
      assertEquals(decisions[0].transaction.currency, "THB");
      assertEquals(decisions[0].transaction.amount, 37);
    }
  },
);

const decide = (
  sourceText: string,
  candidate: Record<string, unknown>,
  options: {
    action?: string;
    issues?: unknown[];
    extractorAmounts?: number[];
    preferredCurrency?: string;
  } = {},
) =>
  validateEmailImportAiDecisions(
    {
      decisions: [
        {
          action: options.action ?? "accept",
          candidate: {
            type: "expense",
            date: "2026-08-09",
            category: "other",
            typeEvidence: sourceText.split("\n")[0],
            dateEvidence: "RECEIVED_DATE",
            ...candidate,
          },
          ...(options.issues ? { issues: options.issues } : {}),
        },
      ],
    },
    {
      ...baseParams,
      preferredCurrency: options.preferredCurrency ?? "USD",
      rejectedCandidates: (options.extractorAmounts ?? []).map((amount) => ({
        item: { amount },
        reasons: ["REQUIRES_AI_SEMANTIC_GROUNDING"],
      })),
      sourceText,
    },
  )[0];
const outcome = (decision: ReturnType<typeof decide>) =>
  decision.kind === "reject" ? decision.reasons.join(",") : decision.kind;

Deno.test(
  "email import AI decision reads amounts in any numbering system from the quoted excerpt",
  () => {
    assertEquals(
      outcome(
        decide("تم الدفع\nالمبلغ ١٬٥٠٠٫٥٠ ر.س", {
          amount: 1500.5,
          currency: "SAR",
          amountEvidence: "١٬٥٠٠٫٥٠",
          currencyEvidence: "ر.س",
        }),
      ),
      "accept",
    );
    assertEquals(
      outcome(
        decide("お支払い完了\n合計 1500円", {
          amount: 1500,
          currency: "JPY",
          amountEvidence: "1500円",
          currencyEvidence: "円",
        }),
      ),
      "accept",
    );
    // The excerpt the reviewer points to must itself state the amount.
    assertEquals(
      outcome(
        decide("Payment received\n10 items. Total: EUR 25.00", {
          amount: 10,
          currency: "EUR",
          amountEvidence: "Total: EUR 25.00",
          currencyEvidence: "EUR",
        }),
      ),
      "AMOUNT_NOT_FOUND_IN_SOURCE",
    );
  },
);

Deno.test(
  "email import AI decision accepts an amount written in words only with a second reading",
  () => {
    const english = "Payment received\nAmount: fifteen dollars and fifty cents (USD)";
    const candidate = {
      amount: 15.5,
      currency: "USD",
      amountEvidence: "fifteen dollars and fifty cents",
      currencyEvidence: "USD",
    };
    // The extractor read the same amount independently.
    assertEquals(outcome(decide(english, candidate, { extractorAmounts: [15.5] })), "accept");
    // No second reading, or a different one: not imported unattended.
    assertEquals(outcome(decide(english, candidate)), "AMOUNT_NOT_VERIFIABLE");
    assertEquals(
      outcome(decide(english, candidate, { extractorAmounts: [1550] })),
      "AMOUNT_NOT_VERIFIABLE",
    );

    const chinese = "付款成功\n金额：一千五百元整";
    assertEquals(
      outcome(
        decide(
          chinese,
          {
            amount: 1500,
            currency: "CNY",
            amountEvidence: "一千五百元整",
            currencyEvidence: "元",
          },
          { extractorAmounts: [1500] },
        ),
      ),
      "accept",
    );
    assertEquals(
      outcome(
        decide(
          chinese,
          {
            amount: 1500,
            currency: "CNY",
            amountEvidence: "一千五百元",
            currencyEvidence: "元",
          },
          { extractorAmounts: [1500] },
        ),
      ),
      "accept",
    );
    // Words the reviewer did not quote from the email do not count.
    assertEquals(
      outcome(
        decide(
          chinese,
          {
            amount: 1500,
            currency: "CNY",
            amountEvidence: "fifteen hundred",
            currencyEvidence: "元",
          },
          { extractorAmounts: [1500] },
        ),
      ),
      "AMOUNT_NOT_FOUND_IN_SOURCE",
    );
  },
);

Deno.test(
  "email import AI decision sends a words-only amount to review without rejecting it",
  () => {
    const sourceText = "Payment received on 03/04/2026\nAmount: fifteen dollars (USD)";
    const decision = decide(
      sourceText,
      {
        amount: 15,
        currency: "USD",
        amountEvidence: "fifteen dollars",
        currencyEvidence: "USD",
      },
      {
        action: "review",
        issues: [
          {
            field: "date",
            choices: [
              { value: "2026-03-04", label: "3 April", evidence: "03/04/2026" },
              { value: "2026-04-03", label: "4 March", evidence: "03/04/2026 " },
            ],
          },
        ],
      },
    );
    assertEquals(decision.kind, "review");
    if (decision.kind === "review") {
      assertEquals(decision.candidate.amount, 15);
      assertEquals(decision.candidate.amountEvidence, "fifteen dollars");
    }
  },
);

Deno.test(
  "email import AI decision never swaps a named currency for the preferred one",
  () => {
    const sourceText = "Paiement confirmé\nMontant : 20,00 EUR";
    const base = { amount: 20, amountEvidence: "20,00" };
    assertEquals(
      outcome(decide(sourceText, { ...base, currency: "EUR", currencyEvidence: "EUR" })),
      "accept",
    );
    // Claiming the source names no currency is only valid for the preferred one.
    assertEquals(
      outcome(
        decide(sourceText, { ...base, currency: "EUR", currencyEvidence: "PREFERRED_CURRENCY" }),
      ),
      "CURRENCY_EVIDENCE_NOT_FOUND",
    );
    assertEquals(
      outcome(
        decide("Payment confirmed\nAmount: 20.00", {
          amount: 20,
          amountEvidence: "20.00",
          currency: "USD",
          currencyEvidence: "PREFERRED_CURRENCY",
        }),
      ),
      "accept",
    );
    // Evidence must be quoted from the email, and is required.
    assertEquals(
      outcome(decide(sourceText, { ...base, currency: "GBP", currencyEvidence: "GBP" })),
      "CURRENCY_EVIDENCE_NOT_FOUND",
    );
    assertEquals(
      outcome(decide(sourceText, { ...base, currency: "EUR" })),
      "CURRENCY_EVIDENCE_NOT_FOUND",
    );
    // A currency Moneko cannot record is rejected, not defaulted.
    assertEquals(
      outcome(decide(sourceText, { ...base, currency: "XXQ", currencyEvidence: "EUR" })),
      "INVALID_AI_CANDIDATE",
    );
  },
);

Deno.test("email import AI decision keeps signature-only text rejected", () => {
  const decisions = validateEmailImportAiDecisions(
    {
      decisions: [
        {
          action: "reject",
          reasonCodes: ["NO_TRANSACTION_IN_SOURCE"],
        },
      ],
    },
    { ...baseParams, sourceText: "Ned Dunne" },
  );

  assertEquals(decisions, [
    { kind: "reject", reasons: ["NO_TRANSACTION_IN_SOURCE"] },
  ]);
});

Deno.test(
  "email import AI decision creates only source-backed review choices",
  () => {
    const sourceText = "Invoice total may be USD 5.00 or CAD 5.00";
    const decisions = validateEmailImportAiDecisions(
      {
        decisions: [
          {
            action: "review",
            candidate: {
              type: "expense",
              amount: 5,
              currency: "USD",
              date: "2026-08-09",
              category: "other",
              typeEvidence: "Invoice total",
              dateEvidence: "RECEIVED_DATE",
            },
            issues: [
              {
                field: "currency",
                code: "MULTIPLE_GROUNDED_CURRENCIES",
                choices: [
                  { value: "USD", label: "USD", evidence: "USD 5.00" },
                  { value: "CAD", label: "CAD", evidence: "CAD 5.00" },
                ],
              },
            ],
            reasonCodes: ["AMBIGUOUS_CURRENCY"],
          },
        ],
      },
      { ...baseParams, sourceText },
    );

    assertEquals(decisions[0].kind, "review");
    if (decisions[0].kind === "review") {
      assertEquals(
        decisions[0].issues[0].choices.map((choice) => choice.value),
        ["USD", "CAD"],
      );
    }
  },
);

Deno.test(
  "email import AI decision creates a Mandarin currency review from AI choices",
  () => {
    const sourceText = `订单已完成
餐厅：Nori House
订单总额：USD 72.65
本次银行卡已扣款：CAD 72.65
本次账单币种已扣款：USD 72.65`;
    const decisions = validateEmailImportAiDecisions(
      {
        decisions: [
          {
            action: "review",
            candidate: {
              type: "expense",
              amount: 72.65,
              currency: "CAD",
              date: "2026-08-09",
              category: "other",
              typeEvidence: "订单已完成",
              dateEvidence: "RECEIVED_DATE",
            },
            issues: [
              {
                field: "currency",
                code: "AMBIGUOUS_SETTLEMENT_CURRENCY",
                choices: [
                  { value: "CAD", label: "CAD", evidence: "CAD 72.65" },
                  { value: "USD", label: "USD", evidence: "USD 72.65" },
                ],
              },
            ],
            reasonCodes: ["AMBIGUOUS_CURRENCY"],
          },
        ],
      },
      { ...baseParams, sourceText },
    );

    assertEquals(decisions.length, 1);
    assertEquals(decisions[0].kind, "review");
    if (decisions[0].kind === "review") {
      assertEquals(decisions[0].candidate.amount, 72.65);
      assertEquals(decisions[0].issues[0].field, "currency");
      assertEquals(
        decisions[0].issues[0].choices.map((choice) => choice.value),
        ["CAD", "USD"],
      );
    }
  },
);

Deno.test("email import AI decision rejects fabricated review evidence", () => {
  const decisions = validateEmailImportAiDecisions(
    {
      decisions: [
        {
          action: "review",
          candidate: {
            type: "expense",
            amount: 5,
            currency: "USD",
            date: "2026-08-09",
            category: "other",
            typeEvidence: "Invoice total",
            dateEvidence: "RECEIVED_DATE",
          },
          issues: [
            {
              field: "currency",
              code: "MULTIPLE_GROUNDED_CURRENCIES",
              choices: [
                { value: "USD", label: "USD", evidence: "USD 5.00" },
                { value: "HKD", label: "HKD", evidence: "HKD 5.00" },
              ],
            },
          ],
          reasonCodes: [],
        },
      ],
    },
    { ...baseParams, sourceText: "Invoice total USD 5.00" },
  );

  assertEquals(decisions[0].kind, "reject");
  assertEquals(emailImportSafeRejectionCodes(decisions), [
    "REVIEW_EVIDENCE_NOT_FOUND",
  ]);
});

Deno.test("email import AI decision rejects ungrounded type and date", () => {
  const decisions = validateEmailImportAiDecisions(
    {
      decisions: [
        {
          action: "accept",
          candidate: {
            type: "income",
            amount: 12,
            currency: "USD",
            date: "2026-08-01",
            category: "other",
          },
        },
      ],
    },
    { ...baseParams, sourceText: "Coffee purchase USD 12.00" },
  );

  assertEquals(decisions[0].kind, "reject");
});

Deno.test("only candidate-backed classifier failures are operational", () => {
  assertEquals(shouldEscalateEmailImportAiFailure(0), false);
  assertEquals(shouldEscalateEmailImportAiFailure(1), true);
});

Deno.test(
  "email import retries model fallback for malformed AI decisions",
  () => {
    assertEquals(
      shouldTryNextEmailImportDecisionResult([
        { kind: "reject", reasons: ["TYPE_EVIDENCE_NOT_FOUND"] },
        { kind: "reject", reasons: ["INVALID_AI_CANDIDATE"] },
      ]),
      true,
    );
    assertEquals(
      shouldTryNextEmailImportDecisionResult([
        {
          kind: "accept",
          transaction: {
            type: "expense",
            amount: 1,
            currency: "USD",
            date: "2026-08-09",
            category: "other",
          },
        },
        { kind: "reject", reasons: ["TYPE_EVIDENCE_NOT_FOUND"] },
      ]),
      true,
    );
    assertEquals(
      shouldTryNextEmailImportDecisionResult([
        { kind: "reject", reasons: ["NO_TRANSACTION_IN_SOURCE"] },
      ]),
      false,
    );
    assertEquals(
      shouldTryNextEmailImportDecisionResult([
        {
          kind: "accept",
          transaction: {
            type: "expense",
            amount: 1,
            currency: "USD",
            date: "2026-08-09",
            category: "other",
          },
        },
      ]),
      false,
    );
  },
);

Deno.test("email import AI decision has a stable fallback model", () => {
  assertEquals(EMAIL_IMPORT_DECISION_MODELS, [
    "gemini-3.5-flash-lite",
    "gemini-3.8-flash",
  ]);
});

Deno.test(
  "email import AI decision matches analyze-core function calling",
  () => {
    const config = buildEmailImportAiModelConfig("review this email");

    assertEquals(config.request.generationConfig, {
      temperature: 0,
      maxOutputTokens: 4096,
    });
    assertEquals(config.request.toolConfig, {
      functionCallingConfig: {
        mode: "ANY",
        allowedFunctionNames: ["review_email_import"],
      },
    });
    assertEquals(
      config.tools[0].functionDeclarations[0].name,
      "review_email_import",
    );
    assertEquals("responseSchema" in config.request.generationConfig, false);
    assertEquals("thinkingConfig" in config.request.generationConfig, false);
  },
);

Deno.test(
  "email import AI decision rejects malformed tool arguments",
  async () => {
    await assertRejects(
      async () =>
        parseEmailImportAiDecisionToolCalls(
          [{ name: "review_email_import", args: { decisions: [] } }],
          { ...baseParams, sourceText: "USD 5.00 purchase" },
        ),
      Error,
      "EMAIL_IMPORT_AI_DECISION_INVALID_TOOL_ARGS",
    );
  },
);

Deno.test("email import AI model fallback stops on auth failures", () => {
  assertEquals(
    shouldTryNextEmailImportDecisionModel(
      Object.assign(new Error("Unauthorized"), { status: 401 }),
    ),
    false,
  );
  assertEquals(
    shouldTryNextEmailImportDecisionModel(
      Object.assign(new Error("Request contains an invalid argument"), {
        status: 400,
      }),
    ),
    true,
  );
});

Deno.test("email import AI diagnostics never include provider messages", () => {
  const code = emailImportAiFailureCode(
    new Error("provider echoed private forwarded email content"),
  );
  assertEquals(code, "MODEL_ERROR");
  assertEquals(code.includes("private forwarded email content"), false);
});

Deno.test(
  "email import AI rejection diagnostics expose only safe codes",
  () => {
    const codes = emailImportSafeRejectionCodes([
      { kind: "reject", reasons: ["NO_TRANSACTION_IN_SOURCE"] },
      {
        kind: "reject",
        reasons: ["provider echoed private forwarded email content"],
      },
    ]);

    assertEquals(codes, ["NO_TRANSACTION_IN_SOURCE", "AI_REJECTED"]);
    assertEquals(codes.join(" ").includes("private forwarded email"), false);
  },
);

const tickets = (count: number) => ({
  sourceText: Array(count).fill("乗車券 EUR 2.50").join("\n"),
  decisions: Array.from({ length: count }, () => ({
    action: "accept",
    candidate: {
      type: "expense",
      amount: 2.5,
      currency: "EUR",
      date: "2026-08-09",
      category: "transport",
      typeEvidence: "乗車券",
      dateEvidence: "RECEIVED_DATE",
      amountEvidence: "2.50",
      currencyEvidence: "EUR",
    },
    reasonCodes: [],
  })),
});

Deno.test("up to 10 equal transactions in a text are all accepted", () => {
  const { sourceText, decisions } = tickets(10);
  const noTransactions = Array(5).fill({
    action: "reject",
    reasonCodes: ["NO_TRANSACTION_IN_SOURCE"],
  });
  const kinds = validateEmailImportAiDecisions(
    { decisions: [...decisions, ...noTransactions] },
    { ...baseParams, sourceText },
  ).map(({ kind }) => kind);
  assertEquals(kinds.filter((kind) => kind === "accept").length, 10);
  assertEquals(kinds.filter((kind) => kind === "reject").length, 5);
});

Deno.test(
  "a text with more than 10 transactions says so, after one model call",
  async () => {
    const { privateKey } = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const pkcs8 = new Uint8Array(
      await crypto.subtle.exportKey("pkcs8", privateKey),
    );
    const account = "GOOGLE_CLOUD_SERVICE_ACCOUNT";
    const savedAccount = Deno.env.get(account);
    const savedFetch = globalThis.fetch;
    Deno.env.set(
      account,
      JSON.stringify({
        project_id: "test-project",
        client_email: "too-many@example.invalid",
        private_key: `-----BEGIN PRIVATE KEY-----\n${
          btoa(String.fromCharCode(...pkcs8))
        }\n-----END PRIVATE KEY-----`,
      }),
    );
    try {
      const classify = async (
        candidate: Record<string, unknown>,
        sourceText: string,
        extracted: number,
      ) => {
        let calls = 0;
        globalThis.fetch = (input) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes("token")) {
            return Promise.resolve(
              Response.json({ access_token: "test", expires_in: 3600 }),
            );
          }
          calls += 1;
          return Promise.resolve(Response.json({ candidates: [candidate] }));
        };
        const error = await assertRejects(() =>
          classifyEmailImportWithAi({
            ...baseParams,
            sourceText,
            rejectedCandidates: Array(extracted).fill({
              item: { amount: 2.5 },
              reasons: [],
            }),
          })
        );
        return { error, calls };
      };
      const { sourceText, decisions } = tickets(11);
      const answered = await classify(
        {
          content: {
            parts: [{
              functionCall: { name: "review_email_import", args: { decisions } },
            }],
          },
        },
        sourceText,
        11,
      );
      assertEquals(
        answered.error instanceof EmailImportTooManyTransactionsError,
        true,
        String(answered.error),
      );
      assertEquals(answered.calls, 1, "another model is not asked");

      // So many that the answer itself is cut off.
      const cutOff = { finishReason: "MAX_TOKENS", content: { parts: [] } };
      const long = await classify(cutOff, sourceText, 30);
      assertEquals(
        long.error instanceof EmailImportTooManyTransactionsError,
        true,
        String(long.error),
      );
      // An answer cut off for another reason is no such statement.
      const other = await classify(cutOff, sourceText, 2);
      assertEquals(
        other.error instanceof EmailImportTooManyTransactionsError,
        false,
      );
    } finally {
      globalThis.fetch = savedFetch;
      if (savedAccount === undefined) Deno.env.delete(account);
      else Deno.env.set(account, savedAccount);
    }
  },
);
