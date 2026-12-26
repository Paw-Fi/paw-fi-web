import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  isPlaceholderDescription,
  normalizeCategoryMatchKey,
  WALLET_CAPTURE_PLACEHOLDER_DESCRIPTION,
} from "../supabase/functions/shared/category-colors.ts";
import { resolveTransactionCategory } from "../supabase/functions/shared/category-resolver.ts";
import { recordUserCategoryChoice } from "../supabase/functions/shared/category-choices.ts";
import {
  createScriptedClient,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// A wallet capture with neither merchant nor note stores a fixed placeholder
// as its description. Unrelated captures share it, so it must never anchor a
// learned preference, key evidence, or match a remembered description.

const USER = "11111111-1111-4111-8111-111111111111";
const TOKEN = "user-token";
const EXPENSE = "22222222-2222-4222-8222-222222222222";
const PLACEHOLDER = WALLET_CAPTURE_PLACEHOLDER_DESCRIPTION;
const PLACEHOLDER_KEY = normalizeCategoryMatchKey(PLACEHOLDER);
const allowed = new Set(["groceries", "restaurants", "other", "uncategorized"]);

const REAL_DESCRIPTIONS = [
  "Corner shop weekly",
  "スーパーで買い物",
  "بقالة الحي",
  "किराना दुकान",
  "ร้านอาหารตามสั่ง",
  "Продукты на неделю",
];

test("the placeholder is recognised by its match key and nothing else is", () => {
  assert.equal(PLACEHOLDER, "Wallet auto capture");
  for (const value of [PLACEHOLDER, "  wallet AUTO capture ", "Wallet-auto-capture"])
    assert.equal(isPlaceholderDescription(value), true, value);
  for (const value of [
    null,
    undefined,
    "",
    "Wallet auto capture – lunch",
    "auto capture",
    ...REAL_DESCRIPTIONS,
  ])
    assert.equal(isPlaceholderDescription(value), false, String(value));
});

test("the localized description of a capture without attribution cannot anchor preferences", async () => {
  const messages = JSON.parse(await readFile(
    new URL("../supabase/functions/shared/notification-translations.json", import.meta.url), "utf8",
  ));
  for (const text of Object.values(messages.notificationCapture)) {
    assert.equal(isPlaceholderDescription(text), true);
    assert.equal(isPlaceholderDescription(text + " – lunch"), false);
  }
});

test("wallet capture stores the shared placeholder, not its own copy", async () => {
  const source = await readFile(
    new URL(
      "../supabase/functions/save-wallet-transaction/index.ts",
      import.meta.url,
    ),
    "utf8",
  );
  assert.equal(source.includes(`"${PLACEHOLDER}"`), false);
  assert.match(
    source,
    /if \(parts\.length === 0\) return WALLET_CAPTURE_PLACEHOLDER_DESCRIPTION;/,
  );
});

/** Records every read; answers from the rows it is given. */
function fakeDb({ preferences = [], remembered = [], rules = [], evidence = [] }) {
  const tables = {
    user_classification_preferences: preferences,
    user_category_preferences: remembered,
    user_category_remaps: rules,
  };
  const reads = [];
  const rpcCalls = [];
  return {
    reads,
    rpcCalls,
    from(table) {
      const tests = [];
      const read = { table, filters: {} };
      reads.push(read);
      const rows = () => tables[table].filter((row) => tests.every((t) => t(row)));
      const chain = {
        select: () => chain,
        eq: (key, value) => {
          read.filters[key] = value;
          tests.push((row) => row[key] === value);
          return chain;
        },
        is: (key, value) => {
          read.filters[key] = value;
          tests.push((row) => (row[key] ?? null) === value);
          return chain;
        },
        in: (key, values) => {
          read.filters[key] = values;
          tests.push((row) => values.includes(row[key]));
          return chain;
        },
        order: () => chain,
        limit: () => chain,
        abortSignal: () => chain,
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        then: (resolve, reject) =>
          Promise.resolve({ data: rows(), error: null }).then(resolve, reject),
      };
      return chain;
    },
    rpc(name, args) {
      rpcCalls.push({ name, args });
      const result = Promise.resolve({ data: evidence, error: null });
      return { abortSignal: () => result, then: (a, b) => result.then(a, b) };
    },
  };
}

const poisoned = () =>
  fakeDb({
    // What a user could have taught before this fix, or by editing one capture.
    preferences: [
      {
        id: "preference-1",
        user_id: USER,
        household_id: null,
        transaction_type: "expense",
        anchor_kind: "description",
        anchor_key: PLACEHOLDER_KEY,
        merchant_id: null,
        category_name: "groceries",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ],
    remembered: [
      {
        user_id: USER,
        transaction_type: "expense",
        match_key: PLACEHOLDER_KEY,
        category_name: "groceries",
        is_user_confirmed: true,
      },
    ],
    evidence: [
      {
        category_name: "groceries",
        signal: 3,
        merchant: null,
        raw_text: PLACEHOLDER,
        amount_cents: 500,
        currency: "USD",
        date: "2026-12-01",
      },
    ],
  });

test("a capture described only by the placeholder matches no preference, memory or evidence", async () => {
  const db = poisoned();
  const classifyCalls = [];
  const resolution = await resolveTransactionCategory({
    supabase: db,
    userId: USER,
    householdId: null,
    transactionType: "expense",
    allowed,
    transaction: { merchant: null, description: PLACEHOLDER, amount: 5 },
    classify: async (pastChoices) => {
      classifyCalls.push(pastChoices);
      return { category: "restaurants", reviewed: true };
    },
  });
  // The existing model call decides, with no history beside it.
  assert.equal(resolution.category, "restaurants");
  assert.equal(resolution.origin, "ai");
  assert.equal(resolution.log.preferenceId, null);
  assert.equal(resolution.log.evidenceCount, 0);
  assert.deepEqual(classifyCalls, [undefined]);
  // Nothing was even looked up by the placeholder.
  assert.deepEqual(db.rpcCalls, []);
  assert.deepEqual(
    db.reads.map((read) => read.table),
    ["user_category_remaps"],
  );
});

test("without a model call the placeholder still decides nothing", async () => {
  const db = poisoned();
  const resolution = await resolveTransactionCategory({
    supabase: db,
    userId: USER,
    householdId: null,
    transactionType: "expense",
    allowed,
    transaction: { merchant: null, description: PLACEHOLDER },
    hint: { category: "restaurants", verified: true },
  });
  assert.equal(resolution.category, "restaurants");
  assert.equal(resolution.origin, "ai");
  assert.equal(resolution.log.classifyCalled, false);
});

test("a placeholder description never hides the merchant anchor", async () => {
  const db = fakeDb({
    preferences: [
      {
        id: "preference-2",
        user_id: USER,
        household_id: null,
        transaction_type: "expense",
        anchor_kind: "merchant",
        anchor_key: "corner shop",
        merchant_id: null,
        category_name: "groceries",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ],
  });
  const resolution = await resolveTransactionCategory({
    supabase: db,
    userId: USER,
    householdId: null,
    transactionType: "expense",
    allowed,
    transaction: { merchant: "Corner Shop", description: PLACEHOLDER },
  });
  assert.equal(resolution.category, "groceries");
  assert.equal(resolution.origin, "preference");
  const [read] = db.reads.filter(
    (entry) => entry.table === "user_classification_preferences",
  );
  assert.deepEqual(read.filters.anchor_key, ["corner shop"]);
});

for (const description of REAL_DESCRIPTIONS) {
  test(`a real description still anchors a preference: ${description}`, async () => {
    const key = normalizeCategoryMatchKey(description);
    const db = fakeDb({
      preferences: [
        {
          id: "preference-3",
          user_id: USER,
          household_id: null,
          transaction_type: "expense",
          anchor_kind: "description",
          anchor_key: key,
          merchant_id: null,
          category_name: "groceries",
          updated_at: "2026-12-01T00:00:00Z",
        },
      ],
    });
    const resolution = await resolveTransactionCategory({
      supabase: db,
      userId: USER,
      householdId: null,
      transactionType: "expense",
      allowed,
      transaction: { merchant: null, description },
    });
    assert.equal(resolution.origin, "preference");
    assert.equal(resolution.category, "groceries");
  });
}

function recordingClient() {
  const rpcCalls = [];
  return {
    rpcCalls,
    from: () => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => Promise.resolve({ data: [], error: null }),
      };
      return chain;
    },
    rpc: (name, args) => {
      rpcCalls.push({ name, args });
      return Promise.resolve({ data: null, error: null });
    },
  };
}

test("evidence for a placeholder capture carries no description key", async () => {
  const client = recordingClient();
  await recordUserCategoryChoice({
    supabase: client,
    userId: USER,
    expenseId: EXPENSE,
    transactionType: "expense",
    category: "groceries",
    previousCategory: "other",
    merchant: null,
    description: PLACEHOLDER,
    source: "correction",
  });
  assert.equal(client.rpcCalls.length, 1);
  assert.equal(client.rpcCalls[0].name, "record_user_category_choice");
  assert.equal(client.rpcCalls[0].args.p_description_key, null);
  assert.equal(client.rpcCalls[0].args.p_merchant_key, null);
});

test("evidence keeps the merchant key beside a placeholder, and real description keys", async () => {
  const client = recordingClient();
  const record = (fields) =>
    recordUserCategoryChoice({
      supabase: client,
      userId: USER,
      expenseId: EXPENSE,
      transactionType: "expense",
      category: "groceries",
      previousCategory: null,
      source: "correction",
      ...fields,
    });
  await record({ merchant: "Corner Shop", description: PLACEHOLDER });
  assert.equal(client.rpcCalls[0].args.p_merchant_key, "corner shop");
  assert.equal(client.rpcCalls[0].args.p_description_key, null);
  for (const description of REAL_DESCRIPTIONS) {
    await record({ merchant: null, description });
    assert.equal(
      client.rpcCalls.at(-1).args.p_description_key,
      normalizeCategoryMatchKey(description),
    );
  }
});

async function setPreference(expense) {
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table === "expenses" && q.operation === "select")
        return { data: expense, error: null };
      return undefined;
    },
    rpc: (name, args) =>
      name === "set_user_classification_preference"
        ? {
          // As the database does: no anchor key, no preference.
          data: args.p_merchant_key || args.p_description_key
            ? {
              id: "preference-9",
              household_id: null,
              transaction_type: "expense",
              anchor_kind: args.p_merchant_key ? "merchant" : "description",
              anchor_key: args.p_merchant_key ?? args.p_description_key,
              label: "label",
              category_name: args.p_category,
              updated_at: "2026-12-10T00:00:00Z",
            }
            : null,
          error: null,
        }
        : { data: null, error: null },
  });
  const { send } = await loadHandler("manage-user-categories/index.ts", {
    client,
  });
  const response = await send(
    { action: "set_preference", expenseId: EXPENSE, category: "groceries" },
    sessionHeaders(TOKEN),
  );
  const call = client.rpcCalls.find(
    (entry) => entry.name === "set_user_classification_preference",
  );
  return { response, call };
}

test("set_preference on a placeholder capture creates no preference", async () => {
  const { response, call } = await setPreference({
    user_id: USER,
    household_id: null,
    type: "expense",
    merchant: null,
    raw_text: PLACEHOLDER,
  });
  assert.equal(response.status, 200);
  assert.equal(call.args.p_description_key, null);
  assert.equal(call.args.p_merchant_key, null);
  assert.equal(response.body.success, true);
  assert.equal(response.body.preference, null);
});

test("set_preference still anchors on a merchant or a real description", async () => {
  const withMerchant = await setPreference({
    user_id: USER,
    household_id: null,
    type: "expense",
    merchant: "Corner Shop",
    raw_text: PLACEHOLDER,
  });
  assert.equal(withMerchant.call.args.p_merchant_key, "corner shop");
  assert.equal(withMerchant.call.args.p_description_key, null);
  assert.equal(withMerchant.response.body.preference.anchorKey, "corner shop");

  for (const description of REAL_DESCRIPTIONS) {
    const result = await setPreference({
      user_id: USER,
      household_id: null,
      type: "expense",
      merchant: null,
      raw_text: description,
    });
    assert.equal(
      result.call.args.p_description_key,
      normalizeCategoryMatchKey(description),
    );
    assert.notEqual(result.response.body.preference, null);
  }
});
