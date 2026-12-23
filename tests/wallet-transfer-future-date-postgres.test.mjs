// B-41: the server refuses a transfer dated after the user's own today, for
// every caller. Runs the production functions on PGlite.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = (name) =>
  readFile(new URL(`../supabase/migrations/${name}`, import.meta.url), "utf8");
const transferV2 = await migration("20261217110000_wallet_transfer_v2.sql");
const functionOf = (name) => {
  const start = transferV2.indexOf(`create or replace function public.${name}(`);
  assert.ok(start >= 0, name);
  return transferV2.slice(start, transferV2.indexOf("\n$$;", start) + 4);
};

const EAST = "00000000-0000-4000-8000-000000000001";
const WEST = "00000000-0000-4000-8000-000000000002";
const wallet = (user, index) => `${user.slice(0, -3)}${user.at(-1)}0${index}`;
// The day at an offset from UTC, moved by some days.
const day = (offsetHours, days = 0) =>
  new Date(Date.now() + (offsetHours + days * 24) * 3_600_000)
    .toISOString().slice(0, 10);

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon; create role authenticated; create role service_role;
    create table user_contacts(id uuid default gen_random_uuid(), user_id uuid,
      preferred_timezone text, updated_at timestamptz, created_at timestamptz);
    create table accounts(id uuid primary key, user_id uuid, household_id uuid,
      currency text, is_archived boolean default false);
    create table household_members(household_id uuid, user_id uuid);
    create table expenses(id uuid primary key, user_id uuid, household_id uuid,
      account_id uuid, amount_cents bigint, currency text, date date, type text,
      category text, privacy_scope text, payer_user_id uuid, is_recurring boolean,
      transfer_fee_transfer_id uuid, deleted_at timestamptz, deleted_reason text,
      updated_at timestamptz);
    create table account_transfers(id uuid primary key, from_account_id uuid,
      to_account_id uuid, amount_cents bigint, currency text, to_amount_cents bigint,
      to_currency text, exchange_rate numeric, fee_amount_cents bigint,
      fee_expense_id uuid, transfer_contract_version integer, date date, time time,
      note text, created_by_user_id uuid, household_id uuid, client_record_id text);
    create table account_transfer_sync_tombstones(id uuid, created_by_user_id uuid,
      client_record_id text);
    insert into user_contacts(user_id, preferred_timezone) values
      ('${EAST}', 'UTC+14:00'), ('${WEST}', 'UTC-12:00');
  `);
  await db.exec(await migration("20261217140000_recurring_timezone_interpretation.sql"));
  await db.exec(functionOf("wallet_transfer_record_v2"));
  await db.exec(functionOf("wallet_transfer_baseline_values_v2"));
  for (const user of [EAST, WEST]) {
    for (const index of [1, 2]) {
      await db.query("insert into accounts values ($1, $2, null, 'EUR', false)", [
        wallet(user, index), user,
      ]);
    }
  }
  await db.exec(await migration("20261226050000_transfers_not_in_future.sql"));
  return db;
}

const mutate = async (db, user, operation, payload) =>
  (await db.query("select mutate_wallet_transfer_v2($1, $2, $3) as result", [
    user,
    operation,
    {
      fromAccountId: wallet(user, 1), toAccountId: wallet(user, 2),
      amountCents: "5000", currency: "EUR", toAmountCents: "5000",
      toCurrency: "EUR", exchangeRate: "1", feeAmountCents: "0",
      transferContractVersion: 1, note: null, time: "09:00:00", ...payload,
    },
  ])).rows[0].result.data;
const FUTURE = { message: "TRANSFER_DATE_IN_FUTURE" };

test("a transfer is refused after the user's own today, whatever the server's day", async (t) => {
  const db = await fixture(t);
  // At any moment the day at UTC+14 is later than the day at UTC-12.
  assert.equal((await mutate(db, EAST, "create", { date: day(14) })).date, day(14));
  await assert.rejects(mutate(db, EAST, "create", { date: day(14, 1) }), FUTURE);
  assert.equal((await mutate(db, WEST, "create", { date: day(-12) })).date, day(-12));
  await assert.rejects(mutate(db, WEST, "create", { date: day(14) }), FUTURE);
  assert.equal((await db.query("select id from account_transfers")).rows.length, 2);
});

test("an edit can't move a transfer into the future", async (t) => {
  const db = await fixture(t);
  const { id } = await mutate(db, EAST, "create", { date: day(14) });
  await assert.rejects(
    mutate(db, EAST, "update", { transferId: id, date: day(14, 3) }), FUTURE);
  assert.equal((await db.query("select date::text as date from account_transfers")).rows[0].date, day(14));
});

test("a transfer stored with a future date is kept, can be edited, and its create can be replayed", async (t) => {
  const db = await fixture(t);
  const later = day(14, 7);
  const id = "00000000-0000-4000-8000-0000000000aa";
  await db.query(
    `insert into account_transfers values ($1, $2, $3, 5000, 'EUR', 5000, 'EUR', 1, 0, null, 1,
      $4, '09:00:00', null, $5, null, 'queued-1')`,
    [id, wallet(EAST, 1), wallet(EAST, 2), later, EAST],
  );
  const replay = await mutate(db, EAST, "create", { date: later, clientRecordId: "queued-1" });
  assert.equal(replay.id, id);
  const edited = await mutate(db, EAST, "update", {
    transferId: id, date: later, amountCents: "6000", toAmountCents: "6000",
  });
  assert.deepEqual([edited.amount_cents, edited.date], [6000, later]);
  await assert.rejects(
    mutate(db, EAST, "update", { transferId: id, date: day(14, 8) }), FUTURE);
  assert.equal((await mutate(db, EAST, "update", { transferId: id, date: day(14) })).date, day(14));
});
