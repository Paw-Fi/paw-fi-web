// A deleted account's support attachments leave Storage with it, a reset keeps
// them, and a cleanup that failed is sent again. The whole shipped schema runs
// in-process; only Storage and the network are simulated.
import assert from "node:assert/strict";
import { test } from "node:test";
import { asUser, createUser, fullSchema, newId } from "./full-schema-postgres.mjs";
import { loadModule, SUPABASE_JS } from "./verify-harness.mjs";

const RETRY = "public.retry_financial_storage_cleanup_jobs_v1";
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
const job = async (db, user) =>
  (await rows(db, "select status, removed_object_count removed from public.financial_storage_cleanup_jobs where user_id = $1", [user]))[0];

async function world(t) {
  const db = await fullSchema(t);
  await db.query(`insert into vault.decrypted_secrets values
    ('supabase_url', 'http://local'), ('internal_service_secret', 'internal'), ('service_role_key', 'key')`);
  const storage = new Map();
  const upload = (path, createdAt = new Date(Date.now() - 60_000).toISOString()) => storage.set(path, createdAt);
  const [user, other] = [await createUser(db), await createUser(db)];
  const files = {};
  for (const id of [user, other]) {
    // As support-ticket-create stores them: one folder per request.
    files[id] = [];
    for (let request = 0; request < 2; request++) {
      const ticket = newId();
      await db.query("insert into public.support_tickets(id, user_id, message) values ($1, $2, 'The total looks wrong')", [ticket, id]);
      const path = `tickets/${id}/${ticket}/1766480000000-0-screen.png`;
      await db.query("insert into public.support_ticket_attachments(ticket_id, file_path) values ($1, $2)", [ticket, path]);
      upload(`support-attachments/${path}`);
      files[id].push(`support-attachments/${path}`);
    }
    upload(`expense-receipts/receipts/${id}/old.jpg`);
  }
  await db.exec("delete from net.requests");
  return { db, user, other, files, storage, upload };
}

/** Runs the cleanup function as the database calls it. */
async function cleanUp({ db, storage }, user, { failOn, unreadable = [] } = {}) {
  const from = (table) => {
    const filters = [];
    let patch = null;
    const run = async () => {
      const where = filters.map(([column], index) => `${column}::text = $${index + 1}`).join(" and ");
      const values = filters.map(([, value]) => value);
      if (!patch) return rows(db, `select * from public.${table} where ${where}`, values);
      const columns = Object.keys(patch);
      return rows(db, `update public.${table} set ${columns.map((column, index) => `${column} = $${values.length + index + 1}`).join(", ")} where ${where}`,
        [...values, ...Object.values(patch)]);
    };
    const query = {
      select: () => query,
      update: (values) => ((patch = values), query),
      eq: (column, value) => (filters.push([column, value]), query),
      maybeSingle: async () => {
        const row = (await run())[0];
        for (const column of unreadable) if (row) row[column] = null;
        return { data: row ? JSON.parse(JSON.stringify(row)) : null, error: null };
      },
      then: (resolve, reject) => run().then(() => resolve({ error: null }), reject),
    };
    return query;
  };
  const { handler } = await loadModule("reset-financial-storage-cleanup/index.ts", {
    env: { SUPABASE_URL: "http://local", SUPABASE_SERVICE_ROLE_KEY: "key" },
    stubs: {
      [SUPABASE_JS]: { createClient: () => ({
        from,
        rpc: async (name, args) => ({ data: (await rows(db, `select public.${name}($1) reply`, [args.p_user_id]))[0].reply, error: null }),
        storage: { from: (bucket) => ({
          list: async (prefix, { limit, offset }) => {
            if (bucket === failOn) return { data: null, error: new Error("Storage is not available") };
            const entries = new Map();
            for (const [path, created_at] of storage) {
              if (!path.startsWith(`${bucket}/${prefix}/`)) continue;
              const [name, ...rest] = path.slice(`${bucket}/${prefix}/`.length).split("/");
              entries.set(name, rest.length ? { name, metadata: null } : { name, metadata: {}, created_at });
            }
            return { data: [...entries.values()].slice(offset, offset + limit), error: null };
          },
          remove: async (paths) => (paths.forEach((path) => storage.delete(`${bucket}/${path}`)), { error: null }),
        }) },
      }) },
      "shared/auth.ts": { authenticateInternalSecret: async () => ({ success: true }) },
      "shared/edge-error-alert.ts": { reportEdgeFunctionError: async () => {} },
    },
  });
  return (await handler(new Request("http://local", { method: "POST", body: JSON.stringify({ userId: user }) }))).status;
}

const deleteAccount = async (db, user) => {
  const [{ reply }] = await asUser(db, user, "select public.delete_user_account() reply");
  assert.equal(reply.success, true, reply.message);
};
const stored = ({ storage }, user) => [...storage.keys()].filter((path) => path.includes(user)).sort();

test("deleting an account removes its support requests and their files, nobody else's", async (t) => {
  const w = await world(t);
  await deleteAccount(w.db, w.user);
  assert.deepEqual(await rows(w.db, "select distinct user_id from public.support_tickets"), [{ user_id: w.other }]);
  assert.deepEqual((await rows(w.db, "select body from net.requests where url like '%/reset-financial-storage-cleanup'")).map((r) => r.body), [{ userId: w.user }]);
  // Uploaded while the account was being deleted.
  w.upload(`support-attachments/tickets/${w.user}/${newId()}/late.png`, new Date(Date.now() + 5_000).toISOString());

  assert.equal(await cleanUp(w, w.user), 200);
  assert.deepEqual(stored(w, w.user), []);
  assert.deepEqual(stored(w, w.other), [`expense-receipts/receipts/${w.other}/old.jpg`, ...w.files[w.other]].sort());
  assert.deepEqual(await job(w.db, w.user), { status: "completed", removed: 4 });
});

test("a reset keeps the support requests and their files", async (t) => {
  const w = await world(t);
  const [{ reply }] = await asUser(w.db, w.user, "select public.reset_user_financial_data() reply");
  assert.notEqual(reply.success, false, reply.message);
  assert.equal(await cleanUp(w, w.user), 200);
  assert.deepEqual(stored(w, w.user), [...w.files[w.user]].sort(), "the receipt went, the support files stay");
  assert.equal((await rows(w.db, "select 1 from public.support_tickets where user_id = $1", [w.user])).length, 2);
});

test("an upload that is not saved yet stays, also when a date is missing", async (t) => {
  const w = await world(t);
  const receipts = `expense-receipts/receipts/${w.user}`;
  const reset = () => asUser(w.db, w.user, "select public.reset_user_financial_data() reply");
  const receiptsLeft = () => stored(w, w.user).filter((path) => path.startsWith(receipts));
  await reset();
  w.upload(`${receipts}/new.jpg`, new Date(Date.now() + 5_000).toISOString());
  assert.equal(await cleanUp(w, w.user, { unreadable: ["financial_data_reset_at", "updated_at"] }), 200);
  assert.deepEqual(receiptsLeft(), [`${receipts}/new.jpg`, `${receipts}/old.jpg`], "no date at all: nothing is removed");
  await w.db.query("update public.financial_storage_cleanup_jobs set status = 'pending' where user_id = $1", [w.user]);
  assert.equal(await cleanUp(w, w.user, { unreadable: ["financial_data_reset_at"] }), 200);
  assert.deepEqual(receiptsLeft(), [`${receipts}/new.jpg`], "the job's own time decides");
});

test("a cleanup that failed or never started is sent again until it is done", async (t) => {
  const w = await world(t);
  const { db } = w;
  const age = (user, interval, status) => db.query(
    "update public.financial_storage_cleanup_jobs set updated_at = now() - $2::interval, status = coalesce($3, status) where user_id = $1", [user, interval, status ?? null]);
  const retry = async () => {
    await db.exec("delete from net.requests");
    const [{ sent }] = await rows(db, `select ${RETRY}(now() - interval '30 days') sent`);
    const requests = await rows(db, "select url, body from net.requests");
    assert.equal(requests.length, sent);
    assert(requests.every(({ url }) => url === "http://local/functions/v1/reset-financial-storage-cleanup"));
    return requests.map(({ body }) => body.userId);
  };

  await deleteAccount(db, w.user);
  assert.deepEqual(await retry(), [], "the first call may still be on its way");
  assert.equal(await cleanUp(w, w.user, { failOn: "support-attachments" }), 500);
  assert.equal((await job(db, w.user)).status, "failed");
  await age(w.user, "11 minutes");
  assert.deepEqual(await retry(), [w.user]);
  assert.equal(await cleanUp(w, w.user), 200);
  assert.deepEqual(stored(w, w.user), []);
  await age(w.user, "1 day");
  assert.deepEqual(await retry(), [], "a finished cleanup is not sent again");

  // The first call was lost; a worker was stopped; one is still working.
  await deleteAccount(db, w.other);
  await age(w.other, "11 minutes");
  assert.deepEqual(await retry(), [w.other]);
  await age(w.other, "2 hours", "processing");
  assert.deepEqual(await retry(), [w.other]);
  await age(w.other, "20 minutes", "processing");
  assert.deepEqual(await retry(), []);
  assert.equal(await cleanUp(w, w.other), 409, "a call too many does nothing");

  // Asked for before the release: left alone.
  await age(w.other, "31 days", "failed");
  assert.deepEqual(await retry(), []);

  const [scheduled] = await rows(db, "select schedule, command from cron.job where jobname = 'retry-storage-cleanup'");
  assert.equal(scheduled.schedule, "41 4 * * *");
  assert.match(scheduled.command, /^select public\.retry_financial_storage_cleanup_jobs_v1\('\d{4}-/);
  await db.exec(scheduled.command);
  for (const role of ["anon", "authenticated"])
    assert.equal((await rows(db, `select has_function_privilege($1, '${RETRY}(timestamptz)', 'execute') may`, [role]))[0].may, false);
});
