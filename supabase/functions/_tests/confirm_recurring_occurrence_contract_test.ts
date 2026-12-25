/// <reference lib="deno.ns" />

import { assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";

const migration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260726120000_recurring_occurrence_rpcs.sql",
    import.meta.url,
  ),
);
const functionSource = await Deno.readTextFile(
  new URL("../confirm-recurring-occurrence/handler.ts", import.meta.url),
);
const updateFunctionSource = await Deno.readTextFile(
  new URL("../update-recurring-occurrence/handler.ts", import.meta.url),
);
const optionalWalletMigration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260729120000_allow_unassigned_recurring_occurrences.sql",
    import.meta.url,
  ),
);
const preconfirmationMigration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260923120000_allow_next_recurring_occurrence_preconfirmation.sql",
    import.meta.url,
  ),
);

Deno.test("recurring confirmation remains a service-only atomic RPC", () => {
  assertStringIncludes(migration, "security definer");
  assertStringIncludes(migration, "set search_path = ''");
  assertStringIncludes(
    migration,
    "revoke all on function public.confirm_recurring_occurrence_v1",
  );
  assertStringIncludes(migration, "to service_role");
  assertStringIncludes(migration, "for update");
  assertStringIncludes(migration, "OCCURRENCE_CONFLICT");
  assertStringIncludes(migration, "OCCURRENCE_PAID_DATE_IN_FUTURE");
  assertStringIncludes(migration, "recurring_transaction_reminders_sent");
});

Deno.test(
  "confirmation edge function authenticates and normalizes request values",
  () => {
    assertStringIncludes(functionSource, "authenticateUserOrInternalSecret");
    assertStringIncludes(functionSource, "normalizeCalendarDateString");
    assertStringIncludes(functionSource, "confirm_recurring_occurrence_v1");
    assertStringIncludes(functionSource, "Math.round");
    assertStringIncludes(
      functionSource,
      "completeRecurringOccurrenceSplitMembers",
    );
    assertStringIncludes(functionSource, '.from("household_members")');
  },
);

Deno.test(
  "recurring occurrences may remain unassigned without weakening wallet validation",
  () => {
    assertStringIncludes(
      functionSource,
      "body.accountId != null && !accountId",
    );
    assertStringIncludes(
      updateFunctionSource,
      "body.accountId != null && !accountId",
    );
    assertStringIncludes(
      optionalWalletMigration,
      "if p_account_id is not null then",
    );
    assertStringIncludes(
      optionalWalletMigration,
      "OCCURRENCE_ACCOUNT_SCOPE_MISMATCH",
    );
    assertStringIncludes(
      optionalWalletMigration,
      "Expected recurring account requirement was not found",
    );
    assertStringIncludes(
      optionalWalletMigration,
      "Expected recurring update account requirement was not found",
    );
  },
);

Deno.test(
  "preconfirmation is limited to the server-calculated next future occurrence",
  () => {
    assertStringIncludes(
      preconfirmationMigration,
      "public.recurring_next_available_occurrence_v1",
    );
    assertStringIncludes(
      preconfirmationMigration,
      "p_scheduled_occurrence_date > v_user_wall_now::date",
    );
    assertStringIncludes(
      preconfirmationMigration,
      "p_scheduled_occurrence_date = v_next_available_occurrence",
    );
    assertStringIncludes(
      preconfirmationMigration,
      "and not v_is_next_preconfirmation",
    );
    assertStringIncludes(
      preconfirmationMigration,
      "occurrence.scheduled_occurrence_date <> p_scheduled_occurrence_date",
    );
    assertStringIncludes(
      preconfirmationMigration,
      "OCCURRENCE_PAID_DATE_IN_FUTURE",
    );
    assertStringIncludes(preconfirmationMigration, "OCCURRENCE_NOT_DUE");
  },
);
