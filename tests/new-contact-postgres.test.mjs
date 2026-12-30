// 20261230050000: a new person's contact looks at its own entries, not at all
// entries there are. Linking a contact still gives its entries to the account.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSpace,
  createUser,
  fullSchema,
} from "./full-schema-postgres.mjs";

test("a contact without entries costs nothing, one with entries hands them over", async (t) => {
  const db = await fullSchema(t);
  const ana = await createUser(db);
  const ben = await createUser(db);
  const space = await createSpace(db, ana, [ben]);

  // What reads the whole table must not run for a new contact, nor when the
  // user id is written again together with a setting.
  await db.exec(`
    alter function public.normalize_contact_owned_expenses(uuid) rename to normalize_for_real;
    create function public.normalize_contact_owned_expenses(p_contact_id uuid) returns jsonb
      language plpgsql as $$ begin raise exception 'read everything'; end; $$`);
  for (const language of ["de", "fr"]) {
    await db.query(
      `insert into public.user_contacts(user_id, preferred_language) values ($1, $2)
      on conflict (user_id) do update set preferred_language = excluded.preferred_language, user_id = excluded.user_id`,
      [ana, language],
    );
  }
  await db.exec(`
    drop function public.normalize_contact_owned_expenses(uuid);
    alter function public.normalize_for_real(uuid) rename to normalize_contact_owned_expenses`);

  // Entries saved through a phone number, before and after somebody signs up.
  const { rows: contacts } = await db.query(
    "insert into public.user_contacts(phone_e164) values ('+15550001111'), ('+15550002222') returning id",
  );
  const [bens, unknown] = contacts.map(({ id }) => id);
  const entry = async (contact, household = null) =>
    (
      await db.query(
        `insert into public.expenses(contact_id, household_id, amount_cents, currency, date, type)
        values ($1, $2, 500, 'EUR', '2026-12-01', 'expense') returning id`,
        [contact, household],
      )
    ).rows[0].id;
  const mine = [await entry(bens), await entry(bens, space)];
  const other = await entry(unknown);
  const owners = async () =>
    Object.fromEntries(
      (await db.query("select id, user_id from public.expenses")).rows.map(
        (row) => [row.id, row.user_id],
      ),
    );
  assert.deepEqual(Object.values(await owners()), [null, null, null]);

  await db.query("update public.user_contacts set user_id = $1 where id = $2", [
    ben,
    bens,
  ]);
  mine.push(await entry(bens));
  const after = await owners();
  assert.deepEqual(
    mine.map((id) => after[id]),
    [ben, ben, ben],
  );
  assert.equal(after[other], null);
});
