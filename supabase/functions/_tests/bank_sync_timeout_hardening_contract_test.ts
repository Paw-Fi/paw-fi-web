import {
  assert,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const processorSource = await Deno.readTextFile(
  new URL("../bank-sync-processor/index.ts", import.meta.url),
);
const plaidSyncSource = await Deno.readTextFile(
  new URL("../plaid-sync-transactions/index.ts", import.meta.url),
);
const recurringSource = await Deno.readTextFile(
  new URL("../shared/plaid-recurring.ts", import.meta.url),
);
const webhookSource = await Deno.readTextFile(
  new URL("../plaid-webhook/index.ts", import.meta.url),
);
const maintenanceSource = await Deno.readTextFile(
  new URL("../plaid-maintenance/index.ts", import.meta.url),
);
const migrationSource = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260801200000_harden_bank_sync_timeout_paths.sql",
    import.meta.url,
  ),
);
const loadControlMigrationSource = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260802210000_serialize_bank_sync_recovery_load.sql",
    import.meta.url,
  ),
);

Deno.test(
  "bank sync queue claim has indexed ordering and a bounded timeout retry",
  () => {
    assertStringIncludes(migrationSource, "bank_sync_jobs_pending_claim_idx");
    assertStringIncludes(
      migrationSource,
      "(coalesce(next_attempt_at, created_at))",
    );
    assertStringIncludes(migrationSource, "where status = 'pending'");
    assertStringIncludes(
      processorSource,
      "claimPendingSyncJobsWithTimeoutRetry",
    );
    assertStringIncludes(
      processorSource,
      'POSTGRES_STATEMENT_TIMEOUT_CODE = "57014"',
    );
  },
);

Deno.test(
  "Plaid recurring detection has a matching partial index and subphase reporting",
  () => {
    assertStringIncludes(
      migrationSource,
      "expenses_plaid_recurring_detection_idx",
    );
    assertStringIncludes(migrationSource, "provider_pending is false");
    assertStringIncludes(migrationSource, "analytics_is_final is true");
    assertStringIncludes(
      recurringSource,
      'await params.onStage?.("detect_ledger_candidates")',
    );
    assertStringIncludes(plaidSyncSource, "recurring_refresh_phase");
  },
);

Deno.test(
  "Plaid lease loss preserves the database serialization contract",
  () => {
    assertStringIncludes(plaidSyncSource, "createPlaidSyncLeaseLostError");
    assertStringIncludes(plaidSyncSource, 'code: "40001"');
    assertStringIncludes(plaidSyncSource, "onProgress: extendSyncLease");
    assertStringIncludes(
      plaidSyncSource,
      'summary.errorCode = "SYNC_DATABASE_TIMEOUT"',
    );
    assertStringIncludes(
      plaidSyncSource,
      'summary.errorCode = "STALE_CURSOR_GENERATION"',
    );
  },
);

Deno.test(
  "Plaid lease transport resets retry without degrading connection health",
  () => {
    assertStringIncludes(plaidSyncSource, "SYNC_LEASE_NETWORK_RETRY_DELAYS_MS");
    assertStringIncludes(
      plaidSyncSource,
      'summary.errorCode = "SYNC_NETWORK_ERROR"',
    );
    assertStringIncludes(plaidSyncSource, "isTransientSyncTransportError");
    assertStringIncludes(plaidSyncSource, "error instanceof PlaidError");
    assertStringIncludes(plaidSyncSource, "code.length === 0");
    assertStringIncludes(plaidSyncSource, 'phase: "sync_network_error"');
  },
);

Deno.test(
  "bank sync workers cannot amplify overlapping recovery batches",
  () => {
    assertStringIncludes(processorSource, "const BATCH_SIZE = 3");
    assertStringIncludes(
      loadControlMigrationSource,
      "bank_connections_plaid_recovery_scan_idx",
    );
    assertStringIncludes(
      loadControlMigrationSource,
      "bank_sync_jobs_single_worker",
    );
    assertStringIncludes(
      loadControlMigrationSource,
      "active_job.status = 'processing'",
    );
    assertStringIncludes(
      processorSource,
      "Another bank sync processor is active",
    );
    assertStringIncludes(processorSource, '"processing_started_at"');
    assert(
      processorSource.indexOf("claimPendingSyncJobsWithTimeoutRetry(") <
        processorSource.indexOf(
          "webhooksRecovered = await recoverStalePlaidWebhookEvents",
        ),
    );
  },
);

Deno.test(
  "webhook event transitions retry rolled-back statement timeouts",
  () => {
    assertStringIncludes(
      webhookSource,
      "error?.code === POSTGRES_STATEMENT_TIMEOUT_CODE",
    );
    assertStringIncludes(webhookSource, "const retry = await transition()");
  },
);

Deno.test("hourly Plaid recovery defers to an active bounded processor", () => {
  assertStringIncludes(
    maintenanceSource,
    "return { enqueued: 0, deferred: true }",
  );
  assertStringIncludes(maintenanceSource, '.eq("status", "processing")');
  assertStringIncludes(maintenanceSource, '"processing_started_at"');
  assertStringIncludes(maintenanceSource, ".limit(20)");
});
