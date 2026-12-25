// A bank that somebody connected in a Space stays theirs. After they left, the
// database refuses everything their link would import there, so every sync job
// failed, was tried again and reported, without end; and they could no longer
// see or disconnect their own bank. The next sync job now disconnects it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LINK, syncJobWith } from "./support/bank-sync-processor.mjs";

const SPACE = "33333333-3333-4333-8333-333333333333";
const PLUS = { plan: "lifetime", status: "active", current_period_end: null };

test("the bank link of somebody who left the Space is disconnected", async () => {
  const run = await syncJobWith(PLUS, { link: { household_id: SPACE }, member: false });
  assert.deepEqual(run.removals, [[LINK, "owner_left_space"]]);
  assert.deepEqual(run.syncs, []);
  assert.deepEqual(run.job, [], "the removal itself ends the link's jobs");
  assert.equal(run.body.failed, 0);
});

test("the bank link of a member of the Space, and a personal one, sync as before", async () => {
  for (const link of [{ household_id: SPACE }, { household_id: null }]) {
    const run = await syncJobWith(PLUS, { link, member: link.household_id !== null });
    assert.deepEqual(run.removals, []);
    assert.deepEqual(run.syncs, [LINK]);
  }
});

test("a membership that could not be read disconnects nothing", async () => {
  const run = await syncJobWith(PLUS, {
    link: { household_id: SPACE },
    member: new Error("the read failed"),
  });
  assert.deepEqual(run.removals, []);
  assert.deepEqual(run.syncs, []);
  assert.equal(run.job.at(-1).status, "pending", "the job is tried again");
});
