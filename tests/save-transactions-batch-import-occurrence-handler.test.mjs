// save-transactions-batch, with the real Edge Function source: a file import
// skips a row as a duplicate only per occurrence of rows stored elsewhere. A
// row this same request already stored (a resend after a lost reply, or the
// part an earlier attempt managed) is its request replay; it must not also
// count as a stored duplicate of the identical rows next to it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase, settle, SUPABASE_JS } from "./verify-harness.mjs";

const OWNER = "00000000-0000-4000-8000-000000000001";
const STORED = "00000000-0000-4000-8000-000000000900";
const JOB = "00000000-0000-4000-8000-000000000777";
const LEASE = "00000000-0000-4000-8000-000000000778";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "occurrence-internal-key",
};
const inValues = (request, column) =>
  request.filters.find(([method, name]) => method === "in" && name === column)?.[2] ?? [];

// The database's key for a row; the handler never computes one itself.
const databaseKey = (row) =>
  ["user_id", "household_id", "account_id", "type", "date", "amount_cents", "currency", "category", "raw_text"]
    .map((column) => String(row[column] ?? ""))
    .join("|");

// By default the first row was stored by an earlier attempt of this request,
// and it is the one stored row with its semantic key. `stored(rows, keys)`
// lists the stored rows instead, with the rows and request keys asked.
const earlierAttempt = (rows, keys) => [{ user_id: OWNER, import_request_key: keys[0], semantic_key: databaseKey(rows[0]) }];

async function resend(body, headers, { calls = [], stored = earlierAttempt, receiptIndex = 0, taught = [], storedThatDay = [], resolver = "off" } = {}) {
  let next = 500;
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: OWNER } }, error: null };
    if (request.kind === "rpc") calls.push({ name: request.name, args: structuredClone(request.args) });
    if (request.kind === "rpc" && request.name === "file_import_existing_keys") {
      // The receipt of the row an earlier attempt stored.
      return {
        data: [
          { request_key: request.args.p_request_keys[receiptIndex], existing_id: STORED, semantic_key: null, occurrences: 1 },
        ],
        error: null,
      };
    }
    if (request.kind === "rpc" && request.name === "expense_import_semantic_key_occurrences") {
      // As the database counts: the caller's rows stored under this
      // request's keys are its replays, not stored duplicates.
      const { p_rows: rows, p_user_id: user, p_request_keys: keys = [] } = request.args;
      const rowsStored = stored(rows, keys).filter(
        (row) => !(row.user_id === user && keys.includes(row.import_request_key)),
      );
      return {
        data: rows.map((row, position) => ({
          ordinal: position + 1,
          semantic_key: databaseKey(row),
          stored_occurrences: rowsStored.filter((s) => s.semantic_key === databaseKey(row)).length,
        })),
        error: null,
      };
    }
    if (request.kind === "rpc") return { data: null, error: null };
    if (request.name === "users") return { data: { full_name: "Ana" }, error: null };
    if (request.name === "user_category_preferences") return { data: Array.isArray(taught) ? taught : (taught[request.name] ?? []), error: null };
    if (request.name === "user_classification_preferences") {
      const rows = taught[request.name] ?? [];
      return { data: rows, error: null, count: rows.length };
    }
    if (request.name === "user_contacts" && request.operation === "select")
      return { data: { id: "contact-1", user_id: OWNER, preferred_currency: "KRW" }, error: null };
    if (request.name === "expenses" && request.operation === "select") {
      // Each key read asks for an exact count, as PostgREST answers it.
      const requestKeys = inValues(request, "import_request_key");
      if (requestKeys.length)
        return { data: [{ id: STORED, import_request_key: requestKeys[0] }], error: null, count: 1 };
      assert.deepEqual(inValues(request, "import_semantic_key"), [], "semantic keys are not read by URL");
      const days = inValues(request, "date");
      const rows = storedThatDay.filter((row) => days.includes(row.date));
      if (days.length) return { data: rows, error: null, count: rows.length };
    }
    if (request.name === "expenses" && request.operation === "insert") {
      const row = { ...request.value, id: `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}` };
      return { data: request.single ? row : [row], error: null };
    }
    if (request.operation === "select") return { data: request.single ? null : [], error: null, count: 0 };
    return { data: request.single ? { id: "row" } : [], error: null };
  });
  const f = await loadModule("save-transactions-batch/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env: { ...env, CATEGORY_RESOLVER_MODE: resolver },
  });
  const result = await f.exports.saveTransactionsBatchInternal(
    new Request("https://example.invalid/save-transactions-batch", { method: "POST", headers }),
    body,
  );
  await settle();
  return JSON.parse(JSON.stringify(result.results))
    .map(({ index, success, duplicate, duplicateKind }) => [index, success, duplicate === true ? duplicateKind : "-"])
    .sort(([a], [b]) => a - b);
}

const ride = {
  type: "expense", amount: 1400, currency: "KRW", date: "2026-12-16", category: "uncategorized",
  description: "지하철", accountId: null, clientCreatedAt: "2026-12-16T03:00:00.000Z", isRecurring: false,
};

test("a resent import request saves the identical row its first attempt did not", async () => {
  const verdicts = await resend({
    debugTraceId: "import-1-00000000:0-2", manualImportMode: true, skipSemanticDuplicates: true,
    transactions: [ride, ride],
  }, { Authorization: "Bearer session" });
  assert.deepEqual(verdicts, [[0, false, "request"], [1, true, "-"]]);
});

const workerBody = {
  userId: OWNER, manualImportMode: true, fileImportLease: LEASE, skipSemanticDuplicates: true,
  transactions: [0, 1].map((index) => ({ ...ride, idempotencyKey: `file-import-v1:${JOB}:${index}` })),
};
const workerHeaders = { Authorization: "Bearer service", "X-Moneko-Internal-Key": env.INTERNAL_SERVICE_SECRET };

test("the import worker's resent group saves the identical row its first attempt did not", async () => {
  const calls = [];
  const verdicts = await resend(workerBody, workerHeaders, { calls });
  assert.deepEqual(verdicts, [[0, false, "request"], [1, true, "-"]]);
  // The job's stored rows come from the worker RPC; semantic keys and their
  // counts from the database, for the values each row is inserted with.
  const receipts = calls.find((call) => call.name === "file_import_existing_keys");
  assert.deepEqual(receipts.args.p_semantic_keys, []);
  const keys = calls.find((call) => call.name === "expense_import_semantic_key_occurrences");
  assert.deepEqual(keys.args.p_rows.map((row) => [row.user_id, row.amount_cents, row.currency, row.raw_text]), [
    [OWNER, 140000, "KRW", "지하철"],
    [OWNER, 140000, "KRW", "지하철"],
  ]);
});

// The first attempt skipped row 0 (a copy of the ride stored before) and
// stored row 1, which the user then gave another category. The resend answers
// row 1 as its replay and still skips row 0: the stored ride is not taken off
// the count because row 1's key has changed.
test("the import worker's resend still skips the stored copy after the user recategorised the row it saved", async () => {
  const calls = [];
  const verdicts = await resend(workerBody, workerHeaders, {
    calls,
    receiptIndex: 1,
    stored: (rows, keys) => [
      { user_id: OWNER, import_request_key: null, semantic_key: databaseKey(rows[0]) },
      { user_id: OWNER, import_request_key: keys[1], semantic_key: databaseKey({ ...rows[1], category: "transport" }) },
    ],
  });
  assert.deepEqual(verdicts, [[0, false, "semantic"], [1, false, "request"]]);
  const keys = calls.find((call) => call.name === "expense_import_semantic_key_occurrences");
  assert.equal(keys.args.p_user_id, OWNER);
  assert.deepEqual(keys.args.p_request_keys, [`file-import-v1:${JOB}:0`, `file-import-v1:${JOB}:1`]);
});

// Moneko 6.0.3 on phones and in the background import saved an expense whose
// file states no category as "software tools" or "licensing & fees" when its
// text held an English word such as "subscription". Such a row is uncategorized
// now, and the category is part of the stored key. The next export of the same
// bank must still recognise those payments, once each.
test("a row without a category is recognised under the category 6.0.3 guessed for it", async () => {
  const chat = { ...ride, amount: 20, currency: "USD", date: "2026-11-03", description: "OpenAI ChatGPT subscription" };
  const developer = { ...chat, amount: 99, description: "Apple Developer license" };
  const storedAs = (row, category) => ({ user_id: OWNER, import_request_key: null, semantic_key: databaseKey({ ...row, category }) });
  const verdicts = await resend({
    ...workerBody,
    transactions: [
      { ...ride, date: "2026-11-01" }, // the harness answers the first row as a replay
      chat,
      chat, // bought twice that day; one was stored
      developer,
      { ...chat, category: "groceries" }, // the file states another category
      { ...chat, type: "income" }, // 6.0.3 guessed none for an income
    ].map((row, index) => ({ ...row, idempotencyKey: `file-import-v1:${JOB}:${index}` })),
  }, workerHeaders, {
    stored: (rows) => {
      const asked = (description) => rows.find((row) => row.raw_text === description);
      return asked(chat.description)
        ? [storedAs(asked(chat.description), "software tools"), storedAs(asked(developer.description), "licensing & fees")]
        : [];
    },
  });
  assert.deepEqual(verdicts, [
    [0, false, "request"],
    [1, false, "semantic"],
    [2, true, "-"],
    [3, false, "semantic"],
    [4, true, "-"],
    [5, true, "-"],
  ]);
});

// Earlier Desktop versions saved a file's own word as the category and an
// income without one as "income"; now "Lebensmittel" is read as groceries. The
// same file imported again must still find those rows, once each.
test("a row is recognised under the file's own word an earlier Desktop saved it under", async () => {
  const shop = { ...ride, amount: 12, currency: "EUR", date: "2026-11-03", description: "Markthalle Neun", category: "groceries", formerCategory: "Lebensmittel" };
  const salary = { ...shop, type: "income", amount: 900, description: "Gehalt", category: "uncategorized", formerCategory: "income" };
  const storedAs = (row, category) => ({ user_id: OWNER, import_request_key: null, semantic_key: databaseKey({ ...row, category }) });
  const verdicts = await resend({
    debugTraceId: "import-1-00000000:0-5", manualImportMode: true, skipSemanticDuplicates: true,
    transactions: [
      { ...ride, date: "2026-11-01" }, // the harness answers the first row as a replay
      shop,
      shop, // bought twice that day; one was stored
      salary,
      { ...shop, formerCategory: undefined }, // the user picked this category
    ],
  }, { Authorization: "Bearer session" }, {
    stored: (rows) => {
      const asked = (type) => rows.find((row) => row.type === type && row.date === "2026-11-03");
      return asked("expense") ? [storedAs(asked("expense"), "lebensmittel"), storedAs(asked("income"), "income")] : [];
    },
  });
  assert.deepEqual(verdicts, [
    [0, false, "request"],
    [1, false, "semantic"],
    [2, true, "-"],
    [3, false, "semantic"],
    [4, true, "-"],
  ]);
});

// The category is part of the stored key. Between two overlapping files the
// user can teach one for a shop, and the server gives it to the rows of the
// second: what the first file saved must still be found, once each.
test("a payment saved before the user taught a category for its shop is recognised in the next file", async () => {
  const shop = { ...ride, amount: 12, currency: "EUR", date: "2026-11-03", description: "Kita Löwenzahn" };
  const refund = { ...shop, type: "income", amount: 7 };
  const storedAs = (row, category) => ({ user_id: OWNER, import_request_key: null, semantic_key: databaseKey({ ...row, category }) });
  const verdicts = await resend({
    ...workerBody,
    transactions: [
      { ...ride, date: "2026-11-01" }, // the harness answers the first row as a replay
      shop,
      shop, // bought twice that day; one was stored
      refund, // an income without a category is stored as "other"
      { ...shop, amount: 30, category: "groceries" }, // the file states a category
      { ...shop, amount: 40 }, // never stored
    ].map((row, index) => ({ ...row, idempotencyKey: `file-import-v1:${JOB}:${index}` })),
  }, workerHeaders, {
    taught: ["expense", "income"].map((transaction_type) => ({
      transaction_type, match_key: "kita löwenzahn", category_name: transaction_type === "income" ? "refunds" : "childcare",
      use_count: 1, last_used_at: "2026-11-04T00:00:00Z", is_user_confirmed: true,
    })),
    stored: (rows) => {
      const asked = (type, cents) => rows.find((row) => row.type === type && row.amount_cents === cents);
      return asked("expense", 1200)
        ? [storedAs(asked("expense", 1200), "uncategorized"), storedAs(asked("income", 700), "other"), storedAs(asked("expense", 3000), "groceries")]
        : [];
    },
  });
  assert.deepEqual(verdicts, [
    [0, false, "request"],
    [1, false, "semantic"],
    [2, true, "-"],
    [3, false, "semantic"],
    [4, false, "semantic"],
    [5, true, "-"],
  ]);
});

test("a payment is recognised under the category its shop was taught before the present one", async () => {
  // "childcare" was taught before the first file, "education" before this one.
  const shop = { ...ride, amount: 12, currency: "EUR", date: "2026-11-03", description: "Kita Löwenzahn" };
  const childcare = { id: STORED, date: shop.date, amount_cents: 1200, category: "childcare" };
  const elsewhere = { ...childcare, id: JOB, amount_cents: 1500, category: "travel" };
  const verdicts = await resend({
    ...workerBody,
    transactions: [
      { ...ride, date: "2026-11-01" }, // the harness answers the first row as a replay
      shop,
      shop, // bought twice that day; one was stored
      { ...shop, amount: 15 }, // another shop has a payment of that day and amount
    ].map((row, index) => ({ ...row, idempotencyKey: `file-import-v1:${JOB}:${index}` })),
  }, workerHeaders, {
    taught: [{
      transaction_type: "expense", match_key: "kita löwenzahn", category_name: "education",
      use_count: 2, last_used_at: "2026-11-20T00:00:00Z", is_user_confirmed: true,
    }],
    storedThatDay: [childcare, elsewhere],
    stored: (rows) => {
      const row = rows.find(({ amount_cents }) => amount_cents === 1200);
      return row
        ? [childcare, { ...elsewhere, raw_text: "Bus" }].map((saved) => ({
          user_id: OWNER, import_request_key: null, semantic_key: databaseKey({ ...row, ...saved }),
        }))
        : [];
    },
  });
  assert.deepEqual(verdicts, [
    [0, false, "request"],
    [1, false, "semantic"],
    [2, true, "-"],
    [3, true, "-"],
  ]);
});

for (const [resolver, table] of [["off", "user_category_preferences"], ["on", "user_classification_preferences"]])
  test(`also when the category taught now is the file's own (category resolver ${resolver})`, async () => {
    // Taught "childcare" before the first file, then back to "groceries", which the file says too.
    const shop = { ...ride, amount: 12, currency: "EUR", date: "2026-11-03", description: "Kita Löwenzahn", category: "groceries" };
    const childcare = { id: STORED, date: shop.date, amount_cents: 1200, category: "childcare" };
    const verdicts = await resend({
      ...workerBody,
      transactions: [
        { ...ride, date: "2026-11-01" }, // the harness answers the first row as a replay
        shop,
        shop, // bought twice that day; one was stored
      ].map((row, index) => ({ ...row, idempotencyKey: `file-import-v1:${JOB}:${index}` })),
    }, workerHeaders, {
      resolver,
      taught: {
        [table]: [{
          id: JOB, transaction_type: "expense", category_name: "groceries",
          match_key: "kita löwenzahn", use_count: 2, last_used_at: "2026-11-20T00:00:00Z", is_user_confirmed: true,
          user_id: OWNER, household_id: null, anchor_kind: "description", anchor_key: "kita löwenzahn", merchant_id: null,
          updated_at: "2026-11-20T00:00:00Z",
        }],
      },
      storedThatDay: [childcare],
      stored: (rows) => {
        const row = rows.find(({ amount_cents }) => amount_cents === 1200);
        return row ? [{ user_id: OWNER, import_request_key: null, semantic_key: databaseKey({ ...row, ...childcare }) }] : [];
      },
    });
    assert.deepEqual(verdicts, [
      [0, false, "request"],
      [1, false, "semantic"],
      [2, true, "-"],
    ]);
  });
