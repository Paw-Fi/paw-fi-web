// Reads, makes and keeps the report of one user. Used by the user's own
// requests and by the yearly run.
import { buildReport } from "./build.ts";
import type { YearFacts } from "./facts.ts";
import { type ActionKind, type DoneAction, REPORT_VERSION, type YearReport } from "./report.ts";

/** The part of the Supabase client that is used here. */
export interface Database {
  // deno-lint-ignore no-explicit-any
  from: (table: string) => any;
  // deno-lint-ignore no-explicit-any
  rpc: (name: string, args?: Record<string, unknown>) => any;
}

export interface StoredReport {
  status: "waiting" | "building" | "ready" | "empty" | "failed";
  report: YearReport | null;
  source_digest: string | null;
  places_key: string | null;
}

export async function callDatabase<T>(
  db: Database,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const { data, error } = await db.rpc(name, args);
  if (error) throw error;
  return data as T;
}

export const loadFacts = (db: Database, userId: string, year: number) =>
  callDatabase<YearFacts>(db, "year_review_facts_v1", {
    p_user_id: userId,
    p_year: year,
  });

export async function loadStored(
  db: Database,
  userId: string,
  year: number,
): Promise<StoredReport | null> {
  const { data, error } = await db.from("year_review_reports")
    .select("status, report, source_digest, places_key")
    .eq("user_id", userId).eq("year", year).maybeSingle();
  if (error) throw error;
  return data;
}

/**
 * A stored report is shown as it is, unless the user may see something else by
 * now (someone joined or left a Space, or hid an expense) or the report has
 * another format.
 */
export async function isUsable(
  db: Database,
  userId: string,
  year: number,
  stored: StoredReport | null,
): Promise<boolean> {
  if (stored?.status !== "ready" || stored.report?.version !== REPORT_VERSION) {
    return false;
  }
  const key = await callDatabase<string>(db, "year_review_places_key_v1", {
    p_user_id: userId,
    p_year: year,
  });
  return key === stored.places_key;
}

/**
 * Makes the report from today's records and keeps it, unless one from newer
 * figures is there already. Null: too little. The yearly run passes its claim,
 * and nothing is kept once that is gone.
 */
export async function makeReport(
  db: Database,
  userId: string,
  year: number,
  { claimToken = null, facts: known }: { claimToken?: string | null; facts?: YearFacts } = {},
): Promise<YearReport | null> {
  const facts = known ?? await loadFacts(db, userId, year);
  const report = buildReport(facts);
  await callDatabase(db, "year_review_keep_v1", {
    p_user_id: userId,
    p_year: year,
    p_report: report,
    p_digest: facts.digest,
    p_places_key: facts.places_key,
    p_reset_at: facts.reset_at,
    p_read_at: facts.read_at,
    p_claim_token: claimToken,
  });
  return report;
}

/** One-tap actions the user can still take back. */
export async function loadActions(
  db: Database,
  userId: string,
  year: number,
): Promise<DoneAction[]> {
  const { data, error } = await db.from("year_review_actions")
    .select("id, kind, undo")
    .eq("user_id", userId).eq("year", year).is("undone_at", null);
  if (error) throw error;
  return (data as { id: string; kind: ActionKind; undo: ActionRecord }[])
    .map(({ id, kind, undo }) => ({
      id,
      kind,
      count: undo.payments?.length ?? 0,
      limit: undo.afterCents ?? null,
      total: kind === "raise_pocket" && undo.totalAfterCents! > undo.totalBeforeCents!
        ? undo.totalAfterCents!
        : null,
    }));
}

/** What the database keeps for Undo, as far as it is shown. */
interface ActionRecord {
  payments?: unknown[];
  afterCents?: number;
  totalBeforeCents?: number;
  totalAfterCents?: number;
}
