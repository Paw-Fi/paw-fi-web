import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { supabaseKeysModule } from "./support/supabase-keys-module.mjs";
import ts from "typescript";
import * as aiProcessingChoice from "../supabase/functions/shared/ai-processing-choice.ts";
import * as emailImport from "../supabase/functions/shared/email-import.ts";
import * as importMessage from "../supabase/functions/shared/email-import-message.ts";
import * as importDedupe from "../supabase/functions/shared/import-dedupe.ts";
import * as eventState from "../supabase/functions/shared/email-import-event-state.ts";
import * as senderAlignment from "../supabase/functions/shared/email-sender-alignment.ts";
import * as senderVerification from "../supabase/functions/shared/email-sender-verification.ts";
import * as timezone from "../supabase/functions/shared/timezone.ts";
import * as merchantPolicy from "../supabase/functions/shared/merchant-auto-resolution-policy.ts";
import * as reviewTokens from "../supabase/functions/shared/email-import-review.ts";
import { resolveResendApiBaseUrl } from "../supabase/functions/shared/resend-api.ts";
import {
  hasPlusEntitlement,
  loadLatestSubscriptionForUser,
} from "../supabase/functions/shared/plus-entitlement.ts";

const userA = "11111111-1111-4111-8111-111111111111";
const userB = "22222222-2222-4222-8222-222222222222";
const walletA = "33333333-3333-4333-8333-333333333333";
const walletB = "44444444-4444-4444-8444-444444444444";
const spaceB = "55555555-5555-4555-8555-555555555555";
const transaction = {
  type: "expense",
  amount: 12.5,
  currency: "USD",
  date: "2026-10-03",
  category: "groceries",
  merchant: "Store",
};
// The results the receiving server writes for a mail: from the owner of the
// From address, and from a stranger who only wrote that address in From.
const receivedResults = (domain, dmarc) =>
  `amazonses.com; spf=pass (spfCheck: domain of ${domain} designates 203.0.113.9 as permitted sender) client-ip=203.0.113.9; envelope-from=bounce@${domain}; helo=mail.${domain}; dkim=pass header.i=@${domain}; dmarc=${dmarc} header.from=example.com;`;
// The key a transaction of mail "receipt-1" is stored under.
const requestKey = (userId, { type, amount, currency, date }, equalBefore = 0) =>
  `email-import:receipt-1:${userId}:${type}:${Math.round(amount * 100)}:${currency}:${date}:${equalBefore}`;
const extraAccepted = { ...transaction, amount: 100 }; // the first of options.extraAccepted
const genuineHeaders = {
  "authentication-results": receivedResults("example.com", "pass"),
};
const strangerHeaders = {
  "authentication-results": receivedResults("attacker.test", "fail"),
};
// The provider's own verdicts on the same two mails.
const genuineVerdicts = { spf: "pass", dkim: "pass", dmarc: "pass" };
const strangerVerdicts = { spf: "pass", dkim: "gray", dmarc: "fail" };
const strangersMail = { headers: strangerHeaders, authentication: strangerVerdicts };
const firebaseAccount = JSON.stringify({
  client_email: "push@example.test",
  private_key: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" }),
});
const source = readFileSync(
  new URL(
    "../supabase/functions/resend-inbound-webhook/index.ts",
    import.meta.url,
  ),
  "utf8",
).replaceAll("import.meta.main", "false");
const compiled = ts.transpileModule(source, {
  reportDiagnostics: true,
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});

function harness(options = {}) {
  const events = [];
  const saves = [];
  const emails = [];
  const errors = [];
  const reports = []; // edge error reports
  const logs = []; // every console line, to check what reaches the logs
  const reviews = [];
  const storedRows = []; // transactions the batch stored, by request key
  const reviewEmails = []; // parameters of each review-required email
  const unavailableEmails = []; // parameters of each import-unavailable email
  const followupEmails = []; // parameters of each follow-up email
  const receivedDays = []; // the day given to each analysis for undated text
  const pushes = []; // what Firebase was given; options.phones: everybody has one
  const failedEmails = new Set(options.failedEmails ?? []);
  const failUsers = new Set(options.failUsers ?? []);
  let authorizationReads = 0;
  const client = {
    rpc: async (name, args) => {
      if (name === "create_email_import_review") {
        const row = events.find((row) => row.id === args.p_event_id);
        const review = { id: `review-${reviews.length + 1}`, eventId: row.id, items: args.p_items };
        review.rows = Array.from(args.p_items, (_, index) => ({
          id: `${review.id}-item-${index}`,
          review_id: review.id,
          source_index: index,
          save_status: "pending",
          save_result: null,
          save_idempotency_key: `email-review:${review.id}:${index}`,
        }));
        reviews.push(review);
        row.status = "awaiting_review";
        row.result = args.p_event_result;
        return { data: review.id, error: null };
      }
      if (name === "release_email_import_review_delivery") {
        const review = reviews.find((review) => review.id === args.p_review_id);
        review.released = true;
        events.find((row) => row.id === review.eventId).status = "processing";
        return { data: true, error: null };
      }
      assert.equal(name, "email_import_sender_accounts");
      authorizationReads++;
      options.onSenderLookup?.(args.p_email);
      return {
        data:
          options.revokeAtLookup && authorizationReads >= options.revokeAtLookup
            ? [userA]
            : (options.recipients ?? [userA, userB]),
        error: null,
      };
    },
    from(table) {
      let action = "select";
      let patch;
      const filters = [];
      const query = {
        select: () => query,
        eq: (key, value) => {
          filters.push([key, value]);
          return query;
        },
        is: (key, value) => {
          filters.push([key, value]);
          return query;
        },
        in: (key, values) => {
          filters.push([key, values, "in"]);
          return query;
        },
        not: () => query,
        order: () => query,
        limit: () => query,
        insert: (value) => {
          action = "insert";
          patch = value;
          return query;
        },
        update: (value) => {
          action = "update";
          patch = value;
          return query;
        },
        single: () => execute(),
        maybeSingle: () => execute(),
        then: (resolve, reject) => execute().then(resolve, reject),
      };
      const execute = async () => {
        if (table === "email_import_events") {
          if (action === "insert") {
            if (
              events.some(
                (row) =>
                  row.provider_email_id === patch.provider_email_id &&
                  row.delivery_user_id === patch.delivery_user_id,
              )
            ) {
              return { data: null, error: { code: "23505" } };
            }
            const row = {
              id: `event-${events.length + 1}`,
              created_at: new Date().toISOString(),
              ...patch,
            };
            events.push(row);
            return { data: { ...row }, error: null };
          }
          const row = events.find((value) =>
            filters.every(([key, expected]) => value[key] === expected)
          );
          if (action === "update" && row) Object.assign(row, patch);
          return { data: row ? { ...row } : null, error: null };
        }
        const id = filters.find(
          ([key]) => key === "id" || key === "user_id",
        )?.[1];
        if (table === "users") {
          return {
            data: { email: `${id}@example.com`, full_name: "Owner" },
            error: null,
          };
        }
        if (table === "ai_processing_choices") {
          const isOff = (options.aiOff ?? []).includes(id) || receivedDays.length >= options.aiOffAfterParts;
          return {
            data: isOff ? { is_allowed: false } : null,
            error: null,
          };
        }
        if (table === "user_contacts") {
          return {
            data: {
              email_import_enabled: !(options.disabledUsers ?? []).includes(id),
              email_import_household_id: id === userB ? spaceB : null,
              email_import_is_portfolio: id === userB,
              email_import_account_id: id === userB ? walletB : walletA,
              preferred_currency: id === userB ? "EUR" : "USD",
              preferred_timezone: options.timezone === undefined ? "UTC" : options.timezone,
            },
            error: null,
          };
        }
        const matches = (row) =>
          filters.every(([key, expected, kind]) =>
            kind === "in" ? expected.includes(row[key]) : row[key] === expected
          );
        if (table === "expenses") {
          return { data: storedRows.filter(matches), error: null };
        }
        if (table === "email_import_review_items" && action === "update") {
          if (options.failReviewItemUpdate) {
            return { data: null, error: { message: "connection reset" } };
          }
          const updated = reviews
            .filter((review) => !review.released)
            .flatMap((review) => review.rows)
            .filter(matches);
          for (const row of updated) Object.assign(row, patch);
          return { data: updated.map(({ id }) => ({ id })), error: null };
        }
        if (table === "household_members") {
          // userB imports into spaceB; options.leftSpace means they left it.
          const userId = filters.find(([key]) => key === "user_id")?.[1];
          return {
            data: options.leftSpace && userId === userB ? null : { id: "membership" },
            error: null,
          };
        }
        if (table === "devices" && options.phones) {
          return { data: [{ push_token: id, platform: "ios" }], error: null };
        }
        if (table === "subscriptions") {
          return {
            data: {
              plan: (options.freeUsers ?? []).includes(id)
                ? "free"
                : "lifetime",
              status: "active",
            },
            error: null,
          };
        }
        return { data: [], error: null };
      };
      return query;
    },
  };
  const exports = {};
  const email = { subject: "Import result", html: "Result", text: "Result" };
  class EmailImportTooManyTransactionsError extends Error {}
  const textDecisions = () => [
    ...Array.from({ length: options.extraAccepted ?? 0 }, (_, index) => ({
      kind: "accept",
      transaction: { ...transaction, amount: 100 + index },
    })),
    ...(options.review
      ? [{ kind: "review", candidate: transaction, issues: [] }]
      : []),
    ...Array.from({ length: options.extraReview ?? 0 }, (_, index) => ({
      kind: "review",
      candidate: { ...transaction, amount: 500 + index },
      issues: [],
    })),
    ...Array.from({ length: options.rejected ?? 0 }, () => ({
      kind: "reject",
      reasons: ["AMOUNT_NOT_VERIFIABLE"],
    })),
    ...(options.review === "only" || options.rejectedOnly ? [] : [
      {
        kind: "accept",
        transaction: {
          ...transaction,
          ...(options.blocked
            ? {
              merchant_auto_resolution_blocked: true,
              merchant_id: "untrusted",
              merchant_structured_name: "Wrong",
            }
            : {}),
        },
      },
    ]),
  ];
  const modules = {
    "../shared/ai-processing-choice.ts": aiProcessingChoice,
    "../shared/merchant-auto-resolution-policy.ts": merchantPolicy,
    "../shared/cors.ts": { corsHeaders: {} },
    "../shared/auth.ts": {
      resolveInternalFunctionKey: () => "test-internal-key",
      buildInternalInvokeHeaders: () => ({ apikey: "test-internal-key" }),
    },
    "../shared/resend-api.ts": { resolveResendApiBaseUrl },
    "../shared/email-service.ts": {
      sendEmail: async (value) => {
        emails.push(value);
        if (failedEmails.has(value.recipientUserId)) {
          return { success: false, error: "MAIL_DELIVERY_FAILED" };
        }
        return { success: true };
      },
    },
    "../shared/email-utils.ts": {
      pluralize: (count, singular) => (count === 1 ? singular : `${singular}s`),
    },
    "../shared/email-import-message.ts": importMessage,
    "../shared/email-language.ts": {
      loadRecipientEmailLanguage: async (_email, userId) => {
        if (options.languageLookupFails) throw new Error("connection reset");
        return options.languages?.[userId] ?? "en";
      },
    },
    "../shared/import-dedupe.ts": importDedupe,
    "../shared/email-import.ts": emailImport,
    "../shared/email-import-review.ts": reviewTokens,
    "../shared/email-sender-alignment.ts": senderAlignment,
    "../shared/email-sender-verification.ts": senderVerification,
    "../shared/timezone.ts": timezone,
    "../shared/email-import-event-state.ts": eventState,
    "../shared/email-import-account.ts": {
      createEmailImportAccountResolver: ({ userId }) => async () =>
        userId === userA ? walletA : walletB,
      EmailImportAccountLookupError: class extends Error {},
    },
    "../shared/analyzed-merchant-enrichment.ts": {
      runEnrichedTransactionAnalysis: async ({ body }) => {
        receivedDays.push(body.date);
        return failUsers.has(body.userId)
          ? { success: false, status: 503, error: "AI_TEMPORARILY_UNAVAILABLE" }
          : {
            success: true,
            // options.files: [{ filename, items }], what each file holds.
            items: body.attachments
              ? options.files.find(({ filename }) =>
                filename === body.attachments[0].filename
              ).items
              : options.nothingExtracted
              ? []
              : [{ ...transaction }],
          };
      },
      preserveAnalyzedMerchantIdentity: ({ items }) => items,
    },
    "../shared/email-import-ai-decision.ts": {
      EmailImportTooManyTransactionsError,
      classifyEmailImportWithAi: async ({ receivedDate }) => {
        receivedDays.push(receivedDate);
        if (options.tooManyInText) {
          throw new EmailImportTooManyTransactionsError("Too many in the text");
        }
        return options.textItems?.map((item) => ({
          kind: "accept",
          transaction: item,
        })) ?? textDecisions();
      },
      emailImportSafeRejectionCodes: () => [],
      shouldEscalateEmailImportAiFailure: (count) => count > 0,
    },
    "../shared/user-categories.ts": {
      fetchUserCustomCategories: async () => [],
      fetchUserHiddenCategories: async () => [],
      fetchUserCategoryPreferences: async () => [],
      fetchUserCategoryRemaps: async () => [],
      mergeAllowedCategories: () => ({
        expenseCategories: ["groceries"],
        incomeCategories: ["salary"],
      }),
    },
    "../shared/plus-entitlement.ts": {
      hasPlusEntitlement,
      loadLatestSubscriptionForUser,
    },
    "../shared/edge-error-alert.ts": {
      reportEdgeFunctionError: async (report) => {
        reports.push(report);
      },
      markEdgeErrorReported: (response) => response,
      withEdgeErrorReporting: (_name, handler) => handler,
    },
    "./email-templates/import-followup-email.ts": {
      createFollowupEmailBuilder: () => (params) => {
        followupEmails.push(params);
        return email;
      },
    },
    "./email-templates/import-review-required-email.ts": {
      buildImportReviewRequiredEmail: (params) => {
        reviewEmails.push(params);
        return email;
      },
    },
    "./email-templates/import-unavailable-email.ts": {
      createImportUnavailableEmailBuilder: () => (params) => {
        unavailableEmails.push(params);
        return email;
      },
      importUnavailableReasons: {
        subscriptionRequired: "plus",
        aiProcessingOff: "ai_off",
        importDisabled: "disabled",
        senderNotWhitelisted: "unverified",
        senderNotVerified: "spoofed",
        noSupportedContent: "empty",
        tooManyToReview: "too_many_to_review",
        tooManyToHold: "too_many_to_hold",
      },
    },
    "../save-transactions-batch/index.ts": {
      saveTransactionsBatchInternal: async (_, body) => {
        saves.push(body);
        // Like the real batch: a row equal to one stored by another request is
        // skipped, once per stored row. Equal rows of one request are kept.
        const requestKeys = body.transactions.map((row) => row.idempotencyKey);
        const storedBefore = storedRows.filter((stored) =>
          body.skipSemanticDuplicates && stored.user_id === body.userId &&
          !requestKeys.includes(stored.import_request_key)
        ).map((stored) => stored.semanticKey);
        // options.failSave(body, index) refuses that row (a retryable
        // partial save); every other row is stored under its request key.
        const results = body.transactions.map((row, index) => {
          if (options.failSave?.(body, index)) {
            return { index, success: false, error: "temporarily unavailable" };
          }
          // Like the real batch: a request key already stored is answered
          // with that transaction, never stored a second time.
          const earlier = storedRows.find((stored) =>
            stored.user_id === body.userId && stored.import_request_key === row.idempotencyKey);
          if (earlier) {
            return {
              index, id: earlier.id, success: false, duplicate: true, duplicateKind: "request",
              error: "This import chunk was already saved. Skipping duplicate replay.",
            };
          }
          const semanticKey = JSON.stringify([
            row.type, row.amount, row.currency, row.date, row.category,
            row.description, row.accountId,
          ]);
          if (storedBefore.includes(semanticKey)) {
            storedBefore.splice(storedBefore.indexOf(semanticKey), 1);
            return {
              index, id: "", success: false, duplicate: true, duplicateKind: "semantic",
            };
          }
          const id = `row-${storedRows.length + 1}`;
          storedRows.push({
            id,
            semanticKey,
            user_id: body.userId,
            household_id: body.householdId ?? null,
            import_request_key: row.idempotencyKey,
          });
          return { index, id, success: true, expenseId: id };
        });
        const failed = results.filter((row) => !row.success).length;
        return {
          results,
          summary: { succeeded: results.length - failed, failed },
        };
      },
    },
  };
  const deno = {
    env: {
      get: (key) =>
        ({
          SUPABASE_URL: "https://example.test",
          SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
          GEMINI_API_KEY: "test-ai-key",
          RESEND_WEBHOOK_SECRET: "test-signature",
          RESEND_API_KEY: "test-mail-key",
          ...(options.phones && {
            FIREBASE_PROJECT_ID: "test",
            FIREBASE_SERVICE_ACCOUNT_JSON: firebaseAccount,
          }),
        })[key],
    },
  };
  runInNewContext(compiled.outputText, {
    exports,
    Error,
    Request,
    Response,
    Headers,
    AbortController,
    TextEncoder,
    URLSearchParams,
    atob,
    btoa,
    crypto,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: {
      log: (...values) => logs.push(values),
      info: (...values) => logs.push(values),
      warn: (...values) => logs.push(values),
      error: (...values) => {
        errors.push(values);
        logs.push(values);
      },
    },
    fetch: async (url, init) => {
      if (String(url).startsWith("https://oauth2.googleapis.com/")) {
        return Response.json({ access_token: "token" });
      }
      if (String(url).startsWith("https://fcm.googleapis.com/")) {
        pushes.push(JSON.parse(init.body).message);
        return Response.json({ name: "push" });
      }
      // options.attachmentListFails: Resend cannot list the mail's files now.
      if (options.attachmentListFails && String(url).endsWith("/attachments")) {
        return new Response('{"name":"internal_server_error"}', { status: 500 });
      }
      return new Response(
        JSON.stringify(
          String(url).endsWith("/attachments") ? {
            data: (options.files ?? []).map(({ filename }) => ({
              filename,
              content_type: "application/pdf",
              download_url: `https://files.example.test/${filename}`,
            })),
          } : {
            text: "超市購物：USD 12.50，2026年10月3日",
            headers: options.headers ?? genuineHeaders,
            authentication: options.authentication === undefined
              ? genuineVerdicts
              : options.authentication,
          },
        ),
        { headers: { "content-type": "application/json" } },
      );
    },
    require: (name) => {
      if (name.startsWith("https://esm.sh/@supabase/")) {
        return { createClient: () => client };
      }
      if (name.startsWith("https://esm.sh/svix")) {
        return {
          Webhook: class {
            verify(body) {
              if (options.invalidSignature) {
                throw new Error("Invalid signature");
              }
              return JSON.parse(body);
            }
          },
        };
      }
      if (name.includes("/encoding/base64.ts")) {
        return { encodeBase64: () => "" };
      }
      if (name === "../shared/supabase-keys.ts") {
        return supabaseKeysModule(deno);
      }
      return modules[name] ?? {};
    },
    Deno: deno,
  });
  return {
    options,
    storedRows,
    reviewEmails,
    unavailableEmails,
    followupEmails,
    pushes,
    receivedDays,
    events,
    saves,
    emails,
    reviews,
    failedEmails,
    failUsers,
    errors,
    reports,
    logs,
    async deliver(emailId = "receipt-1") {
      const result = await exports.handleResendInboundWebhook(
        new Request("https://example.test/inbound", {
          method: "POST",
          headers: {
            "svix-id": "test-event",
            "svix-timestamp": "test-time",
            "svix-signature": "test-signature",
          },
          body: JSON.stringify({
            type: "email.received",
            data: {
              email_id: emailId,
              from: options.from ?? "sender@example.com",
              to: ["files@inbound.moneko.io"],
              created_at: options.receivedAt ?? "2026-10-03T12:00:00Z",
              ...(options.subject ? { subject: options.subject } : {}),
              // The files the webhook names; without the option it does not say.
              ...(options.namedFiles
                ? { attachments: options.namedFiles.map((filename) => ({ id: filename, filename })) }
                : {}),
            },
          }),
        }),
      );
      return { status: result.status, body: await result.json() };
    },
  };
}

test("one receipt is saved to every authorized account with native currency and scoped wallets", async () => {
  const app = harness();
  const result = await app.deliver();
  assert.equal(result.status, 200, JSON.stringify(app.errors));
  assert.equal(app.saves.length, 2);
  assert.equal(app.saves[0].userId, userA);
  assert.equal(app.saves[1].userId, userB);
  assert.equal(app.saves[0].transactions[0].accountId, walletA);
  assert.equal(app.saves[1].transactions[0].accountId, walletB);
  assert.equal(app.saves[1].householdId, spaceB);
  assert.equal(app.saves[1].transactions[0].currency, "USD");
  assert.notEqual(
    app.saves[0].transactions[0].idempotencyKey,
    app.saves[1].transactions[0].idempotencyKey,
  );
  assert.equal(
    app.events.every((event) => event.status === "processed"),
    true,
  );
  assert.equal((await app.deliver()).status, 200);
  assert.equal(app.saves.length, 2);
});

test("new email saves retain logo abstention without changing original financial data", async () => {
  const app = harness({ blocked: true });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  for (const save of app.saves) {
    const row = save.transactions[0];
    assert.equal(row.merchantAutoResolutionBlocked, true);
    assert.equal(row.merchantId, undefined);
    assert.equal(row.merchantStructuredName, undefined);
    assert.equal(row.merchant, transaction.merchant);
    assert.equal(row.amount, transaction.amount);
    assert.equal(row.currency, transaction.currency);
    assert.equal(row.date, transaction.date);
    assert.equal(row.category, transaction.category);
  }
  assert.equal((await app.deliver()).status, 200);
  assert.equal(app.saves.length, 2);
});

test("partial failure retries only the unfinished account", async () => {
  const app = harness({ failUsers: [userB] });
  assert.equal((await app.deliver()).status, 503);
  assert.equal(app.saves.length, 1);
  assert.equal(
    app.events.find((row) => row.delivery_user_id === userB).status,
    "processing",
  );
  app.failUsers.clear();
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.equal(app.saves.length, 2);
  assert.equal(app.saves.filter((save) => save.userId === userA).length, 1);
});

test("an account that turned AI off gets nothing read by AI, and is told why", async () => {
  const app = harness({ aiOff: [userB] });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(app.saves.map((save) => save.userId), [userA]);
  const refused = app.events.find((row) => row.delivery_user_id === userB);
  assert.deepEqual([refused.status, refused.error_text], ["ignored", "AI_PROCESSING_OFF"]);

  const alone = harness({ recipients: [userB], aiOff: [userB] });
  assert.equal((await alone.deliver()).status, 200, JSON.stringify(alone.errors));
  assert.deepEqual([alone.receivedDays, alone.saves], [[], []], "nothing was read");
  assert.deepEqual(alone.unavailableEmails.map(({ reason }) => reason), ["ai_off"]);
  assert.deepEqual(alone.emails.map((email) => email.recipientUserId), [userB]);
});

test("when none of several accounts can import, one email says why", async () => {
  for (const [options, reason] of [
    [{ aiOff: [userA, userB] }, "ai_off"],
    [{ aiOff: [userA], disabledUsers: [userB] }, "ai_off"],
    [{ aiOff: [userA], freeUsers: [userB] }, "plus"],
    [{ disabledUsers: [userA, userB] }, "disabled"],
  ]) {
    const app = harness(options);
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    assert.deepEqual([app.receivedDays, app.saves], [[], []]);
    assert.deepEqual(app.unavailableEmails.map((email) => email.reason).at(-1), reason);
    assert.equal(app.emails.length, 1, reason);
  }
});

test("turning AI off while a long email is read stops the rest, and nothing is half imported", async () => {
  // Two files, then the text of the email.
  const files = ["1.pdf", "2.pdf"].map((filename) => ({ filename, items: [{ ...transaction }] }));
  for (const parts of [1, 2]) {
    const app = harness({ recipients: [userA], files, aiOffAfterParts: parts });
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    assert.equal(app.receivedDays.length, parts, "the next part was not read");
    assert.deepEqual(app.saves, []);
    assert.deepEqual([app.events[0].status, app.events[0].error_text], ["ignored", "AI_PROCESSING_OFF"]);
    assert.deepEqual(app.unavailableEmails.map(({ reason }) => reason), ["ai_off"]);
  }
});

test("free and disabled accounts cannot receive another account's Plus access", async () => {
  for (const options of [{ freeUsers: [userB] }, { disabledUsers: [userB] }]) {
    const app = harness(options);
    assert.equal((await app.deliver()).status, 200);
    assert.equal(app.saves.length, 1);
    assert.equal(app.saves[0].userId, userA);
    assert.equal(
      app.events.find((row) => row.delivery_user_id === userB).status,
      "ignored",
    );
  }
});

test("authorization revoked during analysis cannot reach saving", async () => {
  const app = harness({ revokeAtLookup: 5 });
  assert.equal((await app.deliver()).status, 200);
  assert.equal(app.saves.length, 1);
  assert.equal(
    app.events.find((row) => row.delivery_user_id === userB).error_text,
    "SENDER_AUTHORIZATION_REVOKED",
  );
});

test("unverified senders and invalid webhook signatures never save", async () => {
  const unauthorized = harness({ recipients: [] });
  assert.equal((await unauthorized.deliver()).status, 200);
  assert.equal(unauthorized.saves.length, 0);
  const unsigned = harness({ invalidSignature: true });
  assert.equal((await unsigned.deliver()).status, 401);
  assert.equal(unsigned.events.length, 0);
});

for (const review of ["only", "mixed"]) {
  test(`${review}: failed review email releases the review and retries only the unfinished account`, async () => {
    const app = harness({ review, failedEmails: [userB] });
    const failed = await app.deliver();
    assert.equal(failed.status, 503, JSON.stringify(app.errors));
    assert.equal(app.reviews.length, 2);
    assert.equal(app.reviews[0].released, undefined);
    assert.equal(app.reviews[1].released, true);
    assert.equal(app.events[0].status, "awaiting_review");
    assert.equal(app.events[1].status, "processing");
    app.failedEmails.clear();
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    assert.equal(app.reviews.length, 3);
    assert.equal(
      app.emails.filter((email) => email.recipientUserId === userA).length,
      1,
    );
    assert.equal(app.events[1].status, "awaiting_review");
    assert.equal(app.saves.length, review === "only" ? 0 : 3);
  });
}

for (const review of [undefined, "mixed"]) {
  test(`${review ?? "accepted"}: an import into a Space the user left waits in review for a destination, without saving or retrying`, async () => {
    const app = harness({ leftSpace: true, review });
    const result = await app.deliver();
    assert.equal(result.status, 200, JSON.stringify(app.errors));
    assert.deepEqual(app.saves.map((save) => save.userId), [userA], "nothing is saved for the user who left, not even to Personal");
    const held = app.reviews.find((row) => app.events.find((event) => event.id === row.eventId).delivery_user_id === userB);
    assert.ok(held, "the transaction is kept in a review");
    assert.deepEqual(held.items[0], {
      candidate: { ...transaction, heldForDestination: true },
      issues: [],
      evidenceText: "",
    }, "held unchanged, without the left Space's wallet");
    assert.equal(held.items.length, review === "mixed" ? 2 : 1, "held with the items that already needed review");
    assert.equal(app.events.find((event) => event.delivery_user_id === userB).status, "awaiting_review");
    assert.equal((await app.deliver()).status, 200);
    assert.equal(app.saves.length, 1, "a redelivery does not retry the save");
    assert.equal(app.reviews.length, review === "mixed" ? 2 : 1);
  });
}

test("an import partly saved into a Space before the user left keeps that save; only unsaved items wait for a destination", async () => {
  const app = harness({
    extraAccepted: 1,
    // userB's first attempt stores its first row, then the second is refused.
    failSave: (body, index) =>
      body.userId === userB && index === 1 &&
      app.saves.filter((save) => save.userId === userB).length === 1,
  });
  assert.equal((await app.deliver()).status, 503, "the partial save is retryable");
  const spaceRows = app.storedRows.filter((row) => row.user_id === userB);
  assert.deepEqual(spaceRows.map(({ household_id, import_request_key }) => [household_id, import_request_key]),
    [[spaceB, requestKey(userB, transaction)]]);

  app.options.leftSpace = true; // the user leaves the Space before the retry
  app.options.failSave = undefined;
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.equal(app.saves.filter((save) => save.userId === userB).length, 1, "the retry saves nothing");
  assert.deepEqual(app.storedRows.filter((row) => row.user_id === userB), spaceRows);

  const [review] = app.reviews;
  assert.equal(app.events.find((event) => event.id === review.eventId).delivery_user_id, userB);
  assert.deepEqual(review.rows.map(({ save_status, save_result, save_idempotency_key }) =>
    [save_status, save_result?.id ?? null, save_idempotency_key]), [
    ["saved", spaceRows[0].id, requestKey(userB, transaction)],
    ["pending", null, requestKey(userB, extraAccepted)],
  ], "the saved item is recorded with its transaction; the other keeps the key it would have been saved under");
});

test("a retry after a partial save reports every item of the import as saved, not the earlier ones as duplicates", async () => {
  const app = harness({
    extraAccepted: 1, // two items for each account
    failSave: (body, index) =>
      body.userId === userA && index === 1 &&
      app.saves.filter((save) => save.userId === userA).length === 1,
  });
  assert.equal((await app.deliver()).status, 503, "the first attempt stores one of userA's two items");
  assert.equal(app.storedRows.filter((row) => row.user_id === userA).length, 1);
  assert.equal(app.emails.some((email) => email.recipientUserId === userA), false, "nothing is claimed before the import is whole");

  app.options.failSave = undefined;
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  const stored = app.storedRows.filter((row) => row.user_id === userA);
  assert.deepEqual(stored.map((row) => row.import_request_key),
    [requestKey(userA, transaction), requestKey(userA, extraAccepted)], "each item is stored exactly once");
  const event = app.events.find((row) => row.delivery_user_id === userA);
  assert.equal(event.status, "processed");
  assert.deepEqual([event.result.savedCount, event.result.duplicateCount, event.result.failedCount], [2, 0, 0],
    "the item the first attempt saved is saved, not 'skipped as a duplicate'");
  const followups = app.emails.filter((email) => email.recipientUserId === userA);
  assert.equal(followups.length, 1, "one follow-up, sent only once the whole import is stored");
});

test("a held review whose saved items could not be recorded is released, never sent", async () => {
  const app = harness({ leftSpace: true, failReviewItemUpdate: true });
  assert.equal((await app.deliver()).status, 503);
  assert.deepEqual(app.reviews.map(({ released }) => released), [true]);
  assert.equal(app.emails.some((email) => email.recipientUserId === userB), false, "no review link is sent");
  app.options.failReviewItemUpdate = false;
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.equal(app.reviews.at(-1).released, undefined);
  assert.equal(app.saves.filter((save) => save.userId === userB).length, 0);
});

test("an import the earlier attempt saved completely is finished, not held for a destination", async () => {
  const app = harness({ leftSpace: true });
  app.storedRows.push({ id: "row-earlier", user_id: userB, household_id: spaceB,
    import_request_key: requestKey(userB, transaction) });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(app.saves.map((save) => save.userId), [userA]);
  assert.equal(app.reviews.length, 0);
  const event = app.events.find((row) => row.delivery_user_id === userB);
  assert.equal(event.status, "processed");
  assert.equal(event.result.savedCount, 1);
  assert.equal((await app.deliver()).status, 200);
  assert.equal(app.saves.length, 1);
});

const rejected = (app, userId) => {
  const event = app.events.find((row) => row.delivery_user_id === userId);
  return { status: event.status, code: event.error_text, result: event.result };
};

test("an import held for a left Space with more than 100 transactions is rejected whole: nothing saved, no review, told how to proceed", async () => {
  const app = harness({ leftSpace: true, extraAccepted: 101 }); // 102 transactions
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(app.saves.map((save) => save.userId), [userA], "nothing is saved for the user who left");
  assert.equal(app.reviews.length, 0, "no partial review");
  const userBEvent = rejected(app, userB);
  assert.deepEqual([userBEvent.status, userBEvent.code], ["failed", "EMAIL_IMPORT_TOO_MANY_TO_REVIEW"]);
  assert.deepEqual([userBEvent.result.notImportedCount, userBEvent.result.alreadySavedCount, userBEvent.result.destinationUnavailable],
    [102, 0, true], "every transaction is accounted for");
  assert.deepEqual(app.unavailableEmails.map(({ reason, alreadySavedCount }) => [reason, alreadySavedCount]),
    [["too_many_to_hold", 0]]);
  assert.ok(app.emails.some((email) => email.recipientUserId === userB));

  assert.equal((await app.deliver()).status, 200);
  assert.equal(app.saves.length, 1, "a redelivery neither saves nor retries");
  assert.equal(app.reviews.length, 0);
  assert.equal(app.unavailableEmails.length, 1, "nor emails again");
});

test("rejecting an oversized held import leaves an earlier attempt's saves untouched and reports them", async () => {
  const app = harness({ leftSpace: true, extraAccepted: 101 });
  for (const amount of [12.5, 200]) {
    app.storedRows.push({ id: `row-earlier-${amount}`, user_id: userB, household_id: spaceB,
      import_request_key: requestKey(userB, { ...transaction, amount }) });
  }
  const before = structuredClone(app.storedRows);
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(app.storedRows.filter((row) => row.user_id === userB), before, "nothing saved again or removed");
  const userBEvent = rejected(app, userB);
  assert.equal(userBEvent.code, "EMAIL_IMPORT_TOO_MANY_TO_REVIEW");
  assert.deepEqual([userBEvent.result.alreadySavedCount, userBEvent.result.notImportedCount], [2, 100]);
  assert.deepEqual(app.unavailableEmails.map(({ reason, alreadySavedCount }) => [reason, alreadySavedCount]),
    [["too_many_to_hold", 2]], "the email says which part was already saved");
  assert.equal(app.reviews.length, 0);
});

test("a normal import needing more than 100 reviews is rejected before its accepted transactions are saved", async () => {
  const app = harness({ extraReview: 101 }); // 101 to review plus 1 accepted, for both accounts
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(app.saves, [], "no accepted transaction is saved without the rest");
  assert.equal(app.reviews.length, 0);
  for (const userId of [userA, userB]) {
    const event = rejected(app, userId);
    assert.deepEqual([event.status, event.code, event.result.notImportedCount, event.result.destinationUnavailable],
      ["failed", "EMAIL_IMPORT_TOO_MANY_TO_REVIEW", 102, undefined]);
  }
  assert.deepEqual(app.unavailableEmails.map(({ reason }) => reason), ["too_many_to_review", "too_many_to_review"]);
  assert.equal((await app.deliver()).status, 200);
  assert.deepEqual(app.saves, []);
  assert.equal(app.unavailableEmails.length, 2);
});

test("exactly 100 transactions still fit one review, held or normal", async () => {
  const held = harness({ leftSpace: true, extraAccepted: 99 }); // 100 held for userB
  assert.equal((await held.deliver()).status, 200, JSON.stringify(held.errors));
  assert.deepEqual(held.reviews.map(({ items }) => items.length), [100]);
  assert.deepEqual(held.unavailableEmails, []);

  const normal = harness({ extraReview: 100 }); // 100 to review, 1 accepted
  assert.equal((await normal.deliver()).status, 200, JSON.stringify(normal.errors));
  assert.deepEqual(normal.reviews.map(({ items }) => items.length), [100, 100]);
  assert.equal(normal.saves.length, 2, "the accepted transaction is saved for each account");
  assert.deepEqual(normal.unavailableEmails, []);
});

test("logs carry no sender, recipient, subject or email text", async () => {
  const app = harness({ subject: "Synthetic private subject ZQX7731" });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.equal(app.saves.length, 2);
  const output = JSON.stringify(app.logs);
  assert.ok(output.includes("received email"), output.slice(0, 400));
  for (const value of ["sender@example.com", "files@inbound.moneko.io", "ZQX7731", "超市購物"]) {
    assert.ok(!output.includes(value), `logs must not contain ${value}`);
  }
});

test("failed post-save follow-up is logged without replaying a finalized import", async () => {
  const app = harness({ failedEmails: [userB] });
  assert.equal((await app.deliver()).status, 200);
  assert.ok(
    app.errors.some((values) =>
      String(values[0]).includes("follow-up email failed after finalization")
    ),
  );
  assert.equal((await app.deliver()).status, 200);
  assert.equal(app.saves.length, 2);
});

test("a delivery that fails inside processing is reported once, with its stage and without email content", async () => {
  const app = harness({
    extraAccepted: 1,
    failSave: (body, index) =>
      body.userId === userA && index === 1 &&
      app.saves.filter((save) => save.userId === userA).length === 1,
  });
  assert.equal((await app.deliver()).status, 503);
  const own = app.reports.filter((report) => report.functionName === "resend-inbound-webhook");
  assert.deepEqual(own.map(({ code, severity, recovery, userId }) => [code, severity, recovery, userId]),
    [["EMAIL_IMPORT_BATCH_SAVE_INCOMPLETE", "error", "retrying", userA]]);
  assert.equal(typeof own[0].phase, "string");
  assert.notEqual(own[0].phase, "background_error", "the failing stage, not the handler's own");
  const reported = JSON.stringify(app.reports);
  for (const privateValue of ["sender@example.com", "12.5", transaction.merchant]) {
    assert.equal(reported.includes(privateValue), false, privateValue);
  }
  app.options.failSave = undefined;
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.equal(app.reports.length, own.length, "a successful redelivery adds no report");
});

test("a provider outage on the email body is one warning, not a second report from the delivery", async () => {
  const app = harness({ failUsers: [userB] });
  assert.equal((await app.deliver()).status, 503);
  const own = app.reports.filter((report) => report.functionName === "resend-inbound-webhook");
  assert.deepEqual(own.map(({ code, severity, recovery, userId }) => [code, severity, recovery, userId]),
    [["EMAIL_BODY_ANALYSIS_RETRYABLE", "warning", "retrying", userB]]);
});

const ticket = {
  type: "expense",
  amount: 2.5,
  currency: "EUR",
  date: "2026-10-03",
  category: "transport",
  description: "市バス 乗車券",
};
const failedSources = (results) =>
  Array.from(results).filter(({ success }) => !success)
    .map(({ filename, error }) => [filename, error]);

test("equal transactions in one email are all saved, and the same email again adds none", async () => {
  const app = harness({
    recipients: [userA],
    textItems: [ticket, ticket],
    // The first attempt stores only one of them.
    failSave: (_, index) => index === 1 && app.saves.length === 1,
  });
  assert.equal((await app.deliver()).status, 503);
  assert.equal(app.storedRows.length, 1);
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.equal(app.storedRows.length, 2, "two tickets are two payments");
  assert.deepEqual([app.events[0].result.savedCount, app.events[0].result.duplicateCount], [2, 0]);

  assert.equal((await app.deliver()).status, 200);
  assert.equal(app.storedRows.length, 2, "a repeated webhook stores nothing more");
  assert.equal((await app.deliver("receipt-2")).status, 200, JSON.stringify(app.errors));
  assert.equal(app.storedRows.length, 2, "nor does the same email forwarded again");
  assert.deepEqual([app.events[1].result.savedCount, app.events[1].result.duplicateCount], [0, 2]);
});

test("the same email while its import still runs is refused, so that it comes again, and stores nothing", async () => {
  const app = harness({ recipients: [userA], textItems: [ticket] });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  Object.assign(app.events[0], {
    status: "processing",
    processed_at: null,
    lock_expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  assert.equal((await app.deliver()).status, 503);
  assert.equal(app.storedRows.length, 1);
  assert.equal(app.events[0].status, "processing", "the running import keeps its place");
});

test("equal transactions of the files are all saved; the text repeating them is not a second payment", async () => {
  const files = [
    { filename: "a.pdf", items: [ticket, ticket] },
    { filename: "b.pdf", items: [ticket] },
  ];
  for (const [inText, saved] of [[1, 3], [3, 3], [4, 4]]) {
    const app = harness({ recipients: [userA], files, textItems: Array(inText).fill(ticket) });
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    assert.equal(app.storedRows.length, saved, `${inText} in the text`);
  }
});

test("equal transactions held for a left Space all wait for a destination", async () => {
  const app = harness({ recipients: [userB], leftSpace: true, textItems: [ticket, ticket] });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(app.reviews.map(({ items }) => items.length), [2]);
});

test("the reply names the files after the fifth, which are not read", async () => {
  const files = Array.from({ length: 7 }, (_, index) => ({
    filename: `票据-${index + 1}.pdf`,
    items: [{ ...ticket, amount: index + 1 }],
  }));
  const skipped = [6, 7].map((number) => [
    `票据-${number}.pdf`,
    "Not imported. Moneko reads up to 5 files per email. Forward this file in another email.",
  ]);
  const app = harness({ recipients: [userA], files, textItems: [] });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.equal(app.storedRows.length, 5);
  assert.deepEqual(app.followupEmails.map(({ attachmentResults }) => failedSources(attachmentResults)), [skipped]);

  const reviewed = harness({ recipients: [userA], files, review: "only" });
  assert.equal((await reviewed.deliver()).status, 200, JSON.stringify(reviewed.errors));
  assert.deepEqual(reviewed.reviewEmails.map(({ attachmentResults }) => failedSources(attachmentResults)), [skipped],
    "also when the reply asks for a review");
});

test("a text with too many transactions is answered with the reason, and not retried or reported as a defect", async () => {
  for (const nothingExtracted of [false, true]) {
    const app = harness({ recipients: [userA], tooManyInText: true, nothingExtracted });
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    assert.equal(app.storedRows.length, 0);
    assert.deepEqual([app.events[0].status, app.events[0].error_text], ["failed", "Too many in the text"]);
    assert.deepEqual(app.followupEmails.map(({ attachmentResults }) => failedSources(attachmentResults)),
      [[["Email body", "Too many in the text"]]]);
    assert.deepEqual(app.reports, []);
  }
  const app = harness({ recipients: [userA], tooManyInText: true, files: [{ filename: "a.pdf", items: [ticket] }] });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.equal(app.storedRows.length, 1, "the file is imported");
  assert.deepEqual(failedSources(app.followupEmails[0].attachmentResults), [["Email body", "Too many in the text"]]);
});

test("the push says what was added, opens it, and tells when something was left out", async () => {
  const received = async (options, emailIds = ["receipt-1"]) => {
    const app = harness({ phones: true, recipients: [userA], textItems: [], ...options });
    for (const emailId of emailIds)
      assert.equal((await app.deliver(emailId)).status, 200, JSON.stringify(app.errors));
    return app.pushes.map(({ token, notification, data }) => [token, notification.body, data.deep_link, data.household_id]);
  };
  const file = (filename, ...items) => ({ filename, items });
  const leftOut = "The email from Moneko lists what was not imported.";
  assert.deepEqual(await received({ recipients: [userA, userB], files: [file("a.pdf", ticket)] }), [
    [userA, "Transactions added: 1.", "moneko://expense/row-1", ""],
    [userB, "Transactions added: 1.", "moneko://expense/row-2", spaceB],
  ]);
  assert.deepEqual(await received({ files: [file("a.pdf", ticket, ticket)] }), [
    [userA, "Transactions added: 2.", "moneko://home", ""],
  ]);
  const withNothingInIt = [file("a.pdf", ticket), file("b.pdf")];
  assert.deepEqual(await received({ files: withNothingInIt }, ["receipt-1", "forwarded-again"]), [
    [userA, `Transactions added: 1. ${leftOut}`, "moneko://expense/row-1", ""],
    [userA, `Transactions added: 0. ${leftOut}`, "moneko://home", ""],
  ]);
  assert.deepEqual(await received({ textItems: undefined, rejected: 1 }), [
    [userA, `Transactions added: 1. ${leftOut}`, "moneko://expense/row-1", ""],
  ]);
  assert.deepEqual(await received({ files: [file("a.pdf", ticket)], languages: { [userA]: "de" } }), [
    [userA, "Hinzugefügte Transaktionen: 1.", "moneko://expense/row-1", ""],
  ]);
  assert.deepEqual(await received({ files: [file("a.pdf", ticket)], languageLookupFails: true }), [
    [userA, "Transactions added: 1.", "moneko://expense/row-1", ""],
  ], "it is sent only once, so rather in English than not at all");
});

test("the push for a review opens it without the secret of the link in the email", async () => {
  const app = harness({ phones: true, recipients: [userA], review: "mixed" });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(app.pushes.map(({ notification, data }) => [notification.body, data.deep_link]),
    [["Transactions added: 1. Waiting for your review: 1.", "moneko://import-review/review-1"]]);
  const secret = app.reviewEmails[0].reviewUrl.split("#")[1];
  assert.ok(secret.length > 20);
  assert.equal(JSON.stringify(app.pushes).includes(secret), false);
});

// Who sent the mail: a passing check counts only for the domain of From.
const reviewOf = (app, userId) =>
  app.reviews.find((row) =>
    app.events.find((event) => event.id === row.eventId).delivery_user_id === userId
  );
for (const [what, options] of [
  ["it is a stranger's", strangersMail],
  ["only the message's header claims a pass", { headers: genuineHeaders, authentication: strangerVerdicts }],
  ["the provider gives no verdict, and the sender can write any header", { headers: genuineHeaders, authentication: null }],
  ["the name in From holds another address", { from: '"x@attacker.test" <sender@example.com>' }],
]) {
  test(`mail whose passing check is not for the From domain saves nothing by itself: everything waits in review (${what})`, async () => {
    const files = [{ filename: "a.pdf", items: [ticket] }];
    const app = harness({ ...options, files, review: "mixed" });
    const result = await app.deliver();
    assert.equal(result.status, 200, JSON.stringify(app.errors));
    assert.deepEqual(app.saves, [], "nothing is saved without the user");
    for (const [userId, importContext] of [
      [userA, { householdId: null, isPortfolio: false, accountId: walletA }],
      [userB, { householdId: spaceB, isPortfolio: true, accountId: walletB }],
    ]) {
      const review = reviewOf(app, userId);
      assert.deepEqual(Array.from(review.items).map(({ candidate, issues }) => [candidate.amount, issues.length]),
        [[2.5, 0], [12.5, 0], [12.5, 0]], "the file's, the text's and the uncertain transaction, none dropped");
      assert.deepEqual(review.rows.slice(0, 2).map((row) => row.save_idempotency_key),
        [ticket, transaction].map((item) => requestKey(userId, item)));
      const event = app.events.find((row) => row.delivery_user_id === userId);
      assert.deepEqual([event.status, event.result.savedCount, event.result.needsReviewCount], ["awaiting_review", 0, 3]);
      assert.deepEqual({ ...event.result.importContext }, importContext, "the user's confirmation saves where the import would have");
      const [asked, ...others] = app.emails.filter((email) => email.recipientUserId === userId);
      assert.deepEqual([asked.to, others.length], [`${userId}@example.com`, 0], "asked once, at the account's own address");
    }
    assert.deepEqual(app.reviewEmails.map(({ savedCount, reviewCount, unconfirmedSender }) =>
      [savedCount, reviewCount, unconfirmedSender]), Array(2).fill([0, 3, "sender@example.com"]), "and told why");

    assert.equal((await app.deliver()).status, 200);
    assert.deepEqual([app.saves.length, app.reviews.length, app.emails.length], [0, 2, 2], "a redelivery adds nothing");
  });
}

test("mail the provider confirms for the From domain is saved, whatever its headers say", async () => {
  for (const headers of [genuineHeaders, strangerHeaders, {}]) {
    const app = harness({ headers, authentication: { spf: "fail", dkim: "gray", dmarc: "pass" } });
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    assert.deepEqual([app.saves.length, app.reviews.length], [2, 0]);
  }
});

test("mail whose checks all fail, or that has none, is still answered as not verified", async () => {
  for (const options of [
    { headers: { "authentication-results": "amazonses.com; spf=fail; dkim=none; dmarc=fail header.from=example.com;" }, authentication: null },
    { headers: {}, authentication: null },
    { headers: {}, authentication: { spf: "fail", dkim: "gray", dmarc: "fail" } },
  ]) {
    const app = harness({ ...options, recipients: [userA] });
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    assert.deepEqual([app.saves.length, app.reviews.length], [0, 0]);
    assert.deepEqual([app.events[0].status, app.events[0].error_text], ["ignored", "SENDER_NOT_VERIFIED"]);
    assert.deepEqual(app.unavailableEmails.map(({ reason }) => reason), ["spoofed"]);
  }
});

test("an unconfirmed mail with more than 100 transactions is rejected whole", async () => {
  const app = harness({ recipients: [userA], ...strangersMail, extraAccepted: 100 }); // 101 transactions
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual([app.saves.length, app.reviews.length], [0, 0]);
  const event = rejected(app, userA);
  assert.deepEqual([event.status, event.code, event.result.notImportedCount, event.result.destinationUnavailable],
    ["failed", "EMAIL_IMPORT_TOO_MANY_TO_REVIEW", 101, undefined]);
  assert.deepEqual(app.unavailableEmails.map(({ reason }) => reason), ["too_many_to_review"]);
});

test("the account is found by the mailbox of From, not by an address in its display name", async () => {
  // The provider confirms attacker.test, the domain of the real address. The
  // name may leave a comment or a quote open, or look like another sender.
  for (const from of [
    '"<sender@example.com>" <x@attacker.test>',
    "x <sender@example.com> ( <x@attacker.test>",
    'x <sender@example.com> " <x@attacker.test>',
    "x <sender@example.com>, y <x@attacker.test>",
  ]) {
    const looked = [];
    const app = harness({ from, onSenderLookup: (email) => looked.push(email) });
    assert.equal((await app.deliver()).status, 200, from);
    assert.deepEqual([...new Set(looked)], ["x@attacker.test"], from);
    assert.equal(app.saves.length, 0, from);
  }
});

test("an odd name in From is only a name", async () => {
  for (const name of ["Jörg (:", '5" Disk', "Zoë <3", "Müller, Jörg", '"sender@example.com"']) {
    const app = harness({ from: `${name} <sender@example.com>` });
    assert.equal((await app.deliver()).status, 200, name);
    assert.deepEqual([app.saves.length, app.reviews.length], [2, 0], name);
  }
});

// Files that cannot be listed: finishing with the mail's text would lose them.
const storedAmounts = (app) => app.storedRows.map(({ semanticKey }) => JSON.parse(semanticKey)[1]);
for (const [what, namedFiles] of [["names a file", ["a.pdf"]], ["does not say", undefined]]) {
  test(`a file list that cannot be read is retried, not skipped (the webhook ${what})`, async () => {
    const app = harness({ recipients: [userA], files: [{ filename: "a.pdf", items: [ticket] }], namedFiles,
      attachmentListFails: true });
    assert.equal((await app.deliver()).status, 503);
    assert.deepEqual([app.saves.length, app.emails.length], [0, 0], "the text's transaction is not saved alone, and nothing is claimed");
    assert.equal(app.events[0].status, "processing");

    app.options.attachmentListFails = false;
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    assert.equal((await app.deliver()).status, 200);
    assert.deepEqual(storedAmounts(app), [2.5, 12.5], "the file's and the text's, once each");
    assert.equal(app.emails.length, 1);
  });
}

test("the file list failing on the retry of a partly saved mail stores nothing twice", async () => {
  const app = harness({ recipients: [userA], files: [{ filename: "a.pdf", items: [ticket] }], namedFiles: ["a.pdf"],
    failSave: (_, index) => index === 1 });
  assert.equal((await app.deliver()).status, 503);
  assert.deepEqual(storedAmounts(app), [2.5]);
  app.options.failSave = undefined;
  app.options.attachmentListFails = true;
  assert.equal((await app.deliver()).status, 503);
  assert.equal(app.saves.length, 1, "without its files the mail is not saved at all");
  app.options.attachmentListFails = false;
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(storedAmounts(app), [2.5, 12.5]);
});

test("a mail the webhook names no files for is imported although the list cannot be read", async () => {
  const app = harness({ recipients: [userA], namedFiles: [], attachmentListFails: true });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(storedAmounts(app), [12.5]);
});

// Entries of the mail's text that were left out: the reply says how many.
test("the reply and the review email say how many entries of the text were left out", async () => {
  const stated = async (options) => {
    const app = harness({ recipients: [userA], ...options });
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    const [reply] = [...app.followupEmails, ...app.reviewEmails];
    const { status, result } = app.events[0];
    return [status, reply.savedCount, reply.rejectedCount, result.rejectedCount];
  };
  assert.deepEqual(await stated({}), ["processed", 1, 0, 0]);
  assert.deepEqual(await stated({ rejected: 2 }), ["processed", 1, 2, 2]);
  assert.deepEqual(await stated({ rejected: 2, review: "mixed" }), ["awaiting_review", 1, 2, 2]);
  assert.deepEqual(await stated({ rejected: 2, ...strangersMail }), ["awaiting_review", 0, 2, 2]);
  assert.deepEqual(await stated({ rejected: 2, rejectedOnly: true }), ["failed", 0, 2, 2], "nothing imported at all");
});

test("the reply says so too when an earlier attempt saved everything before the user left the Space", async () => {
  const app = harness({ recipients: [userB], leftSpace: true, rejected: 2 });
  app.storedRows.push({ id: "row-earlier", user_id: userB, household_id: spaceB,
    import_request_key: requestKey(userB, transaction) });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  const [reply] = app.followupEmails;
  assert.deepEqual([app.events[0].status, reply.savedCount, reply.rejectedCount, app.events[0].result.rejectedCount],
    ["processed", 1, 2, 2]);
});

test("a note sent along with a file is no transaction that was left out", async () => {
  const app = harness({ recipients: [userA], files: [{ filename: "a.pdf", items: [ticket] }],
    nothingExtracted: true, rejected: 1, rejectedOnly: true });
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual([app.followupEmails[0].savedCount, app.followupEmails[0].rejectedCount], [1, 0]);
});

test("a transaction without a date is dated by the user's own day, not by the UTC day", async () => {
  for (const [timezone, receivedAt, day] of [
    ["Asia/Tokyo", "2026-10-03T22:30:00.123456+00:00", "2026-10-04"],
    ["America/Los_Angeles", "2026-10-03T03:00:00Z", "2026-10-02"],
    ["UTC+05:30", "2026-10-03T19:00:00Z", "2026-10-04"], // offsets are positive to the east
    ["UTC-08:00", "2026-10-03T03:00:00Z", "2026-10-02"],
    ["Europe/Berlin", "2026-12-31T23:30:00Z", "2027-01-01"],
    [null, "2026-10-03T23:30:00Z", "2026-10-03"],
  ]) {
    const app = harness({ recipients: [userA], files: [{ filename: "a.pdf", items: [ticket] }], timezone, receivedAt });
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    assert.deepEqual(app.receivedDays, [day, day, day], `file, text and review of the text in ${timezone}`);
  }
});

// A retry analyses the mail again. Its list can differ from the first one, so
// a transaction is recognized by what it is, never by its place in the list.
const spent = (date, amount, extra = {}) => ({ ...transaction, date, amount, ...extra });
const bread = spent("2026-10-01", 1), milk = spent("2026-10-02", 2), tea = spent("2026-10-03", 3);
const storedOf = (app, userId) => app.storedRows.filter((row) => row.user_id === userId)
  .map(({ semanticKey }) => JSON.parse(semanticKey)).map(([, amount, , date]) => [date, amount]).sort();

for (const [what, second] of [
  ["leaves out one that is saved", [milk, tea]],
  ["finds one more", [bread, spent("2026-10-01", 9), milk, tea]],
  ["words them differently", [bread, milk, tea].map((item) => ({ ...item, description: "Einkauf", category: "food" }))],
]) {
  test(`a retry after a partial save loses no transaction and stores none twice when the new analysis ${what}`, async () => {
    const app = harness({ recipients: [userA], textItems: [bread, milk, tea], failSave: (_, index) => index === 1 });
    assert.equal((await app.deliver()).status, 503);
    assert.deepEqual(storedOf(app, userA), [["2026-10-01", 1], ["2026-10-03", 3]]);

    app.options.failSave = undefined;
    app.options.textItems = second;
    assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
    const all = [bread, milk, tea, ...second.filter(({ amount }) => amount === 9)];
    assert.deepEqual(storedOf(app, userA), all.map(({ date, amount }) => [date, amount]).sort());
    const { result } = app.events[0];
    assert.deepEqual([result.savedCount, result.duplicateCount], [second.length, 0], "and the reply counts what is stored");
  });
}

test("equal transactions of one mail are each stored once, also when the retry finds another one", async () => {
  const app = harness({ recipients: [userA], textItems: [milk, milk], failSave: (_, index) => index === 1 });
  assert.equal((await app.deliver()).status, 503);
  app.options.failSave = undefined;
  app.options.textItems = [bread, milk, milk];
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(storedOf(app, userA), [["2026-10-01", 1], ["2026-10-02", 2], ["2026-10-02", 2]]);
});

test("two purchases of the same price and day are not taken for each other when the retry words them differently", async () => {
  const named = (...names) => names.map((description) => ({ ...milk, description }));
  const app = harness({ recipients: [userA], textItems: named("Coffee", "Ticket"), failSave: (_, index) => index === 1 });
  assert.equal((await app.deliver()).status, 503);
  app.options.failSave = undefined;
  app.options.textItems = named("Latte", "Bus ride"); // by name the other way round
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(app.storedRows.map(({ semanticKey }) => JSON.parse(semanticKey)[5]), ["Coffee", "Bus ride"]);
});

test("a transaction the first attempt did not save waits for a destination, although the saved one is no longer listed", async () => {
  const app = harness({ recipients: [userB], textItems: [bread, milk], failSave: (_, index) => index === 1 });
  assert.equal((await app.deliver()).status, 503);
  app.options.leftSpace = true;
  app.options.textItems = [milk];
  assert.equal((await app.deliver()).status, 200, JSON.stringify(app.errors));
  assert.deepEqual(app.reviews.map(({ rows }) => rows.map(({ save_status }) => save_status)), [["pending"]]);
  assert.deepEqual(storedOf(app, userB), [["2026-10-01", 1]]);
});
