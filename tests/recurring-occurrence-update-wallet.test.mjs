// Desktop's "No wallet" on a recorded recurring payment sends
// `"accountId": null`; update-recurring-occurrence passed that on as a null
// p_account_id, which the RPC reads as "keep the current wallet", so the
// payment stayed in its wallet. An explicit null now asks the RPC to clear the
// wallet; an omitted accountId (released mobile builds) still keeps it. These
// run the real handler against a scripted database.
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const USER = "11111111-1111-4111-8111-111111111111";
const SERIES = "66666666-6666-4666-8666-666666666666";
const WALLET = "44444444-4444-4444-8444-444444444444";
const env = {
  SUPABASE_URL: "https://example.invalid",
  SUPABASE_SERVICE_ROLE_KEY: "test-key",
  INTERNAL_SERVICE_SECRET: "test-internal-key",
};
const plain = (value) => JSON.parse(JSON.stringify(value));

async function update(fields) {
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
    if (request.kind === "rpc") return { data: { locked: false }, error: null };
    throw new Error(`Unexpected request ${request.kind} ${request.name}`);
  });
  const fn = await loadModule("update-recurring-occurrence/index.ts", {
    env,
    stubs: { "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient } },
  });
  const result = await fn.send({
    userId: USER,
    recurringId: SERIES,
    scheduledOccurrenceDate: "2026-01-15",
    description: "",
    ...fields,
  }, { Authorization: "Bearer user-token" });
  const args = db.requests.filter((request) => request.kind === "rpc").map((request) => plain(request.args));
  return { ...result, args };
}

test("desktop's No wallet (an explicit null accountId) clears the wallet", async () => {
  // buildRecurringOccurrenceUpdateBody with accountId: null.
  const result = await update({ merchant: null, paidDate: "2026-01-15", amount: 100, accountId: null, updateFutureAmount: false });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.args.length, 1);
  assert.equal(result.args[0].p_account_id, null);
  assert.equal(result.args[0].p_clear_account, true);
});

test("a body without accountId keeps the wallet, as released mobile builds send it", async () => {
  // RecurringOccurrenceUpdateCommand.toRequestBody with no wallet id.
  const result = await update({ merchant: "Landlord", paidDate: "2026-01-15", amount: 100, updateFutureAmount: false });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.args[0].p_account_id, null);
  assert.equal("p_clear_account" in result.args[0], false);
});

test("a wallet id assigns that wallet", async () => {
  const result = await update({ paidDate: "2026-01-15", amount: 100, accountId: WALLET });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.args[0].p_account_id, WALLET);
  assert.equal("p_clear_account" in result.args[0], false);
});

test("an empty or malformed wallet id is still refused", async () => {
  for (const accountId of ["", "not-a-uuid"]) {
    const result = await update({ paidDate: "2026-01-15", amount: 100, accountId });
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(result.args.length, 0);
  }
});
