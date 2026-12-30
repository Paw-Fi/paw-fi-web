import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { webcrypto } from "node:crypto";
import { supabaseKeysModule } from "../../../tests/support/supabase-keys-module.mjs";
import ts from "typescript";
import * as aiProcessingChoice from "../shared/ai-processing-choice.ts";
import * as recurring from "../shared/android-recurring-capture.ts";
import { SAVED_NOT_ACCESSIBLE } from "../shared/saved-not-accessible.ts";
import * as walletCapture from "../shared/wallet-capture.ts";
import * as plusEntitlement from "../shared/plus-entitlement.ts";
import { classifyTransactionCategories } from "../shared/ai-category-classifier.ts";
import { getExpenseCategories, getIncomeCategories } from "../shared/category-colors.ts";

// Transform the real classifier's parameter properties for Node's VM; native
// strip-only imports cannot execute that TypeScript syntax.
const classifierContext = createContext({
  Error,
  TextEncoder,
  crypto: webcrypto,
  setTimeout,
  clearTimeout,
  console,
});
const classifierModule = new SourceTextModule(
  ts.transpileModule(
    await readFile(
      new URL("../shared/android-notification-classifier.ts", import.meta.url),
      "utf8",
    ),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
      },
    },
  ).outputText,
  { context: classifierContext },
);
await classifierModule.link(async (specifier) => {
  const exports = await import(
    new URL(`../shared/${specifier.slice(2)}`, import.meta.url)
  );
  return new SyntheticModule(Object.keys(exports), function () {
    for (const [key, value] of Object.entries(exports)) {
      this.setExport(key, value);
    }
  }, { context: classifierContext });
});
await classifierModule.evaluate();
const classifier = classifierModule.namespace;

const user = "00000000-0000-4000-8000-000000000001";
const wallet = "00000000-0000-4000-8000-000000000002";
const series = "00000000-0000-4000-8000-000000000003";
const household = "00000000-0000-4000-8000-000000000004";
const savedSplit = "00000000-0000-4000-8000-000000000005";
const proposal = {
  action: "save_transaction",
  eventStatus: "posted",
  transactionType: "expense",
  subtype: "subscription",
  amount: 12.99,
  currency: "THB",
  currencyAmbiguous: false,
  merchant: "佐藤商店",
  date: "2024-09-26",
  description: "月額料金の支払い完了",
  isRecurring: true,
  recurrenceRule: { frequency: "monthly", anchor_date: "2024-09-26" },
  confidence: 1,
  reasonCode: "confirmed",
  moneyDirection: "out",
  movementScope: "external",
};
const schedule = {
  id: series,
  date: "2024-01-24",
  amount_cents: 1099,
  currency: "THB",
  type: "expense",
  merchant: proposal.merchant,
  account_id: wallet,
  recurrence_rule: { frequency: "monthly", anchor_date: "2024-01-24" },
};
async function handlerFixture(options = {}) {
  let handler;
  const writes = [], requests = [], reports = [], metrics = [], notices = [];
  const client = {
    from(table) {
      let patch;
      const filters = {};
      const query = {
        select() {
          return query;
        },
        eq(column, value) {
          filters[column] = value;
          return query;
        },
        is() {
          return query;
        },
        order() {
          return query;
        },
        limit() {
          return query;
        },
        update(value) {
          patch = value;
          return query;
        },
        async range() {
          return { data: options.schedules ?? [schedule], error: null };
        },
        async maybeSingle() {
          if (table === "ai_processing_choices") {
            await options.read?.("ai_choice");
            return {
              data: options.aiOff ? { is_allowed: false } : null,
              error: null,
            };
          }
          if (table === "user_contacts") {
            await options.read?.("contact_context");
            return {
              data: {
                preferred_currency: "THB",
                preferred_timezone: "Asia/Bangkok",
                preferred_language: options.language === undefined ? "ja" : options.language,
                wallet_capture_enabled: options.walletCaptureEnabled ?? true,
              },
              error: null,
            };
          }
          if (table === "notification_capture_classifications") {
            writes.push(patch);
            if (patch?.analysis_checkpoint && options.checkpointError) {
              return { data: null, error: options.checkpointError };
            }
            if (patch?.analysis_checkpoint && options.staleCheckpoint) {
              return { data: null, error: null };
            }
            if (options.finalizeError) {
              return { data: null, error: options.finalizeError };
            }
            return { data: { id: "event" }, error: null };
          }
          if (table === "expense_split_groups") {
            return {
              data: {
                payer_user_id: user,
                total_amount_cents: 1000,
                currency: "THB",
              },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        then(resolve, reject) {
          // The lookups that tell a stored capture from one never stored.
          if (["expenses", "wallet_capture_events", "recurring_occurrences"].includes(table)) {
            return Promise.resolve(
              options.storedError === table
                ? { data: null, error: { code: "57014", message: "timeout" } }
                : {
                  data: (options.stored?.[table] ?? []).filter((row) =>
                    Object.entries(filters).every(([column, value]) => row[column] === value)
                  ),
                  error: null,
                },
            ).then(resolve, reject);
          }
          return Promise.resolve({
            data: [
              { user_id: user, amount_cents: 600 },
              { user_id: wallet, amount_cents: 400 },
            ],
            error: null,
          }).then(resolve, reject);
        },
      };
      return query;
    },
    async rpc(name, args) {
      if (name === "claim_notification_capture_classification_v2") {
        return {
          data: options.claim ?? {
            status: "claimed",
            eventId: "event",
            processingToken: "token",
            attemptNumber: options.attemptNumber ?? 1,
          },
          error: null,
        };
      }
      assert.equal(name, "calculate_next_occurrence_on_or_after");
      return {
        data: args.p_reference_date > "2024-09-24"
          ? "2024-10-24"
          : "2024-09-24",
        error: null,
      };
    },
  };
  // The functions that save the payment. This realm has no fetch: a call over
  // the network fails the test.
  const callFunction = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    options.checkInternalHeaders?.(init.headers);
    if (options.saveError) throw options.saveError;
    const answer = options.answer?.(url);
    if (answer) {
      return new Response(JSON.stringify(answer.payload), { status: answer.status });
    }
    const payload = options.payload ?? {
      success: true,
      data: {
        duplicate: false,
        transaction: { id: "actual", amount_cents: 1299 },
        occurrence: { scheduled_occurrence_date: "2024-09-24" },
      },
    };
    return new Response(JSON.stringify(payload), {
      status: options.status ?? 200,
    });
  };
  const exportsBySuffix = {
    "cors.ts": { corsHeaders: {} },
    "direct-functions.ts": {
      directFunctionFetch: (functions) => {
        assert.deepEqual(Object.keys(functions), [
          "save-wallet-transaction",
          "confirm-recurring-occurrence",
        ]);
        return callFunction;
      },
    },
    "auth.ts": {
      authenticateUserOrInternalSecret: async () => ({
        success: true,
        userId: user,
      }),
      resolveAnyInternalFunctionKey: () => "isolated-test-key",
      buildInternalInvokeHeaders: () => ({
        "x-internal-function-key": "isolated-test-key",
      }),
    },
    "android-notification-classifier.ts": {
      ...classifier,
      classifyAndroidNotification: async (params) => {
        if (options.classify) return options.classify(params);
        if (options.classificationError) throw options.classificationError;
        return options.proposal ?? proposal;
      },
    },
    "ai-processing-choice.ts": aiProcessingChoice,
    "android-recurring-capture.ts": recurring,
    "accounts.ts": {
      assertAccountInScope: async () => options.accountAllowed ?? true,
      assertScopeAccess: async () => {
        await options.read?.("scope_resolution");
        if (options.scopeError) throw options.scopeError;
        return options.scopeAllowed ?? true;
      },
      // options.walletRow: the wallet as stored; null once it was deleted.
      getAccountOrNull: async () =>
        options.walletRow === undefined ? { currency: "THB" } : options.walletRow,
      resolveDefaultAccountIdStrict: async () =>
        options.withoutPrimaryWallet
          ? assert.fail("the primary wallet must not stand in")
          : wallet,
    },
    "category-resolution.ts": {
      loadCategoryContext: async () => {
        await options.read?.("category_context");
        if (options.categoryError) throw options.categoryError;
        return {
          allowedExpenseSet: new Set(["subscriptions", "transfers"]),
          allowedIncomeSet: new Set(["salary"]),
        };
      },
    },
    "edge-error-alert.ts": options.realReporter
      // The real reporter and request wrapper, storing into `records`: shows
      // which reports one request produces, generic ones included.
      ? {
        ...options.realReporter,
        reportEdgeFunctionError: async (report) => {
          reports.push(report);
          return await options.realReporter.reportEdgeFunctionError(report);
        },
      }
      : {
        reportEdgeFunctionError: async (report) => reports.push(report),
        // The real wrapper (request scope, generic 5xx report) is covered by
        // edge_error_scope_coverage_test.ts; here it only passes through.
        withEdgeErrorReporting: (_functionName, handler) => handler,
        markEdgeErrorReported: (response) => response,
      },
    "plus-entitlement.ts": {
      // The real rule, on the subscription the test gives the user.
      ...plusEntitlement,
      loadLatestSubscriptionForUser: async () => {
        options.onContext?.();
        await options.read?.("subscription");
        if (options.entitled === false) return null;
        return options.subscription ?? { plan: "lifetime", status: "active" };
      },
      jsonSubscriptionRequired: () => ({}),
    },
    "capture-plus-notification.ts": {
      queueCapturePlusRequiredNotification: async () => {},
      queueCaptureAiOffNotification: async ({ userId }) => {
        notices.push(userId);
        if (options.noticeFails) throw new Error("no notice");
      },
    },
    "vertex-ai-chat.ts": {
      createVertexGenerativeAI: () => ({}),
      getVertexAiConfigFromEnv: () => ({}),
    },
    "saved-not-accessible.ts": { SAVED_NOT_ACCESSIBLE },
    "wallet-capture.ts": {
      explicitWalletCaptureIdempotencyKey: walletCapture.explicitWalletCaptureIdempotencyKey,
      getLocalYyyyMmDdInTimeZone: () => "2024-09-26",
      resolveNotificationCaptureSource: (source) => source,
      isCaptureStoredInSpace: walletCapture.isCaptureStoredInSpace,
      unavailableCaptureWallet: walletCapture.unavailableCaptureWallet,
      resolveWalletCaptureAccountForCurrency: async () =>
        options.withoutPrimaryWallet
          ? assert.fail("the primary wallet must not stand in")
          : wallet,
    },
  };
  const context = createContext({
    Error,
    Request,
    Response,
    TextEncoder,
    crypto: webcrypto,
    Date: options.Date ?? Date,
    console: { error() {}, warn() {}, info: (_message, value) => metrics.push(value) },
    Deno: {
      serve(value) {
        handler = value;
      },
      env: {
        get() {
          return "isolated-test";
        },
      },
    },
  });
  const source = await readFile(
    new URL("../classify-notification-capture/index.ts", import.meta.url),
    "utf8",
  );
  const module = new SourceTextModule(stripTypeScriptTypes(source), {
    context,
  });
  await module.link((specifier) => {
    const exports = specifier.includes("@supabase")
      ? { createClient: () => client }
      : specifier.endsWith("/supabase-keys.ts")
      ? supabaseKeysModule(context.Deno)
      : Object.entries(exportsBySuffix).find(([suffix]) =>
        specifier.endsWith("/" + suffix)
      )?.[1];
    assert.ok(exports, specifier);
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) {
        this.setExport(key, value);
      }
    }, { context });
  });
  await module.evaluate();
  const response = await handler(
    new Request("https://test.invalid/classify", {
      method: "POST",
      body: JSON.stringify({
        captureSource: options.captureSource ?? "ios_notification_shortcut",
        clientCreatedAt: options.clientCreatedAt,
        idempotencyKey: options.eventKey ?? "native-event",
        householdId: options.householdId,
        accountId: options.accountId,
        accountCurrency: options.accountCurrency,
        notification: options.notification ?? {
          packageName: "ios.shortcut.notification",
          title: "支払い完了",
        },
      }),
    }),
  );
  return {
    status: response.status,
    body: await response.json(),
    writes,
    requests,
    reports,
    metrics,
    notices,
  };
}

test("notification HTTP handler confirms the exact cycle and changed actual amount", async () => {
  const result = await handlerFixture();
  assert.equal(result.status, 200);
  assert.equal(result.body.data.id, "actual");
  assert.equal(result.body.meta.recurringOccurrenceConfirmed, true);
  assert.equal(result.writes.at(-1).status, "saved");
  const request = result.requests[0];
  assert.ok(request.url.endsWith("/confirm-recurring-occurrence"));
  assert.equal(request.body.recurringId, series);
  assert.equal(request.body.scheduledOccurrenceDate, "2024-09-24");
  assert.equal(request.body.paidDate, "2024-09-26");
  assert.equal(request.body.amount, 12.99);
  assert.equal(request.body.description, proposal.description);
  assert.equal(request.body.updateFutureAmount, false);
  assert.equal(request.body.idempotencyKey, "native-event|transaction");
});

test("with AI turned off a notification is not read, and nothing is claimed or saved", async () => {
  const result = await handlerFixture({
    aiOff: true,
    classify: () => assert.fail("the notification must not reach AI"),
  });
  assert.deepEqual([result.status, result.body.code], [403, "AI_PROCESSING_OFF"]);
  assert.deepEqual([result.writes, result.requests], [[], []]);
  // The phone gives the notification up, so the user is told.
  assert.equal(result.notices.length, 1);
});

test("a failed notice does not change the answer, and with capture switched off there is none", async () => {
  const failed = await handlerFixture({ aiOff: true, noticeFails: true });
  assert.deepEqual([failed.status, failed.body.code, failed.reports], [403, "AI_PROCESSING_OFF", []]);
  const off = await handlerFixture({ aiOff: true, walletCaptureEnabled: false });
  assert.deepEqual([off.status, off.body.error, off.notices], [403, "Wallet capture is disabled", []]);
});

test("notification HTTP handler preserves a shared schedule allocation at the actual amount", async () => {
  const result = await handlerFixture({
    householdId: household,
    schedules: [{
      ...schedule,
      household_id: household,
      split_group_id: savedSplit,
    }],
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.requests[0].body.customSplits, {
    splitType: "amount",
    memberSplits: [
      { userId: user, amount: 7.79 },
      { userId: wallet, amount: 5.2 },
    ],
  });
  assert.equal(result.requests[0].body.payerUserId, user);
});

test("notification HTTP handler retains ambiguous schedules and occurrence conflicts without a second save", async () => {
  for (
    const options of [
      { schedules: [schedule, { ...schedule, id: "second" }] },
      { status: 400, payload: { success: false, code: "OCCURRENCE_CONFLICT" } },
    ]
  ) {
    const result = await handlerFixture(options);
    assert.equal(result.status, 503);
    assert.equal(result.body.retryable, true);
    assert.equal(result.writes.at(-1).status, "failed");
    assert.ok(
      result.requests.every((request) =>
        !request.url.endsWith("/save-wallet-transaction")
      ),
    );
  }
});

test("notification HTTP handler saves an actual ordinary payment when recurrence is not proven", async () => {
  const result = await handlerFixture({
    proposal: { ...proposal, isRecurring: false, recurrenceRule: undefined },
    payload: { success: true, data: { id: "actual" } },
  });
  assert.equal(result.status, 200);
  const request = result.requests[0];
  assert.ok(request.url.endsWith("/save-wallet-transaction"));
  assert.equal(request.body.captureSource, "ios_notification_shortcut");
  assert.equal(request.body.transaction.isRecurring, false);
  assert.equal(request.body.transaction.amount, 12.99);
});

test("notification HTTP handler never caches malformed 2xx acknowledgements as saved", async () => {
  for (const isRecurring of [false, true]) {
    const result = await handlerFixture({
      proposal: { ...proposal, isRecurring },
      payload: { success: true },
    });
    assert.equal(result.status, 503);
    assert.equal(result.writes.at(-1).status, "failed");
    assert.equal(result.body.retryable, true);
  }
});

const privateFailure = "PRIVATE_NOTIFICATION_支払い_١٬٢٣٤٫٥٠";
const classifierParams = {
  notification: { packageName: "test.bank", text: privateFailure },
  fallbackDate: "2026-10-15",
  expenseCategories: ["other", "subscriptions"],
  incomeCategories: ["other", "salary"],
};

const ignoredProposal = { action: "ignore", eventStatus: "informational", confidence: 1 };
const approval = { financialVerdict: "APPROVE", categoryVerdict: "UNRESOLVED", category: "" };
const modelResponse = (value, raw) => ({ response: { text: () => JSON.stringify(value), raw } });
async function flushMicrotasks() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}
// Synthetic model responses. Exercise the real HTTP parser, both classifier
// stages, and the internal save request without sending notification data.
const app = "Example Pay";
const alert = {
  title: "交易提醒", text: "你有一笔44.91元的支出，点此查看详情。",
  amount: 44.91, fragment: "44.91", kind: "activity_alert",
};
const card = {
  ...alert, title: "你的亲情卡剩余156.22元", text: "A*** 使用你赠送的亲情卡消费44.91元",
  kind: "account_movement",
};
const refund = {
  title: "退款提醒", text: "你收到一笔0.41元退款，点此查看账单详情！",
  amount: 0.41, fragment: "0.41", kind: "activity_alert", credit: true,
};

async function runNotice(notice, changes = {}, options = {}) {
  const { title, text, amount, fragment, kind, credit, currency = "CNY", marker = "元" } = notice;
  const android = options.android;
  const notification = {
    packageName: android ? "example.pay" : "ios.notification.shortcut",
    sourceAppLabel: options.unlabelled ? undefined : options.label ?? app,
    title,
    ...(android ? { bigText: text, textLines: [text] } : { text }),
    ...options.fields,
  };
  const proposal = {
    action: "save_transaction", eventStatus: "posted", confidence: 0.99,
    transactionType: credit ? "income" : "expense", subtype: credit ? "refund" : "purchase",
    moneyDirection: credit ? "in" : "out", movementScope: "external",
    amount, amountEvidenceRaw: fragment, currency, currencyEvidenceRaw: marker,
    currencySource: marker === currency ? "notification_explicit" : "account_context",
    merchant: app, merchantEntityType: "organization", reportKind: kind,
    directionEvidenceRaw: text, completionEvidenceRaw: text, transactionEvidenceRaw: text,
    ...changes,
  };
  const stages = [];
  let internal = false;
  const result = await handlerFixture({
    notification, accountId: wallet, householdId: options.personal ? null : household, language: options.language,
    captureSource: android ? "android_notification_listener" : "ios_notification_shortcut",
    eventKey: options.key ?? kind, walletRow: { currency: options.wallet ?? currency },
    checkInternalHeaders: (headers) => { internal = !!headers["x-internal-function-key"]; },
    payload: { success: true, data: { id: "stored" } },
    classify: (params) => classifier.classifyAndroidNotification({
      ...params,
      ...(options.noContext ? { accountCurrency: null, preferredCurrency: null } : {}),
      checkpoint: options.resume ? { version: 1, model: fast, proposal } : undefined,
      genAI: {
        getGenerativeModel: ({ systemInstruction }) => ({
          generateContent: (request) => {
            const verifying = systemInstruction.includes("independent");
            stages.push(verifying ? "verification" : "classification");
            if (verifying) {
              const prompt = request.contents[0].parts[0].text;
              assert.ok(prompt.includes(text));
              if (options.unlabelled && changes.description) {
                assert.ok(prompt.includes(changes.description));
                assert.equal(request.generationConfig.responseSchema.properties.descriptionSupported.type, "BOOLEAN");
              }
            }
            const verdict = {
              ...approval,
              ...(options.reject ? { financialVerdict: "REJECT" } : {}),
              descriptionSupported: options.descriptionSupported,
            };
            return Promise.resolve(modelResponse(verifying ? verdict : proposal));
          },
        }),
      },
    }),
  });
  return { ...result, stages, internal };
}

for (const [label, notice] of [["alert", alert], ["card", card], ["refund", refund]]) {
  test(`provider-only ${label} is verified and sent once from both native sources`, async () => {
    for (const android of [false, true]) {
      for (const resume of [false, true]) {
        const f = await runNotice(notice, {}, { android, resume, key: label });
        assert.equal(f.requests.length, 1, f.body.reasonCode);
        assert.deepEqual(f.stages, resume ? ["verification"] : ["classification", "verification"]);
        assert.equal(f.internal, true);
        const { body, url } = f.requests[0];
        assert.ok(url.endsWith("/save-wallet-transaction"));
        assert.equal(body.userId, user);
        assert.equal(body.accountId, wallet);
        assert.equal(body.householdId, household);
        assert.equal(body.captureSource, android ? "android_notification_listener" : "ios_notification_shortcut");
        assert.ok(body.idempotencyKey.endsWith(label + "|transaction"));
        const tx = body.transaction;
        assert.equal(tx.merchantName, app);
        assert.equal(tx.merchantEntityType, "unknown");
        assert.equal(tx.reportKind, notice.kind);
        assert.equal(tx.amount, notice.amount);
        assert.equal(tx.type, notice.credit ? "income" : "expense");
        assert.equal(tx.currency, "CNY");
        assert.equal(tx.isRecurring, false);
        assert.equal(f.writes.at(-1).expense_id, "stored");
      }
    }
  });
}

test("provider-only provenance does not replace a different payee or contradictory evidence", async () => {
  for (const changes of [
    { merchant: "Example Shop" }, { merchant: app.toLowerCase() },
    { merchantEvidenceRaw: "Example Shop" }, { merchantEvidenceRaw: card.title },
    { merchant: "Example Shop", merchantEvidenceRaw: app },
    { merchant: undefined, merchantEvidenceRaw: "Example Shop" },
    { merchant: undefined, merchantEvidenceRaw: card.title },
  ]) {
    const f = await runNotice(card, changes);
    assert.equal(f.requests.length, 0);
    assert.equal(f.body.ignored, true);
  }
  const spaced = "Example  Pay";
  const exact = await runNotice(alert, { merchant: spaced }, { label: spaced });
  assert.equal(exact.requests.length, 1);
  assert.equal(exact.requests[0].body.transaction.merchantName, spaced);
  const pkg = "ios.notification.shortcut";
  const spoof = await runNotice(alert, { merchant: pkg, merchantEvidenceRaw: pkg }, { label: pkg });
  assert.equal(spoof.requests.length, 0);
  for (const merchant of [undefined, app]) {
    const f = await runNotice(card, { merchant, merchantEvidenceRaw: " " });
    assert.equal(f.requests.length, 1, f.body.reasonCode);
  }
});

test("provider-only refusals distinguish attribution, currency and financial disagreement", async () => {
  for (const [changes, options, reason] of [
    [{ merchant: "Unquoted" }, { unlabelled: true }, "missing_notification_attribution"],
    [{ currency: "EUR" }, { wallet: "EUR" }, "ambiguous_notification_currency"],
    [{}, { reject: true }, "classification_conflict"],
    [{ moneyDirection: "in" }, {}, "unclear_or_conflicting_direction"],
    [{ confidence: 0.5 }, {}, "uncertain"],
    [{ amount: 44.911 }, {}, "unsupported_amount_precision"],
    [{ movementScope: "own_accounts" }, {}, "internal_transfer_requires_wallets"],
  ]) {
    const f = await runNotice(alert, changes, options);
    assert.equal(f.body.reasonCode, reason);
    assert.equal(f.requests.length, 0);
  }
});

test("provider-only movements preserve local number formats, explicit currency and actual credits", async () => {
  for (const [text, fragment, amount, currency, marker, credit, eventStatus] of [
    ["Débit de 1 234,56 EUR effectué.", "1 234,56", 1234.56, "EUR", "EUR"],
    ["خُصم ١٬٢٣٤٫٥٦ SAR من بطاقتك", "١٬٢٣٤٫٥٦", 1234.56, "SAR", "SAR"],
    ["¥1,230のお支払いが完了しました", "1,230", 1230, "JPY", "¥"],
    ["आपके खाते से Rs १,२५०.५० काटे गए", "१,२५०.५०", 1250.5, "INR", "Rs"],
    ["Tilbageført 50 kr til dit kort", "50", 50, "DKK", "kr", true, "reversed"],
    ["Reembolso parcial de $2,50 abonado por la compra de $23,00", "2,50", 2.5, "MXN", "$", true],
    ["Refund of USD 44.91 credited in full", "44.91", 44.91, "USD", "USD", true],
  ]) {
    for (const android of [true, false]) {
      const f = await runNotice({ text, fragment, amount, currency, marker, credit },
        { eventStatus: eventStatus ?? "posted", reportKind: "unknown", isRecurring: true, frequency: "monthly" },
        { android });
      assert.equal(f.requests.length, 1, f.body.reasonCode);
      const tx = f.requests[0].body.transaction;
      assert.equal(tx.amount, amount);
      assert.equal(tx.currency, currency);
      assert.equal(tx.type, credit ? "income" : "expense");
      assert.equal(tx.reportKind, undefined);
      assert.equal(f.body.classification.isRecurring, false);
    }
  }
});

test("provider-only evidence cannot override exclusions or a verifier rejecting the wrong amount", async () => {
  for (const [text, eventStatus, subtype] of [
    ["余额44.91元", "informational", "statement"],
    ["Autorisation de 44,91 EUR en attente", "pending", "purchase"],
    ["تم رفض عملية ٤٤٫٩١", "declined", "purchase"],
    ["仮押さえを取り消しました", "reversed", "purchase"],
    ["Solicitud de reembolso recibida", "pending", "refund"],
    ["La somme sera remboursée demain", "pending", "refund"],
    ["再消费44.91元即可返现", "informational", "promotion"],
    ["आपका सत्यापन कोड 4491 है", "informational", "security"],
    ["他人在自己的账户消费44.91元", "posted", "other"],
    ["支出或收入44.91元", "unknown", "other"],
  ]) {
    const f = await runNotice({ ...alert, text }, {
      action: "ignore", eventStatus, subtype, moneyDirection: "unknown", movementScope: "unknown",
    });
    assert.equal(f.body.ignored, true);
    assert.deepEqual(f.stages, ["classification", "verification"]);
    assert.equal(f.requests.length, 0);
  }
  const f = await runNotice(card, { amount: 156.22, amountEvidenceRaw: "156.22" }, { reject: true });
  assert.equal(f.body.reasonCode, "classification_conflict");
  assert.equal(f.requests.length, 0);
});

test("unlabelled movements preserve the full message if no summary passes verification", async () => {
  const long = { ...card, text: card.text + "。".repeat(300) };
  for (const [notice, description, descriptionSupported, options] of [
    [long, undefined, undefined, { personal: true }],
    [card, "Invented purchase", false, { resume: true }],
    [long, "Unverified", undefined, { android: true, fields: { text: "short" } }],
    [refund, "Unverified", "true", { android: true, personal: true, resume: true }],
    [alert, undefined, undefined, { fields: { title: alert.text, text: null } }],
    [card, undefined, undefined, { android: true, fields: { bigText: null, textLines: [], messages: [card.text] } }],
  ]) {
    const f = await runNotice(notice, { merchant: undefined, description }, {
      unlabelled: true, descriptionSupported, ...options,
    });
    assert.deepEqual(f.stages, options.resume ? ["verification"] : ["classification", "verification"]);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0].body.householdId ?? null, options.personal ? null : household);
    const tx = f.requests[0].body.transaction;
    assert.ok(tx.note === notice.text);
    assert.equal(tx.merchantName, null);
    assert.equal(tx.reportKind, notice.kind);
    assert.ok(!JSON.stringify(f.body).includes(notice.text));
  }
});

test("unlabelled movements have no merchant, use the actor's language and still require verification", async () => {
  for (const [notice, language, description] of [
    [alert, "zh", "消费支出"], [card, "ja", "家族カードでの支払い"],
    [refund, "fr", "Remboursement reçu"], [refund, null, "退款到账"],
  ]) {
    for (const [android, resume] of [[false, false], [true, false], [false, true], [true, true]]) {
      const noPayee = { merchant: undefined, description, isRecurring: true, frequency: "monthly" };
      const f = await runNotice(notice, noPayee, {
        unlabelled: true, android, resume, language, descriptionSupported: true,
      });
      assert.equal(f.requests.length, 1, f.body.reasonCode);
      assert.deepEqual(f.stages, resume ? ["verification"] : ["classification", "verification"]);
      const tx = f.requests[0].body.transaction;
      assert.equal(tx.merchantName, null);
      assert.equal(tx.merchantEntityType, "unknown");
      assert.equal(tx.note, description);
      assert.equal(tx.amount, notice.amount);
      assert.equal(tx.type, notice.credit ? "income" : "expense");
      assert.equal(tx.isRecurring, false);
      assert.equal(f.writes.at(-1).field_provenance.evidence.merchant, false);
    }
  }
  for (const [changes, options] of [
    [{ merchant: undefined }, { reject: true }],
    [{ merchant: undefined, merchantEvidenceRaw: card.title }, {}],
    [{ merchant: "Other" }, {}],
    [{ merchant: undefined, currency: "EUR" }, { wallet: "EUR" }],
    [{ merchant: undefined }, { noContext: true }],
    [{ merchant: undefined, movementScope: "unknown" }, {}],
    [{ merchant: undefined, eventStatus: "pending" }, {}],
    [{ merchant: undefined, completionEvidenceRaw: undefined }, {}],
  ]) {
    const f = await runNotice(card, changes, { unlabelled: true, ...options });
    assert.equal(f.requests.length, 0);
  }
});

function fakeClassifierClock(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });
  classifierContext.Date = Date;
  t.after(() => { delete classifierContext.Date; });
}

test("notification AI obeys the whole request deadline and checkpoints its verifier fallback", async (t) => {
  fakeClassifierClock(t);
  const attempts = [],
    aborted = [],
    metrics = [];
  let checkpoint;
  const pending = classifier
    .classifyAndroidNotification({
      ...classifierParams,
      onModelAttempt: (metric) => metrics.push(metric),
      onCheckpoint: async (state) => {
        checkpoint = structuredClone(state);
      },
      genAI: {
        getGenerativeModel: ({ model }) => ({
          generateContent: (_request, { signal }) => {
            attempts.push(model);
            if (attempts.length === 1)
              return Promise.resolve(modelResponse(ignoredProposal));
            return new Promise((_resolve, reject) =>
              signal.addEventListener(
                "abort",
                () => {
                  aborted.push(model);
                  reject(signal.reason);
                },
                { once: true },
              ),
            );
          },
        }),
      },
    })
    .catch((error) => error);
  await flushMicrotasks();
  t.mock.timers.tick(20_000);
  const error = await pending;
  assert.equal(error.message, "NOTIFICATION_CLASSIFICATION_TIMEOUT");
  // The fast model classified; its verifier call on the same model stalled.
  assert.deepEqual(attempts, [fast, fast]);
  assert.deepEqual(aborted, [fast]);
  assert.deepEqual(
    metrics.map((metric) => metric.timeoutMs),
    [20_000, 20_000],
  );
  assert.equal(checkpoint.verifierModel, fallback);
  assert.equal(Date.now(), 21_000);
});

test("a verifier fallback resumes with a fresh budget and no reclassification", async (t) => {
  fakeClassifierClock(t);
  const requests = [];
  let checkpoint;
  const params = {
    ...classifierParams,
    checkpoint: {
      version: 1,
      model: fast,
      proposal: ignoredProposal,
      verifierModel: fast,
    },
    onCheckpoint: async (state) => {
      checkpoint = structuredClone(state);
    },
    genAI: {
      getGenerativeModel: ({ model }) => ({
        generateContent: (request, { signal }) => {
          requests.push({ model, request });
          if (model === fallback)
            return Promise.resolve(modelResponse(approval));
          return new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          );
        },
      }),
    },
  };
  const pending = classifier
    .classifyAndroidNotification(params)
    .catch((error) => error);
  await flushMicrotasks();
  t.mock.timers.tick(20_000);
  assert.equal((await pending).message, "NOTIFICATION_CLASSIFICATION_TIMEOUT");
  const result = await classifier.classifyAndroidNotification({
    ...params,
    checkpoint,
  });
  assert.equal(result.action, "ignore");
  assert.equal(result.verificationModel, fallback);
  assert.deepEqual(
    requests.map((item) => item.model),
    [fast, fallback],
  );
  assert.equal(
    requests[0].request.contents[0].parts[0].text.includes("JSON data): []."),
    true,
  );
});

test("exhausted notification budgets never dispatch a new model or return a late ignore", async (t) => {
  fakeClassifierClock(t);
  let calls = 0;
  const genAI = {
    getGenerativeModel: () => ({ generateContent: async () => {
      calls++;
      return modelResponse(ignoredProposal);
    } }),
  };
  await assert.rejects(classifier.classifyAndroidNotification({ ...classifierParams, genAI, deadlineAt: Date.now() }), /NOTIFICATION_CLASSIFICATION_TIMEOUT/);
  assert.equal(calls, 0);
  await assert.rejects(classifier.classifyAndroidNotification({
    ...classifierParams,
    deadlineAt: Date.now() + 100,
    genAI: { getGenerativeModel: () => ({ generateContent: async () => {
      calls++;
      // The response microtask wins Promise.race while its deadline is reached.
      t.mock.timers.setTime(Date.now() + 101);
      return modelResponse(ignoredProposal);
    } }) },
  }), /NOTIFICATION_CLASSIFICATION_TIMEOUT/);
  assert.equal(calls, 1);
});

test("classification time is deducted from the verifier budget and cancelled at the shared deadline", async (t) => {
  fakeClassifierClock(t);
  const metrics = [];
  let calls = 0, cancelled = false;
  const pending = classifier.classifyAndroidNotification({
    ...classifierParams,
    onModelAttempt: (metric) => metrics.push(metric),
    genAI: { getGenerativeModel: () => ({ generateContent: (_request, { signal }) => {
      calls++;
      if (calls === 1) return new Promise((resolve) => setTimeout(() => resolve(modelResponse(ignoredProposal)), 4_000));
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => { cancelled = true; reject(signal.reason); }, { once: true }));
    } }) },
  }).then(() => assert.fail("must remain retryable"), (error) => error);
  await flushMicrotasks();
  t.mock.timers.tick(4_000);
  await flushMicrotasks();
  t.mock.timers.tick(16_000);
  const error = await pending;
  assert.equal(error.message, "NOTIFICATION_CLASSIFICATION_TIMEOUT");
  assert.equal(calls, 2);
  assert.equal(cancelled, true);
  assert.deepEqual(metrics.map((metric) => metric.timeoutMs), [20_000, 16_000]);
});

test("successful and failed model telemetry retains bounded counts without notification or provider text", async () => {
  const metrics = [];
  const outputs = [failingProvider(429), ignoredProposal, approval];
  const result = await classifier.classifyAndroidNotification({
    ...classifierParams,
    onModelAttempt: (metric) => metrics.push(metric),
    genAI: { getGenerativeModel: () => ({ generateContent: async () => {
      const value = outputs.shift();
      if (value instanceof Error) throw value;
      return modelResponse(value, { secret: privateFailure, usageMetadata: {
        promptTokenCount: 123, candidatesTokenCount: 17, thoughtsTokenCount: 10,
        totalTokenCount: Infinity, privateFailure,
      } });
    } }) },
  });
  assert.equal(result.action, "ignore");
  assert.deepEqual(metrics.map((metric) => metric.outcome), ["error", "response", "response"]);
  assert.equal(metrics[0].httpStatus, 429);
  assert.equal(metrics[0].requestFailureCode, "MODEL_HTTP_ERROR");
  assert.equal(metrics[1].promptTokenCount, 123);
  assert.equal(metrics[1].totalTokenCount, null);
  assert.equal(JSON.stringify(metrics).includes(privateFailure), false);
  const outputs2 = [ignoredProposal, approval];
  const unaffected = await classifier.classifyAndroidNotification({
    ...classifierParams,
    onModelAttempt: () => { throw new Error("logging unavailable"); },
    genAI: { getGenerativeModel: () => ({ generateContent: async () => modelResponse(outputs2.shift()) }) },
  });
  assert.equal(unaffected.action, "ignore");
});

test("handler subtracts context time from AI budget and logs saved, ignored, failed and cached outcomes", async () => {
  let now = 1_000;
  class FixtureDate extends Date { static now() { return now; } }
  const saved = await handlerFixture({
    Date: FixtureDate,
    onContext: () => { now += 4_000; },
    classify: async (params) => {
      assert.equal(params.deadlineAt, 21_000);
      assert.equal(params.deadlineAt - FixtureDate.now(), 16_000);
      params.onModelAttempt({ phase: "classification", model: "gemini-3.5-flash-lite", latencyMs: 10, outcome: "response" });
      return proposal;
    },
  });
  assert.equal(saved.metrics.length, 1);
  assert.equal(saved.metrics[0].outcome, "saved");
  assert.equal(saved.metrics[0].stageTimingsMs.subscription, 4_000);
  assert.equal(saved.metrics[0].totalMs, 4_000);
  assert.equal(saved.metrics[0].modelAttempts.length, 1);
  assert.equal(saved.metrics[0].eventId, "event");
  assert.equal(saved.metrics[0].attemptNumber, 1);
  assert.equal(JSON.stringify(saved.metrics).includes(proposal.merchant), false);
  const ignored = await handlerFixture({ proposal: ignoredProposal });
  assert.equal(ignored.metrics[0].outcome, "ignored");
  assert.equal(ignored.requests.length, 0);
  const failed = await handlerFixture({ classificationError: new classifier.AndroidNotificationClassificationError("NOTIFICATION_CLASSIFICATION_TIMEOUT", []) });
  assert.equal(failed.metrics[0].outcome, "retryable_failure");
  assert.equal(failed.status, 503);
  assert.equal(failed.requests.length, 0);
  const cached = await handlerFixture({ claim: { status: "cached", result: { success: true, data: { id: "actual" } } } });
  assert.equal(cached.metrics[0].cached, true);
  assert.equal(cached.metrics[0].outcome, "saved");
  assert.equal(cached.metrics[0].modelAttempts.length, 0);
  assert.equal(cached.requests.length, 0);
});

function failingProvider(status) {
  const error = new Error(`Provider rejected ${privateFailure}`);
  error.status = status;
  error.response = { status, data: { privateFailure } };
  error.stack = `Error: ${error.message}\n    at generate (file:///var/tmp/runtime/functions/shared/vertex-ai-chat.ts:498:21)`;
  return error;
}

async function classificationFailure(outputs) {
  let index = 0;
  try {
    await classifier.classifyAndroidNotification({
      ...classifierParams,
      genAI: {
        getGenerativeModel: () => ({
          generateContent: async () => {
            const output = outputs[index++];
            if (output instanceof Error) throw output;
            return { response: { text: () => JSON.stringify(output) } };
          },
        }),
      },
    });
    assert.fail("expected classification to fail");
  } catch (error) {
    assert.ok(error instanceof classifier.AndroidNotificationClassificationError);
    return error;
  }
}

test("provider failures retain per-model status and source location without private error text", async () => {
  const error = await classificationFailure(
    classifier.ANDROID_NOTIFICATION_MODELS.map(() => failingProvider(429)),
  );
  const failure = classifier.buildAndroidNotificationFailureResult(error);
  assert.equal(failure.diagnosticCode, "unknown_error");
  assert.equal(failure.retryable, true);
  assert.equal(failure.diagnostics.length, classifier.ANDROID_NOTIFICATION_MODELS.length);
  for (const [index, diagnostic] of failure.diagnostics.entries()) {
    assert.equal(diagnostic.model, classifier.ANDROID_NOTIFICATION_MODELS[index]);
    assert.equal(diagnostic.phase, "classification");
    assert.equal(diagnostic.requestFailureCode, "MODEL_HTTP_ERROR");
    assert.equal(diagnostic.httpStatus, 429);
    assert.equal(diagnostic.failureLocation, "shared/vertex-ai-chat.ts:498:21");
    assert.equal(diagnostic.candidateCount, 0);
    assert.ok(diagnostic.latencyMs >= 0);
  }
  assert.equal(JSON.stringify(failure).includes(privateFailure), false);

  const result = await handlerFixture({ classificationError: error });
  assert.equal(result.status, 503);
  assert.equal(result.body.code, "CLASSIFICATION_RETRYABLE");
  assert.equal(result.writes.at(-1).status, "failed");
  assert.equal(result.reports[0].context.stage, "classification");
  assert.match(result.reports[0].error.stack, /at functions\/shared\/vertex-ai-chat.ts:498:21/);
  assert.equal(result.reports[0].error.stack.includes(privateFailure), false);
  assert.equal(JSON.stringify(result).includes(privateFailure), false);
});

test("verifier request failures retain the verification phase and preserve retry behavior", async () => {
  const ignored = { action: "ignore", eventStatus: "informational", confidence: 1 };
  const error = await classificationFailure([
    ignored,
    // Every model may verify, the classifier's own included.
    ...classifier.ANDROID_NOTIFICATION_MODELS.map(() => failingProvider(503)),
  ]);
  const failure = classifier.buildAndroidNotificationFailureResult(error);
  assert.equal(failure.retryable, true);
  assert.equal(failure.diagnostics.length, classifier.ANDROID_NOTIFICATION_MODELS.length);
  for (const diagnostic of failure.diagnostics) {
    assert.equal(diagnostic.phase, "verification");
    assert.equal(diagnostic.httpStatus, 503);
  }
});

test("timeouts and truncated output receive stable request diagnostics without changing failure codes", async () => {
  for (const code of ["NOTIFICATION_CLASSIFICATION_TIMEOUT", "MODEL_OUTPUT_TRUNCATED"]) {
    const error = await classificationFailure(
      classifier.ANDROID_NOTIFICATION_MODELS.map(() => new Error(code)),
    );
    const failure = classifier.buildAndroidNotificationFailureResult(error);
    assert.equal(failure.diagnosticCode, code);
    assert.equal(failure.retryable, true);
    assert.equal(failure.diagnostics.length, classifier.ANDROID_NOTIFICATION_MODELS.length);
    assert.ok(failure.diagnostics.every((entry) => entry.requestFailureCode === code));
  }
});

test("handler reports save and finalization exceptions at their actual stages", async () => {
  for (const [options, stage] of [
    [{ saveError: new Error(privateFailure) }, "recurring_confirmation"],
    [{ saveError: new Error(privateFailure), proposal: { ...proposal, isRecurring: false } }, "wallet_capture_save"],
    [{ finalizeError: { message: privateFailure, code: "XX000" } }, "event_finalization"],
  ]) {
    const result = await handlerFixture(options);
    assert.equal(result.status, 503);
    assert.equal(result.body.retryable, true);
    assert.equal(result.reports[0].context.stage, stage);
    assert.equal(JSON.stringify(result).includes(privateFailure), false);
  }
});

test("failure reporting keeps terminal responses and first-attempt-only alerts", async () => {
  const error = new classifier.AndroidNotificationClassificationError(
    "NOTIFICATION_VERIFICATION_BLOCKED", [],
  );
  for (const attemptNumber of [1, 2]) {
    const result = await handlerFixture({ classificationError: error, attemptNumber });
    assert.equal(result.status, 422);
    assert.equal(result.body.code, "CLASSIFICATION_TERMINAL");
    assert.equal(result.body.retryable, false);
    assert.equal(result.reports.length, attemptNumber === 1 ? 1 : 0);
  }
});

test("request diagnostics preserve fallback order and independent financial/category approval", async () => {
  const text = "佐藤商店で THB 12.99 の支払い完了";
  const models = [];
  const outputs = [
    failingProvider(503),
    {
      ...proposal,
      subtype: "purchase",
      currencySource: "notification_explicit",
      amountEvidenceRaw: "12.99",
      currencyEvidenceRaw: "THB",
      merchantEvidenceRaw: "佐藤商店",
      directionEvidenceRaw: "支払い",
      completionEvidenceRaw: "支払い完了",
      transactionEvidenceRaw: text,
      category: "subscriptions",
      isRecurring: false,
    },
    { financialVerdict: "APPROVE", categoryVerdict: "UNSUPPORTED", category: "other" },
  ];
  const result = await classifier.classifyAndroidNotification({
    ...classifierParams,
    notification: { packageName: "test.bank", text },
    genAI: {
      getGenerativeModel: ({ model }) => {
        models.push(model);
        return {
          generateContent: async () => {
            const output = outputs.shift();
            assert.ok(output, "unexpected model call");
            if (output instanceof Error) throw output;
            return { response: { text: () => JSON.stringify(output) } };
          },
        };
      },
    },
  });
  // The fast model failed in this capture, so the fallback classifies and
  // verifies.
  assert.deepEqual(models, [fast, fallback, fallback]);
  assert.equal(result.action, "save_transaction");
  assert.equal(result.category, "other");
  assert.equal(result.categoryVerified, true);
  assert.equal(result.amount, 12.99);
  assert.equal(result.currency, "THB");
});

const customCategory = "食料品と日用品";
const schemaCatalog = {
  expenseCategories: [...getExpenseCategories(), customCategory, "مستلزمات المنزل"],
  incomeCategories: [...getIncomeCategories(), "other", "収入の追加分類"],
};

async function classifyWithCatalog({ category = customCategory, verification } = {}) {
  const requests = [];
  const text = "佐藤商店で THB 12.99 の支払い完了";
  const result = await classifier.classifyAndroidNotification({
    ...classifierParams,
    ...schemaCatalog,
    notification: { packageName: "test.bank", text },
    genAI: {
      getGenerativeModel: ({ model }) => ({
        generateContent: async (request) => {
          requests.push({ model, request });
          const isVerification = Boolean(request.generationConfig.responseSchema.properties.financialVerdict);
          const output = isVerification
            ? verification ?? { financialVerdict: "APPROVE", categoryVerdict: "SUPPORTED", category }
            : {
              ...proposal,
              subtype: "purchase",
              currencySource: "notification_explicit",
              amountEvidenceRaw: "12.99",
              currencyEvidenceRaw: "THB",
              merchantEvidenceRaw: "佐藤商店",
              directionEvidenceRaw: "支払い",
              completionEvidenceRaw: "支払い完了",
              transactionEvidenceRaw: text,
              category,
              isRecurring: false,
            };
          return { response: { text: () => JSON.stringify(output) } };
        },
      }),
    },
  });
  return { result, requests };
}

test("large multilingual notification catalogs stay in prompts instead of category schema enums", async () => {
  const { result, requests } = await classifyWithCatalog();
  assert.equal(result.action, "save_transaction");
  assert.equal(result.category, customCategory);
  assert.equal(result.categoryVerified, true);
  assert.equal(result.currency, "THB");
  assert.equal(result.amount, 12.99);
  assert.equal(requests.length, 2);
  // Classification and verification are separate calls on the fast model.
  assert.deepEqual(requests.map(({ model }) => model), [fast, fast]);
  for (const [index, { request }] of requests.entries()) {
    const properties = request.generationConfig.responseSchema.properties;
    assert.equal(properties.category.type, "STRING");
    assert.equal("enum" in properties.category, false);
    const expected = index === 0
      ? [...schemaCatalog.expenseCategories, ...schemaCatalog.incomeCategories]
      : schemaCatalog.expenseCategories;
    for (const category of expected) {
      assert.ok(request.contents[0].parts[0].text.includes(category), category);
    }
  }
  assert.equal(requests[1].request.contents[0].parts[0].text.includes("収入の追加分類"), false);
  assert.deepEqual([...requests[0].request.generationConfig.responseSchema.properties.action.enum], ["save_transaction", "ignore"]);
  assert.deepEqual([...requests[1].request.generationConfig.responseSchema.properties.financialVerdict.enum], ["APPROVE", "REJECT"]);
});

test("income verification retains its full catalog and original multilingual evidence", async () => {
  const text = "佐藤商店から EUR 1.234,56 の給与を受領しました";
  const requests = [];
  const output = {
    ...proposal, transactionType: "income", subtype: "salary", moneyDirection: "in",
    amount: 1234.56, currency: "EUR", currencySource: "notification_explicit",
    category: "salary", isRecurring: false,
    amountEvidenceRaw: "1.234,56", currencyEvidenceRaw: "EUR", merchantEvidenceRaw: "佐藤商店",
    directionEvidenceRaw: "受領しました", completionEvidenceRaw: "受領しました", transactionEvidenceRaw: text,
  };
  const result = await classifier.classifyAndroidNotification({
    ...classifierParams, ...schemaCatalog,
    notification: { packageName: "test.bank", text },
    genAI: { getGenerativeModel: () => ({ generateContent: async (request) => {
      requests.push(request);
      return modelResponse(requests.length === 1 ? output : { financialVerdict: "APPROVE", categoryVerdict: "SUPPORTED", category: "salary" });
    } }) },
  });
  assert.equal(result.action, "save_transaction");
  assert.equal(result.transactionType, "income");
  assert.equal(result.amount, 1234.56);
  assert.equal(result.currency, "EUR");
  const prompt = requests[1].contents[0].parts[0].text;
  assert.ok(prompt.includes(text));
  assert.ok(prompt.includes(JSON.stringify(schemaCatalog.incomeCategories)));
  assert.equal(prompt.includes(customCategory), false);
});

test("relaxed notification schemas still withhold invented and wrong-type categories", async () => {
  const invented = await classifyWithCatalog({ category: "INVENTED_CATEGORY" });
  assert.equal(invented.result.action, "save_transaction");
  assert.equal(invented.result.category, undefined);
  assert.equal(invented.result.categoryVerified, false);
  const wrongType = await classifyWithCatalog({
    verification: { financialVerdict: "APPROVE", categoryVerdict: "UNSUPPORTED", category: "salary" },
  });
  assert.equal(wrongType.result.category, undefined);
  assert.equal(wrongType.result.categoryVerified, false);
  const corrected = await classifyWithCatalog({
    verification: { financialVerdict: "APPROVE", categoryVerdict: "UNSUPPORTED", category: "مستلزمات المنزل" },
  });
  assert.equal(corrected.result.category, "مستلزمات المنزل");
  assert.equal(corrected.result.categoryVerified, true);
});

test("relaxed category schemas cannot bypass an independent financial rejection", async () => {
  const { result } = await classifyWithCatalog({
    verification: { financialVerdict: "REJECT", categoryVerdict: "SUPPORTED", category: customCategory },
  });
  assert.equal(result.action, "ignore");
  assert.equal(result.reasonCode, "classification_conflict");
});

test("category recovery supports full catalogs with compact tools and type-specific validation", async () => {
  for (const valid of [true, false]) {
    const requests = [];
    const result = await classifyTransactionCategories({
      ...schemaCatalog,
      items: [
        { type: "expense", merchant: "佐藤商店", description: "食料品 ١٢٫٩٩", amount: 12.99, currency: "THB", date: "2026-10-15" },
        { type: "income", description: "給与 1.234,56 €", amount: 1234.56, currency: "EUR", date: "2026-10-15" },
      ],
      budgetMs: 6000,
      genAI: {
        getGenerativeModel: (config) => ({
          generateContent: async (request) => {
            requests.push({ config, request });
            return {
              response: {
                functionCalls: () => [{
                  name: "categorize_transactions",
                  args: { categories: valid ? [customCategory, "salary"] : ["salary", customCategory] },
                }],
              },
            };
          },
        }),
      },
    });
    assert.deepEqual(result.categories, valid ? [customCategory, "salary"] : [null, null]);
    assert.equal(requests.length, valid ? 1 : classifier.ANDROID_NOTIFICATION_MODELS.length);
    for (const { config, request } of requests) {
      const array = config.tools[0].functionDeclarations[0].parameters.properties.categories;
      assert.equal(array.items.type, "string");
      assert.equal("enum" in array.items, false);
      assert.equal(array.minItems, 2);
      assert.equal(array.maxItems, 2);
      const prompt = JSON.parse(request.contents[0].parts[0].text);
      assert.deepEqual(prompt.expenseCategories, schemaCatalog.expenseCategories);
      assert.deepEqual(prompt.incomeCategories, schemaCatalog.incomeCategories);
    }
  }
});

async function replayNotificationProviderSchedule(
  t,
  schedule,
  maxRequests = 4,
) {
  fakeClassifierClock(t);
  const text = "佐藤商店で THB 12.99 の支払い完了";
  const financialProposal = {
    ...proposal,
    subtype: "purchase",
    isRecurring: false,
    currencySource: "notification_explicit",
    amountEvidenceRaw: "12.99",
    currencyEvidenceRaw: "THB",
    merchantEvidenceRaw: "佐藤商店",
    directionEvidenceRaw: "支払い",
    completionEvidenceRaw: "支払い完了",
    transactionEvidenceRaw: text,
  };
  const attempts = [],
    metrics = [],
    aborted = [],
    checkpoints = [];
  let settled,
    checkpoint,
    requestCount = 0;
  for (; requestCount < maxRequests; requestCount++) {
    settled = undefined;
    const pending = classifier
      .classifyAndroidNotification({
        ...classifierParams,
        notification: { packageName: "test.bank", text },
        checkpoint,
        onCheckpoint: async (state) => {
          checkpoint = structuredClone(state);
          checkpoints.push(checkpoint);
        },
        onModelAttempt: (metric) => metrics.push(metric),
        genAI: {
          getGenerativeModel: ({ model, systemInstruction }) => ({
            generateContent: (_request, { signal }) => {
              const phase = systemInstruction.includes("independent")
                ? "verification"
                : "classification";
              const key = `${phase}:${model}`;
              attempts.push(key);
              const step = schedule[key];
              assert.ok(step, `unexpected attempt ${key}`);
              return new Promise((resolve, reject) => {
                let timer;
                const abort = () => {
                  clearTimeout(timer);
                  aborted.push(key);
                  reject(signal.reason);
                };
                signal.addEventListener("abort", abort, { once: true });
                if (step.delay != null)
                  timer = setTimeout(() => {
                    signal.removeEventListener("abort", abort);
                    if (step.status) reject(failingProvider(step.status));
                    else
                      resolve(
                        modelResponse(
                          phase === "classification"
                            ? (step.proposal ?? financialProposal)
                            : (step.verdict ?? approval),
                        ),
                      );
                  }, step.delay);
              });
            },
          }),
        },
      })
      .then(
        (result) => {
          settled = { result };
        },
        (error) => {
          settled = { error };
        },
      );
    for (let elapsed = 0; elapsed <= 20_000 && !settled; elapsed += 100) {
      t.mock.timers.tick(100);
      await flushMicrotasks();
    }
    assert.ok(settled, "the shared deadline must settle the pipeline");
    await pending;
    if (settled.result) {
      requestCount++;
      break;
    }
    assert.equal(
      classifier.buildAndroidNotificationFailureResult(settled.error).retryable,
      true,
    );
  }
  return {
    ...settled,
    attempts,
    metrics,
    aborted,
    checkpoint,
    checkpoints,
    requestCount,
  };
}

const [fast, fallback] = classifier.ANDROID_NOTIFICATION_MODELS;
for (const [name, schedule, forbidden] of [
  ["429 classifier is not immediately reused as verifier", {
    [`classification:${fast}`]: { delay: 400, status: 429 },
    [`classification:${fallback}`]: { delay: 1700 },
    [`verification:${fast}`]: {},
    [`verification:${fallback}`]: { delay: 4000 },
  }, `verification:${fast}`],
  ["slow classifier leaves time for a healthy verifier", {
    [`classification:${fast}`]: {},
    [`classification:${fallback}`]: { delay: 1000 },
    [`verification:${fast}`]: {},
    [`verification:${fallback}`]: { delay: 4000 },
  }, `verification:${fast}`],
  ["slow verifier leaves enough time for its healthy fallback", {
    [`classification:${fast}`]: { delay: 2000 },
    [`verification:${fast}`]: {},
    [`verification:${fallback}`]: { delay: 4000 },
  }, null],
]) {
  test(`production timeout schedule: ${name}`, async t => {
    const run = await replayNotificationProviderSchedule(t, schedule);
    assert.equal(run.error, undefined);
    assert.equal(run.result.action, "save_transaction");
    assert.equal(run.result.amount, 12.99);
    assert.equal(run.result.currency, "THB");
    assert.equal(run.result.verificationModel, fallback);
    if (forbidden && run.requestCount === 1) assert.ok(!run.attempts.includes(forbidden));
    assert.ok(run.requestCount <= 4);
    assert.ok(run.metrics.every(metric => metric.timeoutMs <= 20000));
    assert.equal(run.attempts.filter(key => key.startsWith("classification:")).length, name.startsWith("slow verifier") ? 1 : 2);
  });
}

test("verification is unavailable once every model failed in this capture, and remains retryable", async () => {
  const error = await classificationFailure([
    // The fast classifier is throttled, the fallback classifies, and the
    // fallback's verification fails: no model is left in this attempt.
    failingProvider(429), ignoredProposal, failingProvider(503),
  ]);
  const failure = classifier.buildAndroidNotificationFailureResult(error);
  assert.equal(failure.diagnosticCode, "NOTIFICATION_VERIFICATION_UNAVAILABLE");
  assert.equal(failure.retryable, true);
  assert.equal(failure.diagnostics.length, 2);
  const response = await handlerFixture({ classificationError: error });
  assert.equal(response.status, 503);
  assert.equal(response.requests.length, 0);
  assert.equal(response.writes.at(-1).status, "failed");

  const models = [], responses = [ignoredProposal, approval];
  const recovered = await classifier.classifyAndroidNotification({
    ...classifierParams,
    genAI: { getGenerativeModel: ({ model }) => {
      models.push(model);
      return { generateContent: async () => modelResponse(responses.shift()) };
    } },
  });
  assert.equal(recovered.action, "ignore");
  assert.deepEqual(models, [fast, fast]);
});

test("a response after the full deadline cannot authorize an ignore and advances extraction", async (t) => {
  fakeClassifierClock(t);
  let checkpoint,
    calls = 0;
  await assert.rejects(
    classifier.classifyAndroidNotification({
      ...classifierParams,
      onCheckpoint: async (state) => {
        checkpoint = structuredClone(state);
      },
      genAI: {
        getGenerativeModel: () => ({
          generateContent: async () => {
            calls++;
            t.mock.timers.setTime(Date.now() + 20100);
            return modelResponse(ignoredProposal);
          },
        }),
      },
    }),
    /NOTIFICATION_CLASSIFICATION_TIMEOUT/,
  );
  assert.equal(calls, 1);
  assert.equal(checkpoint.model, fallback);
  assert.equal(checkpoint.proposal, undefined);
});

test("failure digest includes successful attempt budgets and pipeline without private notification text", async () => {
  const attempt = {
    phase: "classification", model: fallback, latencyMs: 1700, timeoutMs: 6000,
    outcome: "response", promptTokenCount: 100, candidatesTokenCount: 50,
    thoughtsTokenCount: 0, totalTokenCount: 150,
  };
  const response = await handlerFixture({
    classify: async params => {
      params.onModelAttempt(attempt);
      throw new classifier.AndroidNotificationClassificationError("NOTIFICATION_CLASSIFICATION_TIMEOUT", []);
    },
  });
  const context = response.reports[0].context;
  assert.equal(context.pipelineVersion, classifier.ANDROID_NOTIFICATION_CLASSIFIER_PIPELINE_VERSION);
  assert.equal(context.attemptNumber, 1);
  assert.equal(context.modelAttempts.length, 1);
  assert.equal(context.modelAttempts[0].latencyMs, 1700);
  assert.equal(context.modelAttempts[0].timeoutMs, 6000);
  assert.ok(context.elapsedMs >= 0);
  assert.ok(context.stageTimingsMs.classification >= 0);
  assert.equal(typeof context.requestId, "string");
  assert.equal(JSON.stringify(context).includes(proposal.merchant), false);
});

test("a failed verifier is also skipped if disagreement requires another classifier", async () => {
  const attempts = [];
  // In order: the fast verifier fails, the fallback rejects the proposal, and
  // the reclassification skips the failed fast model.
  const steps = [
    [`classification:${fast}`, ignoredProposal],
    [`verification:${fast}`, failingProvider(503)],
    [`verification:${fallback}`, { financialVerdict: "REJECT" }],
    [`classification:${fallback}`, ignoredProposal],
    [`verification:${fallback}`, approval],
  ];
  const result = await classifier.classifyAndroidNotification({
    ...classifierParams,
    genAI: { getGenerativeModel: ({ model, systemInstruction }) => ({
      generateContent: async () => {
        const phase = systemInstruction.includes("independent") ? "verification" : "classification";
        const key = `${phase}:${model}`;
        attempts.push(key);
        const step = steps[attempts.length - 1];
        assert.ok(step && step[0] === key, `unexpected attempt ${key}`);
        if (step[1] instanceof Error) throw step[1];
        return modelResponse(step[1]);
      },
    }) },
  });
  assert.equal(result.action, "ignore");
  assert.deepEqual(attempts, steps.map(([key]) => key));
});

for (const [name, schedule, maxRequests, verifier] of [
  [
    "7-second extraction and 2-second verification finish without premature cancellation",
    {
      [`classification:${fast}`]: { delay: 7000 },
      [`verification:${fast}`]: { delay: 2000 },
    },
    1,
    "fast",
  ],
  [
    "11-second primary verification retains its full opportunity",
    {
      [`classification:${fast}`]: { delay: 1000 },
      [`verification:${fast}`]: { delay: 11000 },
    },
    1,
    "fast",
  ],
  [
    "a clipped extraction resumes before retrying the first slow model",
    {
      [`classification:${fast}`]: {},
      [`classification:${fallback}`]: { delay: 7000 },
      [`verification:${fallback}`]: { delay: 1000 },
    },
    2,
    "fallback",
  ],
  [
    "verification resumes without repeating a 14-second extraction",
    {
      [`classification:${fast}`]: { delay: 14000 },
      [`verification:${fast}`]: { delay: 11000 },
    },
    2,
    "fast",
  ],
  [
    "a clipped fallback verifier gets a full attempt on retry",
    {
      [`classification:${fast}`]: { delay: 1000 },
      [`verification:${fast}`]: {},
      [`verification:${fallback}`]: { delay: 11000 },
    },
    3,
    "fallback",
  ],
  [
    "a stalled classifier does not permanently exclude it as a fast verifier",
    {
      [`classification:${fast}`]: {},
      [`classification:${fallback}`]: { delay: 1000 },
      [`verification:${fallback}`]: {},
      [`verification:${fast}`]: { delay: 1000 },
    },
    2,
    "fast",
  ],
]) {
  test(`durable scheduling: ${name}`, async (t) => {
    const run = await replayNotificationProviderSchedule(
      t,
      schedule,
      maxRequests,
    );
    assert.equal(run.error, undefined);
    assert.equal(run.result.action, "save_transaction");
    assert.equal(run.result.amount, 12.99);
    assert.equal(run.result.currency, "THB");
    assert.equal(run.result.merchant, proposal.merchant);
    assert.equal(
      run.result.verificationModel,
      verifier === "fast" ? fast : fallback,
    );
    assert.equal(run.requestCount, maxRequests);
    if (
      name.startsWith("verification resumes") ||
      name.startsWith("a clipped fallback")
    ) {
      assert.equal(
        run.attempts.filter((key) => key.startsWith("classification:")).length,
        1,
      );
    }
  });
}

test("partial unsupported or conflicting classification plus provider failure stays retryable", async () => {
  for (const outputs of [
    [proposal, failingProvider(429), failingProvider(503)],
    [
      ignoredProposal,
      { financialVerdict: "REJECT" },
      failingProvider(429),
      failingProvider(503),
    ],
    [proposal, null, null],
  ]) {
    const error = await classificationFailure(outputs);
    assert.equal(
      classifier.buildAndroidNotificationFailureResult(error).retryable,
      true,
    );
    const response = await handlerFixture({ classificationError: error });
    assert.equal(response.status, 503);
    assert.equal(response.writes.at(-1).status, "failed");
    assert.equal(response.requests.length, 0);
  }
});

test("checkpoint failures stop immediately before another model or financial mutation", async () => {
  for (const failAt of [1, 2]) {
    let calls = 0,
      checkpoints = 0;
    await assert.rejects(
      classifier.classifyAndroidNotification({
        ...classifierParams,
        onCheckpoint: async () => {
          if (++checkpoints === failAt) throw new Error("lost lease");
        },
        genAI: {
          getGenerativeModel: () => ({
            generateContent: async () => {
              calls++;
              return modelResponse(ignoredProposal);
            },
          }),
        },
      }),
      /NOTIFICATION_CHECKPOINT_FAILED/,
    );
    assert.equal(calls, failAt - 1);
  }
});

test("persisted proposal still requires evidence validation and verification", async () => {
  for (const checkpoint of [
    { version: 1, model: fast, proposal }, // Source evidence is absent.
    {
      version: 1,
      model: fast,
      proposal: ignoredProposal,
      verifierModel: "gemini-3.1-flash-lite",
    }, // A verifier that is no longer served is invalid.
    { version: 1, model: "gemini-3.1-flash-lite", proposal: ignoredProposal },
    { version: 99, model: fast, proposal: ignoredProposal },
  ]) {
    const calls = [];
    const result = await classifier.classifyAndroidNotification({
      ...classifierParams,
      checkpoint,
      genAI: {
        getGenerativeModel: ({ model, systemInstruction }) => ({
          generateContent: async () => {
            calls.push({
              model,
              verification: systemInstruction.includes("independent"),
            });
            return modelResponse(
              systemInstruction.includes("independent")
                ? approval
                : ignoredProposal,
            );
          },
        }),
      },
    });
    assert.equal(result.action, "ignore");
    // The proposal is classified again, then verified by a separate call.
    assert.equal(calls[0].verification, false);
    assert.equal(calls.at(-1).verification, true);
    assert.equal(calls.length, 2);
  }
});

test("resumed proposals freeze their date and preserve recurrence without trusting approval flags", async () => {
  const text = "佐藤商店で THB 12.99 の支払い完了";
  const raw = {
    ...proposal,
    date: undefined,
    frequency: "monthly",
    currencySource: "notification_explicit",
    amountEvidenceRaw: "12.99",
    currencyEvidenceRaw: "THB",
    merchantEvidenceRaw: "佐藤商店",
    directionEvidenceRaw: "支払い",
    completionEvidenceRaw: "支払い完了",
    transactionEvidenceRaw: text,
  };
  let checkpoint;
  await assert.rejects(
    classifier.classifyAndroidNotification({
      ...classifierParams,
      notification: { packageName: "bank", text },
      fallbackDate: "2026-10-22",
      onCheckpoint: async (state) => {
        checkpoint = structuredClone(state);
      },
      genAI: {
        getGenerativeModel: ({ systemInstruction }) => ({
          generateContent: async () => {
            if (systemInstruction.includes("independent"))
              throw failingProvider(503);
            return modelResponse(raw);
          },
        }),
      },
    }),
  );
  assert.equal(checkpoint.proposal.date, "2026-10-22");
  const calls = [];
  const result = await classifier.classifyAndroidNotification({
    ...classifierParams,
    notification: { packageName: "bank", text },
    fallbackDate: "2026-10-23",
    checkpoint,
    genAI: {
      getGenerativeModel: ({ model, systemInstruction }) => ({
        generateContent: async () => {
          calls.push(model);
          assert.ok(systemInstruction.includes("independent"));
          return modelResponse(approval);
        },
      }),
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(result.date, "2026-10-22");
  assert.equal(result.isRecurring, true);
  assert.equal(result.recurrenceRule.anchor_date, "2026-10-22");
  assert.equal(result.amount, 12.99);
});

test("handler resumes only the exact source and pipeline and clears terminal checkpoints", async () => {
  const state = {
    version: 1,
    model: fast,
    proposal: ignoredProposal,
    verifierModel: fast,
  };
  const first = await handlerFixture({
    classify: async (params) => {
      assert.equal(params.checkpoint, undefined);
      await params.onCheckpoint(state);
      throw new classifier.AndroidNotificationClassificationError(
        "NOTIFICATION_CLASSIFICATION_TIMEOUT",
        [],
      );
    },
  });
  const envelope = first.writes.find(
    (write) => write.analysis_checkpoint,
  )?.analysis_checkpoint;
  assert.ok(envelope);
  assert.equal(first.writes.at(-1).analysis_checkpoint, undefined); // Retry preserves progress.
  const claim = {
    status: "claimed",
    eventId: "event",
    processingToken: "new-token",
    attemptNumber: 2,
    checkpoint: envelope,
  };
  const resumed = await handlerFixture({
    claim,
    classify: async (params) => {
      assert.equal(JSON.stringify(params.checkpoint), JSON.stringify(state));
      return ignoredProposal;
    },
  });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.writes.at(-1).analysis_checkpoint, null);
  for (const changed of [
    { ...envelope, inputHash: "different" },
    { ...envelope, pipelineVersion: "old" },
  ]) {
    const response = await handlerFixture({
      claim: { ...claim, checkpoint: changed },
      classify: async (params) => {
        assert.equal(params.checkpoint, undefined);
        return ignoredProposal;
      },
    });
    assert.equal(response.status, 200);
  }
  const saved = await handlerFixture();
  assert.equal(saved.writes.at(-1).analysis_checkpoint, null);
  assert.equal(JSON.stringify(first.metrics).includes("proposal"), false);
});

test("handler checkpoint DB errors and lost leases never dispatch a save", async () => {
  for (const options of [
    { checkpointError: new Error("storage unavailable") },
    { staleCheckpoint: true },
  ]) {
    const response = await handlerFixture({
      ...options,
      classify: async (params) => {
        await params.onCheckpoint({ version: 1, model: fast });
        assert.fail(
          "checkpoint must not acknowledge an unowned or failed write",
        );
      },
    });
    assert.equal(response.status, 503);
    assert.equal(response.requests.length, 0);
  }
});

for (const [classificationMs, verificationMs] of [
  [1000, 18000],
  [7000, 2000],
  [14000, 11000],
  [18000, 1000],
  [18000, 18000],
]) {
  test(`deadline matrix: extraction ${classificationMs}ms and verification ${verificationMs}ms`, async (t) => {
    const run = await replayNotificationProviderSchedule(
      t,
      {
        [`classification:${fast}`]: { delay: classificationMs },
        [`verification:${fast}`]: { delay: verificationMs },
      },
      2,
    );
    assert.equal(run.error, undefined);
    assert.equal(run.result.action, "save_transaction");
    assert.equal(
      run.attempts.filter((key) => key.startsWith("classification:")).length,
      1,
    );
    assert.equal(run.result.amount, 12.99);
    assert.equal(run.result.currency, "THB");
  });
}

test("slow context cannot keep a resumed verifier pinned forever", async (t) => {
  fakeClassifierClock(t);
  let checkpoint = {
    version: 1,
    model: fast,
    proposal: ignoredProposal,
    verifierModel: fast,
  };
  const attempts = [];
  const params = {
    ...classifierParams,
    onCheckpoint: async (state) => {
      checkpoint = structuredClone(state);
    },
    genAI: {
      getGenerativeModel: ({ model }) => ({
        generateContent: (_request, { signal }) => {
          attempts.push(model);
          if (model === fallback)
            return Promise.resolve(modelResponse(approval));
          return new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          );
        },
      }),
    },
  };
  const pending = classifier
    .classifyAndroidNotification({
      ...params,
      checkpoint,
      deadlineAt: Date.now() + 14000,
    })
    .catch((error) => error);
  await flushMicrotasks();
  t.mock.timers.tick(14000);
  assert.equal((await pending).message, "NOTIFICATION_CLASSIFICATION_TIMEOUT");
  assert.equal(checkpoint.verifierModel, fallback);
  const result = await classifier.classifyAndroidNotification({
    ...params,
    checkpoint,
    deadlineAt: Date.now() + 14000,
  });
  assert.equal(result.verificationModel, fallback);
  assert.deepEqual(attempts, [fast, fallback]);
});

test("an extended provider outage remains retryable and rotates durable extraction progress", async (t) => {
  const run = await replayNotificationProviderSchedule(
    t,
    {
      [`classification:${fast}`]: {},
      [`classification:${fallback}`]: {},
    },
    4,
  );
  assert.equal(run.result, undefined);
  assert.equal(
    classifier.buildAndroidNotificationFailureResult(run.error).retryable,
    true,
  );
  assert.deepEqual(run.attempts, [
    `classification:${fast}`,
    `classification:${fallback}`,
    `classification:${fast}`,
    `classification:${fallback}`,
  ]);
  assert.equal(run.checkpoint.model, fast);
  assert.equal(run.checkpoint.proposal, undefined);
});

test("changed notification, timestamp or source cannot reuse a checkpoint under the same event key", async () => {
  const state = {
    version: 1,
    model: fast,
    proposal: ignoredProposal,
    verifierModel: fast,
  };
  const first = await handlerFixture({
    classify: async (params) => {
      await params.onCheckpoint(state);
      throw new classifier.AndroidNotificationClassificationError(
        "NOTIFICATION_CLASSIFICATION_TIMEOUT",
        [],
      );
    },
  });
  const checkpoint = first.writes.find(
    (write) => write.analysis_checkpoint,
  ).analysis_checkpoint;
  const claim = {
    status: "claimed",
    eventId: "event",
    processingToken: "token",
    attemptNumber: 2,
    checkpoint,
  };
  for (const options of [
    {
      notification: {
        packageName: "ios.shortcut.notification",
        title: "別の支払い",
      },
    },
    { captureSource: "android_notification" },
    { clientCreatedAt: "2026-10-23T12:00:00Z" },
  ]) {
    const response = await handlerFixture({
      ...options,
      claim,
      classify: async (params) => {
        assert.equal(params.checkpoint, undefined);
        return ignoredProposal;
      },
    });
    assert.equal(response.status, 200);
  }
});

test("a checkpoint never bypasses current Plus, Space or wallet authorization", async () => {
  for (const [options, status] of [
    [{ entitled: false }, 403],
    [{ walletCaptureEnabled: false }, 403],
    [{ accountAllowed: false }, 400],
  ]) {
    const response = await handlerFixture({
      ...options,
      claim: {
        status: "claimed",
        eventId: "event",
        processingToken: "token",
        attemptNumber: 2,
        checkpoint: {
          state: { version: 1, model: fast, proposal: ignoredProposal },
        },
      },
      classify: async () => assert.fail("denied actor must not resume AI work"),
    });
    assert.equal(response.status, status);
    assert.equal(response.requests.length, 0);
    assert.equal(response.writes.length, 0);
  }
});

test("a late payment does not stop payment capture; a period that ended unpaid does", async () => {
  const day = 24 * 60 * 60 * 1000;
  for (const [periodEnd, status] of [
    [Date.now() + 20 * day, 200],
    [Date.now() - day, 403],
  ]) {
    const response = await handlerFixture({
      subscription: {
        plan: "plus",
        status: "past_due",
        currentPeriodEnd: new Date(periodEnd).toISOString(),
      },
      proposal: ignoredProposal,
    });
    assert.equal(response.status, status);
  }
});

test("timezone, wallet, scope, currency and category changes invalidate checkpoint context", async () => {
  const base = {
    householdId: null,
    accountId: wallet,
    accountCurrency: "THB",
    preferredCurrency: "THB",
    preferredLanguage: "ja",
    preferredTimezone: "Asia/Bangkok",
    expenseCategories: ["other"],
    incomeCategories: ["salary"],
  };
  const hash =
    await classifier.buildAndroidNotificationClassificationContextHash(base);
  for (const change of [
    { householdId: household },
    { accountId: null },
    { accountCurrency: "USD" },
    { preferredCurrency: "USD" },
    { preferredLanguage: "th" },
    { preferredTimezone: "Asia/Tokyo" },
    { expenseCategories: ["food"] },
    { incomeCategories: ["other"] },
  ]) {
    assert.notEqual(
      await classifier.buildAndroidNotificationClassificationContextHash({
        ...base,
        ...change,
      }),
      hash,
    );
  }
});

test("failure reports are classified: provider retries warn, defects are errors, save refusals are expected", async () => {
  const outcome = (report) => [report.severity, report.code, report.phase, report.recovery, report.persistence];
  const timeout = await handlerFixture({
    classificationError: new classifier.AndroidNotificationClassificationError(
      "NOTIFICATION_CLASSIFICATION_TIMEOUT", [],
    ),
  });
  assert.equal(timeout.status, 503);
  assert.deepEqual(timeout.reports.map(outcome),
    [["warning", "NOTIFICATION_CLASSIFICATION_TIMEOUT", "classification", "retrying", "not_persisted"]]);
  assert.equal(timeout.reports[0].userId, user);

  const defect = await handlerFixture({
    saveError: new Error(privateFailure),
    proposal: { ...proposal, isRecurring: false },
  });
  assert.deepEqual(defect.reports.map(outcome),
    [["error", "unknown_error", "wallet_capture_save", "retrying", "unknown"]]);
  assert.equal(JSON.stringify(defect.reports).includes(privateFailure), false);

  const refused = await handlerFixture({
    proposal: { ...proposal, isRecurring: false, recurrenceRule: undefined },
    status: 400,
    payload: { success: false, code: "WALLET_CURRENCY_MISMATCH" },
  });
  assert.equal(refused.status, 400);
  assert.deepEqual(refused.reports.map(({ severity, persistence }) => [severity, persistence]),
    [["expected", "not_persisted"]]);
});

// Production failures (Dec 2026): one fast-model call occasionally stalls for
// 12-19 s while the same call normally answers in 1-3 s (classification) or
// about 1 s (verification). With one call per attempt, the stalled call used
// the request's whole budget and the capture waited for a native retry.
function stallingClient(plan) {
  const calls = [];
  return {
    calls,
    genAI: {
      getGenerativeModel: ({ model, systemInstruction }) => ({
        generateContent: (_request, { signal }) => {
          const phase = systemInstruction.includes("verifier") ? "verification" : "classification";
          const index = calls.filter((call) => call.phase === phase).length;
          const call = { phase, model, at: Date.now(), cancelled: false };
          calls.push(call);
          const [delay, value] = plan[phase][Math.min(index, plan[phase].length - 1)];
          return new Promise((resolve, reject) => {
            const timer = Number.isFinite(delay)
              ? setTimeout(() => resolve(modelResponse(value)), delay)
              : undefined;
            signal.addEventListener("abort", () => {
              call.cancelled = true;
              clearTimeout(timer);
              reject(signal.reason);
            }, { once: true });
          });
        },
      }),
    },
  };
}

async function runClassifierFor(t, params, ms) {
  let settled;
  const pending = classifier.classifyAndroidNotification(params).then(
    (result) => { settled = { result, at: Date.now() }; },
    (error) => { settled = { error, at: Date.now() }; },
  );
  for (let elapsed = 0; elapsed < ms && !settled; elapsed += 50) {
    await flushMicrotasks();
    t.mock.timers.tick(50);
  }
  await flushMicrotasks();
  await pending;
  return settled;
}

test("a slow classification no longer starves its verification: a duplicate call answers within the shared budget", async (t) => {
  fakeClassifierClock(t);
  // The digest sample: classification answered after 12,070 ms of a 14,628 ms
  // budget, verification got the remaining 2,558 ms and stalled.
  const plan = {
    classification: [[12_070, ignoredProposal], [1_200, ignoredProposal]],
    verification: [[Infinity, approval], [900, approval]],
  };
  const before = stallingClient(plan);
  const failed = await runClassifierFor(t, {
    ...classifierParams,
    genAI: before.genAI,
    deadlineAt: Date.now() + 14_628,
  }, 20_000);
  assert.equal(failed.error.message, "NOTIFICATION_CLASSIFICATION_TIMEOUT");
  assert.deepEqual(before.calls.map((call) => call.phase), ["classification", "verification"]);

  const metrics = [];
  const after = stallingClient(plan);
  const startedAt = Date.now();
  const saved = await runClassifierFor(t, {
    ...classifierParams,
    genAI: after.genAI,
    deadlineAt: startedAt + 14_628,
    hedgeAfterMs: classifier.NOTIFICATION_CAPTURE_HEDGE_AFTER_MS,
    onModelAttempt: (metric) => metrics.push(metric),
  }, 20_000);
  assert.equal(saved.error, undefined);
  assert.equal(saved.result.action, "ignore");
  // Duplicate of the stalled classification at 4 s answers at 5.2 s; the
  // stalled verification is duplicated 3 s later and answers at 9.1 s.
  assert.equal(saved.at - startedAt, 9_100);
  assert.deepEqual(
    after.calls.map((call) => [call.phase, call.model, call.at - startedAt, call.cancelled]),
    [
      ["classification", fast, 0, true],
      ["classification", fast, 4_000, false],
      ["verification", fast, 5_200, true],
      ["verification", fast, 8_200, false],
    ],
  );
  // Only the fast model is used; the slower fallback is not involved.
  assert.equal(after.calls.some((call) => call.model === fallback), false);
  assert.deepEqual(metrics.map((metric) => [metric.phase, metric.outcome, metric.hedge]), [
    ["classification", "response", "won"],
    ["verification", "response", "won"],
  ]);
});

test("a duplicate call never extends the shared deadline and is not sent when it could not answer", async (t) => {
  fakeClassifierClock(t);
  const stalled = stallingClient({
    classification: [[Infinity, ignoredProposal]],
    verification: [[Infinity, approval]],
  });
  const startedAt = Date.now();
  const outcome = await runClassifierFor(t, {
    ...classifierParams,
    genAI: stalled.genAI,
    // At the 4 s hedge point only 1 s would be left.
    deadlineAt: startedAt + 5_000,
    hedgeAfterMs: classifier.NOTIFICATION_CAPTURE_HEDGE_AFTER_MS,
  }, 20_000);
  assert.equal(outcome.error.message, "NOTIFICATION_CLASSIFICATION_TIMEOUT");
  assert.equal(outcome.at - startedAt, 5_000);
  assert.deepEqual(stalled.calls.map((call) => [call.phase, call.cancelled]), [["classification", true]]);
});

test("provider errors are not duplicated: they keep their model rotation and telemetry", async () => {
  const metrics = [];
  const outputs = [failingProvider(429), ignoredProposal, approval];
  const models = [];
  const result = await classifier.classifyAndroidNotification({
    ...classifierParams,
    hedgeAfterMs: classifier.NOTIFICATION_CAPTURE_HEDGE_AFTER_MS,
    onModelAttempt: (metric) => metrics.push(metric),
    genAI: { getGenerativeModel: ({ model }) => ({ generateContent: async () => {
      models.push(model);
      const value = outputs.shift();
      if (value instanceof Error) throw value;
      return modelResponse(value);
    } }) },
  });
  assert.equal(result.action, "ignore");
  // The verifier prefers the model that has not failed in this capture.
  assert.deepEqual(models, [fast, fallback, fallback]);
  assert.deepEqual(metrics.map((metric) => [metric.outcome, metric.hedge]), [
    ["error", undefined],
    ["response", undefined],
    ["response", undefined],
  ]);
});

test("context reads start together and the handler hands the AI its hedge delays", async () => {
  const events = [];
  let hedgeAfterMs;
  const result = await handlerFixture({
    read: async (name) => {
      events.push(`start:${name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end:${name}`);
    },
    classify: async (params) => {
      hedgeAfterMs = params.hedgeAfterMs;
      return proposal;
    },
  });
  assert.equal(result.status, 200);
  const firstEnd = events.findIndex((event) => event.startsWith("end:"));
  assert.deepEqual(events.slice(0, firstEnd).sort(), [
    "start:ai_choice",
    "start:category_context",
    "start:contact_context",
    "start:scope_resolution",
    "start:subscription",
  ]);
  assert.deepEqual(hedgeAfterMs, classifier.NOTIFICATION_CAPTURE_HEDGE_AFTER_MS);
  assert.deepEqual(Object.keys(result.metrics[0].contextReadsMs).sort(), [
    "ai_choice",
    "category_context",
    "contact_context",
    "scope_resolution",
    "subscription",
  ]);
});

test("concurrent context reads keep every refusal in its original order and every failure at its stage", async () => {
  // Not entitled outranks a disabled capture, an unknown Space and a failing read.
  const notPlus = await handlerFixture({
    entitled: false,
    walletCaptureEnabled: false,
    scopeAllowed: false,
    categoryError: new Error(privateFailure),
  });
  assert.equal(notPlus.status, 403);
  assert.equal(notPlus.reports.length, 0);
  const disabled = await handlerFixture({ walletCaptureEnabled: false, scopeAllowed: false });
  assert.equal(disabled.status, 403);
  assert.equal(disabled.body.error, "Wallet capture is disabled");
  const malformed = await handlerFixture({ householdId: "not-a-space", scopeAllowed: false });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error, "Valid household id required");
  const wrongWallet = await handlerFixture({ accountAllowed: false });
  assert.equal(wrongWallet.status, 400);
  assert.equal(wrongWallet.body.error, "Provided account does not belong to this scope");
  // A failing read surfaces at its own stage, and no model is called.
  let classified = false;
  const failedRead = await handlerFixture({
    categoryError: new Error(privateFailure),
    classify: async () => {
      classified = true;
      return proposal;
    },
  });
  assert.equal(failedRead.status, 503);
  assert.equal(classified, false);
  assert.equal(failedRead.reports[0].phase, "category_context");
  assert.equal(JSON.stringify(failedRead.reports).includes(privateFailure), false);
});

// The real reporter and request wrapper (shared/edge-error-alert.ts) with the
// real request scope, the database write replaced by `records`: one failure
// must produce one stored report per request, never the handler's report plus
// the wrapper's generic one, and none on a retry the handler leaves silent.
async function loadRealReporter() {
  const scope = await import("../shared/edge-error-request-scope.ts");
  await scope.edgeErrorScopesReady;
  const context = createContext({
    Error,
    Request,
    Response,
    Headers,
    TextEncoder,
    TextDecoder,
    crypto: webcrypto,
    setTimeout,
    clearTimeout,
    console: { error() {}, warn() {}, info() {}, log() {} },
    Deno: { env: { get: () => undefined } },
  });
  const module = new SourceTextModule(
    stripTypeScriptTypes(
      await readFile(new URL("../shared/edge-error-alert.ts", import.meta.url), "utf8"),
    ),
    { context },
  );
  await module.link((specifier) => {
    const exports = specifier.includes("@supabase")
      ? { createClient: () => assert.fail("no database in this test") }
      : specifier.endsWith("/edge-error-request-scope.ts")
      ? scope
      : specifier.endsWith("/supabase-keys.ts")
      ? supabaseKeysModule(context.Deno)
      : null;
    assert.ok(exports, specifier);
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) {
        this.setExport(key, value);
      }
    }, { context });
  });
  await module.evaluate();
  const records = [];
  module.namespace.setEdgeErrorTransportForTests(async (record) => {
    records.push(record);
  });
  return { reporter: module.namespace, records };
}

const storedReports = (records) =>
  records.map(({ phase, severity }) => [phase, severity]);

test("a retryable classification failure is stored once on the first attempt and not at all on a device retry", async () => {
  const error = await classificationFailure(
    classifier.ANDROID_NOTIFICATION_MODELS.map(
      () => new Error("NOTIFICATION_CLASSIFICATION_TIMEOUT"),
    ),
  );
  for (const attemptNumber of [1, 2]) {
    const { reporter, records } = await loadRealReporter();
    const result = await handlerFixture({
      classificationError: error,
      attemptNumber,
      realReporter: reporter,
    });
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "CLASSIFICATION_RETRYABLE");
    assert.deepEqual(
      storedReports(records),
      attemptNumber === 1 ? [["classification", "warning"]] : [],
      `attempt ${attemptNumber}`,
    );
  }
});

test("a save server failure passed through is stored once by classify, on the first attempt only", async () => {
  // save-wallet-transaction reports this failure in its own request.
  for (const attemptNumber of [1, 2]) {
    const { reporter, records } = await loadRealReporter();
    const result = await handlerFixture({
      attemptNumber,
      realReporter: reporter,
      proposal: { ...proposal, isRecurring: false },
      status: 500,
      payload: {
        success: false,
        code: "SERVER_ERROR",
        error: "Failed to save wallet transaction",
      },
    });
    assert.equal(result.status, 500);
    assert.equal(result.body.code, "SERVER_ERROR");
    assert.deepEqual(
      storedReports(records),
      attemptNumber === 1 ? [["wallet_capture_save", "warning"]] : [],
      `attempt ${attemptNumber}`,
    );
  }
});

test("a failure that is not a model provider failure is stored on a device retry as well", async () => {
  // Only a retryable provider failure repeats what attempt 1 reported; any
  // other failure on a retry is new and must reach the digest.
  for (const attemptNumber of [1, 2]) {
    const { reporter, records } = await loadRealReporter();
    const result = await handlerFixture({
      // Thrown inside the save call, after the claim set the attempt.
      saveError: new Error("save transport failed"),
      attemptNumber,
      realReporter: reporter,
      proposal: { ...proposal, isRecurring: false },
    });
    assert.ok(result.status >= 500, `attempt ${attemptNumber}: ${result.status}`);
    assert.deepEqual(
      records.map(({ phase, severity }) => [phase, severity]),
      [[records[0]?.phase ?? "missing", "error"]],
      `attempt ${attemptNumber}`,
    );
    assert.notEqual(records[0].phase, "handled_server_error");
  }
});

test("a capture stored before the user left the Space is told apart from one never stored", async () => {
  const other = "00000000-0000-4000-8000-000000000009";
  // The key save-wallet-transaction stores this capture under.
  const key = `wallet_capture:${user}:wallet_capture|android|${user}|native-event|transaction`;
  const saved = { user_id: user, household_id: household, wallet_capture_idempotency_key: key };
  const merged = {
    user_id: user, exact_event_key: key, status: "duplicate", duplicate_of_expense_id: "stored-row",
  };
  const confirmed = {
    confirmed_by_user_id: user,
    idempotency_key: "native-event|transaction",
    status: "confirmed",
    actual_transaction_id: "stored-row",
  };
  const row = { id: "stored-row", household_id: household };
  const replay = (options) => handlerFixture({
    householdId: household,
    scopeAllowed: false,
    withoutPrimaryWallet: true,
    ...options,
  });

  for (const captureSource of ["ios_notification_shortcut", "android_notification"]) {
    for (const stored of [
      { expenses: [saved] },
      // Deleted since: it was stored all the same.
      { expenses: [{ ...saved, deleted_at: "2024-09-27T00:00:00Z" }] },
      { wallet_capture_events: [merged], expenses: [row] },
      // The payment it was merged into no longer exists.
      { wallet_capture_events: [merged] },
      { recurring_occurrences: [confirmed], expenses: [row] },
    ]) {
      const { status, body, requests, writes } = await replay({
        captureSource,
        stored,
        classify: async () => assert.fail("a refused capture never reaches a model"),
      });
      assert.deepEqual([status, body], [403, { ...SAVED_NOT_ACCESSIBLE }], JSON.stringify(stored));
      assert.deepEqual([requests, writes], [[], []], "a refused capture is never sent to a save");
    }
  }
  for (const stored of [
    {},
    { expenses: [{ ...saved, user_id: other }] },
    { expenses: [{ ...saved, wallet_capture_idempotency_key: `${key}-2` }] },
    { wallet_capture_events: [{ ...merged, user_id: other }] },
    { wallet_capture_events: [{ ...merged, status: "failed" }] },
    { recurring_occurrences: [{ ...confirmed, confirmed_by_user_id: other }] },
    { recurring_occurrences: [{ ...confirmed, status: "pending" }] },
    // Stored by an earlier attempt, in Personal already: its replay goes on.
    { expenses: [{ ...saved, household_id: null }] },
    { recurring_occurrences: [confirmed], expenses: [{ ...row, household_id: null }] },
  ]) {
    const { status, requests } = await replay({
      stored,
      proposal: { ...proposal, isRecurring: false },
      payload: { success: true, data: { id: "saved" } },
    });
    assert.equal(status, 200, JSON.stringify(stored));
    assert.equal(requests.length, 1);
    assert.ok(requests[0].url.endsWith("/save-wallet-transaction"));
    // The save resolves the Space the same way when it stores the payment.
    assert.deepEqual([requests[0].body.householdId, "accountId" in requests[0].body], [household, false]);
  }
});

test("a failed Space membership or stored-capture read is retryable, never a refusal", async () => {
  for (const options of [
    { scopeError: new Error("Failed to verify Space membership") },
    ...["expenses", "wallet_capture_events", "recurring_occurrences"]
      .map((storedError) => ({ scopeAllowed: false, storedError })),
  ]) {
    const { status, body, requests, reports } = await handlerFixture({ householdId: household, ...options });
    assert.deepEqual([status, body.code, body.retryable], [503, "CLASSIFICATION_RETRYABLE", true]);
    assert.deepEqual(requests, []);
    assert.equal(reports[0].phase, "scope_resolution");
  }
});

test("a recurring payment of a Space the user leaves while the notice is read is saved like any other capture", async () => {
  const { status, body, requests } = await handlerFixture({
    householdId: household,
    answer: (url) =>
      url.endsWith("/confirm-recurring-occurrence")
        ? { status: 403, payload: { success: false, code: "OCCURRENCE_UNAUTHORIZED", error: "Not allowed" } }
        : { status: 200, payload: { success: true, data: { id: "saved" } } },
  });
  assert.deepEqual([status, body.data.id], [200, "saved"]);
  assert.deepEqual(requests.map(({ url }) => url.split("/").at(-1)), [
    "confirm-recurring-occurrence",
    "save-wallet-transaction",
  ]);
  assert.equal(requests[1].body.householdId, household);
});

test("a capture for an archived or deleted wallet is read in that wallet's currency and saved without one", async () => {
  const archived = { user_id: user, household_id: null, currency: "JPY", is_archived: true };
  // A deleted wallet's currency is known only to a device that stored it.
  for (const [walletRow, accountCurrency, currency] of [
    [archived, "USD", "JPY"], [null, "JPY", "JPY"], [null, undefined, null], [null, "??", null],
  ]) {
    const contexts = [];
    const options = {
      accountId: wallet,
      accountAllowed: false,
      withoutPrimaryWallet: true,
      walletRow,
      accountCurrency,
    };
    const ordinary = await handlerFixture({
      ...options,
      classify: async (params) => {
        contexts.push(params.accountCurrency);
        return { ...proposal, isRecurring: false };
      },
      payload: { success: true, data: { id: "saved" } },
    });
    assert.deepEqual([ordinary.status, contexts], [200, [currency]]);
    // The wallet is still named, so the save finds the same currency and
    // stores no wallet instead of looking for the primary one.
    assert.equal(ordinary.requests[0].body.accountId, wallet);
    assert.equal(ordinary.requests[0].body.accountCurrency, accountCurrency);
    // A payment of a series kept in that wallet confirms it, with no wallet.
    const recurring = await handlerFixture(options);
    assert.equal(recurring.status, 200);
    assert.ok(recurring.requests[0].url.endsWith("/confirm-recurring-occurrence"));
    assert.equal(recurring.requests[0].body.accountId, null);
  }
});
