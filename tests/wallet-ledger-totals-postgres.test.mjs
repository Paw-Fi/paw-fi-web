// get_wallet_ledger_totals_v1 must return the sums list-wallets computed by
// reading the ledger row by row. Runs the production SQL in real PostgreSQL
// (PGlite) and compares it with those row-by-row rules over seeded rows.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = await readFile(
  new URL("../supabase/migrations/20261212140000_wallet_ledger_totals.sql", import.meta.url),
  "utf8",
);
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const user = uuid(1);
const member = uuid(2);
const space = uuid(10);
const today = "2026-12-11";
const wallets = [
  { id: uuid(101), currency: "EUR" },
  { id: uuid(102), currency: "usd " },
  { id: uuid(103), currency: null },
  { id: uuid(104), currency: "" },
  { id: uuid(105), currency: "EUR" }, // no rows at all
];

// Deterministic rows covering every rule list-wallets applies.
let seed = 7;
const next = (modulus) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed % modulus;
};
const pick = (values) => values[next(values.length)];
function expenses(household) {
  return Array.from({ length: 400 }, (_, index) => ({
    id: uuid(1000 + index + (household ? 5000 : 0)),
    account_id: pick([...wallets.slice(0, 4).map((wallet) => wallet.id), uuid(999), null]),
    user_id: household ? pick([user, member]) : user,
    household_id: household,
    privacy_scope: household ? pick(["full", "full", "balances_only", "private"]) : "full",
    amount_cents: pick([0, 1, 250, 99999, null]),
    type: pick(["expense", "expense", "income", "Income", null]),
    currency: pick(["EUR", "eur", " USD", "SGD", null]),
    is_recurring: pick([false, false, false, true, null]),
    analytics_is_final: pick([true, true, false, null]),
    date: pick(["2026-12-10", today, "2026-12-12", "2024-01-01"]),
    deleted_at: next(9) === 0 ? "2026-12-01T00:00:00Z" : null,
  }));
}
const transfers = Array.from({ length: 120 }, (_, index) => ({
  id: uuid(9000 + index),
  from_account_id: pick(wallets.slice(0, 4).map((wallet) => wallet.id)),
  to_account_id: pick(wallets.slice(0, 4).map((wallet) => wallet.id)),
  amount_cents: pick([0, 100, 5000, null]),
  currency: pick(["EUR", "USD", "usd", null]),
}));

// The rules of list-wallets' page-by-page read, as written in its handler.
function rowByRow({ household, selectedCurrency, ledger }) {
  const walletCurrency = new Map(wallets.map((wallet) => [
    wallet.id,
    String(wallet.currency ?? selectedCurrency ?? "USD").trim().toUpperCase(),
  ]));
  const totals = new Map(wallets.map((wallet) => [
    wallet.id,
    { expense_out_cents: 0, income_in_cents: 0, transfer_out_cents: 0, transfer_in_cents: 0 },
  ]));
  const sameCurrency = (accountId, currency) => {
    const expected = walletCurrency.get(accountId);
    return !expected || String(currency ?? "").trim().toUpperCase() === expected;
  };
  for (const row of ledger) {
    if (!totals.has(row.account_id)) continue;
    if (row.is_recurring !== false || row.deleted_at != null || row.date > today) continue;
    if (household ? row.household_id !== household : row.household_id != null) continue;
    if (household && row.user_id !== user && !["full", "balances_only"].includes(row.privacy_scope)) continue;
    if (row.analytics_is_final === false) continue;
    if (!sameCurrency(row.account_id, row.currency)) continue;
    const amount = Number(row.amount_cents || 0);
    const income = String(row.type ?? "expense").toLowerCase() === "income";
    totals.get(row.account_id)[income ? "income_in_cents" : "expense_out_cents"] += amount;
  }
  for (const row of transfers) {
    if (sameCurrency(row.from_account_id, row.currency)) {
      totals.get(row.from_account_id).transfer_out_cents += Number(row.amount_cents || 0);
    }
    if (sameCurrency(row.to_account_id, row.currency)) {
      totals.get(row.to_account_id).transfer_in_cents += Number(row.amount_cents || 0);
    }
  }
  return totals;
}

async function insert(db, table, rows) {
  for (const row of rows) {
    const names = Object.keys(row);
    await db.query(
      `insert into public.${table}(${names.join(", ")}) values (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
      Object.values(row),
    );
  }
}

test("the aggregate equals the row-by-row ledger sums", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create type public.privacy_scope as enum ('private', 'balances_only', 'full');
    create table public.accounts(id uuid primary key, currency text);
    create table public.expenses(
      id uuid primary key, account_id uuid, user_id uuid, household_id uuid,
      privacy_scope public.privacy_scope, amount_cents bigint, type text,
      currency text, is_recurring boolean, analytics_is_final boolean,
      date date, deleted_at timestamptz);
    create table public.account_transfers(
      id uuid primary key, from_account_id uuid, to_account_id uuid,
      amount_cents bigint, currency text);
  `);
  await db.exec(migration);
  const personal = expenses(null);
  const shared = expenses(space);
  await insert(db, "accounts", wallets);
  await insert(db, "expenses", [...personal, ...shared]);
  await insert(db, "account_transfers", transfers);

  for (const [household, selectedCurrency, ledger] of [
    [null, "EUR", personal],
    [null, null, personal],
    [space, "USD", shared],
  ]) {
    const { rows } = await db.query(
      "select * from public.get_wallet_ledger_totals_v1($1, $2, $3, $4, $5)",
      [user, household, wallets.map((wallet) => wallet.id), selectedCurrency, today],
    );
    const expected = rowByRow({ household, selectedCurrency, ledger });
    assert.equal(rows.length, wallets.length);
    for (const row of rows) {
      const { account_id, ...totals } = row;
      assert.deepEqual(
        Object.fromEntries(Object.entries(totals).map(([key, value]) => [key, Number(value)])),
        expected.get(account_id),
        `${household ?? "personal"} ${selectedCurrency} ${account_id}`,
      );
    }
    // The fixture must exercise every sum, or equality proves little.
    const sums = rows.reduce((all, row) => all + Number(row.expense_out_cents) + Number(row.income_in_cents), 0);
    assert.ok(sums > 0);
  }

  // Only the service role may call it.
  const [{ allowed }] = (await db.query(
    "select has_function_privilege('authenticated', 'public.get_wallet_ledger_totals_v1(uuid, uuid, uuid[], text, date)', 'execute') as allowed",
  )).rows;
  assert.equal(allowed, false);
});
