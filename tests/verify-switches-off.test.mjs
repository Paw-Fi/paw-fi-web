// Verification workstream: what is live with every switch off.
//
// CATEGORY_RESOLVER_MODE and CATEGORY_CHOICE_RECORDING_ENABLED are unset in
// every test here. Each test states what the deployed code does and how that
// compares with the production commit.
//
// The comparison is real, not remembered. Run this same file against a
// checkout of the production commit:
//
//   VERIFY_FUNCTIONS_DIR=/path/to/production/supabase/functions \
//     node --experimental-strip-types --experimental-vm-modules --test \
//     tests/verify-switches-off.test.mjs
//
// A test that claims "unchanged" asserts the same pinned values on both
// trees. A test that covers a deliberate change asserts the old behaviour on
// the production tree and the new behaviour on this one, so the difference is
// written down exactly once, in the assertion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  describeTrip,
  loadModule,
  onOtherTree as PRODUCTION,
  scriptedModel,
  scriptedSupabase,
  SUPABASE_JS,
} from "./verify-harness.mjs";
import {
  HOUSEHOLD,
  sessionHeaders,
  USER,
  walletCapture,
} from "./verify-wallet-capture.mjs";

const EXPENSE = "22222222-2222-4222-8222-222222222222";
const sha = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** A value built inside the function's realm, as plain data of this one. */
const plain = (value) => JSON.parse(JSON.stringify(value));
const NEW_OBJECTS = [
  "user_classification_preferences",
  "user_category_choices",
  "match_user_category_choices",
  "record_user_category_choice",
  "set_user_classification_preference",
  "is_feature_enabled",
];
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "verify-internal-key",
  GEMINI_API_KEY: "unused",
};

/** A database that answers anything; `script` decides the interesting rows. */
const permissive = (script) =>
  scriptedSupabase((request) => {
    const scripted = script?.(request);
    if (scripted !== undefined) return scripted;
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc") return { data: null, error: null };
    if (request.operation === "select")
      return { data: request.single ? null : [], error: null, count: 0 };
    const row = Array.isArray(request.value) ? request.value : { id: EXPENSE, ...request.value };
    return { data: request.single ? row : [row].flat(), error: null };
  });
const trips = (db) => db.requests.map(describeTrip);
const assertNothingNew = (db) => {
  for (const request of db.requests)
    assert.ok(!NEW_OBJECTS.includes(request.name), `unexpected round trip: ${describeTrip(request)}`);
};

// ── (a) Bank provider category mapping ──────────────────────────────────────

const plaidTransaction = (category) => ({
  transaction_id: "t",
  account_id: "a",
  // Money that comes in is negative, and only that is a kind of income.
  amount: category?.primary === "INCOME" ? -5 : 5,
  date: "2026-11-01",
  name: "x",
  personal_finance_category: category,
});

/** Provider codes whose category is the same on both trees. */
const UNCHANGED_CODES = [
  [{ detailed: "FOOD_AND_DRINK_GROCERIES", primary: "FOOD_AND_DRINK" }, "groceries"],
  [{ detailed: "INCOME_WAGES", primary: "INCOME" }, "salary"],
  [{ detailed: "TOTALLY_UNKNOWN", primary: "ALSO_UNKNOWN" }, "other"],
  [null, null],
  [{}, null],
];
/** [provider category, production result, result now]. */
const CHANGED_CODES = [
  [{ detailed: "FOOD_AND_DRINK_COFFEE", primary: "FOOD_AND_DRINK" }, "coffee & tea", "coffee & snacks"],
  [{ detailed: "GENERAL_SERVICES_AUTOMOTIVE", primary: "GENERAL_SERVICES" }, "car repairs", "car maintenance"],
  [{ detailed: "PERSONAL_CARE_GYMS_AND_FITNESS_CENTERS", primary: "PERSONAL_CARE" }, "fitness & gym", "fitness"],
  [{ detailed: "TRANSPORTATION_GAS", primary: "TRANSPORTATION" }, "fuel / gas", "fuel gas"],
  [{ detailed: "RENT_AND_UTILITIES_WATER", primary: "RENT_AND_UTILITIES" }, "water", "utilities"],
  [{ primary: "MEDICAL" }, "medical care", "healthcare"],
  [{ primary: "FOOD_AND_DRINK" }, "food & drinks", "dining out"],
  // A top-level code is now mapped by an exact table.
  [{ primary: "ENTERTAINMENT" }, "other", "hobbies"],
  [{ primary: "GENERAL_MERCHANDISE" }, "other", "shopping"],
  [{ primary: "HOME_IMPROVEMENT" }, "other", "home maintenance"],
  [{ primary: "GOVERNMENT_AND_NON_PROFIT" }, "other", "fees & charges"],
  // Production guessed these from letters inside the code ("car", "sport").
  [{ primary: "PERSONAL_CARE" }, "car repairs", "personal care"],
  [{ primary: "TRANSPORTATION" }, "sports & exercise", "transportation"],
  // A detailed code Moneko does not know now falls back to its top-level code.
  [{ detailed: "MEDICAL_FUTURE_CODE", primary: "MEDICAL" }, "other", "healthcare"],
  [{ detailed: "PERSONAL_CARE_FUTURE_CODE", primary: "PERSONAL_CARE" }, "car repairs", "personal care"],
  // An unknown code is "other"; production guessed from its spelling.
  [{ detailed: "CARD_SERVICES", primary: "CARD_SERVICES" }, "car repairs", "other"],
  [{ detailed: "HEALTHCARE_PLANS", primary: "HEALTHCARE_PLANS" }, "car repairs", "other"],
  [{ detailed: "SPORTSBOOK", primary: "SPORTSBOOK" }, "sports & exercise", "other"],
  [{ detailed: "RENTAL_CARS_X", primary: "RENTAL_CARS_X" }, "rent", "other"],
];

test("(a) bank sync mapping: known codes are unchanged, unknown codes are no longer guessed", async () => {
  const client = await loadModule("shared/plaid-client.ts", { stubs: { [SUPABASE_JS]: {} } });
  const mapped = (category) =>
    client.exports.mapPlaidTransactionToExpense({
      userId: USER,
      bankAccountId: "bank-1",
      transaction: plaidTransaction(category),
    }).category;
  for (const [category, expected] of UNCHANGED_CODES)
    assert.equal(mapped(category), expected, JSON.stringify(category));
  for (const [category, before, now] of CHANGED_CODES)
    assert.equal(mapped(category), PRODUCTION ? before : now, JSON.stringify(category));
  // Nothing is logged about a code, known or not.
  assert.deepEqual(client.logs.filter((entry) => entry.level !== "warn"), []);
});

test("(a) recurring-stream mapping uses the same exact table", async () => {
  const cases = [...UNCHANGED_CODES.slice(0, 8), ...CHANGED_CODES].map(([category, ...results], index) => ({
    category,
    expected: results.length === 1 ? results[0] : results[PRODUCTION ? 0 : 1],
    id: `stream-${index}`,
  }));
  const db = scriptedSupabase((request) =>
    request.operation === "select" || request.kind === "rpc"
      ? { data: request.single ? null : [], error: null }
      : { data: [], error: null },
  );
  const recurring = await loadModule("shared/plaid-recurring.ts", {
    stubs: {
      [SUPABASE_JS]: { createClient: db.createClient },
      "shared/plaid-client.ts": {
        getPlaidRecurringTransactions: async () => ({
          inflow_streams: [],
          outflow_streams: cases.map(({ category, id }, index) => ({
            account_id: "provider-account",
            stream_id: id,
            status: "MATURE",
            is_active: true,
            frequency: "MONTHLY",
            last_amount: { amount: 10 + index, iso_currency_code: "EUR" },
            predicted_next_date: "2026-12-20",
            last_date: "2026-11-20",
            first_date: "2026-01-20",
            // Distinct payees so the streams are not merged as duplicates.
            merchant_name: `Études SARL ${index}`,
            description: `abonnement ${index}`,
            personal_finance_category: category,
            transaction_ids: [`${id}-1`, `${id}-2`, `${id}-3`],
          })),
          updated_datetime: "2026-12-01T00:00:00Z",
        }),
      },
    },
  });
  const result = await recurring.exports.refreshPlaidRecurringTemplates({
    supabase: db.createClient(),
    accessToken: "unused",
    userId: USER,
    householdId: null,
    accounts: [
      { id: "bank-1", providerAccountId: "provider-account", currency: "EUR", type: "depository", subtype: "checking" },
    ],
    linkedWalletsByBankAccountId: new Map(),
  });
  assert.equal(result.providerStreamCount, cases.length);
  const templates = db.requests
    .filter((request) => request.name === "expenses" && request.operation === "insert")
    .flatMap((request) => [request.value].flat());
  assert.equal(templates.length, cases.length);
  for (const { id, expected, category } of cases) {
    const template = templates.find((row) => String(row.idempotency_key).endsWith(`:${id}`));
    assert.ok(template, id);
    assert.equal(template.category, expected, JSON.stringify(category));
  }
});

// ── (b) categoryHintVerified in wallet capture ──────────────────────────────

const rule = (from, to, fields = {}) => ({
  user_id: USER,
  transaction_type: "expense",
  from_category_name: from,
  to_category_name: to,
  use_count: 1,
  ...fields,
});
const verifiedHint = { transaction: { categoryHint: "transfers", categoryHintVerified: true } };

test("(b) a signed-in client's categoryHintVerified is ignored: its hint is reviewed and its rule is not applied", async () => {
  for (const headers of [
    sessionHeaders,
    // A client cannot promote itself with a made-up internal key either.
    { ...sessionHeaders, "X-Moneko-Internal-Key": "not-the-secret" },
  ]) {
    const f = await walletCapture({ remaps: [rule("transfers", "car repairs")] });
    const result = await f.capture({ ...verifiedHint, userId: USER }, headers);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const ignored = f.logs.filter((entry) => entry.text.includes("Ignored a client's categoryHintVerified"));
    if (PRODUCTION) {
      // Production trusted the flag from anyone: no review, rule applied.
      assert.equal(f.inserts[0].category, "car repairs");
      assert.equal(f.categoryModelCalls().length, 0);
      assert.equal(ignored.length, 0);
    } else {
      // The model reviews the hint, and only the reviewed answer could
      // trigger a rule ("groceries" has none).
      assert.equal(f.inserts[0].category, "groceries");
      assert.equal(f.categoryModelCalls().length, 1);
      assert.equal(ignored.length, 1);
      // The warning names the capture, not the transaction.
      assert.deepEqual(Object.keys(ignored[0].args[1]).sort(), ["captureId", "captureSource"]);
    }
    assert.equal(f.inserts[0].user_id, USER);
  }
});

test("(b) the internal service's categoryHintVerified still skips the model", async () => {
  const withRule = await walletCapture({ remaps: [rule("transfers", "car repairs")] });
  assert.equal((await withRule.internalCapture(verifiedHint)).status, 200);
  assert.equal(withRule.inserts[0].category, "car repairs");
  assert.equal(withRule.categoryModelCalls().length, 0);
  assert.deepEqual(withRule.categoryTrips(), [
    "select user_transaction_categories",
    "select user_hidden_transaction_categories",
    ...(!PRODUCTION ? ["select user_category_remaps"] : []),
    "select user_category_remaps",
    // Read beside the rule, which wins: without one the save does not wait
    // for another round trip.
    ...(!PRODUCTION ? ["select user_category_preferences"] : []),
  ]);

  const withoutRule = await walletCapture();
  assert.equal((await withoutRule.internalCapture(verifiedHint)).status, 200);
  assert.equal(withoutRule.inserts[0].category, "transfers");
  assert.equal(withoutRule.categoryModelCalls().length, 0);

  // Without the flag the internal service's hint is reviewed like any other.
  const unverified = await walletCapture({ remaps: [rule("transfers", "car repairs")] });
  await unverified.internalCapture({ transaction: { categoryHint: "transfers" } });
  assert.equal(unverified.inserts[0].category, "groceries");
  assert.equal(unverified.categoryModelCalls().length, 1);
  // Only the literal boolean counts.
  for (const value of ["true", 1, {}]) {
    const loose = await walletCapture({ remaps: [rule("transfers", "car repairs")] });
    await loose.internalCapture({ transaction: { categoryHint: "transfers", categoryHintVerified: value } });
    assert.equal(loose.inserts[0].category, "groceries", String(value));
  }
});

test("(b) the internal key is checked by the real authentication code, and a bad session is refused", async () => {
  const f = await walletCapture();
  const refused = await f.capture(verifiedHint, { Authorization: "Bearer someone-else" });
  assert.equal(refused.status, 401);
  assert.equal(f.inserts.length, 0);
  const wrongKey = await f.capture({ ...verifiedHint, userId: USER }, { "X-Moneko-Internal-Key": "wrong" });
  assert.equal(wrongKey.status, 401);
  assert.equal(f.inserts.length, 0);
});

// ── (c) The bot category guide ──────────────────────────────────────────────

const GUIDE_INPUT = [
  "Coffee Beans",
  "restaurant",
  "dining out",
  "カフェ",
  "default",
  "food",
  "groceries",
  "  My  Rent ",
  "unknown",
  "café crème",
];
const DEFAULT_GUIDE_SHA = "d5f60e07a20696c6734846544e35e5b5a81dc900f729cf065e9853847fa33cb5";

test("(c) the bot category guide lists the user's categories as they are named", async () => {
  const helpers = await loadModule("shared/formatting-helpers.ts", {});
  const guide = helpers.exports.buildCategoryGuide(GUIDE_INPUT);
  if (PRODUCTION) {
    // Production rewrote a user's own names to built-ins by alias and
    // substring: "coffee beans", "restaurant", "dining out", "food" and
    // "my rent" were not offered to the bot under their own names.
    assert.equal(
      guide,
      "café crème (#9CA3AF); coffee & tea (#93C5FD); food & drinks (#2563EB); groceries (#1D4ED8); other (#9CA3AF); rent (#60A5FA); restaurants (#3B82F6); カフェ (#9CA3AF)",
    );
  } else {
    assert.equal(
      guide,
      "café crème (#9CA3AF); coffee beans (#9CA3AF); dining out (#3B82F6); food (#9CA3AF); groceries (#1D4ED8); my rent (#9CA3AF); other (#9CA3AF); restaurant (#9CA3AF); カフェ (#9CA3AF)",
    );
  }
  const defaultGuide = helpers.exports.CATEGORY_GUIDE;
  if (PRODUCTION) assert.equal(sha256(defaultGuide), DEFAULT_GUIDE_SHA);
  else {
    assert.equal(defaultGuide.split("; ").length, 52);
    assert.ok(defaultGuide.includes("dining out ("));
    assert.ok(!defaultGuide.includes("restaurants ("));
  }
  assert.equal(helpers.exports.buildCategoryGuide(), defaultGuide);
  assert.equal(helpers.exports.buildCategoryGuide(null), defaultGuide);
  // Building a guide logs nothing, whatever the names are.
  assert.deepEqual(helpers.logs, []);
});
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// ── (d) manage-user-categories rename and delete ────────────────────────────

/** What PostgREST answers for a function that does not exist. */
const missingFunction = (name) => ({
  data: null,
  error: {
    code: "PGRST202",
    message: `Could not find the function public.${name} in the schema cache`,
    details: "Searched for the function with the given parameters",
    hint: null,
  },
});

async function manageCategories({ learningFunctions }) {
  const db = permissive((request) => {
    if (request.name === "user_transaction_categories" && request.operation === "select" && request.single)
      return { data: { color_argb: 4278190080, icon_key: "tag" }, error: null };
    if (
      !learningFunctions &&
      ["rename_user_category_v1", "rename_user_category_learning", "delete_user_category_learning"].includes(request.name)
    )
      return missingFunction(request.name);
    if (request.name === "rename_user_category_v1") return { data: true, error: null };
  });
  const f = await loadModule("manage-user-categories/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  /** Each round trip with the filter that identifies what it touches. */
  const statements = () =>
    db.requests
      .filter((request) => request.kind !== "auth")
      .map((request) => {
        const columns = request.filters
          .filter(([method]) => method === "eq" || method === "is")
          .map(([, column]) => column)
          .filter((column) => column !== "user_id" && column !== "deleted_at");
        const sets = request.value && !Array.isArray(request.value) ? Object.keys(request.value) : [];
        return [
          describeTrip(request),
          sets.length && request.operation === "update" ? `set ${sets.join(",")}` : "",
          columns.length ? `where ${columns.join(",")}` : "",
        ]
          .filter(Boolean)
          .join(" ");
      });
  return { ...f, db, statements, send: (body) => f.send(body, sessionHeaders) };
}

const RENAME = {
  action: "rename",
  oldName: "Café Crème",
  oldTransactionType: "expense",
  newName: "コーヒー",
  newTransactionType: "expense",
};
// Recurring templates and their recorded slot terms are relabelled first
// (relabel_recurring_category_v1, migration 20261217141000).
const RECURRING_RELABEL = PRODUCTION ? [] : ["rpc relabel_recurring_category_v1"];
// The user's Pocket category links follow in one database call; production
// listed the user's envelope ids in a request URL ("URI too long" for a long
// Pocket history, migration 20261219102000).
const ENVELOPE_RELINK = PRODUCTION ? ["select budget_envelopes"] : ["rpc remap_envelope_category_links_v1"];
// The learning, the rules, the hidden mark and the Pocket links follow in one
// database transaction (migration 20261228140000); production sent one
// statement after another and could stop between them.
const RENAME_STATEMENTS = PRODUCTION
  ? [
      "select user_transaction_categories where name,transaction_type",
      "upsert user_transaction_categories",
      "update expenses set category where category,type",
      "update expenses set category where category,type",
      "update user_category_preferences set category_name where transaction_type,category_name",
      "update user_category_remaps set to_category_name where transaction_type,to_category_name",
      "update user_category_remaps set from_category_name where transaction_type,from_category_name",
      "update user_hidden_transaction_categories set category_name,transaction_type where category_name,transaction_type",
      ...ENVELOPE_RELINK,
      "delete user_transaction_categories where name,transaction_type",
    ]
  : ["rpc rename_user_category_v1"];

test("(d) rename: completes when the database functions exist", async () => {
  const f = await manageCategories({ learningFunctions: true });
  const result = await f.send(RENAME);
  assert.deepEqual(result, { status: 200, body: { success: true } });
  assert.deepEqual(f.statements(), RENAME_STATEMENTS);
  if (!PRODUCTION)
    assert.deepEqual(plain(f.db.requests.find((request) => request.name === "rename_user_category_v1").args), {
      p_user_id: USER,
      p_old_name: "café crème",
      p_old_type: "expense",
      p_new_name: "コーヒー",
      p_new_type: "expense",
    });
});

test("(d) rename before migration 20261228140000 is refused as a whole, not half-applied", async (t) => {
  if (PRODUCTION) return t.skip("production has no rename function");
  const missing = await manageCategories({ learningFunctions: false });
  assert.deepEqual(await missing.send(RENAME), {
    status: 500,
    body: { success: false, error: "Error: category rename failed (PGRST202)" },
  });
  // Only the error report follows the refused call.
  assert.deepEqual(missing.statements(), [...RENAME_STATEMENTS, "rpc record_edge_error_aggregate_v2"]);
  assert.ok(!missing.logText().includes("コーヒー") && !missing.logText().includes("café"));
});

test("(d) rename of the type only, with the same name, makes no learning call", async () => {
  const f = await manageCategories({ learningFunctions: true });
  const result = await f.send({ ...RENAME, newName: RENAME.oldName, newTransactionType: "income" });
  assert.equal(result.status, 200);
  assert.ok(!f.statements().includes("rpc rename_user_category_learning"));
});

const DELETE = { action: "delete", name: "Café Crème", transactionType: "expense" };
const DELETE_MOVES = [
  ...RECURRING_RELABEL,
  "update expenses set category where category,type",
  "update expenses set category where category,type",
];
const DELETE_REST = [
  "delete user_category_remaps where transaction_type,from_category_name",
  "delete user_hidden_transaction_categories where category_name,transaction_type",
  "delete user_transaction_categories where name,transaction_type",
  ...ENVELOPE_RELINK,
];

test("(d) delete: completes when the learning functions exist, and removes instead of repointing", async () => {
  const f = await manageCategories({ learningFunctions: true });
  const result = await f.send(DELETE);
  assert.deepEqual(result, { status: 200, body: { success: true } });
  assert.deepEqual(
    f.statements(),
    PRODUCTION
      ? [
          ...DELETE_MOVES,
          // Production pointed what the user taught at the fallback category.
          "update user_category_preferences set category_name where transaction_type,category_name",
          "update user_category_remaps set to_category_name where transaction_type,to_category_name",
          ...DELETE_REST,
        ]
      : [
          ...DELETE_MOVES,
          "delete user_category_preferences where transaction_type,category_name",
          "rpc delete_user_category_learning",
          "delete user_category_remaps where transaction_type,to_category_name",
          ...DELETE_REST,
        ],
  );
});

test("(d) delete before migration 20261209130000 still completes the user's delete", async (t) => {
  if (PRODUCTION) return t.skip("production makes no learning call");
  const missing = await manageCategories({ learningFunctions: false });
  const result = await missing.send(DELETE);
  assert.deepEqual(result, { status: 200, body: { success: true } });
  // Every step runs: the category, its rules, hidden state and budget links
  // are removed, as they are once the migration is applied.
  assert.deepEqual(missing.statements(), [
    ...DELETE_MOVES,
    "delete user_category_preferences where transaction_type,category_name",
    "rpc delete_user_category_learning",
    "delete user_category_remaps where transaction_type,to_category_name",
    ...DELETE_REST,
  ]);
});

// ── (e) categorySource on manual saves, recording off ───────────────────────

// The same reads as production, now sent at once (save-round-trips.test.mjs).
// Only the name of the person who saved is no longer read for a personal save,
// which tells nobody.
const READS_TOGETHER = [
  "auth getUser",
  "select user_contacts",
  "rpc resolve_default_account",
  "select user_category_remaps",
  "select user_category_preferences",
  "insert expenses",
];
const SAVES = {
  "save-expense": {
    body: { amount: 12.99, category: "Groceries", currency: "MYR", date: "2026-10-21" },
    picked: "groceries",
    type: "expense",
    trips: PRODUCTION
      ? [
          "auth getUser",
          "select user_contacts",
          "select user_category_remaps",
          "select user_category_preferences",
          "rpc resolve_default_account",
          "insert expenses",
          "select users",
        ]
      : READS_TOGETHER,
  },
  "save-income": {
    body: { amount: 2500, category: "Salary", currency: "MYR", date: "2026-10-21" },
    picked: "salary",
    type: "income",
    trips: PRODUCTION
      ? [
          "auth getUser",
          "select user_category_remaps",
          "select user_category_preferences",
          "select user_contacts",
          "rpc resolve_default_account",
          "insert expenses",
        ]
      : READS_TOGETHER,
  },
};
const OVERRIDE_READS = ["select user_category_remaps", "select user_category_preferences"];

async function manualSave(name, categorySource, { withRule = false } = {}) {
  const save = SAVES[name];
  const db = permissive((request) => {
    if (request.name === "user_contacts" && request.operation === "select")
      return { data: { id: "contact-1", user_id: USER, preferred_currency: "MYR" }, error: null };
    if (request.name === "user_category_remaps" && withRule)
      return { data: [rule(save.picked, "gifts", { transaction_type: save.type })], error: null };
  });
  const f = await loadModule(`${name}/index.ts`, {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const result = await f.send(
    {
      ...save.body,
      clientCreatedAt: "2026-10-21T12:00:00+08:00",
      description: "牛乳と卵",
      merchant: "佐藤商店",
      ...(categorySource === undefined ? {} : { categorySource }),
    },
    sessionHeaders,
  );
  const saved = db.requests.find((request) => request.name === "expenses" && request.operation === "insert");
  return { ...f, db, result, savedCategory: saved?.value?.category };
}

for (const [name, save] of Object.entries(SAVES)) {
  test(`(e) ${name}: without categorySource, or with any value but "user", the save is production's`, async () => {
    for (const source of [undefined, "suggested", "default", "USER", " user", "", null, true, 1, ["user"]]) {
      const f = await manualSave(name, source);
      assert.equal(f.result.status, 200, JSON.stringify(f.result.body));
      assert.deepEqual(trips(f.db), save.trips, String(source));
      assert.equal(f.savedCategory, save.picked);
      assertNothingNew(f.db);
      // A rule for the category still replaces it, as today.
      const ruled = await manualSave(name, source, { withRule: true });
      assert.equal(ruled.savedCategory, "gifts", String(source));
    }
  });

  test(`(e) ${name}: categorySource "user" stores the category as picked and skips the two override reads; nothing is recorded`, async () => {
    const f = await manualSave(name, "user", { withRule: true });
    assert.equal(f.result.status, 200, JSON.stringify(f.result.body));
    if (PRODUCTION) {
      // Production does not know the field: the rule replaces the category.
      assert.deepEqual(trips(f.db), save.trips);
      assert.equal(f.savedCategory, "gifts");
    } else {
      assert.deepEqual(
        trips(f.db),
        save.trips.filter((trip) => !OVERRIDE_READS.includes(trip)),
      );
      assert.equal(f.savedCategory, save.picked);
      assert.equal(f.result.body.data.category, save.picked);
    }
    // Recording is off: no recorder call and none of its catalogue reads.
    assertNothingNew(f.db);
    assert.ok(!trips(f.db).includes("select user_hidden_transaction_categories"));
    // The response carries no new field.
    assert.ok(!("categorySource" in f.result.body) && !("categorySource" in f.result.body.data));
  });
}

// ── (f) Classifier requests without history ─────────────────────────────────

const CLASSIFIER_SCENARIOS = {
  single: {
    sha: "58dec6fb777a1413",
    params: {
      items: [
        { type: "expense", merchant: "佐藤商店", description: "牛乳と卵", amount: 12.99, currency: "MYR", date: "2026-10-21" },
      ],
    },
  },
  hinted: {
    sha: "ac6178a42ecbf691",
    params: {
      items: [{ type: "expense", merchant: "مقهى", description: "قهوة", amount: 3, currency: "SAR", date: "2026-10-21" }],
      initialCategories: ["other"],
      initialModel: "upstream",
      reviewInitialCategories: true,
    },
  },
  multi: {
    sha: "833a5d8e0ce44cf0",
    params: {
      items: [
        { type: "expense", merchant: "A", description: "x", sourceText: "src one", amount: 1, currency: "EUR", date: "2026-01-01" },
        { type: "income", merchant: "Études SARL", description: "salaire", amount: 2500, currency: "EUR", date: "2026-01-02" },
      ],
      reviewInitialCategories: true,
    },
  },
};
const answerByType = (body) =>
  body.transactions.map((item) => (item.type === "income" ? "salary" : "groceries"));
const classifierBase = {
  expenseCategories: ["groceries", "other", "coffee & tea"],
  incomeCategories: ["salary", "other"],
  budgetMs: 6000,
  hedgeDelayMs: 1500,
};
/** Everything sent to the provider for one call: model, instruction, tools, body, settings. */
const requestSha = (call) => sha([call.config, call.request]).slice(0, 16);

test("(f) a classifier request without history has the same payload for every empty-history form", async () => {
  const classifier = await loadModule("shared/ai-category-classifier.ts", {});
  for (const [name, scenario] of Object.entries(CLASSIFIER_SCENARIOS)) {
    // "No history" in every form a caller can express it.
    const forms = PRODUCTION
      ? [{}]
      : [
          {},
          { userChoices: undefined },
          { userChoices: [] },
          { userChoices: scenario.params.items.map(() => undefined) },
          { userChoices: scenario.params.items.map(() => []) },
          // History whose category the user no longer has is dropped entirely.
          { userChoices: scenario.params.items.map(() => [{ category: "not a category", merchant: "m" }]) },
        ];
    let withoutHistorySha = PRODUCTION ? scenario.sha : null;
    for (const form of forms) {
      const model = scriptedModel(answerByType);
      await classifier.exports.classifyTransactionCategories({
        genAI: model.genAI,
        ...classifierBase,
        ...scenario.params,
        ...form,
      });
      assert.equal(model.calls.length, 1);
      withoutHistorySha ??= requestSha(model.calls[0]);
      assert.equal(requestSha(model.calls[0]), withoutHistorySha, `${name} ${JSON.stringify(form)}`);
      assert.ok(!JSON.stringify(model.calls[0]).includes("pastChoices"));
      assert.ok(!String(model.calls[0].config.systemInstruction).includes("Past choices"));
    }
  }
});

test("(f) history changes the request, so the comparison above is not vacuous", async (t) => {
  if (PRODUCTION) return t.skip("production has no history parameter");
  const classifier = await loadModule("shared/ai-category-classifier.ts", {});
  const model = scriptedModel(answerByType);
  await classifier.exports.classifyTransactionCategories({
    genAI: model.genAI,
    ...classifierBase,
    ...CLASSIFIER_SCENARIOS.single.params,
    userChoices: [[{ category: "coffee & tea", merchant: "佐藤商店" }]],
  });
  assert.notEqual(requestSha(model.calls[0]), CLASSIFIER_SCENARIOS.single.sha);
  assert.deepEqual(model.calls[0].body.transactions[0].pastChoices, [
    { category: "coffee & tea", merchant: "佐藤商店" },
  ]);
});

const WALLET_REQUEST_SHA = "09c03d236e7f9b02";

test("(f) the wallet classifier uses the reduced defaults when the learning switches are off", async () => {
  // Rows that would be history if anything read them.
  const f = await walletCapture({
    choices: [{ user_id: USER, household_id: null, transaction_type: "expense", category_name: "coffee & tea" }],
    preferences: [
      { id: "p1", user_id: USER, household_id: null, transaction_type: "expense", anchor_kind: "merchant", anchor_key: "佐藤商店", category_name: "coffee & tea" },
    ],
  });
  assert.equal((await f.capture()).status, 200);
  const [call] = f.categoryModelCalls();
  assert.equal(f.categoryModelCalls().length, 1);
  if (PRODUCTION) assert.equal(requestSha(call), WALLET_REQUEST_SHA);
  else {
    assert.equal(call.body.expenseCategories.length, 41);
    assert.equal(call.body.incomeCategories.length, 12);
    assert.ok(call.body.expenseCategories.includes("dining out"));
    assert.ok(!call.body.expenseCategories.includes("restaurants"));
    assert.equal(call.body.transactions[0].pastChoices, undefined);
  }
  assert.equal(f.inserts[0].category, "groceries");
});

// ── (g) No new database read with both switches unset ───────────────────────

// Deliberate change: every function that calls AI first reads whether the user
// lets it (shared/ai-processing-choice.ts).
const AI_CHOICE = PRODUCTION ? [] : ["select ai_processing_choices"];

const WALLET_CATEGORY_TRIPS = [
  "select user_transaction_categories",
  "select user_hidden_transaction_categories",
  ...(!PRODUCTION ? ["select user_category_remaps"] : []),
  "select user_category_remaps",
  "select user_category_preferences",
];

test("(g) wallet capture loads user category rules alongside the reduced catalogue", async () => {
  const personal = await walletCapture();
  assert.equal((await personal.capture()).status, 200);
  assert.deepEqual(trips(personal.db), [
    "auth getUser",
    "select subscriptions",
    ...AI_CHOICE,
    "select user_contacts",
    "rpc resolve_default_account",
    "insert idempotency_keys",
    "rpc claim_wallet_capture_event_v3",
    ...WALLET_CATEGORY_TRIPS,
    "insert expenses",
    "update idempotency_keys",
    "rpc finalize_android_wallet_capture_event",
  ]);
  assertNothingNew(personal.db);
  assert.equal(personal.categoryModelCalls().length, 1);
  assert.equal(personal.otherModelCalls().length, 1);
  assert.deepEqual(personal.unscripted, []);

  const relayed = await walletCapture();
  assert.equal((await relayed.internalCapture(verifiedHint)).status, 200);
  assert.deepEqual(relayed.categoryTrips(), WALLET_CATEGORY_TRIPS);
  assert.equal(relayed.db.requests.length, PRODUCTION ? 12 : 14);
  assertNothingNew(relayed.db);
  assert.equal(relayed.model.calls.length, 0);

  const shared = await walletCapture({ memberships: [{ household_id: HOUSEHOLD, user_id: USER }] });
  assert.equal((await shared.capture({ householdId: HOUSEHOLD })).status, 200);
  const oneByOne = [
    "auth getUser",
    "select subscriptions",
    "select household_members",
    "select household_members",
    "select households",
    "select user_contacts",
    "rpc resolve_default_account",
    "insert idempotency_keys",
    "rpc claim_wallet_capture_event_v3",
    ...WALLET_CATEGORY_TRIPS,
    "rpc households_create_transaction_with_split_v1",
    "update expenses",
    "select users",
    "select expense_split_groups",
    "select household_members",
    "update idempotency_keys",
    "rpc finalize_android_wallet_capture_event",
  ];
  // Deliberate change: what needs nothing from each other starts together. The
  // calls themselves are the same, only the split just stored is not read again.
  const together = [
    "auth getUser",
    "select subscriptions",
    ...AI_CHOICE,
    "select user_contacts",
    "select household_members",
    "select household_members",
    "select households",
    "rpc resolve_default_account",
    "insert idempotency_keys",
    "rpc claim_wallet_capture_event_v3",
    ...WALLET_CATEGORY_TRIPS,
    "rpc households_create_transaction_with_split_v1",
    "update expenses",
    "select users",
    "select household_members",
    "update idempotency_keys",
    "rpc finalize_android_wallet_capture_event",
  ];
  assert.deepEqual(trips(shared.db), PRODUCTION ? oneByOne : together);
  assert.deepEqual(
    [...together, "select expense_split_groups"].sort(),
    [...oneByOne, ...AI_CHOICE].sort(),
  );
  assertNothingNew(shared.db);
  assert.equal(shared.categoryModelCalls().length, 1);
});

async function analysisHandler(body) {
  const seen = { analysisCalls: 0 };
  const db = permissive((request) => {
    if (request.name === "household_members" && request.single) return { data: { id: "membership" }, error: null };
    if (request.name === "user_contacts")
      return {
        data: { preferred_language: "ja", preferred_timezone: "Asia/Tokyo", preferred_currency: "JPY" },
        error: null,
      };
  });
  const f = await loadModule("analyze-expense/index.ts", {
    stubs: {
      [SUPABASE_JS]: { createClient: db.createClient },
      "https://deno.land/std@0.224.0/encoding/base64.ts": {},
      "shared/vertex-ai-chat.ts": {
        createVertexGenerativeAI: () => ({}),
        getVertexAiConfigFromEnv: () => ({}),
      },
      // The analysis itself is replaced: this test is about what the handler
      // reads before it and what it hands over.
      "shared/analyzed-merchant-enrichment.ts": {
        runEnrichedTransactionAnalysis: async (params) => {
          seen.analysisCalls++;
          seen.execution = params.execution;
          return { items: [], isAnalyzed: true };
        },
      },
      "shared/interactive-transaction-analysis.ts": () => ({
        runInteractiveTransactionAnalysis: async (params) => {
          seen.analysisCalls++;
          seen.interactive = params;
          return { decision: "ready", items: [], isAnalyzed: true };
        },
      }),
    },
    env,
  });
  const response = await f.handler(
    new Request("https://example.invalid/analyze-expense", {
      method: "POST",
      headers: { ...sessionHeaders, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  await response.text();
  return { ...f, db, seen };
}
// The same reads as before. The caller's own category reads (made with the
// caller's token) now start before the two contact reads instead of between
// them; only the AI choice was added.
const ANALYSIS_READS = [
  "auth getUser",
  "select user_transaction_categories",
  "select user_hidden_transaction_categories",
  "select user_category_preferences",
  "select user_category_remaps",
  "select user_category_preferences",
  "select user_contacts",
  ...AI_CHOICE,
  "select user_contacts",
];

test("(g) analysis reads exactly what production reads and hands no resolver to the analysis", async () => {
  const personal = await analysisHandler({ text: "牛乳と卵 1299円" });
  assert.deepEqual(trips(personal.db), ANALYSIS_READS);
  assert.equal(personal.seen.analysisCalls, 1);
  assert.equal(personal.seen.execution.categoryResolver, undefined);
  assertNothingNew(personal.db);

  // A space adds production's own two membership reads and nothing else.
  const shared = await analysisHandler({ text: "牛乳と卵 1299円", householdId: HOUSEHOLD });
  assert.deepEqual(trips(shared.db), [
    ...ANALYSIS_READS,
    "select household_members",
    "select household_members",
  ]);
  assert.equal(shared.seen.execution.categoryResolver, undefined);
  assertNothingNew(shared.db);
});

test("(g) interactive analysis reads exactly what production reads and gets no resolver", async () => {
  const f = await analysisHandler({ text: "牛乳と卵 1299円", interactive: { version: 1, answers: [] } });
  // The same reads as before; the caller's own reads and destination catalog
  // start ahead of the two contact reads.
  assert.deepEqual(trips(f.db), [
    "auth getUser",
    "select user_transaction_categories",
    "select user_hidden_transaction_categories",
    "select user_category_remaps",
    "select user_category_preferences",
    "select household_members",
    "select accounts",
    "select user_contacts",
    ...AI_CHOICE,
    "select user_contacts",
  ]);
  assert.equal(f.seen.analysisCalls, 1);
  assert.equal(f.seen.interactive.categoryResolver ?? null, null);
  assertNothingNew(f.db);
});

test("(g) the analysis category step reads nothing: it is given no database client", async (t) => {
  if (PRODUCTION) return t.skip("the step is inline in production's analysis");
  // Document parsers and the language detector are remote imports the
  // category step never touches.
  const core = await loadModule("shared/analyze-core.ts", {
    stubs: {
      [SUPABASE_JS]: {},
      "https://deno.land/std@0.224.0/encoding/base64.ts": {},
      "https://esm.sh/franc@6": {},
      "https://esm.sh/pdf-lib@1.17.1?target=deno": {},
      "https://esm.sh/pdfjs-dist@4.10.38/legacy/build/pdf.mjs?no-dts": {},
      "https://esm.sh/xlsx@0.18.5?no-dts": {},
    },
  });
  const model = scriptedModel(answerByType);
  const items = await core.exports.finalizeAnalyzedCategories({
    genAI: model.genAI,
    items: [
      { type: "expense", description: "牛乳と卵", merchant: "佐藤商店", amount: 12.99, currency: "MYR", date: "2026-10-21", category: "other" },
    ],
    sourceText: "佐藤商店 牛乳と卵 12.99",
    expenseCategories: ["groceries", "other"],
    incomeCategories: ["salary", "other"],
    allowedExpenseSet: new Set(["groceries", "other"]),
    allowedIncomeSet: new Set(["salary", "other"]),
    language: "ja",
    preferences: [],
    confirmedPreferences: [],
    remaps: [],
    execution: { deadlineAt: Date.now() + 60_000 },
  });
  assert.equal(items[0].category, "groceries");
  assert.equal(model.calls.length, 1);
  assert.ok(!JSON.stringify(model.calls[0]).includes("pastChoices"));
});

test("(g) batch save reads exactly what production reads", async () => {
  const db = permissive((request) => {
    if (request.name === "user_contacts" && request.operation === "select")
      return { data: { id: "contact-1", user_id: USER, preferred_currency: "MYR" }, error: null };
  });
  const f = await loadModule("save-transactions-batch/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const result = await f.exports.saveTransactionsBatchInternal(
    new Request("https://example.invalid/save-transactions-batch", { method: "POST", headers: sessionHeaders }),
    {
      transactions: [
        { amount: 12.99, currency: "MYR", date: "2026-10-21", category: "groceries", description: "牛乳と卵", merchant: "佐藤商店", type: "expense" },
        { amount: 5, currency: "MYR", date: "2026-10-22", category: "coffee & tea", description: "قهوة", merchant: "مقهى", type: "expense" },
      ],
    },
  );
  assert.equal(result.success, true);
  assert.deepEqual(plain(result.data.map((row) => row.category)), ["groceries", "coffee & tea"]);
  assert.deepEqual(trips(db), [
    "auth getUser",
    // The name of the person who saved is read only when a Space is told.
    ...(PRODUCTION ? ["select users"] : []),
    "select user_contacts",
    "select user_transaction_categories",
    "select user_hidden_transaction_categories",
    "select user_category_preferences",
    "select user_category_preferences",
    "select user_category_remaps",
    "rpc resolve_default_account",
    "insert expenses",
    "insert expenses",
    // Has the bank already sent these payments? Not a part of the resolver.
    "rpc match_saved_entries_v1",
  ]);
  assertNothingNew(db);
  assert.ok(!f.logText().includes("category resolver"));
});

test("(g) update-expense reads exactly what production reads, and records nothing", async () => {
  const row = {
    id: EXPENSE,
    user_id: USER,
    household_id: null,
    category: "other",
    type: "expense",
    amount_cents: 1299,
    currency: "MYR",
    date: "2026-10-21",
    merchant: "佐藤商店",
    raw_text: "牛乳と卵",
    deleted_at: null,
  };
  const db = permissive((request) => {
    if (request.name !== "expenses") return undefined;
    const data = request.operation === "update" ? { ...row, ...request.value } : row;
    return { data: request.single ? data : [data], error: null };
  });
  const f = await loadModule("update-expense/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const result = await f.send({ expenseId: EXPENSE, updates: { category: "groceries" } }, sessionHeaders);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.category, "groceries");
  assert.deepEqual(trips(db), [
    "auth getUser",
    "select expenses",
    "select user_transaction_categories",
    "update expenses",
  ]);
  assertNothingNew(db);
});

// ── (h) Token usage ─────────────────────────────────────────────────────────

const ATTEMPT_FIELDS = ["budgetMs", "elapsedMs", "itemCount", "model", "outcome", "phase"];
const TOKEN_FIELDS = ["outputTokens", "promptTokens", "totalTokens"];

async function classifyOnce(usage) {
  const classifier = await loadModule("shared/ai-category-classifier.ts", {});
  const model = scriptedModel(answerByType, usage && (() => usage));
  const attempts = [];
  const result = await classifier.exports.classifyTransactionCategories({
    genAI: model.genAI,
    ...classifierBase,
    ...CLASSIFIER_SCENARIOS.single.params,
    onAttempt: (attempt) => attempts.push(attempt),
  });
  return { attempts, result };
}

test("(h) token usage fields appear only when the provider reports them", async () => {
  const silent = await classifyOnce(null);
  assert.deepEqual(Object.keys(silent.attempts[0]).sort(), ATTEMPT_FIELDS);

  const reported = await classifyOnce({ promptTokenCount: 11, candidatesTokenCount: 3, totalTokenCount: 14 });
  if (PRODUCTION) {
    assert.deepEqual(Object.keys(reported.attempts[0]).sort(), ATTEMPT_FIELDS);
    return;
  }
  assert.deepEqual(Object.keys(reported.attempts[0]).sort(), [...ATTEMPT_FIELDS, ...TOKEN_FIELDS].sort());
  assert.deepEqual(
    TOKEN_FIELDS.map((field) => reported.attempts[0][field]),
    [3, 11, 14],
  );
  // Reporting usage changes neither the answer nor the returned shape.
  assert.deepEqual(reported.result.categories, silent.result.categories);
  assert.deepEqual(Object.keys(reported.result).sort(), Object.keys(silent.result).sort());

  // Each count stands alone, and a value that is not a count is left out.
  const partial = await classifyOnce({ promptTokenCount: 11.9 });
  assert.deepEqual(Object.keys(partial.attempts[0]).sort(), [...ATTEMPT_FIELDS, "promptTokens"].sort());
  assert.equal(partial.attempts[0].promptTokens, 11);
  for (const usage of [
    {},
    { promptTokenCount: "11", candidatesTokenCount: null, totalTokenCount: -1 },
    { promptTokenCount: Number.NaN, totalTokenCount: Number.POSITIVE_INFINITY },
    "many",
    [1, 2, 3],
  ]) {
    const odd = await classifyOnce(usage);
    assert.deepEqual(Object.keys(odd.attempts[0]).sort(), ATTEMPT_FIELDS, JSON.stringify(usage));
  }
});

test("(h) the wallet capture log carries token counts only when the provider reports them", async (t) => {
  const attemptsLogged = async (usage) => {
    const f = await walletCapture({ usage });
    assert.equal((await f.capture()).status, 200);
    const outcome = f.logs.find((entry) => entry.text.includes("categorization outcome"));
    return outcome.args[1].attempts;
  };
  const silent = await attemptsLogged(undefined);
  assert.equal(silent.length, 1);
  assert.deepEqual(Object.keys(silent[0]).sort(), ATTEMPT_FIELDS);
  if (PRODUCTION) return t.diagnostic("production never logs token counts");
  const reported = await attemptsLogged(() => ({ promptTokenCount: 120, candidatesTokenCount: 4, totalTokenCount: 124 }));
  assert.deepEqual(Object.keys(reported[0]).sort(), [...ATTEMPT_FIELDS, ...TOKEN_FIELDS].sort());
  assert.equal(reported[0].totalTokens, 124);
});
