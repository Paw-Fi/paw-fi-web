// save-transactions-batch, with the real Edge Function source: a Shared-Space
// transaction whose privacy_scope is not 'full' is never described in the
// Space's notification rows, not even as part of a count. (The same rule as
// save-income and the other writers, shared/transaction-privacy.ts.)
// Expenses saved here always take the column default ('full'); only incomes
// carry a privacy scope from the request.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  describeTrip,
  filterValue,
  loadModule,
  scriptedSupabase,
  settle,
  SUPABASE_JS,
} from "./verify-harness.mjs";

const SPACE = "00000000-0000-4000-8000-000000000100";
const OWNER = "00000000-0000-4000-8000-000000000001";
const MEMBER = "00000000-0000-4000-8000-000000000002";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  SUPABASE_ANON_KEY: "anon-key",
  INTERNAL_SERVICE_SECRET: "privacy-internal-key",
};
const plain = (value) => JSON.parse(JSON.stringify(value));

async function saveBatch(transactions, options = {}, headers = { Authorization: "Bearer session" }) {
  let next = 500;
  const stored = (row) => ({
    privacy_scope: "full", // the column default
    ...row,
    id: row.id ?? `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`,
  });
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: OWNER } }, error: null };
    if (request.kind === "rpc" && request.name === "households_create_transaction_with_split_v1")
      return { data: { expense: stored(request.args.p_expense) }, error: null };
    if (request.kind === "rpc") return { data: null, error: null };
    if (request.name === "users") return { data: { full_name: "Ana" }, error: null };
    if (request.name === "user_contacts" && request.operation === "select")
      return { data: { id: "contact-1", user_id: OWNER, preferred_currency: "EUR" }, error: null };
    if (request.name === "household_members" && request.operation === "select")
      return filterValue(request, "user_id")
        ? { data: { id: "membership" }, error: null }
        : { data: [{ user_id: OWNER }, { user_id: MEMBER }], error: null };
    if (request.name === "expenses" && request.operation === "insert") {
      const row = stored(request.value);
      return { data: request.single ? row : [row], error: null };
    }
    if (request.operation === "select")
      return { data: request.single ? null : [], error: null, count: 0 };
    return { data: request.single ? { id: "row" } : [], error: null };
  });
  const f = await loadModule("save-transactions-batch/index.ts", {
    stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
    env,
  });
  const result = await f.exports.saveTransactionsBatchInternal(
    new Request("https://example.invalid/save-transactions-batch", { method: "POST", headers }),
    { householdId: SPACE, transactions, ...options },
  );
  await settle();
  const saved = plain(result.data ?? []);
  return {
    result,
    saved,
    idOf: (description) => saved.find((row) => row.raw_text === description)?.id,
    /** Every member notification the save wrote, RPC or row insert. */
    notifications: db.requests
      .filter((request) => ["rpc notify_household_members_expense", "insert notification_events"]
        .includes(describeTrip(request)))
      .map((request) => ({ trip: describeTrip(request), args: plain(request.args ?? null),
        rows: plain(request.value ?? null) })),
  };
}

const income = (description, privacyScope, amount = 1000) => ({
  type: "income", amount, currency: "EUR", date: "2026-12-01", category: "salary",
  description, merchant: "Employer", ...(privacyScope ? { privacyScope } : {}),
});
const expense = (description, amount = 12) => ({
  type: "expense", amount, currency: "EUR", date: "2026-12-01", category: "groceries",
  description, merchant: "Market",
});

test("a restricted income writes no member notification", async () => {
  for (const privacyScope of ["private", "balances_only"]) {
    const f = await saveBatch([income("Therapy refund", privacyScope)]);
    assert.equal(f.result.success, true, JSON.stringify(f.result));
    assert.equal(f.saved[0].privacy_scope, privacyScope);
    assert.deepEqual(f.notifications, [], privacyScope);
  }
});

test("a restricted income is neither described nor counted next to a 'full' one", async () => {
  const f = await saveBatch([income("Bonus", "private", 5000), income("Salary", "full")]);
  assert.equal(f.result.success, true, JSON.stringify(f.result));
  // Only the 'full' income is announced, as a single transaction.
  assert.equal(f.notifications.length, 1, JSON.stringify(f.notifications));
  const [notification] = f.notifications;
  assert.equal(notification.trip, "rpc notify_household_members_expense");
  assert.equal(notification.args.p_expense_id, f.idOf("Salary"));
  assert.equal(notification.args.p_event_type, "income_added");
  assert.equal(notification.args.p_expense_data.amount_cents, 100000);
  assert.ok(!JSON.stringify(f.notifications).includes("Bonus"));
});

test("'full' transactions are announced as before", async () => {
  // Two 'full' incomes: one count row per other member.
  const incomes = await saveBatch([income("Salary", "full"), income("Rent share")]);
  assert.equal(incomes.notifications.length, 1);
  assert.equal(incomes.notifications[0].trip, "insert notification_events");
  assert.deepEqual(incomes.notifications[0].rows.map((row) => [row.user_id, row.event_type,
    row.payload.batch_count]), [[MEMBER, "income_added", 2]]);

  // Expenses always save as 'full' here and keep their notification.
  const expenses = await saveBatch([expense("Weekly groceries"), expense("Bread", 3)]);
  assert.equal(expenses.notifications.length, 1);
  assert.equal(expenses.notifications[0].trip, "insert notification_events");
  assert.deepEqual(expenses.notifications[0].rows.map((row) => [row.user_id, row.event_type,
    row.payload.batch_count]), [[MEMBER, "expense_added", 2]]);
});

test("members are told which transactions were added, but of an imported file only how many", async () => {
  // An imported file has no merchants: its text can hold account and card numbers.
  const file = { manualImportMode: true };
  // An email goes through the same mode, but its transactions were read by a model.
  const email = [{ manualImportMode: true, userId: OWNER }, { "X-Moneko-Internal-Key": env.INTERNAL_SERVICE_SECRET }];
  for (const [make, type] of [[expense, "expense_added"], [income, "income_added"]]) {
    const added = [make("One"), make("Two"), make("Three"), make("Four")];
    const manual = await saveBatch(added);
    const mailed = await saveBatch(added, ...email);
    const imported = await saveBatch(added, file);
    for (const f of [manual, mailed, imported]) {
      assert.equal(f.notifications.length, 1);
      const [{ event_type, payload }] = f.notifications[0].rows;
      assert.deepEqual([event_type, payload.batch_count], [type, 4]);
    }
    for (const f of [manual, mailed])
      assert.deepEqual(f.notifications[0].rows[0].payload.expense_ids, f.saved.slice(0, 3).map(({ id }) => id));
    assert.doesNotMatch(JSON.stringify(imported.notifications), /expense_ids|One|Market|Employer/);

    // One of them opens itself, so its id is there: it is marked instead.
    const isImport = async (...options) => {
      const [{ args, rows }] = (await saveBatch([make("One")], ...options)).notifications;
      const { expense_id, expense_data } = rows?.[0].payload ?? { expense_id: args.p_expense_id, expense_data: args.p_expense_data };
      assert.ok(expense_id);
      return expense_data.is_import;
    };
    assert.deepEqual([await isImport(), await isImport(...email), await isImport(file)], [false, false, true]);
  }
});
