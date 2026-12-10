import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assistantHeaders,
  CONVERSATION_ID,
  createScriptedClient,
  internalHeaders,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

// save-expense and save-income when a model chose the category: a bot calling
// through the internal service, or an assistant. With the category resolver on
// they follow the same precedence and validation as a batch row, with no model
// call. A signed-in user's own request is untouched in both modes. The real
// handlers run; only the database is scripted, and any model SDK or network
// request fails the test.

const USER = "11111111-1111-4111-8111-111111111111";
const GUEST = "77777777-7777-4777-8777-777777777777";
const SPACE = "22222222-2222-4222-8222-222222222222";
const OTHER_SPACE = "33333333-3333-4333-8333-333333333333";
const TOKEN = "user-token";
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The user's own categories, one per script, as sanitising stores them. */
const CUSTOM = {
  expense: ["保育料", "مطاعم", "किराना", "อาหาร", "продукты", "haustier"],
  income: ["副業", "دخل إضافي", "किराया आय", "รายได้เสริม", "подработка"],
};
/** A label no list contains, per script. */
const INVENTED = [
  "Dining",
  "外食費",
  "مصاريف متنوعة",
  "बाहर का खाना",
  "ค่าอาหารนอกบ้าน",
  "Кафе и рестораны",
];

const SAVES = {
  "save-expense": { type: "expense", builtIn: "groceries", ruleTarget: "rent" },
  "save-income": { type: "income", builtIn: "salary", ruleTarget: "bonus" },
};

const legacyKey = (text) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

async function fixture(name, options = {}) {
  const { type } = SAVES[name];
  const inserts = [];
  const ensured = [];
  const tables = {
    user_transaction_categories: [
      ...CUSTOM.expense.map((category) => ({ name: category, transaction_type: "expense" })),
      ...CUSTOM.income.map((category) => ({ name: category, transaction_type: "income" })),
    ].map((row) => ({ user_id: USER, ...row })),
    user_hidden_transaction_categories: (options.hidden ?? []).map((category) => ({
      user_id: USER,
      category_name: category,
      transaction_type: type,
    })),
    user_category_remaps: (options.rules ?? []).map(([from, to, extra]) => ({
      user_id: USER,
      transaction_type: type,
      from_category_name: from,
      to_category_name: to,
      use_count: 1,
      last_used_at: null,
      held: false,
      ...extra,
    })),
    user_category_preferences: (options.remembered ?? []).map(([text, category]) => ({
      user_id: USER,
      transaction_type: type,
      match_key: legacyKey(text),
      category_name: category,
      use_count: 1,
      last_used_at: null,
      is_user_confirmed: true,
    })),
    user_classification_preferences: (options.preferences ?? []).map((row, index) => ({
      id: `preference-${index}`,
      user_id: USER,
      household_id: null,
      transaction_type: type,
      anchor_kind: "merchant",
      merchant_id: null,
      updated_at: "2026-12-01T00:00:00Z",
      ...row,
    })),
    household_members: [{ id: "member-1", household_id: SPACE, user_id: USER }],
  };
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    respond(q) {
      if (q.table === "expenses" && q.operation === "insert") {
        const row = plain(q.value);
        inserts.push(row);
        return { data: row, error: null };
      }
      if (q.table === "user_transaction_categories" && q.operation === "upsert") {
        ensured.push(plain(q.value).name);
        return { data: { id: "category" }, error: null };
      }
      if (q.table === "user_contacts" && q.terminal === "maybeSingle") {
        if (q.filters.phone_e164 === `gpt:${CONVERSATION_ID}`)
          return {
            data: { id: "guest-contact", user_id: GUEST, preferred_currency: "USD" },
            error: null,
          };
        return { data: { id: "contact", preferred_currency: "USD" }, error: null };
      }
      if (q.operation !== "select" || !(q.table in tables)) return undefined;
      // Equality, null and `in` filters, as the database applies them.
      const rows = tables[q.table].filter(
        (row) =>
          Object.entries(q.filters).every(
            ([key, value]) => !(key in row) || (row[key] ?? null) === value,
          ) &&
          Object.entries(q.ins).every(
            ([key, values]) => !(key in row) || values.includes(row[key]),
          ),
      );
      return q.terminal === "list"
        ? { data: rows, error: null, count: rows.length }
        : { data: rows[0] ?? null, error: null };
    },
  });
  const { send, unreached } = await loadHandler(`${name}/index.ts`, {
    client,
    env: options.mode ? { CATEGORY_RESOLVER_MODE: options.mode } : {},
    stubs: {
      // Not reached by a personal or private-space save.
      "shared/household-expense-notifications.ts": {},
    },
  });
  return {
    client,
    inserts,
    ensured,
    unreached,
    reads: () =>
      client.queries
        .filter((q) => q.operation === "select")
        .map((q) => q.table),
    save: (overrides = {}, headers = internalHeaders) =>
      send(
        {
          userId: USER,
          amount: 12.5,
          currency: "USD",
          date: "2026-12-01",
          clientCreatedAt: "2026-12-01T12:00:00+00:00",
          description: "weekly shop",
          ...overrides,
        },
        headers,
      ),
  };
}

/** Save one row and return the category that was stored. */
async function stored(name, options, overrides, headers) {
  const f = await fixture(name, options);
  const response = await f.save(overrides, headers);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(f.inserts.length, 1);
  // No model SDK, and nothing outside the scripted database, was reached.
  assert.deepEqual(f.unreached, []);
  assert.equal(
    f.client.rpcCalls.some((call) => call.name === "match_user_category_choices"),
    false,
  );
  return { category: f.inserts[0].category, f };
}

for (const [name, { type, builtIn, ruleTarget }] of Object.entries(SAVES)) {
  const on = { mode: "on" };

  test(`${name}, bot, resolver on: a label outside the user's list is stored as other and never becomes a category`, async () => {
    for (const label of INVENTED) {
      const { category, f } = await stored(name, on, { category: label });
      assert.equal(category, "other", label);
      assert.deepEqual(f.ensured, [], label);
    }
  });

  test(`${name}, bot, resolver on: a label in the list is stored as sanitised, whatever its case or spacing`, async () => {
    for (const [label, expected] of [
      [builtIn, builtIn],
      [`  ${builtIn.toUpperCase()} `, builtIn],
      ...CUSTOM[type].map((category) => [` ${category}\n`, category]),
      [` ${CUSTOM[type][4].toUpperCase()} `, CUSTOM[type][4]],
    ]) {
      const { category, f } = await stored(name, on, { category: label });
      assert.equal(category, expected, label);
      assert.deepEqual(f.ensured, [], label);
    }
  });

  test(`${name}, bot, resolver on: a learned preference of the verified space decides, and only that space's`, async () => {
    const merchant = "ร้านป้าแดง";
    const preferences = [
      { anchor_key: merchant, category_name: CUSTOM[type][0] },
      { anchor_key: merchant, category_name: CUSTOM[type][1], household_id: SPACE },
      { anchor_key: merchant, category_name: CUSTOM[type][2], household_id: OTHER_SPACE },
    ];
    const options = { ...on, preferences };
    const personal = await stored(name, options, { category: builtIn, merchant });
    assert.equal(personal.category, CUSTOM[type][0]);
    // A private space the user belongs to.
    const space = await stored(name, options, {
      category: builtIn,
      merchant,
      householdId: SPACE,
      isPortfolio: true,
    });
    assert.equal(space.category, CUSTOM[type][1]);
    // An invented label loses to the preference too.
    const invented = await stored(name, options, { category: "Dining", merchant });
    assert.equal(invented.category, CUSTOM[type][0]);
  });

  test(`${name}, bot, resolver on: a space the user does not belong to is never read`, async () => {
    const merchant = "Corner Shop";
    const f = await fixture(name, {
      ...on,
      preferences: [
        { anchor_key: "corner shop", category_name: CUSTOM[type][2], household_id: OTHER_SPACE },
      ],
    });
    const response = await f.save({
      category: builtIn,
      merchant,
      householdId: OTHER_SPACE,
    });
    // save-expense and save-income store such a save as personal today.
    assert.equal(response.status, 200);
    assert.equal(f.inserts[0].household_id ?? null, null);
    assert.equal(f.inserts[0].category, builtIn);
    const preferenceReads = f.client.queries.filter(
      (q) => q.table === "user_classification_preferences",
    );
    assert.ok(preferenceReads.length > 0);
    for (const read of preferenceReads) {
      assert.equal(read.filters.user_id, USER);
      assert.equal(read.filters.household_id, null);
    }
  });

  test(`${name}, bot, resolver on: a remembered description, then one rule for the label, applied once`, async () => {
    const options = {
      ...on,
      remembered: [["十月の買い物", CUSTOM[type][0]]],
      rules: [
        [builtIn, ruleTarget],
        [ruleTarget, CUSTOM[type][1]],
        [CUSTOM[type][3], builtIn, { held: true }],
      ],
    };
    const text =
      type === "income"
        ? { merchant: "十月の買い物" }
        : { description: "十月の買い物" };
    assert.equal(
      (await stored(name, options, { category: builtIn, ...text })).category,
      CUSTOM[type][0],
    );
    // One rule; its result is never fed to another rule.
    assert.equal(
      (await stored(name, options, { category: builtIn })).category,
      ruleTarget,
    );
    // A held rule is not a rule.
    assert.equal(
      (await stored(name, options, { category: CUSTOM[type][3] })).category,
      CUSTOM[type][3],
    );
  });

  test(`${name}, bot, resolver on: a hidden label is not stored, unless its rule points at a visible one`, async () => {
    const hidden = { ...on, hidden: [builtIn] };
    assert.equal((await stored(name, hidden, { category: builtIn })).category, "other");
    assert.equal(
      (
        await stored(
          name,
          { ...hidden, rules: [[builtIn, ruleTarget]] },
          { category: builtIn },
        )
      ).category,
      ruleTarget,
    );
  });

  test(`${name}, bot, resolver on: an already resolved label skips the tiers only while it is in the list`, async () => {
    const options = { ...on, rules: [[builtIn, ruleTarget]] };
    const kept = await stored(name, options, {
      category: builtIn,
      categoryAlreadyResolved: true,
    });
    assert.equal(kept.category, builtIn);
    assert.equal(kept.f.reads().includes("user_classification_preferences"), false);
    const invented = await stored(name, options, {
      category: "Dining",
      categoryAlreadyResolved: true,
    });
    assert.equal(invented.category, "other");
    assert.deepEqual(invented.f.ensured, []);
  });

  test(`${name}, resolver on: categorySource "user" still stores the category as chosen, with no lookup`, async () => {
    for (const headers of [internalHeaders, sessionHeaders(TOKEN)]) {
      const { category, f } = await stored(
        name,
        {
          ...on,
          rules: [[CUSTOM[type][0], ruleTarget]],
          preferences: [{ anchor_key: "sakura", category_name: ruleTarget }],
        },
        { category: CUSTOM[type][0], merchant: "Sakura", categorySource: "user" },
        headers,
      );
      assert.equal(category, CUSTOM[type][0]);
      for (const table of [
        "user_category_remaps",
        "user_category_preferences",
        "user_classification_preferences",
      ])
        assert.equal(f.reads().includes(table), false, table);
    }
  });

  for (const mode of [undefined, "on"]) {
    test(`${name}, manual entry, resolver ${mode ?? "off"}: a category the user picked beats preference, memory and rule, in any script`, async () => {
      const merchant = "ร้านป้าแดง";
      const text = "十月の買い物";
      for (const picked of [
        ...CUSTOM[type],
        builtIn,
        "other",
        // A name the user typed that is not in their list yet.
        "Brand New Name",
        "新しいカテゴリ",
        "فئة جديدة",
        "नई श्रेणी",
        "หมวดใหม่",
        "Новая категория",
      ]) {
        const { category, f } = await stored(
          name,
          {
            mode,
            // Everything that could replace the pick points elsewhere.
            preferences: [
              { anchor_key: merchant, category_name: ruleTarget },
              {
                anchor_key: text,
                anchor_kind: "description",
                category_name: ruleTarget,
              },
            ],
            remembered: [
              [text, ruleTarget],
              [merchant, ruleTarget],
            ],
            rules: [[picked.toLowerCase(), ruleTarget]],
          },
          { category: picked, merchant, description: text, categorySource: "user" },
          sessionHeaders(TOKEN),
        );
        assert.equal(category, picked.toLowerCase(), picked);
        // No preference, memory or rule was even read.
        for (const table of [
          "user_category_remaps",
          "user_category_preferences",
          "user_classification_preferences",
        ])
          assert.equal(f.reads().includes(table), false, `${picked}: ${table}`);
      }
    });
  }

  test(`${name}, bot, resolver off: nothing changed (the label is stored and saved as a category)`, async () => {
    for (const mode of [undefined, "off", "unknown"]) {
      const { category, f } = await stored(name, { mode }, { category: "Dining" });
      assert.equal(category, "dining");
      assert.deepEqual(f.ensured, ["dining"]);
      // Today's two reads, and none of the resolver's.
      for (const table of ["user_category_preferences", "user_category_remaps"])
        assert.equal(f.reads().includes(table), true, table);
      for (const table of [
        "user_classification_preferences",
        "user_transaction_categories",
        "user_hidden_transaction_categories",
      ])
        assert.equal(f.reads().includes(table), false, table);
    }
    // Today's memory and rule still apply, exactly as before.
    const text = type === "income" ? { merchant: "Acme" } : { description: "Acme" };
    assert.equal(
      (
        await stored(
          name,
          { remembered: [["Acme", CUSTOM[type][0]]], rules: [[builtIn, ruleTarget]] },
          { category: builtIn, ...text },
        )
      ).category,
      CUSTOM[type][0],
    );
    assert.equal(
      (await stored(name, { rules: [[builtIn, ruleTarget]] }, { category: builtIn }))
        .category,
      ruleTarget,
    );
  });

  test(`${name}, signed-in user without categorySource: identical with the resolver on and off, and a typed name still creates a category`, async () => {
    const options = {
      rules: [[builtIn, ruleTarget]],
      remembered: [["Acme", CUSTOM[type][0]]],
      preferences: [{ anchor_key: "sakura", category_name: CUSTOM[type][1] }],
    };
    for (const overrides of [
      { category: "My Brand New Category", merchant: "Sakura" },
      { category: "新しいカテゴリ" },
      { category: "فئة جديدة" },
      { category: "नई श्रेणी" },
      { category: "หมวดใหม่" },
      { category: "Новая категория" },
      { category: builtIn },
      { category: builtIn, categoryAlreadyResolved: true },
      { category: "Dining", categoryAlreadyResolved: true },
    ]) {
      const off = await stored(name, options, overrides, sessionHeaders(TOKEN));
      const resolverOn = await stored(
        name,
        { ...options, mode: "on" },
        overrides,
        sessionHeaders(TOKEN),
      );
      const label = JSON.stringify(overrides);
      assert.deepEqual(resolverOn.f.inserts, off.f.inserts, label);
      assert.deepEqual(resolverOn.f.ensured, off.f.ensured, label);
      assert.deepEqual(plain(resolverOn.f.client.queries), plain(off.f.client.queries), label);
      assert.deepEqual(plain(resolverOn.f.client.rpcCalls), plain(off.f.client.rpcCalls), label);
    }
    // The older app's ability to create a category by typing it is intact.
    const typed = await stored(
      name,
      { mode: "on" },
      { category: "My Brand New Category" },
      sessionHeaders(TOKEN),
    );
    assert.equal(typed.category, "my brand new category");
    assert.deepEqual(typed.f.ensured, ["my brand new category"]);
  });

  test(`${name}, bot, resolver in flag mode: off for a user without the flag, on with it`, async () => {
    const withFlag = async (enabled) => {
      const f = await fixture(name, { mode: "flag" });
      f.client.rpcCalls.length = 0;
      const original = f.client.rpc.bind(f.client);
      f.client.rpc = (rpcName, args) => {
        if (rpcName !== "is_feature_enabled") return original(rpcName, args);
        f.client.rpcCalls.push({ name: rpcName, args });
        return Promise.resolve({ data: enabled, error: null });
      };
      await f.save({ category: "Dining" });
      return f.inserts[0].category;
    };
    assert.equal(await withFlag(false), "dining");
    assert.equal(await withFlag(true), "other");
  });
}

test("save-expense, assistant, resolver on: its model's label is validated like a bot's", async () => {
  const f = await fixture("save-expense", { mode: "on" });
  // The assistant's guest account has its own, default, list.
  const invented = await f.save({ category: "Dining", userId: undefined }, assistantHeaders);
  assert.equal(invented.status, 200, JSON.stringify(invented.body));
  assert.equal(f.inserts[0].user_id, GUEST);
  assert.equal(f.inserts[0].category, "other");
  assert.deepEqual(f.ensured, []);
  const listed = await f.save({ category: " Groceries ", userId: undefined }, assistantHeaders);
  assert.equal(listed.status, 200);
  assert.equal(f.inserts[1].category, "groceries");
  assert.deepEqual(f.unreached, []);
});

test("save-expense, assistant, resolver off: nothing changed", async () => {
  const f = await fixture("save-expense", {});
  const response = await f.save({ category: "Dining", userId: undefined }, assistantHeaders);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(f.inserts[0].category, "dining");
  assert.deepEqual(f.ensured, ["dining"]);
});
