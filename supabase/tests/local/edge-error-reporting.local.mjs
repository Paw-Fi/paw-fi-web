import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, literal, sql, sqlJson } from "./edge-http.mjs";

// Edge error alerting against the real schema: record_edge_error_aggregate_v2
// aggregation, the user hash shared with shared/edge-error-alert.ts, and the
// digest's severity decisions (dry run: no claim, email or state change).
// Synthetic function names keep each run's rows apart from real reports.

const internal = () => ({ headers: { "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET } });
const FIVE_MINUTES = 5 * 60_000;
const windowAt = (ms) => new Date(Math.floor(ms / FIVE_MINUTES) * FIVE_MINUTES).toISOString();

async function record({ window, fn, fingerprint, severity, users = [null], times = 1, notifiedAt = null }) {
  for (const user of users) {
    await sql(`select public.record_edge_error_aggregate_v2(
        ${literal(window)}::timestamptz, ${literal(fn)}, ${literal(fingerprint)}, 'Synthetic failure', '',
        '{"phase":"synthetic"}'::jsonb, ${literal(severity)}, 'SYNTHETIC', 'synthetic', false, null, null, null,
        ${user ? `public.edge_error_user_hash(${literal(user)})` : "null"})
      from generate_series(1, ${times})`);
  }
  if (notifiedAt) {
    await sql(`update public.edge_error_aggregates set notified_at = ${literal(notifiedAt)}::timestamptz,
        notified_count = count, digested_at = ${literal(notifiedAt)}::timestamptz
      where function_name = ${literal(fn)} and fingerprint = ${literal(fingerprint)}
        and window_start = ${literal(window)}::timestamptz`);
  }
}

test("contracts: edge-error-digest refuses callers without the internal secret", { timeout: 120_000 }, async () => {
  assert(process.env.MONEKO_LOCAL_INTERNAL_SECRET, "the runner provides a synthetic internal secret");
  const user = await actor();
  const refusedUser = await call(user, "edge-error-digest", { dryRun: true });
  assert.equal(refusedUser.status, 401, refusedUser.text.slice(0, 200));
  const wrongSecret = await call(user, "edge-error-digest", { dryRun: true },
    { headers: { "X-Moneko-Internal-Key": "not-the-secret" } });
  assert.equal(wrongSecret.status, 401);
  const allowed = await call(user, "edge-error-digest", { dryRun: true }, internal());
  assert.equal(allowed.status, 200, allowed.text.slice(0, 300));
  assert.equal(allowed.body.sent, false);
});

test("regression: edge error aggregates are counted per fingerprint and decided by severity (\"edge-error-digest\" dry run)", { timeout: 180_000 }, async () => {
  const user = await actor();
  const fn = `qa-alerting-${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  const closed = windowAt(now - 2 * 24 * 3_600_000);
  const open = windowAt(now);
  const hourAgo = windowAt(now - 3_600_000);
  const [userA, userB] = [randomUUID(), randomUUID()];

  // The hash is the same in SQL and in the reporter (pinned value).
  assert.deepEqual(await sqlJson(`select public.edge_error_user_hash('00000000-0000-4000-8000-0000000000aa') as hash`),
    [{ hash: "e8761072d36e9011" }]);
  await assert.rejects(() => record({ window: closed, fn, fingerprint: "bad", severity: "info" }));

  await record({ window: closed, fn, fingerprint: "critical", severity: "critical" });
  await record({ window: open, fn, fingerprint: "open-critical", severity: "critical" });
  await record({ window: open, fn, fingerprint: "open-error", severity: "error" });
  await record({ window: closed, fn, fingerprint: "error", severity: "error", users: [userA, userB, userA] });
  await record({ window: closed, fn, fingerprint: "warning", severity: "warning", times: 2 });
  await record({ window: closed, fn, fingerprint: "expected", severity: "expected" });
  await record({ window: closed, fn, fingerprint: "expected-burst", severity: "expected", times: 250 });
  await record({ window: hourAgo, fn, fingerprint: "renotified", severity: "error", notifiedAt: new Date(now - 3_600_000).toISOString() });
  await record({ window: closed, fn, fingerprint: "renotified", severity: "error" });

  const [aggregated] = await sqlJson(`select count::int, cardinality(affected_user_hashes) as users
    from public.edge_error_aggregates where function_name = ${literal(fn)} and fingerprint = 'error'`);
  assert.deepEqual(aggregated, { count: 3, users: 2 });

  const reply = await call(user, "edge-error-digest", { dryRun: true }, internal());
  assert.equal(reply.status, 200, reply.text.slice(0, 300));
  const decided = Object.fromEntries(reply.body.decisions
    .filter((decision) => decision.functionName === fn)
    .map((decision) => [decision.fingerprint, [decision.severity, decision.notify, decision.reason]]));
  assert.deepEqual(decided, {
    critical: ["critical", true, "critical"],
    "open-critical": ["critical", true, "critical"],
    error: ["error", true, "new_error"],
    warning: ["warning", false, "warning_below_threshold"],
    expected: ["expected", false, "expected_below_threshold"],
    "expected-burst": ["expected", true, "expected_regression_volume"],
    renotified: ["error", false, "error_recently_notified"],
  }, "an error in the still-open window waits for the window to close");

  // A dry run changes nothing.
  assert.deepEqual(await sqlJson(`select fingerprint from public.edge_error_aggregates
    where function_name = ${literal(fn)} and digested_at is not null order by fingerprint`), [{ fingerprint: "renotified" }]);
});
