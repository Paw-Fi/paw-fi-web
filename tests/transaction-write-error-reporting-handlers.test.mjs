// Transaction write handlers, run as real Edge Function source against a
// scripted database: a failed database read is a retryable server failure
// that is reported, never a final refusal that makes an outbox drop the
// write, and a recurring-series guard refusal is a final, counted refusal.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createScriptedClient,
  loadHandler,
  sessionHeaders,
} from "./security-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "55555555-5555-4555-8555-555555555555";
const SPACE = "66666666-6666-4666-8666-666666666666";
const TOKEN = "user-token";
const EXPENSE = "33333333-3333-4333-8333-333333333333";
const TIMEOUT = { code: "57014", message: "canceling statement due to statement timeout" };

function reportStubs(reports) {
  return {
    "shared/edge-error-alert.ts": {
      reportEdgeFunctionError: async (input) => {
        reports.push(input);
        return true;
      },
      reportEdgeFunctionErrorInBackground: (input) => {
        reports.push(input);
      },
    },
  };
}

async function deleteExpense(respond) {
  const reports = [];
  const client = createScriptedClient({ sessions: { [TOKEN]: USER }, respond });
  const { send } = await loadHandler("delete-expense/index.ts", {
    client,
    stubs: reportStubs(reports),
  });
  const response = await send({ expenseId: EXPENSE }, sessionHeaders(TOKEN));
  return { response, reports, client };
}

test("delete: a failed expense read is a reported 500, not a final 404", async () => {
  const { response, reports, client } = await deleteExpense((q) =>
    q.table === "expenses" ? { data: null, error: TIMEOUT } : undefined
  );
  assert.equal(response.status, 500);
  assert.equal(response.body.code, "SERVER_ERROR");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].code, "EXPENSE_READ_FAILED");
  assert.equal(reports[0].retryable, true);
  assert.ok(!client.queries.some((q) => q.operation === "update"));
});

test("delete: a failed Space membership read is a reported 500, not a final 403", async () => {
  const { response, reports, client } = await deleteExpense((q) => {
    if (q.table === "expenses" && q.operation === "select") {
      return {
        data: [{
          id: EXPENSE, user_id: OTHER, household_id: SPACE, contact_id: null,
          privacy_scope: "full", deleted_at: null,
        }],
        error: null,
      };
    }
    if (q.table === "households") return { data: [], error: null };
    if (q.table === "household_members") return { data: null, error: TIMEOUT };
    return undefined;
  });
  assert.equal(response.status, 500);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].code, "HOUSEHOLD_MEMBERSHIP_READ_FAILED");
  assert.ok(!client.queries.some((q) => q.operation === "update"));
});

async function bulkUpdateFailing(error, { updates = { amount_cents: 1200 }, respond } = {}) {
  const reports = [];
  const client = createScriptedClient({
    sessions: { [TOKEN]: USER },
    rpc: () => ({ data: null, error }),
    respond,
  });
  const { send } = await loadHandler("update-transactions-batch/index.ts", {
    client,
    stubs: reportStubs(reports),
  });
  const response = await send(
    { transactionIds: [EXPENSE], updates },
    sessionHeaders(TOKEN),
  );
  return { response, reports };
}

test("bulk update: a series-guard refusal is a final 400 with the guard's reason", async () => {
  const { response, reports } = await bulkUpdateFailing({
    code: "P0001",
    message: "OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED",
  });
  assert.equal(response.status, 400);
  assert.equal(response.body.code, "REJECTED");
  assert.equal(response.body.reason, "OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED");
  assert.notEqual(response.body.error, "OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED");
  assert.equal(reports.length, 1);
  assert.equal(reports[0].severity, "expected");
});

test("bulk update: an unclassified database failure is reported with its code", async () => {
  const { response, reports } = await bulkUpdateFailing({
    code: "XX000",
    message: "internal error",
  });
  assert.equal(response.status, 500);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].code, "BULK_UPDATE_FAILED");
  assert.equal(reports[0].context.databaseCode, "XX000");
});

test("bulk update: a refused wallet is a final 400, never a 409 the apps retry; the reason only for the user's own", async () => {
  const wallet = "00000000-0000-4000-8000-0000000000aa";
  const refuse = async (message, stored, member = false) => {
    const { response, reports } = await bulkUpdateFailing({ code: "23503", message }, {
      updates: { account_id: wallet },
      respond: (q) => q.table === "accounts" ? { data: stored, error: null }
        : q.table === "household_members" ? { data: member ? { id: "m" } : null, error: null } : undefined,
    });
    assert.equal(reports.length, 0);
    return [response.status, response.body.code, response.body.reason, response.body.error];
  };
  const archived = "Expense account is not available";
  const own = { id: wallet, user_id: USER, household_id: null, is_archived: true };
  const inSpace = { ...own, user_id: OTHER, household_id: SPACE };
  for (const known of [await refuse(archived, own), await refuse(archived, inSpace, true)]) {
    assert.deepEqual(known.slice(0, 3), [400, "VALIDATION_ERROR", "WALLET_UNAVAILABLE"]);
  }
  // Someone else's wallet: archived, gone and active look the same.
  const hidden = [await refuse(archived, { ...own, user_id: OTHER }), await refuse(archived, inSpace), await refuse(archived, null),
    await refuse("Expense account is outside the personal scope", { ...own, user_id: OTHER, is_archived: false }),
    await refuse("Expense currency EUR does not match wallet currency USD", { ...own, user_id: OTHER, is_archived: false })];
  for (const answer of hidden) assert.deepEqual(answer, [400, "VALIDATION_ERROR", undefined, hidden[0][3]]);
  const other = await bulkUpdateFailing({ code: "23503", message: "another foreign key" });
  assert.deepEqual([other.response.status, other.response.body.code], [409, "CONFLICT"]);
});
