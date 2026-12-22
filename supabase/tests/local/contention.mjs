import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { localPsqlArgs } from "./actors.mjs";

// Real contention on the disposable database: a psql session holds a row lock
// (`lockSql` must select `:'fixture_id'`), every write request is started, and
// the lock is released only after pg_blocking_pids shows all of them queued
// behind it. Same pattern as transactions.local.mjs.
export async function withOpenFixtureTransaction(sql, fixtureId, check) {
  const lock = spawn("psql", [...localPsqlArgs(), "-v", `fixture_id=${fixtureId}`],
    { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(lock, "close");
  const lines = createInterface({ input: lock.stdout })[Symbol.asyncIterator]();
  try {
    lock.stdin.write(`
      begin;
      set local statement_timeout = '10s';
      set local idle_in_transaction_session_timeout = '30s';
      set local application_name = 'moneko-local-write-lock';
      ${sql}
    `);
    assert.equal((await lines.next()).value, fixtureId);
    return await check(async (action) => {
      assert(action === "commit" || action === "rollback");
      lock.stdin.end(`${action};\n`);
      assert.equal((await closed)[0], 0);
    });
  } finally {
    if (lock.exitCode === null && lock.signalCode === null) lock.kill();
    await closed;
  }
}

export async function overlapWrites(lockSql, fixtureId, writeRequests) {
  let pending;
  try {
    return await withOpenFixtureTransaction(lockSql, fixtureId, async (finish) => {
      pending = Promise.allSettled(writeRequests.map((request) => request()));
      const blockedSql = `
        with recursive blocked(pid) as (
          select pid from pg_stat_activity where application_name = 'moneko-local-write-lock'
          union
          select a.pid from pg_stat_activity a join blocked b
            on b.pid = any(pg_blocking_pids(a.pid))
        )
        select count(*) - 1 from blocked;
      `;
      let waiting = 0;
      const deadline = Date.now() + 15_000;
      while (waiting < writeRequests.length && Date.now() < deadline) {
        const { stdout } = await promisify(execFile)("psql", [...localPsqlArgs(), "-c", blockedSql], { timeout: 3000 });
        waiting = Number(stdout.trim());
        if (waiting < writeRequests.length) await delay(50);
      }
      assert.equal(waiting, writeRequests.length, "all requests must queue behind the fixture's lock");
      await finish("commit");
      return (await pending).map((result) => {
        if (result.status === "rejected") throw result.reason;
        return result.value;
      });
    });
  } finally {
    await pending;
  }
}
