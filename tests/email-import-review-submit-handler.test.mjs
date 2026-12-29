// email-import-review-submit, the email receipt channel's save step, run with
// its real decision, grounding, account and save-transactions-batch code. Only
// the platform is replaced: the HTTP server, the Supabase client (an in-memory
// database below) and document libraries this path never calls. Any network
// request fails the test (the realm's fetch throws).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { deferred, loadModule, RejectRoundTrip, SUPABASE_JS, scriptedSupabase, settle } from "./verify-harness.mjs";

const userId = "11111111-1111-4111-8111-111111111111";
const eurWallet = "33333333-3333-4333-8333-333333333333";
const space = "55555555-5555-4555-8555-555555555555";
const INTERNAL_KEY = "synthetic-internal-key";

const matches = (row, filters) => filters.every(([method, column, value]) => {
  if (method === "eq") return row[column] === value;
  if (method === "is") return value === null ? row[column] == null : row[column] === value;
  if (method === "in") return value.includes(row[column]);
  // Paging by id, as the import key reads page.
  if (method === "gt") return typeof row[column] === "string" && row[column] > value;
  return true; // order, limit, range
});

/** A small database: the rows this path reads and writes, with their unique keys. */
function database({
  importContext = { accountId: eurWallet }, items, rejectExpense, crashOnSavedStatus, holdFirstInsert,
  memberships = [], spaces = [], leaveSpaceOnClaim, expenses = [], otherMembers = [], failHouseholdsRead,
  failRead, // (request) => true answers that round trip with a database error
  sessions = {}, // bearer token => user id
} = {}) {
  const token = randomBytes(32).toString("base64url");
  const review = {
    id: randomUUID(), email_import_event_id: randomUUID(), user_id: userId,
    token_hash: createHash("sha256").update(token).digest("hex"), status: "pending", version: 1,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(), processing_attempt_count: 0,
  };
  const tables = {
    email_import_reviews: [review],
    email_import_events: [{
      id: review.email_import_event_id, status: "awaiting_review", sender_email: "recibos@example.test",
      created_at: new Date().toISOString(), result: { importContext },
    }],
    email_import_review_items: items.map((item, index) => ({
      id: randomUUID(), review_id: review.id, source_index: index, issues: [], options: [],
      selected_option_ids: null, resolved_transaction: null, save_status: "pending", save_result: null,
      save_idempotency_key: `email-review-item:${randomUUID()}`, ...item,
    })),
    accounts: [{ id: eurWallet, user_id: userId, household_id: null, currency: "EUR", is_archived: false }],
    expenses: expenses.map((row) => ({ deleted_at: null, ...row })),
    household_members: [
      ...memberships.map((householdId) => ({ id: randomUUID(), household_id: householdId, user_id: userId })),
      ...otherMembers.map(([householdId, memberId]) => ({ id: randomUUID(), household_id: householdId, user_id: memberId })),
    ],
    households: spaces,
    split_writes: [], // households_create_transaction_with_split_v1 calls
  };
  let crashed = false;
  let held = false;
  const db = scriptedSupabase((request) => {
    if (holdFirstInsert && !held && request.operation === "insert") {
      held = true;
      return holdFirstInsert.then(() => answer(request));
    }
    return answer(request);
  });
  function answer(request) {
    if (failRead?.(request)) return { data: null, error: { code: "08006", message: "connection failure" } };
    const { kind, name, operation, filters, single } = request;
    if (kind === "auth") {
      const id = sessions[request.token];
      return { data: { user: id ? { id } : null }, error: id ? null : { message: "invalid JWT" } };
    }
    if (kind === "rpc") {
      if (name === "claim_email_import_review") {
        const row = tables.email_import_reviews.find((r) => r.id === request.args.p_review_id &&
          r.token_hash === request.args.p_token_hash && r.version === request.args.p_version && r.status === "pending");
        if (!row) return { data: null, error: null };
        row.status = "processing";
        row.processing_attempt_count += 1;
        // The user leaves the Space while this submission is saving.
        if (leaveSpaceOnClaim) tables.household_members = tables.household_members.filter((m) => m.household_id !== leaveSpaceOnClaim);
        return { data: [{ processing_attempt_count: row.processing_attempt_count }], error: null };
      }
      if (name === "resolve_default_account") return { data: null, error: null };
      if (name === "expense_import_semantic_key_occurrences") {
        // The database keys each row as its trigger stores it, and counts the
        // non-deleted rows stored with that key, except the caller's rows
        // stored under this request's keys (its replays).
        const key = (row) =>
          ["user_id", "household_id", "account_id", "type", "date", "amount_cents", "currency", "category", "raw_text"]
            .map((column) => String(row[column] ?? ""))
            .join("|");
        return {
          data: request.args.p_rows.map((row, position) => ({
            ordinal: position + 1,
            semantic_key: key(row),
            stored_occurrences: tables.expenses.filter((stored) => !stored.deleted_at && key(stored) === key(row) &&
              !(stored.user_id === request.args.p_user_id && request.args.p_request_keys.includes(stored.import_request_key))).length,
          })),
          error: null,
        };
      }
      if (name === "households_create_transaction_with_split_v1") { // a Space transaction and its split, in one write
        const value = request.args.p_expense;
        tables.split_writes.push(request.args);
        if (tables.expenses.some((row) => row.import_request_key && row.import_request_key === value.import_request_key)) {
          return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
        }
        tables.expenses.push({ ...value, deleted_at: null });
        return { data: { ...value }, error: null };
      }
      throw new Error(`Unexpected rpc ${name}`);
    }
    if (failHouseholdsRead && name === "households") return { data: null, error: { code: "08006", message: "connection failure" } };
    const rows = tables[name];
    if (!rows) return { data: single ? null : [], error: null, count: 0 }; // empty catalogues, no Space membership
    const selected = rows.filter((row) => matches(row, filters));
    if (operation === "insert") {
      assert.equal(name, "expenses");
      const value = request.value;
      if (rejectExpense?.(value)) return { data: null, error: { code: "23514", message: "check constraint violated" } };
      if (rows.some((row) => row.import_request_key && row.import_request_key === value.import_request_key)) {
        return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
      }
      rows.push({ ...value, deleted_at: null });
      return { data: { ...value }, error: null };
    }
    if (operation === "update") {
      if (crashOnSavedStatus && !crashed && name === "email_import_review_items" && request.value.save_status === "saved") {
        crashed = true;
        throw new RejectRoundTrip("connection reset after the save"); // the save happened; recording it did not
      }
      for (const row of selected) Object.assign(row, request.value);
      return { data: single ? (selected[0] ?? null) : selected.map((row) => ({ ...row })), error: null };
    }
    if (operation !== "select") throw new Error(`Unexpected ${operation} ${name}`);
    const copies = selected.map((row) => structuredClone(row));
    return { data: single ? (copies[0] ?? null) : copies, error: null };
  }
  return { db, tables, token, review };
}

async function submitter(state) {
  let handler;
  const supabase = { createClient: state.db.createClient };
  await loadModule("email-import-review-submit/index.ts", {
    env: {
      SUPABASE_URL: "https://example.invalid",
      SUPABASE_SERVICE_ROLE_KEY: "service-role",
      SECRET_SUPABASE_SERVICE_ROLE_API_KEY: INTERNAL_KEY,
    },
    stubs: {
      "https://deno.land/std@0.224.0/http/server.ts": { serve: (fn) => { handler = fn; } },
      [SUPABASE_JS]: supabase,
      "https://esm.sh/@supabase/supabase-js@2.49.4": supabase,
      "https://deno.land/std@0.224.0/encoding/base64.ts": {},
      "https://esm.sh/franc@6": {},
      "https://esm.sh/pdf-lib@1.17.1?target=deno": {},
      "https://esm.sh/pdfjs-dist@4.10.38/legacy/build/pdf.mjs?no-dts": {},
      "https://esm.sh/xlsx@0.18.5?no-dts": {},
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  return async (body, session) => {
    const response = await handler(new Request("https://example.invalid/email-import-review-submit", {
      method: "POST",
      headers: { "content-type": "application/json", ...(session ? { Authorization: `Bearer ${session}` } : {}) },
      body: JSON.stringify({ reviewId: state.review.id, token: state.token, version: 1, ...body }),
    }));
    return { status: response.status, body: await response.json() };
  };
}

// A candidate whose currency the model could not settle: the review asks.
const currencyQuestion = (codes) => ({
  issues: [{ field: "currency", choices: codes.map((code) => ({ id: `issue:0:${code}`, value: code })) }],
});
const bakery = {
  candidate: { type: "expense", amount: 12.5, merchant: "Panadería Sol", date: "2026-10-04", category: "groceries" },
  evidence_text: "Panadería Sol — Ticket 0042 — Importe total 12.50",
  ...currencyQuestion(["EUR", "JPY"]),
};
const konbini = {
  candidate: { type: "expense", amount: 1280, merchant: "セブンイレブン", date: "2026-10-04", category: "groceries" },
  evidence_text: "セブンイレブン 新宿店 合計 1280 円",
  ...currencyQuestion(["JPY", "EUR"]),
};
const decide = (tables, choices) => ({
  decisions: tables.email_import_review_items.map((item, index) => choices[index] === "decline"
    ? { itemId: item.id, decline: true }
    : { itemId: item.id, optionIds: choices[index] }),
});
const saved = (tables) => tables.expenses.map(({ currency, amount_cents, account_id, household_id, import_request_key }) =>
  ({ currency, amount_cents, account_id, household_id, import_request_key }));

test("a reviewed receipt is saved only in the currency the reviewer chose, and only a same-currency wallet is bound", async () => {
  const state = database({ items: [bakery, konbini] });
  const submit = await submitter(state);
  const items = state.tables.email_import_review_items;

  const reply = await submit(decide(state.tables, [["issue:0:EUR"], ["issue:0:JPY"]]));
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.status, "completed");
  assert.deepEqual(saved(state.tables), [
    { currency: "EUR", amount_cents: 1250, account_id: eurWallet, household_id: null, import_request_key: items[0].save_idempotency_key },
    { currency: "JPY", amount_cents: 128_000, account_id: null, household_id: null, import_request_key: items[1].save_idempotency_key },
  ], "the JPY receipt is never bound to the EUR import wallet");
  assert.deepEqual(reply.body.items.map(({ saveStatus, transactionId }) => [saveStatus, transactionId]),
    state.tables.expenses.map(({ id }) => ["saved", id]), "each item reports the transaction that exists");
  assert.equal(JSON.stringify(reply.body).includes("Ticket 0042"), false, "evidence stays private");
  const [event] = state.tables.email_import_events;
  assert.equal(event.status, "processed");
  assert.deepEqual({ ...event.result.reviewSummary }, { savedCount: 2, duplicateCount: 0, declinedCount: 0, failedCount: 0 });
});

test("an answer outside the stored choices, or a missing answer, saves nothing and leaves the review pending", async () => {
  const state = database({ items: [bakery] });
  const submit = await submitter(state);
  for (const body of [
    decide(state.tables, [["issue:0:USD"]]),
    decide(state.tables, [[]]),
    { decisions: [] },
    { decisions: [{ itemId: randomUUID(), optionIds: ["issue:0:EUR"] }] },
  ]) {
    const reply = await submit(body);
    assert.deepEqual([reply.status, reply.body], [400, { status: "invalid" }], JSON.stringify(body));
  }
  assert.equal((await submit({ ...decide(state.tables, [["issue:0:EUR"]]), version: 2 })).status, 409, "a stale version is refused");
  assert.deepEqual(state.tables.expenses, []);
  assert.equal(state.tables.email_import_reviews[0].status, "pending");
});

test("declined, ungrounded and database-refused items are reported as such, and the review is not called complete", async () => {
  const invented = { ...bakery, candidate: { ...bakery.candidate, merchant: "Mercadona" } }; // not in the email
  const refusedRow = { ...konbini, candidate: { ...konbini.candidate, amount: 1280 } };
  const state = database({
    items: [bakery, invented, refusedRow, { ...bakery, candidate: { ...bakery.candidate, amount: 12.5 } }],
    rejectExpense: (row) => row.currency === "JPY",
  });
  const submit = await submitter(state);
  const reply = await submit(decide(state.tables, ["decline", ["issue:0:EUR"], ["issue:0:JPY"], ["issue:0:EUR"]]));
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.status, "failed");
  assert.deepEqual(reply.body.items.map(({ saveStatus }) => saveStatus), ["declined", "failed", "failed", "saved"]);
  assert.deepEqual(reply.body.items.map(({ transactionId }) => transactionId ?? null),
    [null, null, null, state.tables.expenses[0].id], "only the stored transaction is reported with an id");
  assert.deepEqual(saved(state.tables).map(({ currency, amount_cents }) => [currency, amount_cents]), [["EUR", 1250]]);
  assert.equal(state.tables.email_import_review_items[1].save_result.code, "GROUNDING_FAILED");
  const [event] = state.tables.email_import_events;
  assert.equal(event.status, "failed");
  assert.deepEqual({ ...event.result.reviewSummary }, { savedCount: 1, duplicateCount: 0, declinedCount: 1, failedCount: 2 });
});

test("a submission interrupted after the save reports a retryable failure, and the retry records the same transaction once", async () => {
  const state = database({ items: [bakery], crashOnSavedStatus: true });
  const submit = await submitter(state);
  const body = decide(state.tables, [["issue:0:EUR"]]);

  const interrupted = await submit(body);
  assert.deepEqual([interrupted.status, interrupted.body], [503, { status: "retryable_failure" }]);
  assert.equal(state.tables.expenses.length, 1, "the transaction was stored before the failure");
  assert.equal(state.tables.email_import_reviews[0].status, "pending", "the review can be submitted again");
  assert.equal(state.tables.email_import_review_items[0].save_status, "processing");
  assert.equal(state.tables.email_import_events[0].status, "awaiting_review", "the import is not finalized");

  const retried = await submit(body);
  assert.equal(retried.body.status, "completed", JSON.stringify(retried.body));
  assert.equal(state.tables.expenses.length, 1, "the retry finds the stored transaction instead of saving it again");
  assert.deepEqual(retried.body.items.map(({ saveStatus, transactionId }) => [saveStatus, transactionId]),
    [["saved", state.tables.expenses[0].id]]);
});

for (const [what, isStored] of [["was not stored", false], ["was stored and only its answer got lost", true]]) {
  test(`a short database error on one transaction keeps that one open, and the retry saves it once (${what})`, async () => {
    let failures = 1;
    const state = database({
      items: [bakery, konbini],
      failRead: ({ operation, value }) => {
        if (operation !== "insert" || value.currency !== "JPY" || failures-- <= 0) return false;
        if (isStored) state.tables.expenses.push({ ...value, deleted_at: null });
        return true;
      },
    });
    const submit = await submitter(state);
    const body = decide(state.tables, [["issue:0:EUR"], ["issue:0:JPY"]]);

    const interrupted = await submit(body);
    assert.deepEqual([interrupted.status, interrupted.body], [503, { status: "retryable_failure" }]);
    assert.equal(state.tables.email_import_reviews[0].status, "pending", "the review can be submitted again");
    assert.deepEqual(state.tables.email_import_review_items.map(({ save_status }) => save_status), ["saved", "processing"]);
    assert.equal(state.tables.email_import_events[0].status, "awaiting_review", "the import is not finalized");

    const reply = await submit(body);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.status, "completed");
    assert.deepEqual(reply.body.items.map(({ saveStatus }) => saveStatus), ["saved", "saved"]);
    assert.deepEqual(saved(state.tables).map(({ currency, amount_cents }) => [currency, amount_cents]).sort(),
      [["EUR", 1250], ["JPY", 128_000]], "each transaction is stored once");
  });
}

for (const [what, isStored, second, expected] of [
  ["skipped now", false, "decline", { statuses: ["saved", "declined"], rows: [["EUR", 1250]] }],
  ["answered differently now", false, ["issue:0:EUR"], { statuses: ["saved", "saved"], rows: [["EUR", 1250], ["EUR", 128_000]] }],
  ["skipped now, but already stored", true, "decline", { statuses: ["saved", "saved"], rows: [["EUR", 1250], ["JPY", 128_000]] }],
]) {
  test(`after a short database error the newest answer counts, unless the transaction is stored (${what})`, async () => {
    let failures = 1;
    const state = database({
      items: [bakery, konbini],
      failRead: ({ operation, value }) => {
        if (operation !== "insert" || value.currency !== "JPY" || failures-- <= 0) return false;
        if (isStored) state.tables.expenses.push({ ...value, deleted_at: null });
        return true;
      },
    });
    const submit = await submitter(state);
    assert.equal((await submit(decide(state.tables, [["issue:0:EUR"], ["issue:0:JPY"]]))).status, 503);

    const reply = await submit(decide(state.tables, [["issue:0:EUR"], second]));
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.deepEqual(reply.body.items.map(({ saveStatus }) => saveStatus), expected.statuses);
    assert.deepEqual(saved(state.tables).map(({ currency, amount_cents }) => [currency, amount_cents]).sort(), expected.rows);
  });
}

test("after a short database error the same answers can be sent again, also without those settled before (Desktop)", async () => {
  let failures = 1;
  const state = database({
    items: [{ ...bakery, save_status: "saved" }, bakery, konbini],
    failRead: ({ operation, value }) => operation === "insert" && value.currency === "JPY" && failures-- > 0,
  });
  const submit = await submitter(state);
  const body = { decisions: decide(state.tables, [[], ["issue:0:EUR"], ["issue:0:JPY"]]).decisions.slice(1) };
  assert.equal((await submit(body)).status, 503);
  const reply = await submit(body);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.items.map(({ saveStatus }) => saveStatus), ["saved", "saved", "saved"]);
  assert.deepEqual(saved(state.tables).map(({ currency, amount_cents }) => [currency, amount_cents]).sort(), [["EUR", 1250], ["JPY", 128_000]]);
});

test("simultaneous submissions of one review save once; the second is told it is processing", async () => {
  const gate = deferred();
  const state = database({ items: [bakery, konbini], holdFirstInsert: gate.promise });
  const submit = await submitter(state);
  const body = decide(state.tables, [["issue:0:EUR"], ["issue:0:JPY"]]);
  const first = submit(body);
  await settle();
  assert.equal(state.tables.email_import_reviews[0].status, "processing", "the first submission holds the claim mid-save");
  const second = await submit(body);
  assert.deepEqual([second.status, second.body], [202, { status: "processing" }]);
  gate.resolve();
  const done = await first;
  assert.deepEqual([done.status, done.body.status], [200, "completed"]);
  assert.equal(state.tables.expenses.length, 2);
  const again = await submit(body);
  assert.equal(again.body.status, "completed", "a finished review is only shown again");
  assert.equal(state.tables.expenses.length, 2);
});

const otherSpace = "66666666-6666-4666-8666-666666666666";
const strangersSpace = "77777777-7777-4777-8777-777777777777";
const leftSpace = () => database({
  items: [bakery],
  importContext: { householdId: space, isPortfolio: false, accountId: eurWallet },
  memberships: [otherSpace],
  spaces: [{ id: space, name: "Piso compartido" }, { id: otherSpace, name: "Familie Müller" }],
});
const choiceOffered = {
  actionRequired: "choose_destination",
  destinations: [
    { id: "personal", kind: "personal", name: null },
    { id: otherSpace, kind: "space", name: "Familie Müller" },
  ],
};

test("a review for a Space the user left asks where to save: nothing is saved, retried or moved to Personal", async () => {
  const state = leftSpace();
  const submit = await submitter(state);
  for (const body of [
    decide(state.tables, [["issue:0:EUR"]]),
    { ...decide(state.tables, [["issue:0:EUR"]]), destinationId: strangersSpace }, // a Space they never joined
    { ...decide(state.tables, [["issue:0:EUR"]]), destinationId: space }, // the Space they left
  ]) {
    const reply = await submit(body);
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.status, "pending", "the review stays open with its transactions");
    assert.deepEqual({ actionRequired: reply.body.actionRequired, destinations: reply.body.destinations }, choiceOffered,
      "the reviewer is offered Personal and the Spaces they belong to, never the one they left");
    assert.deepEqual(reply.body.items.map(({ saveStatus, transaction }) => [saveStatus, transaction.merchant]),
      [["pending", "Panadería Sol"]], "the imported content is kept");
  }
  assert.deepEqual(state.tables.expenses, []);
  const [review] = state.tables.email_import_reviews;
  assert.deepEqual([review.status, review.processing_attempt_count], ["pending", 0], "the review was never claimed");
  assert.equal(state.tables.email_import_events[0].status, "awaiting_review");
});

test("the reviewer saves a left Space's review to Personal, without the Space's wallet", async () => {
  const state = leftSpace();
  const submit = await submitter(state);
  const reply = await submit({ ...decide(state.tables, [["issue:0:EUR"]]), destinationId: "personal" });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.status, "completed");
  assert.equal(reply.body.actionRequired, undefined);
  assert.deepEqual(saved(state.tables).map(({ currency, amount_cents, account_id, household_id }) =>
    ({ currency, amount_cents, account_id, household_id })),
  [{ currency: "EUR", amount_cents: 1250, account_id: null, household_id: null }],
  "saved where the reviewer chose; the import's wallet belonged to the Space and is not bound");
  assert.equal(state.tables.email_import_events[0].status, "processed");
});

test("the reviewer saves a left Space's review to another Space they belong to", async () => {
  const state = leftSpace();
  const submit = await submitter(state);
  const reply = await submit({ ...decide(state.tables, [["issue:0:EUR"]]), destinationId: otherSpace });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.status, "completed");
  assert.deepEqual(saved(state.tables).map(({ household_id, account_id }) => [household_id, account_id]), [[otherSpace, null]]);
});

const portfolioSpace = "88888888-8888-4888-8888-888888888888";
const partner = "22222222-2222-4222-8222-222222222222";
const choosing = (leftIsPortfolio, chosen, extra = {}) => database({
  items: [bakery],
  importContext: { householdId: space, isPortfolio: leftIsPortfolio },
  memberships: [otherSpace, portfolioSpace],
  otherMembers: [[otherSpace, partner], [portfolioSpace, partner]],
  spaces: [
    { id: space, name: "Piso compartido", is_portfolio: leftIsPortfolio },
    { id: otherSpace, name: "Familie Müller", is_portfolio: false },
    { id: portfolioSpace, name: "Inversiones", is_portfolio: true },
  ],
  ...extra,
});

test("leaving a Portfolio Space and choosing a normal Space saves as that Space does: split among its members", async () => {
  const state = choosing(true, otherSpace);
  const submit = await submitter(state);
  const reply = await submit({ ...decide(state.tables, [["issue:0:EUR"]]), destinationId: otherSpace });
  assert.equal(reply.body.status, "completed", JSON.stringify(reply.body));
  assert.deepEqual(saved(state.tables).map(({ household_id }) => household_id), [otherSpace]);
  assert.equal(state.tables.split_writes.length, 1, "the left Space's Portfolio setting is not carried over");
  assert.equal(state.tables.split_writes[0].p_household_id, otherSpace);
  assert.deepEqual(state.tables.split_writes[0].p_lines.map(({ user_id }) => user_id).sort(), [userId, partner].sort());
});

test("leaving a normal Space and choosing a Portfolio Space saves as that Space does: no split", async () => {
  const state = choosing(false, portfolioSpace);
  const submit = await submitter(state);
  const reply = await submit({ ...decide(state.tables, [["issue:0:EUR"]]), destinationId: portfolioSpace });
  assert.equal(reply.body.status, "completed", JSON.stringify(reply.body));
  assert.deepEqual(saved(state.tables).map(({ household_id }) => household_id), [portfolioSpace]);
  assert.deepEqual(state.tables.split_writes, []);
});

test("a chosen Space whose Portfolio setting cannot be read saves nothing and claims nothing", async () => {
  const state = choosing(false, otherSpace, { failHouseholdsRead: true });
  const submit = await submitter(state);
  const reply = await submit({ ...decide(state.tables, [["issue:0:EUR"]]), destinationId: otherSpace });
  assert.deepEqual([reply.status, reply.body], [503, { status: "retryable_failure" }]);
  assert.deepEqual(state.tables.expenses, []);
  const [review] = state.tables.email_import_reviews;
  assert.deepEqual([review.status, review.processing_attempt_count], ["pending", 0]);
});

test("the reviewer can decline a left Space's review without choosing a destination", async () => {
  const state = leftSpace();
  const submit = await submitter(state);
  const reply = await submit(decide(state.tables, ["decline"]));
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.status, "declined");
  assert.deepEqual(state.tables.expenses, []);
});

test("leaving the Space while a submission saves asks for a destination instead of retrying", async () => {
  const state = database({
    items: [bakery],
    importContext: { householdId: space, isPortfolio: false },
    memberships: [space],
    spaces: [{ id: space, name: "Piso compartido" }],
    leaveSpaceOnClaim: space,
  });
  const submit = await submitter(state);
  const reply = await submit(decide(state.tables, [["issue:0:EUR"]]));
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual([reply.body.status, reply.body.actionRequired, reply.body.destinations],
    ["pending", "choose_destination", [{ id: "personal", kind: "personal", name: null }]]);
  assert.deepEqual(state.tables.expenses, []);
  const [review] = state.tables.email_import_reviews;
  assert.deepEqual([review.status, review.last_error], ["pending", "DESTINATION_UNAVAILABLE"]);

  const chosen = await submit({ ...decide(state.tables, [["issue:0:EUR"]]), destinationId: "personal" });
  assert.equal(chosen.body.status, "completed", JSON.stringify(chosen.body));
  assert.deepEqual(saved(state.tables).map(({ household_id }) => household_id), [null]);
});

test("a destination that is not Personal or a Space id is refused", async () => {
  const state = leftSpace();
  const submit = await submitter(state);
  for (const destinationId of ["Personal", "", null, 7, { id: otherSpace }]) {
    const reply = await submit({ ...decide(state.tables, [["issue:0:EUR"]]), destinationId });
    assert.deepEqual([reply.status, reply.body], [404, { status: "invalid" }], JSON.stringify(destinationId));
  }
  assert.deepEqual(state.tables.expenses, []);
});

test("transactions held for a destination save unchanged; only held items skip the excerpt check", async () => {
  const accepted = { type: "expense", amount: 42.9, currency: "EUR", date: "2026-10-04", category: "groceries",
    merchant: "Carrefour Market", description: "Kassenbon" };
  const held = { candidate: { ...accepted, heldForDestination: true }, evidence_text: "", issues: [] };
  const notHeld = { candidate: { ...accepted, amount: 9.5 }, evidence_text: "", issues: [] };
  const state = database({
    items: [held, notHeld],
    importContext: { householdId: space, isPortfolio: false },
    spaces: [{ id: space, name: "Piso compartido" }],
  });
  const submit = await submitter(state);
  assert.equal((await submit({ decisions: state.tables.email_import_review_items.map(({ id }) => ({ itemId: id, optionIds: [] })) }))
    .body.actionRequired, "choose_destination");
  const reply = await submit({
    decisions: state.tables.email_import_review_items.map(({ id }) => ({ itemId: id, optionIds: [] })),
    destinationId: "personal",
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.items.map(({ saveStatus }) => saveStatus), ["saved", "failed"],
    "a review item without the server's held marker is still checked against its excerpt");
  assert.deepEqual(saved(state.tables).map(({ currency, amount_cents, household_id }) => [currency, amount_cents, household_id]),
    [["EUR", 4290, null]]);
  assert.equal(JSON.stringify(state.tables.expenses).includes("heldForDestination"), false, "the marker is never saved");
  assert.equal(JSON.stringify(reply.body).includes("heldForDestination"), false, "nor shown");
});

test("transactions held because the sender was not confirmed save where the import was for, in its wallet", async () => {
  const held = (merchant, currency) => ({ evidence_text: "", issues: [], candidate: { type: "expense", amount: 18.9, currency,
    date: "2026-10-04", category: "groceries", merchant, heldForDestination: true } });
  const state = database({ items: [held("Bäckerei Kraus", "EUR"), held("Lawson 渋谷", "JPY"), held("Мошенник", "EUR")] });
  const submit = await submitter(state);
  const [bread, shop, spam] = state.tables.email_import_review_items.map(({ id }) => id);
  // What every released app sends for items without a question.
  const reply = await submit({ decisions: [
    { itemId: bread, optionIds: [] }, { itemId: shop, optionIds: [] }, { itemId: spam, decline: true },
  ] });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual([reply.body.status, reply.body.actionRequired], ["completed", undefined]);
  assert.deepEqual(reply.body.items.map(({ saveStatus }) => saveStatus), ["saved", "saved", "declined"]);
  assert.deepEqual(saved(state.tables).map(({ currency, account_id, household_id }) => [currency, account_id, household_id]),
    [["EUR", eurWallet, null], ["JPY", null, null]]);
});

// Held items as resend-inbound-webhook records them after a partial save into
// the Space: each keeps the request key the import saves it under, and the one
// the earlier attempt saved is recorded as saved, with that transaction.
const requestKey = (index) => `email-import:receipt-1:${userId}:${index}`;
const heldReceipt = (merchant, amount, index, saved) => ({
  candidate: { type: "expense", amount, currency: "EUR", date: "2026-10-04", category: "groceries", merchant,
    heldForDestination: true },
  evidence_text: "", issues: [], save_idempotency_key: requestKey(index),
  ...(saved ? { save_status: "saved", save_result: { id: saved, duplicate: true, duplicateKind: "request" } } : {}),
});
const spaceRow = (id, index, extra = {}) => ({ id, user_id: userId, household_id: space, type: "expense",
  amount_cents: 1890, currency: "EUR", import_request_key: requestKey(index), ...extra });

test("regression: a partial save into a Space, then leaving it, then choosing Personal saves only the unsaved items, once", async () => {
  const savedInSpace = randomUUID();
  const state = database({
    items: [heldReceipt("Bäckerei Kraus", 18.9, 0, savedInSpace), heldReceipt("Lawson 渋谷", 7.2, 1), heldReceipt("Café Lumière", 4.5, 2)],
    importContext: { householdId: space, isPortfolio: false },
    spaces: [{ id: space, name: "Piso compartido" }],
    expenses: [spaceRow(savedInSpace, 0)],
  });
  const submit = await submitter(state);
  const everyItem = () => ({ decisions: state.tables.email_import_review_items.map(({ id }) => ({ itemId: id, optionIds: [] })) });

  const asked = await submit(everyItem());
  assert.equal(asked.body.actionRequired, "choose_destination");
  assert.deepEqual(asked.body.items.map(({ saveStatus, transactionId }) => [saveStatus, transactionId]),
    [["saved", savedInSpace], ["pending", null], ["pending", null]], "the saved item is shown as saved, not offered again");

  for (let attempt = 0; attempt < 2; attempt++) { // a repeated submission changes nothing
    const reply = await submit({ ...everyItem(), destinationId: "personal" });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    assert.equal(reply.body.status, "completed");
    const rows = state.tables.expenses;
    assert.deepEqual(rows.map(({ id, household_id, import_request_key, amount_cents }) =>
      [id === savedInSpace ? "space row" : "new", household_id, import_request_key, amount_cents]), [
      ["space row", space, requestKey(0), 1890],
      ["new", null, requestKey(1), 720],
      ["new", null, requestKey(2), 450],
    ], "no second row for the saved item; each unsaved item saved once, to Personal");
    assert.deepEqual(reply.body.items.map(({ saveStatus, transactionId }) => [saveStatus, transactionId]),
      [["saved", savedInSpace], ["saved", rows[1].id], ["saved", rows[2].id]]);
  }
});

test("a held item whose earlier save was not recorded replays that transaction and never stores a second row", async () => {
  const live = randomUUID();
  const deleted = randomUUID();
  const state = database({
    items: [heldReceipt("Bäckerei Kraus", 18.9, 0), heldReceipt("Lawson 渋谷", 7.2, 1)],
    importContext: { householdId: space, isPortfolio: false },
    expenses: [spaceRow(live, 0), spaceRow(deleted, 1, { deleted_at: new Date().toISOString() })],
  });
  const submit = await submitter(state);
  const reply = await submit({
    decisions: state.tables.email_import_review_items.map(({ id }) => ({ itemId: id, optionIds: [] })),
    destinationId: "personal",
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.items.map(({ saveStatus, transactionId }) => [saveStatus, transactionId ?? null]),
    [["saved", live], ["saved", deleted]],
    "both keys are already saved; the row the user deleted is neither saved again nor restored");
  assert.deepEqual(state.tables.expenses.map(({ id }) => id), [live, deleted]);
});

test("a full review of 100 items, each asking all four questions, fits the 16 KB request and saves", async () => {
  const amount = 123456789012.25;
  const question = (index, field, values) =>
    ({ field, choices: values.map((value) => ({ id: `issue:${index}:${value}`, value })) });
  const items = Array.from({ length: 100 }, () => ({
    candidate: { category: "groceries" },
    evidence_text: `Total ${amount} EUR 2026-10-04`,
    issues: [
      question(0, "amount", [amount, 1.5]),
      question(1, "currency", ["EUR", "USD"]),
      question(2, "type", ["expense", "income"]),
      question(3, "date", ["2026-10-04", "2026-10-05"]),
    ],
  }));
  const state = database({ items });
  const submit = await submitter(state);
  const body = { decisions: state.tables.email_import_review_items.map(({ id, issues }) =>
    ({ itemId: id, optionIds: issues.map(({ choices }) => choices[0].id) })) };
  const bytes = Buffer.byteLength(JSON.stringify({ reviewId: state.review.id, token: state.token, version: 1,
    destinationId: randomUUID(), ...body }));
  assert.ok(bytes < 16 * 1024, `${bytes} bytes`);
  const reply = await submit(body);
  assert.equal(reply.status, 200, JSON.stringify(reply.body).slice(0, 300));
  assert.equal(reply.body.status, "completed");
  assert.equal(state.tables.expenses.length, 100);
});

test("an expired review or the wrong token saves nothing", async () => {
  const state = database({ items: [bakery] });
  const submit = await submitter(state);
  const body = decide(state.tables, [["issue:0:EUR"]]);
  assert.deepEqual((await submit({ ...body, token: randomBytes(32).toString("base64url") })).body, { status: "invalid" });
  state.tables.email_import_reviews[0].expires_at = new Date(Date.now() - 1000).toISOString();
  assert.deepEqual((await submit(body)).body, { status: "invalid" });
  assert.deepEqual(state.tables.expenses, []);
});

test("without the secret of the email, a review saves for its signed-in owner and for nobody else", async () => {
  const state = database({
    items: [bakery], sessions: { owner: userId, other: randomUUID() }, crashOnSavedStatus: true,
  });
  const submit = await submitter(state);
  const answers = { ...decide(state.tables, [["issue:0:EUR"]]), token: undefined };
  const refused = async (...args) => {
    const { status, body } = await submit(...args);
    assert.deepEqual(body, { status: "invalid" });
    return status;
  };
  assert.equal(await refused(answers), 401, "not signed in");
  assert.equal(await refused(answers, "ended"), 401, "a session that has ended");
  assert.equal(await refused(answers, "other"), 404, "somebody else's review");
  // A secret decides on its own, also for the owner.
  const wrong = { ...answers, token: randomBytes(32).toString("base64url") };
  assert.equal(await refused(wrong, "owner"), 404);
  assert.deepEqual(state.tables.expenses, []);

  // Interrupted after the save: the owner can finish it, and it is saved once.
  assert.equal((await submit(answers, "owner")).status, 503);
  const reply = await submit(answers, "owner");
  assert.deepEqual([reply.status, reply.body.status], [200, "completed"]);
  assert.equal(state.tables.expenses.length, 1);
});

// Error reporting: a server failure is reported once, with its cause, and
// leaves the review retryable; it never finalizes or hides the review.
async function reportingSubmitter(state) {
  const reports = [];
  const loaded = await loadModule("email-import-review-submit/index.ts", {
    env: {
      SUPABASE_URL: "https://example.invalid",
      SUPABASE_SERVICE_ROLE_KEY: "service-role",
      SECRET_SUPABASE_SERVICE_ROLE_API_KEY: INTERNAL_KEY,
    },
    stubs: {
      "https://deno.land/std@0.224.0/http/server.ts": { serve: (fn) => { reportingHandler = fn; } },
      [SUPABASE_JS]: { createClient: state.db.createClient },
      "https://esm.sh/@supabase/supabase-js@2.49.4": { createClient: state.db.createClient },
      "https://deno.land/std@0.224.0/encoding/base64.ts": {},
      "https://esm.sh/franc@6": {},
      "https://esm.sh/pdf-lib@1.17.1?target=deno": {},
      "https://esm.sh/pdfjs-dist@4.10.38/legacy/build/pdf.mjs?no-dts": {},
      "https://esm.sh/xlsx@0.18.5?no-dts": {},
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async (report) => { reports.push(report); return true; } },
    },
  });
  const handler = reportingHandler;
  assert.ok(loaded && handler);
  const submit = async (body) => {
    const response = await handler(new Request("https://example.invalid/email-import-review-submit", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reviewId: state.review.id, token: state.token, version: 1, ...body }),
    }));
    return { status: response.status, body: await response.json() };
  };
  return { submit, reports };
}
let reportingHandler;
const ownReports = (reports) => reports.filter((report) => report.functionName === "email-import-review-submit");

test("an unreadable item list after the save keeps the review retryable instead of calling it complete", async () => {
  let failures = 1;
  const state = database({
    items: [bakery],
    failRead: (request) => request.name === "email_import_review_items" &&
      request.columns === "id, save_status" && failures-- > 0,
  });
  const { submit, reports } = await reportingSubmitter(state);
  const body = decide(state.tables, [["issue:0:EUR"]]);

  const interrupted = await submit(body);
  assert.deepEqual([interrupted.status, interrupted.body], [503, { status: "retryable_failure" }]);
  assert.equal(state.tables.email_import_reviews[0].status, "pending", "the review is not finalized");
  assert.equal(state.tables.email_import_events[0].status, "awaiting_review");
  const [report, ...others] = ownReports(reports);
  assert.deepEqual(others, [], "reported once");
  assert.deepEqual([report.code, report.phase, report.persistence, report.userId],
    ["EMAIL_IMPORT_REVIEW_SUBMIT_FAILED", "after_claim", "unknown", userId]);
  assert.equal(JSON.stringify(report.context).includes("Panadería"), false, "no imported content");

  const retried = await submit(body);
  assert.equal(retried.body.status, "completed", JSON.stringify(retried.body));
  assert.equal(state.tables.expenses.length, 1, "the retry stores nothing twice");
  assert.equal(ownReports(reports).length, 1, "a successful retry adds no report");
});

test("a failed claim is a retryable failure, not a submission in progress", async () => {
  const state = database({
    items: [bakery],
    failRead: (request) => request.kind === "rpc" && request.name === "claim_email_import_review",
  });
  const { submit, reports } = await reportingSubmitter(state);
  const reply = await submit(decide(state.tables, [["issue:0:EUR"]]));
  assert.deepEqual([reply.status, reply.body], [503, { status: "retryable_failure" }]);
  assert.deepEqual(state.tables.expenses, []);
  assert.deepEqual(ownReports(reports).map(({ code, phase, persistence }) => [code, phase, persistence]),
    [["EMAIL_IMPORT_REVIEW_SUBMIT_FAILED", "before_claim", "not_persisted"]]);
});

test("refusals are answered without an error report", async () => {
  const state = database({ items: [bakery] });
  const { submit, reports } = await reportingSubmitter(state);
  assert.equal((await submit({ ...decide(state.tables, [["issue:0:EUR"]]), version: 2 })).status, 409);
  assert.equal((await submit(decide(state.tables, [["issue:0:USD"]]))).status, 400);
  assert.deepEqual(ownReports(reports), []);
});
