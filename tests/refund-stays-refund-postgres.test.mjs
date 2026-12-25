// A refund keeps being a refund when its category changes (owner decision 3 of
// 2026-12-24). A bank refund is stored as an income-type row that lowers
// spending (class refund_or_reversal, multiplier -1). update-expense read a
// category change as "the user says what this is": for an income-type row it
// wrote the class "income", so the refund stopped lowering spending and
// counted as income instead. The real update-expense handler makes the write;
// the real schema (whole migration chain, in-process) shows what it counts as.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createUser, fullSchema, newId } from "./full-schema-postgres.mjs";
import { loadModule, scriptedSupabase } from "./verify-harness.mjs";

const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const COUNTING = `analytics_class as class, analytics_spending_multiplier::int as multiplier,
  analytics_counts_toward_income as income, classification_source as source, category`;

/** A posted bank credit of 40.00 from a shop, and a card payment, as the import stores them. */
async function bankRows(db, user) {
  const [connection, account] = [newId(), newId()];
  await db.query("insert into public.bank_connections(id, user_id, plaid_item_id) values ($1, $2, $3)", [connection, user, `item-${connection}`]);
  await db.query(`insert into public.bank_accounts(id, user_id, bank_connection_id, plaid_account_id, name, type, currency)
    values ($1, $2, $3, $4, 'Card', 'credit', 'EUR')`, [account, user, connection, `account-${account}`]);
  const stored = {};
  for (const [name, type, amount] of [["refund", "income", -40], ["purchase", "expense", 100]]) {
    const id = newId();
    const payload = { transaction_id: `plaid-${id}`, account_id: `account-${account}`, amount, pending: false,
      pending_transaction_id: null, transaction_code: null, counterparty_types: [], counterparties: [],
      personal_finance_category: { primary: "GENERAL_MERCHANDISE", detailed: "GENERAL_MERCHANDISE_CLOTHING_AND_ACCESSORIES",
        confidence_level: "VERY_HIGH" } };
    const fields = { amount_cents: Math.abs(amount) * 100, currency: "EUR", date: "2026-11-10", type, category: "shopping",
      raw_provider_payload: payload, bank_account_id: account };
    await db.query(`insert into public.expenses(id, user_id, bank_account_id, provider, provider_transaction_id, date,
        amount_cents, currency, type, category, raw_text, raw_provider_payload, provider_fields)
      values ($1, $2, $3, 'plaid', $4, '2026-11-10', $5, 'EUR', $6, 'shopping', 'Shoe shop', $7, $8)`,
    [id, user, account, payload.transaction_id, Math.abs(amount) * 100, type, payload, fields]);
    [stored[name]] = await rows(db, "select * from public.expenses where id = $1", [id]);
  }
  return stored;
}

/** What the real update-expense handler writes for this edit of `stored`. */
async function editWrite(stored, updates) {
  const row = JSON.parse(JSON.stringify(stored));
  const db = scriptedSupabase((request) => {
    if (request.kind === "auth") return { data: { user: { id: row.user_id } }, error: null };
    if (request.name === "expenses" && request.operation === "select") return { data: row, error: null };
    if (request.name === "expenses") return { data: { ...row, ...request.value }, error: null };
    return { data: request.single ? null : [], error: null };
  });
  const fn = await loadModule("update-expense/index.ts", {
    env: { SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "test-key",
      SUPABASE_ANON_KEY: "anon-key", INTERNAL_SERVICE_SECRET: "test-internal-key" },
    stubs: { "https://esm.sh/@supabase/supabase-js@2.39.7": { createClient: db.createClient },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} } },
  });
  const reply = await fn.send({ expenseId: row.id, userId: row.user_id, updates }, { Authorization: "Bearer user-token" });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  return JSON.parse(JSON.stringify(db.requests.find(({ name, operation }) => name === "expenses" && operation === "update").value));
}

/** Applies the handler's write to the stored row; answers what the row counts as afterwards. */
async function afterEdit(db, stored, updates) {
  const write = await editWrite(stored, updates);
  const { category, analytics_class, classification_source, user_overrides } = write;
  await db.query(`update public.expenses set category = $2, analytics_class = $3, classification_source = $4,
    user_overrides = $5 where id = $1`, [stored.id, category, analytics_class, classification_source, user_overrides]);
  return (await rows(db, `select ${COUNTING} from public.expenses where id = $1`, [stored.id]))[0];
}

test("a refund whose category is changed still lowers spending and is not income", async (t) => {
  const db = await fullSchema(t);
  const { refund, purchase } = await bankRows(db, await createUser(db));
  assert.deepEqual([refund.analytics_class, refund.analytics_spending_multiplier, refund.analytics_counts_toward_income],
    ["refund_or_reversal", -1, false], "the import stores the credit as a refund");

  assert.deepEqual(await afterEdit(db, refund, { category: "clothing" }),
    { class: "refund_or_reversal", multiplier: -1, income: false, source: "user_override", category: "clothing" });
  // Unchanged: a purchase in another category is spending.
  assert.deepEqual(await afterEdit(db, purchase, { category: "clothing" }),
    { class: "consumer_spend", multiplier: 1, income: false, source: "user_override", category: "clothing" });
});

test("the categories that say what a bank row is still do: a refund filed under transfers is a transfer", async (t) => {
  const db = await fullSchema(t);
  const { refund } = await bankRows(db, await createUser(db));
  assert.deepEqual(await afterEdit(db, refund, { category: "transfers" }),
    { class: "transfer_in", multiplier: 0, income: false, source: "user_override", category: "transfers" });
});
