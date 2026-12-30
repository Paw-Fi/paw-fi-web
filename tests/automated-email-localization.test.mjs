import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import * as templates from "../supabase/functions/shared/email-templates.ts";
import { createEmailTranslator } from "../supabase/functions/shared/automated-email-localization.ts";
import { emailCatalogs } from "../supabase/functions/shared/email-translations/catalogs.ts";
import {
  loadRecipientEmailLanguage,
  resolveEmailLanguage,
} from "../supabase/functions/shared/email-language.ts";
import { resolveResendApiBaseUrl } from "../supabase/functions/shared/resend-api.ts";
import messages from "../supabase/functions/shared/email-translations.json" with {
  type: "json",
};

const fields = (email) => ({
  html: email.html,
  text: email.text,
  subject: email.subject,
});

const baselines = JSON.parse(
  readFileSync(
    new URL("./automated-email-english-baselines.json", import.meta.url),
    "utf8",
  ),
);
const hashEmail = (email) =>
  Object.fromEntries(
    Object.entries(fields(email)).map((
      [key, value],
    ) => [key, createHash("sha256").update(value).digest("hex")]),
  );
const data = {
  name: "小明 <&>",
  email: "person@example.test",
  planName: "Moneko Plus",
  endDate: "2026-12-01",
  trialEndDate: "2026-11-01",
  chargeDate: "2026-12-01",
  completionDate: "2026-10-01",
  expiryDate: "2026-11-10",
  paymentDate: "2026-10-01",
  amount: 123.45,
  currency: "EUR",
  daysUntil: 3,
  daysSinceInvite: 1,
  expiryHours: 24,
  discountPercent: 50,
  reminderTier: 1,
  daysUntilExpiry: 2,
  changeType: "upgrade",
  inviterName: "أحمد",
  inviteeName: "佐藤",
  householdName: "家族 <&>",
  personalMessage: "Open Moneko <script>秘密</script>",
  referrerName: "Zoë",
  refereeName: "山田",
  courseName: "Course <&>",
  invoiceNumber: "INV-123",
  paymentMethodType: "Visa",
  paymentMethodDetails: "4242",
  failureReason: "Provider supplied <&> reason",
  title: "Title <&>",
  message: "Personal message <&>",
  supportingMessage: "Supporting <&>",
  preheader: "Preview <&>",
  subject: "Subject <&>",
  actionText: "Action",
  appUrl: "moneko://home",
  dashboardUrl: "https://moneko.io/dashboard",
  inviteUrl: "https://moneko.io/invites/token",
  actionUrl: "https://moneko.io/action",
  certificateUrl: "https://moneko.io/certificate",
  nextCourseUrl: "https://moneko.io/course",
  invoiceUrl: "https://invoice.stripe.com/i/test?token=a%2Bb#secret",
  invoicePdfUrl: "https://invoice.stripe.com/i/test.pdf",
  authenticationUrl: "https://invoice.stripe.com/auth?secret=keep%2Bexact",
  updatePaymentUrl: "https://moneko.io/update",
  resubscribeUrl: "https://moneko.io/pricing",
};
const variants = {
  subscriptionCreatedTemplate: [{}, { isLifetime: true }, {
    endDate: undefined,
  }],
  subscriptionUpdatedTemplate: [
    "upgrade",
    "downgrade",
    "renewal",
    "interval_changed",
  ].map((changeType) => ({ changeType })),
  subscriptionCanceledTemplate: [{ immediateCancel: true }, {
    immediateCancel: false,
  }, { immediateCancel: false, endDate: null }],
  refundFailedTemplate: [{}, { accessRestored: true }, {
    failureReason: undefined,
  }],
  paymentFailedTemplate: [{}, { isDowngraded: true }, {
    failureReason: undefined,
    updatePaymentUrl: undefined,
  }],
  referralAcceptedTemplate: [{}, { refereeName: "" }],
  householdInviteTemplate: [
    {},
    { inviterName: "", householdName: "", personalMessage: "" },
    { householdName: "" },
    { inviterName: "" },
  ],
  courseCompletionTemplate: [{}, {
    certificateUrl: undefined,
    nextCourseUrl: undefined,
  }],
  invoiceFinalizedTemplate: [{ dueDate: "2026-12-01" }, {
    invoicePdfUrl: undefined,
  }],
  invoiceUpcomingTemplate: [{}, { daysUntil: 9 }, {
    updatePaymentUrl: undefined,
  }],
  paymentActionRequiredTemplate: [{}, { expiryHours: undefined }],
  invoicePaymentSucceededTemplate: [{}, { isRenewal: true }, {
    invoicePdfUrl: undefined,
  }],
  notificationTemplate: [{}, {
    preheader: undefined,
    supportingMessage: undefined,
    actionUrl: undefined,
    subject: undefined,
  }],
  inviteReminderInviterTemplate: [1, 2, 3].map((reminderTier) => ({
    reminderTier,
  })),
  inviteReminderInviteeTemplate: [1, 2, 3].map((reminderTier) => ({
    reminderTier,
  })),
};

for (const [name, build] of Object.entries(templates)) {
  for (const [index, overrides] of (variants[name] ?? [{}]).entries()) {
    test(`${name} branch ${index}: preserves the current English MIME parts and subject`, () => {
      const args = { ...data, ...overrides };
      const current = build(args);
      const expected = baselines[`${name}:${index}`];
      assert.deepEqual(hashEmail(current), expected);
      assert.deepEqual(hashEmail(current.localize("unsupported")), expected);
    });
  }
}

test("the single translation file has English source and all 15 language fields", () => {
  const languages = [
    "en",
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
    "zh_TW",
    "vi",
  ];
  assert.ok(Object.keys(messages).length >= 367);
  const english = new Set();
  for (const [key, entry] of Object.entries(messages)) {
    assert.deepEqual(Object.keys(entry).sort(), [...languages].sort(), key);
    assert.ok(entry.en.trim(), key);
    assert.ok(!english.has(entry.en), `Duplicate English source: ${key}`);
    english.add(entry.en);
    for (const language of languages) {
      assert.equal(typeof entry[language], "string");
      if (entry[language].trim()) {
        assert.deepEqual(
          (entry[language].match(/\{\d+\}/g) ?? []).sort(),
          (entry.en.match(/\{\d+\}/g) ?? []).sort(),
          `${key}.${language}: preserve placeholders`,
        );
      }
    }
  }
});

test("supported language normalization preserves Chinese scripts and English fallback", () => {
  for (
    const [input, expected] of [
      ["fr_CA", "fr"],
      ["es-MX", "es"],
      ["KR_kr", "ko"],
      ["cn", "zh"],
      ["zh_TW", "zh-TW"],
      ["zh-HK", "zh-TW"],
      ["zh-Hant-CN", "zh-TW"],
      ["zh-Hans-TW", "zh"],
      ["pt-BR", "en"],
      [null, "en"],
      ["not_a_locale", "en"],
    ]
  ) assert.equal(resolveEmailLanguage(input), expected);
});

test("blank catalogs retain the complete English version including dates and HTML language", () => {
  const saved = emailCatalogs.de;
  emailCatalogs.de = {};
  try {
    const email = templates.invoiceUpcomingTemplate(data);
    assert.deepEqual(fields(email.localize("de-DE")), fields(email));
  } finally {
    emailCatalogs.de = saved;
  }
});

test("filled entries translate copy, preserve inline markup and leave user values opaque", () => {
  const saved = emailCatalogs.fr;
  emailCatalogs.fr = {
    "Open Moneko": "Ouvrir Moneko",
    "Hello {2}, your payment is {1}.":
      "Bonjour {2}, votre paiement est de {1}.",
  };
  try {
    const { t, h } = createEmailTranslator("fr");
    assert.equal(t("Open Moneko"), "Ouvrir Moneko");
    assert.equal(h`<p>${"Open Moneko"}</p>`, "<p>Open Moneko</p>");
    assert.equal(
      h`<p>Hello <strong>${"Open Moneko &lt;x&gt;"}</strong>, your payment is ${"€123.45"}.</p>`,
      "<p>Bonjour <strong>Open Moneko &lt;x&gt;</strong>, votre paiement est de €123.45.</p>",
    );
    assert.equal(t`\nOpen ${"$&{0}"}\n`, "\nOpen $&{0}\n");
  } finally {
    emailCatalogs.fr = saved;
  }
});

test("a filled template entry changes subject and both MIME parts without altering links or personal messages", () => {
  const saved = emailCatalogs.fr;
  emailCatalogs.fr = {
    "Open Moneko": "Ouvrir Moneko",
    "Welcome to Moneko!": "Bienvenue sur Moneko !",
    "Welcome to Moneko! 🎉": "Bienvenue sur Moneko ! 🎉",
  };
  try {
    const email = templates.welcomeTemplate(data).localize("fr-CA");
    assert.equal(email.subject, "Bienvenue sur Moneko !");
    assert.match(email.html, /lang="fr"/);
    assert.match(email.html, /Ouvrir Moneko/);
    assert.match(email.text, /Ouvrir Moneko/);
    assert.ok(email.html.includes('href="moneko://home"'));
    const invite = templates.householdInviteTemplate(data).localize("fr");
    assert.ok(
      invite.html.includes("Open Moneko &lt;script&gt;秘密&lt;/script&gt;"),
    );
    assert.ok(invite.html.includes(data.inviteUrl));
  } finally {
    emailCatalogs.fr = saved;
  }
});

test("Urdu templates declare right-to-left direction", () => {
  const saved = emailCatalogs.ur;
  emailCatalogs.ur = { "Open Moneko": "Moneko کھولیں" };
  try {
    assert.match(
      templates.welcomeTemplate(data).localize("ur").html,
      /lang="ur" dir="rtl"/,
    );
  } finally {
    emailCatalogs.ur = saved;
  }
});

test("stored-language REST reads isolate the recipient and an explicit import account", async () => {
  const originalFetch = globalThis.fetch;
  const originalDeno = globalThis.Deno;
  const urls = [];
  globalThis.Deno = {
    env: {
      get: (key) =>
        key === "SUPABASE_URL"
          ? "https://backend.example.test"
          : "service-test",
    },
  };
  globalThis.fetch = (url) => {
    urls.push(new URL(url));
    return Promise.resolve(Response.json(
      new URL(url).pathname.endsWith("/users")
        ? [{ id: "actor" }]
        : [{ preferred_language: "zh_TW" }],
    ));
  };
  try {
    assert.equal(
      await loadRecipientEmailLanguage("PERSON@example.test"),
      "zh-TW",
    );
    assert.equal(urls[0].searchParams.get("email"), "eq.person@example.test");
    assert.equal(urls[1].searchParams.get("user_id"), "eq.actor");
    assert.equal(urls[1].searchParams.get("order"), "id.desc");
    urls.length = 0;
    assert.equal(
      await loadRecipientEmailLanguage(
        "shared-sender@example.test",
        "second-account",
      ),
      "zh-TW",
    );
    assert.equal(urls.length, 1);
    assert.equal(urls[0].searchParams.get("user_id"), "eq.second-account");
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Deno = originalDeno;
  }
});

test("lookup failures and ambiguous mailboxes fail instead of guessing another account's language", async () => {
  const originalFetch = globalThis.fetch;
  const originalDeno = globalThis.Deno;
  globalThis.Deno = {
    env: {
      get: (key) =>
        key === "SUPABASE_URL"
          ? "https://backend.example.test"
          : "service-test",
    },
  };
  try {
    globalThis.fetch = () =>
      Promise.resolve(new Response("unavailable", { status: 503 }));
    await assert.rejects(
      loadRecipientEmailLanguage("person@example.test"),
      /lookup failed/,
    );
    globalThis.fetch = () =>
      Promise.resolve(Response.json([{ id: "a" }, { id: "b" }]));
    await assert.rejects(
      loadRecipientEmailLanguage("person@example.test"),
      /Ambiguous/,
    );
    globalThis.fetch = () => Promise.resolve(Response.json([]));
    assert.equal(
      await loadRecipientEmailLanguage("external@example.test"),
      "en",
    );
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Deno = originalDeno;
  }
});

function emailServiceHarness() {
  const source = readFileSync(
    new URL("../supabase/functions/shared/email-service.ts", import.meta.url),
    "utf8",
  );
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  const errors = [];
  runInNewContext(compiled.outputText, {
    exports,
    fetch: (...args) => globalThis.fetch(...args),
    // The per-test environments answer every key; the local-stack Resend
    // stub is never configured outside the disposable runner.
    Deno: {
      env: {
        get: (key) =>
          key === "MONEKO_LOCAL_RESEND_STUB_URL"
            ? undefined
            : globalThis.Deno.env.get(key),
      },
    },
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (callback) => {
      callback();
      return 0;
    },
    require: (specifier) => {
      if (specifier === "./email-language.ts") {
        return { loadRecipientEmailLanguage };
      }
      if (specifier === "./resend-api.ts") return { resolveResendApiBaseUrl };
      if (specifier === "./edge-error-alert.ts") {
        return {
          reportEdgeFunctionError: (error) => {
            errors.push(error);
            return Promise.resolve();
          },
        };
      }
      throw new Error(`Unexpected email-service import: ${specifier}`);
    },
  });
  return { ...exports, errors };
}

test("delivery localizes both MIME parts from the stored preference and preserves delivery metadata through retry", async () => {
  const originalFetch = globalThis.fetch;
  const originalDeno = globalThis.Deno;
  const saved = emailCatalogs.fr;
  const payloads = [];
  const preferenceReads = [];
  emailCatalogs.fr = {
    "Welcome to Moneko!": "Bienvenue sur Moneko !",
    "Open Moneko": "Ouvrir Moneko",
  };
  globalThis.Deno = {
    env: {
      get: (key) =>
        key === "SUPABASE_URL"
          ? "https://backend.example.test"
          : key === "EMAIL_TEST_MODE"
          ? undefined
          : "test-key",
    },
  };
  globalThis.fetch = (url, options) => {
    if (String(url).startsWith("https://api.resend.com/")) {
      payloads.push({
        body: JSON.parse(options.body),
        headers: options.headers,
      });
      return Promise.resolve(
        payloads.length === 1
          ? Response.json({ message: "retry" }, { status: 503 })
          : Response.json({ id: "mail-1" }),
      );
    }
    preferenceReads.push(String(url));
    return Promise.resolve(Response.json([{ preferred_language: "fr-CA" }]));
  };
  try {
    const service = emailServiceHarness();
    const template = templates.welcomeTemplate(data);
    const result = await service.sendEmail({
      to: "recipient@example.test",
      ...template,
      recipientUserId: "actor",
      from: "Moneko <hello@moneko.io>",
      replyTo: "reply@example.test",
      idempotencyKey: "event-123",
      attachments: [{ filename: "invoice.pdf", content: "bytes" }],
    });
    assert.equal(result.success, true);
    assert.equal(preferenceReads.length, 1);
    assert.equal(
      new URL(preferenceReads[0]).searchParams.get("user_id"),
      "eq.actor",
    );
    assert.equal(payloads.length, 2);
    assert.deepEqual(payloads[0], payloads[1]);
    assert.equal(payloads[0].body.subject, "Bienvenue sur Moneko !");
    assert.match(payloads[0].body.html, /Ouvrir Moneko/);
    assert.match(payloads[0].body.text, /Ouvrir Moneko/);
    assert.equal(payloads[0].body.to, "recipient@example.test");
    assert.equal(payloads[0].body.reply_to, "reply@example.test");
    assert.equal(payloads[0].headers["Idempotency-Key"], "event-123");
    assert.equal(payloads[0].body.attachments[0].content, "bytes");
    assert.equal("localize" in payloads[0].body, false);
    assert.equal("recipientUserId" in payloads[0].body, false);
    assert.equal(service.errors.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Deno = originalDeno;
    emailCatalogs.fr = saved;
  }
});

test("a preference outage does not send the email in a guessed language", async () => {
  const originalFetch = globalThis.fetch;
  const originalDeno = globalThis.Deno;
  const requests = [];
  globalThis.Deno = {
    env: {
      get: (key) =>
        key === "SUPABASE_URL" ? "https://backend.example.test" : "test-key",
    },
  };
  globalThis.fetch = (url) => {
    requests.push(String(url));
    return Promise.resolve(new Response("unavailable", { status: 503 }));
  };
  try {
    const service = emailServiceHarness();
    const result = await service.sendEmail({
      to: "recipient@example.test",
      ...templates.welcomeTemplate(data),
      recipientUserId: "actor",
    });
    assert.equal(result.success, false);
    assert.equal(requests.length, 1);
    assert.equal(requests.some((url) => url.includes("api.resend.com")), false);
    assert.equal(service.errors.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Deno = originalDeno;
  }
});

test("raw custom emails keep their supplied copy and require no preference lookup", async () => {
  const originalFetch = globalThis.fetch;
  const originalDeno = globalThis.Deno;
  const requests = [];
  globalThis.Deno = { env: { get: () => undefined } };
  globalThis.fetch = (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) });
    return Promise.resolve(Response.json({ id: "raw" }));
  };
  try {
    const result = await emailServiceHarness().sendEmail({
      to: "external@example.test",
      subject: "Custom subject",
      html: "<p>Personal message</p>",
      text: "Personal message",
    });
    assert.equal(result.success, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://api.resend.com/emails");
    assert.equal(requests[0].body.subject, "Custom subject");
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Deno = originalDeno;
  }
});

test("all translated invitation reminder headings and subjects use their catalog entries", () => {
  for (
    const language of Object.keys(messages.reminderYourInvitationToExpiresSoon)
  ) {
    if (language === "en") continue;
    const fill = (entry) =>
      entry[language].replace(/\{0\}/g, () => data.householdName);
    const inviter = templates.inviteReminderInviterTemplate({
      ...data,
      reminderTier: 3,
    }).localize(language);
    const invitee = templates.inviteReminderInviteeTemplate({
      ...data,
      reminderTier: 2,
    }).localize(language);
    // "Your invitation to …" is what the invited person reads.
    assert.equal(
      inviter.subject,
      messages.hasnTJoinedYet[language]
        .replace("{0}", () => data.inviteeName)
        .replace("{1}", () => data.householdName),
      language,
    );
    assert.equal(
      templates.inviteReminderInviteeTemplate({ ...data, reminderTier: 3 })
        .localize(language).subject,
      fill(messages.reminderYourInvitationToExpiresSoon),
      language,
    );
    assert.equal(
      invitee.subject,
      fill(messages.reminderYourInvitationToIsStillAvailable),
      language,
    );
    assert.ok(
      invitee.text.includes(
        fill(messages.reminderYourInvitationToIsStillAvailableTitle),
      ),
      language,
    );
  }
});

test("an invitation reminder says how long ago in the right form, and never a number for the end", () => {
  const daysAgo = {
    en: ["1 day ago", "3 days ago", "7 days ago"],
    de: ["vor 1 Tag", "vor 3 Tagen", "vor 7 Tagen"],
    ru: ["1 день назад", "3 дня назад", "7 дней назад"],
    uk: ["1 день тому", "3 дні тому", "7 днів тому"],
  };
  for (const language of Object.keys(messages.pendingInvitation)) {
    for (const [index, daysSinceInvite] of [1, 3, 7].entries()) {
      for (const reminderTier of [1, 2, 3]) {
        const reminder = { ...data, daysSinceInvite, reminderTier };
        for (
          const [side, build] of [
            ["inviter", templates.inviteReminderInviterTemplate],
            ["invited", templates.inviteReminderInviteeTemplate],
          ]
        ) {
          const { subject, text } = build(reminder).localize(language);
          const name = `${side} ${language} ${daysSinceInvite}/${reminderTier}`;
          if (daysAgo[language]) {
            assert.ok(
              text.includes(daysAgo[language][index]),
              `${name}: ${text}`,
            );
          }
          assert.ok(!text.includes("yesterday"), name);
          const numbers = `${subject} ${text}`
            .replace(/https?:\S+/g, "")
            .match(/\d+/g);
          assert.deepEqual(numbers, [String(daysSinceInvite)], name);
        }
      }
    }
  }
});

test("the inviter gets the invitation link to copy, not to open", () => {
  for (const language of Object.keys(messages.pendingInvitation)) {
    for (const reminderTier of [1, 2, 3]) {
      const email = templates.inviteReminderInviterTemplate({
        ...data,
        reminderTier,
      }).localize(language);
      assert.ok(email.text.includes(data.inviteUrl), language);
      assert.ok(email.html.includes(`>${data.inviteUrl}<`), language);
      assert.ok(!email.html.includes(`href="${data.inviteUrl}`), language);
    }
  }
});

test("translated email copyright renders as a symbol without double-escaped entities", () => {
  for (
    const language of Object.keys(messages.copy2026MonekoAllRightsReserved)
  ) {
    if (language === "en") continue;
    const email = templates.welcomeTemplate(data).localize(language);
    assert.ok(email.html.includes("© 2026 Moneko"), language);
    assert.ok(!email.html.includes("&amp;copy;"), language);
  }
});

const normalizeCatalogLookupKey = (value) =>
  value.trim().replace(/\s+/g, " ");
const emailCatalogLookupKeys = new Set(
  Object.values(messages).map((entry) => normalizeCatalogLookupKey(entry.en)),
);

function emailTemplateSkeleton(node) {
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return null;
  let output = node.head.text;
  node.templateSpans.forEach((span, index) => {
    output += `{${index}}` + span.literal.text;
  });
  return output;
}

function emailExpressionKey(node, constants) {
  if (!node) return null;
  if (ts.isStringLiteral(node)) return node.text;
  if (
    ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)
  ) {
    return emailTemplateSkeleton(node);
  }
  if (ts.isIdentifier(node)) return constants.get(node.text) ?? null;
  if (ts.isParenthesizedExpression(node)) {
    return emailExpressionKey(node.expression, constants);
  }
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
    return emailExpressionKey(node.expression, constants);
  }
  return null;
}

function emailHtmlLookupKeys(skeleton, valueCount) {
  const keys = [];
  let nextReplacement = valueCount;
  const blocks = skeleton.replace(
    /<(p|li|h[1-6])\b([^>]*)>([\s\S]*?)<\/\1>/g,
    (_match, tag, attributes, body) => {
      const sentence = body.replace(
        /<(strong|em|a|b|i|code|bdi)\b([^>]*)>([\s\S]*?)<\/\1>/g,
        (_inline, _inlineTag, _inlineAttributes, label) => {
          const index = nextReplacement++;
          keys.push(label);
          return `{${index}}`;
        },
      );
      keys.push(sentence);
      return `<${tag}${attributes}>${sentence}</${tag}>`;
    },
  );
  blocks.replace(/(^|>)([^<]*)(?=<|$)/g, (match, _boundary, text) => {
    if (text.trim()) keys.push(text.trim());
    return match;
  });
  return keys;
}

function requiresEmailCatalogEntry(key) {
  const withoutMarkup = key.replace(
    /<\/?(?:strong|em|a|b|i|code|bdi|br)\b[^>]*>/g,
    "",
  );
  const withoutOpaqueValues = withoutMarkup
    .replace(/\{\d+\}/g, "")
    .replace(/&[A-Za-z#0-9]+;/g, "")
    .trim();
  if (!/[A-Za-z]/.test(withoutOpaqueValues)) return false;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(key.trim())) return false;
  return !["App Store", "Google Play", "Moneko"].includes(key.trim());
}

test("every authored email copy lookup matches the translation catalog", () => {
  const sourceFiles = [
    ["supabase/functions/shared/email-templates.ts"],
    ["supabase/functions/shared/email-layout.ts"],
    ["supabase/functions/shared/email-sender-verification.ts"],
    ["supabase/functions/shared/ticket-closed-email.ts"],
    ["supabase/functions/resend-inbound-webhook/email-templates/import-followup-email.ts"],
    ["supabase/functions/resend-inbound-webhook/email-templates/import-review-required-email.ts"],
    ["supabase/functions/resend-inbound-webhook/email-templates/import-unavailable-email.ts"],
    ["supabase/functions/households-accept-invite/index.ts"],
    [
      "supabase/functions/households-send-push-notification/index.ts",
      "sendPocketsMonthReviewEmail",
    ],
    ["supabase/functions/send-email/index.ts"],
    ["supabase/functions/plaid-maintenance/index.ts"],
    ["supabase/functions/shared/year-review/email.ts"],
    ["supabase/functions/shared/year-review/receipt.ts"],
  ];
  const uncovered = [];
  let covered = 0;
  for (
    const key of [
      "transaction",
      "transactions",
      "reason",
      "reasons",
      "hour",
      "hours",
      "day",
      "days",
      "Day",
      "Days",
    ]
  ) {
    assert.ok(emailCatalogLookupKeys.has(key), key);
  }

  for (const [file, withinFunction] of sourceFiles) {
    const sourceText = readFileSync(
      new URL(`../${file}`, import.meta.url),
      "utf8",
    );
    const sourceFile = ts.createSourceFile(
      file,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    let scope = { start: 0, end: sourceText.length };
    if (withinFunction) {
      let match;
      const findFunction = (node) => {
        if (
          ts.isFunctionDeclaration(node) && node.name?.text === withinFunction
        ) {
          match = node;
          return;
        }
        ts.forEachChild(node, findFunction);
      };
      findFunction(sourceFile);
      assert.ok(match, `${file}: missing ${withinFunction}`);
      scope = { start: match.getStart(), end: match.getEnd() };
    }
    const inScope = (node) =>
      node.getStart() >= scope.start && node.getEnd() <= scope.end;
    const constants = new Map();
    const collectConstants = (node) => {
      if (
        inScope(node) && ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) && node.initializer
      ) {
        const key = emailExpressionKey(node.initializer, constants);
        if (key !== null) constants.set(node.name.text, key);
      }
      ts.forEachChild(node, collectConstants);
    };
    collectConstants(sourceFile);
    const record = (node, key) => {
      if (key === null || !inScope(node)) return;
      const normalized = normalizeCatalogLookupKey(key);
      if (
        emailCatalogLookupKeys.has(normalized) ||
        !requiresEmailCatalogEntry(normalized)
      ) {
        covered += 1;
        return;
      }
      const position = sourceFile.getLineAndCharacterOfPosition(node.getStart());
      uncovered.push(`${file}:${position.line + 1}: ${JSON.stringify(normalized)}`);
    };
    const visit = (node) => {
      if (
        ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
        node.expression.text === "t"
      ) {
        record(node, emailExpressionKey(node.arguments[0], constants));
      } else if (
        ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) &&
        node.tag.text === "t"
      ) {
        record(node, emailTemplateSkeleton(node.template));
      } else if (
        ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) &&
        node.tag.text === "h"
      ) {
        const skeleton = emailTemplateSkeleton(node.template);
        if (skeleton !== null) {
          const valueCount = ts.isTemplateExpression(node.template)
            ? node.template.templateSpans.length
            : 0;
          for (const key of emailHtmlLookupKeys(skeleton, valueCount)) {
            record(node, key);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }

  assert.ok(covered > 700, `expected broad coverage, got ${covered}`);
  assert.deepEqual(uncovered, []);
});
