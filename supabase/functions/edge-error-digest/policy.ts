// Notification policy of the Edge Error Digest. Pure: decisions depend only on
// the rows of this run, the same fingerprints' rows from the last 24 hours and
// the clock.

export type DigestSeverity = "critical" | "error" | "warning" | "expected";

export interface DigestRow {
  id: number;
  window_start: string;
  function_name: string;
  fingerprint: string;
  count: number;
  notified_count: number | null;
  first_seen_at: string;
  last_seen_at: string;
  sample_message: string | null;
  sample_stack: string | null;
  sample_context: Record<string, unknown> | null;
  severity: string | null;
  error_code: string | null;
  phase: string | null;
  retryable: boolean | null;
  recovery: string | null;
  persistence: string | null;
  backend_revision: string | null;
  affected_user_hashes: string[] | null;
  notified_at: string | null;
}

export interface AlertPolicy {
  /** A critical fingerprint is emailed again after this many minutes. */
  criticalRenotifyMinutes: number;
  /** An error fingerprint still occurring is emailed again after this. */
  errorRenotifyHours: number;
  /** New occurrences that re-alert an error before errorRenotifyHours. */
  errorSpikeCount: number;
  warningHourlyCount: number;
  warningAffectedUsers: number;
  /** Five-minute windows with occurrences in 24 hours (24 = two hours). */
  warningPersistentWindows: number;
  warningRenotifyHours: number;
  expectedDailyCount: number;
  expectedAffectedUsers: number;
  expectedRenotifyHours: number;
  /** Non-critical digests per hour; later ones wait for the next hour. */
  maxDigestsPerHour: number;
  retentionDays: number;
}

export const DEFAULT_ALERT_POLICY: AlertPolicy = {
  criticalRenotifyMinutes: 30,
  errorRenotifyHours: 6,
  errorSpikeCount: 50,
  warningHourlyCount: 20,
  warningAffectedUsers: 10,
  warningPersistentWindows: 24,
  warningRenotifyHours: 6,
  expectedDailyCount: 200,
  expectedAffectedUsers: 50,
  expectedRenotifyHours: 24,
  maxDigestsPerHour: 12,
  retentionDays: 8,
};

/** Reads EDGE_ERROR_ALERT_POLICY (JSON); invalid values keep the default. */
export function readAlertPolicy(raw: string | null | undefined): AlertPolicy {
  if (!raw) return DEFAULT_ALERT_POLICY;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_ALERT_POLICY;
  }
  if (!parsed || typeof parsed !== "object") return DEFAULT_ALERT_POLICY;
  const overrides = parsed as Record<string, unknown>;
  const policy = { ...DEFAULT_ALERT_POLICY };
  for (const key of Object.keys(policy) as Array<keyof AlertPolicy>) {
    const value = overrides[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      policy[key] = value;
    }
  }
  return policy;
}

// Rows recorded by functions deployed before severities existed. These
// messages were excluded from the digest outright; they are now counted as
// what they are and alert only when frequent.
const LEGACY_SEVERITY_BY_MESSAGE = new Map<string, DigestSeverity>([
  [
    "Transferred App Store Lifetime ownership did not revoke the expected previous entitlement",
    "expected",
  ],
  [
    "The image is taking longer than expected to process. Please try again with a clearer photo.",
    "warning",
  ],
  [
    "The file is taking longer than expected to process. Please try again with a smaller file or send a clear photo instead.",
    "warning",
  ],
  [
    "The audio is taking longer than expected to process. Please try again by speaking clearly.",
    "warning",
  ],
  [
    '{"code":"PGRST116","details":"The result contains 0 rows","hint":null,"message":"JSON object requested, multiple (or no) rows returned"}',
    "expected",
  ],
  ["Bank sync transport failed after retries", "warning"],
]);

export function effectiveSeverity(row: DigestRow): DigestSeverity {
  if (
    row.severity === "critical" ||
    row.severity === "error" ||
    row.severity === "warning" ||
    row.severity === "expected"
  ) {
    return row.severity;
  }
  // Recorded through the original RPC (functions deployed before the
  // migration): the reporter put the severity in the context.
  const fromContext = row.sample_context?.severity;
  if (
    fromContext === "critical" ||
    fromContext === "error" ||
    fromContext === "warning" ||
    fromContext === "expected"
  ) {
    return fromContext;
  }
  return LEGACY_SEVERITY_BY_MESSAGE.get(row.sample_message ?? "") ?? "error";
}

export interface IncidentDecision {
  functionName: string;
  fingerprint: string;
  severity: DigestSeverity;
  notify: boolean;
  reason: string;
  /** Rows of this run, including rows of the still-open window. */
  rows: DigestRow[];
  /** Occurrences not yet included in any email. */
  newCount: number;
  count1h: number;
  count24h: number;
  users24h: number;
  windows24h: number;
  firstSeenAt: string;
  lastSeenAt: string;
  lastNotifiedAt: string | null;
}

export function decideIncidents(
  batch: DigestRow[],
  history: DigestRow[],
  policy: AlertPolicy,
  now: Date,
  suppressed: ReadonlySet<number> = new Set(),
): IncidentDecision[] {
  const batchIds = new Set(batch.map((row) => row.id));
  const groups = new Map<string, DigestRow[]>();
  for (const row of batch) {
    const key = incidentKey(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const historyByKey = new Map<string, DigestRow[]>();
  const dayAgo = now.getTime() - 24 * HOUR;
  for (const row of history) {
    if (batchIds.has(row.id)) continue;
    if (Date.parse(row.window_start) < dayAgo) continue;
    const key = incidentKey(row);
    if (!groups.has(key)) continue;
    historyByKey.set(key, [...(historyByKey.get(key) ?? []), row]);
  }

  return [...groups.entries()].map(([key, rows]) => {
    const all = [...rows, ...(historyByKey.get(key) ?? [])];
    const reported = rows
      .map(effectiveSeverity)
      .sort((a, b) => SEVERITY_ORDER[b] - SEVERITY_ORDER[a])[0];
    // A capture whose save is confirmed recovered is a warning: it alerts
    // only when it becomes frequent.
    const severity =
      rows.every((row) => suppressed.has(row.id)) &&
      SEVERITY_ORDER[reported] > SEVERITY_ORDER.warning
        ? "warning"
        : reported;
    const newCount = rows.reduce(
      (sum, row) => sum + Math.max(0, row.count - (row.notified_count ?? 0)),
      0,
    );
    const hourAgo = now.getTime() - HOUR;
    const count1h = all
      .filter((row) => Date.parse(row.window_start) >= hourAgo)
      .reduce((sum, row) => sum + row.count, 0);
    const count24h = all.reduce((sum, row) => sum + row.count, 0);
    const users = new Set(all.flatMap((row) => row.affected_user_hashes ?? []));
    const windows = new Set(all.map((row) => Date.parse(row.window_start)));
    const lastNotifiedAt = latest(all.map((row) => row.notified_at));
    const base = {
      functionName: rows[0].function_name,
      fingerprint: rows[0].fingerprint,
      severity,
      rows,
      newCount,
      count1h,
      count24h,
      users24h: users.size,
      windows24h: windows.size,
      firstSeenAt:
        earliest(all.map((row) => row.first_seen_at)) ?? rows[0].first_seen_at,
      lastSeenAt:
        latest(all.map((row) => row.last_seen_at)) ?? rows[0].last_seen_at,
      lastNotifiedAt,
    };
    if (newCount <= 0) {
      return { ...base, notify: false, reason: "already_notified" };
    }
    const sinceNotified = lastNotifiedAt
      ? now.getTime() - Date.parse(lastNotifiedAt)
      : Infinity;
    return { ...base, ...decide(base, sinceNotified, policy) };
  });
}

function decide(
  incident: {
    severity: DigestSeverity;
    newCount: number;
    count1h: number;
    count24h: number;
    users24h: number;
    windows24h: number;
    lastNotifiedAt: string | null;
  },
  sinceNotified: number,
  policy: AlertPolicy,
): { notify: boolean; reason: string } {
  const notifiedBefore = incident.lastNotifiedAt !== null;
  switch (incident.severity) {
    case "critical":
      if (sinceNotified >= policy.criticalRenotifyMinutes * MINUTE) {
        return {
          notify: true,
          reason: notifiedBefore ? "critical_persisting" : "critical",
        };
      }
      return { notify: false, reason: "critical_recently_notified" };
    case "error":
      if (!notifiedBefore) return { notify: true, reason: "new_error" };
      if (sinceNotified >= policy.errorRenotifyHours * HOUR) {
        return { notify: true, reason: "error_persisting" };
      }
      if (incident.newCount >= policy.errorSpikeCount) {
        return { notify: true, reason: "error_spike" };
      }
      return { notify: false, reason: "error_recently_notified" };
    case "warning": {
      const trigger =
        incident.count1h >= policy.warningHourlyCount
          ? "warning_frequent"
          : incident.users24h >= policy.warningAffectedUsers
            ? "warning_widespread"
            : incident.windows24h >= policy.warningPersistentWindows
              ? "warning_persistent"
              : null;
      if (!trigger) return { notify: false, reason: "warning_below_threshold" };
      if (sinceNotified >= policy.warningRenotifyHours * HOUR) {
        return { notify: true, reason: trigger };
      }
      return { notify: false, reason: "warning_recently_notified" };
    }
    case "expected": {
      const regression =
        incident.count24h >= policy.expectedDailyCount ||
        incident.users24h >= policy.expectedAffectedUsers;
      if (!regression) {
        return { notify: false, reason: "expected_below_threshold" };
      }
      if (sinceNotified >= policy.expectedRenotifyHours * HOUR) {
        return { notify: true, reason: "expected_regression_volume" };
      }
      return { notify: false, reason: "expected_recently_notified" };
    }
  }
}

export function incidentKey(
  row: Pick<DigestRow, "function_name" | "fingerprint">,
) {
  return `${row.function_name}\u0000${row.fingerprint}`;
}

export const SEVERITY_ORDER: Record<DigestSeverity, number> = {
  expected: 1,
  warning: 2,
  error: 3,
  critical: 4,
};

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function latest(values: Array<string | null>): string | null {
  let result: string | null = null;
  for (const value of values) {
    if (value && (!result || Date.parse(value) > Date.parse(result))) {
      result = value;
    }
  }
  return result;
}

function earliest(values: Array<string | null>): string | null {
  let result: string | null = null;
  for (const value of values) {
    if (value && (!result || Date.parse(value) < Date.parse(result))) {
      result = value;
    }
  }
  return result;
}
