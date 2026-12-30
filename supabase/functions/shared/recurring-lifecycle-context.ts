import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.39.7";

/** Answers only for series the actor may see. */
export const readRecurringLifecycleContext = async (
  supabase: SupabaseClient,
  actorUserId: string,
  seriesIds: string[],
) =>
  await supabase.rpc("list_recurring_series_lifecycle_context_v1", {
    p_actor_user_id: actorUserId,
    p_series_ids: seriesIds,
  });

// Adds deletion eligibility, occurrence-limit progress and historical terms
// (series converted between reminder and transaction) to series rows. Returns
// null when the context cannot be read; onError receives the cause. A caller
// that knew the ids earlier passes the read it has already started for them.
export async function withRecurringLifecycleContext(
  supabase: SupabaseClient,
  actorUserId: string,
  rows: Array<Record<string, unknown>>,
  onError?: (error: unknown) => void,
  contextRead?: ReturnType<typeof readRecurringLifecycleContext>,
): Promise<Array<Record<string, unknown>> | null> {
  const ids = rows.flatMap((row) =>
    typeof row?.id === "string" ? [row.id] : [],
  );
  if (ids.length === 0) return rows;
  const { data: context, error } = await (contextRead ??
    readRecurringLifecycleContext(supabase, actorUserId, ids));
  if (error) {
    onError?.(error);
    return null;
  }
  return rows.map((row) => {
    const entry = (context as Record<string, Record<string, unknown>> | null)?.[
      String(row.id)
    ];
    if (!entry) return row;
    const rule = row.recurrence_rule as Record<string, unknown> | null;
    return {
      ...row,
      has_history: entry.has_history,
      can_delete: entry.can_delete,
      scheduled_elapsed: entry.scheduled_elapsed,
      ...(Array.isArray(entry.effective_terms) && rule
        ? {
            recurrence_rule: {
              ...rule,
              effective_terms: entry.effective_terms,
            },
          }
        : {}),
    };
  });
}

// Released clients predate reminders. They see a reminder occurrence as a
// resolved, nonfinancial row (never a payment to confirm), and request it
// unless they send reminderHistoryVersion: 1.
export function legacyReminderOccurrence(
  row: Record<string, unknown>,
): Record<string, unknown> {
  const { completion_notes: _notes, completion_date: _date, ...legacy } = row;
  return {
    ...legacy,
    status: "skipped",
    amount_cents: null,
    actual_transaction_id: null,
  };
}
