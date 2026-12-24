// Nobody lists other people's files in the avatar and receipt buckets (release
// audit L-2). The whole shipped schema runs in-process; the storage API reads
// storage.objects under row security with the caller's role, as here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyMigration, asUser, createUser, fullSchema } from "./full-schema-postgres.mjs";

const MIGRATION = "20261228060100_avatar_files_are_not_listable.sql";

/** Without signing in: the storage API runs the request as `anon`. */
async function asVisitor(db, sql, params = []) {
  await db.exec("set role anon");
  try {
    return (await db.query(sql, params)).rows;
  } finally {
    await db.exec("reset role");
  }
}

const names = (rows) => rows.map(({ name }) => name);
const LIST = "select name from storage.objects where bucket_id = $1 order by name";
const listed = async (db, user, bucket) => names(user
  ? await asUser(db, user, LIST, [bucket]) : await asVisitor(db, LIST, [bucket]));

/** Ana and Ben each have a picture and a receipt, stored as the apps store them. */
async function world(t, options) {
  const db = await fullSchema(t, options);
  // As on the platform: row security is on and the API roles reach the table.
  await db.exec(`alter table storage.objects enable row level security;
    grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;`);
  const [ana, ben] = [await createUser(db), await createUser(db)];
  const files = {
    avatars: { ana: `${ana}/avatar.jpg`, ben: `${ben}/avatar.jpg` },
    receipts: { ana: `receipts/${ana}/1766500000000.jpg`, ben: `receipts/${ben}/1766500000001.jpg` },
  };
  for (const [bucket, owned] of [["avatars", files.avatars], ["expense-receipts", files.receipts]]) {
    for (const [who, name] of Object.entries(owned)) {
      await db.query("insert into storage.objects(bucket_id, name, owner, owner_id) values ($1, $2, $3::uuid, $3::text)",
        [bucket, name, who === "ana" ? ana : ben]);
    }
  }
  return { db, ana, ben, files };
}

const readPolicies = async (db) => (await db.query(
  `select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects' and cmd = 'SELECT'
     and (qual like '%avatars%' or qual like '%expense-receipts%') order by 1`)).rows.map(({ policyname }) => policyname);

const buckets = async (db) => (await db.query(
  "select id, public from storage.buckets where id in ('avatars', 'expense-receipts') order by id")).rows;

test("everyone listed every avatar file, and after the migration only one's own", async (t) => {
  const { db, ana, ben, files } = await world(t, { until: MIGRATION });
  const all = [files.avatars.ana, files.avatars.ben].sort();
  assert.deepEqual(await listed(db, ben, "avatars"), all, "the cause: another user's file is listed");
  assert.deepEqual(await listed(db, null, "avatars"), all, "the cause: also without signing in");
  assert.deepEqual(await listed(db, ben, "expense-receipts"), [files.receipts.ben], "receipts were already one's own");
  const settings = await buckets(db);
  await applyMigration(db, MIGRATION);

  assert.deepEqual(await listed(db, ben, "avatars"), [files.avatars.ben]);
  assert.deepEqual(await listed(db, ana, "avatars"), [files.avatars.ana]);
  assert.deepEqual(await listed(db, null, "avatars"), []);
  assert.deepEqual(await asUser(db, ben, "select name from storage.objects where name = $1", [files.avatars.ana]), [],
    "nor read by its exact name through the API");
  assert.deepEqual(await listed(db, ben, "expense-receipts"), [files.receipts.ben]);
  assert.deepEqual(await listed(db, null, "expense-receipts"), []);
  assert.deepEqual(await buckets(db), settings, "both buckets stay public: the stored links keep working");
  assert.deepEqual(settings, [{ id: "avatars", public: true }, { id: "expense-receipts", public: true }]);
  assert.deepEqual(await readPolicies(db),
    ["Service role can view all receipts", "Users can view their own avatar", "Users can view their own receipts"]);

  await applyMigration(db, MIGRATION);
  assert.deepEqual(await listed(db, ben, "avatars"), [files.avatars.ben], "applying it again changes nothing");
});

test("with every migration: one's own picture and receipts are still replaced and deleted", async (t) => {
  const { db, ana, ben, files } = await world(t);
  const touch = "update storage.objects set metadata = '{\"size\": 1}' where bucket_id = $1 and name = $2 returning name";
  const remove = "delete from storage.objects where bucket_id = $1 and name = $2 returning name";
  const add = "insert into storage.objects(bucket_id, name, owner_id) values ($1, $2, $3)";

  // The apps upload a picture with upsert: the storage API reads the object, then updates it.
  assert.deepEqual(names(await asUser(db, ben, touch, ["avatars", files.avatars.ben])), [files.avatars.ben]);
  assert.deepEqual(await asUser(db, ben, touch, ["avatars", files.avatars.ana]), [], "someone else's picture");
  assert.deepEqual(await asUser(db, ben, remove, ["avatars", files.avatars.ana]), []);
  assert.deepEqual(names(await asUser(db, ben, remove, ["avatars", files.avatars.ben])), [files.avatars.ben]);
  await asUser(db, ben, add, ["avatars", files.avatars.ben, ben]);
  await assert.rejects(asUser(db, ben, add, ["avatars", `${ana}/other.jpg`, ben]), /row-level security/);
  assert.deepEqual(await listed(db, ana, "avatars"), [files.avatars.ana]);

  // A receipt with a random name: uploaded, listed and deleted by its owner only.
  const receipt = `receipts/${ben}/${crypto.randomUUID()}.jpg`;
  await asUser(db, ben, add, ["expense-receipts", receipt, ben]);
  await assert.rejects(asUser(db, ben, add, ["expense-receipts", `receipts/${ana}/${crypto.randomUUID()}.jpg`, ben]),
    /row-level security/);
  assert.deepEqual(await listed(db, ben, "expense-receipts"), [files.receipts.ben, receipt].sort());
  assert.deepEqual(await listed(db, ana, "expense-receipts"), [files.receipts.ana]);
  assert.deepEqual(await asUser(db, ana, remove, ["expense-receipts", receipt]), []);
  assert.deepEqual(names(await asUser(db, ben, remove, ["expense-receipts", receipt])), [receipt]);
});
