/// <reference lib="deno.ns" />

import { assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";

const migration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260726130000_recurring_occurrence_lifecycle_rpcs.sql",
    import.meta.url,
  ),
);
const followUpMigration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260726200000_task14_recurring_lifecycle_fixes.sql",
    import.meta.url,
  ),
);
const recurringDeleteMigration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260908180000_delete_recurring_series_and_occurrences.sql",
    import.meta.url,
  ),
);
const updateFunction = await Deno.readTextFile(
  new URL("../update-recurring-occurrence/handler.ts", import.meta.url),
);
const unconfirmFunction = await Deno.readTextFile(
  new URL("../unconfirm-recurring-occurrence/handler.ts", import.meta.url),
);
const overrideFunction = await Deno.readTextFile(
  new URL("../save-recurring-occurrence-override/index.ts", import.meta.url),
);
const overrideMigration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260811130000_atomic_recurring_occurrence_override.sql",
    import.meta.url,
  ),
);
const listFunction = await Deno.readTextFile(
  new URL("../list-recurring-occurrences/handler.ts", import.meta.url),
);
const deleteExpenseFunction = await Deno.readTextFile(
  new URL("../delete-expense/handler.ts", import.meta.url),
);
const deletedPaymentMigration = await Deno.readTextFile(
  new URL(
    "../../migrations/20261222165000_deleted_recurring_payment_is_unpaid.sql",
    import.meta.url,
  ),
);
const deleteRecurringFunction = await Deno.readTextFile(
  new URL("../delete-recurring-template/handler.ts", import.meta.url),
);
const householdDeployScript = await Deno.readTextFile(
  new URL("../../../deploy-households-functions.sh", import.meta.url),
);

Deno.test("lifecycle RPCs hard-lock every settlement lineage reference", () => {
  assertStringIncludes(
    migration,
    "recurring_occurrence_has_settlement_activity_v1",
  );
  assertStringIncludes(migration, "household_settlement_event_allocations_v2");
  assertStringIncludes(migration, "household_settlement_cycle_baseline_lines");
  assertStringIncludes(
    migration,
    "household_settlement_legacy_cutover_lines_v3",
  );
  assertStringIncludes(migration, "settlement_ledger_seq is not null");
  assertStringIncludes(migration, "cycle_boundary_event_id is not null");
  assertStringIncludes(migration, "OCCURRENCE_SETTLEMENT_LOCKED");
});

Deno.test(
  "lifecycle RPCs are service-only and restore projections safely",
  () => {
    assertStringIncludes(migration, "update_recurring_occurrence_v1");
    assertStringIncludes(migration, "unconfirm_recurring_occurrence_v1");
    assertStringIncludes(migration, "list_recurring_occurrences_v1");
    assertStringIncludes(
      migration,
      "deleted_reason = 'recurring_occurrence_unconfirmed'",
    );
    assertStringIncludes(migration, "'{excluded_dates}'");
    assertStringIncludes(
      migration,
      "grant execute on function public.unconfirm_recurring_occurrence_v1",
    );
  },
);

Deno.test(
  "lifecycle edge functions authenticate before invoking their RPC",
  () => {
    for (const source of [updateFunction, unconfirmFunction, listFunction]) {
      assertStringIncludes(source, "authenticateUserOrInternalSecret");
      assertStringIncludes(source, "supabaseSecretKey()");
    }
    assertStringIncludes(updateFunction, "update_recurring_occurrence_v1");
    assertStringIncludes(
      unconfirmFunction,
      "unconfirm_recurring_occurrence_v1",
    );
    assertStringIncludes(listFunction, "list_recurring_occurrences_v2");
  },
);

Deno.test("locked notes edits retain the existing merchant", () => {
  assertStringIncludes(followUpMigration, "p_merchant is not null");
  assertStringIncludes(followUpMigration, "OCCURRENCE_SETTLEMENT_LOCKED");
});

Deno.test(
  "unconfirm restores a prior skip instead of reviving its projection",
  () => {
    assertStringIncludes(followUpMigration, "was_skipped_before_confirmation");
    assertStringIncludes(
      followUpMigration,
      "status = case when v_occurrence.was_skipped_before_confirmation then 'skipped' else 'pending' end",
    );
    assertStringIncludes(
      followUpMigration,
      "if not v_occurrence.was_skipped_before_confirmation then",
    );
  },
);

Deno.test(
  "skip conflicts with a confirmed occurrence and series deletion is soft",
  () => {
    assertStringIncludes(followUpMigration, "OCCURRENCE_CONFLICT");
    assertStringIncludes(deleteExpenseFunction, '"soft_delete_expenses_v1"');
    assertStringIncludes(
      deletedPaymentMigration,
      "set deleted_at = clock_timestamp(), deleted_reason = 'user_deleted'",
    );
  },
);

Deno.test(
  "recurring deletion removes the series and its occurrences atomically",
  () => {
    assertStringIncludes(
      deleteRecurringFunction,
      "authenticateUserOrInternalSecret",
    );
    assertStringIncludes(deleteRecurringFunction, "delete_recurring_series_v1");
    assertStringIncludes(
      recurringDeleteMigration,
      "delete from public.recurring_occurrences",
    );
    assertStringIncludes(recurringDeleteMigration, "actual_transaction_id");
    assertStringIncludes(recurringDeleteMigration, "parent_recurring_id");
    assertStringIncludes(
      recurringDeleteMigration,
      "deleted_reason = 'user_deleted'",
    );
    assertStringIncludes(
      recurringDeleteMigration,
      "recurring_transaction_reminders_sent",
    );
    assertStringIncludes(
      recurringDeleteMigration,
      "RECURRING_DELETE_UNAUTHORIZED",
    );
    assertStringIncludes(
      recurringDeleteMigration,
      "grant execute on function public.delete_recurring_series_v1",
    );
  },
);

Deno.test("recurring template deletion is included in deployment", () => {
  assertStringIncludes(
    householdDeployScript,
    "supabase functions deploy delete-recurring-template",
  );
});

Deno.test(
  "one-off overrides reuse confirmation atomically and retain income source",
  () => {
    assertStringIncludes(overrideFunction, "authenticateUserOrInternalSecret");
    assertStringIncludes(
      overrideFunction,
      "save_recurring_occurrence_override_v1",
    );
    assertStringIncludes(
      overrideFunction,
      "p_source: body.source?.trim() || null",
    );
    assertStringIncludes(
      householdDeployScript,
      "supabase functions deploy save-recurring-occurrence-override",
    );
    assertStringIncludes(overrideMigration, "confirm_recurring_occurrence_v1");
    assertStringIncludes(overrideMigration, "source = coalesce");
    assertStringIncludes(overrideMigration, "p_source text default null");
  },
);
