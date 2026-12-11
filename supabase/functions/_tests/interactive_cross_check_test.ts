import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import type { InteractiveContext } from "../shared/interactive-transaction-contract.ts";
import {
  alternateInteractiveModel,
  CROSS_CHECK_HEDGE_MS,
  independentVerifierModels,
  INTERACTIVE_ANALYSIS_INSTRUCTIONS,
  createInteractiveCompletion,
  INTERACTIVE_EXTRACTION_INSTRUCTIONS,
  type InteractiveDiagnostic,
  interactiveModelRoles,
  runInteractiveTransactionAnalysis,
} from "../shared/interactive-transaction-analysis.ts";
import { GEMINI_MODEL_FALLBACKS } from "../shared/gemini-models.ts";

// Regression coverage for the parallel cross-check extraction that replaces
// the serial verifier only when every saved financial field agrees.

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

function crossCheckOf(source: Record<string, unknown>) {
  const { description: _d, breakdown: _b, ...rest } = source;
  return {
    ...rest,
    merchantSource: { approved: true, evidence: "كارفور" },
  };
}

/** A ready reply attesting that the source holds exactly its items. */
function covered<T>(reply: T): T {
  const value = reply as Record<string, unknown> | null;
  return value && value.decision === "ready" && Array.isArray(value.items) &&
      value.sourceReview === undefined
    ? {
      ...value,
      sourceReview: { transactionCount: value.items.length, unrepresented: [] },
    } as T
    : reply;
}

interface Script {
  extract: unknown;
  crosscheck?: unknown | ((signal?: AbortSignal) => Promise<unknown>);
  verify?: unknown;
}

async function analyze(script: Script, extra: Record<string, unknown> = {}) {
  const phases: string[] = [];
  const models: Record<string, string[]> = {};
  const fallbacks: Record<string, Array<string | undefined>> = {};
  const diagnostics: InteractiveDiagnostic[] = [];
  const result = await runInteractiveTransactionAnalysis({
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    source: { text: "دفعت ١٬٢٣٤٫٥٠ يورو في كارفور" },
    request: { version: 1, answers: [] },
    context,
    includeMerchantVerification: true,
    complete: async (phase, model, _payload, options) => {
      phases.push(phase);
      (models[phase] ??= []).push(model);
      (fallbacks[phase] ??= []).push(options?.fallbackModel);
      if (phase === "extract") return covered(script.extract);
      if (phase === "crosscheck") {
        return covered(
          typeof script.crosscheck === "function"
            ? await script.crosscheck(options?.signal)
            : script.crosscheck,
        );
      }
      if (phase === "verify") return script.verify ?? { approved: true };
      if (phase === "review") {
        return {
          decision: "ask",
          asksForDestination: false,
          field: "amount",
          reason: "ambiguous_explicit",
          evidence: { source: "text", quote: "١٬٢٣٤٫٥٠" },
        };
      }
      return { question: "؟", choices: ["أ", "ب"] };
    },
    ...extra,
  });
  return {
    result: result as Record<string, unknown>,
    phases,
    models,
    fallbacks,
    diagnostics,
  };
}

const rejection = {
  approved: false,
  question: "كم كان المبلغ؟",
  choices: ["١٬٢٣٤٫٥٠ يورو", "١٢٣٫٤٥ يورو"],
};

Deno.test(
  "cross-check: identical independent extraction approves without the serial verifier",
  async () => {
    const proposal = item();
    const { result, phases } = await analyze({
      extract: { decision: "ready", items: [proposal] },
      crosscheck: { decision: "ready", items: [crossCheckOf(proposal)] },
    });
    assertEquals(phases, ["extract", "crosscheck"]);
    assertEquals(result.requireCorrection, false);
    assertEquals(result.approvalPath, "cross_check");
    const [saved] = result.items as Array<Record<string, unknown>>;
    // Financial values and free text come from the primary proposal unchanged.
    assertEquals(saved.amount, 1234.5);
    assertEquals(saved.currency, "EUR");
    assertEquals(saved.date, "2026-12-10");
    assertEquals(saved.description, "مشتريات البقالة");
    assertEquals(saved.breakdown, ["خبز ٢٫٥٠", "حليب ٣٫٠٠"]);
    assertEquals(saved.merchantSource, undefined);
    assertEquals(
      (saved.destination as Record<string, unknown>).accountId,
      "eur-wallet",
    );
    // The cross-check's merchant evidence reaches the existing evidence validator.
    assertEquals(result.merchantVerdicts, [
      { itemIndex: 0, approved: true, evidence: "كارفور" },
    ]);
  },
);

for (const [name, difference] of [
  ["amount", { amount: 123.45 }],
  ["amount in cents", { amount: 1234.51 }],
  ["type", { type: "income", category: "salary" }],
  [
    "currency",
    { currency: "USD", explicitFields: ["amount", "merchant", "currency"] },
  ],
  [
    "date",
    { date: "2026-12-09", explicitFields: ["amount", "merchant", "date"] },
  ],
  [
    "time",
    {
      transactionTime: "18:30:00",
      explicitFields: ["amount", "merchant", "transactionTime"],
    },
  ],
  [
    "wallet",
    { walletId: null, explicitFields: ["amount", "merchant", "walletId"] },
  ],
  ["category", { category: "restaurants" }],
  [
    "category provenance",
    { explicitFields: ["amount", "merchant", "category"] },
  ],
  ["uncorroborated merchant", { merchant: undefined }],
  ["date provenance", { date: "2026-12-10", explicitFields: ["amount", "merchant", "date"] }],
  ["payer", { spaceId: "flat", walletId: null, explicitFields: ["amount", "merchant", "spaceId", "walletId"] }],
  [
    "recurrence",
    {
      isRecurring: true,
      recurrence_rule: {
        frequency: "monthly",
        interval: 1,
        anchor_date: "2026-12-10",
      },
      explicitFields: ["amount", "merchant", "isRecurring"],
    },
  ],
] as const) {
  Deno.test(
    `cross-check: a different ${name} never approves; the verifier decides`,
    async () => {
      const proposal = item();
      const { result, phases } = await analyze({
        extract: { decision: "ready", items: [proposal] },
        crosscheck: {
          decision: "ready",
          items: [{ ...crossCheckOf(proposal), ...difference }],
        },
        verify: rejection,
      });
      assertEquals(phases.slice(0, 3), ["extract", "crosscheck", "verify"]);
      assertEquals(result.requireCorrection, true);
      assertEquals(result.items, []);
    },
  );
}

Deno.test(
  "cross-check: item count, order and decision must match",
  async () => {
    const first = item();
    const second = item({
      amount: 20,
      merchant: "مطعم",
      category: "restaurants",
    });
    for (const crosscheck of [
      { decision: "ready", items: [crossCheckOf(first)] },
      { decision: "ready", items: [crossCheckOf(second), crossCheckOf(first)] },
      { decision: "correction", question: "؟", choices: ["أ", "ب"] },
      { decision: "ready", items: [crossCheckOf(first), { amount: "20" }] },
      null,
    ]) {
      const { result, phases } = await analyze({
        extract: { decision: "ready", items: [first, second] },
        crosscheck,
        verify: rejection,
      });
      assertEquals(phases.includes("verify"), true);
      assertEquals(result.requireCorrection, true);
    }
    // In order, both items agree: approved with both items saved.
    const { result } = await analyze({
      extract: { decision: "ready", items: [first, second] },
      crosscheck: {
        decision: "ready",
        items: [crossCheckOf(first), crossCheckOf(second)],
      },
    });
    assertEquals(result.approvalPath, "cross_check");
    assertEquals((result.items as unknown[]).length, 2);
  },
);

Deno.test(
  "cross-check: provider failure falls back to the verifier, whose approval is required",
  async () => {
    const proposal = item();
    for (const verify of [{ approved: true }, rejection]) {
      const { result, phases } = await analyze({
        extract: { decision: "ready", items: [proposal] },
        crosscheck: () => Promise.reject(new Error("provider unavailable")),
        verify,
      });
      assertEquals(
        phases,
        verify === rejection
          ? ["extract", "crosscheck", "verify", "review"]
          : ["extract", "crosscheck", "verify"],
      );
      assertEquals(result.requireCorrection, verify === rejection);
      if (verify !== rejection) assertEquals(result.approvalPath, "verifier");
    }
  },
);

Deno.test(
  "cross-check: merchant spelling variants agree only by case and accents",
  async () => {
    const proposal = item({ merchant: "Café Bloom" });
    const agreeing = await analyze({
      extract: { decision: "ready", items: [proposal] },
      crosscheck: {
        decision: "ready",
        items: [{ ...crossCheckOf(proposal), merchant: "CAFE BLOOM" }],
      },
    });
    assertEquals(agreeing.result.approvalPath, "cross_check");
    // The saved raw merchant remains the primary proposal's text.
    assertEquals(
      (agreeing.result.items as Array<Record<string, unknown>>)[0].merchant,
      "Café Bloom",
    );
  },
);

Deno.test(
  "cross-check: an unapproved merchant source still saves the verified transaction without identity approval",
  async () => {
    const proposal = item();
    const { result } = await analyze({
      extract: { decision: "ready", items: [proposal] },
      crosscheck: {
        decision: "ready",
        items: [
          {
            ...crossCheckOf(proposal),
            merchantSource: { approved: false, evidence: "" },
          },
        ],
      },
    });
    assertEquals(result.requireCorrection, false);
    assertEquals(result.merchantVerdicts, [
      { itemIndex: 0, approved: false, evidence: "" },
    ]);
  },
);

Deno.test(
  "cross-check: shared-Space payer agreement approves; explicit splits always keep both verifiers",
  async () => {
    const shared = item({
      spaceId: "flat",
      walletId: null,
      payerUserId: "sara",
      explicitFields: [
        "amount",
        "merchant",
        "spaceId",
        "walletId",
        "payerUserId",
      ],
    });
    const payer = await analyze({
      extract: { decision: "ready", items: [shared] },
      crosscheck: { decision: "ready", items: [crossCheckOf(shared)] },
    });
    assertEquals(payer.result.approvalPath, "cross_check");
    const otherPayer = await analyze({
      extract: { decision: "ready", items: [shared] },
      crosscheck: {
        decision: "ready",
        items: [{ ...crossCheckOf(shared), payerUserId: "me" }],
      },
      verify: rejection,
    });
    assertEquals(otherPayer.result.requireCorrection, true);

    const split = item({
      spaceId: "flat",
      walletId: null,
      customSplits: {
        splitType: "equal",
        memberSplits: [{ userId: "me" }, { userId: "sara" }],
      },
      explicitFields: [
        "amount",
        "merchant",
        "spaceId",
        "walletId",
        "customSplits",
      ],
    });
    const splitResult = await analyze({
      extract: { decision: "ready", items: [split] },
      crosscheck: { decision: "ready", items: [crossCheckOf(split)] },
    });
    assertEquals(
      splitResult.phases.filter((phase) => phase === "verify").length,
      2,
    );
    assertEquals(splitResult.result.approvalPath, "verifier");
    assertEquals(new Set(splitResult.models.verify).size, 2);
  },
);

Deno.test(
  "cross-check: saved category corrections apply once after agreement on the model label",
  async () => {
    const proposal = item({
      category: "restaurants",
      description: "خبز وحليب",
    });
    const { result, phases } = await analyze(
      {
        extract: { decision: "ready", items: [proposal] },
        crosscheck: { decision: "ready", items: [crossCheckOf(proposal)] },
      },
      {
        categoryContext: {
          allowedExpenseSet: new Set(context.expenseCategories),
          allowedIncomeSet: new Set(context.incomeCategories),
          preferences: [],
          remaps: [],
          confirmedPreferences: [
            {
              transaction_type: "expense",
              match_key: "خبز وحليب",
              category_name: "groceries",
              use_count: 1,
              last_used_at: null,
              is_user_confirmed: true,
            },
          ],
        },
      },
    );
    assertEquals(phases, ["extract", "crosscheck"]);
    assertEquals(
      (result.items as Array<Record<string, unknown>>)[0].category,
      "groceries",
    );
  },
);

Deno.test(
  "cross-check: a question from extraction ignores the cross-check and keeps review",
  async () => {
    const { result, phases } = await analyze({
      extract: {
        decision: "correction",
        question: "كم المبلغ؟",
        choices: ["١٠", "١٠٠"],
      },
      crosscheck: { decision: "ready", items: [crossCheckOf(item())] },
    });
    assertEquals(result.requireCorrection, true);
    assertEquals(result.items, []);
    assertEquals(phases, ["extract", "crosscheck", "review"]);
  },
);

Deno.test("cross-check: disabled restores verifier-only approval", async () => {
  const proposal = item();
  const { result, phases } = await analyze(
    {
      extract: { decision: "ready", items: [proposal] },
      crosscheck: { decision: "ready", items: [crossCheckOf(proposal)] },
    },
    { crossCheck: false },
  );
  assertEquals(phases, ["extract", "verify"]);
  assertEquals(result.approvalPath, "verifier");
});

Deno.test("cross-check: the switch restores the previous model for every role", async () => {
  const proposal = item();
  const off = await analyze(
    {
      extract: { decision: "ready", items: [proposal] },
      crosscheck: { decision: "ready", items: [crossCheckOf(proposal)] },
    },
    { crossCheck: false },
  );
  assertEquals(off.models, {
    extract: [GEMINI_MODEL_FALLBACKS[0]],
    verify: [GEMINI_MODEL_FALLBACKS[1]],
  });
  const on = await analyze({
    extract: { decision: "ready", items: [proposal] },
    crosscheck: { decision: "correction" },
  });
  assertEquals(on.models, {
    extract: [GEMINI_MODEL_FALLBACKS[1]],
    crosscheck: [GEMINI_MODEL_FALLBACKS[0]],
    verify: [GEMINI_MODEL_FALLBACKS[2]],
  });
});

Deno.test("cross-check: roles keep every check independent of the reading it checks", () => {
  for (const crossCheck of [true, false]) {
    const roles = interactiveModelRoles(crossCheck);
    if (roles.crossCheck) assertEquals(roles.crossCheck === roles.extract, false);
    assertEquals(roles.verifier === roles.extract, false);
    assertEquals(new Set(roles.splitVerifiers).size, 2);
    assertEquals(roles.splitVerifiers.includes(roles.extract), false);
  }
  // After an extraction failover, verifiers are re-chosen independently.
  for (const proposal of GEMINI_MODEL_FALLBACKS) {
    const roles = interactiveModelRoles(true);
    for (const preferred of [[roles.verifier], roles.splitVerifiers]) {
      const chosen = independentVerifierModels(preferred, proposal);
      assertEquals(chosen.length, preferred.length);
      assertEquals(chosen.includes(proposal), false);
      assertEquals(new Set(chosen).size, chosen.length);
    }
  }
});

Deno.test("cross-check: extraction prompts omit only the verification-only rules", () => {
  assertEquals(
    INTERACTIVE_EXTRACTION_INSTRUCTIONS.includes("During verification"),
    false,
  );
  assertEquals(
    INTERACTIVE_ANALYSIS_INSTRUCTIONS.includes(
      "During verification, categoryOverrides",
    ),
    true,
  );
  // Every extraction rule is still present, in order, followed only by the
  // source-coverage attestation that extraction alone returns.
  const extractionLines = INTERACTIVE_EXTRACTION_INSTRUCTIONS.split("\n");
  const fullLines = INTERACTIVE_ANALYSIS_INSTRUCTIONS.split("\n");
  assertEquals(
    fullLines.filter((line) => !line.startsWith("During verification")),
    extractionLines.slice(0, -1),
  );
  assertEquals(extractionLines.at(-1)!.includes("sourceReview"), true);
  assertEquals(INTERACTIVE_ANALYSIS_INSTRUCTIONS.includes("sourceReview"), false);
});

Deno.test("cross-check: amounts are compared exactly, without an assumed minor unit", async () => {
  for (
    const [currency, primary, independent, agrees] of [
      ["JPY", 1234, 1234.0, true],
      ["EUR", 12.3, 12.30, true],
      ["EUR", 12.3, 12.03, false],
      ["JPY", 1234, 1243, false],
      ["EUR", 0.1, 0.10, true],
    ] as const
  ) {
    const proposal = item({
      amount: primary,
      currency,
      explicitFields: ["amount", "merchant", "currency"],
    });
    const { result } = await analyze({
      extract: { decision: "ready", items: [proposal] },
      crosscheck: {
        decision: "ready",
        items: [{ ...crossCheckOf(proposal), amount: independent }],
      },
      verify: rejection,
    });
    assertEquals(result.requireCorrection, !agrees, `${currency} ${primary}/${independent}`);
  }
});

Deno.test("cross-check: different merchant readings keep financial agreement but withhold identity", async () => {
  const proposal = item({ merchant: "كارفور" });
  const { result, phases } = await analyze({
    extract: { decision: "ready", items: [proposal] },
    crosscheck: {
      decision: "ready",
      items: [{ ...crossCheckOf(proposal), merchant: "كارفور ماركت" }],
    },
  });
  assertEquals(phases, ["extract", "crosscheck"]);
  assertEquals(result.approvalPath, "cross_check");
  assertEquals((result.items as Array<Record<string, unknown>>)[0].merchant, "كارفور");
  assertEquals(result.merchantVerdicts, [{ itemIndex: 0, approved: false, evidence: "كارفور" }]);

  // A merchant only the cross-check found is not saved.
  const onlyIndependent = item({ merchant: undefined, explicitFields: ["amount"] });
  const second = await analyze({
    extract: { decision: "ready", items: [onlyIndependent] },
    crosscheck: { decision: "ready", items: [crossCheckOf(item())] },
  });
  assertEquals(second.result.approvalPath, "cross_check");
  assertEquals((second.result.items as Array<Record<string, unknown>>)[0].merchant, undefined);
  assertEquals(second.result.merchantVerdicts, []);
});

Deno.test("cross-check: the first split-verifier rejection cancels the other verifier", async () => {
  const split = item({
    spaceId: "flat",
    walletId: null,
    customSplits: { splitType: "equal", memberSplits: [{ userId: "me" }, { userId: "sara" }] },
    explicitFields: ["amount", "merchant", "spaceId", "walletId", "customSplits"],
  });
  let slowVerifierAborted = false;
  let verifierCalls = 0;
  const outcome = await runInteractiveTransactionAnalysis({
    source: { text: "عشاء ١٬٢٣٤٫٥٠ مع سارة بالتساوي" },
    request: { version: 1, answers: [] },
    context,
    complete: (phase, _model, _payload, options) => {
      if (phase === "extract") return Promise.resolve(covered({ decision: "ready", items: [split] }));
      if (phase === "crosscheck") return Promise.resolve({ decision: "correction" });
      if (phase === "verify") {
        verifierCalls += 1;
        if (verifierCalls === 1) {
          return new Promise((_resolve, reject) =>
            options?.signal?.addEventListener("abort", () => {
              slowVerifierAborted = true;
              reject(options.signal?.reason);
            }, { once: true })
          );
        }
        return Promise.resolve(rejection);
      }
      return Promise.resolve({
        decision: "ask",
        asksForDestination: false,
        field: "amount",
        reason: "ambiguous_explicit",
        evidence: { source: "text", quote: "١٬٢٣٤٫٥٠" },
      });
    },
  });
  assertEquals(verifierCalls, 2);
  assertEquals(outcome.requireCorrection, true);
  assertEquals(outcome.items, []);
  assertEquals(slowVerifierAborted, true);
});

Deno.test(
  "cross-check: a late cross-check starts the verifier and a later agreement still wins first",
  async () => {
    const proposal = item();
    let verifyAborted = false;
    const hedged: string[] = [];
    const outcome = await runInteractiveTransactionAnalysis({
      source: { text: "دفعت ١٬٢٣٤٫٥٠ يورو في كارفور" },
      request: { version: 1, answers: [] },
      context,
      includeMerchantVerification: true,
      complete: (phase, _model, _payload, options) => {
        hedged.push(phase);
        if (phase === "extract")
          return Promise.resolve(covered({ decision: "ready", items: [proposal] }));
        if (phase === "crosscheck") {
          return new Promise((resolve) =>
            setTimeout(
              () =>
                resolve(
                  covered({ decision: "ready", items: [crossCheckOf(proposal)] }),
                ),
              CROSS_CHECK_HEDGE_MS + 50,
            ),
          );
        }
        // A verifier that never answers is cancelled once the agreement wins.
        return new Promise((_resolve, reject) =>
          options?.signal?.addEventListener(
            "abort",
            () => {
              verifyAborted = true;
              reject(options.signal?.reason);
            },
            { once: true },
          ),
        );
      },
    });
    assertEquals(hedged, ["extract", "crosscheck", "verify"]);
    assertEquals(outcome.requireCorrection, false);
    assertEquals(
      (outcome as Record<string, unknown>).approvalPath,
      "cross_check_hedged",
    );
    assertEquals(verifyAborted, true);
  },
);

Deno.test(
  "cross-check: a late cross-check never delays a verifier rejection",
  async () => {
    const proposal = item();
    let crossCheckAborted = false;
    const phases: string[] = [];
    const outcome = await runInteractiveTransactionAnalysis({
      source: { text: "دفعت ١٬٢٣٤٫٥٠ يورو في كارفور" },
      request: { version: 1, answers: [] },
      context,
      complete: (phase, _model, _payload, options) => {
        phases.push(phase);
        if (phase === "extract")
          return Promise.resolve(covered({ decision: "ready", items: [proposal] }));
        if (phase === "crosscheck") {
          return new Promise((_resolve, reject) =>
            options?.signal?.addEventListener(
              "abort",
              () => {
                crossCheckAborted = true;
                reject(options.signal?.reason);
              },
              { once: true },
            ),
          );
        }
        if (phase === "verify") return Promise.resolve(rejection);
        return Promise.resolve({
          decision: "ask",
          asksForDestination: false,
          field: "amount",
          reason: "ambiguous_explicit",
          evidence: { source: "text", quote: "١٬٢٣٤٫٥٠" },
        });
      },
    });
    assertEquals(phases, ["extract", "crosscheck", "verify", "review"]);
    assertEquals(outcome.requireCorrection, true);
    assertEquals(outcome.items, []);
    assertEquals(crossCheckAborted, true);
  },
);

Deno.test(
  "cross-check: failover never makes a verifier the proposal's model",
  () => {
    for (const proposalModel of GEMINI_MODEL_FALLBACKS) {
      for (const verifier of GEMINI_MODEL_FALLBACKS) {
        if (verifier === proposalModel) continue;
        const fallback = alternateInteractiveModel(verifier, [proposalModel]);
        if (fallback === undefined) continue;
        assertEquals(
          fallback === proposalModel || fallback === verifier,
          false,
        );
      }
    }
    // Two split verifiers and the extraction leave no independent alternate.
    assertEquals(
      alternateInteractiveModel(GEMINI_MODEL_FALLBACKS[1], [
        GEMINI_MODEL_FALLBACKS[0],
        GEMINI_MODEL_FALLBACKS[2],
      ]),
      undefined,
    );
  },
);

Deno.test("cross-check: a question from extraction cancels the cross-check before review", async () => {
  let crossCheckAborted = false;
  let abortedBeforeReview = false;
  await runInteractiveTransactionAnalysis({
    source: { text: "دفعت شيئا" },
    request: { version: 1, answers: [] },
    context,
    complete: (phase, _model, _payload, options) => {
      if (phase === "extract") {
        return Promise.resolve({ decision: "correction", question: "كم المبلغ؟", choices: ["١٠", "١٠٠"] });
      }
      if (phase === "crosscheck") {
        return new Promise((_resolve, reject) =>
          options?.signal?.addEventListener("abort", () => {
            crossCheckAborted = true;
            reject(options.signal?.reason);
          }, { once: true })
        );
      }
      abortedBeforeReview = crossCheckAborted;
      return Promise.resolve({
        decision: "ask",
        asksForDestination: false,
        field: "amount",
        reason: "missing_required",
      });
    },
  });
  assertEquals(abortedBeforeReview, true);
});

// --- Completeness: agreement never replaces the check for dropped content ---

for (
  const [name, side, sourceReview] of [
    ["the primary reading omits its source review", "extract", null],
    ["the primary reading counts another transaction", "extract", {
      transactionCount: 2,
      unrepresented: [],
    }],
    ["the primary reading could not represent an instruction", "extract", {
      transactionCount: 1,
      unrepresented: ["وذكّرني الأسبوع القادم"],
    }],
    ["the independent reading omits its source review", "crosscheck", null],
    ["the independent reading counts another transaction", "crosscheck", {
      transactionCount: 2,
      unrepresented: [],
    }],
    ["the independent reading could not represent an instruction", "crosscheck", {
      transactionCount: 1,
      unrepresented: ["وذكّرني الأسبوع القادم"],
    }],
    ["a malformed source review", "crosscheck", {
      transactionCount: "1",
      unrepresented: [],
    }],
  ] as const
) {
  Deno.test(
    `completeness: when ${name}, identical fields do not approve; the verifier decides`,
    async () => {
      const proposal = item();
      const reply = (phase: string, items: unknown[]) => ({
        decision: "ready",
        items,
        // `null` here means the field is absent from the model's reply.
        sourceReview: phase === side
          ? sourceReview ?? "absent"
          : { transactionCount: 1, unrepresented: [] },
      });
      for (const verify of [{ approved: true }, rejection]) {
        const { result, phases, diagnostics } = await analyze({
          extract: reply("extract", [proposal]),
          crosscheck: reply("crosscheck", [crossCheckOf(proposal)]),
          verify,
        });
        assertEquals(phases.includes("verify"), true);
        assertEquals(result.requireCorrection, verify === rejection);
        if (verify !== rejection) assertEquals(result.approvalPath, "verifier");
        assertEquals(diagnostics.at(-1)?.fields, ["sourceReview"]);
        assertEquals(
          diagnostics.at(-1)?.outcome,
          side === "extract" ? "skipped" : "disagreed",
        );
      }
    },
  );
}

Deno.test(
  "diagnostics: a disagreement names the differing fields and never a value",
  async () => {
    const proposal = item();
    const { diagnostics } = await analyze({
      extract: { decision: "ready", items: [proposal] },
      crosscheck: {
        decision: "ready",
        items: [{
          ...crossCheckOf(proposal),
          amount: 123.45,
          date: "2026-12-09",
          explicitFields: ["amount", "merchant", "date"],
        }],
      },
    });
    assertEquals(diagnostics, [{
      stage: "cross_check",
      outcome: "disagreed",
      fields: ["amount", "date", "provenance.date"],
    }]);
    const logged = JSON.stringify(diagnostics);
    for (const secret of ["1234", "123.45", "كارفور", "2026-12-09"]) {
      assertEquals(logged.includes(secret), false);
    }
    const agreed = await analyze({
      extract: { decision: "ready", items: [proposal] },
      crosscheck: { decision: "ready", items: [crossCheckOf(proposal)] },
    });
    assertEquals(agreed.diagnostics, [
      { stage: "cross_check", outcome: "agreed", fields: [] },
    ]);
    const unavailable = await analyze({
      extract: { decision: "ready", items: [proposal] },
      crosscheck: () => Promise.reject(new Error("provider unavailable")),
    });
    assertEquals(unavailable.diagnostics, [
      { stage: "cross_check", outcome: "unavailable", fields: [] },
    ]);
  },
);

Deno.test(
  "independence: a verifier arbitrating a disagreement never fails over to either reading's model",
  async () => {
    const proposal = item();
    const roles = interactiveModelRoles(true);
    const { models, fallbacks } = await analyze({
      extract: { decision: "ready", items: [proposal] },
      crosscheck: {
        decision: "ready",
        items: [{ ...crossCheckOf(proposal), amount: 123.45 }],
      },
    });
    assertEquals(models.verify, [roles.verifier]);
    // Neither the proposal's model nor the cross-check model is an
    // independent alternate, so the verifier retries in place.
    assertEquals(fallbacks.verify, [undefined]);
    assertEquals(
      [roles.extract, roles.crossCheck].includes(fallbacks.verify[0]),
      false,
    );
    // With the cross-check off, the previous verifier alternate is restored.
    const off = await analyze(
      { extract: { decision: "ready", items: [proposal] } },
      { crossCheck: false },
    );
    assertEquals(off.fallbacks.verify, [GEMINI_MODEL_FALLBACKS[2]]);
  },
);

Deno.test(
  "rollback: with the cross-check off every call uses the previous pipeline",
  async () => {
    const proposal = item();
    const policies: Record<string, Array<boolean | undefined>> = {};
    const run = (crossCheck: boolean) =>
      runInteractiveTransactionAnalysis({
        source: { text: "دفعت ١٬٢٣٤٫٥٠ يورو في كارفور" },
        request: { version: 1, answers: [] },
        context,
        crossCheck,
        complete: (phase, _model, _payload, options) => {
          (policies[`${crossCheck}:${phase}`] ??= []).push(
            options?.previousPipeline,
          );
          if (phase === "extract") {
            return Promise.resolve(
              covered({ decision: "ready", items: [proposal] }),
            );
          }
          if (phase === "crosscheck") {
            return Promise.resolve(
              covered({ decision: "ready", items: [crossCheckOf(proposal)] }),
            );
          }
          return Promise.resolve({ approved: true });
        },
      });
    await run(false);
    await run(true);
    assertEquals(policies, {
      "false:extract": [true],
      "false:verify": [true],
      "true:extract": [undefined],
      "true:crosscheck": [undefined],
    });
  },
);

Deno.test(
  "prompts: the previous pipeline keeps its exact extraction prompt; the new one adapts to the input",
  async () => {
    const promptFor = async (
      source: Parameters<typeof createInteractiveCompletion>[0],
      phase: "extract" | "crosscheck",
      options: { previousPipeline?: boolean } = {},
    ) => {
      let system = "";
      const complete = createInteractiveCompletion(source, {
        getGenerativeModel: (model: { systemInstruction?: string }) => ({
          generateContent: () => {
            system = model.systemInstruction ?? "";
            return Promise.resolve({
              response: { text: () => "{}", raw: {} },
            });
          },
        }),
        // deno-lint-ignore no-explicit-any
      } as any);
      await complete(phase, GEMINI_MODEL_FALLBACKS[0], {
        context: { language: "ar" },
        answers: [],
      }, options);
      return system;
    };
    const text = { text: "قهوة ٥" };
    const image = { image: { data: "AAAA", contentType: "image/jpeg" } };
    const imageRule = "For images, inspect the ORIGINAL image";

    // Previous pipeline: the full instructions, whatever the input.
    for (const source of [text, image]) {
      const previous = await promptFor(source, "extract", {
        previousPipeline: true,
      });
      assertEquals(previous.startsWith(INTERACTIVE_ANALYSIS_INSTRUCTIONS), true);
      assertEquals(previous.includes("sourceReview"), false);
    }
    // New pipeline: image guidance only when there is an image; the source
    // review always; verification-only rules never.
    for (const phase of ["extract", "crosscheck"] as const) {
      const forText = await promptFor(text, phase);
      const forImage = await promptFor(image, phase);
      assertEquals(forText.includes(imageRule), false);
      assertEquals(forImage.includes(imageRule), true);
      for (const prompt of [forText, forImage]) {
        assertEquals(prompt.includes("sourceReview"), true);
        assertEquals(prompt.includes("During verification"), false);
      }
      // Nothing else differs between the two.
      assertEquals(
        forImage.split("\n").filter((line) => !line.startsWith(imageRule)),
        forText.split("\n"),
      );
    }
  },
);

Deno.test(
  "rollback: split verification with the cross-check off is the previous logic, unchanged",
  async () => {
    const split = item({
      spaceId: "flat",
      walletId: null,
      customSplits: {
        splitType: "equal",
        memberSplits: [{ userId: "me" }, { userId: "sara" }],
      },
      explicitFields: ["amount", "merchant", "spaceId", "walletId", "customSplits"],
    });
    const verifiers: Array<{ model: string; fallback?: string; aborted: boolean }> = [];
    const outcome = await runInteractiveTransactionAnalysis({
      source: { text: "عشاء ١٬٢٣٤٫٥٠ مع سارة بالتساوي" },
      request: { version: 1, answers: [] },
      context,
      crossCheck: false,
      complete: async (phase, model, _payload, options) => {
        if (phase === "extract") return { decision: "ready", items: [split] };
        if (phase === "verify") {
          const call = { model, fallback: options?.fallbackModel, aborted: false };
          verifiers.push(call);
          options?.signal?.addEventListener("abort", () => {
            call.aborted = true;
          });
          // The first verifier rejects at once; the second answers later.
          if (verifiers.length === 1) return rejection;
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { approved: true };
        }
        return {
          decision: "ask",
          asksForDestination: false,
          field: "amount",
          reason: "ambiguous_explicit",
          evidence: { source: "text", quote: "١٬٢٣٤٫٥٠" },
        };
      },
    });
    assertEquals(outcome.requireCorrection, true);
    // The previous fixed verifier pair, each with its previous alternate, and
    // both run to completion: no early cancellation.
    assertEquals(verifiers, [
      { model: GEMINI_MODEL_FALLBACKS[1], fallback: GEMINI_MODEL_FALLBACKS[2], aborted: false },
      { model: GEMINI_MODEL_FALLBACKS[2], fallback: GEMINI_MODEL_FALLBACKS[1], aborted: false },
    ]);
  },
);
