import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { FakeTime } from "https://deno.land/std@0.224.0/testing/time.ts";
import type { InteractiveContext } from "../shared/interactive-transaction-contract.ts";
import {
  type InteractiveCompletionOptions,
  type InteractiveDiagnostic,
  INTERACTIVE_FALLBACK_MODEL,
  INTERACTIVE_READER_MODEL,
  InteractiveClarificationError,
  InteractiveModelResponseError,
  interactiveTiming,
  runInteractiveTransactionAnalysis,
} from "../shared/interactive-transaction-analysis.ts";
import { mergeAllowedCategories } from "../shared/user-categories.ts";

// Interactive analysis reads every entry twice, in parallel, with the same
// fast model, and saves only what both readings agree on. The slower model
// reads only when the fast one fails or does not answer. These tests script
// each reading (and its latency or failure) and assert what is decided, from
// which readings, by which model, and when.

// The two readings of one entry.
const FIRST = "first";
const SECOND = "second";
const READER = INTERACTIVE_READER_MODEL;
const FALLBACK = INTERACTIVE_FALLBACK_MODEL;

const context: InteractiveContext = {
  userId: "me",
  defaultSpaceId: "personal",
  defaultWalletId: "eur-wallet",
  currency: "EUR",
  date: "2026-12-10",
  language: "ar",
  expenseCategories: ["groceries", "restaurants", "other"],
  incomeCategories: ["salary", "other"],
  spaces: [
    { id: "personal", name: "Personal", isPortfolio: false, members: [] },
    {
      id: "flat",
      name: "شقة",
      isPortfolio: false,
      members: [
        { userId: "me", name: "أنا" },
        { userId: "sara", name: "سارة" },
      ],
    },
  ],
  wallets: [
    { id: "eur-wallet", name: "نقد", currency: "EUR", spaceId: "personal" },
    { id: "usd-wallet", name: "Travel", currency: "USD", spaceId: "personal" },
  ],
};
const TEXT = "دفعت ١٬٢٣٤٫٥٠ يورو في كارفور";

const item = (overrides: Record<string, unknown> = {}) => ({
  type: "expense",
  amount: 1234.5,
  category: "groceries",
  merchant: "كارفور",
  description: "مشتريات البقالة",
  breakdown: ["خبز ٢٫٥٠", "حليب ٣٫٠٠"],
  explicitFields: ["amount", "merchant"],
  ...overrides,
});
/** A reading that accounts for everything in the source. */
const ready = (...items: unknown[]) => ({
  decision: "ready",
  sourceReview: { transactionCount: items.length, unrepresented: [] },
  items,
});
const asks = (overrides: Record<string, unknown> = {}) => ({
  decision: "correction",
  question: "كم كان المبلغ؟",
  choices: ["١٬٢٣٤٫٥٠ يورو", "١٢٣٫٤٥ يورو"],
  field: "amount",
  reason: "ambiguous_explicit",
  asksForDestination: false,
  evidence: { source: "text", quote: "١٬٢٣٤٫٥٠" },
  ...overrides,
});
const providerError = (status: number, retryAfterMs?: number) =>
  Object.assign(new Error("private provider error"), {
    status,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });

interface Call {
  /** Which reading the call was for. */
  model: string;
  /** The model that was asked. */
  served: string;
  payload: Record<string, unknown>;
  options?: InteractiveCompletionOptions;
  at: number;
}
type Reply = unknown | ((call: Call) => unknown);
/** Per model: one reply, or one per attempt (the last one repeats). */
type Script = Record<string, Reply | { attempts: Reply[] }>;

/** A reply that arrives after `ms`, unless the reader is cancelled first. */
const after = (ms: number, reply: unknown) => (call: Call) =>
  new Promise((resolve, reject) => {
    const signal = call.options?.signal;
    const timer = setTimeout(
      () => (reply instanceof Error ? reject(reply) : resolve(reply)),
      ms,
    );
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

function analysis(script: Script, extra: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const diagnostics: InteractiveDiagnostic[] = [];
  const seen: Record<string, number> = {};
  const promise = runInteractiveTransactionAnalysis({
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    source: { text: TEXT },
    request: { version: 1, answers: [] },
    context,
    complete: async (phase, model, payload, options) => {
      assertEquals(phase, "read");
      const slot = options?.slim ? SECOND : FIRST;
      const call = {
        model: slot,
        served: model,
        payload,
        options,
        at: Date.now(),
      };
      calls.push(call);
      const entry = script[slot];
      const attempt = (seen[slot] = (seen[slot] ?? 0) + 1);
      const scripted =
        entry && typeof entry === "object" && "attempts" in entry
          ? (entry.attempts as Reply[])[
              Math.min(attempt, (entry.attempts as Reply[]).length) - 1
            ]
          : entry;
      const reply =
        typeof scripted === "function" ? await scripted(call) : scripted;
      if (reply instanceof Error) throw reply;
      return reply;
    },
    ...extra,
  }) as Promise<Record<string, unknown>>;
  return {
    promise,
    calls,
    diagnostics,
    models: () => calls.map((call) => call.model),
  };
}

async function analyze(script: Script, extra: Record<string, unknown> = {}) {
  const run = analysis(script, extra);
  return { ...run, result: await run.promise };
}

/** Runs to completion under fake time; `at` is when the request settled. */
async function timed(script: Script, extra: Record<string, unknown> = {}) {
  const time = new FakeTime(0);
  try {
    const run = analysis(script, extra);
    let at = -1;
    let result: Record<string, unknown> | undefined;
    let error: unknown;
    run.promise.then(
      (value) => {
        result = value;
        at = Date.now();
      },
      (reason) => {
        error = reason;
        at = Date.now();
      },
    );
    for (let elapsed = 0; at < 0 && elapsed < 200_000; elapsed += 50) {
      await time.tickAsync(50);
    }
    return { ...run, result, error, at };
  } finally {
    time.restore();
  }
}

const feedbackOf = (call: Call) =>
  call.payload.serverFeedback as
    | { disagreement?: string[]; notes?: string[]; issues?: unknown[] }
    | undefined;
const items = (result: Record<string, unknown>) =>
  result.items as Array<Record<string, unknown>>;

const HEDGE = interactiveTiming({ text: TEXT }).hedgeMs;
const feedbackAt = (calls: Call[], index: number) => feedbackOf(calls[index]);

Deno.test(
  "quorum: two readings by the fast model agree in one round, with no further call",
  async () => {
    assert(READER !== FALLBACK);
  const { result, models, calls } = await analyze({
    [FIRST]: ready(item()),
    // The second reader leaves wording out; free text is not compared.
    [SECOND]: ready(item({ description: undefined, breakdown: undefined })),
  });
  assertEquals(models(), [FIRST, SECOND]);
  assertEquals(result.requireCorrection, false);
  assertEquals(result.approvalPath, "quorum");
  assertEquals(result.interactiveVersion, 1);
  const [saved] = items(result);
  assertEquals(saved.amount, 1234.5);
  assertEquals(saved.currency, "EUR");
  assertEquals(saved.date, "2026-12-10");
  // Wording comes from the first reader.
  assertEquals(saved.description, "مشتريات البقالة");
  assertEquals(saved.breakdown, ["خبز ٢٫٥٠", "حليب ٣٫٠٠"]);
  // Neither reader is told anything about the other.
  for (const call of calls) assertEquals("serverFeedback" in call.payload, false);
  // Only the first reading is asked to write the category and wording,
    // and the slower model is not involved.
    assertEquals(calls.map((call) => call.options?.slim), [false, true]);
    assertEquals(calls.map((call) => call.served), [READER, READER]);
  // Merchant evidence is not part of a reading; the endpoint reads it apart.
  assertEquals("merchantVerdicts" in result, false);
});

const monthly = {
  isRecurring: true,
  recurrence_rule: {
    frequency: "monthly",
    interval: 1,
    anchor_date: "2026-12-10",
  },
};
const differences: Array<[string, Record<string, unknown>, string[]]> = [
  ["amount", { amount: 1234.49 }, ["amount"]],
  ["type", { type: "income", category: "salary" }, ["type"]],
  [
    "currency",
    { currency: "USD", explicitFields: ["amount", "merchant", "currency"] },
    ["currency", "wallet"],
  ],
  [
    "date",
    { date: "2026-12-09", explicitFields: ["amount", "merchant", "date"] },
    ["date"],
  ],
  [
    "time",
    {
      transactionTime: "08:15:00",
      explicitFields: ["amount", "merchant", "transactionTime"],
    },
    ["transactionTime"],
  ],
  [
    "wallet",
    { walletId: "usd-wallet", explicitFields: ["amount", "merchant", "walletId"] },
    ["currency", "wallet"],
  ],
  [
    "explicitly unassigned wallet",
    { walletId: null, explicitFields: ["amount", "merchant", "walletId"] },
    ["wallet"],
  ],
  [
    "recurrence",
    { ...monthly, explicitFields: ["amount", "merchant", "isRecurring"] },
    ["isRecurring", "recurrence_rule"],
  ],
];
for (const [name, change, fields] of differences) {
  Deno.test(`quorum: a different ${name} is never saved; both models take one second look`, async () => {
    for (const converges of [FIRST, SECOND]) {
      // On the second look one model comes round to the other's reading.
      const settled = item(converges === FIRST ? change : {});
      const { result, models, calls } = await analyze({
        [FIRST]: { attempts: [ready(item()), ready(settled)] },
        [SECOND]: { attempts: [ready(item(change)), ready(settled)] },
      });
      assertEquals(models(), [FIRST, SECOND, FIRST, SECOND]);
      assertEquals(result.requireCorrection, false);
      assertEquals(result.approvalPath, "quorum_second_look");
      assertEquals(items(result)[0].amount, settled.amount);
      assertEquals(items(result)[0].type, settled.type);
      // The second look learns which fields were in question, never a value.
      for (const index of [2, 3]) {
        assertEquals(feedbackAt(calls, index)?.disagreement, fields);
        assertEquals(
          JSON.stringify(feedbackAt(calls, index)).includes("1234"),
          false,
        );
      }
    }
    // When they still read it differently, nothing is saved, and they are
    // not asked a third time.
    const unresolved = analysis({
      [FIRST]: ready(item()),
      [SECOND]: ready(item(change)),
    });
    await assertRejects(() => unresolved.promise, InteractiveClarificationError);
    assertEquals(unresolved.models(), [FIRST, SECOND, FIRST, SECOND]);
  });
}

Deno.test("quorum: a transaction one reader missed is never saved without it", async () => {
  const second = item({
    amount: 20,
    merchant: undefined,
    explicitFields: ["amount"],
  });
  const { result, models, calls } = await analyze({
    [FIRST]: { attempts: [ready(item()), ready(item(), second)] },
    [SECOND]: ready(item(), second),
  });
  assertEquals(models(), [FIRST, SECOND, FIRST, SECOND]);
  assertEquals(feedbackAt(calls, 2)?.disagreement, ["itemCount"]);
  assertEquals(items(result).map((entry) => entry.amount), [1234.5, 20]);
});

Deno.test("quorum: readers may list the same transactions in a different order", async () => {
  const coffee = item({
    amount: 5,
    merchant: "مقهى",
    description: "قهوة",
  });
  const { result, models } = await analyze({
    [FIRST]: ready(item(), coffee),
    [SECOND]: ready(coffee, item()),
  }, { source: { text: `${TEXT} ثم ٥ في مقهى` } });
  assertEquals(models(), [FIRST, SECOND]);
  // The saved order and wording are the first reader's.
  assertEquals(items(result).map((entry) => entry.amount), [1234.5, 5]);
  assertEquals(items(result).map((entry) => entry.merchant), ["كارفور", "مقهى"]);
});

Deno.test("quorum: amounts are compared exactly, without an assumed minor unit", async () => {
  const same = await analyze({
    [FIRST]: ready(item({ amount: 1234.5 })),
    [SECOND]: ready(item({ amount: 1234.50 })),
  });
  assertEquals(same.models(), [FIRST, SECOND]);
  const yen = { ...context, currency: "JPY", defaultWalletId: null };
  const different = analysis({
    [FIRST]: ready(item({ amount: 1234 })),
    [SECOND]: ready(item({ amount: 1235 })),
  }, { context: yen });
  await assertRejects(() => different.promise, InteractiveClarificationError);
});

Deno.test("quorum: a category blocks only when both readings say the user stated one, and differ", async () => {
  const stated = (category: string) =>
    item({ category, explicitFields: ["amount", "merchant", "category"] });
  // Two inferred labels, or one reading marking its label as stated, are a
  // judgement: the first reading's category is the one kept.
  for (
    const [first, second, saved] of [
      [item(), item({ category: "other" }), "groceries"],
      [stated("other"), item(), "other"],
      [item(), stated("other"), "groceries"],
      [stated("other"), stated("other"), "other"],
    ] as const
  ) {
    const run = await analyze({ [FIRST]: ready(first), [SECOND]: ready(second) });
    assertEquals(run.models(), [FIRST, SECOND]);
    assertEquals(items(run.result)[0].category, saved);
  }
  // Both say the user named a category, and name different ones.
  const contested = await analyze({
    [FIRST]: { attempts: [ready(stated("other")), ready(stated("groceries"))] },
    [SECOND]: ready(stated("groceries")),
  });
  assertEquals(contested.models(), [FIRST, SECOND, FIRST, SECOND]);
  assertEquals(feedbackAt(contested.calls, 2)?.disagreement, ["category"]);
  assertEquals(items(contested.result)[0].category, "groceries");
});

const named = (category: string, overrides: Record<string, unknown> = {}) =>
  item({
    category,
    explicitFields: ["amount", "merchant", "category"],
    ...overrides,
  });
const asksCategory = asks({
  question: "أي فئة؟",
  choices: ["البقالة", "المطاعم"],
  field: "category",
});

Deno.test("contested category: readings that only keep naming different categories are saved unclassified, without a question", async () => {
  const script = {
    [FIRST]: ready(named("groceries")),
    [SECOND]: ready(named("restaurants")),
  };
  // Also once the user has answered something else, and with the setting
  // that lets other disagreements be asked about.
  for (const answers of [[], [{ question: "متى؟", answer: "اليوم" }]]) {
    const { result, models, calls } = await analyze(script, {
      request: { version: 1, answers },
      askWhenReadingsDisagree: true,
    });
    assertEquals(models(), [FIRST, SECOND, FIRST, SECOND]);
    assertEquals(feedbackAt(calls, 2)?.disagreement, ["category"]);
    assertEquals(result.requireCorrection, false);
    assertEquals(result.approvalPath, "quorum_category_contested");
    const [saved] = items(result);
    assertEquals(
      [saved.type, saved.amount, saved.currency, saved.date, saved.merchant],
      ["expense", 1234.5, "EUR", "2026-12-10", "كارفور"],
    );
    // Neither label is the user's word, so neither is kept or marked as it.
    assertEquals(saved.category, "other");
    assertEquals(saved.explicitFields, ["amount", "merchant"]);
  }
  // Whichever reading is the first one, the outcome is the same.
  const swapped = await analyze({
    [FIRST]: script[SECOND],
    [SECOND]: script[FIRST],
  });
  assertEquals(items(swapped.result)[0].category, "other");
});

Deno.test("contested category: a second look that fails, has no time left, asks about the category or names an unknown one never blocks", async () => {
  const unusable: Array<[string, Reply]> = [
    ["provider failure", providerError(503)],
    ["question", asksCategory],
    // Its evidence is not in the source, so it could not be shown.
    ["ungrounded question", { ...asksCategory, evidence: { source: "text", quote: "x" } }],
    ["unknown category", ready(named("presents"))],
  ];
  for (const [name, reply] of unusable) {
    for (const both of [false, true]) {
      const { result, models } = await analyze({
        [FIRST]: { attempts: [ready(named("groceries")), reply] },
        [SECOND]: both
          ? { attempts: [ready(named("restaurants")), reply] }
          : ready(named("restaurants")),
      });
      assertEquals(models(), [FIRST, SECOND, FIRST, SECOND], name);
      assertEquals(result.requireCorrection, false, name);
      assertEquals(items(result)[0].category, "other", name);
      assertEquals(items(result)[0].amount, 1234.5, name);
    }
  }
  const late = await analyze(
    { [FIRST]: ready(named("groceries")), [SECOND]: ready(named("restaurants")) },
    { timing: { deadlineAt: Date.now() + 500 } },
  );
  assertEquals(late.models(), [FIRST, SECOND]);
  assertEquals(items(late.result)[0].category, "other");
});

Deno.test("contested category: a second look that questions anything else still decides as before", async () => {
  // It is unsure about the amount: the user is asked.
  const asked = await analyze({
    [FIRST]: { attempts: [ready(named("groceries")), asks()] },
    [SECOND]: ready(named("restaurants")),
  });
  assertEquals(asked.result.requireCorrection, true);
  assertEquals(items(asked.result), []);
  // It reports a detail nothing represents, also asks for a wallet, or
  // cannot be recorded for another reason: nothing is saved.
  for (const reply of [
    {
      ...ready(named("groceries")),
      sourceReview: { transactionCount: 2, unrepresented: ["٥ قهوة"] },
    },
    { ...asksCategory, asksForDestination: true },
    ready(named("presents", { amount: -1 })),
  ]) {
    const { promise } = analysis({
      [FIRST]: { attempts: [ready(named("groceries")), reply] },
      [SECOND]: ready(named("restaurants")),
    });
    await assertRejects(() => promise, InteractiveClarificationError);
  }
});

Deno.test("contested category: only the contested item changes; categories both readings agree on are kept, in any order", async () => {
  const coffee = (category: string) => named(category, { amount: 5, merchant: "مقهى" });
  // Same amount, so only the category tells these two apart.
  const book = named("shopping", { amount: 5, merchant: "مكتبة" });
  const inferred = item({ amount: 9, category: "restaurants" });
  const shopping = {
    ...context,
    expenseCategories: [...context.expenseCategories, "shopping"],
  };
  const { result } = await analyze(
    {
      [FIRST]: ready(coffee("groceries"), book, inferred),
      [SECOND]: ready(book, inferred, coffee("restaurants")),
    },
    { context: shopping },
  );
  assertEquals(
    items(result).map((entry) => [entry.amount, entry.merchant, entry.category]),
    [
      [5, "مقهى", "other"],
      [5, "مكتبة", "shopping"],
      [9, "كارفور", "restaurants"],
    ],
  );
  assertEquals(
    items(result).map((entry) =>
      (entry.explicitFields as string[]).includes("category"),
    ),
    [false, true, false],
  );
  // With equal amounts, the merchant tells which items belong together.
  const book2 = (category: string) => named(category, { amount: 5, merchant: "مكتبة" });
  const crossed = await analyze(
    {
      [FIRST]: ready(coffee("groceries"), book2("shopping")),
      [SECOND]: ready(coffee("shopping"), book2("restaurants")),
    },
    { context: shopping },
  );
  assertEquals(
    items(crossed.result).map((entry) => entry.category),
    ["other", "other"],
  );
  // A merchant missing from both is not a shared one: the category tells.
  const unnamed = (category: string) =>
    named(category, { amount: 5, merchant: null, explicitFields: ["amount", "category"] });
  const gaps = await analyze(
    {
      [FIRST]: ready(unnamed("groceries"), book2("shopping"), named("groceries", { amount: 9 })),
      [SECOND]: ready(coffee("groceries"), unnamed("shopping"), named("restaurants", { amount: 9 })),
    },
    { context: shopping },
  );
  assertEquals(
    items(gaps.result).map((entry) => entry.category),
    ["groceries", "shopping", "other"],
  );
  // Several contested items do not block each other.
  const several = await analyze({
    [FIRST]: ready(named("groceries"), coffee("groceries")),
    [SECOND]: ready(named("restaurants"), coffee("other")),
  });
  assertEquals(
    items(several.result).map((entry) => [entry.amount, entry.category]),
    [[1234.5, "other"], [5, "other"]],
  );
});

Deno.test("contested category: an unusable category never hides what else a second look changed", async () => {
  const unknown = (overrides: Record<string, unknown> = {}) =>
    named("presents", overrides);
  const changed: Array<[string, unknown]> = [
    ["amount", ready(unknown({ amount: 1.5 }))],
    [
      "currency",
      ready(unknown({
        currency: "USD",
        explicitFields: ["amount", "merchant", "category", "currency"],
      })),
    ],
    // The label of the other type is what makes its category unusable.
    ["type", ready(named("groceries", { type: "income" }))],
    ["item count", ready(unknown(), item({ amount: 20 }))],
    [
      "unrepresented instruction",
      {
        ...ready(unknown()),
        sourceReview: { transactionCount: 1, unrepresented: ["قسمة مع سارة"] },
      },
    ],
  ];
  for (const [name, reply] of changed) {
    for (const slot of [FIRST, SECOND]) {
      const other = slot === FIRST ? SECOND : FIRST;
      const { promise } = analysis({
        [slot]: { attempts: [ready(named("groceries")), reply] },
        [other]: ready(named("restaurants")),
      });
      await assertRejects(() => promise, InteractiveClarificationError, undefined, `${name}, ${slot}`);
    }
  }
  // Both move to another amount: that is the amount they agree on.
  const moved = await analyze({
    [FIRST]: { attempts: [ready(named("groceries")), ready(unknown({ amount: 1.5 }))] },
    [SECOND]: { attempts: [ready(named("restaurants")), ready(unknown({ amount: 1.5 }))] },
  });
  assertEquals(items(moved.result).map((entry) => [entry.amount, entry.category]), [[1.5, "other"]]);
  // They swap a disputed amount: still disputed.
  const crossed = analysis({
    [FIRST]: {
      attempts: [
        ready(named("groceries", { amount: 15 })),
        ready(named("groceries", { amount: 1.5 })),
      ],
    },
    [SECOND]: {
      attempts: [
        ready(named("restaurants", { amount: 1.5 })),
        ready(unknown({ amount: 15 })),
      ],
    },
  });
  await assertRejects(() => crossed.promise, InteractiveClarificationError);
});

Deno.test("contested category: an unusable label never makes the other reading's label win, whichever reader names it", async () => {
  const unknown = ready(named("presents"));
  for (const [left, right] of [
    ["groceries", "restaurants"],
    ["restaurants", "groceries"],
  ]) {
    for (const slot of [FIRST, SECOND]) {
      const other = slot === FIRST ? SECOND : FIRST;
      // It names one on its second look only, or on both.
      for (const attempts of [[ready(named(left)), unknown], [unknown]]) {
        const { result } = await analyze({
          [slot]: { attempts },
          [other]: ready(named(right)),
        });
        assertEquals(result.requireCorrection, false);
        const [saved] = items(result);
        assertEquals([saved.amount, saved.category], [1234.5, "other"]);
        assertEquals(saved.explicitFields, ["amount", "merchant"]);
      }
    }
  }
});

Deno.test("quorum: a category the server cannot use gets a second look, then leaves the entry unclassified instead of failing it", async () => {
  const unknown = ready(named("presents"));
  const repaired = await analyze({
    [FIRST]: { attempts: [unknown, ready(named("restaurants"))] },
    [SECOND]: ready(named("restaurants")),
  });
  assertEquals(repaired.models(), [FIRST, SECOND, FIRST]);
  assertEquals(items(repaired.result)[0].category, "restaurants");
  const never = await analyze({ [FIRST]: unknown, [SECOND]: unknown });
  assertEquals(never.models(), [FIRST, SECOND, FIRST, SECOND]);
  const [saved] = items(never.result);
  assertEquals([saved.amount, saved.category], [1234.5, "other"]);
  assertEquals((saved.explicitFields as string[]).includes("category"), false);
  // Without an unclassified category to fall back to, it fails as before.
  const { promise } = analysis(
    { [FIRST]: unknown, [SECOND]: unknown },
    { context: { ...context, expenseCategories: ["groceries"] } },
  );
  await assertRejects(() => promise, InteractiveClarificationError);
});

Deno.test("category question: it is looked at again before it is ever shown, and the entry is saved once both readings return it", async () => {
  const unmatched = ready(item({ category: "other" }));
  for (const askers of [[FIRST], [SECOND], [FIRST, SECOND]]) {
    const script = Object.fromEntries(
      [FIRST, SECOND].map((slot) => [
        slot,
        askers.includes(slot) ? { attempts: [asksCategory, unmatched] } : unmatched,
      ]),
    );
    const { result, models, calls } = await analyze(script);
    assertEquals(models(), [FIRST, SECOND, ...askers]);
    const notes = JSON.stringify(feedbackAt(calls, 2)?.notes);
    assertEquals(notes.includes("asked about the category"), true);
    assertEquals(result.requireCorrection, false);
    assertEquals(result.approvalPath, "quorum_second_look");
    assertEquals(
      items(result).map((entry) => [entry.amount, entry.category]),
      [[1234.5, "other"]],
    );
  }
});

Deno.test("category question: nothing is saved on one reading, and doubt about anything else is still asked about or refused", async () => {
  const entry = ready(item({ category: "other" }));
  // A reading that never returns the transaction leaves its amount read once.
  for (const script of [
    { [FIRST]: asksCategory, [SECOND]: entry },
    { [FIRST]: entry, [SECOND]: asksCategory },
    { [FIRST]: asksCategory, [SECOND]: asksCategory },
  ]) {
    const { result, models } = await analyze(script);
    assertEquals(models().length > 2, true);
    assertEquals(result.requireCorrection, true);
    assertEquals(items(result), []);
  }
  // The second look turns to the amount: that is what the user is asked.
  const amount = await analyze({
    [FIRST]: { attempts: [asksCategory, asks()] },
    [SECOND]: entry,
  });
  assertEquals((amount.result.correction as Record<string, unknown>).question, asks().question);
  // The other reading asks about the amount from the start.
  const beside = await analyze({
    [FIRST]: { attempts: [asksCategory, entry] },
    [SECOND]: asks(),
  });
  assertEquals((beside.result.correction as Record<string, unknown>).question, asks().question);
  for (const second of [
    ready(item({ category: "other", amount: 12345 })),
    ready(item({ category: "other" }), item({ amount: 20 })),
    { ...entry, sourceReview: { transactionCount: 1, unrepresented: ["قسمة مع سارة"] } },
  ]) {
    const { promise } = analysis({
      [FIRST]: { attempts: [asksCategory, second] },
      [SECOND]: entry,
    });
    await assertRejects(() => promise, InteractiveClarificationError);
  }
});

Deno.test("category question: when its second look fails it is still the reader's answer, not a failure", async () => {
  const failing = { attempts: [asksCategory, providerError(503)] };
  for (const script of [
    { [FIRST]: failing, [SECOND]: ready(item()) },
    { [FIRST]: ready(item()), [SECOND]: failing },
    { [FIRST]: failing, [SECOND]: failing },
  ]) {
    const { result } = await analyze(script);
    assertEquals(result.requireCorrection, true);
    assertEquals(items(result), []);
    assertEquals((result.correction as Record<string, unknown>).question, asksCategory.question);
  }
  // A question about the amount always goes first, also when the category is
  // asked about again.
  for (const category of [failing, asksCategory]) {
    for (const script of [
      { [FIRST]: category, [SECOND]: asks() },
      { [FIRST]: asks(), [SECOND]: category },
    ]) {
      const { result } = await analyze(script);
      assertEquals((result.correction as Record<string, unknown>).question, asks().question);
    }
  }
});

Deno.test("unmatched category: when no second look replaces it, the reading still counts for everything else", async () => {
  const unknown = (overrides: Record<string, unknown> = {}) =>
    ready(named("presents", overrides));
  for (const slot of [FIRST, SECOND]) {
    const other = slot === FIRST ? SECOND : FIRST;
    for (const then of [providerError(503), asksCategory]) {
      const { result } = await analyze({
        [slot]: { attempts: [unknown(), then] },
        [other]: ready(named("restaurants")),
      });
      assertEquals(result.requireCorrection, false);
      assertEquals(
        items(result).map((entry) => [entry.amount, entry.category]),
        [[1234.5, "other"]],
      );
      // Only what both readings returned: any other difference, and any
      // instruction left over, still holds it back.
      for (const first of [
        unknown({ amount: 20 }),
        unknown({ type: "income" }),
        unknown({ date: "2026-12-09", explicitFields: ["amount", "merchant", "category", "date"] }),
        unknown({ transactionTime: "08:00:00", explicitFields: ["amount", "merchant", "category", "transactionTime"] }),
        unknown({ currency: "USD", explicitFields: ["amount", "merchant", "category", "currency"] }),
        { ...unknown(), sourceReview: { transactionCount: 1, unrepresented: ["قسمة مع سارة"] } },
      ]) {
        const { promise } = analysis({
          [slot]: { attempts: [first, then] },
          [other]: ready(named("restaurants")),
        });
        // Nothing is saved: it fails or, where the reader asked, asks.
        const held = await promise.catch((error) => error);
        assert(
          held instanceof InteractiveClarificationError ||
            (held.requireCorrection === true && held.items.length === 0),
        );
      }
    }
  }
});

// The catalog the server really builds: income offers "income" (Other
// Income), and "other" is only supported there.
const catalog = (hidden: string[] = []) => {
  const merged = mergeAllowedCategories({
    customCategories: [],
    hiddenCategories: hidden.map((category_name) => ({
      category_name,
      transaction_type: "income" as const,
    })),
  });
  return {
    context: {
      ...context,
      expenseCategories: merged.expenseCategories,
      incomeCategories: merged.incomeCategories,
    },
    categoryContext: { ...merged, preferences: [], remaps: [] },
  };
};

Deno.test("unmatched category: income and expense are saved unclassified under the real catalog, whoever could not match it", async () => {
  assertEquals(catalog().context.incomeCategories.includes("other"), false);
  for (const [type, general, hidden] of [
    ["expense", "other", []],
    ["income", "income", []],
    ["income", "other", []],
    ["income", "other", ["income"]],
  ] as Array<[string, string, string[]]>) {
    const entry = (category: string, explicit: boolean) =>
      item({
        type,
        category,
        explicitFields: ["amount", "merchant", ...(explicit ? ["category"] : [])],
      });
    const first = await analyze(
      { [FIRST]: ready(entry(general, false)), [SECOND]: ready(entry(general, false)) },
      catalog(hidden),
    );
    assertEquals(first.models(), [FIRST, SECOND]);
    assertEquals(
      items(first.result).map((saved) => [saved.type, saved.amount, saved.category]),
      [[type, 1234.5, general]],
    );
    // A label outside the catalog, called stated or not, by one or both.
    for (const explicit of [false, true]) {
      for (const unknown of [[FIRST], [SECOND], [FIRST, SECOND]]) {
        const { result } = await analyze(
          Object.fromEntries(
            [FIRST, SECOND].map((slot) => [
              slot,
              ready(entry(unknown.includes(slot) ? "هدايا" : general, explicit && unknown.includes(slot))),
            ]),
          ),
          catalog(hidden),
        );
        assertEquals(result.requireCorrection, false);
        const [saved] = items(result);
        assertEquals([saved.type, saved.amount], [type, 1234.5]);
        assert([general, "other"].includes(String(saved.category)), String(saved.category));
      }
    }
    // The amount still has to be agreed.
    const { promise } = analysis(
      {
        [FIRST]: ready(entry(general, false)),
        [SECOND]: ready({ ...entry(general, false), amount: 20 }),
      },
      catalog(hidden),
    );
    await assertRejects(() => promise, InteractiveClarificationError);
  }
});

Deno.test("unmatched category: one the user stated and only one reading recognized is kept, whichever reading that is", async () => {
  const unmatched = (overrides: Record<string, unknown> = {}) =>
    item({ category: "other", ...overrides });
  const readings = [
    [named("restaurants"), unmatched({ amount: 5, merchant: "مقهى" }), unmatched({ amount: 5, merchant: "مكتبة" })],
    [unmatched({ amount: 5, merchant: "مكتبة" }), unmatched(), named("groceries", { amount: 5, merchant: "مقهى" })],
  ];
  for (const [first, second] of [readings, [...readings].reverse()]) {
    const { result, models } = await analyze({
      [FIRST]: ready(...first),
      [SECOND]: ready(...second),
    });
    assertEquals(models(), [FIRST, SECOND]);
    assertEquals(
      Object.fromEntries(items(result).map((entry) => [entry.merchant, entry.category])),
      { "كارفور": "restaurants", "مقهى": "groceries", "مكتبة": "other" },
    );
  }
  // Equal entries nothing tells apart: a category is never put on a guess.
  for (const merchant of [null, "كشك"]) {
    const same = (category: string, explicit: boolean) =>
      item({
        amount: 5,
        merchant,
        category,
        explicitFields: ["amount", ...(explicit ? ["category"] : [])],
      });
    const { result } = await analyze({
      [FIRST]: ready(same("other", false), same("other", false)),
      [SECOND]: ready(same("restaurants", true), same("other", false)),
    });
    assertEquals(
      items(result).map((entry) => [entry.category, entry.explicitFields]),
      [["other", ["amount"]], ["other", ["amount"]]],
    );
  }
  // One merchant written in two ways is still the one entry it can be.
  const spelled = await analyze({
    [FIRST]: ready(unmatched()),
    [SECOND]: ready(named("restaurants", { merchant: "Carrefour" })),
  });
  assertEquals(items(spelled.result)[0].category, "restaurants");
  // One that was only inferred does not replace the first reading's.
  const inferred = await analyze({
    [FIRST]: ready(unmatched()),
    [SECOND]: ready(item({ category: "restaurants" })),
  });
  assertEquals(items(inferred.result)[0].category, "other");
});

Deno.test("category question: without time for a second look the first one is the last", async () => {
  const timing = { deadlineAt: Date.now() + 500 };
  const asked = await analyze(
    { [FIRST]: asksCategory, [SECOND]: ready(item()) },
    { timing },
  );
  assertEquals(asked.models(), [FIRST, SECOND]);
  assertEquals(asked.result.requireCorrection, true);
  const unknown = await analyze(
    { [FIRST]: ready(named("presents")), [SECOND]: ready(named("presents")) },
    { timing },
  );
  assertEquals(unknown.models(), [FIRST, SECOND]);
  assertEquals(items(unknown.result)[0].category, "other");
  // An amount they read differently is still not saved.
  const { promise } = analysis(
    {
      [FIRST]: ready(named("presents")),
      [SECOND]: ready(named("presents", { amount: 20 })),
    },
    { timing },
  );
  await assertRejects(() => promise);
});

for (const [name, change, fields] of differences) {
  Deno.test(`contested category: a different ${name} beside it is still never saved`, async () => {
    const explicit = (change.explicitFields ?? ["amount", "merchant"]) as string[];
    const { promise, calls } = analysis({
      [FIRST]: ready(named("groceries")),
      [SECOND]: ready(
        named("restaurants", {
          ...change,
          explicitFields: [...explicit, "category"],
        }),
      ),
    });
    await assertRejects(() => promise, InteractiveClarificationError);
    assertEquals(feedbackAt(calls, 2)?.disagreement, [...fields, "category"]);
  });
}

Deno.test("quorum: naming the caller as payer of a personal entry is the default, not a disagreement", async () => {
  // The log that prompted this: one reading spelled out that the user paid.
  const { result, models } = await analyze({
    [FIRST]: ready(item()),
    [SECOND]: ready(
      item({
        payerUserId: "me",
        explicitFields: ["amount", "merchant", "payerUserId"],
      }),
    ),
  });
  assertEquals(models(), [FIRST, SECOND]);
  assertEquals(result.requireCorrection, false);
  assertEquals("payerUserId" in items(result)[0], false);
});

Deno.test("quorum: an omitted payer is the caller, exactly as the save resolves it", async () => {
  const shared = {
    spaceId: "flat",
    explicitFields: ["amount", "merchant", "spaceId"],
  };
  const paidBy = (userId: string) =>
    item({
      ...shared,
      payerUserId: userId,
      explicitFields: [...shared.explicitFields, "payerUserId"],
    });
  const { result, models } = await analyze({
    [FIRST]: ready(item(shared)),
    [SECOND]: ready(paidBy("me")),
  });
  assertEquals(models(), [FIRST, SECOND]);
  assertEquals(
    (items(result)[0].destination as { householdId: string }).householdId,
    "flat",
  );
  const other = analysis({
    [FIRST]: ready(item(shared)),
    [SECOND]: ready(paidBy("sara")),
  });
  await assertRejects(() => other.promise, InteractiveClarificationError);
  assertEquals(feedbackAt(other.calls, 2)?.disagreement, ["payerUserId"]);
});

Deno.test("quorum: an explicit split is saved only when both models read the same allocation", async () => {
  const split = (sara: number) =>
    item({
      amount: 70,
      spaceId: "flat",
      customSplits: {
        splitType: "amount",
        memberSplits: [{ userId: "sara", amount: sara }, {
          userId: "me",
          amount: 70 - sara,
        }],
      },
      explicitFields: ["amount", "merchant", "spaceId", "customSplits"],
    });
  const agreed = await analyze({
    [FIRST]: ready(split(50)),
    [SECOND]: ready(split(50)),
  });
  assertEquals(agreed.models(), [FIRST, SECOND]);
  assertEquals(agreed.result.requireCorrection, false);
  const contested = analysis({
    [FIRST]: ready(split(50)),
    [SECOND]: ready(split(20)),
  });
  await assertRejects(() => contested.promise, InteractiveClarificationError);
  assertEquals(feedbackAt(contested.calls, 2)?.disagreement, ["customSplits"]);
});

for (
  const [name, review] of [
    ["reports a detail it could not represent", {
      transactionCount: 1,
      unrepresented: ["وذكّرني غداً"],
    }],
    ["counts another transaction", { transactionCount: 2, unrepresented: [] }],
    ["omits its source review", undefined],
  ] as const
) {
  Deno.test(`quorum: a reading that ${name} never counts, however complete its items look`, async () => {
    const uncovered = { ...ready(item()), sourceReview: review };
    // Only the model whose reading cannot be used looks again.
    const { result, models, calls, diagnostics } = await analyze({
      [FIRST]: { attempts: [uncovered, ready(item())] },
      [SECOND]: ready(item()),
    });
    assertEquals(models(), [FIRST, SECOND, FIRST]);
    assertEquals(result.requireCorrection, false);
    assertEquals(result.approvalPath, "quorum_second_look");
    assert(feedbackAt(calls, 2)?.notes?.[0].includes("did not represent"));
    assertEquals(diagnostics[0], {
      stage: "reading",
      outcome: "unusable",
      fields: ["source_review"],
    });
    // The reported fragment never leaves the server again.
    assertEquals(JSON.stringify(feedbackAt(calls, 2)).includes("ذكّرني"), false);
    // When no reading accounts for the source, nothing is saved or asked.
    const none = analysis({ [FIRST]: uncovered, [SECOND]: uncovered });
    await assertRejects(() => none.promise, InteractiveClarificationError);
    assertEquals(none.models(), [FIRST, SECOND, FIRST, SECOND]);
  });
}

Deno.test("quorum: a reading the server cannot record is not agreement, even when both models return it", async () => {
  // Kuwaiti dinar is named in the source but cannot be recorded.
  const unsupported = ready(
    item({ currency: "KWD", explicitFields: ["amount", "merchant", "currency"] }),
  );
  const { result, models, calls } = await analyze({
    [FIRST]: { attempts: [unsupported, asks({ field: "currency" })] },
    [SECOND]: { attempts: [unsupported, asks({ field: "currency" })] },
  });
  assertEquals(models(), [FIRST, SECOND, FIRST, SECOND]);
  assertEquals(result.requireCorrection, true);
  assertEquals(result.items, []);
  assertEquals(feedbackAt(calls, 2)?.issues, [{
    itemIndex: 0,
    field: "currency",
    reason: "Unsupported native currency",
  }]);
});

Deno.test("quorum: two readers that both need the user's answer ask at once", async () => {
  const { result, models } = await analyze({
    [FIRST]: asks({ question: "ما المبلغ؟" }),
    [SECOND]: asks(),
  });
  assertEquals(models(), [FIRST, SECOND]);
  assertEquals(result.requireCorrection, true);
  assertEquals(result.items, []);
  assertEquals(result.correction, {
      question: "ما المبلغ؟",
    choices: ["١٬٢٣٤٫٥٠ يورو", "١٢٣٫٤٥ يورو"],
    allowCustomResponse: true,
  });
});

Deno.test("quorum: a question only the first reader wanted is reconsidered once before it is shown", async () => {
  const dropped = await analyze({
    [FIRST]: { attempts: [asks(), ready(item())] },
    [SECOND]: ready(item()),
  });
  // Only the asker looks again; on agreement the question is never shown.
  assertEquals(dropped.models(), [FIRST, SECOND, FIRST]);
  assertEquals(feedbackAt(dropped.calls, 2)?.disagreement, ["decision"]);
  assertEquals(dropped.result.requireCorrection, false);
  assertEquals(items(dropped.result)[0].amount, 1234.5);
  const kept = await analyze({ [FIRST]: asks(), [SECOND]: ready(item()) });
  assertEquals(kept.models(), [FIRST, SECOND, FIRST]);
  assertEquals(kept.result.requireCorrection, true);
  assertEquals(kept.result.items, []);
});

Deno.test("quorum: a question only the second reading wanted is reconsidered once too", async () => {
  const kept = await analyze({
    [FIRST]: ready(item()),
    [SECOND]: asks({ question: "أي مبلغ نسجل؟" }),
  });
  assertEquals(kept.models(), [FIRST, SECOND, SECOND]);
  assertEquals(kept.result.requireCorrection, true);
  assertEquals(kept.result.items, []);
  assertEquals(
    (kept.result.correction as { question: string }).question,
    "أي مبلغ نسجل؟",
  );
  const dropped = await analyze({
    [FIRST]: ready(item()),
    [SECOND]: { attempts: [asks(), ready(item())] },
  });
  assertEquals(dropped.models(), [FIRST, SECOND, SECOND]);
  assertEquals(dropped.result.requireCorrection, false);
});

for (
  const [name, question, note] of [
    ["asks about a wallet", asks({ asksForDestination: true }), "wallet or Space"],
    ["classifies itself as a wallet question", asks({ field: "walletId" }), "wallet or Space"],
    ["classifies itself as a Space question", asks({ field: "spaceId" }), "wallet or Space"],
    ["leaves the destination assessment out", asks({ asksForDestination: undefined }), "wallet or Space"],
    ["quotes evidence the source does not contain", asks({ evidence: { source: "text", quote: "نقد" } }), "do not ground"],
    ["claims a missing category", asks({ field: "category", reason: "missing_required" }), "do not ground"],
    ["has a single choice", asks({ choices: ["١٬٢٣٤٫٥٠ يورو"] }), "2-4 distinct choices"],
    ["repeats a choice", asks({ choices: ["أ", "أ"] }), "2-4 distinct choices"],
  ] as const
) {
  Deno.test(`quorum: a question that ${name} is never shown`, async () => {
    // Both readers agreeing on such a question still cannot show it.
    const refused = analysis({ [FIRST]: question, [SECOND]: question });
    await assertRejects(() => refused.promise, InteractiveClarificationError);
    assertEquals(refused.models(), [FIRST, SECOND, FIRST, SECOND]);
    assert(feedbackAt(refused.calls, 2)?.notes?.[0].includes(note));
    // The model that asked it looks again, and can still agree.
    for (const asker of [FIRST, SECOND]) {
      const { result, models } = await analyze({
        [FIRST]: ready(item()),
        [SECOND]: ready(item()),
        [asker]: { attempts: [question, ready(item())] },
      });
      assertEquals(models(), [FIRST, SECOND, asker]);
      assertEquals(result.requireCorrection, false);
    }
  });
}

Deno.test("quorum: a destination conflict is the server's own question, once both readings establish it", async () => {
  const locked = {
    ...context,
    destinationPolicy: {
      spaceLocked: true,
      walletLocked: true,
      pocketLocked: false,
      resolved: false,
    },
  };
  const named = item({
    walletId: "usd-wallet",
    explicitFields: ["amount", "merchant", "walletId"],
  });
  const both = await analyze(
    { [FIRST]: ready(named), [SECOND]: ready(named) },
    { context: locked },
  );
  assertEquals(both.models(), [FIRST, SECOND]);
  assertEquals(both.result.requireCorrection, true);
  const correction = both.result.correction as {
    choices: string[];
    destinationConflict: { kind: string; choices: unknown[] };
  };
  assertEquals(correction.destinationConflict.kind, "wallet");
  assertEquals(correction.choices, ["نقد", "Travel"]);
  // The first reader alone reading a wallet name looks again before the
  // user is interrupted.
  const one = await analyze(
    {
      [FIRST]: { attempts: [ready(named), ready(item())] },
      [SECOND]: ready(item()),
    },
    { context: locked },
  );
  assertEquals(one.models(), [FIRST, SECOND, FIRST]);
  assertEquals(one.result.requireCorrection, false);
  assertEquals(
    (items(one.result)[0].destination as { accountId: string }).accountId,
    "eur-wallet",
  );
});

Deno.test("fallback: one reading alone is never saved, whatever fails", async () => {
  const malformed = new InteractiveModelResponseError();
  // The first reading fails on both models: the second reading saves nothing.
  const alone = analysis({ [FIRST]: malformed, [SECOND]: ready(item()) });
  await assertRejects(() => alone.promise, InteractiveModelResponseError);
  assertEquals(
    alone.calls.map((call) => [call.model, call.served]),
    [[FIRST, READER], [SECOND, READER], [FIRST, FALLBACK]],
  );
});

Deno.test("fallback: a reading the fast model fails is read by the slower model at once", async () => {
  for (
    const failure of [
      providerError(503),
      providerError(429, 9000),
      providerError(400),
      new InteractiveModelResponseError(),
    ]
  ) {
    const { result, calls, at } = await timed({
      [FIRST]: { attempts: [failure, after(3000, ready(item()))] },
      [SECOND]: after(1000, ready(item())),
    });
    // No backoff and no second try on the failing model.
    assertEquals(
      calls.map((call) => [call.model, call.served, call.at]),
      [[FIRST, READER, 0], [SECOND, READER, 0], [FIRST, FALLBACK, 0]],
    );
    // The fallback reads the same blind request.
    assertEquals(calls[2].payload, calls[0].payload);
    assertEquals(result?.requireCorrection, false);
    assertEquals(result?.approvalPath, "quorum_fallback");
    assertEquals(at, 3000);
  }
});

Deno.test("fallback: the slower model is never called while the fast one answers", async () => {
  for (
    const script of [
      { [FIRST]: ready(item()), [SECOND]: ready(item()) },
      { [FIRST]: ready(item()), [SECOND]: ready(item({ amount: 2 })) },
      { [FIRST]: asks(), [SECOND]: ready(item()) },
      { [FIRST]: asks(), [SECOND]: asks() },
    ]
  ) {
    const run = analysis(script);
    await run.promise.catch(() => {});
    assert(run.calls.every((call) => call.served === READER));
  }
});

Deno.test("fallback: a spent deadline is never extended by another model", async () => {
  const spent = await timed({
    [FIRST]: providerError(503),
    [SECOND]: ready(item()),
  }, { timing: { deadlineAt: 500 } });
  assertEquals(spent.models(), [FIRST, SECOND]);
  assert(String((spent.error as Error).message).includes("timed out"));
  assertEquals(spent.at, 0);
});

Deno.test("fallback: attempts are bounded when both models keep failing", async () => {
  const { calls, error } = await timed({
    [FIRST]: providerError(503),
    [SECOND]: providerError(503),
  });
  assertEquals((error as { status: number }).status, 503);
  assertEquals(
    calls.map((call) => [call.model, call.served]).sort(),
    [[FIRST, READER], [FIRST, FALLBACK], [SECOND, READER], [SECOND, FALLBACK]].sort(),
  );
});

Deno.test("tail: an entry is decided when the slower of the two readers answers", async () => {
  const { at, models, result } = await timed({
    [FIRST]: after(1100, ready(item())),
    [SECOND]: after(1900, ready(item())),
  });
  assertEquals(at, 1900);
  assertEquals(models(), [FIRST, SECOND]);
  assertEquals(result?.approvalPath, "quorum");
});

Deno.test("tail: a stalled reader gets a second, concurrent attempt instead of being waited for", async () => {
  // The production incident, replayed: one call takes 36 seconds.
  let stalledCancelled = false;
  const stalled = (call: Call) => {
    call.options?.signal?.addEventListener("abort", () => {
      stalledCancelled = true;
    });
    return after(35_977, ready(item()))(call);
  };
  const { at, calls, result } = await timed({
    [FIRST]: { attempts: [stalled, after(1100, ready(item()))] },
    [SECOND]: after(1900, ready(item())),
  });
  assertEquals(calls.map((call) => [call.model, call.at]), [
    [FIRST, 0],
    [SECOND, 0],
    [FIRST, HEDGE],
  ]);
  // The duplicate is the same blind request.
  assertEquals(calls[2].payload, calls[0].payload);
  assertEquals(at, HEDGE + 1100);
  assertEquals(result?.approvalPath, "quorum_hedged");
  // The stalled call stops as soon as its model has answered.
  assertEquals(stalledCancelled, true);
});

Deno.test("tail: media readings are given longer, and a slow reading is hedged once, then read by the fallback", async () => {
  const source = { image: { data: "pixels", contentType: "image/jpeg" } };
  const { hedgeMs, fallbackMs } = interactiveTiming(source);
  assert(hedgeMs > HEDGE && fallbackMs > hedgeMs);
  const quick = await timed({
    [FIRST]: after(4000, ready(item())),
    [SECOND]: after(5000, ready(item())),
  }, { source });
  assertEquals(quick.models(), [FIRST, SECOND]);
  assertEquals(quick.at, 5000);
  // Both are slow: each gets one duplicate, then the fallback, and the slow
  // originals still count when they answer first.
  const slow = await timed({
    [FIRST]: after(20_000, ready(item())),
    [SECOND]: after(21_000, ready(item())),
  }, { source });
  assertEquals(slow.calls.map((call) => [call.model, call.served, call.at]), [
    [FIRST, READER, 0],
    [SECOND, READER, 0],
    [FIRST, READER, hedgeMs],
    [SECOND, READER, hedgeMs],
    [FIRST, FALLBACK, fallbackMs],
    [SECOND, FALLBACK, fallbackMs],
  ]);
  assertEquals(slow.at, 21_000);
});

Deno.test("tail: a hedge never lowers the bar: one reading's attempts are still one reading", async () => {
  const { at, models, result } = await timed({
    [FIRST]: after(100, ready(item())),
    [SECOND]: after(9000, ready(item())),
  });
  // The first reading arrived at once; approval waits for the second.
  assertEquals(models(), [FIRST, SECOND, SECOND, SECOND]);
  assertEquals(at, 9000);
  assertEquals(result?.requireCorrection, false);
});

Deno.test("tail: a reading the fast model never returns is read by the slower model", async () => {
  const never = after(10_000_000, ready(item()));
  const { at, calls, result } = await timed({
    [FIRST]: after(1000, ready(item())),
    [SECOND]: { attempts: [never, never, after(4000, ready(item()))] },
  });
  const { hedgeMs, fallbackMs } = interactiveTiming({ text: TEXT });
  assertEquals(calls.map((call) => [call.model, call.served, call.at]), [
    [FIRST, READER, 0],
    [SECOND, READER, 0],
    [SECOND, READER, hedgeMs],
    [SECOND, FALLBACK, fallbackMs],
  ]);
  assertEquals(at, fallbackMs + 4000);
  assertEquals(result?.approvalPath, "quorum_fallback");
});

Deno.test("tail: a disagreement costs exactly one more round, started the moment it is known", async () => {
  const { calls, result, at } = await timed({
    [FIRST]: {
      attempts: [after(1000, ready(item({ amount: 2 }))), after(900, ready(item()))],
    },
    [SECOND]: after(1500, ready(item())),
  });
  assertEquals(calls.map((call) => [call.model, call.at]), [
    [FIRST, 0],
    [SECOND, 0],
    [FIRST, 1500],
    [SECOND, 1500],
  ]);
  // The first model's second look agrees with the second model's reading.
  assertEquals(result?.approvalPath, "quorum_second_look");
  assertEquals(items(result!)[0].amount, 1234.5);
  assertEquals(at, 2400);
});

Deno.test("cancellation: a cancelled request starts nothing further and reports the cancellation", async () => {
  const cancelled = new DOMException("Stream cancelled", "AbortError");
  const { promise, models } = analysis({
    [FIRST]: cancelled,
    [SECOND]: cancelled,
  });
  const error = await assertRejects(() => promise);
  assertEquals(error, cancelled);
  // A cancellation is never retried.
  assertEquals(models(), [FIRST, SECOND]);
  // A request cancelled while it waits is settled at once.
  const controller = new AbortController();
  const waiting = analysis({
    [FIRST]: after(60_000, ready(item())),
    [SECOND]: after(60_000, ready(item())),
  }, { signal: controller.signal, timing: { hedgeMs: 60_000 } });
  controller.abort(cancelled);
  assertEquals(await assertRejects(() => waiting.promise), cancelled);
});

Deno.test("diagnostics: decisions name fields and outcomes, never a value from the input", async () => {
  const { diagnostics } = await analyze({
    [FIRST]: ready(item()),
    [SECOND]: {
      attempts: [
        ready(item({ amount: 1234.49, merchant: "كارفور ماركت" })),
        asks(),
      ],
    },
  });
  assertEquals(diagnostics.slice(0, 2), [
    { stage: "quorum", outcome: "disagreed", fields: ["amount"] },
    { stage: "quorum", outcome: "second_look", fields: [] },
  ]);
  const unknownKey = await analyze({
    [FIRST]: { attempts: [ready(item({ "سر": "قيمة" })), ready(item())] },
    [SECOND]: ready(item()),
  });
  assertEquals(unknownKey.diagnostics[0], {
    stage: "reading",
    outcome: "unusable",
    fields: ["validation", "unsupported"],
  });
  assertEquals(
    JSON.stringify(feedbackAt(unknownKey.calls, 2)).includes("سر"),
    false,
  );
});

Deno.test("overlap: read-only work is offered the first validated reading once, and can never change the outcome", async () => {
  const offered: unknown[] = [];
  const { result } = await analyze({
    [FIRST]: ready(item()),
    [SECOND]: ready(item()),
  }, {
    onProposal: (proposal: readonly Record<string, unknown>[]) => {
      offered.push(proposal.map((entry) => entry.merchant));
      throw new Error("optional lookup failed");
    },
    onDiagnostic: () => {
      throw new Error("logging failed");
    },
  });
  assertEquals(offered, [["كارفور"]]);
  assertEquals(result.requireCorrection, false);
});

Deno.test("diagnostics: a request that fails retryably reports why, by outcome and field name only", async () => {
  const quorumOf = async (script: Script) => {
    const run = analysis(script);
    const error = await assertRejects(
      () => run.promise,
      InteractiveClarificationError,
    );
    const { quorum } = error as InteractiveClarificationError;
    assert(quorum);
    // Never an amount, merchant, wording or reported fragment.
    for (const value of ["1234", "كارفور", "مشتريات", "ذكّرني"]) {
      assertEquals(JSON.stringify(quorum).includes(value), false);
    }
    return quorum;
  };
  // Two usable readings that still disagree after their second look.
  assertEquals(
    await quorumOf({
      [FIRST]: ready(item()),
      [SECOND]: ready(item({ amount: 1234.49 })),
    }),
    {
      readings: [
        "first:second_look:reader:ready",
        "second:second_look:reader:ready",
      ],
      disagreement: ["amount"],
    },
  );
  // One reading the server cannot record, named by note and field.
  assertEquals(
    await quorumOf({
      [FIRST]: ready(
        item({
          currency: "KWD",
          explicitFields: ["amount", "merchant", "currency"],
        }),
      ),
      [SECOND]: ready(item()),
    }),
    {
      readings: [
        "first:second_look:reader:unusable:validation:currency",
        "second:first_look:reader:ready",
      ],
      disagreement: [],
    },
  );
  // A reading that reports a detail it did not represent.
  assertEquals(
    await quorumOf({
      [FIRST]: {
        ...ready(item()),
        sourceReview: { transactionCount: 1, unrepresented: ["وذكّرني غداً"] },
      },
      [SECOND]: ready(item()),
    }),
    {
      readings: [
        "first:second_look:reader:unusable:source_review",
        "second:first_look:reader:ready",
      ],
      disagreement: [],
    },
  );
});
