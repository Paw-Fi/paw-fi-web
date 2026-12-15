import {
  assertEquals,
  assertThrows,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  type InteractiveContext,
  type InteractiveDestinationPolicy,
  parseInteractiveDestinationPolicy,
  parseInteractiveRequest,
  validateInteractiveItems,
} from "../shared/interactive-transaction-contract.ts";
import { destinationConflictCorrection } from "../shared/interactive-destination-conflict.ts";

// Home/Pocket FAB: the selected Space is authoritative and an explicitly
// picked wallet overrides inferred values. Only a genuine conflict between
// two explicit instructions is asked about, with server-built choices.

const base: InteractiveContext = {
  userId: "me",
  defaultSpaceId: "personal",
  defaultWalletId: "cash",
  currency: "EUR",
  date: "2026-12-16",
  language: "ja",
  expenseCategories: ["groceries", "other"],
  incomeCategories: ["salary"],
  spaces: [
    { id: "personal", name: "Personal", isPortfolio: false, members: [] },
    {
      id: "family",
      name: "家族",
      isPortfolio: false,
      members: [{ userId: "me", name: "Me" }],
    },
  ],
  wallets: [
    { id: "cash", name: "Cash", currency: "EUR", spaceId: "personal" },
    { id: "card", name: "Revolut", currency: "EUR", spaceId: "personal" },
    { id: "family-usd", name: "旅行", currency: "USD", spaceId: "family" },
  ],
};

const policy = (
  overrides: Partial<InteractiveDestinationPolicy> = {},
): InteractiveDestinationPolicy => ({
  spaceLocked: true,
  walletLocked: true,
  pocketLocked: false,
  resolved: false,
  ...overrides,
});

const context = (
  overrides: Partial<InteractiveContext> = {},
): InteractiveContext => ({ ...base, ...overrides });

const item = (overrides: Record<string, unknown> = {}) => ({
  type: "expense",
  amount: 12.5,
  category: "groceries",
  description: "スーパー",
  explicitFields: [],
  ...overrides,
});

const conflicts = (result: ReturnType<typeof validateInteractiveItems>) =>
  result.issues.filter((issue) => issue.code === "destination_conflict");

Deno.test(
  "without a policy the existing omission-default precedence is unchanged",
  () => {
    const result = validateInteractiveItems(
      [item({ walletId: "card", explicitFields: ["walletId"] })],
      context(),
    );
    assertEquals(result.issues, []);
    assertEquals(result.items[0].destination.accountId, "card");
  },
);

Deno.test("an inferred wallet never overrides an explicitly picked one", () => {
  const result = validateInteractiveItems(
    [item({ walletId: "card" })],
    context({ destinationPolicy: policy() }),
  );
  assertEquals(result.issues, []);
  assertEquals(result.items[0].destination.accountId, "cash");
});

Deno.test("an inferred Space never overrides the locked Space", () => {
  const result = validateInteractiveItems(
    [item({ spaceId: "family" })],
    context({ destinationPolicy: policy({ walletLocked: false }) }),
  );
  assertEquals(result.issues, []);
  assertEquals(result.items[0].destination.householdId, null);
});

Deno.test(
  "an explicitly named different wallet is a conflict to ask about",
  () => {
    const result = validateInteractiveItems(
      [item({ walletId: "card", explicitFields: ["walletId"] })],
      context({ destinationPolicy: policy() }),
    );
    const [conflict] = conflicts(result);
    assertEquals(conflict.conflict, {
      kind: "wallet",
      requested: { spaceId: "personal", walletId: "card" },
    });
    const explicitNone = validateInteractiveItems(
      [item({ walletId: null, explicitFields: ["walletId"] })],
      context({ destinationPolicy: policy() }),
    );
    assertEquals(conflicts(explicitNone)[0].conflict?.kind, "wallet");
  },
);

Deno.test(
  "another Space named in the input is ignored without asking, also via its wallet",
  () => {
    for (const lock of [false, true]) {
      const bySpace = validateInteractiveItems(
        [item({ spaceId: "family", explicitFields: ["spaceId"] })],
        context({ destinationPolicy: policy({ walletLocked: lock }) }),
      );
      assertEquals(bySpace.issues, []);
      assertEquals(bySpace.items[0].destination.householdId, null);
      const byWallet = validateInteractiveItems(
        [
          item({
            walletId: "family-usd",
            currency: "EUR",
            explicitFields: ["walletId"],
          }),
        ],
        context({ destinationPolicy: policy({ walletLocked: lock }) }),
      );
      assertEquals(conflicts(byWallet), [], "never a Space question");
      assertEquals(byWallet.items[0].destination.householdId, null);
      assertEquals(
        byWallet.items[0].destination.accountId,
        "cash",
        "the selected (or default) wallet of the locked Space is kept",
      );
    }
  },
);

Deno.test(
  "a stated currency the picked wallet cannot hold is a conflict",
  () => {
    const result = validateInteractiveItems(
      [item({ currency: "USD", explicitFields: ["currency"] })],
      context({ destinationPolicy: policy() }),
    );
    assertEquals(conflicts(result)[0].conflict, {
      kind: "currency",
      currency: "USD",
    });
    // Without a picked wallet this stays today's valid unassigned result.
    const unlocked = validateInteractiveItems(
      [item({ currency: "USD", explicitFields: ["currency"] })],
      context({ destinationPolicy: policy({ walletLocked: false }) }),
    );
    assertEquals(conflicts(unlocked), []);
    assertEquals(unlocked.items[0].destination.accountId, null);
  },
);

Deno.test("a picked wallet that is gone is the user's decision", () => {
  const result = validateInteractiveItems(
    [item()],
    context({ defaultWalletId: "archived", destinationPolicy: policy() }),
  );
  assertEquals(conflicts(result)[0].conflict, { kind: "unavailable" });
});

Deno.test("a resolved conflict sets the other instruction aside", () => {
  const keepSelected = validateInteractiveItems(
    [item({ walletId: "card", explicitFields: ["walletId"] })],
    context({ destinationPolicy: policy({ resolved: true }) }),
  );
  assertEquals(keepSelected.issues, []);
  assertEquals(keepSelected.items[0].destination.accountId, "cash");

  const chooseNamed = validateInteractiveItems(
    [item({ walletId: "card", explicitFields: ["walletId"] })],
    context({
      defaultWalletId: "card",
      destinationPolicy: policy({ resolved: true }),
    }),
  );
  assertEquals(chooseNamed.issues, []);
  assertEquals(chooseNamed.items[0].destination.accountId, "card");

  const keepSpace = validateInteractiveItems(
    [
      item({
        walletId: "family-usd",
        currency: "EUR",
        explicitFields: ["walletId"],
      }),
    ],
    context({
      destinationPolicy: policy({ walletLocked: false, resolved: true }),
    }),
  );
  assertEquals(keepSpace.issues, []);
  assertEquals(keepSpace.items[0].destination.householdId, null);
});

Deno.test("conflict choices are server data with exact destinations", () => {
  const walletConflict = {
    itemIndex: 0,
    field: "walletId",
    reason: "",
    code: "destination_conflict" as const,
    conflict: {
      kind: "wallet" as const,
      requested: { spaceId: "personal", walletId: "card" },
    },
  };
  const wallet = destinationConflictCorrection(
    walletConflict,
    context({ destinationPolicy: policy() }),
  );
  assertEquals(wallet.requireCorrection, true);
  assertEquals(wallet.items, []);
  assertEquals(wallet.correction.choices, ["Cash", "Revolut"]);
  assertEquals(
    wallet.correction.destinationConflict.choices.map((c) => c.destination),
    [{ walletId: "cash" }, { walletId: "card" }],
    "choices only ever carry wallets; the Space never changes",
  );
  const currency = destinationConflictCorrection(
    { ...walletConflict, conflict: { kind: "currency", currency: "USD" } },
    context({ destinationPolicy: policy() }),
  );
  assertEquals(
    currency.correction.destinationConflict.choices.map((c) => c.destination),
    [{ walletId: null }, null],
  );
});

Deno.test("request and policy parsing is strict", () => {
  assertEquals(
    parseInteractiveRequest({
      version: 1,
      answers: [],
      resolvedDestination: { walletId: null },
    })?.resolvedDestination,
    { walletId: null },
  );
  assertEquals(
    parseInteractiveRequest({ version: 1, answers: [] })?.resolvedDestination,
    undefined,
  );
  assertThrows(() =>
    parseInteractiveRequest({
      version: 1,
      answers: [],
      resolvedDestination: {},
    }),
  );
  assertEquals(parseInteractiveDestinationPolicy(undefined), null);
  assertEquals(
    parseInteractiveDestinationPolicy({
      version: 1,
      spaceLocked: true,
      walletLocked: false,
    }),
    { spaceLocked: true, walletLocked: false, pocketLocked: false },
  );
  assertThrows(() =>
    parseInteractiveDestinationPolicy({ version: 1, spaceLocked: "yes" }),
  );
});

Deno.test("a selected Pocket locks its Space on its own", () => {
  const parsed = parseInteractiveDestinationPolicy({
    version: 1,
    spaceLocked: false,
    walletLocked: false,
    pocketLocked: true,
  });
  assertEquals(parsed, {
    spaceLocked: true,
    walletLocked: false,
    pocketLocked: true,
  });
  const result = validateInteractiveItems(
    [item({ spaceId: "family", explicitFields: ["spaceId"] })],
    context({ destinationPolicy: { ...parsed!, resolved: false } }),
  );
  // A Space named in the input never moves an expense out of the Pocket's Space.
  assertEquals(result.issues, []);
  assertEquals(result.items[0].destination.householdId, null);
});
