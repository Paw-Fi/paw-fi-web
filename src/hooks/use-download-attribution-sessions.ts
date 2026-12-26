import { useEffect, useState } from "react";
import { addDays, parseISO } from "date-fns";

import {
  coversRanges,
  joinRanges,
  type DateRange,
} from "@/lib/creator-date-range";
import { supabase } from "@/lib/supabase";
import type { Database } from "@/types/database.types";

export type DownloadAttributionSession =
  Database["public"]["Tables"]["download_attribution_sessions"]["Row"];

export interface DownloadAttributionSourceSummary {
  source: string;
  sessionCount: number;
  downloadedCount: number;
  downloadClickCount: number;
  pageViewCount: number;
  iosClickCount: number;
  androidClickCount: number;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
}

const PAGE_SIZE = 1000;
const PARALLEL_PAGES = 4;
const NO_ROWS: DownloadAttributionSession[] = [];

/** The sessions that began on the given days, in the browser's time zone. */
export function useDownloadAttributionSessionsOnDays(
  ranges: DateRange[],
  refreshKey = 0,
) {
  const needed = joinRanges(ranges);
  const [days, setDays] = useState(needed);

  // A period inside the loaded days needs no new request.
  if (!coversRanges(days, needed)) {
    setDays(needed);
  }

  return useDownloadAttributionSessions(sessionsOnDays(days), refreshKey);
}

/** Every session that names the source; see getAttributionSource. */
export function useDownloadAttributionSessionsOfSource(
  source: string,
  refreshKey = 0,
) {
  return useDownloadAttributionSessions(sessionsOfSource(source), refreshKey);
}

function useDownloadAttributionSessions(filter: string, refreshKey: number) {
  const [loaded, setLoaded] = useState({ filter: "", rows: NO_ROWS });
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    async function fetchRows() {
      setIsLoading(true);
      setError(null);

      let rows = NO_ROWS;
      let message: string | null = null;
      try {
        rows = await fetchDownloadAttributionSessions(
          filter,
          controller.signal,
        );
      } catch (fetchError) {
        message =
          fetchError instanceof Error
            ? fetchError.message
            : "Unable to load source tracker data";
      }

      if (!controller.signal.aborted) {
        setLoaded({ filter, rows });
        setError(message);
        setIsLoading(false);
      }
    }

    void fetchRows();

    return () => controller.abort();
  }, [filter, refreshKey]);

  // The rows of other days or another source would add up to wrong numbers.
  const isCurrent = loaded.filter === filter;

  return {
    rows: isCurrent ? loaded.rows : NO_ROWS,
    isLoading: isLoading || !isCurrent,
    error,
  };
}

export function getAttributionSource(row: DownloadAttributionSession): string {
  return row.source || row.last_source || row.first_source || "direct";
}

export function matchesAttributionSearch(
  row: DownloadAttributionSession,
  search: string,
): boolean {
  const normalizedSearch = search.trim().toLowerCase();

  if (!normalizedSearch) {
    return true;
  }

  return [
    getAttributionSource(row),
    row.first_source,
    row.last_source,
    row.session_id,
    row.visitor_id,
    row.first_landing_url,
    row.last_url,
    row.first_path,
    row.last_path,
    row.referrer,
    row.referrer_domain,
    row.language,
    row.timezone,
    row.viewport,
    row.user_agent,
    row.clicked_platforms.join(" "),
  ]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(normalizedSearch));
}

export function summarizeDownloadAttributionRows(
  rows: DownloadAttributionSession[],
): DownloadAttributionSourceSummary[] {
  const summariesBySource = new Map<string, DownloadAttributionSourceSummary>();

  for (const row of rows) {
    const source = getAttributionSource(row);
    const current = summariesBySource.get(source) ?? {
      source,
      sessionCount: 0,
      downloadedCount: 0,
      downloadClickCount: 0,
      pageViewCount: 0,
      iosClickCount: 0,
      androidClickCount: 0,
      firstSeenAt: null,
      lastSeenAt: null,
    };

    summariesBySource.set(source, {
      ...current,
      sessionCount: current.sessionCount + 1,
      downloadedCount: current.downloadedCount + (row.downloaded ? 1 : 0),
      downloadClickCount: current.downloadClickCount + row.download_click_count,
      pageViewCount: current.pageViewCount + row.page_view_count,
      iosClickCount: current.iosClickCount + (row.ios_clicked_at ? 1 : 0),
      androidClickCount:
        current.androidClickCount + (row.android_clicked_at ? 1 : 0),
      firstSeenAt: earliestTimestamp(current.firstSeenAt, row.created_at),
      lastSeenAt: latestTimestamp(current.lastSeenAt, row.updated_at),
    });
  }

  return Array.from(summariesBySource.values()).sort((a, b) => {
    if (b.sessionCount !== a.sessionCount) {
      return b.sessionCount - a.sessionCount;
    }

    return b.downloadClickCount - a.downloadClickCount;
  });
}

export async function fetchDownloadAttributionSessions(
  filter: string,
  signal: AbortSignal,
): Promise<DownloadAttributionSession[]> {
  const first = await fetchPage(filter, 0, signal);
  const pages = [first.rows];
  let nextPage = 1;

  async function fetchRemainingPages() {
    while (nextPage * PAGE_SIZE < first.total) {
      const page = nextPage++;
      pages[page] = (await fetchPage(filter, page, signal)).rows;
    }
  }

  try {
    await Promise.all(
      Array.from({ length: PARALLEL_PAGES }, fetchRemainingPages),
    );
  } finally {
    // After an error the others stop too.
    nextPage = Infinity;
  }

  return pages.flat().sort(byLatestUpdate);
}

async function fetchPage(filter: string, page: number, signal: AbortSignal) {
  const { data, count, error } = await supabase
    .from("download_attribution_sessions")
    .select("*", { count: page === 0 ? "exact" : undefined })
    .or(filter)
    // New sessions come last, so none moves to another page in the meantime.
    .order("created_at")
    .order("id")
    .range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE - 1)
    .abortSignal(signal);

  if (error) {
    throw error;
  }

  return { rows: data ?? [], total: count ?? 0 };
}

export function sessionsOnDays(ranges: DateRange[]): string {
  return ranges
    .map(({ start, end }) => {
      const from = parseISO(start).toISOString();
      const until = addDays(parseISO(end), 1).toISOString();
      return `and(created_at.gte.${quoted(from)},created_at.lt.${quoted(until)})`;
    })
    .join(",");
}

export function sessionsOfSource(source: string): string {
  const columns = ["source", "last_source", "first_source"];
  const filters = columns.map((column) => `${column}.eq.${quoted(source)}`);

  // Sessions without any source count as "direct".
  if (source === "direct") {
    const empty = columns.map(
      (column) => `or(${column}.is.null,${column}.eq."")`,
    );
    filters.push(`and(${empty.join(",")})`);
  }

  return filters.join(",");
}

/** A text inside a PostgREST filter, whatever characters it holds. */
function quoted(text: string): string {
  return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function byLatestUpdate(
  a: DownloadAttributionSession,
  b: DownloadAttributionSession,
): number {
  return a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0;
}

function earliestTimestamp(current: string | null, candidate: string): string {
  if (!current) {
    return candidate;
  }

  return new Date(candidate).getTime() < new Date(current).getTime()
    ? candidate
    : current;
}

function latestTimestamp(current: string | null, candidate: string): string {
  if (!current) {
    return candidate;
  }

  return new Date(candidate).getTime() > new Date(current).getTime()
    ? candidate
    : current;
}
