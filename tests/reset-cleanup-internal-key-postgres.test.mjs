import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";

// Release audit C-2: a reset, an account deletion and the daily retry call two
// Edge Functions from the database. They sent the old service key from the
// Vault next to the internal key, and nothing at all without it. They now send
// the internal key only.

const MIGRATION = "20261228221000_reset_cleanup_calls_use_internal_key.sql";
const FUNCTIONS = [
  "public.perform_user_financial_data_reset_for_actor(uuid, uuid[])",
  "public.reset_user_financial_data_for_actor(uuid, boolean)",
  "public.retry_financial_storage_cleanup_jobs_v1(timestamp with time zone)",
];
// Stands for the old key. Nothing here reads its shape, only that it is not a secret key of the new kind.
const OLD_KEY = "synthetic-old-service-key";
const INTERNAL_ONLY = {
  "Content-Type": "application/json",
  "X-Moneko-Internal-Key": "internal",
  "X-Internal-Service-Secret": "internal",
};
const BANKS = "http://local/functions/v1/plaid-user-offboarding-cleanup";
const FILES = "http://local/functions/v1/reset-financial-storage-cleanup";
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const requests = (db) => rows(db, "select url, headers, body from net.requests order by id");

/** A person with one connected bank, in a database whose Vault holds `secrets`. */
async function world(t, secrets) {
  const db = await fullSchema(t, { until: MIGRATION });
  await applyMigration(db, MIGRATION);
  for (const [name, value] of Object.entries(secrets)) {
    await db.query("insert into vault.decrypted_secrets(name, decrypted_secret) values ($1, $2)", [name, value]);
  }
  const user = await createUser(db);
  const connection = newId();
  await db.query(`insert into public.bank_connections(id, user_id, provider, plaid_item_id, provider_item_id,
      access_token_encrypted, status) values ($1, $2, 'plaid', $3, $3, 'secret', 'active')`, [connection, user, `item-${connection}`]);
  await db.exec("delete from net.requests");
  return { db, user };
}

async function reset(db, user) {
  const [{ reply }] = await asUser(db, user, "select public.reset_user_financial_data() reply");
  assert.notEqual(reply.success, false, reply.message);
}

for (const [title, secrets] of [
  ["the Vault has no old key", { supabase_url: "http://local", internal_service_secret: "internal" }],
  ["the old key is still in the Vault", { supabase_url: "http://local", internal_service_secret: "internal", service_role_key: OLD_KEY }],
]) {
  test(`a reset asks for the bank and the file cleanup with the internal key only (${title})`, async (t) => {
    const { db, user } = await world(t, secrets);
    await reset(db, user);

    const sent = await requests(db);
    assert.deepEqual(sent.map(({ url }) => url).sort(), [BANKS, FILES]);
    for (const { url, headers, body } of sent) {
      assert.deepEqual(headers, INTERNAL_ONLY, url);
      assert.deepEqual(body, { userId: user }, url);
    }
  });

  test(`an account deletion asks for the same two cleanups with the internal key only (${title})`, async (t) => {
    const { db, user } = await world(t, secrets);
    const [{ deleted }] = await asUser(db, user, "select public.delete_user_account() deleted");
    assert.equal(deleted.success, true);

    const sent = (await requests(db)).filter(({ url }) => [BANKS, FILES].includes(url));
    assert.deepEqual(sent.map(({ url }) => url).sort(), [BANKS, FILES]);
    for (const { url, headers } of sent) assert.deepEqual(headers, INTERNAL_ONLY, url);
  });

  test(`the daily retry asks again with the internal key only (${title})`, async (t) => {
    const { db, user } = await world(t, secrets);
    await reset(db, user);
    await db.exec("delete from net.requests");
    await db.query("update public.financial_storage_cleanup_jobs set status = 'failed', updated_at = now() - interval '1 hour' where user_id = $1", [user]);

    const [{ sent }] = await rows(db, "select public.retry_financial_storage_cleanup_jobs_v1(now() - interval '30 days') sent");
    assert.equal(sent, 1);
    assert.deepEqual(await requests(db), [{ url: FILES, headers: INTERNAL_ONLY, body: { userId: user } }]);
  });
}

test("without the internal key nothing is sent, and the reset is done all the same", async (t) => {
  const { db, user } = await world(t, { supabase_url: "http://local", service_role_key: OLD_KEY });
  await reset(db, user);
  assert.deepEqual(await rows(db, "select status, item_status from public.bank_connections where user_id = $1", [user]),
    [{ status: "disabled", item_status: "removed" }], "the bank is switched off in the account");
  await db.query("update public.financial_storage_cleanup_jobs set status = 'failed', updated_at = now() - interval '1 hour' where user_id = $1", [user]);
  const [{ sent }] = await rows(db, "select public.retry_financial_storage_cleanup_jobs_v1(now() - interval '30 days') sent");
  assert.equal(sent, 0);
  assert.deepEqual(await requests(db), []);
  // Both cleanups stay queued for the jobs that pick them up later.
  assert.deepEqual(await rows(db, "select status from public.financial_storage_cleanup_jobs where user_id = $1", [user]), [{ status: "failed" }]);
  assert.deepEqual(await rows(db, "select status from public.plaid_offboarding_jobs where user_id = $1", [user]), [{ status: "pending" }]);
});

test("the three functions are the earlier ones without the old key, and nothing else changed", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const definitions = async () => Object.fromEntries(await Promise.all(FUNCTIONS.map(async (signature) => {
    const [row] = await rows(db, `select pg_get_functiondef(p.oid) as text, p.prosecdef, p.provolatile, p.proconfig::text as config,
        p.proacl::text as acl, pg_get_userbyid(p.proowner) as owner
      from pg_proc p where p.oid = $1::regprocedure`, [signature]);
    return [signature, row];
  })));
  const before = await definitions();
  await applyMigration(db, MIGRATION);
  const after = await definitions();

  const mentionsOldKey = (line) => ["service_role_key", "v_service_key", "Authorization", "apikey"].some((word) => line.includes(word));
  // What is left of a removed Vault lookup once its own lines are gone.
  const lookupRemains = ["select decrypted_secret", "from vault.decrypted_secrets", "limit 1", "limit 1;", ")", "),", ") and exists (", ""];
  for (const signature of FUNCTIONS) {
    const { text: was, ...attributesBefore } = before[signature];
    const { text: is, ...attributesAfter } = after[signature];
    assert.deepEqual(attributesAfter, attributesBefore, `${signature}: rights, owner and settings`);
    assert(mentionsOldKey(was), `${signature} sent the old key before`);
    assert(!mentionsOldKey(is), `${signature} still names the old key`);

    // Every line of the new text is a line of the old one, in the same order.
    // A line that lost its last header or condition differs by a comma, by
    // the closing "then" of the condition that went, or by that condition.
    const same = (oldLine, newLine) => oldLine === newLine || oldLine === `${newLine},` || `${oldLine} then` === newLine
      || oldLine.replace(" or v_service_key is null", "") === newLine;
    const oldLines = was.split("\n");
    const removed = [];
    let at = 0;
    for (const line of is.split("\n")) {
      while (at < oldLines.length && !same(oldLines[at], line)) removed.push(oldLines[at++]);
      assert(at < oldLines.length, `${signature}: this line is new or moved: ${line}`);
      at += 1;
    }
    removed.push(...oldLines.slice(at));
    for (const line of removed) {
      assert(mentionsOldKey(line) || lookupRemains.includes(line.trim()), `${signature}: removed a line that is not about the old key: ${line}`);
    }
    assert(removed.some(mentionsOldKey));
  }
});
