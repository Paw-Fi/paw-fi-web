/// <reference lib="deno.ns" />

import {
  assert,
  assertStringIncludes,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";

// Source contracts for error reporting in the account, email, preference and
// scheduled-job functions. The handlers start Deno.serve at import, so their
// reporting is pinned at the source level.

// A function that others call directly has its code in handler.ts.
const source = (name: string) =>
  Deno.readTextFile(new URL(`../${name}/handler.ts`, import.meta.url)).catch(
    () => Deno.readTextFile(new URL(`../${name}/index.ts`, import.meta.url)),
  );

const wrapped = [
  "accept-referral",
  "get-referral-code",
  "validate-referral-code",
  "send-email",
  "send-email-raw",
  "support-ticket-create",
  "expense-daily-nudges",
  "creator-notification-delivery-health",
  "creator-user-lookup",
  "pseo-manager",
  "sitemap-generator",
  "reset-financial-storage-cleanup",
  "update-preferred-language",
  "update-preferred-platform",
  "update-preferred-timezone",
];

Deno.test(
  "every handler reports unhandled and unreported 5xx failures",
  async () => {
    for (const name of wrapped) {
      const code = await source(name);
      assert(
        code.includes(`withEdgeErrorReporting("${name}"`) ||
          code.includes(`withEdgeErrorReporting<void>("${name}"`) ||
          code.includes(`withEdgeErrorReporting('${name}'`),
        `${name} must wrap its Deno.serve handler`,
      );
    }
  },
);

Deno.test(
  "a lost referral acceptance row is reported, ids stay out of context",
  async () => {
    const code = await source("accept-referral");
    assertStringIncludes(code, '"REFERRAL_ACCEPTANCE_NOT_PERSISTED"');
    assertStringIncludes(code, '"REFERRAL_PROMO_CODE_UNAVAILABLE"');
    // Raw referrer/referee ids used to be stored under unhashed context keys.
    assert(!code.includes("referrerUserId,\n          refereeUserId,"));
    assert(!code.includes("referrerUserId,\n            refereeUserId,"));
  },
);

Deno.test(
  "a support ticket failure says whether the ticket was stored",
  async () => {
    const code = await source("support-ticket-create");
    assertStringIncludes(code, '"SUPPORT_TICKET_CREATE_FAILED"');
    assertStringIncludes(code, 'ticketId ? "persisted" : "not_persisted"');
    assertStringIncludes(code, '"Invalid JSON body"');
  },
);

Deno.test("financial reset storage cleanup failure is reported", async () => {
  const code = await source("reset-financial-storage-cleanup");
  assertStringIncludes(code, '"FINANCIAL_STORAGE_CLEANUP_FAILED"');
  assertStringIncludes(code, '"STORAGE_CLEANUP_CLAIM_FAILED"');
  // A duplicate dispatch is a conflict, not a server failure.
  assertStringIncludes(code, '"CLEANUP_JOB_NOT_CLAIMABLE" },\n      409');
});

// tests/logging-reminders-postgres.test.mjs runs the failure itself.
Deno.test("each kind of daily reminder reports its own failure", async () => {
  const code = await source("expense-daily-nudges");
  assertStringIncludes(code, '"LOG_REMINDERS_NOT_QUEUED"');
  assertStringIncludes(code, '"BANK_REMINDERS_NOT_QUEUED"');
  assertStringIncludes(code, '"IMPORT_REVIEW_REMINDERS_NOT_QUEUED"');
  assertStringIncludes(code, "reportEdgeFunctionError({");
});

Deno.test("send-email logs no recipient addresses", async () => {
  const code = await source("send-email");
  assert(!code.includes("${webhook.record.email}"));
  assert(!code.includes("${userData.email}"));
});

Deno.test("an unknown SEO slug is a 404, not a reported failure", async () => {
  const code = await source("pseo-manager");
  assertStringIncludes(code, "=== 'PGRST116'");
  assertStringIncludes(code, "'SEO_PAGE_QUERY_FAILED'");
});
