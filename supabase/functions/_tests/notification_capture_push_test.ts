/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

const classificationSource = await Deno.readTextFile(
  new URL("../classify-notification-capture/index.ts", import.meta.url),
);
const walletCaptureSource = await Deno.readTextFile(
  new URL("../save-wallet-transaction/handler.ts", import.meta.url),
);
const walletPocketNotificationSource = await Deno.readTextFile(
  new URL("../shared/wallet-pocket-notification.ts", import.meta.url),
);

Deno.test(
  "Android notification classification has no push-delivery capability",
  () => {
    assertFalse(classificationSource.includes("sendDecisionPush"));
    assertFalse(
      classificationSource.includes("sendNotificationCapturePushBestEffort"),
    );
    assertFalse(classificationSource.includes("notification-capture-push"));
    assertFalse(classificationSource.includes("FIREBASE_PROJECT_ID"));
    assertFalse(classificationSource.includes("FIREBASE_SERVICE_ACCOUNT_JSON"));
    assertFalse(classificationSource.includes("messages:send"));
    assertFalse(classificationSource.includes("Notification not added"));
    assertFalse(
      classificationSource.includes("Recurring transaction already tracked"),
    );
    assertFalse(
      classificationSource.includes("notification_capture_recurring_created"),
    );
    assertFalse(
      classificationSource.includes("notification_capture_recurring_replaced"),
    );
  },
);

Deno.test(
  "silent notification classification preserves its platform source",
  () => {
    assertStringIncludes(
      classificationSource,
      "await invokeWalletCapture({",
    );
    assertStringIncludes(
      classificationSource,
      "captureSource: resolveNotificationCaptureSource(",
    );
    assertStringIncludes(classificationSource, "params.body.captureSource,");
    assertStringIncludes(
      classificationSource,
      "idempotencyKey: `${params.eventKey}|transaction`",
    );
    assertStringIncludes(
      classificationSource,
      "await finalizeClassificationEvent(",
    );
  },
);

Deno.test("notification capture saves emit one post-save wallet push", () => {
  assertStringIncludes(
    walletCaptureSource,
    "const isNotificationCapture = isNotificationCaptureSource(captureSource);",
  );
  assertFalse(classificationSource.includes("suppressNotification:"));
  // One place sends it, for every scope (tests/capture-timeline.test.mjs
  // counts the pushes).
  assertEquals(
    walletCaptureSource.match(
      /const pushLoad =\s+transactionType === "expense" && body\.suppressNotification !== true\s+\? startRead\(\(\) => import\("\.\.\/shared\/wallet-pocket-notification\.ts"\)\)\s+: null;/g,
    )?.length ?? 0,
    1,
  );
  assertEquals(
    walletCaptureSource.match(
      /if \(pushLoad\) \{\s+await afterAnswer\("save-wallet-transaction", async \(\) => \{\s+const \{ sendWalletPocketNotificationBestEffort \} = await pushLoad;\s+await sendWalletPocketNotificationBestEffort\(/g,
    )?.length ?? 0,
    1,
  );
  assertEquals(
    walletCaptureSource.split("sendWalletPocketNotificationBestEffort(").length,
    2,
  );
  assertFalse(
    walletCaptureSource.includes(
      "body.suppressNotification !== true && !isNotificationCapture",
    ),
  );
  assertStringIncludes(
    walletPocketNotificationSource,
    '.or("is_active.is.true,is_active.is.null")',
  );
  assertEquals(
    walletCaptureSource.match(
      /if \(!isNotificationCapture\) \{[\s\S]{0,2500}await notifyHouseholdTransactionMembers\(/g,
    )?.length ?? 0,
    1,
  );
});

Deno.test(
  "duplicate wallet captures return before post-save notification",
  () => {
    const duplicateReturn = walletCaptureSource.indexOf(
      "return successResponse(claimResult.cachedResponse);",
    );
    const firstNotification = walletCaptureSource.indexOf(
      "await sendWalletPocketNotificationBestEffort({",
    );

    assertEquals(duplicateReturn >= 0, true);
    assertEquals(firstNotification > duplicateReturn, true);
  },
);

Deno.test(
  "notification capture request logging exposes shape without sensitive values",
  () => {
    for (const diagnosticField of [
      "bodyKeys",
      "transactionKeys",
      "hasUserId",
      "hasHouseholdId",
      "hasAccountId",
      "hasIdempotencyKey",
      "amountType",
      "amountIsFinite",
      "merchantNameLength",
      "rawMerchantLength",
      "noteLength",
    ]) {
      assertStringIncludes(walletCaptureSource, diagnosticField);
    }
    assertStringIncludes(walletCaptureSource, "redacted: true");
    assertFalse(walletCaptureSource.includes("rawBodyText,"));
  },
);
