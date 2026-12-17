import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import type { DigestStore, RowMark } from "./digest.ts";
import type { DigestRow } from "./policy.ts";
import { shouldExcludeCaptureAlert } from "./recovered-capture.ts";

const ROW_COLUMNS =
  "id,window_start,function_name,fingerprint,count,notified_count,first_seen_at,last_seen_at,sample_message,sample_stack,sample_context,severity,error_code,phase,retryable,recovery,persistence,backend_revision,affected_user_hashes,notified_at";

export function createSupabaseDigestStore(db: SupabaseClient): DigestStore {
  return {
    async listPendingWindows(before, limit) {
      const { data, error } = await db
        .from("edge_error_aggregates")
        .select("window_start")
        .is("digested_at", null)
        .lt("window_start", before)
        .order("window_start", { ascending: true })
        .limit(1000);
      if (error) throw error;
      const candidates: string[] = [];
      const seen = new Set<number>();
      for (const row of (data ?? []) as Array<{ window_start: string }>) {
        const time = Date.parse(row.window_start);
        if (seen.has(time)) continue;
        seen.add(time);
        candidates.push(row.window_start);
      }
      return candidates.slice(0, limit);
    },
    async claimWindow(windowStart) {
      const claim = async () => {
        const { data, error } = await db.rpc(
          "claim_edge_error_digest_window",
          { p_window_start: windowStart },
        );
        if (error) throw error;
        return data === true;
      };
      if (await claim()) return true;
      // A window marked sent still has undigested rows (a report that landed
      // after it was decided, or rows beyond one run's page): reopen it.
      const { data: reopened, error } = await db
        .from("edge_error_digest_windows")
        .update({ status: "pending", updated_at: new Date().toISOString() })
        .eq("window_start", windowStart)
        .eq("status", "sent")
        .select("window_start");
      if (error) throw error;
      return (reopened ?? []).length > 0 && (await claim());
    },
    async setWindowStatus(windowStart, status, lastError = null) {
      const timestamp = new Date().toISOString();
      const { error } = await db.from("edge_error_digest_windows").upsert({
        window_start: windowStart,
        status,
        last_error: lastError,
        updated_at: timestamp,
        ...(status === "sent" ? { sent_at: timestamp } : {}),
      });
      if (error) throw error;
    },
    async loadRows(windows) {
      const { data, error } = await db
        .from("edge_error_aggregates")
        .select(ROW_COLUMNS)
        .in("window_start", windows)
        .is("digested_at", null)
        .order("count", { ascending: false })
        .limit(2000);
      if (error) throw error;
      return (data ?? []) as DigestRow[];
    },
    async loadOpenCriticalRows(windowStart) {
      const { data, error } = await db
        .from("edge_error_aggregates")
        .select(ROW_COLUMNS)
        .eq("window_start", windowStart)
        .eq("severity", "critical")
        .is("digested_at", null)
        .limit(200);
      if (error) throw error;
      return ((data ?? []) as DigestRow[]).filter(
        (row) => row.count > (row.notified_count ?? 0),
      );
    },
    async loadHistory(keys, since) {
      const fingerprints = [...new Set(keys.map((key) => key.fingerprint))];
      const rows: DigestRow[] = [];
      for (let index = 0; index < fingerprints.length; index += 150) {
        const { data, error } = await db
          .from("edge_error_aggregates")
          .select(ROW_COLUMNS)
          .in("fingerprint", fingerprints.slice(index, index + 150))
          .gte("window_start", since)
          .limit(5000);
        if (error) throw error;
        rows.push(...((data ?? []) as DigestRow[]));
      }
      const wanted = new Set(
        keys.map((key) => `${key.function_name}\u0000${key.fingerprint}`),
      );
      return rows.filter((row) =>
        wanted.has(`${row.function_name}\u0000${row.fingerprint}`),
      );
    },
    async markRows(marks, at) {
      // Emailed rows record their own count; the rest are grouped by decision.
      const grouped = new Map<string, number[]>();
      for (const mark of marks) {
        if (mark.notifiedCount !== null) {
          const { error } = await db
            .from("edge_error_aggregates")
            .update({
              notified_at: at,
              notified_count: mark.notifiedCount,
              decision: mark.decision,
              ...(mark.digested ? { digested_at: at } : {}),
            })
            .eq("id", mark.id);
          if (error) throw error;
          continue;
        }
        const key = `${mark.digested}|${mark.decision}`;
        grouped.set(key, [...(grouped.get(key) ?? []), mark.id]);
      }
      for (const [key, ids] of grouped) {
        const [digested, decision] = splitOnce(key);
        for (let index = 0; index < ids.length; index += 200) {
          const { error } = await db
            .from("edge_error_aggregates")
            .update({
              decision,
              ...(digested === "true" ? { digested_at: at } : {}),
            })
            .in("id", ids.slice(index, index + 200));
          if (error) throw error;
        }
      }
    },
    async deliveryStats(since) {
      const { data, error } = await db
        .from("edge_error_digest_deliveries")
        .select("status,kind,created_at")
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(500);
      if (error) throw error;
      const rows = (data ?? []) as Array<{ status: string; kind: string }>;
      const sentDigests = rows.filter(
        (row) => row.status === "sent" && row.kind === "digest",
      ).length;
      let failedSinceLastSent = 0;
      for (const row of rows) {
        if (row.status === "sent") break;
        if (row.status === "failed") failedSinceLastSent += 1;
      }
      return { sentDigests, failedSinceLastSent };
    },
    async recordDelivery(delivery) {
      const { error } = await db.from("edge_error_digest_deliveries").insert({
        status: delivery.status,
        kind: delivery.kind,
        fingerprint_count: delivery.fingerprintCount,
        occurrence_count: delivery.occurrenceCount,
        last_error: delivery.lastError,
      });
      if (error) throw error;
    },
    async purge(before) {
      const deletions = [
        db.from("edge_error_aggregates").delete().lt("window_start", before),
        db
          .from("edge_error_digest_windows")
          .delete()
          .lt("window_start", before),
        db
          .from("edge_error_digest_deliveries")
          .delete()
          .lt("created_at", before),
      ];
      for (const deletion of deletions) {
        const { error } = await deletion;
        if (error) throw error;
      }
    },
    isRecoveredCapture(row: DigestRow) {
      return shouldExcludeCaptureAlert(db, row);
    },
  };
}

function splitOnce(key: string): [string, string] {
  const index = key.indexOf("|");
  return [key.slice(0, index), key.slice(index + 1)];
}

export type { RowMark };
