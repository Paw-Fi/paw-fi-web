// A bank row keeps counting when the bank is disconnected (20261226010000), and
// rows that lost their classification before are repaired (20261226010100).
// The table, classifier and triggers are the production ones.
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const read = (name) => readFile(migrationFixtureURL(name), "utf8");
const baseline = await read("20261205000000_production_schema_baseline.sql");
const revisions = await read("20261212130000_mobile_sync_revisions.sql");
const FIX = await read("20261226010000_bank_spending_survives_disconnect.sql");
const REPAIR = await read(
  "20261226010100_repair_disconnected_bank_spending.sql",
);

function statement(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `missing: ${start}`);
  return source.slice(from, source.indexOf(end, from) + end.length);
}
const productionFunction = (name, tag = "$$") =>
  statement(baseline, `CREATE FUNCTION public.${name}(`, `\n${tag};`);
const productionTrigger = (name) =>
  statement(baseline, `CREATE TRIGGER ${name} `, ";\n");

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const user = uuid(1);
const card = uuid(10);
const card2 = uuid(11);
const loan = uuid(12);

async function database(t, { fixed = true } = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
    create type public.transaction_type as enum ('expense', 'income');
    create type public.privacy_scope as enum ('private', 'balances_only', 'full');
    create type public.transaction_owner as enum ('me', 'partner', 'shared');
    create table public.bank_accounts(id uuid primary key, user_id uuid, type text);
    create table public.recurring_occurrences(
      recurring_id uuid, actual_transaction_id uuid, status text);
    ${statement(baseline, "CREATE TABLE public.expenses (", "\n);")}
    alter table public.expenses add primary key (id);
    alter table public.expenses add foreign key (bank_account_id)
      references public.bank_accounts(id) on delete set null;
    alter table public.expenses add column sync_revision bigint not null default 0;
    ${statement(revisions, "create or replace function public.mobile_sync_stamp_revision()", "\n$$;")}
    create trigger mobile_sync_stamp_revision before insert or update on public.expenses
      for each row execute function public.mobile_sync_stamp_revision();
    ${productionFunction("classify_plaid_transaction_v1")}
    ${productionFunction("set_expense_analytics_classification_v1", "$_$")}
    ${productionFunction("apply_correlated_plaid_classification_v1", "$_$")}
    ${productionFunction("set_expense_classification_review_v1")}
    ${productionFunction("persist_expense_classification_override_v1")}
    ${productionFunction("finalize_posted_user_override_v1")}
    ${productionTrigger("finalize_posted_user_override_v1")}
    ${productionTrigger("set_expense_analytics_classification_v1")}
    ${productionTrigger("z_set_expense_classification_review_v1")}
    ${productionTrigger("zy_apply_correlated_plaid_classification_v1")}
    ${productionTrigger("zz_persist_expense_classification_override_v1")}
    insert into public.bank_accounts values
      ('${card}', '${user}', 'credit'), ('${card2}', '${user}', 'depository'), ('${loan}', '${user}', 'loan');
  `);
  if (fixed) await db.exec(FIX);
  return db;
}

let nextId = 100;
/** Stores one row the way the import does: the payload, and a copy of it in provider_fields. */
async function importRow(
  db,
  {
    amount = 1250,
    type = "expense",
    category = "FOOD_AND_DRINK",
    detailed = `${category}_OTHER`,
    confidence = "VERY_HIGH",
    counterparties = [],
    code = null,
    pending = false,
    bank = card,
    date = "2026-11-10",
    importedAt = "2026-11-11T08:00:00Z",
  } = {},
) {
  const id = uuid(nextId++);
  const payload = {
    transaction_id: `plaid-${id}`,
    account_id: "plaid-account",
    amount: (type === "income" ? -amount : amount) / 100,
    pending,
    pending_transaction_id: null,
    transaction_code: code,
    personal_finance_category: category && {
      primary: category,
      detailed,
      confidence_level: confidence,
    },
    counterparty_types: counterparties,
    counterparties: counterparties.map((value) => ({ type: value })),
    merchant_enrichment: null,
  };
  const fields = {
    amount_cents: amount,
    currency: "EUR",
    date,
    type,
    raw_provider_payload: payload,
    bank_account_id: bank,
  };
  await db.query(
    `insert into public.expenses(id, user_id, bank_account_id, provider, provider_transaction_id, date,
       amount_cents, currency, type, raw_provider_payload, provider_fields, created_at, updated_at)
     values ($1, $2, $3, 'plaid', $4, $5, $6, 'EUR', $7, $8, $9, $10, $10)`,
    [
      id,
      user,
      bank,
      payload.transaction_id,
      date,
      amount,
      type,
      payload,
      fields,
      importedAt,
    ],
  );
  return id;
}

const state = async (db, id) =>
  (
    await db.query(
      `select analytics_class as class, analytics_spending_multiplier::int as counts,
     analytics_counts_toward_income as income, analytics_is_final as final, provider_pending as pending,
     classification_source as source, provider_pfc_primary as category, classification_review_state as review
   from public.expenses where id = $1`,
      [id],
    )
  ).rows[0];
const spent = async (db) =>
  (
    await db.query(
      `select coalesce(sum(amount_cents * analytics_spending_multiplier), 0)::int as cents
   from public.expenses where deleted_at is null`,
    )
  ).rows[0].cents;
const snapshot = async (db) =>
  (
    await db.query(
      "select to_jsonb(e) as row from public.expenses e order by id",
    )
  ).rows;

/** cleanupRemovedPlaidConnection (shared/plaid-remove.ts): clear the rows, then delete the account. */
async function disconnect(db, bank = card) {
  await db.exec(`
    update public.expenses set bank_account_id = null, raw_provider_payload = null, updated_at = now()
      where provider = 'plaid' and bank_account_id = '${bank}';
    delete from public.bank_accounts where id = '${bank}';`);
}

const kinds = {
  purchase: {},
  refund: { type: "income", amount: 300 },
  salary: { type: "income", category: "INCOME", amount: 300000 },
  transfer: {
    category: "TRANSFER_OUT",
    detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER",
    amount: 7000,
  },
  unsureTransfer: {
    category: "TRANSFER_OUT",
    detailed: "TRANSFER_OUT_ACCOUNT_TRANSFER",
    confidence: "LOW",
    amount: 7100,
  },
  loanPayment: { category: "LOAN_PAYMENTS", amount: 40000 },
  fee: { code: "bank charge", category: "BANK_FEES", amount: 250 },
  unsureShop: { confidence: "LOW", counterparties: ["merchant"], amount: 900 },
  unsure: { confidence: "LOW", amount: 800 },
  paymentApp: { counterparties: ["payment_app"], amount: 700 },
  uncategorised: { category: null, amount: 600 },
};
async function importAll(db) {
  const ids = {};
  for (const [name, row] of Object.entries(kinds))
    ids[name] = await importRow(db, row);
  return ids;
}
const states = async (db, ids) =>
  Object.fromEntries(
    await Promise.all(
      Object.entries(ids).map(async ([name, id]) => [
        name,
        await state(db, id),
      ]),
    ),
  );

test("disconnecting a bank leaves every row's classification and the spending as they were", async (t) => {
  const db = await database(t);
  const ids = await importAll(db);
  const before = await states(db, ids);
  assert.equal(before.purchase.counts, 1);
  assert.equal(before.unsureShop.counts, 1);
  assert.equal(before.uncategorised.counts, 0);
  assert.equal(await spent(db), 1250 - 300 + 900);

  await disconnect(db);
  assert.deepEqual(await states(db, ids), before);

  // Later edits come without the bank's details too.
  await db.exec(
    "update public.expenses set amount_cents = amount_cents + 100, updated_at = now()",
  );
  assert.deepEqual(await states(db, ids), before);
});

test("clearing only the bank details, or only removing the account, changes nothing either", async (t) => {
  for (const change of [
    // The retention cleanup (plaid-maintenance).
    "update public.expenses set raw_provider_payload = null, updated_at = now() where provider = 'plaid'",
    `delete from public.bank_accounts where id = '${card}'`,
    // Merchant enrichment stored on a cleared row is not a bank payload.
    `update public.expenses set raw_provider_payload = '{"merchant_enrichment":{"name":"x"}}' where provider = 'plaid'`,
  ]) {
    const db = await database(t);
    const ids = await importAll(db);
    const before = await states(db, ids);
    await db.exec(change);
    assert.deepEqual(await states(db, ids), before, change);
  }
});

test("a row that never counted does not start to count", async (t) => {
  const db = await database(t);
  const pending = await importRow(db, { pending: true });
  const onLoan = await importRow(db, { bank: loan });
  await db.exec(`insert into public.expenses(id, user_id, provider, provider_transaction_id, date, amount_cents, type)
    values ('${uuid(90)}', '${user}', 'plaid', 'no-details', '2026-11-10', 500, 'expense')`);
  await disconnect(db);
  await disconnect(db, loan);
  await db.exec("update public.expenses set amount_cents = amount_cents + 1");
  assert.equal(await spent(db), 0);
  assert.equal((await state(db, pending)).pending, true);
  assert.equal((await state(db, onLoan)).class, "unknown");
  assert.equal((await state(db, uuid(90))).class, "unknown");
});

test("a pending charge confirmed as a recurring payment counts after the disconnect too", async (t) => {
  const db = await database(t);
  const pending = await importRow(db, { pending: true });
  await disconnect(db);
  await db.exec(`insert into public.recurring_occurrences values ('${uuid(80)}', '${pending}', 'confirmed');
    update public.expenses set parent_recurring_id = '${uuid(80)}', analytics_is_final = true where id = '${pending}'`);
  assert.equal(await spent(db), 1250);
});

test("the user's own classification wins, and going back to the bank's works without the bank", async (t) => {
  const db = await database(t);
  const mine = await importRow(db);
  const back = await importRow(db, {
    confidence: "LOW",
    counterparties: ["merchant"],
  });
  const override = (id, value) =>
    db.exec(`update public.expenses
    set analytics_class = '${value}', classification_source = 'user_override' where id = '${id}'`);
  await override(mine, "transfer_out");
  await override(back, "transfer_out");
  await disconnect(db);
  assert.equal((await state(db, mine)).class, "transfer_out");
  assert.equal(await spent(db), 0);
  // set_transaction_analytics_override_v1 with 'provider'.
  await db.exec(`update public.expenses set classification_source = 'plaid_pfc_v2',
    user_overrides = user_overrides - 'analytics_class' - 'classification_source' where id = '${back}'`);
  assert.equal((await state(db, back)).class, "consumer_spend");
  assert.equal(await spent(db), 1250);
});

test("a possible transfer that is released after the cleanup counts again", async (t) => {
  const db = await database(t);
  const id = await importRow(db);
  await db.exec(
    `update public.expenses set classification_source = 'plaid_possible_transfer' where id = '${id}'`,
  );
  await db.exec("update public.expenses set raw_provider_payload = null");
  assert.equal(await spent(db), 0);
  await db.exec(
    `update public.expenses set classification_source = 'plaid_pfc_v2' where id = '${id}'`,
  );
  assert.equal(await spent(db), 1250);
});

test("a bank update with new details still classifies the row again", async (t) => {
  const db = await database(t);
  const id = await importRow(db, { pending: true });
  await db.exec(`update public.expenses
    set raw_provider_payload = raw_provider_payload || '{"pending": false}' where id = '${id}'`);
  assert.equal(await spent(db), 1250);
  await db.exec(`update public.expenses set raw_provider_payload = raw_provider_payload ||
    '{"personal_finance_category":{"primary":"TRANSFER_OUT","detailed":"TRANSFER_OUT_ACCOUNT_TRANSFER","confidence_level":"HIGH"}}'
    where id = '${id}'`);
  assert.equal((await state(db, id)).class, "transfer_out");
  assert.equal(await spent(db), 0);
});

test("the repair gives lost rows the classification they had, once, and leaves the rest alone", async (t) => {
  const db = await database(t, { fixed: false });
  const ids = await importAll(db);
  const before = await states(db, ids);
  const total = await spent(db);
  const mine = await importRow(db, { amount: 9100 });
  await db.exec(`update public.expenses set analytics_class = 'transfer_out',
    classification_source = 'user_override' where id = '${mine}'`);
  const possible = await importRow(db, { amount: 9200 });
  await db.exec(
    `update public.expenses set classification_source = 'plaid_possible_transfer' where id = '${possible}'`,
  );
  const pending = await importRow(db, { amount: 9300, pending: true });
  const deleted = await importRow(db, { amount: 9400 });
  await db.exec(
    `update public.expenses set deleted_at = now() where id = '${deleted}'`,
  );
  const edited = await importRow(db, { amount: 9500, date: "2026-11-09" });
  await disconnect(db);
  // The user corrected the amount after the disconnect; it stays.
  await db.exec(
    `update public.expenses set amount_cents = 5000 where id = '${edited}'`,
  );
  const connected = await importRow(db, { bank: card2, amount: 9600 });
  assert.equal(await spent(db), 9600, "the fault this repairs");

  const untouched = [
    mine,
    possible,
    pending,
    deleted,
    connected,
    ids.uncategorised,
  ];
  const rowsOf = async (list) =>
    (
      await db.query(
        "select to_jsonb(e) as row from public.expenses e where id = any($1) order by id",
        [list],
      )
    ).rows;
  const keep = await rowsOf(untouched);
  const revision = (
    await db.query(
      "select max(sync_revision)::int as value from public.expenses",
    )
  ).rows[0].value;

  await db.exec(FIX);
  await db.exec(REPAIR);
  const after = await states(db, ids);
  assert.deepEqual(after, before);
  assert.equal(await spent(db), total + 5000 + 9600);
  assert.deepEqual(await rowsOf(untouched), keep);
  const repaired = (
    await db.query(
      `select bool_and(sync_revision > $1) as sent, bool_and(updated_at > '2026-12-01') as newer
    from public.expenses where id = any($2)`,
      [revision, [ids.purchase, ids.transfer, edited]],
    )
  ).rows[0];
  assert.deepEqual(
    repaired,
    { sent: true, newer: true },
    "devices receive the repaired rows",
  );

  const once = await snapshot(db);
  await db.exec(REPAIR);
  assert.deepEqual(await snapshot(db), once, "a second run changes nothing");
});

test("a payment imported again by a later link of the same account counts once", async (t) => {
  const db = await database(t, { fixed: false });
  const first = "2026-09-01T08:00:00Z";
  const second = "2026-10-01T08:00:00Z";
  const third = "2026-11-01T08:00:00Z";
  // Two equal payments on one day, imported by three links in a row.
  await importRow(db, { importedAt: first, date: "2026-08-20" });
  await importRow(db, { importedAt: first, date: "2026-08-20" });
  // Only the first link saw this one.
  await importRow(db, { importedAt: first, date: "2026-08-01", amount: 400 });
  // The other account of that link: the same day and amount, a different payment.
  await importRow(db, {
    importedAt: "2026-08-25T08:00:00Z",
    date: "2026-08-20",
    bank: card2,
  });
  await importRow(db, {
    importedAt: first,
    date: "2026-08-25",
    amount: 30,
    bank: card2,
  });
  await disconnect(db);
  await disconnect(db, card2);
  const again = uuid(20);
  const latest = uuid(21);
  await db.exec(
    `insert into public.bank_accounts values ('${again}', '${user}', 'credit')`,
  );
  await importRow(db, { importedAt: second, date: "2026-08-20", bank: again });
  await importRow(db, { importedAt: second, date: "2026-08-20", bank: again });
  await disconnect(db, again);
  await db.exec(FIX);

  // All links are gone: one copy of each payment counts, the newest.
  await db.exec("begin");
  await db.exec(REPAIR.replace("begin;", "").replace(/commit;\s*$/, ""));
  assert.equal(await spent(db), 1250 * 2 + 400 + 1250 + 30);
  await db.exec("rollback");

  // The account is connected again and its new copies count already.
  await db.exec(
    `insert into public.bank_accounts values ('${latest}', '${user}', 'credit')`,
  );
  await importRow(db, { importedAt: third, date: "2026-08-20", bank: latest });
  await importRow(db, { importedAt: third, date: "2026-08-20", bank: latest });
  const before = await spent(db);
  assert.equal(before, 1250 * 2);
  await db.exec(REPAIR);
  assert.equal(await spent(db), before + 400 + 1250 + 30);
});
