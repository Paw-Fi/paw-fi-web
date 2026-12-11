// Owner normalization for rows saved through a contact, run as production SQL
// against real PostgreSQL (PGlite).
import assert from "node:assert/strict";
import { test } from "node:test";
import { database, ids, migration, row, uuid } from "./support/mobile-sync-postgres.mjs";

const normalization = await migration("20261211121000_normalize_contact_owned_expenses.sql");
const owner = async (db, id) =>
  (await db.query("select user_id from public.expenses where id = $1", [id])).rows[0].user_id;

test("existing rows get the account their contact is linked to, and nothing is guessed", async (t) => {
  const db = await database(t);
  // One row cannot take its owner: Alice already holds a row with its save
  // key in the same Shared Space.
  await db.exec(`
    create unique index idx_expenses_idempotency
      on public.expenses(household_id, user_id, idempotency_key) where idempotency_key is not null;
    update public.expenses set idempotency_key = 'mobile:shared_1' where id = '${row.aliceSharedFull}';
    insert into public.expenses(id, contact_id, household_id, date, amount_cents, currency, created_at, idempotency_key)
    values ('${uuid(700)}', '${ids.aliceContact}', '${ids.shared}', '2026-11-01', 5, 'EUR', now(), 'mobile:shared_1');
  `);
  await db.exec(normalization);

  assert.equal(await owner(db, row.aliceContactPersonal), ids.alice);
  assert.equal(await owner(db, row.bobContactShared), ids.bob);
  // Its contact is linked to no account: nobody can be named.
  assert.equal(await owner(db, row.orphanShared), null);
  // Rows that already named an owner are untouched.
  assert.equal(await owner(db, row.alicePersonal), ids.alice);

  assert.equal(await owner(db, uuid(700)), null);
  const { rows: issues } = await db.query(
    "select expense_id, intended_user_id, reason from public.expense_owner_normalization_issues",
  );
  assert.deepEqual(issues, [{ expense_id: uuid(700), intended_user_id: ids.alice, reason: "23505" }]);

  const { rows: [{ report }] } = await db.query(
    "select public.normalize_contact_owned_expenses() as report",
  );
  assert.deepEqual(report, {
    normalized: 0,
    failed: 1,
    contact_not_linked_to_an_account: 1,
    no_owner_and_no_contact: 0,
  });
});

test("linking a contact, and writing through a linked one, sets the owner from then on", async (t) => {
  const db = await database(t);
  await db.exec(normalization);

  await db.exec(`update public.user_contacts set user_id = '${ids.carol}' where id = '${ids.orphanContact}'`);
  assert.equal(await owner(db, row.orphanShared), ids.carol);

  await db.exec(`
    insert into public.expenses(id, contact_id, date, amount_cents, currency, created_at)
    values ('${uuid(701)}', '${ids.bobContact}', '2026-11-01', 5, 'EUR', now());
    insert into public.user_contacts values ('${uuid(702)}', null);
    insert into public.expenses(id, contact_id, date, amount_cents, currency, created_at)
    values ('${uuid(703)}', '${uuid(702)}', '2026-11-01', 5, 'EUR', now());
  `);
  assert.equal(await owner(db, uuid(701)), ids.bob);
  assert.equal(await owner(db, uuid(703)), null);
  // A merge moves rows to a linked contact.
  await db.exec(`update public.expenses set contact_id = '${ids.aliceContact}' where id = '${uuid(703)}'`);
  assert.equal(await owner(db, uuid(703)), ids.alice);
});
