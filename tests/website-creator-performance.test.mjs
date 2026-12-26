// The creators' performance page asked for four lists it never showed and sent
// requests one after the other that do not need each other's answer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const day = (daysAgo) =>
  new Date(NOW - daysAgo * DAY).toISOString().split("T")[0];
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Runs one hook and returns what it shows; `answers` by table or function. */
function run(file, name, answers) {
  const requests = [];
  const request = (target) => {
    const calls = [];
    const chain = new Proxy(
      {},
      {
        get: (_target, method) =>
          method === "then"
            ? (done) => {
                requests.push([target, ...calls].join(" "));
                return settle().then(() => done(answers[target]));
              }
            : (...args) => {
                calls.push(`${method}:${args[0]}`);
                return chain;
              },
      },
    );
    return chain;
  };
  let shown;
  const modules = {
    react: {
      useState: (initial) => {
        shown = initial;
        return [initial, (value) => (shown = value)];
      },
      useEffect: (effect) => void effect(),
    },
    "@/lib/supabase": { supabase: { from: request, rpc: request } },
  };
  const { outputText } = ts.transpileModule(
    readFileSync(new URL(`../src/hooks/${file}.ts`, import.meta.url), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  );
  const exports = {};
  runInNewContext(outputText, { exports, Date, require: (id) => modules[id] });
  exports[name]();
  return {
    requests,
    async shown() {
      for (let round = 0; round < 6; round++) await settle();
      return JSON.parse(JSON.stringify(shown));
    },
  };
}

test("the number of users needs one request", async () => {
  const page = run("use-user-count", "useUserCount", {
    users: { count: 9455, error: null },
  });
  assert.deepEqual(await page.shown(), { currentValue: 9455 });
  assert.equal(page.requests.length, 1);
});

test("sign-ups per day need one request", async () => {
  const at = (daysAgo) => ({
    created_at: new Date(NOW - daysAgo * DAY).toISOString(),
  });
  const page = run("use-daily-signups", "useDailySignups", {
    users: { data: [at(29), at(3), at(3), at(0)], error: null },
  });
  const { dailyData } = await page.shown();
  assert.equal(dailyData.length, 30);
  assert.deepEqual(
    dailyData.filter(({ count }) => count),
    [
      { date: day(29), count: 1 },
      { date: day(3), count: 2 },
      { date: day(0), count: 1 },
    ],
  );
  assert.equal(page.requests.length, 1);
});

test("messages per day need one request", async () => {
  const at = (daysAgo, channel) => ({
    timestamp: new Date(NOW - daysAgo * DAY).toISOString(),
    chat_sessions: { channel },
  });
  const page = run("use-message-analytics", "useMessageAnalytics", {
    chat_messages: {
      data: [
        at(5, "whatsapp"),
        at(5, "telegram"),
        at(5, "telegram"),
        at(0, "x"),
      ],
      error: null,
    },
  });
  const { dailyData } = await page.shown();
  assert.equal(dailyData.length, 30);
  assert.deepEqual(
    dailyData.filter(({ whatsapp, telegram }) => whatsapp || telegram),
    [{ date: day(5), whatsapp: 1, telegram: 2 }],
  );
  assert.equal(page.requests.length, 1);
});

test("subscriptions and their trend are asked for together", async () => {
  const plan = {
    plan_type: "plus",
    billing_interval: "monthly",
    provider: "stripe",
    status: "active",
    count: 7,
    trial_to_active_count: 3,
  };
  const trend = { metric_date: day(2), metric: "cancelled", count: 4 };
  const refused = { data: null, error: { message: "refused" } };
  const open = (analytics, trends) =>
    run("use-subscription-analytics", "useSubscriptionAnalytics", {
      get_creator_subscription_analytics: analytics,
      get_creator_subscription_daily_trends: trends,
    });

  const page = open({ data: [plan] }, { data: [trend] });
  await Promise.resolve();
  assert.equal(page.requests.length, 2);
  const all = await page.shown();
  assert.equal(all.monthlyActive.currentValue, 7);
  assert.deepEqual(all.monthlyActive.providers, { stripe: 7, apple: 0 });
  assert.equal(all.trialToActive.currentValue, 3);
  assert.deepEqual(
    all.totalCancelled.trend.filter(({ value }) => value),
    [{ date: day(2), value: 4 }],
  );

  // Without the trend the numbers still show, without the numbers nothing does.
  const noTrend = await open({ data: [plan] }, refused).shown();
  assert.equal(noTrend.monthlyActive.currentValue, 7);
  assert.deepEqual(noTrend.monthlyActive.trend, []);
  const nothing = await open(refused, { data: [trend] }).shown();
  assert.equal(nothing.monthlyActive.currentValue, 0);
  assert.deepEqual(nothing.totalCancelled.trend, []);
});
