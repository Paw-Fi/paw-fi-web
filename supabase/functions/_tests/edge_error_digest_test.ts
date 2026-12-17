/// <reference lib="deno.ns" />

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";

import {
  type DigestEmail,
  type DigestStore,
  floorToFiveMinuteWindow,
  type RowMark,
  runEdgeErrorDigest,
} from "../edge-error-digest/digest.ts";
import {
  DEFAULT_ALERT_POLICY,
  type DigestRow,
  readAlertPolicy,
} from "../edge-error-digest/policy.ts";

const NOW = new Date("2026-12-17T12:02:30.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const windowAgo = (ms: number) =>
  floorToFiveMinuteWindow(new Date(NOW.getTime() - ms)).toISOString();
const CLOSED = windowAgo(5 * MINUTE);
const OPEN = windowAgo(0);

let nextId = 1;
function row(overrides: Partial<DigestRow> = {}): DigestRow {
  return {
    id: nextId++,
    window_start: CLOSED,
    function_name: "save-expense",
    fingerprint: "fp-error",
    count: 1,
    notified_count: 0,
    first_seen_at: CLOSED,
    last_seen_at: CLOSED,
    sample_message: "Insert failed",
    sample_stack: "",
    sample_context: { phase: "insert" },
    severity: "error",
    error_code: "INSERT_FAILED",
    phase: "insert",
    retryable: false,
    recovery: null,
    persistence: "not_persisted",
    backend_revision: "ref_fn_42",
    affected_user_hashes: ["u1"],
    notified_at: null,
    ...overrides,
  };
}

interface Memory {
  rows: Array<
    DigestRow & { digested_at: string | null; decision: string | null }
  >;
  windows: Map<string, { status: string; lastError: string | null }>;
  deliveries: Array<{ status: string; kind: string; at: string }>;
  emails: DigestEmail[];
  failures: Array<{ code: string }>;
}

function memoryStore(
  memory: Memory,
  recovered = new Set<number>(),
): DigestStore {
  const undigested = () => memory.rows.filter((r) => !r.digested_at);
  return {
    listPendingWindows(before, limit) {
      return Promise.resolve(
        [
          ...new Set(
            undigested()
              .filter((r) => Date.parse(r.window_start) < Date.parse(before))
              .map((r) => r.window_start),
          ),
        ]
          .sort()
          .slice(0, limit),
      );
    },
    claimWindow(windowStart) {
      const current = memory.windows.get(windowStart);
      if (current?.status === "sent" || current?.status === "sending") {
        return Promise.resolve(false);
      }
      memory.windows.set(windowStart, { status: "sending", lastError: null });
      return Promise.resolve(true);
    },
    setWindowStatus(windowStart, status, lastError = null) {
      memory.windows.set(windowStart, { status, lastError });
      return Promise.resolve();
    },
    loadRows(windows) {
      return Promise.resolve(
        undigested()
          .filter((r) => windows.includes(r.window_start))
          .map((r) => ({ ...r })),
      );
    },
    loadOpenCriticalRows(windowStart) {
      return Promise.resolve(
        undigested()
          .filter(
            (r) =>
              r.window_start === windowStart &&
              r.severity === "critical" &&
              r.count > (r.notified_count ?? 0),
          )
          .map((r) => ({ ...r })),
      );
    },
    loadHistory(keys, since) {
      const wanted = new Set(
        keys.map((k) => `${k.function_name}|${k.fingerprint}`),
      );
      return Promise.resolve(
        memory.rows
          .filter(
            (r) =>
              wanted.has(`${r.function_name}|${r.fingerprint}`) &&
              Date.parse(r.window_start) >= Date.parse(since),
          )
          .map((r) => ({ ...r })),
      );
    },
    markRows(marks: RowMark[], at) {
      for (const mark of marks) {
        const stored = memory.rows.find((r) => r.id === mark.id)!;
        stored.decision = mark.decision;
        if (mark.digested) stored.digested_at = at;
        if (mark.notifiedCount !== null) {
          stored.notified_at = at;
          stored.notified_count = mark.notifiedCount;
        }
      }
      return Promise.resolve();
    },
    deliveryStats(since) {
      const recent = memory.deliveries.filter((d) => d.at >= since).reverse();
      let failedSinceLastSent = 0;
      for (const delivery of recent) {
        if (delivery.status === "sent") break;
        if (delivery.status === "failed") failedSinceLastSent++;
      }
      return Promise.resolve({
        sentDigests: recent.filter(
          (d) => d.status === "sent" && d.kind === "digest",
        ).length,
        failedSinceLastSent,
      });
    },
    recordDelivery(delivery) {
      memory.deliveries.push({
        status: delivery.status,
        kind: delivery.kind,
        at: NOW.toISOString(),
      });
      return Promise.resolve();
    },
    purge(before) {
      memory.rows = memory.rows.filter(
        (r) => Date.parse(r.window_start) >= Date.parse(before),
      );
      return Promise.resolve();
    },
    isRecoveredCapture(candidate) {
      return Promise.resolve(recovered.has(candidate.id));
    },
  };
}

function setup(rows: DigestRow[]): Memory {
  return {
    rows: rows.map((r) => ({ ...r, digested_at: null, decision: null })),
    windows: new Map(),
    deliveries: [],
    emails: [],
    failures: [],
  };
}

async function run(
  memory: Memory,
  options: {
    now?: Date;
    sendOk?: boolean;
    recovered?: Set<number>;
    dryRun?: boolean;
  } = {},
) {
  return await runEdgeErrorDigest({
    store: memoryStore(memory, options.recovered),
    policy: DEFAULT_ALERT_POLICY,
    now: options.now ?? NOW,
    environment: "test",
    dryRun: options.dryRun,
    sendEmail: (email) => {
      if (options.sendOk === false) {
        return Promise.resolve({ ok: false, error: "resend_500:down" });
      }
      memory.emails.push(email);
      return Promise.resolve({ ok: true });
    },
    reportFailure: (input) => {
      memory.failures.push({ code: input.code });
      return Promise.resolve(true);
    },
  });
}

Deno.test("a new error is emailed once, aggregated, then marked", async () => {
  const memory = setup([
    row({ count: 3, affected_user_hashes: ["u1", "u2"] }),
    row({
      window_start: windowAgo(10 * MINUTE),
      count: 2,
      affected_user_hashes: ["u1"],
    }),
  ]);
  const result = await run(memory);
  assertEquals([result.notified, result.sent], [1, true]);
  assertEquals(memory.emails.length, 1);
  const email = memory.emails[0];
  assertEquals(email.subject, "[Moneko][test][Edge Errors] 1 errors");
  for (const expected of [
    "new_occurrences: 5",
    "affected_users_24h: 2",
    "code: INSERT_FAILED",
    "backend_revision: ref_fn_42",
    "why: new_error",
  ]) {
    assertEquals(email.text.includes(expected), true, expected);
  }
  assertEquals(
    memory.rows.every((r) => r.digested_at && r.notified_count === r.count),
    true,
  );
  assertEquals(
    [...memory.windows.values()].every((w) => w.status === "sent"),
    true,
  );

  // Nothing new: the next run sends nothing.
  assertEquals((await run(memory)).sent, false);
  assertEquals(memory.emails.length, 1);
});

Deno.test(
  "a persisting error is re-sent after the quiet period or on a spike",
  async () => {
    const notified = row({
      window_start: windowAgo(2 * HOUR),
      notified_at: new Date(NOW.getTime() - 2 * HOUR).toISOString(),
      notified_count: 1,
    });
    const quiet = setup([notified, row()]);
    await run(quiet);
    assertEquals(quiet.emails.length, 0);
    assertEquals(quiet.rows[1].decision, "error_recently_notified");
    assertEquals(quiet.rows[1].digested_at !== null, true, "kept in history");

    const later = setup([
      {
        ...notified,
        notified_at: new Date(NOW.getTime() - 7 * HOUR).toISOString(),
        window_start: windowAgo(7 * HOUR),
      },
      row(),
    ]);
    await run(later);
    assertEquals(later.emails[0].text.includes("why: error_persisting"), true);

    const spike = setup([notified, row({ count: 60 })]);
    await run(spike);
    assertEquals(spike.emails[0].text.includes("why: error_spike"), true);
  },
);

Deno.test(
  "critical rows of the open window are emailed immediately and not twice",
  async () => {
    const memory = setup([
      row({
        window_start: OPEN,
        severity: "critical",
        fingerprint: "fp-crit",
        error_code: "PARTIAL_WRITE",
        count: 1,
      }),
    ]);
    await run(memory);
    assertEquals(memory.emails.length, 1);
    assertEquals(memory.emails[0].subject.includes("[CRITICAL]"), true);
    assertEquals(
      memory.rows[0].digested_at,
      null,
      "the open window keeps counting",
    );
    assertEquals(memory.rows[0].notified_count, 1);

    // Two more occurrences, then the window closes 10 minutes later.
    memory.rows[0].count = 3;
    const closedLater = new Date(NOW.getTime() + 10 * MINUTE);
    await run(memory, { now: closedLater });
    assertEquals(memory.emails.length, 1, "re-notified only after 30 minutes");
    assertEquals(memory.rows[0].decision, "critical_recently_notified");
    assertEquals(memory.rows[0].digested_at !== null, true);
  },
);

Deno.test(
  "warnings and expected refusals alert only at their thresholds",
  async () => {
    const quiet = setup([
      row({
        fingerprint: "w",
        severity: "warning",
        count: 5,
        recovery: "degraded",
      }),
      row({ fingerprint: "x", severity: "expected", count: 40 }),
    ]);
    await run(quiet);
    assertEquals(quiet.emails.length, 0);
    assertEquals(
      quiet.rows.map((r) => r.decision),
      ["warning_below_threshold", "expected_below_threshold"],
    );

    const frequent = setup([
      row({
        fingerprint: "w",
        severity: "warning",
        window_start: windowAgo(30 * MINUTE),
        count: 15,
      }),
      row({ fingerprint: "w", severity: "warning", count: 6 }),
    ]);
    await run(frequent);
    assertEquals(
      frequent.emails[0].text.includes("why: warning_frequent"),
      true,
    );

    const widespread = setup([
      row({
        fingerprint: "w",
        severity: "warning",
        affected_user_hashes: Array.from({ length: 10 }, (_, i) => `u${i}`),
        count: 10,
      }),
    ]);
    await run(widespread);
    assertEquals(
      widespread.emails[0].text.includes("why: warning_widespread"),
      true,
    );

    const persistent = setup(
      Array.from({ length: 24 }, (_, i) =>
        row({
          fingerprint: "w",
          severity: "warning",
          window_start: windowAgo((i + 1) * 5 * MINUTE),
        }),
      ),
    );
    await run(persistent);
    assertEquals(
      persistent.emails[0].text.includes("why: warning_persistent"),
      true,
    );

    const regression = setup([
      row({ fingerprint: "x", severity: "expected", count: 200 }),
    ]);
    await run(regression);
    assertEquals(
      regression.emails[0].subject,
      "[Moneko][test][Edge Errors] 1 expected refusals at regression volume",
    );
  },
);

Deno.test(
  "rows from older deployments keep their former exclusions as warnings",
  async () => {
    const memory = setup([
      row({
        severity: null,
        fingerprint: "legacy-bank",
        sample_message: "Bank sync transport failed after retries",
      }),
      row({
        severity: null,
        fingerprint: "legacy-error",
        sample_message: "Something broke",
      }),
    ]);
    await run(memory);
    assertEquals(memory.rows[0].decision, "warning_below_threshold");
    assertEquals(memory.rows[1].decision, "new_error");
  },
);

Deno.test("a recovered capture counts as a warning", async () => {
  const recoveredRow = row({
    function_name: "save-wallet-transaction",
    fingerprint: "cap",
  });
  const memory = setup([recoveredRow]);
  await run(memory, { recovered: new Set([recoveredRow.id]) });
  assertEquals(memory.emails.length, 0);
  assertEquals(memory.rows[0].decision, "warning_below_threshold");
});

Deno.test(
  "a failed delivery keeps everything for the next run and records itself",
  async () => {
    const memory = setup([row()]);
    const failed = await run(memory, { sendOk: false });
    assertEquals(failed.error, "delivery_failed");
    assertEquals(memory.rows[0].digested_at, null);
    assertEquals(memory.rows[0].notified_at, null);
    assertEquals([...memory.windows.values()][0].status, "failed");
    assertEquals(memory.failures, [{ code: "DIGEST_DELIVERY_FAILED" }]);

    // Recovery: the next run sends the same incident and mentions the failure.
    await run(memory);
    assertEquals(memory.emails.length, 1);
    assertEquals(
      memory.emails[0].text.includes("1 alert email attempt(s) failed"),
      true,
    );
    assertEquals(memory.rows[0].digested_at !== null, true);
  },
);

Deno.test(
  "non-critical digests are capped per hour; critical ones are not",
  async () => {
    const memory = setup([row()]);
    memory.deliveries = Array.from({ length: 12 }, () => ({
      status: "sent",
      kind: "digest",
      at: new Date(NOW.getTime() - 10 * MINUTE).toISOString(),
    }));
    const deferred = await run(memory);
    assertEquals(deferred.deferred, true);
    assertEquals(memory.emails.length, 0);
    assertEquals(memory.rows[0].digested_at, null);
    assertEquals([...memory.windows.values()][0].status, "pending");

    memory.rows.push({
      ...row({ severity: "critical", fingerprint: "crit" }),
      digested_at: null,
      decision: null,
    });
    await run(memory);
    assertEquals(memory.emails.length, 1);
    assertEquals(memory.emails[0].text.includes("== Critical (1)"), true);
    assertEquals(memory.emails[0].text.includes("== Errors (1)"), true);
  },
);

Deno.test("a dry run decides without changing anything", async () => {
  const memory = setup([row(), row({ fingerprint: "w", severity: "warning" })]);
  const result = await run(memory, { dryRun: true });
  assertEquals(
    result.decisions?.map((d) => [d.fingerprint, d.notify, d.reason]),
    [
      ["fp-error", true, "new_error"],
      ["w", false, "warning_below_threshold"],
    ],
  );
  assertEquals(memory.emails.length, 0);
  assertEquals(memory.windows.size, 0);
  assertEquals(
    memory.rows.every((r) => r.digested_at === null && r.decision === null),
    true,
  );
});

Deno.test("the policy accepts valid overrides only", () => {
  assertEquals(readAlertPolicy(null), DEFAULT_ALERT_POLICY);
  assertEquals(readAlertPolicy("not json"), DEFAULT_ALERT_POLICY);
  const policy = readAlertPolicy(
    JSON.stringify({
      warningHourlyCount: 5,
      errorRenotifyHours: -1,
      unknown: 3,
    }),
  );
  assertEquals(policy.warningHourlyCount, 5);
  assertEquals(
    policy.errorRenotifyHours,
    DEFAULT_ALERT_POLICY.errorRenotifyHours,
  );
});

Deno.test(
  "emails contain no user hashes or raw contexts beyond the sanitized sample",
  async () => {
    const memory = setup([
      row({ affected_user_hashes: ["hash-should-not-appear"] }),
    ]);
    await run(memory);
    assertEquals(
      memory.emails[0].html.includes("hash-should-not-appear"),
      false,
    );
    assertEquals(
      memory.emails[0].text.includes("hash-should-not-appear"),
      false,
    );
  },
);

Deno.test("a window is decided only after a grace period for late reports", async () => {
  // 12:02:30 - 90 s is still inside the 12:00 window's successor: the 11:55
  // window closed at 12:00 and is decided; at 12:01 it would not be yet.
  const justClosed = setup([row({ window_start: windowAgo(5 * MINUTE) })]);
  const early = await run(justClosed, { now: new Date("2026-12-17T12:01:00.000Z") });
  assertEquals([early.windows, justClosed.emails.length], [0, 0]);
  assertEquals(justClosed.rows[0].digested_at, null);
  await run(justClosed);
  assertEquals(justClosed.emails.length, 1);
});

Deno.test("rows recorded through the original RPC keep the severity from their context", async () => {
  const memory = setup([
    row({ severity: null, fingerprint: "legacy-expected", sample_context: { severity: "expected" } }),
    row({ severity: null, fingerprint: "legacy-warning", sample_context: { severity: "warning" } }),
  ]);
  await run(memory);
  assertEquals(memory.emails.length, 0);
  assertEquals(memory.rows.map((r) => r.decision), ["expected_below_threshold", "warning_below_threshold"]);
});
