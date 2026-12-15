import assert from "node:assert/strict";
import { test } from "node:test";
import {
  INTERACTIVE_FALLBACK_MODEL,
  INTERACTIVE_READER_MODEL,
  runInteractiveTransactionAnalysis,
  InteractiveClarificationError,
} from "../shared/interactive-transaction-analysis.ts";
import { validateInteractiveItems } from "../shared/interactive-transaction-contract.ts";
import {
  canAskInteractiveClarification,
  INTERACTIVE_CLARIFICATION_FIELDS,
} from "../shared/interactive-clarification-review.ts";

const context = {
  userId: "me",
  defaultSpaceId: "family",
  defaultWalletId: "selected",
  currency: "EUR",
  date: "2026-11-06",
  language: "zh-TW",
  expenseCategories: ["groceries"],
  incomeCategories: ["salary"],
  spaces: [
    { id: "personal", name: "Personal", isPortfolio: false, members: [] },
    {
      id: "family",
      name: "家人",
      isPortfolio: false,
      members: [{ userId: "me", name: "我" }],
    },
  ],
  wallets: [
    { id: "selected", name: "現金", currency: "EUR", spaceId: "family" },
    { id: "other", name: "旅行", currency: "USD", spaceId: "personal" },
  ],
};
const item = {
  type: "expense",
  amount: 20,
  category: "groceries",
  explicitFields: ["amount"],
};
const question = {
  question: "要使用哪個錢包或空間？",
  choices: ["家人現金", "個人旅行"],
};
const request = { version: 1, answers: [] };

// Wallet and Space are chosen in the app. A model may never ask the user for
// them: a reader's own classification refuses such a question outright, and
// a question a reader mislabels is still not shown while other models can
// record the transaction.

// The two readings of one entry.
const FIRST = "first";
const SECOND = "second";
/** A reply for the first reading and another for the hinted second look. */
const then = (first, again) => (payload) => payload.serverFeedback ? again : first;
const ready = (...items) => ({
  decision: "ready",
  sourceReview: { transactionCount: items.length, unrepresented: [] },
  items,
});
/** A reader asking for the destination, classified as it chooses. */
const destinationQuestion = (classification = {}) => ({
  decision: "correction",
  ...question,
  field: "walletId",
  reason: "ambiguous_explicit",
  asksForDestination: true,
  ...classification,
});

function readers(script, observe = () => {}) {
  const models = [];
  return {
    models,
    complete: async (phase, served, payload, options) => {
      assert.equal(phase, "read");
      // Only the usual model reads here; nothing in this file fails.
      assert.equal(served, INTERACTIVE_READER_MODEL);
      const model = options?.slim ? SECOND : FIRST;
      models.push(model);
      observe(model, payload);
      const scripted = script[model] ?? script.others;
      const reply = typeof scripted === "function" ? scripted(payload) : scripted;
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
}

for (const defaultWalletId of ["selected", null]) {
  for (const asker of [FIRST, SECOND]) {
    for (const source of [
      { text: "午餐20" },
      { audio: { data: "YXVkaW8=", contentType: "audio/mp4" } },
    ]) {
      test(`a redundant destination question from ${asker} is discarded for ${defaultWalletId} and ${source.text ? "text" : "audio"}`, async () => {
        const selectedContext = { ...context, defaultWalletId };
        const feedback = [];
        const { models, complete } = readers(
          { [asker]: then(destinationQuestion(), ready(item)), others: ready(item) },
          (_model, payload) => {
            assert.deepEqual(payload.context, selectedContext);
            assert.deepEqual(payload.answers, []);
            feedback.push(payload.serverFeedback);
          },
        );
        const result = await runInteractiveTransactionAnalysis({
          source, request, context: selectedContext, complete,
        });
        assert.equal(result.requireCorrection, false);
        assert.equal(result.items[0].destination.householdId, "family");
        assert.equal(result.items[0].destination.accountId, defaultWalletId);
        // One second look by the model that asked, instead of a review, a
        // second extraction and a verification.
        assert.deepEqual(models, [FIRST, SECOND, asker]);
        assert.equal(feedback[0], undefined);
        assert.equal(feedback[1], undefined);
        assert.ok(feedback[2].notes[0].includes("wallet or Space"));
        assert.equal(JSON.stringify(feedback[2]).includes(question.question), false);
      });
    }
  }
}

test("a question cannot demand a missing wallet or Space, or use catalog/question text as evidence", () => {
  for (const field of ["walletId", "spaceId"]) {
    assert.equal(
      canAskInteractiveClarification(
        { field, reason: "missing_required", asksForDestination: false },
        { text: "午餐20" },
        request,
      ),
      false,
    );
  }
  for (const quote of ["現金", question.question]) {
    assert.equal(
      canAskInteractiveClarification(
        {
          field: "amount",
          asksForDestination: false,
          reason: "ambiguous_explicit",
          evidence: { source: "text", quote },
        },
        { text: "午餐20" },
        {
          ...request,
          answers: [{ question: question.question, answer: "20" }],
        },
      ),
      false,
    );
  }
  assert.equal(
    canAskInteractiveClarification(
      { field: "walletId", reason: "unavailable_default", asksForDestination: false },
      { text: "午餐20" },
      request,
    ),
    false,
  );
});

test("repeated unnecessary questions never return questions or unverified items", async () => {
  const { models, complete } = readers({ others: destinationQuestion() });
  await assert.rejects(
    runInteractiveTransactionAnalysis({ source: { text: "午餐20" }, request, context, complete }),
    InteractiveClarificationError,
  );
  // Each model was heard, and heard once more; nothing loops.
  assert.deepEqual(models, [FIRST, SECOND, FIRST, SECOND]);
});

test("accepted wallet answer and unrelated latest amount answer reach every reader", async () => {
  const answers = [
    { question: question.question, answer: "旅行" },
    { question: "金額？", answer: "20美元" },
  ];
  const { models, complete } = readers(
    {
      [FIRST]: then(
        destinationQuestion(),
        ready({ ...item, walletId: "other", explicitFields: ["amount", "walletId"] }),
      ),
      others: ready({ ...item, walletId: "other", explicitFields: ["amount", "walletId"] }),
    },
    (_model, payload) => assert.deepEqual(payload.answers, answers),
  );
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "午餐" }, request: { ...request, answers }, context, complete,
  });
  assert.deepEqual(models, [FIRST, SECOND, FIRST]);
  assert.equal(result.items[0].destination.accountId, "other");
  assert.equal(result.items[0].destination.householdId, null);
  assert.equal(result.items[0].currency, "USD");
});

test("wallet/Space questions are ineligible for every reason and source, including arbitrary exact quotes", () => {
  for (const field of ["walletId", "spaceId"]) {
    assert.equal(INTERACTIVE_CLARIFICATION_FIELDS.includes(field), false);
    for (const reason of [
      "missing_required",
      "ambiguous_explicit",
      "unsupported_intent",
      "unavailable_default",
    ]) {
      for (const origin of ["text", "answer", "audio", "image"]) {
        assert.equal(
          canAskInteractiveClarification(
            {
              decision: "ask", asksForDestination: false,
              field,
              reason,
              evidence: { source: origin, quote: "Lunch 20", answerIndex: 0 },
              ...question,
            },
            {
              text: "Lunch 20",
              audio: { data: "recording", contentType: "audio/mp4" },
              image: { data: "image", contentType: "image/png" },
            },
            {
              version: 1,
              answers: [{ question: "How much?", answer: "Lunch 20" }],
            },
          ),
          false,
        );
      }
    }
  }
});

test("unresolved explicit wallet instructions do not become a confirmation or an unverified save", async () => {
  const source = { text: "午餐20，用現金還是旅行錢包" };
  for (
    const reading of [
      // Asked honestly as a wallet question, even with a grounded quote.
      destinationQuestion({
        asksForDestination: false,
        evidence: { source: "text", quote: source.text },
      }),
      // Or reported as an instruction the reading could not represent.
      {
        ...ready(item),
        sourceReview: { transactionCount: 1, unrepresented: ["用現金還是旅行錢包"] },
      },
    ]
  ) {
    const { models, complete } = readers({ others: reading });
    await assert.rejects(
      runInteractiveTransactionAnalysis({ source, request, context, complete }),
      InteractiveClarificationError,
    );
    assert.deepEqual(models, [FIRST, SECOND, FIRST, SECOND]);
  }
});

test("an unavailable selected wallet cannot be silently replaced or trigger a destination question", async () => {
  const feedback = [];
  const { models, complete } = readers(
    { others: then(ready(item), destinationQuestion()) },
    (_model, payload) => feedback.push(payload.serverFeedback),
  );
  await assert.rejects(
    runInteractiveTransactionAnalysis({
      source: { text: "午餐20" },
      request,
      context: { ...context, defaultWalletId: "deleted" },
      complete,
    }),
    InteractiveClarificationError,
  );
  assert.deepEqual(models, [FIRST, SECOND, FIRST, SECOND]);
  assert.equal(feedback[2].issues[0].field, "walletId");
});

test("a real missing amount retains the existing localized clarification contract", async () => {
  const { models, complete } = readers({
    others: {
      decision: "correction",
      question: "How much?",
      choices: ["10", "20"],
      field: "amount",
      reason: "missing_required",
      asksForDestination: false,
    },
  });
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "Lunch" }, request, context, complete,
  });
  assert.deepEqual(models, [FIRST, SECOND]);
  assert.equal(result.requireCorrection, true);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.correction, {
    question: "How much?", choices: ["10", "20"], allowCustomResponse: true,
  });
});

test("an explicitly named authorized wallet still overrides the passed destination without asking", async () => {
  const { models, complete } = readers({
    others: ready({ ...item, walletId: "other", explicitFields: ["amount", "walletId"] }),
  });
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "Lunch 20 from the travel wallet" }, request, context, complete,
  });
  assert.deepEqual(models, [FIRST, SECOND]);
  assert.equal(result.requireCorrection, false);
  assert.equal(result.items[0].destination.accountId, "other");
  assert.equal(result.items[0].destination.householdId, null);
});

for (const type of ["expense", "income"]) {
  test(`explicit unassigned ${type} overrides selected or deleted wallet without a question`, () => {
    for (const defaultWalletId of ["selected", "deleted", null]) {
      const result = validateInteractiveItems(
        [
          {
            ...item,
            type,
            category: type === "income" ? "salary" : "groceries",
            walletId: null,
            explicitFields: ["amount", "walletId"],
          },
        ],
        { ...context, defaultWalletId },
      );
      assert.deepEqual(result.issues, []);
      assert.equal(result.items[0].destination.accountId, null);
      assert.equal(result.items[0].destination.householdId, "family");
    }
  });
}

test("agreement never rewrites an explicit wallet/currency conflict into something saveable", async () => {
  const source = { text: "午餐20美元，使用家人現金錢包" };
  // Every model reads USD into the EUR wallet the user named.
  const conflicting = ready({
    ...item,
    currency: "USD",
    walletId: "selected",
    explicitFields: ["amount", "currency", "walletId"],
  });
  const { models, complete } = readers({ [FIRST]: destinationQuestion(), others: conflicting });
  await assert.rejects(
    runInteractiveTransactionAnalysis({ source, request, context, complete }),
    InteractiveClarificationError,
  );
  assert.deepEqual(models, [FIRST, SECOND, FIRST, SECOND]);
});

for (const [language, questionText, choices] of [
  ["en", "Which wallet and Space?", ["Personal cash", "Family wallet"]],
  ["ko", "어떤 지갑과 공간에 저장할까요?", ["개인 현금 지갑", "가족 공간"]],
  ["zh-TW", "要使用哪個錢包或空間？", ["個人現金", "家人空間"]],
  ["ar", "أي محفظة ومساحة تريد استخدامها؟", ["المحفظة الشخصية", "مساحة العائلة"]],
]) {
  for (const defaultWalletId of ["selected", null]) {
    test(`destination wording mislabeled as items is not shown while other models can record it: ${language}/${defaultWalletId}`, async () => {
      const scopedContext = {
        ...context, language, defaultWalletId, currency: "KRW",
        wallets: context.wallets.map(wallet => ({ ...wallet, currency: "KRW" })),
      };
      // The server never reads the wording: this reader's own (wrong)
      // classification would let the question through, so a question only
      // the first reader wants is reconsidered before it can be shown.
      const mislabeled = {
        decision: "correction", question: questionText, choices,
        field: "items", reason: "missing_required", asksForDestination: false,
      };
      const { models, complete } = readers(
        {
          [FIRST]: then(mislabeled, ready({ ...item, merchant: "daiso", amount: 15000, currency: "KRW", explicitFields: ["amount", "merchant", "currency"] })),
          others: ready({ ...item, merchant: "daiso", amount: 15000, currency: "KRW", explicitFields: ["amount", "merchant", "currency"] }),
        },
        (_model, payload) => assert.equal(payload.context.language, language),
      );
      const result = await runInteractiveTransactionAnalysis({
        source: { text: "daiso, 15000 krw" }, request, context: scopedContext, complete,
      });
      assert.deepEqual(models, [FIRST, SECOND, FIRST]);
      assert.equal(result.requireCorrection, false);
      assert.equal(result.items[0].amount, 15000);
      assert.equal(result.items[0].currency, "KRW");
      assert.equal(result.items[0].destination.householdId, "family");
      assert.equal(result.items[0].destination.accountId, defaultWalletId);
    });
  }
}

test("a question is shown exactly as one reader worded and classified it, never blended with another", async () => {
  const proposed = {
    decision: "correction", question: "금액이 얼마인가요?", choices: ["15,000원", "50,000원"],
    field: "amount", reason: "missing_required", asksForDestination: false,
  };
  // The other asker's wallet wording is refused and cannot leak into it.
  const { complete } = readers({
    [FIRST]: proposed,
    [SECOND]: then(destinationQuestion(), proposed),
  });
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "다이소" }, request, context, complete,
  });
  assert.deepEqual(result.correction, {
    question: proposed.question, choices: proposed.choices, allowCustomResponse: true,
  });
});

for (const asksForDestination of [undefined, null, "false", true]) {
  test(`missing or non-false destination assessment cannot authorize UI: ${asksForDestination}`, async () => {
    const { models, complete } = readers({
      others: {
        decision: "correction", ...question,
        field: "amount", reason: "missing_required", asksForDestination,
      },
    });
    await assert.rejects(runInteractiveTransactionAnalysis({
      source: { text: "daiso, 15000 krw" }, request, context, complete,
    }), InteractiveClarificationError);
    assert.deepEqual(models, [FIRST, SECOND, FIRST, SECOND]);
  });
}

test("a destination hidden in the choices is refused without rewriting amounts or defaults", async () => {
  const hidden = {
    decision: "correction", question: "금액이 얼마인가요?",
    choices: ["15,000원, 개인 지갑", "15,000원, 가족 지갑"],
    field: "amount", reason: "missing_required", asksForDestination: true,
  };
  const { complete } = readers({ others: hidden });
  await assert.rejects(runInteractiveTransactionAnalysis({
    source: { text: "daiso, 15000 krw" }, request, context, complete,
  }), InteractiveClarificationError);
});

test("client clock clarification cannot ask for a destination either", async () => {
  const clockRequest = { ...request, clientIssue: { itemIndex: 0, field: "transactionTime", reason: "ambiguous_wall_time" } };
  const calls = [];
  await assert.rejects(runInteractiveTransactionAnalysis({
    source: { text: "Coffee at 01:30" }, request: clockRequest, context,
    complete: async (phase, model, payload) => {
      calls.push(`${phase}:${model}`);
      assert.deepEqual(payload.issues, [clockRequest.clientIssue]);
      return { ...question, field: "transactionTime", reason: "client_clock", asksForDestination: true };
    },
  }), InteractiveClarificationError);
  assert.deepEqual(calls, [
    `clarify:${INTERACTIVE_READER_MODEL}`,
    `clarify:${INTERACTIVE_FALLBACK_MODEL}`,
  ]);
});

test("an ordinary purchase of a physical wallet can retain an amount question", async () => {
  const proposed = { question: "皮夾花了多少錢？", choices: ["15,000韓元", "50,000韓元"] };
  const { complete } = readers({
    others: {
      decision: "correction", ...proposed,
      field: "amount", reason: "missing_required", asksForDestination: false,
    },
  });
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "買了一個皮夾" }, request, context, complete,
  });
  assert.deepEqual(result.correction, { ...proposed, allowCustomResponse: true });
});
