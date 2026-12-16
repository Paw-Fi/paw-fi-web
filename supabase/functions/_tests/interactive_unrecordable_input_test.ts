import {
  assert,
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import type { InteractiveContext } from "../shared/interactive-transaction-contract.ts";
import {
  InteractiveClarificationError,
  interactiveAnalysisFailure,
  InteractiveUnrecordableInputError,
  runInteractiveTransactionAnalysis,
} from "../shared/interactive-transaction-analysis.ts";

// Release QA (historical customer error "We couldn't check the transaction
// details. Please try again."): inputs whose failure is decided by the input
// itself, not by a passing model slip, must not end in a retry prompt that can
// never succeed. Readings are scripted exactly as the reader prompt instructs
// a model to answer each input; synthetic data only.

const context: InteractiveContext = {
  userId: "me",
  defaultSpaceId: "personal",
  defaultWalletId: null,
  currency: "PHP",
  date: "2026-12-16",
  language: "ko",
  expenseCategories: ["dining out", "subscriptions", "other"],
  incomeCategories: ["salary", "income"],
  spaces: [
    { id: "personal", name: "Personal", isPortfolio: false, members: [] },
  ],
  wallets: [
    { id: "gcash", name: "GCash", currency: "PHP", spaceId: "personal" },
    { id: "bpi", name: "BPI", currency: "PHP", spaceId: "personal" },
    { id: "shinhan", name: "신한", currency: "KRW", spaceId: "personal" },
  ],
};

const lunch = {
  type: "expense",
  amount: 12000,
  currency: "KRW",
  category: "dining out",
  description: "점심",
  explicitFields: ["amount", "currency"],
};
const reading = (unrepresented: string[], items: unknown[] = [lunch]) => ({
  decision: "ready",
  sourceReview: { transactionCount: items.length, unrepresented },
  items,
});
const walletQuestion = {
  decision: "correction",
  question: "어느 지갑에서 어느 지갑으로 옮겼나요?",
  choices: ["GCash → BPI", "BPI → GCash"],
  field: "walletId",
  reason: "unsupported_intent",
  asksForDestination: true,
  evidence: { source: "text", quote: "从GCash转5000比索到BPI" },
};

/** Every reading (first, second, and their second looks) answers `reply`. */
function analyze(
  text: string,
  reply: (slot: "first" | "second", attempt: number) => unknown,
  overrides: Partial<InteractiveContext> = {},
) {
  const seen = { first: 0, second: 0 };
  return runInteractiveTransactionAnalysis({
    source: { text },
    request: { version: 1, answers: [] },
    context: { ...context, ...overrides },
    complete: async (_phase, _model, _payload, options) => {
      const slot = options?.slim ? "second" : "first";
      return reply(slot, ++seen[slot]);
    },
  }) as Promise<Record<string, unknown>>;
}

for (const [name, text, reply] of [
  [
    "an unknown payment wallet (Korean)",
    "점심 12,000원 토스뱅크 카드로",
    () => reading(["토스뱅크 카드로"]),
  ],
  [
    "a reminder this entry cannot set (English, PHP)",
    "Netflix 549 PHP every month, remind me 2 days before",
    () => reading(["remind me 2 days before"]),
  ],
  [
    "a transfer between the user's own wallets (Chinese, PHP)",
    "从GCash转5000比索到BPI",
    () => walletQuestion,
  ],
] as const) {
  Deno.test(
    `unrecordable input: ${name} is reported as such, not as a retryable check failure`,
    async () => {
      const error = await assertRejects(
        () => analyze(text, reply),
        InteractiveUnrecordableInputError,
      );
      // Existing callers that handle the clarification failure still match.
      assert(error instanceof InteractiveClarificationError);
      const failure = interactiveAnalysisFailure(error);
      assertEquals(failure.code, "AI_INPUT_NOT_RECORDABLE");
      assertEquals(failure.status, 422);
      assertEquals(failure.success, false);
      // Tells the user what to change instead of promising that a plain
      // retry helps; fixed server text, never input or model output.
      assertEquals(
        failure.error,
        "Part of this entry can't be recorded automatically, such as a transfer between your own wallets, a wallet that isn't in Moneko, or a reminder. Remove or change that part, then try again.",
      );
      // Mobile shows a backend message verbatim only when it looks safe.
      assertEquals(
        /[{}]|status:|timed? ?out|timeout/i.test(failure.error),
        false,
      );
    },
  );
}

Deno.test(
  "unrecordable input: readings that merely disagree stay a retryable check failure",
  async () => {
    const error = await assertRejects(
      () =>
        analyze("점심 12,000원", (slot) =>
          reading([], [{ ...lunch, amount: slot === "first" ? 12000 : 1200 }]),
        ),
      InteractiveClarificationError,
    );
    assertEquals(error instanceof InteractiveUnrecordableInputError, false);
    assertEquals(
      interactiveAnalysisFailure(error).code,
      "AI_CLARIFICATION_FAILED",
    );
    assertEquals(interactiveAnalysisFailure(error).status, 503);
  },
);

Deno.test(
  "unrecordable input: one reading that accounts for everything keeps the failure retryable",
  async () => {
    const error = await assertRejects(
      () =>
        analyze("Netflix 549 PHP", (slot) =>
          slot === "first" ? reading(["remind me"]) : reading([]),
        ),
      InteractiveClarificationError,
    );
    assertEquals(error instanceof InteractiveUnrecordableInputError, false);
  },
);

const lockedSpace = {
  version: 1 as const,
  spaceLocked: true,
  walletLocked: false,
  pocketLocked: false,
  resolved: false,
};
const php = {
  type: "expense",
  amount: 549,
  currency: "PHP",
  category: "subscriptions",
  merchant: "Netflix",
  explicitFields: ["amount", "currency", "merchant"],
};

Deno.test(
  "unavailable remembered wallet: the user is asked (server question), never sent into a retry loop",
  async () => {
    // The app still offers a wallet that was archived on another device.
    const result = await analyze("Netflix 549 PHP", () => reading([], [php]), {
      defaultWalletId: "archived-wallet",
      destinationPolicy: lockedSpace,
    });
    assertEquals(result.requireCorrection, true);
    assertEquals(result.items, []);
    const correction = result.correction as {
      choices: string[];
      destinationConflict: {
        kind: string;
        choices: Array<{ destination: unknown }>;
      };
    };
    assertEquals(correction.destinationConflict.kind, "unavailable");
    assertEquals(
      correction.destinationConflict.choices.map(
        (choice) => choice.destination,
      ),
      [{ walletId: null }, null],
    );
    // The answer "Save without a wallet" comes back as a resolved destination
    // (analyze-expense: defaultWalletId null, walletLocked, resolved).
    const saved = await analyze("Netflix 549 PHP", () => reading([], [php]), {
      defaultWalletId: null,
      destinationPolicy: { ...lockedSpace, walletLocked: true, resolved: true },
    });
    assertEquals(saved.requireCorrection, false);
    const [item] = saved.items as Array<Record<string, any>>;
    assertEquals(item.amount, 549);
    assertEquals(item.currency, "PHP");
    assertEquals(item.destination.accountId, null);
  },
);

Deno.test(
  "unavailable remembered wallet: older apps without a destination policy keep the previous outcome",
  async () => {
    await assertRejects(
      () =>
        analyze("Netflix 549 PHP", () => reading([], [php]), {
          defaultWalletId: "archived-wallet",
        }),
      InteractiveClarificationError,
    );
  },
);
