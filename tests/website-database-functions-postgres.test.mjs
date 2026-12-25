// The website calls database functions by name. A name that no migration
// creates fails for everyone, and the page shows an empty list instead: the
// creator maps did that from April to December 2026 (audit S-W8).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

import { asUser, createUser, fullSchema } from "./full-schema-postgres.mjs";

const website = new URL("../src/", import.meta.url);

/** Every function name the website passes to `rpc(…)`, with the file it is in. */
function calledFunctions() {
  const calls = new Map();
  for (const file of readdirSync(website, { recursive: true })) {
    if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "rpc"
      ) {
        const [name] = node.arguments;
        assert.ok(ts.isStringLiteralLike(name), `${file} names the function`);
        calls.set(name.text, file);
      }
      ts.forEachChild(node, visit);
    };
    const text = readFileSync(new URL(file, website), "utf8");
    visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest));
  }
  return calls;
}

test("the database functions of the website", async (t) => {
  const db = await fullSchema(t);

  await t.test("every function the website calls exists", async () => {
    const { rows } = await db.query(
      "select proname from pg_proc where pronamespace = 'public'::regnamespace",
    );
    const existing = new Set(rows.map(({ proname }) => proname));
    const called = calledFunctions();
    assert.ok(called.has("get_creator_users_by_timezone"));
    assert.deepEqual(
      [...called].filter(([name]) => !existing.has(name)),
      [],
    );
  });

  await t.test("a marker of the creator maps lists its users", async () => {
    /** Signs someone up `daysAgo` days ago whose phone reports `timezone`. */
    const signUp = async (name, timezone, daysAgo = 0) => {
      const id = await createUser(db, `${name}@example.test`);
      await db.query(
        `update public.users set full_name = $2,
           created_at = now() - $3 * interval '1 day' where id = $1`,
        [id, name, daysAgo],
      );
      await db.query(
        `insert into public.user_contacts(user_id, phone_e164, preferred_timezone)
           values ($1, $2, $3) on conflict (user_id)
           do update set preferred_timezone = excluded.preferred_timezone`,
        [id, `+49${id.slice(0, 8)}`, timezone],
      );
      return id;
    };
    const creator = await signUp("creator", "Europe/Paris", 400);
    await db.query("update public.users set is_creator = true where id = $1", [
      creator,
    ]);
    const today = await signUp("today", "Europe/Berlin");
    const earlier = await signUp("earlier", "Europe/Berlin", 30);
    await signUp("elsewhere", "Asia/Tokyo");

    const list = (caller, timezones, dailyOnly) =>
      asUser(
        db,
        caller,
        `select * from public.get_creator_users_by_timezones(
           p_timezones => $1, p_daily_only => $2)`,
        [timezones, dailyOnly],
      );
    const names = async (...args) =>
      (await list(creator, ...args)).map((row) => row.full_name);

    assert.deepEqual(await names(["Europe/Berlin"], false), [
      "today",
      "earlier",
    ]);
    assert.deepEqual(await names(["Europe/Berlin"], true), ["today"]);
    assert.deepEqual(await names([], false), []);
    // What the list on the page reads.
    const [row] = await list(creator, ["Europe/Berlin"], true);
    assert.deepEqual(
      [row.user_id, row.email, row.preferred_timezone],
      [today, "today@example.test", "Europe/Berlin"],
    );
    assert.ok(row.created_at instanceof Date);

    // Names and email addresses are for creators only.
    await assert.rejects(list(earlier, ["Europe/Berlin"], false), {
      code: "42501",
    });
    await db.exec("set role anon");
    try {
      await assert.rejects(
        db.query(
          "select * from public.get_creator_users_by_timezones(array['Europe/Berlin'])",
        ),
        { code: "42501" },
      );
    } finally {
      await db.exec("reset role");
    }
  });
});
