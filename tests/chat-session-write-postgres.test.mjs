import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";

const read = (file) => readFile(migrationFixtureURL(file), "utf8");
const baseline = await read("20261205000000_production_schema_baseline.sql");
const migration = await read("20261215121000_atomic_chat_session_writes.sql");
const owner = "10000000-0000-4000-8000-000000000001";
const other = "10000000-0000-4000-8000-000000000002";

function table(name) {
  const start = baseline.indexOf(`CREATE TABLE public.${name} (`);
  assert(start >= 0);
  const end = baseline.indexOf("\n);", start);
  assert(end > start);
  return baseline.slice(start, end + 3);
}

async function database(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
    ${table("chat_sessions")}
    ${table("chat_messages")}
    alter table public.chat_sessions add primary key (id);
    alter table public.chat_messages add foreign key (chat_session_id)
      references public.chat_sessions(id) on delete cascade;
    grant select, insert, update on public.chat_sessions, public.chat_messages to service_role;
  `);
  await db.exec(migration);
  return db;
}

const firstMessage = { content: "Synthetic chat", role: "user", timestamp: "1970-01-01T00:00:00.000Z" };
const invalid = { ...firstMessage, role: null };
const write = async (db, actor, id, fields, messages) =>
  (await db.query("select public.write_chat_session_v1($1, $2, $3::jsonb, $4::jsonb) as row", [
    actor, id, JSON.stringify(fields), JSON.stringify(messages),
  ])).rows[0].row;

test("chat writes are service-only and preserve the original message time and owner", async (t) => {
  const db = await database(t);
  const { rows } = await db.query(`
    select name, has_function_privilege(name, 'public.write_chat_session_v1(uuid,uuid,jsonb,jsonb)', 'execute') allowed
    from (values ('anon'), ('authenticated'), ('service_role')) as roles(name) order by name
  `);
  assert.deepEqual(rows, [
    { name: "anon", allowed: false },
    { name: "authenticated", allowed: false },
    { name: "service_role", allowed: true },
  ]);
  await db.exec("set role service_role");
  const session = await write(db, owner, null, { session_id: "fixture", model: "financial_advisor" }, [firstMessage]);
  assert.equal(session.user_id, owner);
  const message = (await db.query("select chat_session_id, content, timestamp from chat_messages")).rows[0];
  assert.equal(message.chat_session_id, session.id);
  assert.equal(message.content, firstMessage.content);
  assert.equal(message.timestamp.toISOString(), firstMessage.timestamp);
  assert.equal(await write(db, other, session.id, { is_active: false }, []), null);
});

test("a database message rejection rolls back both new sessions and existing-session updates", async (t) => {
  const db = await database(t);
  await db.exec("set role service_role");
  await assert.rejects(() => write(db, owner, null, { session_id: "rolled-back" }, [firstMessage, invalid]), { code: "23502" });
  assert.deepEqual((await db.query("select id from chat_sessions")).rows, []);
  const session = await write(db, owner, null, { session_id: "existing" }, [firstMessage]);
  await assert.rejects(() => write(db, owner, session.id, { is_active: false }, [firstMessage, invalid]), { code: "23502" });
  assert.deepEqual((await db.query("select is_active from chat_sessions")).rows, [{ is_active: true }]);
  assert.deepEqual((await db.query("select content from chat_messages")).rows, [{ content: firstMessage.content }]);
});
