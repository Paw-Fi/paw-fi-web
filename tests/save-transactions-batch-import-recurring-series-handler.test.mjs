// save-transactions-batch, with the real Edge Function source: a file import's
// recurring series (owner decisions OD5/OD10). The planning read detects the
// series on the server from the database's merchant keys; a save sends each
// series' rows to import_recurring_series_v1 in one call, and every other row
// as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase, settle, SUPABASE_JS } from "./verify-harness.mjs";

const OWNER = "00000000-0000-4000-8000-000000000001";
const SERIES = "00000000-0000-4000-8000-0000000000a1";
const EXISTING = "00000000-0000-4000-8000-0000000000b1";
const TEMPLATE = "00000000-0000-4000-8000-0000000000c1";
const STORED = "00000000-0000-4000-8000-000000000900";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "series-internal-key",
};
const headers = { Authorization: "Bearer session" };
// Results are built in the function's own realm.
const plain = (value) => JSON.parse(JSON.stringify(value));

// The database's merchant keys (normalize_import_dedupe_text) for these texts.
const merchantKeys = new Map([
  ["Netflix.com", "netflixcom"],
  ["ネットフリックス", "ネットフリックス"],
  ["Lidl", "lidl"],
]);

const databaseKey = (row) =>
  ["user_id", "household_id", "account_id", "type", "date", "amount_cents", "currency", "raw_text"]
    .map((column) => String(row[column] ?? ""))
    .join("|");

async function handler(backend) {
  const calls = [];
  let next = 500;
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: OWNER } }, error: null };
    if (request.kind === "rpc") calls.push({ name: request.name, args: structuredClone(request.args) });
    const answer = backend(request);
    if (answer) return answer;
    if (request.kind === "rpc" && request.name === "expense_import_semantic_key_occurrences") {
      return {
        data: request.args.p_rows.map((row, position) => ({
          ordinal: position + 1,
          semantic_key: databaseKey(row),
          stored_occurrences: 0,
        })),
        error: null,
      };
    }
    if (request.kind === "rpc") return { data: null, error: null };
    if (request.name === "users") return { data: { full_name: "Ana" }, error: null };
    if (request.name === "user_contacts" && request.operation === "select")
      return { data: { id: "contact-1", user_id: OWNER, preferred_currency: "EUR" }, error: null };
    if (request.name === "expenses" && request.operation === "insert") {
      calls.push({ name: "insert", rows: structuredClone([request.value].flat()) });
      const rows = [request.value].flat().map((row) => ({
        ...row,
        id: row.id ?? `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`,
      }));
      return { data: request.single ? rows[0] : rows, error: null };
    }
    if (request.operation === "select") return { data: request.single ? null : [], error: null, count: 0 };
    return { data: request.single ? { id: "row" } : [], error: null };
  });
  const f = await loadModule("save-transactions-batch/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  return { f, calls };
}

const request = () => new Request("https://example.invalid/save-transactions-batch", { method: "POST", headers });
const payment = (date, amount, merchant = "Netflix.com", extra = {}) => ({
  type: "expense", amount, currency: "EUR", date, category: "subscriptions", description: merchant,
  merchant, accountId: null, isRecurring: false, ...extra,
});

test("the planning read finds the series among the rows with the database's merchant keys, in any script", async () => {
  const { f, calls } = await handler((request) => {
    if (request.kind !== "rpc") return null;
    if (request.name === "plan_import_recurring_series_v1") {
      return {
        data: {
          today: "2026-12-22",
          merchant_keys: request.args.p_texts.map((text) => merchantKeys.get(text) ?? null),
          templates: [],
        },
        error: null,
      };
    }
    if (request.name === "import_recurring_series_outlook_v1") {
      return {
        data: { today: "2026-12-22", last_slot: request.args.p_last_payment_date, missed_slots: 1, ended: false, next_occurrence_date: "2026-12-05" },
        error: null,
      };
    }
    return null;
  });
  const result = await f.exports.planRecurringSeriesInternal(request(), {
    planRecurringSeries: true,
    rows: [
      ...["2026-06-05", "2026-07-05", "2026-08-04", "2026-09-05", "2026-10-06", "2026-11-05"].map((date, i) =>
        payment(date, i === 5 ? 16.1 : 15.99)),
      payment("2026-11-07", 42.5, "Lidl"),
      ...["2026-09-01", "2026-10-01", "2026-11-01"].map((date) =>
        payment(date, 1490, "ネットフリックス", { currency: "JPY" })),
    ],
  });
  await settle();
  assert.equal(result.success, true);
  assert.deepEqual(
    plain(result.plan.series).map(({ rowIndexes, frequency, interval, firstDate, lastDate, existingRecurringId, paymentCount, ended, nextOccurrenceDate }) =>
      ({ rowIndexes, frequency, interval, firstDate, lastDate, existingRecurringId, paymentCount, ended, nextOccurrenceDate })),
    [
      { rowIndexes: [0, 1, 2, 3, 4, 5], frequency: "monthly", interval: 1, firstDate: "2026-06-05", lastDate: "2026-11-05", existingRecurringId: null, paymentCount: 6, ended: false, nextOccurrenceDate: "2026-12-05" },
      { rowIndexes: [7, 8, 9], frequency: "monthly", interval: 1, firstDate: "2026-09-01", lastDate: "2026-11-01", existingRecurringId: null, paymentCount: 3, ended: false, nextOccurrenceDate: "2026-12-05" },
    ],
  );
  assert.equal(new Set(plain(result.plan.series).map((series) => series.seriesId)).size, 2);
  const plan = calls.find((call) => call.name === "plan_import_recurring_series_v1");
  assert.equal(plan.args.p_actor_user_id, OWNER);
  assert.equal(plan.args.p_texts[7], "ネットフリックス");
  // Nothing is saved.
  assert.equal(calls.some((call) => call.name === "insert" || call.name === "import_recurring_series_v1"), false);
});

test("the planning read attaches rows to the user's own series and refuses more rows than it reads", async () => {
  const { f, calls } = await handler((request) => {
    if (request.kind === "rpc" && request.name === "plan_import_recurring_series_v1") {
      return {
        data: {
          today: "2026-12-22",
          merchant_keys: request.args.p_texts.map((text) => merchantKeys.get(text) ?? null),
          templates: [{
            id: EXISTING, type: "expense", currency: "EUR", account_id: null, amount_cents: 1599,
            merchant_key: "netflixcom", frequency: "monthly", interval: 1, anchor_date: "2026-01-05", end_date: null,
          }],
        },
        error: null,
      };
    }
    // The database keeps one row per slot of the series.
    if (request.kind === "rpc" && request.name === "import_recurring_series_rows_v1") return { data: [0], error: null };
    return null;
  });
  const result = await f.exports.planRecurringSeriesInternal(request(), {
    planRecurringSeries: true,
    rows: [payment("2026-11-05", 15.99), payment("2026-11-08", 15.99)],
  });
  assert.deepEqual(calls.find((call) => call.name === "import_recurring_series_rows_v1").args, {
    p_actor_user_id: OWNER,
    p_recurring_id: EXISTING,
    p_rows: [
      { index: 0, date: "2026-11-05", amount_cents: 1599, description: "Netflix.com" },
      { index: 1, date: "2026-11-08", amount_cents: 1599, description: "Netflix.com" },
    ],
  });
  assert.equal(result.plan.series[0].lastDate, "2026-11-05");
  assert.deepEqual(plain(result.plan.series).map(({ rowIndexes, existingRecurringId, frequency }) => ({ rowIndexes, existingRecurringId, frequency })), [
    { rowIndexes: [0], existingRecurringId: EXISTING, frequency: "monthly" },
  ]);
  assert.equal(calls.some((call) => call.name === "import_recurring_series_outlook_v1"), false);

  await assert.rejects(
    f.exports.planRecurringSeriesInternal(request(), {
      planRecurringSeries: true,
      rows: Array.from({ length: 5001 }, () => payment("2026-11-05", 1)),
    }),
    (error) => error.status === 400 && error.code === "RECURRING_PLAN_INVALID",
  );
});

const seriesSpec = {
  seriesId: SERIES, frequency: "monthly", interval: 1, firstDate: "2026-09-05", lastDate: "2026-12-30",
};

test("a save sends a series' rows to the database in one call and answers every row", async () => {
  let semanticKeys = [];
  const { f, calls } = await handler((request) => {
    if (request.kind !== "rpc") return null;
    if (request.name === "expense_import_semantic_key_occurrences") {
      semanticKeys = request.args.p_rows.map(databaseKey);
      // Row 1 is already stored as an ordinary transaction.
      return {
        data: request.args.p_rows.map((row, position) => ({
          ordinal: position + 1,
          semantic_key: databaseKey(row),
          stored_occurrences: row.date === "2026-10-05" ? 1 : 0,
        })),
        error: null,
      };
    }
    if (request.name === "import_recurring_series_v1") {
      const rows = request.args.p_rows;
      const byIndex = new Map(rows.map((row) => [row.index, row]));
      return {
        data: {
          series_id: SERIES, status: "created", reason: null, recurring_id: TEMPLATE, end_date: null,
          next_occurrence_date: "2027-01-05",
          counts: { confirmed: 1, linked_stored: 1, plain_future: 1 },
          rows: [
            { index: 0, kind: "new", link: "confirmed", scheduled_occurrence_date: "2026-09-05",
              transaction: { ...byIndex.get(0).record, parent_recurring_id: TEMPLATE, scheduled_occurrence_date: "2026-09-05" } },
            { index: 1, kind: "stored", link: "linked_stored", scheduled_occurrence_date: "2026-10-05",
              transaction: { id: STORED, parent_recurring_id: TEMPLATE } },
            { index: 2, kind: "new", link: "plain_future", scheduled_occurrence_date: null,
              transaction: { ...byIndex.get(2).record } },
          ],
        },
        error: null,
      };
    }
    return null;
  });
  const result = await f.exports.saveTransactionsBatchInternal(request(), {
    debugTraceId: "import-1-00000000:0-6",
    manualImportMode: true,
    skipSemanticDuplicates: true,
    recurringSeries: [seriesSpec],
    transactions: [
      payment("2026-09-05", 15.99, "Netflix.com", { recurringImport: { seriesId: SERIES } }),
      payment("2026-10-05", 15.99, "Netflix.com", { recurringImport: { seriesId: SERIES } }),
      payment("2026-12-30", 16.49, "Netflix.com", { recurringImport: { seriesId: SERIES }, category: "entertainment" }),
      payment("2026-11-07", 42.5, "Lidl"),
      payment("2026-11-05", 15.99, "Netflix.com", { recurringImport: { seriesId: "00000000-0000-4000-8000-0000000000ff" } }),
      payment("2026-08-05", 15.99, "Netflix.com", { recurringImport: { seriesId: SERIES } }),
      payment("2026-11-05", 15.99, "Netflix.com", { recurringImport: { seriesId: SERIES }, type: "income" }),
    ],
  });
  await settle();
  const verdicts = JSON.parse(JSON.stringify(result.results)).map(({ index, success, duplicateKind, code, recurring }) =>
    [index, success, duplicateKind ?? "-", code ?? "-", recurring ? `${recurring.link}:${recurring.scheduledOccurrenceDate}:${recurring.transactionId}` : "-"]);
  assert.deepEqual(verdicts, [
    [0, true, "-", "-", "confirmed:2026-09-05:null"],
    [1, false, "semantic", "-", `linked_stored:2026-10-05:${STORED}`],
    [2, true, "-", "-", "plain_future:null:null"],
    [3, true, "-", "-", "-"],
    [4, false, "-", "RECURRING_SERIES_UNKNOWN", "-"],
    [5, false, "-", "RECURRING_SERIES_DATE_OUTSIDE_SPAN", "-"],
    [6, false, "-", "RECURRING_SERIES_ROW_MISMATCH", "-"],
  ]);
  assert.deepEqual(plain(result.recurringSeries), [{
    seriesId: SERIES, status: "created", reason: null, recurringId: TEMPLATE, endDate: null,
    nextOccurrenceDate: "2027-01-05", counts: { confirmed: 1, linked_stored: 1, plain_future: 1 },
  }]);

  // Only the ordinary row is inserted by the function itself.
  const inserted = calls.filter((call) => call.name === "insert").flatMap((call) => call.rows);
  assert.deepEqual(inserted.map((row) => row.date), ["2026-11-07"]);
  const series = calls.filter((call) => call.name === "import_recurring_series_v1");
  assert.equal(series.length, 1);
  const args = series[0].args;
  assert.equal(args.p_actor_user_id, OWNER);
  assert.equal(args.p_household_id, null);
  assert.deepEqual(args.p_series, {
    series_id: SERIES, frequency: "monthly", interval: 1, first_date: "2026-09-05", last_date: "2026-12-30", matched_semantic_keys: [semanticKeys[1]],
    existing_recurring_id: null,
  });
  assert.deepEqual(args.p_rows.map((row) => [row.index, row.kind, row.date]), [
    [0, "new", "2026-09-05"],
    [2, "new", "2026-12-30"],
    [1, "stored", "2026-10-05"],
  ]);
  assert.equal(args.p_rows[2].semantic_key, semanticKeys[1]);
  assert.equal(args.p_rows[0].record.import_request_key, "import-1-00000000:0-6:0");
  // The template takes the latest payment's terms, under its own id and no
  // import key; the database sets its date, rule and series key.
  assert.equal(args.p_template.amount_cents, 1649);
  assert.equal(args.p_template.category, "entertainment");
  assert.equal(args.p_template.import_request_key, null);
  assert.notEqual(args.p_template.id, args.p_rows[1].record.id);
  assert.equal(args.p_template_split, null);
  assert.ok(args.p_request_keys.includes("import-1-00000000:0-6:0"));
});

test("a payment 6.0.3 stored under a guessed category is linked to its series by that key", async () => {
  const { f, calls } = await handler((request) => {
    if (request.name !== "expense_import_semantic_key_occurrences") return null;
    return {
      data: request.args.p_rows.map((row, position) => ({
        ordinal: position + 1,
        semantic_key: `${databaseKey(row)}|${row.category}`,
        stored_occurrences: row.date === "2026-10-05" && row.category === "software tools" ? 1 : 0,
      })),
      error: null,
    };
  });
  const uncategorized = (date) =>
    payment(date, 15.99, "Netflix.com", { recurringImport: { seriesId: SERIES }, category: "uncategorized" });
  await f.exports.saveTransactionsBatchInternal(request(), {
    debugTraceId: "import-3-00000000:0-2",
    manualImportMode: true,
    skipSemanticDuplicates: true,
    recurringSeries: [seriesSpec],
    transactions: [uncategorized("2026-09-05"), uncategorized("2026-10-05")],
  });
  await settle();
  const { args } = calls.find((call) => call.name === "import_recurring_series_v1");
  const categoryOf = (key) => key.split("|").at(-1);
  assert.deepEqual(args.p_rows.map((row) => [row.kind, row.date, categoryOf(row.semantic_key), row.stored_seen]), [
    ["new", "2026-09-05", "uncategorized", 0],
    ["stored", "2026-10-05", "software tools", 1],
  ]);
  assert.deepEqual([...args.p_series.matched_semantic_keys].map(categoryOf), ["software tools"]);
});

test("a payment the user's series already records is a duplicate; a failed series fails only its rows", async () => {
  const { f } = await handler((request) => {
    if (request.kind === "rpc" && request.name === "import_recurring_series_v1") {
      if (request.args.p_series.existing_recurring_id) {
        return {
          data: {
            series_id: request.args.p_series.series_id, status: "attached", reason: null, recurring_id: EXISTING,
            end_date: null, next_occurrence_date: null, counts: { duplicate_occurrence: 1 },
            rows: [{ index: 0, kind: "new", link: "duplicate_occurrence", scheduled_occurrence_date: "2026-11-05", transaction: { id: STORED } }],
          },
          error: null,
        };
      }
      return { data: null, error: { code: "40001", message: "could not serialize access" } };
    }
    return null;
  });
  const other = "00000000-0000-4000-8000-0000000000a2";
  const result = await f.exports.saveTransactionsBatchInternal(request(), {
    debugTraceId: "import-2-00000000:0-3",
    manualImportMode: true,
    skipSemanticDuplicates: true,
    recurringSeries: [
      { seriesId: SERIES, existingRecurringId: EXISTING, firstDate: "2026-11-05", lastDate: "2026-11-05" },
      { ...seriesSpec, seriesId: other },
    ],
    transactions: [
      payment("2026-11-05", 15.99, "Netflix.com", { recurringImport: { seriesId: SERIES } }),
      payment("2026-10-05", 9.99, "Spotify", { recurringImport: { seriesId: other } }),
      payment("2026-11-07", 42.5, "Lidl"),
    ],
  });
  await settle();
  const verdicts = JSON.parse(JSON.stringify(result.results)).map(({ index, success, duplicate, duplicateKind, id, code }) =>
    [index, success, duplicate === true ? duplicateKind : "-", code ?? "-", index === 0 ? id : "-"]);
  assert.deepEqual(verdicts, [
    [0, false, "recurring_occurrence", "-", STORED],
    [1, false, "-", "RECURRING_SERIES_SAVE_FAILED", "-"],
    [2, true, "-", "-", "-"],
  ]);
  assert.deepEqual(plain(result.recurringSeries).map(({ seriesId, status, reason }) => [seriesId, status, reason]), [
    [SERIES, "attached", null],
    [other, "failed", "RECURRING_SERIES_SAVE_FAILED"],
  ]);
  assert.equal(result.success, false);
});

test("series are accepted only from file imports", async () => {
  const { f } = await handler(() => null);
  await assert.rejects(
    f.exports.saveTransactionsBatchInternal(request(), {
      recurringSeries: [seriesSpec],
      transactions: [payment("2026-11-05", 15.99, "Netflix.com", { recurringImport: { seriesId: SERIES } })],
    }),
    (error) => error.status === 400 && error.code === "RECURRING_SERIES_INVALID",
  );
});

test("in a shared Space each payment of a series is told to the people in the split stored with it", async () => {
  const SPACE = "00000000-0000-4000-8000-0000000000d1";
  const [ben, cat] = ["00000000-0000-4000-8000-0000000000e1", "00000000-0000-4000-8000-0000000000e2"];
  const everyone = [OWNER, ben, cat].map((user_id) => ({ user_id, role: "member", household_id: SPACE }));
  const told = [];
  const { f } = await handler((request) => {
    if (request.name === "household_members") return { data: request.single ? everyone[0] : everyone, error: null };
    if (request.name === "households")
      return { data: { id: SPACE, is_portfolio: false, ai_use_default_split: true, ai_default_split_config: null }, error: null };
    // By now somebody has deleted the payments, and their splits with them.
    if (request.name === "expense_split_groups") return { data: [], error: null };
    if (request.name === "notification_events") {
      told.push(...request.value.map((row) => [row.user_id, row.payload.expense_id]));
      return { data: null, error: null };
    }
    if (request.name !== "import_recurring_series_v1") return null;
    return {
      data: {
        series_id: SERIES, status: "created", reason: null, recurring_id: TEMPLATE, end_date: null,
        next_occurrence_date: null, counts: { confirmed: 2 },
        rows: request.args.p_rows.map(({ index, kind, date, record }) =>
          ({ index, kind, link: "confirmed", scheduled_occurrence_date: date, transaction: { ...record, id: `payment ${index}`, privacy_scope: "full" } })),
      },
      error: null,
    };
  });
  const paidWith = (person) => ({
    recurringImport: { seriesId: SERIES },
    customSplits: { splitType: "amount", memberSplits: [OWNER, ben, cat].map((userId) => ({ userId, amount: userId === person ? 15.99 : 0 })) },
  });
  const result = await f.exports.saveTransactionsBatchInternal(request(), {
    debugTraceId: "import-1-00000000:0-1",
    manualImportMode: true,
    householdId: SPACE,
    recurringSeries: [seriesSpec],
    transactions: [
      payment("2026-09-05", 15.99, "Netflix.com", paidWith(ben)),
      payment("2026-10-05", 15.99, "Netflix.com", paidWith(cat)),
    ],
  });
  await settle();
  assert.deepEqual(plain(result.results).map(({ success }) => success), [true, true]);
  assert.deepEqual(told, [[ben, "payment 0"], [cat, "payment 1"]]);
});
