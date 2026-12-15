// list_mobile_bank_connections returns bank connection metadata through
// sanitize_bank_connection_metadata, which kept only a few keys and dropped
// institution_logo_url, the key the server stores the institution logo under
// and mobile reads, so connection cards never showed a logo. Runs the latest
// definition in real PostgreSQL (PGlite).
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

// Overridable to run the same assertions against an earlier definition.
const MIGRATION = process.env.SANITIZE_METADATA_MIGRATION ??
  "20261212162000_bank_connection_list_keeps_logo_url.sql";
const db = new PGlite();

before(async () => {
  await db.exec("create role anon; create role authenticated;");
  const sql = await readFile(migrationFixtureURL(MIGRATION), "utf8");
  const start = sql.indexOf("create or replace function public.sanitize_bank_connection_metadata(");
  const end = sql.indexOf("\n$$;", start) + 4;
  await db.exec(sql.slice(start, end));
});
after(() => db.close());

const sanitize = async (metadata) =>
  (await db.query("select public.sanitize_bank_connection_metadata($1::jsonb) as result",
    [JSON.stringify(metadata)])).rows[0].result;

const logoUrl = "https://example.supabase.co/storage/v1/object/public/public/institution-logos/ins_1.png";

test("the stored institution logo URL reaches the app", async () => {
  assert.deepEqual(await sanitize({
    institution_id: "ins_1",
    institution_name: "First Bank",
    institution_logo_url: logoUrl,
    plaid_sync_status: "idle",
    plaid_last_refresh_request_id: "req-1",
  }), {
    institution_id: "ins_1",
    institution_name: "First Bank",
    institution_logo_url: logoUrl,
    plaid_sync_status: "idle",
  });
});

test("anything under that key that is not an https URL is dropped", async () => {
  for (const value of ["http://example.com/logo.png", "javascript:alert(1)", "", 42, { url: logoUrl }, null]) {
    assert.deepEqual(await sanitize({ institution_id: "ins_1", institution_logo_url: value }),
      { institution_id: "ins_1" }, JSON.stringify(value));
  }
});
