import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import {
  type InteractiveContext,
  parseInteractiveQuestion,
  parseInteractiveRequest,
  parseInteractiveSource,
  validateInteractiveItems,
} from "../shared/interactive-transaction-contract.ts";
import {
  buildHouseholdSplitRecords,
  type CustomSplits,
  resolveEffectiveSplit,
} from "../shared/household-auto-split.ts";
import {
  enrichVerifiedInteractiveItems,
  INTERACTIVE_READER_MODEL,
  runInteractiveTransactionAnalysis as analyzeEntry,
} from "../shared/interactive-transaction-analysis.ts";

const context: InteractiveContext = {
  userId: "me",
  defaultSpaceId: "personal",
  defaultWalletId: "eur-wallet",
  currency: "EUR",
  date: "2026-10-02",
  language: "en",
  expenseCategories: ["groceries", "restaurants", "other"],
  incomeCategories: ["salary"],
  spaces: [
    { id: "personal", name: "Personal", isPortfolio: false, members: [] },
    {
      id: "family",
      name: "家族",
      isPortfolio: false,
      members: [{ userId: "me", name: "Charles" }, {
        userId: "alice",
        name: "Alice",
      }],
    },
    {
      id: "private",
      name: "Work",
      isPortfolio: true,
      members: [{ userId: "me", name: "Charles" }],
    },
  ],
  wallets: [
    { id: "eur-wallet", name: "Cash", currency: "EUR", spaceId: "personal" },
    { id: "usd-wallet", name: "旅行", currency: "USD", spaceId: "family" },
  ],
};
// The two readings of one entry. Tests script each reading by name: for a
// reading that is the first or the second one, for the clock question the
// usual model or the fallback.
const FIRST = "first";
const SECOND = "second";
const runInteractiveTransactionAnalysis: typeof analyzeEntry = (params) =>
  analyzeEntry({
    ...params,
    complete: params.complete &&
      ((phase, model, payload, options) =>
        params.complete!(
          phase,
          (phase === "read" ? options?.slim : model !== INTERACTIVE_READER_MODEL)
            ? SECOND
            : FIRST,
          payload,
          options,
        )),
  });
// A reading that accounts for everything in the source.
const ready = (...items: unknown[]) => ({
  decision: "ready",
  sourceReview: { transactionCount: items.length, unrepresented: [] },
  items,
});
const transaction = (overrides = {}) => ({
  type: "expense",
  amount: 70,
  currency: "USD",
  date: "2026-09-30",
  category: "groceries",
  description: "晚餐",
  merchant: "小商店",
  transactionTime: "18:30:00",
  spaceId: "family",
  walletId: "usd-wallet",
  explicitFields: [
    "currency",
    "date",
    "merchant",
    "transactionTime",
    "spaceId",
    "walletId",
  ],
  ...overrides,
});

Deno.test("interactive: optional enrichment cannot rewrite verified financial fields", async () => {
  const items = validateInteractiveItems([transaction()], context).items;
  const original = structuredClone(items);
  const enriched = await enrichVerifiedInteractiveItems(
    items,
    async (input) => {
      input[0].amount = 999;
      input[0].merchant = "invented";
      input[0].destination.accountId = "other-wallet";
      return [{
        ...input[0],
        merchant_id: "canonical",
        merchant_domain: "example.invalid",
        merchant_structured_name: "Canonical",
      }];
    },
  );
  assertEquals(items, original);
  assertEquals(enriched, [{
    ...original[0],
    merchant_id: "canonical",
    merchant_domain: "example.invalid",
    merchant_structured_name: "Canonical",
  }]);
  assertEquals(
    await enrichVerifiedInteractiveItems(items, async () => {
      throw new Error("optional lookup failed");
    }),
    original,
  );
  assertEquals(
    await enrichVerifiedInteractiveItems(items, async () => []),
    original,
  );
});

Deno.test("interactive: merchant bounds match every save endpoint", () => {
  assertEquals(
    validateInteractiveItems(
      [transaction({ merchant: "商".repeat(255) })],
      context,
    ).issues,
    [],
  );
  assertEquals(
    validateInteractiveItems(
      [transaction({ merchant: "商".repeat(256) })],
      context,
    ).items,
    [],
  );
});

Deno.test("interactive: receipt line items survive validation without becoming extra transactions", () => {
  const result = validateInteractiveItems([transaction({
    breakdown: ["苹果 １，２３４．５０円", "خصم ١٠٫٠٠"],
  })], context);
  assertEquals(result.issues, []);
  assertEquals(result.items.length, 1);
  assertEquals(result.items[0].amount, 70);
  assertEquals(result.items[0].breakdown, [
    "苹果 １，２３４．５０円",
    "خصم ١٠٫٠٠",
  ]);
  for (
    const breakdown of ["line", [null], [3], [""], Array(201).fill("line")]
  ) {
    assertEquals(
      validateInteractiveItems([transaction({ breakdown })], context).items,
      [],
    );
  }
});

Deno.test("interactive: unresolved DST clock requests produce only a localized question", async () => {
  const request = parseInteractiveRequest({
    version: 1,
    answers: [],
    clientIssue: {
      itemIndex: 1,
      field: "transactionTime",
      reason: "ambiguous_wall_time",
    },
  })!;
  const question = {
    question: "どの時刻を記録しますか？",
    choices: ["別の時刻を指定", "日付のみを記録"],
    field: "transactionTime",
    reason: "client_clock",
    asksForDestination: false,
  };
  const calls: string[] = [];
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "家族と、時計が重なる時間" },
    request,
    context: { ...context, language: "ja" },
    complete: async (phase, model, payload) => {
      calls.push(`${phase}:${model}`);
      assertEquals(payload.issues, [request.clientIssue]);
      return question;
    },
  });
  // The clock problem is a server-known fact: one model words the question.
  assertEquals(calls, [`clarify:${FIRST}`]);
  assertEquals(result.requireCorrection, true);
  assertEquals(result.items, []);
  assertEquals(
    "correction" in result && result.correction.allowCustomResponse,
    true,
  );
  // A wording that may not be shown is written again by the next model, and
  // nothing is shown when none of them can.
  const fallback: string[] = [];
  const reworded = await runInteractiveTransactionAnalysis({
    source: { text: "家族と、時計が重なる時間" },
    request,
    context: { ...context, language: "ja" },
    complete: async (_phase, model) => {
      fallback.push(model);
      return model === FIRST
        ? { ...question, asksForDestination: true }
        : question;
    },
  });
  assertEquals(fallback, [FIRST, SECOND]);
  assertEquals(reworded.requireCorrection, true);
  await assertRejects(
    () =>
      runInteractiveTransactionAnalysis({
        source: { text: "家族と、時計が重なる時間" },
        request,
        context: { ...context, language: "ja" },
        complete: async () => ({ ...question, reason: "missing_required" }),
      }),
    Error,
    "couldn't check the transaction details",
  );
  for (
    const clientIssue of [
      {
        itemIndex: 40,
        field: "transactionTime",
        reason: "ambiguous_wall_time",
      },
      { itemIndex: 0, field: "walletId", reason: "ambiguous_wall_time" },
      { itemIndex: 0, field: "transactionTime", reason: "invented" },
    ]
  ) {
    let rejected = false;
    try {
      parseInteractiveRequest({ version: 1, clientIssue });
    } catch {
      rejected = true;
    }
    assertEquals(rejected, true);
  }
});

Deno.test("interactive: explicit native details and destinations survive conflicting defaults", () => {
  const result = validateInteractiveItems([transaction()], context);
  assertEquals(result.issues, []);
  assertEquals(result.items[0].currency, "USD");
  assertEquals(result.items[0].amount, 70);
  assertEquals(result.items[0].merchant, "小商店");
  assertEquals(result.items[0].date, "2026-09-30");
  assertEquals(result.items[0].transactionTime, "18:30:00");
  assertEquals(result.items[0].destination, {
    householdId: "family",
    isPortfolio: false,
    accountId: "usd-wallet",
    accountCurrency: "USD",
    spaceLabel: "家族",
  });
});

Deno.test("interactive: each transaction owns its Space without cross-item leakage", () => {
  const result = validateInteractiveItems([
    transaction(),
    transaction({
      currency: "EUR",
      spaceId: "personal",
      walletId: "eur-wallet",
    }),
  ], context);
  assertEquals(result.issues, []);
  assertEquals(result.items.map((item) => item.destination.householdId), [
    "family",
    null,
  ]);
});

Deno.test("interactive: no explicit destination uses only compatible drawer defaults", () => {
  const result = validateInteractiveItems([
    transaction({
      spaceId: undefined,
      walletId: undefined,
      explicitFields: ["date", "currency", "transactionTime"],
    }),
  ], context);
  assertEquals(result.issues, []);
  assertEquals(result.items[0].destination.accountId, null);
  assertEquals(result.items[0].destination.householdId, null);
});

Deno.test("interactive: a named wallet can establish its Space and omitted currency", () => {
  const result = validateInteractiveItems([
    transaction({
      spaceId: undefined,
      currency: undefined,
      explicitFields: ["date", "walletId", "transactionTime"],
    }),
  ], context);
  assertEquals(result.issues, []);
  assertEquals(result.items[0].currency, "USD");
  assertEquals(result.items[0].destination.householdId, "family");
});

for (
  const [name, overrides] of Object.entries({
    "foreign wallet": { walletId: "not-authorized" },
    "foreign Space": { spaceId: "not-authorized" },
    "wallet currency conflict": { currency: "EUR" },
    "wallet Space conflict": { spaceId: "personal" },
    "invalid date": { date: "2026-02-30" },
    "invalid time": { transactionTime: "25:20:00" },
    "invalid amount": { amount: Infinity },
    "unsupported category": { category: "invented" },
    "unknown payer": {
      payerUserId: "outsider",
      explicitFields: ["date", "payerUserId", "spaceId", "walletId"],
    },
  })
) {
  Deno.test(`interactive: ${name} blocks the whole proposal rather than dropping data`, () => {
    const result = validateInteractiveItems([
      transaction(),
      transaction(overrides),
    ], context);
    assertEquals(result.items, []);
    assertEquals(result.issues.length > 0, true);
  });
}

Deno.test("interactive: explicit Alice 50 and me 20 is preserved exactly", () => {
  const customSplits = {
    splitType: "amount",
    memberSplits: [{ userId: "alice", amount: 50 }, {
      userId: "me",
      amount: 20,
    }],
  };
  const result = validateInteractiveItems([
    transaction({
      customSplits,
      explicitFields: [
        "date",
        "spaceId",
        "walletId",
        "currency",
        "customSplits",
        "transactionTime",
      ],
    }),
  ], context);
  assertEquals(result.issues, []);
  assertEquals(result.items[0].customSplits, customSplits);
});

for (const amount of [60, 100]) {
  Deno.test(`interactive: split total ${amount} never rewrites the explicit 50/20`, () => {
    const result = validateInteractiveItems([transaction({
      amount,
      customSplits: {
        splitType: "amount",
        memberSplits: [{ userId: "alice", amount: 50 }, {
          userId: "me",
          amount: 20,
        }],
      },
      explicitFields: [
        "date",
        "spaceId",
        "walletId",
        "currency",
        "customSplits",
        "transactionTime",
      ],
    })], context);
    assertEquals(result.items, []);
    assertEquals(
      result.issues.some((issue) => issue.field === "customSplits"),
      true,
    );
  });
}

Deno.test("interactive: deliberate equal split is not erased in favor of stored defaults", () => {
  const customSplits = {
    splitType: "equal",
    memberSplits: [{ userId: "alice" }, { userId: "me" }],
  };
  const result = validateInteractiveItems([
    transaction({
      customSplits,
      explicitFields: [
        "date",
        "spaceId",
        "walletId",
        "currency",
        "customSplits",
        "transactionTime",
      ],
    }),
  ], context);
  assertEquals(result.issues, []);
  assertEquals(result.items[0].customSplits, customSplits);
});

Deno.test("interactive: duplicate members and unsupported allocations require correction", () => {
  for (
    const memberSplits of [
      [{ userId: "alice", amount: 50 }, { userId: "alice", amount: 20 }],
      [{ userId: "alice", amount: 50 }, { userId: "outsider", amount: 20 }],
      [{ userId: "alice", amount: -10 }, { userId: "me", amount: 80 }],
    ]
  ) {
    const result = validateInteractiveItems([
      transaction({
        customSplits: { splitType: "amount", memberSplits },
        explicitFields: [
          "date",
          "customSplits",
          "spaceId",
          "walletId",
          "currency",
          "transactionTime",
        ],
      }),
    ], context);
    assertEquals(result.items, []);
    assertEquals(result.issues.length > 0, true);
  }
});

Deno.test("interactive: subset allocations are completed with zero, never redistributed", () => {
  const expanded = {
    ...context,
    spaces: context.spaces.map((space) =>
      space.id === "family"
        ? {
          ...space,
          members: [...space.members, { userId: "bob", name: "Bob" }],
        }
        : space
    ),
  };
  const result = validateInteractiveItems([transaction({
    customSplits: {
      splitType: "amount",
      memberSplits: [{ userId: "alice", amount: 50 }, {
        userId: "me",
        amount: 20,
      }],
    },
    explicitFields: [
      "date",
      "spaceId",
      "walletId",
      "currency",
      "customSplits",
      "transactionTime",
    ],
  })], expanded);
  assertEquals(result.issues, []);
  assertEquals(result.items[0].customSplits, {
    splitType: "amount",
    memberSplits: [{ userId: "alice", amount: 50 }, {
      userId: "me",
      amount: 20,
    }, { userId: "bob", amount: 0 }],
  });
});

Deno.test("interactive: recurrence uses the existing save contract", () => {
  const recurrence_rule = {
    frequency: "monthly",
    interval: 1,
    anchor_date: "2026-09-30",
  };
  const result = validateInteractiveItems([
    transaction({
      transactionTime: undefined,
      isRecurring: true,
      recurrence_rule,
      explicitFields: [
        "date",
        "isRecurring",
        "recurrence_rule",
        "spaceId",
        "walletId",
        "currency",
      ],
    }),
  ], context);
  assertEquals(result.issues, []);
  assertEquals(result.items[0].recurrence_rule, recurrence_rule);
});

Deno.test("interactive: an independent reading that disagrees returns no saveable items", async () => {
  const asks = {
    decision: "correction",
    asksForDestination: false,
    field: "customSplits",
    reason: "ambiguous_explicit",
    evidence: { source: "text", quote: "أليس ٥٠ وأنا ٢٠" },
    question: "كيف نوزع المبلغ المتبقي؟",
    choices: ["٣٠ لي", "٣٠ لأليس"],
  };
  const models: string[] = [];
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "١٠٠ للعشاء، أليس ٥٠ وأنا ٢٠" },
    request: { version: 1, answers: [] },
    context,
    complete: (_phase, model) => {
      models.push(model);
      return Promise.resolve(model === FIRST ? ready(transaction()) : asks);
    },
  });
  // One reading alone is never saved; the reading that asked looks once
  // more before its question is shown.
  assertEquals(models, [FIRST, SECOND, SECOND]);
  assertEquals(result.requireCorrection, true);
  assertEquals(result.items, []);
});

Deno.test("interactive: multilingual clarification is replayed with the original source", async () => {
  const source = {
    text: "家族で夕食70米ドル、アリス50、自分20、9月30日18時30分",
  };
  const answers = [{ question: "どの財布ですか？", answer: "旅行" }];
  const calls: string[] = [];
  const result = await runInteractiveTransactionAnalysis({
    source,
    request: { version: 1, answers },
    context,
    complete: (phase, model, payload) => {
      calls.push(`${phase}:${model}`);
      assertEquals(payload.source, source.text);
      assertEquals(payload.answers, answers);
      // No reader is told anything about another reading.
      assertEquals("serverFeedback" in payload, false);
      return Promise.resolve(ready(transaction()));
    },
  });
  assertEquals(result.requireCorrection, false);
  // Two different models read the same original source and answers.
  assertEquals(calls, [`read:${FIRST}`, `read:${SECOND}`]);
});

Deno.test("interactive: invalid arithmetic asks a question, never self-repairs", async () => {
  const unbalanced = ready(transaction({
    amount: 100,
    customSplits: {
      splitType: "amount",
      memberSplits: [{ userId: "alice", amount: 50 }, {
        userId: "me",
        amount: 20,
      }],
    },
    explicitFields: [
      "date",
      "customSplits",
      "spaceId",
      "walletId",
      "currency",
      "transactionTime",
    ],
  }));
  const calls: Array<{ model: string; payload: Record<string, unknown> }> = [];
  const result = await runInteractiveTransactionAnalysis({
    source: { text: "100 dinner, Alice 50, me 20" },
    request: { version: 1, answers: [] },
    context,
    complete: (_phase, model, payload) => {
      calls.push({ model, payload });
      return Promise.resolve(
        "serverFeedback" in payload
          ? {
            decision: "correction",
            asksForDestination: false,
            field: "customSplits",
            reason: "ambiguous_explicit",
            evidence: { source: "text", quote: "Alice 50, me 20" },
            question: "Who gets the remaining 30?",
            choices: [
              "Give the remaining 30 to me",
              "Give the remaining 30 to Alice",
            ],
          }
          : unbalanced,
      );
    },
  });
  assertEquals(result.requireCorrection, true);
  assertEquals(result.items, []);
  assertEquals(calls.map((call) => call.model), [FIRST, SECOND, FIRST, SECOND]);
  // The second look is told which field the server could not record, in
  // fixed server text, and never a value a model returned.
  const feedback = calls[2].payload.serverFeedback as {
    issues: Array<Record<string, unknown>>;
  };
  assertEquals(feedback.issues, [{
    itemIndex: 0,
    field: "customSplits",
    reason:
      "Explicit allocations do not equal the total; ask who receives the remainder or which value to correct",
  }]);
  assertEquals(JSON.stringify(feedback).includes("50"), false);
  assertEquals("serverFeedback" in calls[0].payload, false);
});

Deno.test("interactive: legacy requests remain outside the opt-in contract", () => {
  assertEquals(parseInteractiveRequest(undefined), null);
  assertEquals(parseInteractiveRequest({ version: 1, answers: [] }), {
    version: 1,
    answers: [],
  });
});

Deno.test("interactive: malformed or unbounded clarification histories fail validation", async () => {
  for (
    const value of [{ version: 2 }, {
      version: 1,
      answers: [{ question: "q", answer: "" }],
    }, { version: 1, answers: Array(13).fill({ question: "q", answer: "a" }) }]
  ) {
    await assertRejects(async () => parseInteractiveRequest(value));
  }
});

Deno.test("interactive: compatible drawer wallet supplies an omitted native currency", () => {
  const drawer = {
    ...context,
    defaultSpaceId: "family",
    defaultWalletId: "usd-wallet",
  };
  const result = validateInteractiveItems([
    transaction({
      currency: undefined,
      spaceId: undefined,
      walletId: undefined,
      explicitFields: ["date", "transactionTime"],
    }),
  ], drawer);
  assertEquals(result.issues, []);
  assertEquals(result.items[0].currency, "USD");
  assertEquals(result.items[0].destination.accountId, "usd-wallet");
  const explicit = validateInteractiveItems([
    transaction({
      currency: "EUR",
      spaceId: undefined,
      walletId: undefined,
      explicitFields: ["date", "currency", "transactionTime"],
    }),
  ], drawer);
  assertEquals(explicit.issues, []);
  assertEquals(explicit.items[0].currency, "EUR");
  assertEquals(explicit.items[0].destination.accountId, null);
});

Deno.test("interactive: inferred currency and date cannot override authoritative defaults", () => {
  for (
    const overrides of [
      { currency: "USD", date: context.date },
      { currency: context.currency, date: "2026-09-30" },
    ]
  ) {
    const result = validateInteractiveItems([transaction({
      ...overrides,
      spaceId: undefined,
      walletId: undefined,
      explicitFields: ["transactionTime"],
    })], context);
    assertEquals(result.items, []);
  }
});

Deno.test("interactive: an unavailable drawer wallet cannot silently become Spending", () => {
  const stale = { ...context, defaultWalletId: "deleted-wallet" };
  const result = validateInteractiveItems([transaction({
    currency: context.currency,
    date: context.date,
    spaceId: undefined,
    walletId: undefined,
    explicitFields: ["transactionTime"],
  })], stale);
  assertEquals(result.items, []);
  assertEquals(result.issues.some((issue) => issue.field === "walletId"), true);
  // An explicit authorized replacement takes precedence over stale drawer data.
  assertEquals(validateInteractiveItems([transaction()], stale).issues, []);
});

Deno.test("interactive: echoed dropdown IDs remain defaults without a destination question", () => {
  for (
    const defaults of [
      context,
      { ...context, defaultSpaceId: "family", defaultWalletId: "usd-wallet" },
    ]
  ) {
    const original = {
      type: "expense",
      amount: 20,
      category: "groceries",
      spaceId: defaults.defaultSpaceId,
      walletId: defaults.defaultWalletId,
      explicitFields: ["amount"],
    };
    const before = structuredClone(original);
    const result = validateInteractiveItems([original], defaults);
    assertEquals(result.issues, []);
    assertEquals(original, before);
    assertEquals(result.items[0].explicitFields, ["amount"]);
    assertEquals(
      result.items[0].destination.accountId,
      defaults.defaultWalletId,
    );
    assertEquals(
      result.items[0].destination.householdId,
      defaults.defaultSpaceId === "personal" ? null : "family",
    );
  }
});

Deno.test("interactive: only explicit instructions can override the dropdown destination", () => {
  const echoedSpace = transaction({
    spaceId: context.defaultSpaceId,
    explicitFields: [
      "walletId",
      "currency",
      "date",
      "merchant",
      "transactionTime",
    ],
  });
  // The echoed default Space is omitted; the explicitly named wallet sets Space.
  const explicit = validateInteractiveItems([echoedSpace], context);
  assertEquals(explicit.issues, []);
  assertEquals(explicit.items[0].destination.householdId, "family");
  assertEquals(explicit.items[0].destination.accountId, "usd-wallet");
  assertEquals(
    validateInteractiveItems([transaction({
      explicitFields: ["currency", "date", "merchant", "transactionTime"],
    })], context).items,
    [],
  );
});

Deno.test("interactive: echoed defaults still enforce wallet availability and native currency", () => {
  const base = { type: "expense", amount: 20, category: "groceries" };
  const unavailable = { ...context, defaultWalletId: "deleted-wallet" };
  assertEquals(
    validateInteractiveItems([{
      ...base,
      spaceId: "personal",
      walletId: "deleted-wallet",
      explicitFields: ["amount"],
    }], unavailable).items,
    [],
  );
  const foreignReceipt = validateInteractiveItems([{
    ...base,
    currency: "USD",
    spaceId: "personal",
    walletId: "eur-wallet",
    explicitFields: ["amount", "currency"],
  }], context);
  assertEquals(foreignReceipt.issues, []);
  assertEquals(foreignReceipt.items[0].currency, "USD");
  assertEquals(foreignReceipt.items[0].destination.householdId, null);
  assertEquals(foreignReceipt.items[0].destination.accountId, null);
});

Deno.test("interactive: invalid provenance and unsupported details cannot silently save", () => {
  for (
    const overrides of [
      { explicitFields: ["date", "currency", 3] },
      { explicitFields: ["date", "currency", "currency"] },
      { explicitFields: ["date", "unsupported"] },
      { explicitFields: ["date"] },
      { notes: "保留這個備註" },
      { isRecurring: "true" },
      {
        recurrence_rule: {
          frequency: "monthly",
          interval: 1,
          anchor_date: "2026-09-30",
        },
        isRecurring: false,
      },
      {
        isRecurring: true,
        recurrence_rule: {
          frequency: "monthly",
          interval: 1,
          anchor_date: "2026-09-30",
        },
        transactionTime: undefined,
        explicitFields: ["date", "spaceId", "walletId", "currency"],
      },
    ]
  ) {
    const result = validateInteractiveItems([transaction(overrides)], context);
    assertEquals(result.items, [], JSON.stringify(overrides));
    assertEquals(result.issues.length > 0, true);
  }
});

Deno.test("interactive: recurrence cannot drop extra schedule details or change its anchor", () => {
  for (
    const recurrence_rule of [
      { frequency: "monthly", interval: 1, anchor_date: "2026-10-01" },
      {
        frequency: "monthly",
        interval: 1,
        anchor_date: "2026-09-30",
        weekday: "monday",
      },
      {
        frequency: "monthly",
        interval: 1,
        anchor_date: "2026-09-30",
        end_date: "2026-09-29",
      },
    ]
  ) {
    assertEquals(
      validateInteractiveItems([
        transaction({
          isRecurring: true,
          recurrence_rule,
          transactionTime: undefined,
          explicitFields: [
            "date",
            "isRecurring",
            "recurrence_rule",
            "spaceId",
            "walletId",
            "currency",
          ],
        }),
      ], context).items,
      [],
    );
  }
});

Deno.test("interactive: the caller as payer is the default; anyone else still needs a shared Space", () => {
  const personal = (fields: Record<string, unknown>) =>
    validateInteractiveItems([{
      type: "expense",
      amount: 20,
      category: "groceries",
      explicitFields: [],
      ...fields,
    }], { ...context, defaultWalletId: null });
  // Stated or merely echoed, in Personal it is what an omitted payer means.
  for (
    const fields of [
      { payerUserId: "me" },
      { payerUserId: "me", explicitFields: ["payerUserId"] },
    ]
  ) {
    const accepted = personal(fields);
    assertEquals(accepted.issues, []);
    assertEquals("payerUserId" in accepted.items[0], false);
    assertEquals(accepted.items[0].explicitFields, []);
  }
  // Another person can never be the payer of a personal entry.
  assertEquals(
    personal({ payerUserId: "alice", explicitFields: ["payerUserId"] })
      .issues.map((issue) => issue.field),
    ["payerUserId"],
  );
  // In a shared Space an echoed self-payer is the default too, a stated one
  // is kept, and another member still has to be stated.
  const shared = (fields: Record<string, unknown>) =>
    personal({ spaceId: "family", currency: "USD", ...fields });
  const base = ["spaceId", "currency"];
  assertEquals(
    "payerUserId" in
      shared({ payerUserId: "me", explicitFields: base }).items[0],
    false,
  );
  assertEquals(
    shared({ payerUserId: "me", explicitFields: [...base, "payerUserId"] })
      .items[0].payerUserId,
    "me",
  );
  assertEquals(
    shared({ payerUserId: "alice", explicitFields: base }).issues.map((
      issue,
    ) => issue.field),
    ["payerUserId"],
  );
});

Deno.test("interactive: explicit payer cannot be lost when the Space has no automatic split", () => {
  const disabled = {
    ...context,
    spaces: context.spaces.map((space) => ({
      ...space,
      autoSplitEnabled: false,
    })),
  };
  const candidate = transaction({
    payerUserId: "alice",
    explicitFields: [
      "date",
      "payerUserId",
      "spaceId",
      "walletId",
      "currency",
      "transactionTime",
    ],
  });
  assertEquals(validateInteractiveItems([candidate], disabled).items, []);
  const customSplits = {
    splitType: "amount",
    memberSplits: [{ userId: "alice", amount: 50 }, {
      userId: "me",
      amount: 20,
    }],
  };
  const accepted = validateInteractiveItems([{
    ...candidate,
    customSplits,
    explicitFields: [...candidate.explicitFields, "customSplits"],
  }], disabled);
  assertEquals(accepted.issues, []);
  assertEquals(accepted.items[0].payerUserId, "alice");
});

Deno.test("interactive: allocation fields cannot carry contradictory amounts", () => {
  for (
    const customSplits of [
      {
        splitType: "equal",
        memberSplits: [{ userId: "alice", amount: 50 }, {
          userId: "me",
          amount: 20,
        }],
      },
      {
        splitType: "amount",
        memberSplits: [{ userId: "alice", amount: 50, percentage: 50 }, {
          userId: "me",
          amount: 20,
        }],
      },
      {
        splitType: "shares",
        memberSplits: [{ userId: "alice", shares: 0 }, {
          userId: "me",
          shares: 2,
        }],
      },
    ]
  ) {
    assertEquals(
      validateInteractiveItems([
        transaction({
          customSplits,
          explicitFields: [
            "date",
            "spaceId",
            "walletId",
            "currency",
            "customSplits",
            "transactionTime",
          ],
        }),
      ], context).items,
      [],
    );
  }
});

Deno.test("interactive: percentages may miss 100 by what rounding equal shares leaves", () => {
  const named = ["alice", "me", "bob", "cho", "dee", "eve", "fay"];
  const analyse = (
    percentages: number[],
    memberCount: number,
  ): { issues: number; cents: number[] } => {
    const members = named.slice(0, memberCount);
    const catalog = {
      ...context,
      spaces: context.spaces.map((space) =>
        space.id === "family"
          ? {
            ...space,
            members: members.map((userId) => ({ userId, name: userId })),
          }
          : space
      ),
    };
    const accepted = validateInteractiveItems([
      transaction({
        amount: 100,
        customSplits: {
          splitType: "percentage",
          memberSplits: percentages.map((percentage, index) => ({
            userId: named[index],
            percentage,
          })),
        },
        explicitFields: [
          "date",
          "spaceId",
          "walletId",
          "currency",
          "customSplits",
          "transactionTime",
        ],
      }),
    ], catalog);
    if (accepted.issues.length) return { issues: 1, cents: [] };
    const effective = resolveEffectiveSplit(accepted.items[0].customSplits, {
      autoSplitEnabled: false,
      defaultConfig: null,
    });
    if (effective.kind !== "customSplits") throw new Error("Split discarded");
    const saved = buildHouseholdSplitRecords({
      householdId: "family",
      transactionId: "transaction",
      payerUserId: "me",
      amountCents: 10000,
      currency: "USD",
      description: null,
      members: members.map((userId) => ({ user_id: userId })),
      customSplits: effective.customSplits,
    });
    if (!saved.ok) throw new Error(saved.error);
    const byMember = new Map(
      saved.lines.map((line) => [line.user_id, line.amount_cents]),
    );
    return { issues: 0, cents: members.map((id) => byMember.get(id) ?? 0) };
  };
  const total = (cents: number[]) => cents.reduce((sum, value) => sum + value);

  for (
    const [percentages, memberCount, expected] of [
      [[33.33, 33.33, 33.33], 3, [3334, 3333, 3333]],
      [[33.33, 33.33, 33.33], 4, [3334, 3333, 3333, 0]],
      // Six and seven equal shares miss 100 by more than 0.01.
      [[16.67, 16.67, 16.67, 16.67, 16.67, 16.67], 7, [
        1670,
        1666,
        1666,
        1666,
        1666,
        1666,
        0,
      ]],
      [[14.29, 14.29, 14.29, 14.29, 14.29, 14.29, 14.29], 7, null],
      [[16.67, 16.67, 66.67], 3, null],
      [[50, 50], 2, [5000, 5000]],
    ] as Array<[number[], number, number[] | null]>
  ) {
    const result = analyse(percentages, memberCount);
    assertEquals(result.issues, 0, JSON.stringify(percentages));
    assertEquals(total(result.cents), 10000);
    if (expected) assertEquals(result.cents, expected);
  }
  // Not a rounding: the user is asked.
  for (
    const percentages of [[33.3, 33.3, 33.3], [33, 33, 33], [60, 30], [45, 45]]
  ) {
    assertEquals(analyse(percentages, 3).issues, 1, JSON.stringify(percentages));
  }
});

Deno.test("interactive: approved allocations survive the actual save resolver with conflicting defaults", () => {
  const expanded = {
    ...context,
    spaces: context.spaces.map((space) =>
      space.id === "family"
        ? {
          ...space,
          members: [...space.members, { userId: "bob", name: "Bob" }],
        }
        : space
    ),
  };
  for (
    const [catalog, customSplits, expected] of [
      [context, {
        splitType: "amount",
        memberSplits: [{ userId: "alice", amount: 35 }, {
          userId: "me",
          amount: 35,
        }],
      }, { alice: 3500, me: 3500 }],
      [context, {
        splitType: "percentage",
        memberSplits: [{ userId: "alice", percentage: 50 }, {
          userId: "me",
          percentage: 50,
        }],
      }, { alice: 3500, me: 3500 }],
      [expanded, {
        splitType: "equal",
        memberSplits: [{ userId: "alice" }, { userId: "me" }],
      }, { alice: 3500, me: 3500, bob: 0 }],
      [expanded, {
        splitType: "amount",
        memberSplits: [{ userId: "alice", amount: 50 }, {
          userId: "me",
          amount: 20,
        }],
      }, { alice: 5000, me: 2000, bob: 0 }],
      [expanded, {
        splitType: "shares",
        memberSplits: [{ userId: "alice", shares: 5 }, {
          userId: "me",
          shares: 2,
        }],
      }, { alice: 5000, me: 2000, bob: 0 }],
    ] as Array<[InteractiveContext, CustomSplits, Record<string, number>]>
  ) {
    const accepted = validateInteractiveItems([
      transaction({
        customSplits,
        explicitFields: [
          "date",
          "spaceId",
          "walletId",
          "currency",
          "customSplits",
          "transactionTime",
        ],
      }),
    ], catalog);
    assertEquals(accepted.issues, []);
    const members = catalog.spaces.find((space) =>
      space.id === "family"
    )!.members;
    for (const autoSplitEnabled of [true, false]) {
      const effective = resolveEffectiveSplit(accepted.items[0].customSplits, {
        autoSplitEnabled,
        defaultConfig: {
          splitType: "amount",
          memberSplits: members.map((member, index) => ({
            userId: member.userId,
            amount: index === 0 ? 70 : 0,
          })),
        },
      });
      if (effective.kind !== "customSplits") {
        throw new Error(
          "Explicit allocation was discarded",
        );
      }
      assertEquals(effective.source, "explicit");
      const saved = buildHouseholdSplitRecords({
        householdId: "family",
        transactionId: "transaction",
        payerUserId: "me",
        amountCents: 7000,
        currency: "USD",
        description: null,
        members: members.map((member) => ({ user_id: member.userId })),
        customSplits: effective.customSplits,
      });
      if (!saved.ok) throw new Error(saved.error);
      assertEquals(
        Object.fromEntries(
          saved.lines.map((line) => [line.user_id, line.amount_cents]),
        ),
        expected,
      );
    }
  }
});

Deno.test("interactive: an explicit split is saved only when every model reads it the same way", async () => {
  const split = ready(transaction({
    customSplits: {
      splitType: "amount",
      memberSplits: [{ userId: "alice", amount: 50 }, {
        userId: "me",
        amount: 20,
      }],
    },
    explicitFields: [
      "date",
      "spaceId",
      "walletId",
      "currency",
      "customSplits",
      "transactionTime",
    ],
  }));
  const asks = {
    decision: "correction",
    asksForDestination: false,
    field: "customSplits",
    reason: "ambiguous_explicit",
    evidence: { source: "text", quote: "アリス50、自分20" },
    question: "どの配分にしますか？",
    choices: ["アリス50、自分20", "均等に配分"],
  };
  for (const second of [split, asks]) {
    const models: string[] = [];
    const result = await runInteractiveTransactionAnalysis({
      source: { text: "夕食70米ドル、アリス50、自分20" },
      request: { version: 1, answers: [] },
      context,
      complete: (_phase, model) => {
        models.push(model);
        return Promise.resolve(model === SECOND ? second : split);
      },
    });
    // Both readings must hold the same allocation; a lone question is
    // reconsidered once.
    assertEquals(
      models,
      second === asks ? [FIRST, SECOND, SECOND] : [FIRST, SECOND],
    );
    assertEquals(result.requireCorrection, second === asks);
    assertEquals(result.items.length, second === asks ? 0 : 1);
  }
});

Deno.test("interactive: provider failure cannot return unverified ready items", async () => {
  const models: string[] = [];
  await assertRejects(
    () =>
      runInteractiveTransactionAnalysis({
        source: { audio: { data: "recording", contentType: "audio/mp4" } },
        request: { version: 1, answers: [] },
        context,
        complete: (_phase, model) => {
          models.push(model);
          return model === FIRST
            ? Promise.resolve(ready(transaction()))
            : Promise.reject(new Error("provider unavailable"));
        },
      }),
    Error,
    "provider unavailable",
  );
  // One reading saves nothing: the failed one was also tried on the
  // fallback model, and then the request fails.
  assertEquals(models, [FIRST, SECOND, SECOND]);
});

Deno.test("interactive: typed and bounded sources reject malformed requests before AI", () => {
  assertEquals(
    parseInteractiveSource({
      text: "昨夜、食料品に１，２３４．５０円",
      currency: "JPY",
      date: "2026-10-03",
    }).text,
    "昨夜、食料品に１，２３４．５０円",
  );
  assertEquals(
    parseInteractiveSource({
      audio: { data: "recording", contentType: "audio/mp4" },
    }).audio?.contentType,
    "audio/mp4",
  );
  // A recorder also names its codec.
  for (
    const [sent, read] of [
      ["audio/webm;codecs=opus", "audio/webm"],
      ["audio/mp4; codecs=mp4a.40.2", "audio/mp4"],
    ]
  ) {
    assertEquals(
      parseInteractiveSource({
        audio: { data: "recording", contentType: sent },
      }).audio?.contentType,
      read,
    );
  }
  for (
    const value of [
      null,
      { text: {} },
      { text: " " },
      { text: "x".repeat(16001) },
      { text: "20 dinner", currency: 3 },
      { text: "20 dinner", date: "2026-02-30" },
      { text: "20 dinner", attachments: {} },
      { text: "20 dinner", image: "data" },
      { image: {} },
      { image: { data: "", contentType: "image/jpeg" } },
      { image: { data: "receipt", contentType: "application/pdf" } },
      { image: { data: "x".repeat(16000001), contentType: "image/jpeg" } },
      { audio: { data: "audio", contentType: "text/plain" } },
      { audio: { data: "audio", contentType: "text/plain;audio/webm" } },
    ]
  ) {
    let rejected = false;
    try {
      parseInteractiveSource(value);
    } catch {
      rejected = true;
    }
    assertEquals(rejected, true);
  }
});

Deno.test("interactive: camera and gallery images accept accompanying instructions", () => {
  for (
    const contentType of [
      "image/jpeg",
      "image/png",
      "image/webp",
      "image/heic",
      "image/heif",
    ]
  ) {
    const image = { data: "cmVjZWlwdA==", contentType };
    assertEquals(parseInteractiveSource({ image }), { image });
    assertEquals(parseInteractiveSource({ image, text: "旅行の財布に記録" }), {
      image,
      text: "旅行の財布に記録",
    });
  }
});

Deno.test("interactive: clarification choices are trimmed and remain distinct", () => {
  assertEquals(
    parseInteractiveQuestion({
      question: " 財布？ ",
      choices: [" 旅行 ", " 現金 "],
    }).choices,
    ["旅行", "現金"],
  );
  let rejected = false;
  try {
    parseInteractiveQuestion({
      question: "財布？",
      choices: ["旅行", " 旅行 "],
    });
  } catch {
    rejected = true;
  }
  assertEquals(rejected, true);
});

Deno.test(
  "interactive categories: saved corrections apply to the agreed reading without rewriting financial fields",
  async () => {
    const original = transaction({
      description: "パンと牛乳",
      category: "restaurants",
    });
    const result = await runInteractiveTransactionAnalysis({
      source: { text: "パンと牛乳 70 USD" },
      request: { version: 1, answers: [] },
      context,
      categoryContext: {
        allowedExpenseSet: new Set(context.expenseCategories),
        allowedIncomeSet: new Set(context.incomeCategories),
        preferences: [],
        remaps: [],
        confirmedPreferences: [
          {
            transaction_type: "expense",
            match_key: "パンと牛乳",
            category_name: "groceries",
            use_count: 1,
            last_used_at: null,
            is_user_confirmed: true,
          },
        ],
      },
      // The second reader infers another label: two inferred labels never
      // block, and the user's saved correction decides the category.
      complete: async (_phase, model) =>
        ready(model === FIRST ? original : { ...original, category: "other" }),
    });
    assertEquals(result.requireCorrection, false);
    if (result.requireCorrection) throw new Error("unexpected clarification");
    assertEquals(result.items[0].category, "groceries");
    assertEquals(result.items[0].amount, 70);
    assertEquals(result.items[0].currency, "USD");
    assertEquals(result.items[0].merchant, original.merchant);
    assertEquals(result.items[0].transactionTime, original.transactionTime);
    assertEquals(result.items[0].destination.accountId, "usd-wallet");
  },
);

Deno.test(
  "interactive categories: explicit valid categories beat both saved corrections and remaps",
  async () => {
    const original = transaction({
      category: "other",
      explicitFields: [...transaction().explicitFields, "category"],
    });
    const categoryContext = {
      allowedExpenseSet: new Set(context.expenseCategories),
      allowedIncomeSet: new Set(context.incomeCategories),
      preferences: [],
      confirmedPreferences: [
        {
          transaction_type: "expense",
          match_key: "晚餐",
          category_name: "restaurants",
          use_count: 1,
          last_used_at: null,
          is_user_confirmed: true,
        },
      ],
      remaps: [
        {
          transaction_type: "expense",
          from_category_name: "other",
          to_category_name: "groceries",
          use_count: 1,
          last_used_at: null,
        },
      ],
    };
    const result = await runInteractiveTransactionAnalysis({
      source: { text: "Use other for this transaction" },
      request: { version: 1, answers: [] },
      context,
      categoryContext,
      complete: async () => ready(original),
    });
    if (result.requireCorrection) throw new Error("unexpected clarification");
    assertEquals(result.items[0].category, "other");
    // A category the user stated is an instruction: a reader that reads a
    // different one disagrees, and both take a second look.
    const models: string[] = [];
    const contested = await runInteractiveTransactionAnalysis({
      source: { text: "Use other for this transaction" },
      request: { version: 1, answers: [] },
      context,
      categoryContext,
      complete: async (_phase, model, payload) => {
        models.push(model);
        const again = "serverFeedback" in payload;
        if (again) {
          assertEquals(
            (payload.serverFeedback as { disagreement: string[] }).disagreement,
            ["category"],
          );
        }
        return ready(
          model === SECOND && !again
            ? { ...original, category: "groceries" }
            : original,
        );
      },
    });
    assertEquals(models, [FIRST, SECOND, FIRST, SECOND]);
    if (contested.requireCorrection) throw new Error("unexpected clarification");
    assertEquals(contested.items[0].category, "other");
  },
);

Deno.test(
  "interactive categories: opposite remaps apply exactly once and a question withholds every item",
  async () => {
    for (const approved of [true, false]) {
      const result = await runInteractiveTransactionAnalysis({
        source: { text: "食料品と夕食" },
        request: { version: 1, answers: [] },
        context,
        categoryContext: {
          allowedExpenseSet: new Set(context.expenseCategories),
          allowedIncomeSet: new Set(context.incomeCategories),
          preferences: [],
          remaps: [
            {
              transaction_type: "expense",
              from_category_name: "groceries",
              to_category_name: "restaurants",
              use_count: 1,
              last_used_at: null,
            },
            {
              transaction_type: "expense",
              from_category_name: "restaurants",
              to_category_name: "groceries",
              use_count: 1,
              last_used_at: null,
            },
          ],
        },
        complete: async (_phase, model) =>
          approved || model === FIRST
            ? ready(transaction(), transaction({ category: "restaurants" }))
            : {
              decision: "correction",
              asksForDestination: false,
              field: "category",
              reason: "ambiguous_explicit",
              evidence: { source: "text", quote: "食料品と夕食" },
              question: "どの分類にしますか？",
              choices: ["食料品に分類する", "外食に分類する"],
            },
      });
      assertEquals(result.requireCorrection, !approved);
      assertEquals(
        result.items.map((item) => (item as { category: string }).category),
        approved ? ["restaurants", "groceries"] : [],
      );
    }
  },
);

