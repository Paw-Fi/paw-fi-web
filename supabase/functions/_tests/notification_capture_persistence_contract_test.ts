/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { buildNotificationMessage } from "../shared/notification-messages.ts";
import { PRICING_URL } from "../shared/plus-entitlement.ts";

const saveSource = await Deno.readTextFile(
  new URL("../save-wallet-transaction/handler.ts", import.meta.url),
);
const classificationSource = await Deno.readTextFile(
  new URL("../classify-notification-capture/index.ts", import.meta.url),
);
const pushSource = await Deno.readTextFile(
  new URL("../households-send-push-notification/index.ts", import.meta.url),
);
const provenanceMigration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260728120000_notification_capture_field_provenance.sql",
    import.meta.url,
  ),
);
const terminalFailureMigration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260802100000_cache_terminal_notification_classification_failures.sql",
    import.meta.url,
  ),
);
const capturePlusEventMigration = await Deno.readTextFile(
  new URL(
    "../../migrations-archive/20260924120000_add_capture_plus_required_notification_event.sql",
    import.meta.url,
  ),
);

Deno.test(
  "notification captures enforce Plus before classification and notify denied users",
  () => {
    assertStringIncludes(classificationSource, "hasPlusEntitlement");
    assertStringIncludes(
      classificationSource,
      "queueCapturePlusRequiredNotification",
    );
    assertStringIncludes(saveSource, "hasPlusEntitlement");
    assertStringIncludes(saveSource, "queueCapturePlusRequiredNotification");
    assertStringIncludes(
      pushSource,
      "buildNotificationMessage(event, details, {",
    );
    // What was missed, why, and what they can still do; the tap shows the plans.
    const { title, body, data } = buildNotificationMessage(
      {
        id: "event-1",
        household_id: null,
        event_type: "capture_plus_required",
        payload: { capture_source: "android_notification" },
      },
      { items: new Map(), space: null, person: null, settlementNote: null },
      { id: "user-1" },
    );
    assertEquals(title, "A payment wasn’t added");
    assertEquals(
      body,
      "Notification capture needs Moneko Plus. You can still add the payment yourself.",
    );
    assertEquals(data.deep_link, PRICING_URL);
    assertStringIncludes(capturePlusEventMigration, "capture_plus_required");
  },
);

Deno.test(
  "notification capture persists only the genuine merchant field",
  () => {
    assertStringIncludes(
      saveSource,
      "const merchantForStorage = resolveWalletTransactionMerchant(tx);",
    );
    assertStringIncludes(saveSource, "merchant: merchantForStorage,");
    assertStringIncludes(
      saveSource,
      "merchant: responseExpense.merchant ?? merchantForStorage",
    );
  },
);

Deno.test(
  "terminal notification classification failures are idempotently cached",
  () => {
    assertStringIncludes(
      terminalFailureMigration,
      "claim_notification_capture_classification_v2",
    );
    assertStringIncludes(
      terminalFailureMigration,
      "v_existing.result ->> 'pipelineVersion' = p_pipeline_version",
    );
    assertStringIncludes(
      terminalFailureMigration,
      "v_existing.context_hash = p_context_hash",
    );
    assertStringIncludes(
      terminalFailureMigration,
      "pipeline_version = p_pipeline_version",
    );
    assertStringIncludes(
      terminalFailureMigration,
      "context_hash = p_context_hash",
    );
    assertStringIncludes(
      terminalFailureMigration,
      "CLASSIFICATION_RETRY_EXHAUSTED",
    );
    assertStringIncludes(terminalFailureMigration, "processing_token");
    assertStringIncludes(
      terminalFailureMigration,
      "v_existing.status = 'ignored'",
    );
    assertStringIncludes(
      terminalFailureMigration,
      "v_existing.status = 'saved'",
    );
    assertStringIncludes(
      terminalFailureMigration,
      "return jsonb_build_object(\n        'status', 'cached',",
    );
  },
);

Deno.test("classification claims pass pipeline and context dynamically", () => {
  assertStringIncludes(
    classificationSource,
    '"claim_notification_capture_classification_v2"',
  );
  assertStringIncludes(
    classificationSource,
    "p_pipeline_version: ANDROID_NOTIFICATION_CLASSIFIER_PIPELINE_VERSION",
  );
  assertStringIncludes(
    classificationSource,
    "p_context_hash: params.contextHash",
  );
  assertStringIncludes(classificationSource, "processingToken");
  assertStringIncludes(
    classificationSource,
    '.eq("processing_token", params.processingToken)',
  );
  assertStringIncludes(classificationSource, '.eq("status", "processing")');
});

Deno.test("downstream save failures persist bounded retry policy", () => {
  assertStringIncludes(
    classificationSource,
    "buildAndroidNotificationDependencyFailure(",
  );
  assertStringIncludes(classificationSource, "result: saveFailureResult");
});

Deno.test(
  "classified currency re-resolves the wallet before downstream save",
  () => {
    assertStringIncludes(
      classificationSource,
      "resolveWalletCaptureAccountForCurrency(",
    );
    assertStringIncludes(
      classificationSource,
      "transactionCurrency: classification.currency!",
    );
    assertStringIncludes(classificationSource, "accountId: captureAccountId");
    assertStringIncludes(
      classificationSource,
      "...(params.accountId ? { accountId: params.accountId } : {}),",
    );
  },
);

Deno.test(
  "notification source is preserved through the cross-source dedup RPC",
  () => {
    assertStringIncludes(
      classificationSource,
      "captureSource: resolveNotificationCaptureSource(",
    );
    assertStringIncludes(classificationSource, "params.body.captureSource,");
    assertStringIncludes(saveSource, '"ios_notification_shortcut",');
    assertStringIncludes(saveSource, "p_capture_source: params.captureSource");
    assertStringIncludes(
      saveSource,
      "buildWalletLogicalDuplicateResponse(result, params.captureSource)",
    );
  },
);

Deno.test(
  "notification classification persists bounded field provenance",
  () => {
    assertStringIncludes(
      classificationSource,
      "verification_model: params.classification?.verificationModel ?? null",
    );
    assertStringIncludes(
      classificationSource,
      "buildAndroidNotificationFieldProvenance(params.classification)",
    );
    assertStringIncludes(provenanceMigration, "verification_model text");
    assertStringIncludes(provenanceMigration, "field_provenance jsonb");
  },
);

Deno.test(
  "failed notification classification persists privacy-safe model diagnostics",
  () => {
    assertStringIncludes(
      classificationSource,
      "buildAndroidNotificationFailureResult",
    );
    assertStringIncludes(classificationSource, "result: failureResult");
    assertStringIncludes(classificationSource, "normalizationDiagnostics:");
    assertStringIncludes(
      classificationSource,
      "classification.normalizationDiagnostics",
    );
    assertStringIncludes(
      classificationSource,
      'error: "Notification classification failed"',
    );
  },
);

Deno.test(
  "failed notification classification reports a privacy-safe edge alert",
  () => {
    assertStringIncludes(classificationSource, "reportEdgeFunctionError");
    assertStringIncludes(
      classificationSource,
      'functionName: "classify-notification-capture"',
    );
    assertStringIncludes(
      classificationSource,
      "const reportError = new Error(failureResult.diagnosticCode)",
    );
    assertStringIncludes(classificationSource, "error: reportError");
    assertStringIncludes(
      classificationSource,
      "diagnostics: failureResult.diagnostics",
    );
    assertStringIncludes(
      classificationSource,
      "WALLET_CAPTURE_SAVE_HTTP_${saved.response.status}",
    );
    assertStringIncludes(
      classificationSource,
      'setStage(occurrence ? "recurring_confirmation" : "wallet_capture_save")',
    );
    assertStringIncludes(
      classificationSource,
      "dependencyCode: optionalString(saved.payload.code, 80)",
    );
    assertStringIncludes(
      classificationSource,
      "httpStatusForAndroidNotificationFailure",
    );
    assertStringIncludes(
      classificationSource,
      "claim.result.success === false && claim.result.retryable === false",
    );
    assertStringIncludes(
      classificationSource,
      'code: "CLASSIFICATION_TERMINAL"',
    );
  },
);
