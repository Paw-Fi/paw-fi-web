import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  legacyReminderOccurrence,
  withRecurringLifecycleContext,
} from "../shared/recurring-lifecycle-context.ts";

const series = {
  id: "series-1",
  is_recurring: true,
  recurrence_rule: {
    frequency: "monthly",
    is_reminder: true,
    has_dated_terms: true,
  },
};

Deno.test(
  "series rows carry history, progress and historical terms",
  async () => {
    const terms = [{ through_date: "2026-02-15", amount_cents: 10000 }];
    const supabase = {
      rpc: (name: string, args: Record<string, unknown>) => {
        assertEquals(name, "list_recurring_series_lifecycle_context_v1");
        assertEquals(args, {
          p_actor_user_id: "user-1",
          p_series_ids: ["series-1"],
        });
        return Promise.resolve({
          data: {
            "series-1": {
              has_history: true,
              can_delete: true,
              scheduled_elapsed: null,
              effective_terms: terms,
            },
          },
          error: null,
        });
      },
    };
    const [row] = (await withRecurringLifecycleContext(
      supabase as never,
      "user-1",
      [series],
    ))!;
    assertEquals([row.has_history, row.can_delete], [true, true]);
    assertEquals(
      (row.recurrence_rule as Record<string, unknown>).effective_terms,
      terms,
    );
    assertEquals(
      (row.recurrence_rule as Record<string, unknown>).is_reminder,
      true,
    );
  },
);

Deno.test("an unreadable context is reported instead of guessed", async () => {
  const supabase = {
    rpc: () => Promise.resolve({ data: null, error: { message: "timeout" } }),
  };
  assertEquals(
    await withRecurringLifecycleContext(supabase as never, "user-1", [series]),
    null,
  );
});

Deno.test("released clients see a completed reminder as a resolved, nonfinancial row", () => {
  const legacy = legacyReminderOccurrence({
    id: "occurrence-1",
    status: "completed_no_transaction",
    amount_cents: 0,
    actual_transaction_id: null,
    completion_date: "2026-02-16",
    completion_notes: "Called the landlord",
  });
  assertEquals(legacy, {
    id: "occurrence-1",
    status: "skipped",
    amount_cents: null,
    actual_transaction_id: null,
  });
});
