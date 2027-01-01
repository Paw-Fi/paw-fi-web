import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { InteractiveContext } from "../shared/interactive-transaction-contract.ts";
import {
  type InteractiveCompletionOptions,
  type InteractiveDiagnostic,
  INTERACTIVE_READER_MODEL,
  InteractiveClarificationError,
  InteractiveUnrecordableInputError,
  interactiveAnalysisFailure,
  runInteractiveTransactionAnalysis,
} from "../shared/interactive-transaction-analysis.ts";
import {
  INTERACTIVE_DISPUTE_INSTRUCTIONS,
  interactiveReaderInstructions,
} from "../shared/interactive-transaction-prompts.ts";

// AI_CLARIFICATION_FAILED is two readings that still cannot be decided after
// their second look. These are representative entries, with the readings a
// model gives them, run through the real agreement path: which ones end the
// request although a person would accept them, and what happens instead.
// Nothing disputed is ever saved: a disagreement the user can settle becomes
// a question; everything else stays a failure.

const context: InteractiveContext = {
  userId: "me",
  defaultSpaceId: "personal",
  defaultWalletId: "eur-wallet",
  currency: "EUR",
  date: "2026-12-20",
  language: "es",
  expenseCategories: ["groceries", "restaurants", "shopping", "other"],
  incomeCategories: ["salary", "refund", "other"],
  spaces: [
    { id: "personal", name: "Personal", isPortfolio: false, members: [] },
  ],
  wallets: [
    { id: "eur-wallet", name: "Nómina", currency: "EUR", spaceId: "personal" },
    { id: "savings", name: "Ahorros", currency: "EUR", spaceId: "personal" },
  ],
};

const item = (overrides: Record<string, unknown> = {}) => ({
  type: "expense",
  amount: 1500,
  category: "groceries",
  merchant: "Mercadona",
  explicitFields: ["amount", "merchant"],
  ...overrides,
});
const ready = (...items: unknown[]) => ({
  decision: "ready",
  sourceReview: { transactionCount: items.length, unrepresented: [] },
  items,
});
/** A reading that reports details no field it returned represents. */
const reporting = (unrepresented: string[], ...items: unknown[]) => ({
  ...ready(...items),
  sourceReview: { transactionCount: items.length, unrepresented },
});
const question = (overrides: Record<string, unknown> = {}) => ({
  question: "¿Cuánto pagaste en Mercadona?",
  choices: ["1.500 €", "1,50 €"],
  field: "amount",
  asksForDestination: false,
  reason: "ambiguous_explicit",
  evidence: { source: "text", quote: "1.500 €" },
  ...overrides,
});

type Reply = unknown | Error;
/** Per reading, one reply per attempt (the last one repeats). */
interface Script {
  first: Reply[];
  second: Reply[];
  confirm?: Reply[];
}
interface Call {
  phase: string;
  slot: string;
  model: string;
  payload: Record<string, unknown>;
  options?: InteractiveCompletionOptions;
}

async function run(
  source: Record<string, unknown>,
  script: Script,
  {
    ask = true,
    answers = [],
  }: { ask?: boolean; answers?: Array<{ question: string; answer: string }> } =
    {},
) {
  const calls: Call[] = [];
  const diagnostics: InteractiveDiagnostic[] = [];
  const seen: Record<string, number> = {};
  try {
    const result = (await runInteractiveTransactionAnalysis({
      source,
      request: { version: 1, answers },
      context,
      askWhenReadingsDisagree: ask,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      complete: async (phase, model, payload, options) => {
        const slot =
          phase === "read" ? (options?.slim ? "second" : "first") : phase;
        calls.push({ phase, slot, model, payload, options });
        const replies = script[slot as keyof Script];
        if (!replies) throw new Error(`unscripted ${slot}`);
        const attempt = (seen[slot] = (seen[slot] ?? 0) + 1);
        const reply = replies[Math.min(attempt, replies.length) - 1];
        if (reply instanceof Error) throw reply;
        return structuredClone(reply);
      },
    })) as Record<string, unknown>;
    return { result, error: undefined, calls, diagnostics };
  } catch (error) {
    return { result: undefined, error, calls, diagnostics };
  }
}

const slots = (calls: Call[]) => calls.map((call) => call.slot);
const disputeOf = (calls: Call[]) =>
  calls.find((call) => call.phase === "confirm")?.payload.dispute as
    | Record<string, unknown>
    | undefined;

const RECEIPT = { image: { data: "aGVsbG8=", contentType: "image/jpeg" } };
const LINES = ["Pan 2,50", "Leche 3,00"];

Deno.test(
  "fixture: a receipt whose second reader reports the line items it was told to omit fails, and is not a question",
  async () => {
    // The first reader keeps the line items in breakdown. The second reader's
    // shape has no breakdown, and the source review asked it to list every
    // detail no returned field represents: so it reports them, also on its
    // second look. The server cannot tell what a reported fragment is (that
    // would be a keyword rule), so the contract must not ask for it.
    const { error, calls } = await run(RECEIPT, {
      first: [ready(item({ breakdown: LINES, description: "Compra" }))],
      second: [reporting([...LINES, "VISA ****1234"], item())],
    });
    assert(error instanceof InteractiveClarificationError);
    assertEquals(error.quorum?.readings, [
      "first:first_look:reader:ready",
      "second:second_look:reader:unusable:source_review",
    ]);
    // Not a disagreement about a value: nothing to ask.
    assertEquals(slots(calls), ["first", "second", "second"]);
  },
);

Deno.test(
  "contract: the second reader is never asked to report the wording it was told to omit",
  () => {
    for (const hasImage of [false, true]) {
      const full = interactiveReaderInstructions({ hasImage });
      const slim = interactiveReaderInstructions({ hasImage, slim: true });
      for (const field of ['"description"?:string', '"breakdown"?:[string]']) {
        // The first reader can return the field; the second cannot.
        assert(full.includes(field));
        assertEquals(slim.includes(field), false);
      }
      // ...so what those fields carry counts as represented for it.
      const rule = slim
        .split("\n")
        .find(
          (line) =>
            line.includes("Omit description and breakdown") &&
            line.includes("sourceReview.unrepresented"),
        );
      assert(rule, `slim reader, image=${hasImage}`);
    }
  },
);

Deno.test(
  "contract: a receipt's own parts are never reported as unrepresented, by either reader",
  () => {
    for (const slim of [false, true]) {
      const rules = interactiveReaderInstructions({ hasImage: true, slim });
      const line = rules
        .split("\n")
        .find((entry) => entry.startsWith("For images"));
      assert(line?.includes("payment method"));
      assert(line?.includes("sourceReview.unrepresented"));
    }
  },
);

Deno.test(
  "contract: neither reader asks about or reports a category name it cannot match",
  () => {
    for (const slim of [false, true]) {
      const line = interactiveReaderInstructions({ hasImage: false, slim })
        .split("\n")
        .find((entry) => entry.includes("One matching no label in meaning"));
      assert(line?.includes("becomes other (income: income), not explicit"));
      assert(line?.includes("never asked about"));
      assert(line?.includes("listed in unrepresented"));
      // Nothing else in the same rules still tells it to ask.
      assertEquals(line?.includes("ambiguous, ask"), false);
    }
  },
);

Deno.test(
  "fixture: the same receipt, read under that contract, is saved from agreeing readings",
  async () => {
    const { result, calls } = await run(RECEIPT, {
      first: [ready(item({ breakdown: LINES, description: "Compra" }))],
      second: [ready(item())],
    });
    assertEquals(result?.requireCorrection, false);
    assertEquals(slots(calls), ["first", "second"]);
  },
);

// "1.500" is fifteen hundred in Spain and one and a half elsewhere.
const SPANISH = { text: "Pagué 1.500 € en Mercadona" };

Deno.test(
  "fixture: a local number format both readers keep reading differently becomes a question with both values",
  async () => {
    const script = {
      first: [ready(item())],
      second: [ready(item({ amount: 1.5 }))],
      confirm: [question()],
    };
    // Before: the request fails retryably, and the retry reads it the same way.
    const before = await run(SPANISH, script, { ask: false });
    assert(before.error instanceof InteractiveClarificationError);
    assertEquals(slots(before.calls), ["first", "second", "first", "second"]);

    const { result, calls, diagnostics } = await run(SPANISH, script);
    assertEquals(slots(calls), [
      "first",
      "second",
      "first",
      "second",
      "confirm",
    ]);
    // The question is worded by the reader model, from both readings' values.
    assertEquals(calls[4].model, INTERACTIVE_READER_MODEL);
    assertEquals(disputeOf(calls), {
      itemIndex: 0,
      fields: ["amount"],
      readings: [
        [
          {
            type: "expense",
            amount: 1500,
            currency: "EUR",
            date: "2026-12-20",
            transactionTime: null,
            merchant: "Mercadona",
          },
        ],
        [
          {
            type: "expense",
            amount: 1.5,
            currency: "EUR",
            date: "2026-12-20",
            transactionTime: null,
            merchant: "Mercadona",
          },
        ],
      ],
    });
    // Nothing is saved; the user decides.
    assertEquals(result?.requireCorrection, true);
    assertEquals(result?.items, []);
    assertEquals(result?.correction, {
      question: "¿Cuánto pagaste en Mercadona?",
      choices: ["1.500 €", "1,50 €"],
      allowCustomResponse: true,
    });
    assertEquals(result?.approvalPath, "quorum_dispute_question");
    // Diagnostics name the field, never a value.
    assertEquals(diagnostics.at(-1), {
      stage: "quorum",
      outcome: "dispute_question",
      fields: ["amount"],
    });
    assertEquals(JSON.stringify(diagnostics).includes("1500"), false);
  },
);

Deno.test(
  "fixture: a voice note read as one or as two transactions asks how many",
  async () => {
    const VOICE = { audio: { data: "aGVsbG8=", contentType: "audio/mp4" } };
    const coffee = item({
      amount: 4,
      category: "restaurants",
      merchant: undefined,
      explicitFields: ["amount"],
    });
    const bagel = item({
      amount: 3,
      category: "restaurants",
      merchant: undefined,
      explicitFields: ["amount"],
    });
    const both = item({
      amount: 7,
      category: "restaurants",
      merchant: undefined,
      explicitFields: ["amount"],
    });
    const { result, calls } = await run(VOICE, {
      first: [ready(both)],
      second: [ready(coffee, bagel)],
      confirm: [
        question({
          question: "¿Fue un pago de 7 € o dos pagos de 4 € y 3 €?",
          choices: ["Un pago de 7 €", "Dos pagos: 4 € y 3 €"],
          field: "items",
          evidence: { source: "audio", quote: "café 4, bagel 3" },
        }),
      ],
    });
    const dispute = disputeOf(calls)!;
    assertEquals(dispute.itemIndex, null);
    assertEquals(dispute.fields, ["itemCount"]);
    assertEquals(
      (dispute.readings as Array<Array<{ amount: number }>>).map((items) =>
        items.map((entry) => entry.amount),
      ),
      [[7], [4, 3]],
    );
    assertEquals(result?.requireCorrection, true);
  },
);

Deno.test(
  "fixture: a refund read as income by one reader and as an expense by the other asks which it is",
  async () => {
    const { result, calls } = await run(
      { text: "Zara me devolvió 20 €" },
      {
        first: [
          ready(
            item({
              type: "income",
              amount: 20,
              category: "refund",
              merchant: "Zara",
            }),
          ),
        ],
        second: [
          ready(item({ amount: 20, category: "shopping", merchant: "Zara" })),
        ],
        confirm: [
          question({
            question: "¿Es un reembolso recibido o un gasto?",
            choices: ["Reembolso recibido de 20 €", "Gasto de 20 €"],
            field: "type",
            evidence: { source: "text", quote: "me devolvió 20 €" },
          }),
        ],
      },
    );
    assertEquals(disputeOf(calls)?.fields, ["type"]);
    assertEquals(result?.requireCorrection, true);
  },
);

Deno.test(
  "fixture: a move between the user's own wallets stays not recordable; nothing is asked",
  async () => {
    const { error, calls } = await run(
      { text: "Pasé 100 € de Nómina a Ahorros" },
      {
        first: [reporting(["de Nómina a Ahorros"], item({ amount: 100 }))],
        second: [reporting(["de Nómina a Ahorros"], item({ amount: 100 }))],
        confirm: [question()],
      },
    );
    assert(error instanceof InteractiveUnrecordableInputError);
    assertEquals(
      calls.some((call) => call.phase === "confirm"),
      false,
    );
  },
);

Deno.test(
  "precision: disputes the user cannot settle in one question still fail, and nothing is saved",
  async () => {
    const cases: Array<[string, unknown, unknown]> = [
      // Wallet and Space are never asked about.
      [
        "destination",
        ready(item()),
        ready(
          item({
            walletId: null,
            explicitFields: ["amount", "merchant", "walletId"],
          }),
        ),
      ],
      // Two transactions in question at once.
      [
        "two transactions",
        ready(item(), item({ amount: 5, merchant: "Bar" })),
        ready(item({ amount: 1.5 }), item({ amount: 50, merchant: "Bar" })),
      ],
      // A field outside amount, currency, date, time and type.
      [
        "recurrence",
        ready(item()),
        ready(
          item({
            isRecurring: true,
            recurrence_rule: {
              frequency: "monthly",
              interval: 1,
              anchor_date: "2026-12-20",
            },
            explicitFields: ["amount", "merchant", "isRecurring"],
          }),
        ),
      ],
    ];
    for (const [name, first, second] of cases) {
      const { error, calls } = await run(SPANISH, {
        first: [first],
        second: [second],
        confirm: [question()],
      });
      assert(error instanceof InteractiveClarificationError, name);
      assertEquals(
        calls.some((call) => call.phase === "confirm"),
        false,
        name,
      );
    }
  },
);

Deno.test(
  "precision: a question that is not about the disputed field, asks for a wallet, is ungrounded or never arrives is not shown",
  async () => {
    const replies: Array<[string, Reply]> = [
      ["other field", question({ field: "date" })],
      ["destination", question({ asksForDestination: true })],
      [
        "ungrounded quote",
        question({ evidence: { source: "text", quote: "1.234 €" } }),
      ],
      ["malformed", { question: "?", choices: ["1.500 €"] }],
      ["a reading instead", ready(item())],
      ["provider failure", new Error("private provider error")],
    ];
    for (const [name, reply] of replies) {
      const { error, calls } = await run(SPANISH, {
        first: [ready(item())],
        second: [ready(item({ amount: 1.5 }))],
        confirm: [reply],
      });
      assert(error instanceof InteractiveClarificationError, name);
      // One attempt; the slower model is not waited for.
      assertEquals(
        calls.filter((call) => call.phase === "confirm").length,
        1,
        name,
      );
    }
  },
);

Deno.test(
  "contract: the dispute question is worded from both readings, in the user's language, and never picks one",
  () => {
    assert(INTERACTIVE_DISPUTE_INSTRUCTIONS.includes("payload.dispute"));
    assert(INTERACTIVE_DISPUTE_INSTRUCTIONS.includes("context.language"));
    assert(INTERACTIVE_DISPUTE_INSTRUCTIONS.includes("Never pick"));
  },
);

// Neither reader names a wallet: the selected EUR wallet holds only the EUR
// reading, so the readings also differ in the wallet the server resolved.
// That follows from the disputed currency and is resolved again after the
// answer; the wallet itself is never asked about.
const FIFTEEN = { text: "Pagué 15 en Mercadona" };
const stated = ["amount", "merchant", "currency"];
const currencyQuestion = question({
  question: "¿En qué moneda pagaste 15 en Mercadona?",
  choices: ["15 EUR", "15 USD"],
  field: "currency",
  evidence: { source: "text", quote: "15" },
});

Deno.test("fixture: a currency read differently with the selected wallet asks which currency, never which wallet", async () => {
  const { result, calls } = await run(FIFTEEN, {
    first: [ready(item({ amount: 15, currency: "EUR", explicitFields: stated }))],
    second: [ready(item({ amount: 15, currency: "USD", explicitFields: stated }))],
    confirm: [currencyQuestion],
  });
  assertEquals(disputeOf(calls)?.fields, ["currency"]);
  assertEquals(result?.requireCorrection, true);
  assertEquals(result?.items, []);
});

Deno.test("precision: a wallet one reading names explicitly is still never asked about with the currency", async () => {
  const { error, calls } = await run(FIFTEEN, {
    first: [
      ready(
        item({
          amount: 15,
          currency: "EUR",
          walletId: "savings",
          explicitFields: [...stated, "walletId"],
        }),
      ),
    ],
    second: [ready(item({ amount: 15, currency: "USD", explicitFields: stated }))],
    confirm: [currencyQuestion],
  });
  assert(error instanceof InteractiveClarificationError);
  assertEquals(calls.some((call) => call.phase === "confirm"), false);
});

Deno.test("precision: after an answer, readings that still differ fail instead of asking again", async () => {
  // The app echoes only the question and answer text, so a dispute question
  // cannot be told apart from others: none is asked once answers exist.
  const { error, calls } = await run(
    SPANISH,
    {
      first: [ready(item())],
      second: [ready(item({ amount: 1.5 }))],
      confirm: [question()],
    },
    {
      answers: [
        { question: "¿Cuánto pagaste en Mercadona?", answer: "1.500 €" },
      ],
    },
  );
  assert(error instanceof InteractiveClarificationError);
  assertEquals(calls.some((call) => call.phase === "confirm"), false);
});

// A category both readings call stated and read differently is settled without
// the user. Beside another disagreement it must not keep that one from being
// asked, and it is never part of the question.
const withCategory = (category: string, overrides: Record<string, unknown> = {}) => {
  const { explicitFields = ["amount", "merchant"], ...rest } = overrides;
  return item({
    amount: 15,
    category,
    explicitFields: [...(explicitFields as string[]), "category"],
    ...rest,
  });
};
for (const [field, left, right] of [
  ["amount", {}, { amount: 1.5 }],
  ["type", {}, { type: "income" }],
  [
    "currency",
    { currency: "EUR", explicitFields: stated },
    { currency: "USD", explicitFields: stated },
  ],
  ["date", {}, { date: "2026-12-19", explicitFields: ["amount", "merchant", "date"] }],
  [
    "transactionTime",
    { transactionTime: "08:00:00", explicitFields: ["amount", "merchant", "transactionTime"] },
    { transactionTime: "20:00:00", explicitFields: ["amount", "merchant", "transactionTime"] },
  ],
] as Array<[string, Record<string, unknown>, Record<string, unknown>]>) {
  Deno.test(`contested category: a disputed ${field} beside it is asked about, and only that`, async () => {
    const { result, calls } = await run(FIFTEEN, {
      first: [ready(withCategory("groceries", left))],
      second: [ready(withCategory(field === "type" ? "refund" : "shopping", right))],
      confirm: [question({ field, evidence: { source: "text", quote: "15" } })],
    });
    assertEquals(disputeOf(calls)?.fields, [field]);
    assertEquals(JSON.stringify(disputeOf(calls)).includes("category"), false);
    assertEquals(result?.requireCorrection, true);
    assertEquals(result?.items, []);
  });
}

Deno.test("contested category: once the disputed amount is answered, the entry is saved although the category is still contested", async () => {
  const { result, calls } = await run(
    FIFTEEN,
    {
      first: [ready(withCategory("groceries"))],
      second: [ready(withCategory("shopping"))],
    },
    { answers: [{ question: "¿Cuánto pagaste en Mercadona?", answer: "15 €" }] },
  );
  assertEquals(slots(calls), ["first", "second", "first", "second"]);
  assertEquals(result?.requireCorrection, false);
  const [saved] = result?.items as Array<Record<string, unknown>>;
  assertEquals([saved.amount, saved.category], [15, "other"]);
});

Deno.test("contested category: another item's disputed amount is still asked about", async () => {
  const { result, calls } = await run(FIFTEEN, {
    first: [ready(withCategory("groceries"), item({ amount: 9 }))],
    second: [ready(withCategory("shopping"), item({ amount: 90 }))],
    confirm: [question({ evidence: { source: "text", quote: "15" } })],
  });
  assertEquals(
    [disputeOf(calls)?.itemIndex, disputeOf(calls)?.fields],
    [1, ["amount"]],
  );
  assertEquals(result?.requireCorrection, true);
});

Deno.test("timeout: a question that runs out of time is reported as a timeout, not as a failed check", async () => {
  for (const message of [
    "Analysis timed out: model attempt exceeded its budget",
    "Analysis timed out: request deadline exceeded",
  ]) {
    const { error } = await run(SPANISH, {
      first: [ready(item())],
      second: [ready(item({ amount: 1.5 }))],
      confirm: [new Error(message)],
    });
    assertEquals(interactiveAnalysisFailure(error).code, "AI_ANALYSIS_TIMEOUT");
  }
});
