// End to end: a user's correction becomes evidence, evidence reaches the
// model for a later capture of the same merchant, a preference replaces the
// model, rules apply once, and the category lifecycle carries the learning.
//
// Real handlers (update-expense, save-wallet-transaction,
// manage-user-categories, save-expense) run from source against the hybrid
// database of e2e-harness.mjs: the learning tables, their functions and every
// table they read are a real PGlite database with the three migrations
// applied. Every assertion about learning reads rows back from that database.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ALICE,
  AWAY,
  BOB,
  HOME,
  addCustomCategory,
  asClient,
  capture,
  choiceRows,
  edit,
  expenseRow,
  insertExpense,
  learningDatabase,
  manage,
  manualSave,
  modelAnswering,
  preferenceRows,
  rows,
  seedPeople,
} from "./e2e-harness.mjs";

/**
 * A model that follows the strongest past choice it is shown, else answers a
 * specific category ("other" would start the classifier's recovery pass).
 */
// A current default category (189dfc81 retired "household supplies" from them).
const NO_HISTORY_ANSWER = "household";
const currentCategory = (category) =>
  category === "coffee & tea" || category === "snacks" ? "coffee & snacks" : category;
const followsEvidence = modelAnswering(
  (transaction) => currentCategory(transaction.pastChoices?.[0]?.category ?? NO_HISTORY_ANSWER),
);

async function database(customCategories = []) {
  const pg = await learningDatabase();
  await seedPeople(pg);
  for (const name of customCategories) await addCustomCategory(pg, ALICE, name);
  return pg;
}

async function withDatabase(customCategories, run) {
  const pg = await database(customCategories);
  try {
    await run(pg);
  } finally {
    await pg.close();
  }
}

const VARIANTS = {
  latin: {
    merchant: "Blue Bottle",
    description: "oat latte",
    merchantKey: "blue bottle",
    descriptionKey: "oat latte",
    category: "coffee & tea",
    custom: [],
    capture: { merchantName: "Blue Bottle", note: "cold brew" },
    unrelated: { merchant: "Hardware Depot", description: "nails and screws" },
  },
  "Japanese merchant": {
    merchant: "佐藤商店",
    description: "牛乳と卵",
    merchantKey: "佐藤商店",
    descriptionKey: "牛乳と卵",
    category: "家族の食費",
    custom: ["家族の食費"],
    capture: { merchantName: "佐藤商店", note: "パン" },
    unrelated: { merchant: "山田金物店", description: "釘とねじ" },
  },
  "Arabic description": {
    merchant: null,
    description: "مشتريات من السوق المركزي",
    merchantKey: null,
    descriptionKey: "مشتريات من السوق المركزي",
    category: "groceries",
    custom: [],
    capture: { note: "مشتريات من السوق المركزي" },
    unrelated: { merchant: null, description: "فاتورة الكهرباء الشهرية" },
  },
  "Devanagari merchant": {
    merchant: "राम भंडार",
    description: "दूध और ब्रेड",
    merchantKey: "राम भंडार",
    descriptionKey: "दूध और ब्रेड",
    category: "किराने का सामान",
    custom: ["किराने का सामान"],
    capture: { merchantName: "राम भंडार", note: "चावल" },
    unrelated: { merchant: "शर्मा हार्डवेयर", description: "कील" },
    // Differs from the merchant above only by the vowel sign ा (U+093E).
    twin: { merchant: "रम भंडार", description: "चाय", merchantKey: "रम भंडार", category: "snacks" },
  },
};

/** What the model is shown for one evidence row: its text, amount, currency, date. */
const shown = (category, merchant, description) => ({
  category,
  ...(merchant ? { merchant } : {}),
  description,
  amount: 12.99,
  currency: "MYR",
  date: "2026-10-21",
});

/** Evidence that must never reach a personal capture of the variant's merchant. */
async function recordIrrelevantEvidence(pg, v) {
  const fields = { merchant: v.merchant, description: v.description };
  const expected = [];
  const correct = async (token, id, category) => {
    const { result } = await edit(pg, id, { category }, { token });
    assert.equal(result.status, 200, JSON.stringify(result.body));
  };
  // An unrelated merchant and description, same user and space.
  const unrelated = await insertExpense(pg, v.unrelated);
  await correct("alice", unrelated, "electricity");
  expected.push([ALICE, null, "expense", "electricity"]);
  // Another user, same merchant, their personal space.
  const bobs = await insertExpense(pg, { ...fields, user: BOB });
  await correct("bob", bobs, "restaurants");
  expected.push([BOB, null, "expense", "restaurants"]);
  // Same user, same merchant, another space.
  const shared = await insertExpense(pg, { ...fields, household: HOME, user: BOB });
  await correct("alice", shared, "gifts");
  expected.push([ALICE, HOME, "expense", "gifts"]);
  // Same user, same merchant, the other transaction type.
  const income = await insertExpense(pg, { ...fields, type: "income", category: "income" });
  await correct("alice", income, "refunds");
  expected.push([ALICE, null, "income", "refunds"]);
  // Same user, space and merchant, on a transaction since deleted.
  const deleted = await insertExpense(pg, fields);
  await correct("alice", deleted, "pharmacy");
  expected.push([ALICE, null, "expense", "pharmacy"]);
  await pg.query("update public.expenses set deleted_at = now() where id = $1", [deleted]);
  return expected;
}

const summary = (row) => [row.user_id, row.household_id, row.transaction_type, row.category_name];

for (const [name, v] of Object.entries(VARIANTS)) {
  test(`steps 1-4 (${name}): correction, evidence to the model, relevance, preference`, () =>
    withDatabase(v.custom, async (pg) => {
      // ── 1. The user corrects an expense through update-expense. ──
      const corrected = await insertExpense(pg, { merchant: v.merchant, description: v.description });
      const correction = await edit(pg, corrected, { category: v.category });
      assert.equal(correction.result.status, 200, JSON.stringify(correction.result.body));
      assert.equal((await expenseRow(pg, corrected)).category, v.category);
      assert.deepEqual(await choiceRows(pg), [
        {
          user_id: ALICE,
          expense_id: corrected,
          household_id: null,
          transaction_type: "expense",
          category_name: v.category,
          previous_category: "other",
          merchant_id: null,
          merchant_key: v.merchantKey,
          description_key: v.descriptionKey,
          source: "correction",
        },
      ]);

      // Evidence that must stay out of a personal capture of this merchant.
      // (Recording a later choice prunes evidence of deleted transactions,
      // so the deleted one is recorded last.)
      const irrelevant = [];
      if (v.twin) {
        const twin = await insertExpense(pg, { merchant: v.twin.merchant, description: v.twin.description });
        assert.equal((await edit(pg, twin, { category: v.twin.category })).result.status, 200);
        irrelevant.push([ALICE, null, "expense", v.twin.category]);
      }
      irrelevant.push(...(await recordIrrelevantEvidence(pg, v)));
      assert.deepEqual(
        (await choiceRows(pg)).map(summary),
        [[ALICE, null, "expense", v.category], ...irrelevant],
        "every correction above was recorded, each in its own space",
      );

      // ── 2. A later wallet capture of the same merchant. ──
      const before = (await choiceRows(pg)).length;
      const later = await capture(pg, { transaction: v.capture, model: followsEvidence });
      assert.equal(later.result.status, 200, JSON.stringify(later.result.body));
      assert.equal(later.categoryCalls.length, 1);
      const [call] = later.categoryCalls;
      // ── 3. Relevance: exactly this one choice, as data beside the transaction. ──
      assert.deepEqual(call.body.transactions[0].pastChoices, [shown(v.category, v.merchant, v.description)]);
      assert.equal(call.body.transactions.length, 1);
      const instruction = String(call.config.systemInstruction);
      for (const text of [v.description, v.merchant, v.unrelated.description].filter(Boolean))
        assert.ok(!instruction.includes(text), "transaction text never enters the instruction");
      // The model's answer is applied, and the stored row carries it.
      assert.equal(later.saved.category, currentCategory(v.category));
      assert.equal(later.saved.household_id, null);
      assert.equal(later.saved.user_id, ALICE);
      assert.equal(later.result.body.data.category, currentCategory(v.category));
      // A capture is not a user choice: nothing new is recorded.
      assert.equal((await choiceRows(pg)).length, before);

      // ── 4. The user asks to always use this category. ──
      const remember = await manage(pg, { action: "set_preference", expenseId: corrected, category: v.category });
      assert.equal(remember.result.status, 200, JSON.stringify(remember.result.body));
      const anchor = v.merchant ? ["merchant", v.merchantKey, v.merchant] : ["description", v.descriptionKey, v.description];
      assert.deepEqual(
        [remember.result.body.preference.anchorKind, remember.result.body.preference.anchorKey, remember.result.body.preference.category],
        [anchor[0], anchor[1], v.category],
      );
      assert.deepEqual(await preferenceRows(pg), [
        {
          user_id: ALICE,
          household_id: null,
          transaction_type: "expense",
          anchor_kind: anchor[0],
          anchor_key: anchor[1],
          label: anchor[2],
          category_name: v.category,
        },
      ]);

      // The next capture of the merchant takes the preference: no category call.
      const remembered = await capture(pg, {
        transaction: v.capture,
        model: modelAnswering(() => "restaurants"),
      });
      assert.equal(remembered.result.status, 200, JSON.stringify(remembered.result.body));
      assert.equal(remembered.categoryCalls.length, 0);
      assert.equal(remembered.saved.category, v.category);
      // Any other model call is the merchant-identity check, which never classifies.
      for (const other of remembered.otherCalls)
        assert.ok(!JSON.stringify(other.config?.tools ?? "").includes("categorize_transactions"));

      // The same merchant in another space still goes to the model, with that
      // space's evidence only.
      const elsewhere = await capture(pg, { household: HOME, transaction: v.capture, model: followsEvidence });
      assert.equal(elsewhere.result.status, 200, JSON.stringify(elsewhere.result.body));
      assert.equal(elsewhere.categoryCalls.length, 1);
      assert.deepEqual(elsewhere.categoryCalls[0].body.transactions[0].pastChoices, [
        shown("gifts", v.merchant, v.description),
      ]);
      assert.equal(elsewhere.saved.household_id, HOME);
      assert.equal(elsewhere.saved.category, "gifts");

      // A space with no evidence at all: the model gets no history.
      const away = await capture(pg, { household: AWAY, transaction: v.capture, model: followsEvidence });
      assert.equal(away.result.status, 200, JSON.stringify(away.result.body));
      assert.equal(away.categoryCalls.length, 1);
      assert.equal("pastChoices" in away.categoryCalls[0].body.transactions[0], false);

      if (v.twin) {
        // A merchant one vowel sign away is a different merchant: it keeps its
        // own evidence and gets no preference from its twin.
        const twin = await capture(pg, {
          transaction: { merchantName: v.twin.merchant, note: "चीनी" },
          model: followsEvidence,
        });
        assert.equal(twin.categoryCalls.length, 1);
        assert.deepEqual(twin.categoryCalls[0].body.transactions[0].pastChoices, [
          shown(v.twin.category, v.twin.merchant, v.twin.description),
        ]);
        assert.equal(twin.saved.category, currentCategory(v.twin.category));
      }
    }));

  test(`step 3 (${name}): with only irrelevant evidence the request is identical to the no-history request`, async () => {
    const empty = await database(v.custom);
    const noisy = await database(v.custom);
    try {
      await recordIrrelevantEvidence(noisy, v);
      assert.equal((await choiceRows(noisy)).length, 5);
      const send = (pg) =>
        capture(pg, { key: "same-capture", transaction: v.capture, model: followsEvidence });
      const baseline = await send(empty);
      const withNoise = await send(noisy);
      assert.equal(baseline.categoryCalls.length, 1);
      assert.equal(withNoise.categoryCalls.length, 1);
      assert.equal("pastChoices" in withNoise.categoryCalls[0].body.transactions[0], false);
      // Byte for byte what would be sent: model, instruction, tools and body.
      // (Each handler runs in its own realm, so compare the serialised form.)
      const sent = (call) => JSON.stringify([call.config, call.request]);
      assert.equal(sent(withNoise.categoryCalls[0]), sent(baseline.categoryCalls[0]));
      assert.equal(withNoise.saved.category, baseline.saved.category);
    } finally {
      await empty.close();
      await noisy.close();
    }
  });
}

test("step 5: precedence — rule once on a reviewed answer, held rule ignored, preference over rule, user's own pick over both", () =>
  withDatabase([], async (pg) => {
    // Two rules saved through the app's settings action; the second would
    // chain from the first's target if rules were applied more than once.
    for (const [fromCategory, toCategory] of [
      ["restaurants", "coffee & tea"],
      ["coffee & tea", "snacks"],
    ]) {
      const saved = await manage(pg, { action: "save_rule", transactionType: "expense", fromCategory, toCategory });
      assert.equal(saved.result.status, 200, JSON.stringify(saved.result.body));
    }
    // A rule written straight to the table by an older app, as the signed-in user.
    await asClient(pg, ALICE, (tx) =>
      tx.query(
        `insert into public.user_category_remaps (user_id, transaction_type, from_category_name, to_category_name)
         values ($1, 'expense', 'groceries', 'household supplies')`,
        [ALICE],
      ),
    );
    assert.deepEqual(
      await rows(pg, "select from_category_name, to_category_name, held from public.user_category_remaps order by from_category_name"),
      [
        { from_category_name: "coffee & tea", to_category_name: "snacks", held: false },
        { from_category_name: "groceries", to_category_name: "household supplies", held: true },
        { from_category_name: "restaurants", to_category_name: "coffee & tea", held: false },
      ],
    );

    // The model reviews the capture and answers "restaurants": the rule turns
    // it into "coffee & tea", once.
    const ruled = await capture(pg, {
      transaction: { merchantName: "Kopi Corner", note: "kopi o" },
      model: modelAnswering(() => "restaurants"),
    });
    assert.equal(ruled.categoryCalls.length, 1);
    assert.equal(ruled.saved.category, "coffee & tea");

    // A held rule is not applied to the model's answer.
    const held = await capture(pg, {
      transaction: { merchantName: "Pasar Tani", note: "sayur" },
      model: modelAnswering(() => "groceries"),
    });
    assert.equal(held.categoryCalls.length, 1);
    assert.equal(held.saved.category, "groceries");

    // The user corrects the Kopi Corner capture to "restaurants" and asks to
    // always use it. The preference is applied directly; the rule whose source
    // is "restaurants" is not applied to it.
    assert.equal((await edit(pg, ruled.saved.id, { category: "restaurants" })).result.status, 200);
    const preference = await manage(pg, { action: "set_preference", expenseId: ruled.saved.id, category: "restaurants" });
    assert.equal(preference.result.body.preference.category, "restaurants");
    const preferred = await capture(pg, {
      transaction: { merchantName: "Kopi Corner", note: "teh tarik" },
      model: modelAnswering(() => "restaurants"),
    });
    assert.equal(preferred.categoryCalls.length, 0);
    assert.equal(preferred.saved.category, "restaurants");

    // A manual save where the user picked the category stores exactly that,
    // over the preference for the merchant and the rule for the category,
    // and records it as evidence.
    const manual = await manualSave(pg, {
      category: "Coffee & Tea",
      categorySource: "user",
      merchant: "Kopi Corner",
      description: "kopi peng",
    });
    assert.equal(manual.result.status, 200, JSON.stringify(manual.result.body));
    const stored = await expenseRow(pg, manual.result.body.data.id);
    assert.equal(stored.category, "coffee & tea");
    const evidence = (await choiceRows(pg)).filter((row) => row.expense_id === stored.id);
    assert.deepEqual(evidence, [
      {
        user_id: ALICE,
        expense_id: stored.id,
        household_id: null,
        transaction_type: "expense",
        category_name: "coffee & tea",
        previous_category: null,
        merchant_id: null,
        merchant_key: "kopi corner",
        description_key: "kopi peng",
        source: "manual_entry",
      },
    ]);
  }));

test("step 6: renaming and deleting a category carries or removes what was learned for it", () =>
  withDatabase([], async (pg) => {
    const created = await manage(pg, { action: "upsert", name: "Beans", transactionType: "expense" });
    assert.equal(created.result.status, 200, JSON.stringify(created.result.body));
    const id = await insertExpense(pg, { merchant: "Blue Bottle", description: "whole beans" });
    assert.equal((await edit(pg, id, { category: "beans" })).result.status, 200);
    assert.equal(
      (await manage(pg, { action: "set_preference", expenseId: id, category: "beans" })).result.body.preference.category,
      "beans",
    );
    const learned = async () => ({
      choices: (await choiceRows(pg)).map((row) => row.category_name),
      preferences: (await preferenceRows(pg)).map((row) => row.category_name),
    });
    assert.deepEqual(await learned(), { choices: ["beans"], preferences: ["beans"] });

    // Rename: the evidence, the preference and the transaction follow the name.
    const renamed = await manage(pg, {
      action: "rename",
      oldName: "beans",
      oldTransactionType: "expense",
      newName: "coffee beans",
      newTransactionType: "expense",
    });
    assert.equal(renamed.result.status, 200, JSON.stringify(renamed.result.body));
    assert.deepEqual(await learned(), { choices: ["coffee beans"], preferences: ["coffee beans"] });
    assert.equal((await expenseRow(pg, id)).category, "coffee beans");
    const afterRename = await capture(pg, {
      transaction: { merchantName: "Blue Bottle", note: "espresso" },
      model: modelAnswering(() => "groceries"),
    });
    assert.equal(afterRename.categoryCalls.length, 0);
    assert.equal(afterRename.saved.category, "coffee beans");

    // Delete: what was learned for the category goes; nothing is repointed.
    const deleted = await manage(pg, { action: "delete", name: "coffee beans", transactionType: "expense" });
    assert.equal(deleted.result.status, 200, JSON.stringify(deleted.result.body));
    assert.deepEqual(await learned(), { choices: [], preferences: [] });
    const afterDelete = await capture(pg, {
      transaction: { merchantName: "Blue Bottle", note: "espresso" },
      model: modelAnswering((transaction) => transaction.pastChoices?.[0]?.category ?? "dining out"),
    });
    assert.equal(afterDelete.categoryCalls.length, 1);
    assert.equal("pastChoices" in afterDelete.categoryCalls[0].body.transactions[0], false);
    assert.equal(afterDelete.saved.category, "dining out");
  }));
