import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";
import { createNotificationCopy } from "../supabase/functions/shared/notification-copy.ts";
import {
  buildFcmDeliveryContent,
  buildNotificationDeepLink,
} from "../supabase/functions/shared/notification-delivery.ts";
import {
  localizeNotificationCategory,
  notificationCatalogs,
} from "../supabase/functions/shared/notification-localization.ts";
import { readFullName } from "../supabase/functions/shared/household-expense-notifications.ts";
import messages from "../supabase/functions/shared/notification-translations.json" with {
  type: "json",
};
import baselines from "./wallet-notification-english-baselines.json" with {
  type: "json",
};
import { loadModule } from "./verify-harness.mjs";

const file = "../supabase/functions/save-wallet-transaction/handler.ts";
const source = readFileSync(new URL(file, import.meta.url), "utf8");
const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
const names = new Set([
  "describeSavedPlace",
  "describeSavedItem",
  "describeBudgetPosition",
  "resolveWalletBudgetScope",
  "sendWalletPocketNotificationBestEffort",
  "sendFcmV1Notification",
  "fetchActiveDevices",
]);
// f96c254c moved the wallet notification functions into a shared module;
// the household block below still lives in save-wallet-transaction.
const sharedFile = "../supabase/functions/shared/wallet-pocket-notification.ts";
const sharedAst = ts.createSourceFile(
  sharedFile,
  readFileSync(new URL(sharedFile, import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const functions = sharedAst.statements.filter((node) =>
  ts.isFunctionDeclaration(node) && names.has(node.name?.text)
);
assert.equal(functions.length, names.size, "every notification function is found");
const code =
  ts.transpileModule(functions.map((node) => node.getText(sharedAst)).join("\n"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
const { exports: { loadNotificationDetails } } = await loadModule(
  "shared/notification-details.ts",
  { stubs: { "shared/edge-error-alert.ts": {} } },
);
const userId = "owner-id",
  expenseId = "expense-id",
  householdId = "household-id";
const base = {
  userId,
  expenseId,
  householdId: null,
  isPortfolio: false,
  amountCents: 1250,
  currency: "EUR",
  category: "groceries",
  dateYmd: "2026-10-18",
};
const copy = {
  "Got it: {0}": "CAPTURE {0}",
  "Saved: {0}": "CAPTURE {0}",
  "Got it: {0}, {1}": "CAPTURE {0}, {1}",
  "Saved: {0}, {1}": "CAPTURE {0}, {1}",
  "{0}: {1} left": "REMAINING {1} / {0}",
  "{0}: {1} over budget": "OVER {1} / {0}",
  "{0} left in your budget": "BUDGET REMAINING {0}",
  "{0} over your budget": "BUDGET OVER {0}",
  "{0} spent this month": "MONTH SPENT {0}",
  "Personal": "PERSONAL",
};
// In Urdu every name and amount is marked as its own piece of text.
const unmarked = (text) => text.replaceAll(/[\u2068\u2069]/g, "");

function fixture(options = {}) {
  const sent = [], reads = [], insights = [], errors = [], reports = [];
  const client = {
    from(table) {
      let column, filter, ordering, limit;
      const query = {
        select: () => query,
        in: () => query,
        eq: (key, value) => {
          column = key;
          filter = value;
          return query;
        },
        or: () => query,
        not: () => query,
        order: (key, value) => {
          ordering = [key, value];
          return query;
        },
        limit: (value) => {
          limit = value;
          return query;
        },
        maybeSingle: () => execute(),
        then: (resolve, reject) => execute().then(resolve, reject),
      };
      function execute() {
        reads.push({ table, column, filter, ordering, limit });
        const data = table === "devices"
          ? options.noDevices
            ? []
            : [{ push_token: "android-token", platform: "android" }, {
              push_token: "web-token",
              platform: "web",
            }]
          : table === "user_contacts"
          ? options.noContact ? null : { preferred_language: options.language }
          : table === "households"
          ? { name: options.spaceName ?? null }
          : table === "household_members"
          ? [{ user_id: userId }]
          : table === "expenses"
          ? [{ id: expenseId, user_id: userId, merchant: options.merchant }]
          : null;
        return Promise.resolve({
          data,
          error: table === "user_contacts" && options.contactError
            ? { message: "offline" }
            : null,
        });
      }
      return query;
    },
  };
  const scope = {
    createNotificationCopy,
    loadNotificationDetails,
    buildFcmDeliveryContent,
    buildNotificationDeepLink,
    firebaseProjectId: "test-project",
    iosBundleId: "com.moneko.mobile",
    getFcmAccessToken: () => Promise.resolve("test-access-token"),
    buildWalletPocketInsight: (params) => {
      insights.push(params);
      return Promise.resolve(options.insight ?? baselines[0].params.insight);
    },
    fetch: (_url, init) => {
      sent.push(JSON.parse(init.body).message);
      return Promise.resolve(Response.json({ name: "sent" }));
    },
    console: { log() {}, warn() {}, error: (...args) => errors.push(args) },
    reportEdgeFunctionError: (input) => {
      reports.push(input);
      return Promise.resolve(true);
    },
    exports: {},
  };
  runInNewContext(code, scope);
  return {
    ...scope,
    sent,
    reads,
    insights,
    errors,
    reports,
    send: (params = {}) =>
      scope.sendWalletPocketNotificationBestEffort({
        ...base,
        ...params,
        supabase: client,
      }),
    /** What the phone shows, line by line. */
    async show(params = {}) {
      await this.send(params);
      const [{ notification: { title, body }, data: { scenario } }] = sent;
      return { title: unmarked(title), body: unmarked(body), scenario };
    },
  };
}

for (const [index, { params, expected }] of baselines.entries()) {
  test(`wallet scenario ${index}: uses the agreed English summary and scenario`, async () => {
    const { insight, ...saved } = params;
    for (const language of [undefined, "en", "pt-BR"]) {
      assert.deepEqual(
        await fixture({ insight, language }).show(saved),
        expected,
      );
    }
  });
}

test("all wallet-authored translation lookups are in the single notification catalog", () => {
  const english = new Set(Object.values(messages).map((entry) => entry.en));
  const lookups = [];
  for (const fn of functions) {
    const visit = (node) => {
      const value =
        ts.isCallExpression(node) &&
          ["t", "copy.t"].includes(node.expression.getText(sharedAst))
          ? node.arguments[0]
          : ts.isTaggedTemplateExpression(node) && node.tag.getText(sharedAst) === "t"
          ? node.template
          : null;
      if (value) {
        const key = ts.isTemplateExpression(value)
          ? value.head.text +
            value.templateSpans.map((part, index) =>
              `{${index}}${part.literal.text}`
            ).join("")
          : value.text;
        lookups.push(key);
        assert.ok(english.has(key), key);
      }
      ts.forEachChild(node, visit);
    };
    visit(fn);
  }
  assert.equal(new Set(lookups).size, 10);
  for (
    const [key, entry] of Object.entries(messages).filter(([, { en }]) =>
      lookups.includes(en)
    )
  ) {
    assert.equal(Object.keys(entry).length, 15, key);
    for (const value of Object.values(entry)) {
      assert.equal(typeof value, "string");
      if (value.trim()) {
        assert.deepEqual(
          (value.match(/\{\d+\}/g) ?? []).sort(),
          (entry.en.match(/\{\d+\}/g) ?? []).sort(),
          key,
        );
      }
    }
  }
});

test("every budget/pocket scenario and all 14 app locales translate without changing opaque values", async () => {
  for (const language of Object.keys(notificationCatalogs)) {
    const saved = notificationCatalogs[language];
    notificationCatalogs[language] = copy;
    const space = { householdId, isPortfolio: true };
    const spaceName = "your private space";
    try {
      for (
        const [index, { params: { insight }, expected }] of baselines.entries()
      ) {
        const translated = await fixture({ insight, language, spaceName })
          .show(space);
        assert.equal(
          translated.title,
          `CAPTURE ${createNotificationCopy(language).amount(1250, "EUR")}`,
          `${language}/${index}`,
        );
        assert.ok(
          translated.body.startsWith(
            `${
              localizeNotificationCategory("groceries", language)
            } · your private space\n`,
          ),
        );
        assert.equal(translated.scenario, expected.scenario);
        assert.ok(!translated.body.includes("{1}"));
        if (insight.pocket?.limitCents > 0) {
          assert.ok(translated.body.includes(insight.pocket.name));
        }
      }
      const blank = await fixture({ language, spaceName })
        .show({ ...space, category: "" });
      assert.ok(blank.body.startsWith("your private space\n"));
      const custom = await fixture({ language, spaceName })
        .show({ ...space, category: "私の保険 {0} $&" });
      assert.ok(custom.body.startsWith("私の保険 {0} $& · your private space\n"));
      const named = await fixture({ language, merchant: "Café {1} $&" }).show();
      assert.ok(named.title.startsWith("CAPTURE Café {1} $&"), named.title);
    } finally {
      notificationCatalogs[language] = saved;
    }
  }
});

test("the personal label translates, real Space names remain opaque and an unknown one is left out", async () => {
  const saved = notificationCatalogs.fr;
  notificationCatalogs.fr = copy;
  const place = async (options, params) =>
    (await fixture({ language: "fr", ...options }).show(params)).body
      .split("\n")[0];
  const category = localizeNotificationCategory("groceries", "fr");
  try {
    assert.equal(await place({ language: "fr_CA" }), `${category} · PERSONAL`);
    assert.equal(
      await place({}, { householdId, isPortfolio: true }),
      category,
    );
    assert.equal(await place({}, { householdId }), category);
    assert.equal(
      await place({ spaceName: "Personal" }, { householdId }),
      `${category} · Personal`,
    );
  } finally {
    notificationCatalogs.fr = saved;
  }
});

test("actual delivery reads the saved actor preference and localizes native and browser payloads", async () => {
  const saved = notificationCatalogs.fr;
  notificationCatalogs.fr = copy;
  try {
    const app = fixture({
      language: "fr_CA",
      insight: baselines[5].params.insight,
      merchant: "Tesco",
      spaceName: "PRIVATE",
    });
    await app.send({ householdId, isPortfolio: true });
    assert.equal(app.sent.length, 2);
    assert.equal(app.insights[0].userId, userId);
    assert.equal(app.insights[0].currency, "EUR");
    const contact = app.reads.find((read) => read.table === "user_contacts");
    assert.equal(contact.column, "user_id");
    assert.equal(contact.filter, userId);
    assert.deepEqual(JSON.parse(JSON.stringify(contact.ordering)), ["id", {
      ascending: false,
    }]);
    assert.equal(contact.limit, 1);
    const native = app.sent.find((push) => push.token === "android-token");
    const web = app.sent.find((push) => push.token === "web-token");
    assert.equal(native.notification.title, "CAPTURE Tesco, 12,50\u00a0€");
    assert.ok(native.notification.body.includes("PRIVATE"));
    assert.ok(native.notification.body.includes("OVER 12,34\u00a0€ / 家族 {0} $&"));
    assert.equal(native.apns.payload.aps.badge, 1);
    assert.equal(web.notification, undefined);
    assert.equal(web.data.title, native.notification.title);
    assert.equal(web.data.body, native.notification.body);
    assert.deepEqual(web.webpush.data, web.data);
    assert.equal(web.webpush.fcm_options, undefined);
    for (const push of app.sent) {
      assert.equal(push.data.expense_id, expenseId);
      assert.equal(push.data.household_id, householdId);
      assert.equal(push.data.deep_link, `moneko://expense/${expenseId}`);
      assert.equal(push.data.currency, "EUR");
      assert.equal(push.data.category, "groceries");
      assert.equal(push.data.amount_cents, "1250");
      assert.equal(push.data.scenario, "linked_over");
      assert.equal(push.data.scope, "portfolio");
      assert.equal(push.data.notification_type, "wallet_pocket_update");
    }
  } finally {
    notificationCatalogs.fr = saved;
  }
});

test("Traditional Chinese, Urdu and legacy aliases use the same locale normalization in real delivery", async () => {
  for (
    const [language, locale] of [["zh_Hant_HK", "zh-TW"], ["ur_PK", "ur"], [
      "kr",
      "ko",
    ], ["cn", "zh"]]
  ) {
    const saved = notificationCatalogs[locale];
    notificationCatalogs[locale] = {
      ...copy,
      "Got it: {0}": `${locale} {0}`,
      "Saved: {0}": `${locale} {0}`,
    };
    try {
      const app = fixture({ language });
      await app.send();
      assert.equal(
        app.sent[0].notification.title,
        `${locale} ${locale === "ur" ? "\u2068€12.50\u2069" : "€12.50"}`,
      );
    } finally {
      notificationCatalogs[locale] = saved;
    }
  }
});

test("missing, blank, unsupported and invalid catalog values use the original English at delivery", async () => {
  const saved = notificationCatalogs.fr;
  notificationCatalogs.fr = {
    "Got it: {0}": "broken {1}",
    "Saved: {0}": "broken {1}",
    "{0} spent this month": "",
  };
  try {
    for (
      const options of [{ noContact: true }, {}, { language: "" }, {
        language: "pt-BR",
      }, { language: "fr" }]
    ) {
      const app = fixture(options);
      await app.send();
      const { amount } = createNotificationCopy(options.language);
      assert.equal(
        app.sent[0].notification.title,
        baselines[0].expected.title.replace("€12.50", amount(1250, "EUR")),
      );
      assert.equal(
        app.sent[0].notification.body,
        baselines[0].expected.body.replace(
          "Groceries",
          localizeNotificationCategory("groceries", options.language) ??
            "Groceries",
        ).replace("€180", amount(18000, "EUR")),
      );
    }
  } finally {
    notificationCatalogs.fr = saved;
  }
});

test("contact read failure stays non-blocking after save and sends no guessed-language push", async () => {
  const app = fixture({ contactError: true });
  await assert.doesNotReject(app.send());
  assert.equal(app.sent.length, 0);
  assert.equal(app.insights.length, 0);
  assert.ok(app.errors.length);
  // The saved transaction is fine; the missing push is a degraded warning
  // with no personal values in its context.
  assert.equal(app.reports.length, 1);
  assert.equal(app.reports[0].severity, "warning");
  assert.equal(app.reports[0].recovery, "degraded");
  assert.equal(app.reports[0].code, "WALLET_POCKET_NOTIFICATION_FAILED");
  // The report comes from the module's own realm.
  assert.deepEqual(JSON.parse(JSON.stringify(app.reports[0].context)), { expenseId });
});

test("an actor without active devices does not trigger preference or budget queries", async () => {
  const app = fixture({ noDevices: true });
  await app.send();
  assert.equal(app.sent.length, 0);
  assert.deepEqual(app.reads.map((read) => read.table), ["devices"]);
});

test("household events leave an unknown actor empty for recipient-language fallback", async () => {
  let block;
  const visit = (node) => {
    if (
      ts.isIfStatement(node) &&
      node.expression.getText(ast) === "householdId && requiresHouseholdSplit"
    ) block = node.getText(ast);
    ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.ok(block);
  const calls = [];
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: () => Promise.resolve({ data: null, error: null }),
  };
  const compiled = ts.transpileModule(block, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  await runInNewContext(`(async () => { ${compiled} })()`, {
    ...base,
    householdId,
    readFullName,
    requiresHouseholdSplit: true,
    isNotificationCapture: false,
    transactionType: "expense",
    expense: { id: expenseId },
    resolvedCategory: "groceries",
    description: "User description",
    isRecurring: false,
    storedSplit: null,
    notifyHouseholdTransactionMembers: (client, params) =>
      client.rpc("notify_household_members_expense", params),
    supabase: {
      from: () => query,
      rpc: (name, args) => {
        calls.push({ name, args });
        return Promise.resolve({ error: null });
      },
    },
    console: { error() {} },
  });
  assert.equal(calls[0].name, "notify_household_members_expense");
  assert.equal(calls[0].args.p_expense_data.actor_name, null);
  assert.equal(calls[0].args.p_expense_data.amount_cents, 1250);
  assert.equal(calls[0].args.p_actor_user_id, userId);
});
