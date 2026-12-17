import {
  type AlertPolicy,
  decideIncidents,
  type DigestRow,
  type DigestSeverity,
  incidentKey,
  type IncidentDecision,
  SEVERITY_ORDER,
} from "./policy.ts";

export interface RowMark {
  id: number;
  /** False for rows of the still-open window, which keep counting. */
  digested: boolean;
  /** Set when the row was included in an email. */
  notifiedCount: number | null;
  decision: string;
}

export interface DigestStore {
  /** Windows before `before` with undigested rows, oldest first. */
  listPendingWindows(before: string, limit: number): Promise<string[]>;
  claimWindow(windowStart: string): Promise<boolean>;
  setWindowStatus(
    windowStart: string,
    status: "pending" | "failed" | "sent",
    lastError?: string | null,
  ): Promise<void>;
  loadRows(windows: string[]): Promise<DigestRow[]>;
  /** Critical rows of the open window with occurrences not yet emailed. */
  loadOpenCriticalRows(windowStart: string): Promise<DigestRow[]>;
  loadHistory(
    keys: Array<{ function_name: string; fingerprint: string }>,
    since: string,
  ): Promise<DigestRow[]>;
  markRows(marks: RowMark[], at: string): Promise<void>;
  deliveryStats(
    since: string,
  ): Promise<{ sentDigests: number; failedSinceLastSent: number }>;
  recordDelivery(delivery: {
    status: "sent" | "failed";
    kind: "digest" | "critical";
    fingerprintCount: number;
    occurrenceCount: number;
    lastError: string | null;
  }): Promise<void>;
  purge(before: string): Promise<void>;
  isRecoveredCapture(row: DigestRow): Promise<boolean>;
}

export interface DigestEmail {
  subject: string;
  html: string;
  text: string;
}

export interface DigestDeps {
  store: DigestStore;
  sendEmail(email: DigestEmail): Promise<{ ok: boolean; error?: string }>;
  /** Records the digest's own failures; they reach the next email. */
  reportFailure(input: {
    error: unknown;
    code: string;
    phase: string;
  }): Promise<unknown>;
  policy: AlertPolicy;
  now: Date;
  environment: string;
  /** Decide only: no claim, email or state change. */
  dryRun?: boolean;
}

export interface DigestRunResult {
  windows: number;
  incidents: number;
  notified: number;
  sent: boolean;
  deferred?: boolean;
  error?: string;
  decisions?: Array<{
    functionName: string;
    fingerprint: string;
    severity: DigestSeverity;
    notify: boolean;
    reason: string;
    newCount: number;
    count24h: number;
    users24h: number;
  }>;
}

const MAX_WINDOWS_PER_RUN = 48;
const WINDOW_GRACE_MS = 90 * 1000;
const HOUR = 60 * 60 * 1000;

export async function runEdgeErrorDigest(
  deps: DigestDeps,
): Promise<DigestRunResult> {
  const { store, policy, now } = deps;
  const currentWindow = floorToFiveMinuteWindow(now).toISOString();
  // A report is stamped with its window before its write lands (up to the
  // reporter's timeout later): a window is decided only after a grace period.
  const settledBefore = floorToFiveMinuteWindow(
    new Date(now.getTime() - WINDOW_GRACE_MS),
  ).toISOString();
  const pending = await store.listPendingWindows(
    settledBefore,
    MAX_WINDOWS_PER_RUN,
  );
  const claimed: string[] = [];
  for (const windowStart of pending) {
    if (deps.dryRun || (await store.claimWindow(windowStart))) {
      claimed.push(windowStart);
    }
  }

  const batch = [
    ...(claimed.length ? await store.loadRows(claimed) : []),
    ...(await store.loadOpenCriticalRows(currentWindow)),
  ];
  if (!batch.length) {
    if (!deps.dryRun) {
      for (const windowStart of claimed) {
        await store.setWindowStatus(windowStart, "sent");
      }
      await store.purge(retentionCutoff(now, policy));
    }
    return { windows: claimed.length, incidents: 0, notified: 0, sent: false };
  }

  const keys = uniqueKeys(batch);
  const history = await store.loadHistory(
    keys,
    new Date(now.getTime() - 24 * HOUR).toISOString(),
  );
  const recovered = new Set<number>();
  for (const row of batch) {
    if (await store.isRecoveredCapture(row)) recovered.add(row.id);
  }
  const decisions = decideIncidents(batch, history, policy, now, recovered);
  const toNotify = decisions.filter((decision) => decision.notify);
  const summary = {
    windows: claimed.length,
    incidents: decisions.length,
    notified: toNotify.length,
  };
  if (deps.dryRun) {
    return {
      ...summary,
      sent: false,
      decisions: decisions.map((decision) => ({
        functionName: decision.functionName,
        fingerprint: decision.fingerprint,
        severity: decision.severity,
        notify: decision.notify,
        reason: decision.reason,
        newCount: decision.newCount,
        count24h: decision.count24h,
        users24h: decision.users24h,
      })),
    };
  }

  const openWindowIds = new Set(
    batch
      .filter(
        (row) =>
          row.window_start === currentWindow ||
          Date.parse(row.window_start) === Date.parse(currentWindow),
      )
      .map((row) => row.id),
  );
  let sent = false;
  if (toNotify.length) {
    const kind = toNotify.some((decision) => decision.severity === "critical")
      ? "critical"
      : "digest";
    const stats = await store.deliveryStats(
      new Date(now.getTime() - HOUR).toISOString(),
    );
    if (kind === "digest" && stats.sentDigests >= policy.maxDigestsPerHour) {
      // Keep the windows undigested; a later run sends them together.
      for (const windowStart of claimed) {
        await store.setWindowStatus(
          windowStart,
          "pending",
          "deferred_rate_limit",
        );
      }
      return { ...summary, sent: false, deferred: true };
    }
    const email = buildDigestEmail(toNotify, {
      environment: deps.environment,
      now,
      oldestWindow: claimed[0] ?? null,
      failedDeliveries: stats.failedSinceLastSent,
    });
    const occurrenceCount = toNotify.reduce(
      (sum, decision) => sum + decision.newCount,
      0,
    );
    let result: { ok: boolean; error?: string };
    try {
      result = await deps.sendEmail(email);
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!result.ok) {
      const lastError = truncate(result.error ?? "send_failed", 500);
      for (const windowStart of claimed) {
        await store.setWindowStatus(windowStart, "failed", lastError);
      }
      await store.recordDelivery({
        status: "failed",
        kind,
        fingerprintCount: toNotify.length,
        occurrenceCount,
        lastError,
      });
      await deps.reportFailure({
        error: new Error(`Alert email delivery failed: ${lastError}`),
        code: "DIGEST_DELIVERY_FAILED",
        phase: "send_email",
      });
      return { ...summary, sent: false, error: "delivery_failed" };
    }
    sent = true;
    await store.recordDelivery({
      status: "sent",
      kind,
      fingerprintCount: toNotify.length,
      occurrenceCount,
      lastError: null,
    });
  }

  const marks: RowMark[] = [];
  for (const decision of decisions) {
    for (const row of decision.rows) {
      const open = openWindowIds.has(row.id);
      // An open-window row that was not emailed is decided when it closes.
      if (open && !decision.notify) continue;
      marks.push({
        id: row.id,
        digested: !open,
        notifiedCount: decision.notify ? row.count : null,
        decision: decision.reason,
      });
    }
  }
  const at = now.toISOString();
  await store.markRows(marks, at);
  for (const windowStart of claimed) {
    await store.setWindowStatus(windowStart, "sent");
  }
  await store.purge(retentionCutoff(now, policy));
  return { ...summary, sent };
}

export function buildDigestEmail(
  incidents: IncidentDecision[],
  options: {
    environment: string;
    now: Date;
    oldestWindow: string | null;
    failedDeliveries: number;
  },
): DigestEmail {
  const sorted = [...incidents].sort(
    (a, b) =>
      SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity] ||
      b.newCount - a.newCount,
  );
  const shown = sorted.slice(0, 100);
  const counts = countBySeverity(sorted);
  const headline = (["critical", "error", "warning", "expected"] as const)
    .filter((severity) => counts[severity] > 0)
    .map((severity) => `${counts[severity]} ${LABELS[severity].toLowerCase()}`)
    .join(", ");
  const top = sorted[0]?.severity ?? "error";
  const subject = `[Moneko][${options.environment}][${
    top === "critical" ? "CRITICAL" : "Edge Errors"
  }] ${headline}`;

  const notes: string[] = [];
  if (options.oldestWindow) {
    const delayMinutes = Math.floor(
      (options.now.getTime() - Date.parse(options.oldestWindow)) / 60000,
    );
    if (delayMinutes > 20) {
      notes.push(
        `Delivery delayed: the oldest window in this email started ${delayMinutes} minutes ago.`,
      );
    }
  }
  if (options.failedDeliveries > 0) {
    notes.push(
      `${options.failedDeliveries} alert email attempt(s) failed since the last delivered email.`,
    );
  }
  if (sorted.length > shown.length) {
    notes.push(`${sorted.length - shown.length} more incidents not shown.`);
  }

  const sections = (["critical", "error", "warning", "expected"] as const)
    .map((severity) => ({
      severity,
      items: shown.filter((incident) => incident.severity === severity),
    }))
    .filter((section) => section.items.length);

  const html = `<div style="font-family:Arial,sans-serif;line-height:1.5;">
<h1 style="margin-bottom:8px;">Edge Error Digest</h1>
<p><strong>generated_at:</strong> ${escapeHtml(options.now.toISOString())}</p>
${notes.map((note) => `<p><strong>${escapeHtml(note)}</strong></p>`).join("\n")}
${sections
  .map(
    (section) =>
      `<section style="margin:20px 0;">
<h2 style="margin:0 0 8px 0;">${LABELS[section.severity]} (${section.items.length})</h2>
<ul style="padding-left:20px;">${section.items
        .map(
          (incident) =>
            `<li style="margin-bottom:16px;">${incidentLines(incident)
              .map(([label, value]) =>
                label === "message" || label === "stack" || label === "context"
                  ? `<div><strong>${label}:</strong> <pre style="white-space:pre-wrap;margin:4px 0;">${escapeHtml(
                      value,
                    )}</pre></div>`
                  : `<div><strong>${label}:</strong> ${escapeHtml(value)}</div>`,
              )
              .join("\n")}</li>`,
        )
        .join("\n")}</ul>
</section>`,
  )
  .join("\n")}
</div>`;

  const text = [
    "Edge Error Digest",
    `generated_at: ${options.now.toISOString()}`,
    ...notes,
    "",
    ...sections.map((section) =>
      [
        `== ${LABELS[section.severity]} (${section.items.length})`,
        ...section.items.map((incident) =>
          incidentLines(incident)
            .map(([label, value]) => `  ${label}: ${value}`)
            .join("\n"),
        ),
      ].join("\n\n"),
    ),
  ].join("\n");

  return { subject, html, text };
}

const LABELS: Record<DigestSeverity, string> = {
  critical: "Critical",
  error: "Errors",
  warning: "Escalated warnings",
  expected: "Expected refusals at regression volume",
};

function incidentLines(incident: IncidentDecision): Array<[string, string]> {
  const sample = incident.rows[0];
  const lines: Array<[string, string]> = [
    ["function", incident.functionName],
    ["severity", incident.severity],
    ["why", incident.reason],
    ["fingerprint", incident.fingerprint],
  ];
  const optional: Array<[string, unknown]> = [
    ["code", sample.error_code],
    ["phase", sample.phase],
    ["retryable", sample.retryable],
    ["recovery", sample.recovery],
    ["persistence", sample.persistence],
    ["backend_revision", sample.backend_revision],
  ];
  for (const [label, value] of optional) {
    if (value !== null && value !== undefined)
      lines.push([label, String(value)]);
  }
  lines.push(
    ["new_occurrences", String(incident.newCount)],
    ["last_hour", String(incident.count1h)],
    ["last_24h", String(incident.count24h)],
    ["affected_users_24h", String(incident.users24h)],
    ["first_seen_at", incident.firstSeenAt],
    ["last_seen_at", incident.lastSeenAt],
    ["last_notified_at", incident.lastNotifiedAt ?? "never"],
    ["message", truncate(sample.sample_message ?? "(no message)", 3000)],
    ["stack", truncate(sample.sample_stack || "(no stack)", 3000)],
    ["context", formatContext(sample.sample_context)],
  );
  return lines;
}

function countBySeverity(incidents: IncidentDecision[]) {
  const counts: Record<DigestSeverity, number> = {
    critical: 0,
    error: 0,
    warning: 0,
    expected: 0,
  };
  for (const incident of incidents) counts[incident.severity] += 1;
  return counts;
}

function uniqueKeys(rows: DigestRow[]) {
  const keys = new Map<
    string,
    { function_name: string; fingerprint: string }
  >();
  for (const row of rows) {
    keys.set(incidentKey(row), {
      function_name: row.function_name,
      fingerprint: row.fingerprint,
    });
  }
  return [...keys.values()];
}

function formatContext(context: Record<string, unknown> | null) {
  if (!context) return "";
  try {
    return truncate(JSON.stringify(context, null, 2), 4000);
  } catch {
    return "[unserializable context]";
  }
}

function retentionCutoff(now: Date, policy: AlertPolicy) {
  return new Date(
    now.getTime() - policy.retentionDays * 24 * HOUR,
  ).toISOString();
}

export function floorToFiveMinuteWindow(date: Date) {
  const fiveMinutes = 5 * 60 * 1000;
  return new Date(Math.floor(date.getTime() / fiveMinutes) * fiveMinutes);
}

function truncate(value: string, maxLength: number) {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(1, maxLength - 3))}...`;
}

function escapeHtml(raw: string) {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
