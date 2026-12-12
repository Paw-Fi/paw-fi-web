// Writes the fixture for the mobile test that compares local feed reads with
// the server's:
//
//   node tests/support/write-mobile-feed-parity-fixture.mjs <output.json>
//
// It loads deterministic rows into real PostgreSQL (PGlite), then records
// (a) the rows a device receives through mobile_sync_pull_v1 and (b) what the
// production summary and page functions return for a set of queries. The
// mobile test stores (a) in SQLite and must reproduce (b) from it.
import { writeFile } from "node:fs/promises";
import { as, database, ids, migration, row } from "./mobile-sync-postgres.mjs";
import {
  filterCases,
  readPages,
  readSummary,
  searchCases,
  seedHistory,
} from "./transaction-read-cases.mjs";

const output = process.argv[2];
if (!output) throw new Error("usage: write-mobile-feed-parity-fixture.mjs <output.json>");

const db = await database();
for (const name of [
  "20261212120000_mobile_read_privacy_parity.sql",
  "20261212130000_mobile_sync_revisions.sql",
  "20261212131000_transaction_read_contract.sql",
]) {
  await db.exec(await migration(name));
}
await db.exec("grant execute on all functions in schema public to authenticated;");
await seedHistory(db);

// What the device holds after pulling to the end of the change stream.
const rows = [];
let after = null;
for (;;) {
  const [{ payload }] = await as(
    db,
    ids.alice,
    "select public.mobile_sync_pull_v1($1, 0, $2, $3, 300, false) as payload",
    [ids.alice, after?.revision ?? null, after?.id ?? null],
  );
  rows.push(...payload.transactions, ...payload.transfers);
  if (!payload.hasMore) break;
  after = payload.next;
}

const recorded = [];
for (const [name, q] of Object.entries({ ...filterCases, ...searchCases })) {
  recorded.push({
    name,
    query: q,
    summary: await readSummary(db, ids.alice, q),
    ids: (await readPages(db, ids.alice, q, 200, true)).map((item) => item.id),
  });
}

// One row or case per line, empty fields left out, to keep the file small.
const compact = (value) =>
  JSON.stringify(value, (_, field) => (field === null ? undefined : field));
await writeFile(
  output,
  [
    `{"userId": ${JSON.stringify(ids.alice)},`,
    `"sharedSpaceId": ${JSON.stringify(ids.shared)},`,
    `"rows": [`,
    rows.map(compact).join(",\n"),
    `],`,
    `"cases": [`,
    recorded.map(compact).join(",\n"),
    `]}`,
    "",
  ].join("\n"),
);
console.log(`${rows.length} device rows, ${recorded.length} cases -> ${output}`);
await db.close();
