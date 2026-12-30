import assert from "node:assert/strict";
import { test } from "node:test";
import { countRoundTrips } from "./round-trips.mjs";
import { describeTrip, filterValue } from "./verify-harness.mjs";

// How often saving, editing and deleting wait for the database before they
// answer, and what runs only after the answer (round-trips.mjs explains the
// steps). A new entry in a list below is a wait every save gets.

const USER = "11111111-1111-4111-8111-111111111111";
const PARTNER = "22222222-2222-4222-8222-222222222222";
const SPACE = "33333333-3333-4333-8333-333333333333";
const WALLET = "44444444-4444-4444-8444-444444444444";
const EXPENSE = "55555555-5555-4555-8555-555555555555";
const GROUP = "66666666-6666-4666-8666-666666666666";
const MERCHANT = "77777777-7777-4777-8777-777777777777";

const ok = (data) => ({ data, error: null });
const failed = { data: null, error: { code: "57P01", message: "database unavailable" } };

/** The database as every scenario sees it; `overrides` replaces single answers. */
function database(overrides = {}) {
  const stored = {
    id: EXPENSE, user_id: USER, contact_id: null, household_id: null, split_group_id: null,
    amount_cents: 1250, currency: "EUR", raw_text: "lunch", merchant: null, merchant_id: null,
    merchant_structured_name: null, receipt_image_url: null, category: "groceries", category_icon_key: null,
    date: "2026-12-20", created_at: "2026-12-20T12:00:00+00:00", type: "expense", source: null,
    is_recurring: false, recurrence_rule: null, account_id: WALLET, provider: null,
    provider_transaction_id: null, provider_fields: null, user_overrides: null, privacy_scope: "full",
    sync_revision: 1, deleted_at: null, ...overrides.expense,
  };
  const members = [
    { user_id: USER, role: "owner", household_id: SPACE },
    { user_id: PARTNER, role: "member", household_id: SPACE },
  ];
  return (request) => {
    const trip = describeTrip(request);
    if (overrides[trip] !== undefined)
      return typeof overrides[trip] === "function" ? overrides[trip](request) : overrides[trip];
    switch (trip) {
      case "auth getUser":
        return ok({ user: { id: USER } });
      case "select user_contacts":
        return ok({ id: "contact", preferred_currency: "EUR" });
      case "rpc lookup_transaction_save_v1":
        return ok({ outcome: "missing" });
      case "rpc create_transaction_save_v1":
        return ok({ outcome: "created", expense: { ...stored, ...request.args.p_expense } });
      case "rpc households_create_transaction_with_split_v1":
        return ok({ expense: { ...stored, ...request.args.p_expense } });
      case "insert expenses":
      case "update expenses":
        return ok({ ...stored, ...request.value });
      case "select expenses":
        return request.single ? ok(stored) : { ...ok([stored]), count: 1 };
      case "select household_members": {
        const mine = filterValue(request, "user_id");
        const found = members.filter((member) => !mine || member.user_id === mine);
        return ok(request.single ? (found[0] ?? null) : found);
      }
      case "select households": {
        const space = { id: SPACE, is_portfolio: false, ai_use_default_split: true, ai_default_split_config: null };
        return ok(request.single ? space : [space]);
      }
      case "select accounts":
        return ok({ id: WALLET, user_id: USER, household_id: overrides.walletSpace ?? null, currency: "EUR", is_archived: false });
      case "select users":
        return ok({ full_name: "Ana" });
      case "select expense_split_groups":
        return ok([{ id: GROUP, expense_id: EXPENSE, payer_user_id: USER, total_amount_cents: 1250, currency: "EUR" }]);
      case "select expense_split_lines":
        return ok([USER, PARTNER].map((user_id) => ({ split_group_id: GROUP, user_id, amount_cents: 625 })));
      case "rpc expenses_with_settlement_activity_v1":
        return ok([]);
      case "select merchants":
        return ok({ domain: "example.com", logo_identifier: "logo" });
      case "select user_transaction_categories":
      case "select user_category_remaps":
      case "select user_category_preferences":
      case "select user_hidden_transaction_categories":
        return ok(request.single ? null : []);
      case "rpc resolve_default_account":
        return ok(WALLET);
      case "rpc soft_delete_expenses_v1":
      case "rpc notify_household_members_expense":
      case "rpc record_confirmed_merchant_descriptor":
      case "rpc match_saved_entries_v1":
      case "insert notification_events":
      case "upsert user_transaction_categories":
      case "update user_contacts":
        return ok(null);
      case "rpc confirm_recurring_occurrence_v1":
        return ok({ outcome: "confirmed" });
      case "rpc mutate_wallet_transfer_v2":
        return ok({ data: { id: "transfer" } });
      default:
        throw new Error(`The database was asked something new: ${trip}`);
    }
  };
}

const save = {
  amount: 12.5, category: "groceries", categoryAlreadyResolved: true, categorySource: "suggested", currency: "EUR",
  date: "2026-12-20", clientCreatedAt: "2026-12-20T12:00:00+00:00", description: "lunch",
  accountId: WALLET, idempotencyKey: "save-1", clientMutationId: "save-1",
};
const inSpace = { ...save, householdId: SPACE };
const income = { ...save, category: "salary" };

async function measure(entry, body, overrides, options) {
  const counted = await countRoundTrips(entry, database(overrides), options);
  const result = await counted.call(body);
  return { ...result, requests: counted.requests.slice() };
}

async function answered(entry, body, overrides, options) {
  const result = await measure(entry, body, overrides, options);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result;
}

const SIGN_IN = ["auth getUser"];
const CREATE = ["rpc create_transaction_save_v1"];
const NOTHING = [];

test("saving a personal expense waits three times", async () => {
  const { steps, afterwards } = await answered("save-expense/index.ts", save);
  assert.deepEqual(steps, [
    SIGN_IN,
    ["rpc lookup_transaction_save_v1", "select accounts", "select user_contacts"],
    CREATE,
  ]);
  assert.deepEqual(afterwards, NOTHING);
});

test("saving an expense in a shared Space waits three times; the others are told after the answer", async () => {
  const { steps, afterwards, body } = await answered("save-expense/index.ts", inSpace, { walletSpace: SPACE });
  assert.equal(body.shared, true);
  assert.deepEqual(steps, [
    SIGN_IN,
    ["rpc lookup_transaction_save_v1", "select accounts", "select household_members (all)", "select households", "select user_contacts"],
    CREATE,
  ]);
  assert.deepEqual(afterwards, [["select household_members (all)", "select users"], ["insert notification_events"]]);
});

test("only a category of the user's own costs a save one more wait", async () => {
  const { steps } = await answered("save-expense/index.ts", { ...save, category: "padel" });
  assert.deepEqual(steps.slice(2), [CREATE, ["upsert user_transaction_categories"]]);
});

test("saving a personal income waits three times", async () => {
  const { steps, afterwards } = await answered("save-income/index.ts", income);
  assert.deepEqual(steps, [
    SIGN_IN,
    ["rpc lookup_transaction_save_v1", "select accounts", "select user_contacts"],
    CREATE,
  ]);
  assert.deepEqual(afterwards, NOTHING);
});

test("saving an income in a shared Space waits three times; the others are told after the answer", async () => {
  const { steps, afterwards } = await answered(
    "save-income/index.ts", { ...income, householdId: SPACE }, { walletSpace: SPACE });
  assert.deepEqual(steps, [
    SIGN_IN,
    ["rpc lookup_transaction_save_v1", "select accounts", "select household_members (all)", "select households", "select user_contacts"],
    CREATE,
  ]);
  assert.deepEqual(afterwards, [["select users"], ["rpc notify_household_members_expense"]]);
});

test("three items of one receipt in a shared Space wait four times", async () => {
  const { steps, afterwards } = await answered(
    "save-transactions-batch/index.ts",
    {
      householdId: SPACE,
      transactions: ["groceries", "household", "pharmacy"].map((category, index) => ({
        type: "expense", amount: 12.5, currency: "EUR", category, categoryAlreadyResolved: true, date: "2026-12-20",
        clientCreatedAt: "2026-12-20T12:00:00+00:00", description: `item ${index}`, accountId: WALLET,
      })),
    },
    { walletSpace: SPACE },
    { main: true },
  );
  assert.deepEqual(steps, [
    SIGN_IN,
    [
      "select accounts", "select household_members (all)", "select households", "select user_category_preferences",
      "select user_category_preferences", "select user_category_remaps", "select user_contacts",
      "select user_hidden_transaction_categories", "select user_transaction_categories",
    ],
    Array(3).fill("rpc households_create_transaction_with_split_v1"),
    // Before the answer: the apps read the totals again right after it, and a
    // payment the bank reported before would count twice until the next read.
    ["rpc match_saved_entries_v1"],
  ]);
  assert.deepEqual(afterwards.at(-1), ["insert notification_events"]);
});

test("editing a personal expense waits four times", async () => {
  const { steps, afterwards } = await answered(
    "update-expense/index.ts",
    { expenseId: EXPENSE, updates: { category: "fuel gas", raw_text: "fuel" } },
    { expense: { merchant_id: MERCHANT } },
  );
  assert.deepEqual(steps, [
    SIGN_IN,
    ["select expenses"],
    ["select merchants", "select user_transaction_categories"],
    ["update expenses"],
  ]);
  assert.deepEqual(afterwards, NOTHING);
});

test("editing an expense of a shared Space waits five times; the others are told after the answer", async () => {
  const { steps, afterwards, body } = await answered(
    "update-expense/index.ts",
    { expenseId: EXPENSE, updates: { raw_text: "lunch with Ben", account_id: WALLET } },
    { expense: { household_id: SPACE, split_group_id: GROUP, merchant_id: MERCHANT }, walletSpace: SPACE },
  );
  assert.equal(body.shared, true);
  assert.equal(body.data.merchant_domain, "example.com");
  assert.deepEqual(steps, [
    SIGN_IN,
    ["select expenses"],
    ["select accounts", "select expense_split_groups", "select household_members (one)", "select households", "select merchants"],
    ["select expense_split_lines"],
    ["update expenses"],
  ]);
  assert.deepEqual(afterwards, [
    ["select expense_split_groups", "select household_members (all)", "select users"],
    ["select expense_split_lines"],
    ["insert notification_events"],
  ]);
});

test("the logo of the merchant the database settles on is read again", async () => {
  const other = "88888888-8888-4888-8888-888888888888";
  const { steps, requests } = await answered(
    "update-expense/index.ts",
    { expenseId: EXPENSE, updates: { raw_text: "fuel" } },
    {
      expense: { merchant_id: MERCHANT },
      "update expenses": (request) => ok({ id: EXPENSE, user_id: USER, type: "expense", ...request.value, merchant_id: other }),
    },
  );
  assert.deepEqual(steps.at(-1), ["select merchants"]);
  assert.deepEqual(
    requests.filter((request) => request.name === "merchants").map((request) => filterValue(request, "id")),
    [MERCHANT, other],
  );
});

test("deleting a personal expense waits three times", async () => {
  const { steps, afterwards } = await answered("delete-expense/index.ts", { expenseIds: EXPENSE });
  assert.deepEqual(steps, [
    SIGN_IN,
    ["rpc expenses_with_settlement_activity_v1", "select expenses"],
    ["rpc soft_delete_expenses_v1"],
  ]);
  assert.deepEqual(afterwards, NOTHING);
});

test("deleting an expense of a shared Space waits five times; the others are told after the answer", async () => {
  const { steps, afterwards } = await answered(
    "delete-expense/index.ts", { expenseIds: EXPENSE }, { expense: { household_id: SPACE, split_group_id: GROUP } });
  assert.deepEqual(steps, [
    SIGN_IN,
    ["rpc expenses_with_settlement_activity_v1", "select expenses"],
    ["select expense_split_groups", "select household_members (all)", "select households"],
    ["select expense_split_lines"],
    ["rpc soft_delete_expenses_v1"],
  ]);
  assert.deepEqual(afterwards, [["select household_members (all)", "select users"], ["insert notification_events"]]);
});

test("a recurring payment and a transfer wait twice", async () => {
  const confirmed = await answered("confirm-recurring-occurrence/index.ts", {
    recurringId: EXPENSE, scheduledOccurrenceDate: "2026-12-20", paidDate: "2026-12-20", amount: 12.5,
  });
  assert.deepEqual(confirmed.steps, [SIGN_IN, ["rpc confirm_recurring_occurrence_v1"]]);
  const transferred = await answered("create-wallet-transfer/index.ts", {
    fromAccountId: WALLET, toAccountId: GROUP, amountCents: 1000, currency: "EUR", date: "2026-12-20",
  });
  assert.deepEqual(transferred.steps, [SIGN_IN, ["rpc mutate_wallet_transfer_v2"]]);
});

// ── What the reads that now start together must not change ──────────────────

test("nothing is read for a caller who is not signed in", async () => {
  const refused = { data: { user: null }, error: { status: 401, message: "invalid" } };
  for (const [entry, body] of [
    ["save-expense/index.ts", inSpace],
    ["save-income/index.ts", { ...income, householdId: SPACE }],
    ["update-expense/index.ts", { expenseId: EXPENSE, updates: { raw_text: "x" } }],
    ["delete-expense/index.ts", { expenseIds: EXPENSE }],
  ]) {
    const { status, steps } = await measure(entry, body, { "auth getUser": refused });
    assert.equal(status, 401, entry);
    assert.deepEqual(steps, [SIGN_IN], entry);
  }
});

test("the first refusal stays the first, whatever else fails at the same time", async () => {
  const outside = {
    "select household_members": (request) =>
      ok(request.single ? null : [{ user_id: PARTNER, role: "owner", household_id: SPACE }]),
  };
  const replayed = { "rpc lookup_transaction_save_v1": ok({ outcome: "duplicate", expense: { id: EXPENSE } }) };
  const noWallet = { "select accounts": ok(null) };
  const noSettings = { "select households": failed };
  const noContact = { "select user_contacts": failed };
  const cases = [
    // A stored save answers as before, even after the user left the Space.
    ["save-expense/index.ts", inSpace, { ...replayed, ...outside, ...noWallet, ...noSettings }, 200],
    ["save-expense/index.ts", inSpace, { ...noContact, ...outside }, 500, "Failed to resolve user contact"],
    ["save-expense/index.ts", inSpace, { ...outside, ...noWallet, ...noSettings, "select expenses": ok(null) }, 403, "Forbidden household scope"],
    ["save-expense/index.ts", inSpace, { "select household_members": failed, ...noWallet }, 500, "Failed to verify household membership"],
    ["save-expense/index.ts", inSpace, { ...noWallet, ...noSettings }, 400, "Provided accountId does not belong to this scope or currency"],
    ["save-expense/index.ts", inSpace, { walletSpace: SPACE, ...noSettings }, 500, "Failed to save expense"],
    ["save-income/index.ts", { ...income, householdId: SPACE }, { ...replayed, ...noContact, ...outside }, 200],
    ["save-income/index.ts", { ...income, householdId: SPACE }, { ...outside, ...noWallet, ...noSettings, "select expenses": ok(null) }, 403, "Forbidden household scope"],
    // The split settings were always read before the wallet here.
    ["save-income/index.ts", { ...income, householdId: SPACE }, { ...noWallet, ...noSettings }, 500, "Failed to save income"],
  ];
  for (const [entry, body, overrides, status, message] of cases) {
    const result = await measure(entry, body, overrides);
    const label = `${entry} ${message ?? "replay"}`;
    assert.equal(result.status, status, `${label}: ${JSON.stringify(result.body)}`);
    if (message) assert.equal(result.body.error, message, label);
    assert.ok(!result.requests.some(({ name }) => name === "create_transaction_save_v1"), label);
  }
});

test("a failed notification never turns a stored change into an error", async () => {
  const broken = {
    walletSpace: SPACE, expense: { household_id: SPACE },
    "select users": () => { throw new Error("connection reset"); },
    "insert notification_events": failed,
    "rpc notify_household_members_expense": failed,
  };
  for (const background of [true, false]) {
    for (const [entry, body] of [
      ["save-expense/index.ts", inSpace],
      ["save-income/index.ts", { ...income, householdId: SPACE }],
      ["update-expense/index.ts", { expenseId: EXPENSE, updates: { raw_text: "x" } }],
      ["delete-expense/index.ts", { expenseIds: EXPENSE }],
    ]) {
      const { status, body: reply } = await measure(entry, body, broken, { background });
      assert.equal(status, 200, `${entry} ${JSON.stringify(reply)}`);
      assert.equal(reply.success, true, entry);
    }
  }
});

test("without a background runtime the others are told before the answer", async () => {
  const { steps, afterwards } = await measure("save-expense/index.ts", inSpace, { walletSpace: SPACE }, { background: false });
  assert.deepEqual(steps.at(-1), ["insert notification_events"]);
  assert.deepEqual(afterwards, NOTHING);
});

test("whoever has a share hears about it, even when the entry changes right after the answer", async () => {
  const OTHER = "88888888-8888-4888-8888-888888888888";
  const shares = [[USER, 700], [PARTNER, 550], [OTHER, 0]];
  const database3 = {
    walletSpace: SPACE,
    "select household_members": ({ single }) => {
      const all = shares.map(([user_id]) => ({ user_id, role: user_id === USER ? "owner" : "member", household_id: SPACE }));
      return ok(single ? all[0] : all);
    },
    "select expense_split_lines": ok(shares.map(([user_id, amount_cents]) => ({ split_group_id: GROUP, user_id, amount_cents }))),
  };
  const customSplits = { splitType: "amount", memberSplits: shares.map(([userId, cents]) => ({ userId, amount: cents / 100 })) };
  const entry = { ...inSpace, type: "expense", customSplits };
  const saves = {
    "save-expense": [entry],
    "save-transactions-batch": [{ householdId: SPACE, transactions: [entry] }, { main: true }],
    // The entry had no split until now.
    "update-expense": [
      { expenseId: EXPENSE, householdId: SPACE, updates: { raw_text: "for two" }, customSplits }, {},
      { expense: { household_id: SPACE }, "rpc households_commit_expense_split_write_with_patch_v3": ok({}) },
    ],
  };
  const told = async (name, splitAfterwards) => {
    const [body, options, replies] = saves[name];
    let isSaved = false;
    const answer = database({ ...database3, ...replies });
    const counted = await countRoundTrips(`${name}/index.ts`, (request) => {
      const trip = describeTrip(request);
      if (/^rpc (create_transaction_save|households_c)/.test(trip)) isSaved = true;
      if (trip !== "select expense_split_groups") return answer(request);
      const [expense_id] = request.filters.find(([, column]) => column === "expense_id")[2];
      return ok(isSaved ? splitAfterwards.map((group) => ({ ...group, expense_id })) : []);
    }, options);
    const { status, body: reply } = await counted.call(body);
    assert.equal(status, 200, `${name} ${JSON.stringify(reply)}`);
    assert.ok(isSaved, `${name} stores the split`);
    return counted.requests.filter(({ name: table }) => table === "notification_events")
      .flatMap(({ value }) => value.map((row) => row.user_id));
  };
  const split = { id: GROUP, payer_user_id: USER, total_amount_cents: 1250, currency: "EUR" };
  for (const name of Object.keys(saves)) {
    assert.deepEqual(await told(name, [split]), [PARTNER], name);
    assert.deepEqual(await told(name, []), [PARTNER], `${name}, deleted at once`);
    assert.deepEqual(await told(name, [{ ...split, total_amount_cents: 1300 }]), [PARTNER], `${name}, amount changed at once`);
  }
});
