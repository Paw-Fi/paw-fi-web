// get_wallet_ledgers_v1 answers with the rows Desktop read page by page with
// get_user_transactions_page_v6, one wallet after another. Both run here on the
// same data, as the same person, and every row is compared.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asUser, createSpace, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

const BALANCE_KEYS = [
  "id", "date", "user_id", "amount_cents", "type", "analytics_is_final",
  "parent_recurring_id", "scheduled_occurrence_date", "transfer_fee_transfer_id",
  "idempotency_key", "transfer_id", "from_account_id", "to_account_id",
];

// Repeatable random choices.
let seed = 11;
const next = (modulus) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor(seed / 65536) % modulus;
};
const pick = (values) => values[next(values.length)];

async function insert(db, table, rows) {
  const columns = Object.keys(rows[0]);
  for (let offset = 0; offset < rows.length; offset += 100) {
    const part = rows.slice(offset, offset + 100);
    await db.query(
      `insert into public.${table} (${columns.join(", ")}) values ${part.map((_, row) =>
        `(${columns.map((_, column) => `$${row * columns.length + column + 1}`).join(", ")})`).join(", ")}`,
      part.flatMap((row) => columns.map((column) => row[column])),
    );
  }
}

/** Everything a wallet can hold, also rows no app writes any more. */
async function world(t) {
  const db = await fullSchema(t);
  const [alice, bob, carol] = [await createUser(db), await createUser(db), await createUser(db)];
  const space = await createSpace(db, alice, [bob]);
  const contacts = { [alice]: newId(), [bob]: newId() };
  await db.exec("set session_replication_role = replica");
  await insert(db, "user_contacts", Object.entries(contacts).map(([user, id]) => ({ id, user_id: user })));
  const wallet = (user, household, currency, archived = false) =>
    ({ id: newId(), user_id: user, household_id: household, name: "Wallet", icon: "wallet", color: "#000000", currency, is_archived: archived });
  const wallets = [
    wallet(alice, null, "EUR"), wallet(alice, null, "USD"), wallet(alice, null, "EUR", true),
    wallet(bob, null, "EUR"), wallet(alice, space, "EUR"), wallet(bob, space, "USD"),
  ];
  const empty = wallet(alice, null, "JPY");
  await insert(db, "accounts", [...wallets, empty]);

  await insert(db, "expenses", Array.from({ length: 4000 }, (_, index) => {
    const user = pick([alice, alice, alice, bob, bob, null]);
    const day = new Date(Date.UTC(2026, 11, 20 - next(300))).toISOString().slice(0, 10);
    return {
      id: newId(), user_id: user,
      contact_id: user ? null : pick([contacts[alice], contacts[bob], null]),
      household_id: pick([null, null, space]),
      account_id: pick([...wallets.map((item) => item.id), ...wallets.slice(0, 2).map((item) => item.id), null]),
      privacy_scope: pick(["full", "full", "balances_only", "private", null]),
      date: day,
      // Few different times: rows of one day must keep the order of the pages.
      created_at: pick(["2026-12-01T08:00:00Z", "2026-12-01T09:00:00Z", "2026-12-02T08:00:00.123456Z"]),
      amount_cents: pick([1, 250, 99999, 0, 4_000_000_000]),
      type: pick(["expense", "expense", "income"]),
      currency: pick(["EUR", "EUR", "EUR", "USD", "USD", "eur", " EUR", null]),
      is_recurring: pick([false, false, false, false, true, null]),
      analytics_is_final: pick([true, true, true, false]),
      deleted_at: next(12) === 0 ? "2026-12-02T00:00:00Z" : null,
      parent_recurring_id: next(6) === 0 ? newId() : null,
      scheduled_occurrence_date: next(6) === 0 ? day : null,
      transfer_fee_transfer_id: next(20) === 0 ? newId() : null,
      idempotency_key: next(3) === 0 ? `save-${index}` : null,
      merchant: "Shop", category: "groceries",
    };
  }));

  await insert(db, "account_transfers", Array.from({ length: 260 }, (_, index) => {
    const from = pick(wallets);
    const to = pick(wallets.filter((item) => item !== from));
    // Some name a currency that is not the wallet's: such a leg is not its own.
    const [currency, toCurrency] = [pick([from.currency, from.currency, "GBP"]), pick([to.currency, to.currency, "GBP"])];
    const amount = 200 * (1 + next(50));
    return {
      id: newId(), from_account_id: from.id, to_account_id: to.id, amount_cents: amount, currency,
      to_amount_cents: currency === toCurrency ? amount : amount / 2, to_currency: toCurrency,
      exchange_rate: currency === toCurrency ? 1 : 0.5, transfer_contract_version: 2,
      date: new Date(Date.UTC(2026, 11, 20 - next(300))).toISOString().slice(0, 10),
      created_at: pick(["2026-12-01T08:00:00Z", "2026-12-01T09:00:00Z"]),
      created_by_user_id: pick([alice, alice, bob]), household_id: pick([null, null, space]),
      client_record_id: next(2) === 0 ? `transfer-${index}` : null, note: "Note",
    };
  }));
  await db.exec("set session_replication_role = default");
  return { db, alice, bob, carol, space, wallets, empty };
}

const ledgers = async (db, reader, household, ids) =>
  (await asUser(db, reader, "select public.get_wallet_ledgers_v1($1, $2, $3) as answer", [reader, household, ids]))[0].answer;

async function pages(db, reader, household, wallet) {
  const items = [];
  for (let cursor = null, requests = 1; ; requests++) {
    const [{ answer }] = await asUser(db, reader, `select public.get_user_transactions_page_v6(
        p_user_id => $1, p_household_id => $2, p_currency => $3, p_currencies => array[$3], p_account_id => $4,
        p_page_size => 40, p_cursor_date => $5, p_cursor_created_at => $6, p_cursor_id => $7) as answer`,
      [reader, household, wallet.currency, wallet.id, cursor?.date ?? null, cursor?.created_at ?? null, cursor?.id ?? null]);
    items.push(...answer.items);
    if (!answer.has_more) return { items, requests };
    cursor = answer.next_cursor;
  }
}

test("every wallet gets the rows its pages had, in the same order", async (t) => {
  const { db, alice, bob, carol, space, wallets, empty } = await world(t);
  const own = new Map((await db.query("select id, created_by_user_id, client_record_id from public.account_transfers")).rows
    .map((row) => [row.id, row]));
  const seen = { rows: 0, transfers: 0, requests: 0, keys: new Set(), otherPeople: 0 };
  for (const reader of [alice, bob, carol]) {
    for (const household of reader === carol ? [null] : [null, space]) {
      const answer = await ledgers(db, reader, household, [...wallets, empty].map((wallet) => wallet.id));
      assert.deepEqual(Object.keys(answer).sort(), [...wallets, empty].map((wallet) => wallet.id).sort());
      assert.deepEqual(answer[empty.id], []);
      for (const wallet of wallets) {
        const { items, requests } = await pages(db, reader, household, wallet);
        seen.requests += requests;
        // Left out because the whole wallet shares them.
        for (const item of items) {
          assert.equal(item.account_id, wallet.id);
          assert.equal(item.household_id, household);
          assert.equal(item.currency.toUpperCase(), wallet.currency);
          assert.notEqual(item.is_recurring, true);
        }
        const expected = items.map((item) => Object.fromEntries(
          BALANCE_KEYS.filter((key) => item[key] !== null && item[key] !== undefined).map((key) => [key, item[key]]),
        ));
        assert.deepEqual(
          answer[wallet.id].map(({ client_record_id: _saveKey, ...row }) => row),
          expected,
        );
        for (const row of answer[wallet.id]) {
          seen.rows++;
          if (row.user_id !== reader) seen.otherPeople++;
          Object.keys(row).forEach((key) => seen.keys.add(key));
          if (!row.transfer_id) continue;
          seen.transfers++;
          const { created_by_user_id: creator, client_record_id: saveKey } = own.get(row.transfer_id);
          assert.equal(row.client_record_id, creator === reader && saveKey ? saveKey : undefined);
        }
      }
    }
  }
  // The comparison covered something of everything.
  assert.ok(seen.rows > 1500, `${seen.rows} rows`);
  assert.ok(seen.transfers > 150, `${seen.transfers} transfers`);
  assert.ok(seen.otherPeople > 100, `${seen.otherPeople} rows of others`);
  assert.ok(seen.requests > 45, `${seen.requests} requests: hardly a wallet had a second page`);
  assert.deepEqual([...seen.keys].sort(), [...BALANCE_KEYS, "client_record_id"].sort());
});

test("nobody reads the wallets of a Space they are not in, or as somebody else", async (t) => {
  const { db, alice, bob, carol, space, wallets } = await world(t);
  const ids = wallets.map((wallet) => wallet.id);
  await assert.rejects(ledgers(db, carol, space, ids), { code: "42501" });
  await assert.rejects(
    asUser(db, bob, "select public.get_wallet_ledgers_v1($1, null, $2)", [alice, ids]),
    { code: "42501" },
  );
  await db.exec("set role anon");
  await assert.rejects(db.query("select public.get_wallet_ledgers_v1($1, null, $2)", [alice, ids]), { code: "42501" });
  await db.exec("reset role");
  // Somebody else's wallet is found by its id, but none of its rows are shown.
  const answer = await ledgers(db, carol, null, ids);
  assert.deepEqual(Object.values(answer).flat(), []);
  assert.deepEqual(await ledgers(db, alice, null, []), {});
  assert.deepEqual(await ledgers(db, alice, null, [newId()]), {});
});
