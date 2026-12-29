import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import process from "node:process";
import test from "node:test";
import { supabaseKeysModule } from "./support/supabase-keys-module.mjs";
import ts from "typescript";
import {
  createNotificationTranslator,
  localizeNotificationCategory,
  notificationCatalogs,
} from "../supabase/functions/shared/notification-localization.ts";
import { createNotificationCopy } from "../supabase/functions/shared/notification-copy.ts";
import { buildLogExpenseReminderMessage } from "../supabase/functions/shared/log-expense-reminder.ts";
import { emailImportMessage } from "../supabase/functions/shared/email-import-message.ts";
import { buildRecurringReminderNotification } from "../supabase/functions/shared/recurring-reminder-notification.ts";
import * as inviteReminders from "../supabase/functions/shared/invite-reminders.ts";
import * as delivery from "../supabase/functions/shared/notification-delivery.ts";
import * as notificationMessages from "../supabase/functions/shared/notification-messages.ts";
import * as timezone from "../supabase/functions/shared/timezone.ts";
import messages from "../supabase/functions/shared/notification-translations.json" with {
  type: "json",
};
import { loadModule } from "./verify-harness.mjs";

const { exports: notificationDetails } = await loadModule(
  "shared/notification-details.ts",
  { stubs: { "shared/edge-error-alert.ts": {} } },
);

export function loadEndpoint(name, {
  client = {},
  source,
  fetch = () => {
    throw new Error("Unexpected provider request");
  },
} = {}) {
  const text = source ??
    readFileSync(
      new URL(`../supabase/functions/${name}/index.ts`, import.meta.url),
      "utf8",
    );
  const scope = {
    exports: {},
    Request,
    Response,
    URL,
    Date,
    JSON,
    console: { log() {}, warn() {}, error() {} },
    fetch,
    crypto,
    TextEncoder,
    btoa,
    atob,
    Deno: {
      env: {
        get: (key) =>
          ({
            SUPABASE_URL: "https://example.test",
            SUPABASE_SERVICE_ROLE_KEY: "service-key",
            FIREBASE_PROJECT_ID: "test-project",
            FIREBASE_SERVICE_ACCOUNT_JSON: "{}",
          })[key],
      },
    },
    require: (path) => {
      if (path.includes("@supabase")) return { createClient: () => client };
      if (path.includes("/http/server.ts")) {
        return {
          serve: (handler) => {
            scope.handler = handler;
          },
        };
      }
      if (path.endsWith("notification-messages.ts")) {
        return notificationMessages;
      }
      if (path.endsWith("notification-details.ts")) return notificationDetails;
      if (path.endsWith("/invite-reminders.ts")) return inviteReminders;
      if (path.endsWith("notification-delivery.ts")) return delivery;
      if (path.endsWith("timezone.ts")) return timezone;
      if (path.endsWith("plus-entitlement.ts")) {
        return { PRICING_URL: "https://moneko.io/pricing" };
      }
      if (path.endsWith("cors.ts")) return { getCorsHeaders: () => ({}) };
      if (path.endsWith("supabase-keys.ts")) {
        return supabaseKeysModule(scope.Deno);
      }
      if (path.endsWith("edge-error-alert.ts")) {
        return {
          reportEdgeFunctionError: () => Promise.resolve(),
          withEdgeErrorReporting: (_name, handler) => handler,
        };
      }
      return {};
    },
  };
  const expose =
    `\nglobalThis.render = typeof buildNotificationMessage === "function" ? buildNotificationMessage : createReminderNotifications;\n${
      text.includes("function getAccessToken")
        ? 'getAccessToken = () => Promise.resolve("test-token");'
        : ""
    }`;
  runInNewContext(
    ts.transpileModule(text + expose, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText,
    scope,
  );
  return scope;
}
/**
 * What a worker makes of an event, with the names this payload carries. Those
 * of a transaction come from the database: notification-messages-postgres.
 */
function loadRenderer(name) {
  const worker = loadEndpoint(name);
  return {
    render: (event_type, value, language, now) =>
      worker.render(
        {
          id: "event-id",
          household_id: value.household_id ?? null,
          event_type,
          payload: value,
        },
        {
          items: new Map(),
          space: value.household_name
            ? { name: value.household_name, isShared: true }
            : null,
          person: value.expense_data?.actor_name ?? value.actor_name ?? null,
          settlementNote: value.settlement_note ?? null,
        },
        { id: "recipient", language },
        now,
      ),
  };
}
const primary = loadRenderer("households-send-push-notification");
const queued = loadRenderer("households-process-notifications");
const nudge = loadRenderer("households-send-nudge");
// In Urdu every name and amount is marked as its own piece of text.
const unmarked = (value) =>
  JSON.parse(JSON.stringify(value).replaceAll(/[\u2068\u2069]/g, ""));
const events = [
  "expense_added",
  "expense_edited",
  "expense_deleted",
  "income_added",
  "income_edited",
  "income_acknowledged",
  "budget_warn",
  "budget_alert",
  "invite_accepted",
  "member_joined",
  "split_created",
  "member_reminded",
  "recurring_reminder",
  "log_expense_reminder",
  "pockets_month_review",
  "capture_plus_required",
  "settlement_completed",
  "split_settled",
  "invite_reminder_inviter",
  "invite_reminder_invitee",
  "unknown",
];
export const payload = {
  household_id: "00000000-0000-4000-8000-000000000001",
  household_name: "家族 {0} $&",
  actor_name: "أحمد",
  member_name: "Zoë",
  sender_name: "佐藤",
  invitee_name: "小明",
  inviter_name: "أحمد",
  invite_token: "keep+token/文",
  invite_id: "invite-id",
  expense_id: "expense-id",
  type: "expense",
  occurrence_date: "2099-01-02",
  local_date: "2099-01-01",
  variant: 3,
  financial_cycle_label: "Oct–Nov",
  currency: "EUR",
  amount_cents: 12345,
  budget_cents: 10000,
  spent_cents: 12500,
  percentage_used: 125,
  budget_name: "食費",
  amounts_before: { you_owe_cents: 12345 },
  settlement_note: "秘密 $& {0}",
  expense_data: {
    actor_name: "أحمد",
    currency: "EUR",
    amount_cents: 12345,
    category: "食費",
    source: "会社",
    note: "秘密 $& {0}",
  },
};
export const primaryCases = events.flatMap((eventType) =>
  [{}, payload, { ...payload, is_recurring: true }, {
    ...payload,
    batch_count: 3,
    recurring_count: 3,
  }, { ...payload, batch_count: 3, recurring_count: 1 }].map((
    value,
  ) => [eventType, value])
);
for (const eventType of ["expense_edited", "income_edited"]) {
  for (
    const field of [
      "amount_cents",
      "category",
      "currency",
      "date",
      "raw_text",
      "source",
    ]
  ) {
    for (const value of ["changed 文", ""]) {
      primaryCases.push([eventType, {
        ...payload,
        expense_data: {
          ...payload.expense_data,
          updated_fields: [field],
          new_note: value,
          source: value,
          new_category: value,
          new_currency: "JPY",
          new_date: "2026-10-16",
          old_amount_cents: 1200,
          new_amount_cents: 1500,
        },
      }]);
    }
  }
}
for (const tier of [1, 2, 3]) {
  primaryCases.push(["invite_reminder_invitee", {
    ...payload,
    reminder_tier: tier,
  }]);
}
for (const custom of ["秘密 $& {0}", "", "  "]) {
  primaryCases.push(["member_reminded", { ...payload, message: custom }]);
}
const recipient_split = {
  recipient_user_id: "recipient",
  share_cents: 1234,
  currency: "EUR",
};
primaryCases.push(["expense_added", { ...payload, recipient_split }], [
  "expense_added",
  {
    ...payload,
    recipient_split,
    expense_data: { ...payload.expense_data, note: "" },
  },
]);
export const queueCases = [
  ...new Set([
    ...events.filter((x) =>
      !["unknown", "capture_plus_required", "settlement_completed"].includes(x)
    ),
    "member_left",
    "member_removed",
  ]),
].flatMap((event_type) =>
  [{}, payload, { ...payload, is_recurring: true }, {
    ...payload,
    batch_count: 3,
    recurring_count: 1,
  }].map((value) => ({ event_type, payload: value }))
);
export const recurringCases = ["expense", "income"].flatMap((type) =>
  ["overdue", "upcoming"].flatMap((phase) =>
    ["2099-01-01", "2099-01-02", "2099-01-05", "invalid"].map((
      occurrence_date,
    ) => ({ ...payload, type, phase, occurrence_date }))
  )
);
const hash = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const baseline = JSON.parse(
  readFileSync(
    new URL("./notification-english-baselines.json", import.meta.url),
    "utf8",
  ),
);
for (
  const [name, cases, render] of [
    ["primary", primaryCases, (value) => primary.render(...value)],
    ["queue", queueCases, ({ event_type, payload }) =>
      queued.render(event_type, payload)],
    ["recurring", recurringCases, (value) =>
      buildRecurringReminderNotification(
        value,
        createNotificationCopy("en", { now: new Date("2099-01-01T00:00:00Z") }),
        { name: "Netflix" },
      )],
    ["nudge", ["warn", "alert"], (type) =>
      nudge.render(`budget_${type}`, payload)],
  ]
) {
  // notification-messages.test.mjs has the texts to read. These also cover
  // payloads with almost nothing in them.
  test(`${name}: English copy and routing data match the recorded baseline`, (context) => {
    const originalTimezone = process.env.TZ;
    process.env.TZ = "UTC";
    context.mock.timers.enable({
      apis: ["Date"],
      now: new Date("2026-10-16T12:00:00Z"),
    });
    try {
      assert.deepEqual(
        cases.map((value) => hash(render(value))),
        baseline[name],
      );
    } finally {
      if (originalTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = originalTimezone;
    }
  });
}

test("one notification catalog contains English plus all 14 supported languages", () => {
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
  ].sort();
  const seen = new Set();
  for (const [key, entry] of Object.entries(messages)) {
    assert.deepEqual(Object.keys(entry).sort(), languages);
    assert.ok(entry.en.trim());
    const identity = key.startsWith("notificationCategory")
      ? `category:${entry.en}`
      : entry.en;
    assert.ok(!seen.has(identity));
    seen.add(identity);
    for (const [locale, text] of Object.entries(entry)) {
      if (locale !== "en" && text.trim()) {
        assert.deepEqual(
          text.match(/\{\d+\}/g)?.sort(),
          entry.en.match(/\{\d+\}/g)?.sort(),
        );
      }
    }
  }
});

test("every language with texts can be stored, so its readers get them", async () => {
  const { exports: { normalizePreferredLanguage } } = await loadModule(
    "shared/currency-helpers.ts",
    {
      stubs: {
        "shared/edge-error-alert.ts": {},
        "https://esm.sh/@supabase/supabase-js@2.39.7": {},
      },
    },
  );
  const languages = Object.keys(Object.values(messages)[0]);
  assert.equal(languages.length, 15);
  for (const language of languages) {
    const tag = language.replace("_", "-");
    const stored = normalizePreferredLanguage(tag);
    assert.equal(stored, tag);
    assert.equal(createNotificationTranslator(stored).locale, tag);
  }
  // Hong Kong writes Traditional Chinese too; other regions share their language's texts.
  for (
    const [sent, stored] of Object.entries({
      zh_TW: "zh-TW",
      "zh-Hant-HK": "zh-TW",
      "zh-HK": "zh-TW",
      "zh-CN": "zh",
      "zh-Hans-SG": "zh",
      "zh-?": "zh",
      Chinese: "zh",
      "Traditional Chinese": "zh-TW",
      kr: "ko",
      "de-AT": "de",
      "pt-BR": "pt",
      "123": null,
    })
  ) {
    assert.equal(normalizePreferredLanguage(sent), stored, sent);
  }
});

test("blank, unsupported and damaged translations use exact English", () => {
  const saved = notificationCatalogs.fr;
  const savedTraditionalChinese = notificationCatalogs["zh-TW"];
  const savedUrdu = notificationCatalogs.ur;
  notificationCatalogs.fr = { "A change in {0}": "incorrect {1}" };
  notificationCatalogs["zh-TW"] = {};
  notificationCatalogs.ur = {};
  try {
    for (const language of [undefined, "pt-BR", "fr-CA", "zh_TW", "ur"]) {
      assert.deepEqual(
        unmarked(primary.render("member_left", payload, language)),
        unmarked(primary.render("member_left", payload)),
      );
    }
  } finally {
    notificationCatalogs.fr = saved;
    notificationCatalogs["zh-TW"] = savedTraditionalChinese;
    notificationCatalogs.ur = savedUrdu;
  }
});

test("translated copy keeps names, custom notes, money and routing data opaque", () => {
  const saved = notificationCatalogs.fr;
  notificationCatalogs.fr = {
    "A change in {0}": "Un changement dans {0}",
    "Review your {0} plan": "Consultez votre plan {0}",
    "Your invitee": "Votre invité",
    "Someone": "Quelqu’un",
    "Budget": "Budget traduit",
    "your shared Space": "votre Espace partagé",
    "A friendly reminder to keep an eye on spending in {0}.":
      "Pensez à vos dépenses dans {0}.",
  };
  try {
    assert.equal(
      primary.render("member_left", payload, "fr_CA").title,
      "Un changement dans 家族 {0} $&",
    );
    const custom = primary.render(
      "member_reminded",
      { ...payload, message: "A change in {0}" },
      "fr",
    );
    assert.equal(custom.body, "A change in {0}");
    for (const type of events) {
      assert.deepEqual(
        JSON.parse(
          JSON.stringify(primary.render(type, payload, "fr").data),
        ),
        JSON.parse(JSON.stringify(primary.render(type, payload).data)),
      );
    }
    for (const type of ["budget_warn", "budget_alert", "member_reminded"]) {
      assert.deepEqual(
        JSON.parse(
          JSON.stringify(primary.render(type, {}, "fr").data),
        ),
        JSON.parse(JSON.stringify(primary.render(type, {}).data)),
      );
    }
    const { t } = createNotificationTranslator("fr");
    assert.equal(
      t`Review your ${"$& {0}"} plan`,
      "Consultez votre plan $& {0}",
    );
  } finally {
    notificationCatalogs.fr = saved;
  }
});

function deliveryHarness(
  kind,
  {
    contactError = false,
    eventType = "member_joined",
    platform = "android",
    eventPayload = payload,
    preferredTimezone = "UTC",
  } = {},
) {
  const sent = [], reads = [], writes = [];
  const users = ["fr-user", "en-user", "zh-user"];
  const contacts = [
    {
      id: 3,
      user_id: users[0],
      preferred_language: "fr_CA",
      preferred_timezone: preferredTimezone,
    },
    {
      id: 2,
      user_id: users[0],
      preferred_language: "en",
      preferred_timezone: "UTC",
    },
    {
      id: 1,
      user_id: users[2],
      preferred_language: "zh_TW",
      preferred_timezone: "UTC",
    },
  ];
  const event = {
    id: "event-id",
    user_id: kind === "primary" ? users[0] : null,
    household_id: payload.household_id,
    event_type: eventType,
    payload: eventPayload,
    is_sent: false,
  };
  const client = {
    rpc: (name) =>
      Promise.resolve({
        // The payments of a recurring event that are still open.
        data: name !== "recurring_reminder_payments_v1" || [{
          expense_id: eventPayload.expense_id,
          occurrence_date: eventPayload.occurrence_date,
        }],
        error: null,
      }),
    from(table) {
      let action = "read", single = false, limit;
      const filters = [];
      const builder = {
        select() {
          return builder;
        },
        eq(k, v) {
          filters.push([k, [v]]);
          return builder;
        },
        in(k, v) {
          filters.push([k, v]);
          return builder;
        },
        is() {
          return builder;
        },
        or() {
          return builder;
        },
        not() {
          return builder;
        },
        gte() {
          return builder;
        },
        lte() {
          return builder;
        },
        contains() {
          return builder;
        },
        order() {
          return builder;
        },
        limit(value) {
          limit = value;
          return builder;
        },
        update(value) {
          action = "write";
          writes.push({ table, value });
          return builder;
        },
        insert(value) {
          action = "write";
          writes.push({ table, value });
          return builder;
        },
        maybeSingle() {
          single = true;
          return builder;
        },
        single() {
          single = true;
          return builder;
        },
        then(resolve, reject) {
          if (action === "write") {
            return Promise.resolve({ data: null, error: null }).then(
              resolve,
              reject,
            );
          }
          reads.push({ table, filters });
          let data = table === "notification_events"
            ? (kind === "nudge" ? [] : [event])
            : table === "household_members"
            ? users.map((user_id) => ({ user_id }))
            : table === "devices"
            ? users.map((user_id) => ({
              user_id,
              push_token: `${user_id}-token`,
              platform,
            }))
            : table === "user_contacts"
            ? contacts
            : table === "households"
            ? [{ name: payload.household_name }]
            : table === "household_settlement_events"
            ? [{ settlement_note: eventPayload.settlement_note }]
            : [];
          if (table === "devices" || table === "user_contacts") {
            for (const [key, values] of filters) {
              data = data.filter((row) => values.includes(row[key]));
            }
          }
          if (limit) data = data.slice(0, limit);
          return Promise.resolve({
            data: single ? data[0] ?? null : data,
            error: table === "user_contacts" && contactError
              ? { message: "offline" }
              : null,
          }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
  const names = {
    primary: "households-send-push-notification",
    queue: "households-process-notifications",
    nudge: "households-send-nudge",
  };
  const scope = loadEndpoint(names[kind], {
    client,
    fetch: (_url, options) => {
      sent.push(JSON.parse(options.body).message);
      return Promise.resolve(Response.json({ name: "test-message" }));
    },
  });
  return {
    sent,
    reads,
    writes,
    invoke: () =>
      scope.handler(
        new Request("https://example.test/push", {
          method: "POST",
          headers: {
            Authorization: "Bearer service-key",
            "Content-Type": "application/json",
          },
          body: JSON.stringify(
            kind === "primary"
              ? { notification_event_id: "event-id" }
              : kind === "nudge"
              ? {
                household_id: payload.household_id,
                budget_id: "budget-id",
                currency: "EUR",
                nudge_type: "warn",
                spent_cents: 12500,
                budget_cents: 10000,
                percentage_used: 125,
              }
              : {},
          ),
        }),
      ),
  };
}

for (
  const eventType of [
    "capture_plus_required",
    "settlement_completed",
    "log_expense_reminder",
    "bank_sign_in_required",
    "email_import_review_expiring",
  ]
) {
  test(`fallback delivers ${eventType} with the primary sender's localized copy and route`, async () => {
    const eventPayload = {
      ...payload,
      actor_name: "Alex",
      currency: "EUR",
      amounts_before: {
        you_owe_cents: 4200,
        you_are_owed_cents: 1200,
        net_pay_cents: 3000,
      },
      settlement_note: "ありがとう {0} $&",
      capture_source: "ios_wallet_shortcut",
      connection_id: "connection-id",
      review_id: "review-id",
      expires_at: "2099-01-01T00:00:00Z",
    };
    for (const language of ["en", ...Object.keys(notificationCatalogs)]) {
      const expected = primary.render(eventType, eventPayload, language);
      const actual = queued.render(eventType, eventPayload, language);
      assert.equal(actual.title, expected.title, language);
      assert.equal(actual.body, expected.body, language);
      assert.deepEqual(
        JSON.parse(JSON.stringify(actual.data)),
        JSON.parse(JSON.stringify(expected.data)),
        language,
      );
    }
    const harness = deliveryHarness("queue", { eventType, eventPayload });
    const result = await (await harness.invoke()).json();
    assert.equal(result.sent, 1, JSON.stringify(result));
    assert.equal(harness.sent.length, 3);
    for (
      const [user, language] of [["fr-user", "fr"], ["en-user", "en"], [
        "zh-user",
        "zh-TW",
      ]]
    ) {
      const expected = primary.render(eventType, eventPayload, language);
      const actual = harness.sent.find((message) =>
        message.token === `${user}-token`
      );
      assert.equal(actual.notification.title, expected.title);
      assert.equal(actual.notification.body, expected.body);
      assert.equal(actual.data.deep_link, expected.data.deep_link);
      assert.ok(actual.data.deep_link);
    }
    // The primary sender itself, for the one recipient it has here.
    const first = deliveryHarness("primary", { eventType, eventPayload });
    assert.equal((await first.invoke()).status, 200);
    const [{ notification, token, data: { click_action: _, ...data } }] =
      first.sent;
    const second = harness.sent.find((message) => message.token === token);
    assert.deepEqual(second.notification, notification);
    assert.deepEqual(second.data, data);
  });
}

test("an invite reminder reads the same whichever worker sends it, and different for the two sides", () => {
  const reminder = {
    ...payload,
    invited_email: "ana@example.test",
    // Never shown to the inviter, whoever put it there.
    invitee_name: "Name of the account",
  };
  for (const language of ["en", ...Object.keys(notificationCatalogs)]) {
    for (const reminder_tier of [1, 2, 3]) {
      const [inviter, invited] = [
        "invite_reminder_inviter",
        "invite_reminder_invitee",
      ].map((event_type) => {
        const value = { ...reminder, reminder_tier };
        const first = primary.render(event_type, value, language);
        const later = queued.render(event_type, value, language);
        assert.deepEqual([later.title, later.body], [first.title, first.body]);
        assert.ok(!/\d/.test(first.title + first.body.replace("{0}", "")));
        return first;
      });
      assert.ok(inviter.body.includes("ana@example.test"), language);
      assert.ok(!inviter.body.includes("Name of the account"), language);
      assert.notEqual(inviter.title, invited.title);
      assert.ok(
        (invited.title + invited.body).includes(payload.inviter_name),
        `${language} ${reminder_tier}: who invited`,
      );
      assert.ok(invited.body.includes(payload.household_name), language);
    }
  }
});

test("fallback browser pushes use data-only localized content for the service worker", async () => {
  const harness = deliveryHarness("queue", { platform: "web" });
  assert.equal((await harness.invoke()).status, 200);
  assert.equal(harness.sent.length, 3);
  for (const message of harness.sent) {
    assert.equal(message.notification, undefined);
    assert.ok(message.data.title);
    assert.ok(message.data.body);
    assert.equal(message.webpush.fcm_options, undefined);
    assert.deepEqual(message.webpush.data, message.data);
  }
});

for (const kind of ["primary", "queue"]) {
  // Kiritimati and Pago Pago are 25 hours apart: whatever the time of this run,
  // a day counted in UTC is wrong in one of them.
  test(`${kind}: a recurring reminder says "tomorrow" on the recipient's own day`, async () => {
    for (const preferredTimezone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
      const today = timezone.getLocalDate(preferredTimezone);
      const tomorrow = new Date(Date.parse(today) + 86_400_000);
      const eventPayload = {
        ...payload,
        occurrence_date: tomorrow.toISOString().slice(0, 10),
      };
      const harness = deliveryHarness(kind, {
        eventType: "recurring_reminder",
        eventPayload,
        preferredTimezone,
      });
      assert.equal((await harness.invoke()).status, 200);
      const { title, body } =
        harness.sent.find((x) => x.token === "fr-user-token").notification;
      assert.ok(`${title}\n${body}`.includes("demain"), preferredTimezone);
    }
  });
}

for (const kind of ["primary", "queue", "nudge"]) {
  test(`${kind}: actual delivery selects each recipient's current language`, async () => {
    const savedFr = notificationCatalogs.fr,
      savedZh = notificationCatalogs["zh-TW"];
    notificationCatalogs.fr = {
      "Say hello to {0} 🎉": "Dites bonjour à {0}",
      "There’s a new member in {0}.": "Du monde dans {0}",
      "{0}: {1} over budget": "{0} : {1} de trop",
      "Budget": "Budget FR",
    };
    notificationCatalogs["zh-TW"] = {
      "Say hello to {0} 🎉": "歡迎{0}",
      "{0}: {1} over budget": "{0}超支{1}",
      "Budget": "預算",
    };
    const name = "\u2068أحمد\u2069";
    try {
      const harness = deliveryHarness(kind), response = await harness.invoke();
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.success, true, JSON.stringify(result));
      const fr = harness.sent.find((x) => x.token === "fr-user-token");
      assert.ok(fr);
      if (kind === "primary") {
        assert.equal(
          fr.notification.body,
          `Du monde dans ${payload.household_name}`,
        );
        assert.equal(harness.sent.length, 1);
      } else {
        assert.equal(
          fr.notification.title,
          kind === "queue" ? `Dites bonjour à ${name}` : "Budget FR : 25\u00a0€ de trop",
        );
        assert.equal(
          harness.sent.find((x) => x.token === "en-user-token").notification
            .title,
          kind === "queue" ? `Say hello to ${name} 🎉` : "Budget: €25 over budget",
        );
        assert.equal(
          harness.sent.find((x) => x.token === "zh-user-token").notification
            .title,
          kind === "queue" ? `歡迎${name}` : "預算超支€25",
        );
      }
      assert.ok(
        harness.reads.some((x) =>
          x.table === "user_contacts" &&
          x.filters.some(([key]) => key === "user_id")
        ),
      );
    } finally {
      notificationCatalogs.fr = savedFr;
      notificationCatalogs["zh-TW"] = savedZh;
    }
  });
  test(`${kind}: preference lookup failures send no guessed-language push`, async () => {
    const harness = deliveryHarness(kind, { contactError: true }),
      response = await harness.invoke();
    const result = await response.json();
    assert.equal(harness.sent.length, 0);
    if (kind === "queue") {
      assert.equal(result.failed, 1);
      assert.ok(
        harness.writes.some((x) => x.value.processing_started_at === null),
      );
    } else assert.equal(response.status, 500);
  });
}

test("both workers localize shared log and recurring reminders without changing occurrence routing", () => {
  const saved = notificationCatalogs.fr;
  notificationCatalogs.fr = {
    "Anything to add?": "Un petit point dépenses",
    "Add any recent spending to keep your overview current.":
      "Notez un achat récent.",
    "Still to confirm: {0}": "Un petit point sur {0}",
    "Recurring payment": "ce paiement",
  };
  try {
    const log = { ...payload, kind: "lapsed", step: 1 };
    const missed = { ...payload, phase: "overdue" };
    const now = new Date("2099-01-03T12:00:00Z");
    for (const { render } of [primary, queued]) {
      assert.equal(
        render("log_expense_reminder", log, "fr").title,
        "Un petit point dépenses",
      );
      assert.equal(
        render("log_expense_reminder", log, "fr").body,
        "Notez un achat récent.",
      );
      assert.deepEqual(
        JSON.parse(
          JSON.stringify(render("log_expense_reminder", log, "fr").data),
        ),
        JSON.parse(
          JSON.stringify(render("log_expense_reminder", log, "en").data),
        ),
      );
      assert.equal(
        render("recurring_reminder", missed, "fr", now).title,
        "Un petit point sur ce paiement",
      );
      assert.deepEqual(
        render("recurring_reminder", missed, "fr", now).data,
        render("recurring_reminder", missed, "en", now).data,
      );
    }
  } finally {
    notificationCatalogs.fr = saved;
  }
});

test("invitation reminders queue distinct recipients and original payloads for delivery-time localization", async () => {
  const rows = [];
  const scope = loadEndpoint("households-process-invite-reminders", {
    client: {
      from: (table) => {
        assert.equal(table, "notification_events");
        return {
          insert: (value) => {
            rows.push(...value);
            return Promise.resolve({ error: null });
          },
        };
      },
    },
  });
  const invite = {
    id: "invite-id",
    household_id: payload.household_id,
    household_name: payload.household_name,
    inviter_id: "fr-user",
    inviter_name: "أحمد",
    inviter_email: null,
    token: "opaque+token/文",
    invited_email: "person@example.test",
    personal_message: "秘密 {0}",
    expires_at: "2099-01-01",
    reminder_tier: 3,
  };
  await scope.render(invite, [
    { id: "zh-user", unsubscribed_from_newsletter: true },
  ]);
  assert.deepEqual(rows.map((x) => x.user_id), ["fr-user", "zh-user"]);
  assert.equal(rows[1].payload.personal_message, invite.personal_message);
  assert.equal(rows[1].payload.invite_token, invite.token);
  assert.equal(rows[1].payload.reminder_tier, 3);
  assert.ok(
    rows.every((x) =>
      !("preferred_language" in x.payload) && !("title" in x.payload) &&
      !("body" in x.payload)
    ),
  );
});

test("every authored translation lookup in these notification builders exists in the single catalog", () => {
  const english = new Set(Object.values(messages).map((entry) => entry.en));
  const used = new Set();
  for (
    const file of [
      "notification-messages.ts",
      "notification-special-messages.ts",
      "recurring-reminder-notification.ts",
      "log-expense-reminder.ts",
      "email-import-message.ts",
      "file-import-message.ts",
      "wallet-pocket-notification.ts",
      "actor-transaction-notification.ts",
      "../verify-telegram-binding/index.ts",
    ]
  ) {
    const source = readFileSync(
      new URL(`../supabase/functions/shared/${file}`, import.meta.url),
      "utf8",
    );
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const before = used.size;
    const visit = (node) => {
      const value =
        ts.isCallExpression(node) &&
          ["t", "copy.t"].includes(node.expression.getText(ast))
          ? node.arguments[0]
          : ts.isTaggedTemplateExpression(node) && node.tag.getText(ast) === "t"
          ? node.template
          : undefined;
      // A text that is only known when it is sent, an import's reason, has its
      // own test in notification-messages.test.mjs.
      if (value && !ts.isIdentifier(value)) {
        const key = ts.isTemplateExpression(value)
          ? value.head.text +
            value.templateSpans.map((part, index) =>
              `{${index}}${part.literal.text}`
            ).join("")
          : value.text;
        const text = key.trim().replace(/\s+/g, " ");
        assert.ok(english.has(text), `${file}: ${key}`);
        used.add(text);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    assert.ok(used.size > before, `${file} has no texts of its own`);
  }
  // Nothing is translated 14 times for nobody.
  assert.deepEqual(
    Object.entries(messages).filter(([key, { en }]) =>
      !used.has(en) && !key.startsWith("notificationCategory") &&
      !key.startsWith("fileImportReason")
    ).map(([, { en }]) => en),
    [],
  );
});

test("queued recipients share one rendering clock for due-day copy", () => {
  const now = new Date("2099-01-01T00:00:00Z");
  const event = [
    "recurring_reminder",
    { ...payload, occurrence_date: "2099-01-02" },
  ];
  const english = queued.render(...event, "en", now),
    french = queued.render(...event, "fr", now);
  assert.ok(english.title.includes("tomorrow"));
  assert.ok(french.title.includes("demain"));
  assert.deepEqual(
    JSON.parse(JSON.stringify(french.data)),
    JSON.parse(JSON.stringify(english.data)),
  );
});

// Its own words per step, so nobody reads the same reminder twice.
const logReminders = {
  lapsed: [
    [
      "Anything to add?",
      "Add any recent spending to keep your overview current.",
    ],
    [
      "Ready for a quick update?",
      "Start with your latest expense and update the rest whenever you’re ready.",
    ],
    [
      "Pick up where you left off",
      "Add your latest expense whenever you’re ready. We won’t remind you again until you do.",
    ],
  ],
  first: [
    [
      "Start with one expense",
      "Add something you bought recently. A few words are enough.",
    ],
    [
      "Want to give it a try?",
      "Add one expense to see where your money goes. We won’t remind you again until you do.",
    ],
  ],
};

test("every step of the reminder to log has its real translation in every language, and repeats nothing the person logged", () => {
  const entries = new Map(
    Object.values(messages).map((entry) => [entry.en, entry]),
  );
  for (const [kind, steps] of Object.entries(logReminders)) {
    for (const [index, english] of steps.entries()) {
      const reminder = {
        ...payload,
        kind,
        step: index + 1,
        // What the previous version of the job still puts into its events.
        last_amount_cents: 12345,
        last_currency: "EUR",
        last_source: "会社",
        last_raw_text: "秘密",
      };
      for (const language of Object.keys(entries.get(english[0]))) {
        const { title, body, data } = buildLogExpenseReminderMessage(
          reminder,
          language,
        );
        assert.deepEqual(
          [title, body],
          english.map((text) => entries.get(text)[language]),
          `${kind} ${index + 1} ${language}`,
        );
        assert.deepEqual(data, { deep_link: "moneko://expenses/log" });
      }
    }
  }
});

test("the push after an email import counts without plural forms, in every language", () => {
  const cases = [
    [
      { savedCount: 1 },
      "Email import completed",
      "Transactions added: 1.",
    ],
    [
      { savedCount: 0 },
      "Email import completed",
      "Everything was already in Moneko, so nothing was added twice.",
    ],
    [
      { savedCount: 4, isIncomplete: true },
      "Email import completed",
      "Transactions added: 4. The email from Moneko lists what was not imported.",
    ],
    [
      { savedCount: 0, isIncomplete: true },
      "Email import completed",
      "Transactions added: 0. The email from Moneko lists what was not imported.",
    ],
    [
      { savedCount: 0, reviewCount: 1 },
      "Action needed: review your import",
      "Transactions waiting for your review: 1.",
    ],
    [
      { savedCount: 12, reviewCount: 3 },
      "Action needed: review your import",
      "Transactions added: 12. Waiting for your review: 3.",
    ],
  ];
  for (const [counts, title, body] of cases) {
    assert.deepEqual(emailImportMessage(counts), { title, body });
    for (const language of Object.keys(notificationCatalogs)) {
      const translated = emailImportMessage(counts, language);
      assert.notEqual(translated.title, title, language);
      assert.notEqual(translated.body, body, language);
      assert.deepEqual(
        translated.body.match(/\d+/g),
        body.match(/\d+/g),
        language,
      );
    }
  }
});

test("category edits, acknowledgements and recurring reminders display mobile labels while routing stays canonical", () => {
  for (const language of ["fr", "ja", "ur", "zh_TW"]) {
    const label = localizeNotificationCategory("groceries", language);
    assert.ok(label);
    const value = {
      ...payload,
      category: "groceries",
      expense_data: {
        ...payload.expense_data,
        category: "groceries",
        new_category: "groceries",
        updated_fields: ["category"],
      },
    };
    for (
      const type of ["expense_edited", "income_edited", "income_acknowledged"]
    ) {
      const english = primary.render(type, value, "en");
      const localized = primary.render(type, value, language);
      assert.ok(localized.body.includes(label), `${type}/${language}`);
      assert.deepEqual(localized.data, english.data);
    }
    const acknowledged = queued.render("income_acknowledged", value, language);
    assert.ok(acknowledged.body.includes(label));
    const recurring = queued.render("recurring_reminder", value, language);
    assert.ok(recurring.title.includes(label));
    assert.deepEqual(
      recurring.data,
      queued.render("recurring_reminder", value, "en").data,
    );
  }
});

test("amounts use the currency's own decimals: ¥1,500, not ¥1,500.00 (B-52)", () => {
  const yen = (cents) => ({
    ...payload,
    currency: "JPY",
    amount_cents: cents,
    total_amount_cents: 300_000,
    budget_cents: 100_000,
    spent_cents: 150_000,
    amounts_before: { you_owe_cents: cents },
    expense_data: {
      ...payload.expense_data,
      currency: "JPY",
      amount_cents: cents,
      updated_fields: ["amount_cents"],
      old_amount_cents: 120_000,
      new_amount_cents: cents,
    },
  });
  const body = (type, value = yen(150_000)) => primary.render(type, value).body;
  assert.match(body("expense_added"), /¥1,500\.$/);
  assert.match(body("expense_deleted"), /^¥1,500 /);
  assert.match(body("income_added"), /¥1,500\.$/);
  assert.match(body("income_acknowledged"), /¥1,500 /);
  assert.match(body("split_created"), /¥1,500 of ¥3,000\.$/);
  assert.match(primary.render("split_settled", yen(150_000)).title, / ¥1,500 /);
  assert.match(body("expense_edited"), /¥1,500 instead of ¥1,200\.$/);
  assert.match(body("income_edited"), /¥1,500 instead of ¥1,200\.$/);
  assert.match(body("budget_warn"), /^¥1,500 of ¥1,000 /);
  assert.match(primary.render("budget_alert", yen(1)).title, /¥500 over/);
  assert.match(queued.render("income_acknowledged", yen(150_000)).body, /¥1,500 /);
  const reminder = buildRecurringReminderNotification(
    { ...yen(150_000), type: "expense" },
    createNotificationCopy("en"),
  );
  assert.match(reminder.body, /¥1,500 /);
  // Half of a split can be a fraction of a yen: shown as the apps show it.
  assert.match(body("split_created", yen(5_050)), /¥50\.50 /);
  assert.match(
    body("split_created", { ...payload, total_amount_cents: 24690 }),
    /€123\.45 /,
  );
});
