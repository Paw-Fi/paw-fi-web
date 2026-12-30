// 20261230040000 wrote the rule for reading wallets so that it looks up the
// reader's Spaces once. Everybody must see exactly the wallets they saw before.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  createSpace,
  createUser,
  fullSchema,
  grantPlus,
} from "./full-schema-postgres.mjs";

const FILE = "20261230040000_wallet_read_rule_asks_for_spaces_once.sql";

test("everybody sees the same wallets under the rule that looks up Spaces once", async (t) => {
  const db = await fullSchema(t, { until: FILE });
  const person = {};
  for (const name of ["ana", "ben", "cem", "dee", "eva", "stranger"])
    person[name] = await createUser(db);
  const wallet = async (label, owner, space = null, archived = false) =>
    db.query(
      `insert into public.accounts(user_id, household_id, name, icon, color, currency, is_archived)
      values ($1, $2, $3, 'wallet', '#000000', 'EUR', $4)`,
      [owner, space, label, archived],
    );

  await grantPlus(db, person.ana);
  const home = await createSpace(db, person.ana, [person.ben, person.cem]);
  const trip = await createSpace(db, person.ben, [person.dee]);
  const gone = await createSpace(db, person.ana, [person.eva]);
  const portfolio = await createSpace(db, person.ana, [person.ben]);
  await db.query(
    "update public.households set is_portfolio = true where id = $1",
    [portfolio],
  );
  await db.query(
    "update public.household_members set role = 'admin' where household_id = $1 and user_id = $2",
    [home, person.cem],
  );
  for (const name of Object.keys(person)) {
    await wallet(`${name}, own`, person[name]);
    await wallet(`${name}, own, archived`, person[name], null, true);
  }
  await wallet("home, by the owner", person.ana, home);
  await wallet("home, by a member", person.ben, home);
  await wallet("home, archived", person.ben, home, true);
  await wallet("portfolio", person.ana, portfolio);
  await wallet("trip", person.dee, trip);
  await wallet("trip, by somebody who left", person.eva, trip);
  await wallet("gone", person.eva, gone);
  // Dee leaves; the third Space is deleted.
  await db.query(
    "delete from public.household_members where household_id = $1 and user_id = $2",
    [trip, person.dee],
  );
  await db.query("delete from public.households where id = $1", [gone]);

  const visible = async () => {
    const seen = {};
    for (const [name, id] of [...Object.entries(person), ["nobody", null]]) {
      for (const role of id ? ["authenticated"] : ["authenticated", "anon"]) {
        await db.exec("begin");
        await db.query(
          "select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)",
          [JSON.stringify(id ? { sub: id, role } : { role }), id ?? ""],
        );
        await db.exec(`set local role ${role}`);
        const { rows } = await db.query(
          "select name from public.accounts order by name",
        );
        const { rows: count } = await db.query(
          "select count(*)::int as wallets from public.accounts where not is_archived",
        );
        seen[`${name} as ${role}`] = [
          rows.map((row) => row.name),
          count[0].wallets,
        ];
        await db.exec("rollback");
      }
    }
    return seen;
  };

  const before = await visible();
  await db.exec(
    await readFile(
      new URL(`../supabase/migrations/${FILE}`, import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(await visible(), before);

  const names = (label) => before[`${label} as authenticated`][0];
  assert.deepEqual(names("ben"), [
    "ben, own",
    "ben, own, archived",
    "home, archived",
    "home, by a member",
    "home, by the owner",
    "portfolio",
    "trip",
    "trip, by somebody who left",
  ]);
  assert.deepEqual(names("dee"), ["dee, own", "dee, own, archived"]);
  assert.deepEqual(names("stranger"), [
    "stranger, own",
    "stranger, own, archived",
  ]);
  assert.deepEqual(names("nobody"), []);
});
