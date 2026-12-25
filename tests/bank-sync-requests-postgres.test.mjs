// A notice from the bank must lead to a sync that began after it, whenever it
// arrives, and then the link must be quiet again. Before, one notice at the
// wrong moment made a link sync every few minutes for good.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fullSchema, newId } from "./full-schema-postgres.mjs";
import {
  applySync,
  bankLink,
  endSync,
  rows,
  startSync,
  storedLink,
} from "./support/bank-link.mjs";

const one = async (db, sql, params) => (await rows(db, sql, params))[0];

/** What plaid-webhook asks for when Plaid has something new. */
async function notice(db, link) {
  const { reply } = await one(
    db,
    `select public.enqueue_bank_sync_job_v1($1, 'plaid', 'plaid_transactions_webhook', 'transactions_sync', $2, $3, '{}', true) as reply`,
    [link.id, `transactions_sync:${link.id}`, newId()],
  );
  return reply;
}

/** What bank-sync-processor asks for: its follow-up and its recovery scan. */
const enqueue = async (db, link, source) =>
  (
    await one(
      db,
      `select public.enqueue_bank_sync_job_v1($1, 'plaid', $2, 'transactions_sync', $3, null, '{}', false) as reply`,
      [link.id, source, `transactions_sync:${link.id}`],
    )
  ).reply.enqueued;

const claim = (db, processor = newId()) =>
  rows(db, "select * from public.claim_pending_sync_jobs(3, $1)", [processor]);

const jobs = (db, link) =>
  rows(
    db,
    "select status, trigger_source from public.bank_sync_jobs where bank_connection_id = $1 order by created_at, id",
    [link.id],
  );

const clock = async (db) =>
  (await one(db, "select clock_timestamp() as now")).now;

/**
 * One run of bank-sync-processor in its real order. `at` runs what happens
 * between two steps. Returns when each sync began to read the bank.
 */
async function tick(db, link, at = {}) {
  let [job] = await claim(db);
  if (!job) {
    // The recovery scan takes a link whose mark is set.
    if ((await storedLink(db, link)).needs_resync)
      await enqueue(db, link, "scheduled_recovery");
    [job] = await claim(db);
    if (!job) return null;
  }
  await at.claimed?.();
  const sync = await startSync(db, link);
  assert.equal(sync.locked, true);
  await at.started?.();
  const read = await clock(db);
  await at.fetched?.();
  await applySync(db, link, sync);
  await at.applied?.();
  await endSync(db, link, sync);
  await db.query(
    "update public.bank_sync_jobs set status = 'completed', processing_started_at = null, processed_at = now() where id = $1 and status = 'processing'",
    [job.id],
  );
  await at.completed?.();
  const { needs_resync: requested } = await storedLink(db, link);
  await at.looked?.();
  if (requested) await enqueue(db, link, "post_processing_resync");
  return read;
}

/** Runs the scheduler until nothing is left to do. */
async function quiet(db, link) {
  const reads = [];
  for (let round = 0; round < 6; round += 1) {
    const read = await tick(db, link);
    if (!read) return reads;
    reads.push(read);
  }
  assert.fail("the link never stops syncing");
}

const MOMENTS = [
  "before",
  "claimed",
  "started",
  "fetched",
  "applied",
  "completed",
  "looked",
  "after",
];

test("a notice at any moment is seen by a sync, and then the link is quiet", async (t) => {
  const db = await fullSchema(t);
  // Every place for two notices around one running sync, also both at once.
  for (const [index, first] of MOMENTS.entries()) {
    for (const second of MOMENTS.slice(index)) {
      const link = await bankLink(db);
      const arrivals = [];
      const arrive = async () => {
        arrivals.push(await clock(db));
        await notice(db, link);
        // The clock of this database counts in milliseconds.
        await db.query("select pg_sleep(0.003)");
      };
      const at = {};
      for (const moment of [first, second]) {
        const before = at[moment];
        at[moment] = async () => {
          await before?.();
          await arrive();
        };
      }
      const label = `${first} + ${second}`;
      // The sync all of this happens around has its own reason to run.
      await enqueue(db, link, "scheduled_recovery");
      await at.before?.();
      const reads = [await tick(db, link, at)];
      await at.after?.();
      reads.push(...(await quiet(db, link)));
      for (const arrival of arrivals) {
        assert.ok(
          reads.some((read) => read > arrival),
          `${label}: no sync read the bank after the notice`,
        );
      }
      assert.ok(reads.length <= 3, `${label}: ${reads.length} syncs`);
      if (second === "claimed" || second === "before") {
        assert.equal(reads.length, 1, `${label}: the first sync saw it all`);
      }
      const stored = await storedLink(db, link);
      assert.equal(stored.needs_resync, false, label);
      assert.deepEqual(
        [...new Set((await jobs(db, link)).map(({ status }) => status))],
        ["completed"],
        label,
      );
      assert.equal(await tick(db, link), null, `${label}: quiet`);
    }
  }
});

test("notices in a group need one sync and leave no mark", async (t) => {
  const db = await fullSchema(t);
  const link = await bankLink(db);
  assert.deepEqual(await notice(db, link), {
    enqueued: true,
    duplicate: false,
    needs_resync_queued: false,
  });
  for (let more = 0; more < 3; more += 1) {
    assert.deepEqual(await notice(db, link), {
      enqueued: false,
      duplicate: true,
      needs_resync_queued: false,
    });
  }
  assert.equal((await storedLink(db, link)).needs_resync, false);
  assert.equal((await quiet(db, link)).length, 1);
});

test("a job that runs, waits after a failure or belongs to another link does not swallow a notice", async (t) => {
  const db = await fullSchema(t);
  const marked = async (link) => {
    const reply = await notice(db, link);
    assert.equal(reply.needs_resync_queued, true);
    assert.equal((await storedLink(db, link)).needs_resync, true);
  };

  const running = await bankLink(db);
  await notice(db, running);
  assert.equal((await claim(db)).length, 1);
  await marked(running);
  await db.query(
    "update public.bank_sync_jobs set status = 'completed' where bank_connection_id = $1",
    [running.id],
  );

  // The job may give up in the end: its notice must not go with it.
  const waiting = await bankLink(db);
  await notice(db, waiting);
  await db.query(
    "update public.bank_sync_jobs set attempt_count = 1, next_attempt_at = now() + interval '5 minutes' where bank_connection_id = $1",
    [waiting.id],
  );
  await marked(waiting);

  // A cursor reset has a job of its own kind; it is no transactions sync.
  const resetting = await bankLink(db);
  await db.query(
    `select public.enqueue_bank_sync_job_v1($1, 'plaid', 'invalid_cursor_recovery', 'invalid_cursor_recovery', $2, null, '{}', true)`,
    [resetting.id, `invalid_cursor_recovery:${resetting.id}`],
  );
  assert.equal((await notice(db, resetting)).enqueued, true);
});

test("a sync that stored nothing leaves the request standing", async (t) => {
  const db = await fullSchema(t);

  // It failed, or the function was stopped, after the notice came in.
  const failed = await bankLink(db);
  await enqueue(db, failed, "scheduled_recovery");
  const [job] = await claim(db);
  const lost = await startSync(db, failed);
  await notice(db, failed);
  await endSync(db, failed, lost);
  await db.query(
    "update public.bank_sync_jobs set status = 'pending', attempt_count = 1, next_attempt_at = now() - interval '1 second' where id = $1",
    [job.id],
  );
  assert.equal((await storedLink(db, failed)).needs_resync, true);
  // The next attempt began after the notice, so it serves the request.
  assert.equal((await quiet(db, failed)).length, 1);
  assert.equal((await storedLink(db, failed)).needs_resync, false);

  // Plaid had nothing ready yet.
  const early = await bankLink(db);
  const sync = await startSync(db, early);
  await db.query(
    "update public.bank_connections set needs_resync = true where id = $1",
    [early.id],
  );
  await applySync(db, early, sync, { ready: false });
  assert.equal((await storedLink(db, early)).needs_resync, true);
});

test("a crashed sync is taken up again and the notice of that time with it", async (t) => {
  const db = await fullSchema(t);
  const link = await bankLink(db);
  await notice(db, link);
  const [job] = await claim(db);
  await startSync(db, link);
  await notice(db, link);
  // Nothing ends the job or gives the lock back. No second worker starts.
  assert.deepEqual(await claim(db), []);
  await db.query(
    "update public.bank_sync_jobs set processing_started_at = now() - interval '61 minutes' where id = $1",
    [job.id],
  );
  await db.query(
    "update public.bank_sync_locks set locked_until = now() - interval '45 minutes' where bank_connection_id = $1",
    [link.id],
  );
  assert.equal(
    (await one(db, "select public.release_stuck_sync_jobs(60) as released"))
      .released,
    1,
  );
  await db.query(
    "update public.bank_sync_jobs set next_attempt_at = now() where id = $1",
    [job.id],
  );
  assert.equal((await quiet(db, link)).length, 1);
  assert.equal((await storedLink(db, link)).needs_resync, false);
});

test("of two workers one syncs a link, and a late one changes nothing", async (t) => {
  const db = await fullSchema(t);
  const link = await bankLink(db);
  await notice(db, link);
  assert.equal((await claim(db)).length, 1);
  assert.deepEqual(await claim(db), [], "one worker at a time");
  const slow = await startSync(db, link);
  assert.equal(
    (await startSync(db, link)).locked,
    false,
    "the link is locked for a second sync",
  );
  // The slow one loses its lock, another sync takes over and finishes.
  await db.query(
    "update public.bank_sync_locks set locked_until = now() - interval '1 second' where bank_connection_id = $1",
    [link.id],
  );
  const quick = await startSync(db, link);
  assert.equal(quick.locked, true);
  await notice(db, link);
  await applySync(db, link, quick);
  await endSync(db, link, quick);
  await assert.rejects(applySync(db, link, slow), /generation changed/);
  const stored = await storedLink(db, link);
  assert.deepEqual(
    [stored.cursor_generation, stored.needs_resync],
    [1, true],
    "the notice came after the second sync began",
  );
});

test("a new sign-in and a cursor reset during a sync are remembered as well", async (t) => {
  const db = await fullSchema(t);
  // complete_plaid_update_mode_v1 and reset_invalid_plaid_cursor_v1 set the
  // mark themselves.
  for (const during of [false, true]) {
    const link = await bankLink(db);
    const request = () =>
      db.query(
        "update public.bank_connections set needs_resync = true, updated_at = now() where id = $1",
        [link.id],
      );
    if (!during) await request();
    const sync = await startSync(db, link);
    if (during) await request();
    await applySync(db, link, sync);
    assert.equal((await storedLink(db, link)).needs_resync, during);
  }
});

test("a mark from before this change goes away with the next sync", async (t) => {
  const db = await fullSchema(t);
  const link = await bankLink(db, { needs_resync: true });
  assert.equal((await storedLink(db, link)).resync_requested_at, null);
  assert.equal((await quiet(db, link)).length, 1);
  assert.equal((await storedLink(db, link)).needs_resync, false);
});

test("clients cannot run what only the server may", async (t) => {
  const db = await fullSchema(t);
  const functions = [
    "public.apply_plaid_sync_batch_v1",
    "public.enqueue_bank_sync_job_v1",
    "public.note_bank_resync_request_v1",
  ];
  for (const name of functions) {
    const rights = await one(
      db,
      `select has_function_privilege('anon', oid, 'execute') as anon,
        has_function_privilege('authenticated', oid, 'execute') as authenticated
      from pg_proc where oid = to_regproc($1)`,
      [name],
    );
    assert.deepEqual(rights, { anon: false, authenticated: false }, name);
  }
  assert.equal(
    (
      await one(
        db,
        "select has_function_privilege('service_role', to_regproc('public.enqueue_bank_sync_job_v1'), 'execute') as server",
      )
    ).server,
    true,
  );
});
