// Shared-Space privacy of the mobile delta and transaction page reads, run as
// production SQL against real PostgreSQL (PGlite).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  as,
  database,
  delta,
  ids,
  migration,
  page,
  row,
} from "./support/mobile-sync-postgres.mjs";

const privacy = await migration("20261211120000_mobile_read_privacy_parity.sql");

const idsOf = (items) => items.map((item) => item.id).sort();

test("before the fix a member reads another member's restricted rows", async (t) => {
  const db = await database(t);

  // The row policy itself hides them from a direct read.
  const direct = await as(
    db,
    ids.bob,
    "select id from public.expenses where household_id = $1",
    [ids.shared],
  );
  assert.ok(!idsOf(direct).includes(row.aliceSharedPrivate));
  assert.ok(!idsOf(direct).includes(row.aliceSharedBalances));

  const leakedDelta = (await delta(db, "v6", ids.bob)).transactions;
  const privateRow = leakedDelta.find((item) => item.id === row.aliceSharedPrivate);
  assert.equal(privateRow?.raw_text, "private gift");
  assert.equal(
    leakedDelta.find((item) => item.id === row.aliceSharedBalances)?.raw_text,
    "salary detail",
  );

  const leakedPage = await page(db, ids.bob, ids.shared);
  assert.equal(
    leakedPage.find((item) => item.id === row.aliceSharedPrivate)?.raw_text,
    "private gift",
  );
});

test("after the fix restricted rows are hidden and reported as removed", async (t) => {
  const db = await database(t);
  await db.exec(privacy);

  for (const version of ["v2", "v6"]) {
    const payload = await delta(db, version, ids.bob);
    const visible = idsOf(payload.transactions);
    assert.ok(!visible.includes(row.aliceSharedPrivate), version);
    assert.ok(!visible.includes(row.aliceSharedBalances), version);
    assert.ok(visible.includes(row.aliceSharedFull), version);
    assert.ok(payload.deletedTransactionIds.includes(row.aliceSharedPrivate), version);
    assert.ok(payload.deletedTransactionIds.includes(row.aliceSharedBalances), version);
    assert.ok(!JSON.stringify(payload).includes("private gift"), version);
    assert.ok(!JSON.stringify(payload).includes("salary detail"), version);
  }

  // The owner keeps every one of their own rows.
  const own = idsOf((await delta(db, "v6", ids.alice)).transactions);
  assert.ok(own.includes(row.aliceSharedPrivate));
  assert.ok(own.includes(row.aliceSharedBalances));
  assert.ok(!own.includes(row.bobSharedPrivate));

  const bobPage = idsOf(await page(db, ids.bob, ids.shared));
  assert.ok(!bobPage.includes(row.aliceSharedPrivate));
  assert.ok(!bobPage.includes(row.aliceSharedBalances));
  assert.ok(bobPage.includes(row.aliceSharedFull));
  assert.ok(bobPage.includes(row.bobSharedPrivate));
  const alicePage = idsOf(await page(db, ids.alice, ids.shared));
  assert.ok(alicePage.includes(row.aliceSharedPrivate));
  assert.ok(!alicePage.includes(row.bobSharedPrivate));
});
