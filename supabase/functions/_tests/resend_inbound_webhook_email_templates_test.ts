/// <reference lib="deno.ns" />

import {
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { createFollowupEmailBuilder } from "../resend-inbound-webhook/email-templates/import-followup-email.ts";
import { buildImportReviewRequiredEmail } from "../resend-inbound-webhook/email-templates/import-review-required-email.ts";
import {
  createImportUnavailableEmailBuilder,
  importUnavailableReasons,
} from "../resend-inbound-webhook/email-templates/import-unavailable-email.ts";

Deno.test("the reply to an import names what was not imported, and why", () => {
  const attachmentResults = [
    { filename: "a.pdf", success: true, itemCount: 2 },
    {
      filename: "票据-6.pdf",
      success: false,
      itemCount: 0,
      error: "Not imported. Forward this file in another email.",
    },
    { filename: "Email body", success: false, itemCount: 0, error: "Too many" },
  ];
  const replies = [
    createFollowupEmailBuilder({
      appTransactionsUrl: "moneko://home",
      importInboxEmail: "files@inbound.moneko.io",
      supportEmail: "hello@moneko.io",
    })({
      senderEmail: "user@example.com",
      subjectLine: "",
      savedCount: 2,
      duplicateCount: 0,
      failedCount: 0,
      rejectedCount: 0,
      transactions: [],
      attachmentResults,
    }),
    buildImportReviewRequiredEmail({
      reviewUrl: "https://moneko.io/import-review/1",
      savedCount: 2,
      reviewCount: 1,
      rejectedCount: 0,
      attachmentResults,
    }),
  ];
  for (const reply of replies) {
    // The other languages keep their translated sentences around the names.
    for (const email of [reply, reply.localize!("de")]) {
      for (const part of [email.html, email.text]) {
        assertStringIncludes(
          part,
          "票据-6.pdf: Not imported. Forward this file in another email.",
        );
        assertStringIncludes(part, "Email body: Too many");
      }
      assertEquals(email.text.includes("a.pdf"), false);
    }
    assertEquals(reply.localize!("de").text.includes("Saved:"), false);
    assertEquals(reply.localize!("de").text.includes("We imported"), false);
  }
  const complete = buildImportReviewRequiredEmail({
    reviewUrl: "https://moneko.io/import-review/1",
    savedCount: 2,
    reviewCount: 1,
    rejectedCount: 0,
    attachmentResults: attachmentResults.slice(0, 1),
  });
  assertEquals(complete.html.includes("Not imported"), false);
  assertEquals(complete.text.includes("Not imported"), false);
});

Deno.test("the reply says how many entries of the email's text were left out", () => {
  const replies = (rejectedCount: number) => [
    createFollowupEmailBuilder({
      appTransactionsUrl: "moneko://home",
      importInboxEmail: "files@inbound.moneko.io",
      supportEmail: "hello@moneko.io",
    })({
      senderEmail: "user@example.com",
      subjectLine: "",
      savedCount: 7,
      duplicateCount: 0,
      failedCount: 0,
      rejectedCount,
      transactions: [],
      attachmentResults: [],
    }),
    buildImportReviewRequiredEmail({
      reviewUrl: "https://moneko.io/import-review/1",
      savedCount: 7,
      reviewCount: 1,
      rejectedCount,
      attachmentResults: [],
    }),
  ];
  const label = "Not imported from the email text: ";
  for (const reply of replies(4)) {
    assertStringIncludes(reply.html, `${label}4 (`);
    assertStringIncludes(reply.text, `${label}4 (`);
    for (
      // deno-fmt-ignore
      const language of [
        "de",
        "es",
        "fr",
        "it",
        "ja",
        "ko",
        "nl",
        "ur",
        "ru",
        "th",
        "uk",
        "zh",
        "zh-TW",
        "vi",
      ]
    ) {
      const { html, text } = reply.localize!(language);
      for (const part of [html, text]) {
        assertEquals(part.includes(label), false, language);
        assertMatch(part, /: ?4(?!\d)|：4(?!\d)/, language);
      }
    }
  }
  for (const reply of replies(0)) {
    assertEquals(`${reply.html}${reply.text}`.includes(label), false);
  }
});

Deno.test("the review email of an unconfirmed sender says why nothing was saved", () => {
  const params = {
    reviewUrl: "https://moneko.io/import-review/1",
    savedCount: 0,
    reviewCount: 2,
    rejectedCount: 0,
    attachmentResults: [],
  };
  const sender = "user+<b>@example.com";
  const unconfirmed = buildImportReviewRequiredEmail({
    ...params,
    unconfirmedSender: sender,
  });
  const reason = "We could not confirm that this email really came from ";
  assertStringIncludes(unconfirmed.text, `${reason}${sender}, so nothing`);
  assertStringIncludes(unconfirmed.html, `${reason}user+&lt;b&gt;@example.com`);
  assertEquals(unconfirmed.text.includes("more than one source"), false);
  for (const language of ["de", "ja", "ur", "zh-TW"]) {
    const email = unconfirmed.localize!(language);
    assertStringIncludes(email.text, sender);
    assertEquals(email.text.includes(reason), false, language);
  }
  const uncertain = buildImportReviewRequiredEmail(params);
  assertStringIncludes(uncertain.text, "more than one source");
  assertEquals(uncertain.text.includes(reason), false);
});

const buildEmail = createImportUnavailableEmailBuilder({
  importInboxEmail: "files@inbound.moneko.io",
  supportEmail: "hello@moneko.io",
});

Deno.test(
  "email import unavailable emails give each setup scenario a clear action",
  () => {
    const cases = [
      [
        importUnavailableReasons.senderNotWhitelisted,
        "Allow this sender for Moneko email import",
        "add this sender",
      ],
      [
        importUnavailableReasons.importDisabled,
        "Enable Moneko email import to continue",
        "enable Email File Import",
      ],
      [
        importUnavailableReasons.subscriptionRequired,
        "Moneko Plus is required for email import",
        "moneko.io/pricing",
      ],
      [
        importUnavailableReasons.senderNotVerified,
        "Moneko could not verify this email sender",
        "did not pass our sender authentication checks",
      ],
      [
        importUnavailableReasons.noSupportedContent,
        "Moneko could not find importable content",
        "supported PDF, CSV, or Excel",
      ],
    ] as const;

    for (const [reason, subject, expectedText] of cases) {
      const email = buildEmail({ senderEmail: "user@example.com", reason });
      assertEquals(email.subject, subject);
      assertStringIncludes(email.html, expectedText);
      assertStringIncludes(email.text, expectedText);
    }
  },
);
