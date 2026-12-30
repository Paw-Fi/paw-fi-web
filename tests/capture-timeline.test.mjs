// What a phone waits for when it reports a payment: the real capture functions
// on a simulated clock (tests/capture-timeline-harness.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  captureTimeline,
  HOUSEHOLD,
  MERCHANT,
  USER,
} from "./capture-timeline-harness.mjs";

const plain = (value) => JSON.parse(JSON.stringify(value));
const at = (run, name) => run.events.find((event) => event.name === name)?.at;
const identityOf = ({ merchant, merchant_id, merchant_structured_name, user_overrides }) =>
  plain({ merchant, merchant_id, merchant_structured_name, user_overrides });

test("a payment is saved and answered after few database calls in a row", async () => {
  // Only database calls take time here, one second each: the time is the
  // number of calls that wait for each other.
  const chain = async (kind, options = {}) => {
    const app = await captureTimeline({ db: 1000, ...options });
    const run = await app[kind]();
    assert.equal(run.status, 200, run.logText());
    assert.deepEqual(run.unscripted, []);
    return { saved: run.ms.saved / 1000, answered: run.ms.answered / 1000 };
  };
  // Apple Pay: sign-in, the checks together, two claims, the categories, the
  // rule, the remembered category, the insert, the acknowledgement.
  assert.deepEqual(await chain("applePay"), { saved: 8, answered: 9 });
  // A bank notification: sign-in, the context, its claim and two checkpoints,
  // then the save with a category that is known; its own result comes last.
  assert.deepEqual(await chain("notification"), { saved: 11, answered: 13 });
  // In a Space the membership is checked once more before the insert.
  assert.deepEqual(
    await chain("applePay", { householdId: HOUSEHOLD, isPortfolio: true }),
    { saved: 9, answered: 10 },
  );
});

test("the push about a saved payment waits for few database calls in a row", async () => {
  const waits = async (options = {}) => {
    const app = await captureTimeline({ db: 1000, ...options });
    const run = await app.applePay();
    assert.equal(run.pushes.length, 1, run.logText());
    return {
      waits: (run.ms.pushed - run.ms.saved) / 1000,
      body: run.pushes[0].notification.body,
    };
  };
  // The phones, the financial cycle, the budget, its Pockets, their month.
  const { waits: personal, body } = await waits();
  assert.equal(personal, 5);
  assert.equal(
    body,
    "💸 €12.50 -> your personal space\n🏷️ Groceries\n🪙 €487.50 left for Food this month",
  );
  // A Space's name is read beside them.
  const space = await waits({ householdId: HOUSEHOLD, isPortfolio: true });
  assert.equal(space.waits, 5);
  assert.match(space.body, /^💸 €12\.50 -> Family\n/);
});

test("the phone is told once about a saved expense, not about an income or when the caller wants no push", async () => {
  const income = { transaction: { type: "income", merchantName: "Albert", amount: 12.5, currency: "EUR", date: "2026-10-21" } };
  for (const scope of [{}, { householdId: HOUSEHOLD, isPortfolio: true }]) {
    for (const [body, pushes] of [[{}, 1], [income, 0], [{ suppressNotification: true }, 0]]) {
      const run = await (await captureTimeline(scope)).applePay(body);
      assert.equal(run.status, 200, run.logText());
      assert.equal(run.expense.type ?? "expense", body.transaction?.type ?? "expense");
      assert.equal(run.pushes.length, pushes, JSON.stringify({ scope, body }));
    }
  }
});

test("the people in the split stored with a payment hear about it, even when it is deleted at once", async () => {
  const [ben, cat] = ["88888888-8888-4888-8888-888888888888", "99999999-9999-4999-8999-999999999999"];
  const ok = (data) => ({ data, error: null });
  const told = async (config) => {
    const people = [];
    const app = await captureTimeline({
      db: 10,
      householdId: HOUSEHOLD,
      intercept: ({ name, args, value, single }) => {
        switch (name) {
          case "household_members": {
            const members = [USER, ben, cat].map((user_id) => ({ id: user_id, user_id, role: "member", household_id: HOUSEHOLD }));
            return ok(single ? members[0] : members);
          }
          case "households":
            return ok({ id: HOUSEHOLD, name: "Family", is_portfolio: false, ai_use_default_split: config !== undefined, ai_default_split_config: config });
          case "households_create_transaction_with_split_v1":
            return ok({ expense: args.p_expense });
          case "expense_split_groups":
            return ok([]);
          case "notification_events":
            people.push(...value.map((row) => row.user_id));
            return ok(null);
        }
      },
    });
    const run = await app.applePay();
    assert.equal(run.status, 200, run.logText());
    assert.ok(!run.requests.some(({ name }) => name === "expense_split_groups"));
    return people;
  };
  const twoOfThree = {
    splitType: "percentage",
    memberSplits: [[USER, 50], [ben, 50], [cat, 0]].map(([userId, percentage]) => ({ userId, percentage })),
  };
  assert.deepEqual(await told(twoOfThree), [ben]);
  assert.deepEqual(await told(null), [ben, cat], "split between all");
  assert.deepEqual(await told(undefined), [ben, cat], "not split");
});

test("a slow merchant lookup holds up neither the save, the answer nor the push", async () => {
  const app = await captureTimeline({
    db: 10,
    http: 10,
    models: { category: 200, merchantSource: 2500, merchantChoice: 1000 },
  });
  const run = await app.applePay();
  assert.equal(run.status, 200, run.logText());
  assert.ok(run.ms.answered < 500, `answered after ${run.ms.answered} ms`);
  assert.ok(run.ms.pushed < 500, `pushed after ${run.ms.pushed} ms`);
  assert.equal(run.pushes.length, 1);
  // Saved like a payment whose merchant is not known, so that nothing else
  // assigns one meanwhile ...
  assert.deepEqual(identityOf(run.expense), {
    merchant: "Albert",
    merchant_id: null,
    merchant_structured_name: null,
    user_overrides: { merchant_auto_resolution_blocked: true },
  });
  // ... and completed afterwards, only while it is as it was saved.
  assert.equal(run.patches.length, 1);
  const [{ value, filters }] = plain(run.patches);
  assert.ok(Date.parse(value.updated_at));
  assert.deepEqual(
    { ...value, updated_at: null },
    { merchant_id: MERCHANT, merchant_structured_name: "Albert", updated_at: null },
  );
  assert.deepEqual(filters, [
    ["eq", "id", run.expense.id],
    ["eq", "user_id", USER],
    ["eq", "merchant", "Albert"],
    ["eq", "user_overrides->>merchant_auto_resolution_blocked", "true"],
    ["is", "merchant_id", null],
    ["is", "deleted_at", null],
  ]);
  assert.ok(at(run, "update expenses") > run.ms.answered);
});

test("a merchant known before the category is saved with the payment", async () => {
  const app = await captureTimeline({ db: 10, http: 10, models: { category: 1000 } });
  const run = await app.applePay();
  assert.equal(run.status, 200, run.logText());
  assert.deepEqual(identityOf(run.expense), {
    merchant: "Albert",
    merchant_id: MERCHANT,
    merchant_structured_name: "Albert",
  });
  assert.deepEqual(run.patches, []);
});

test("a merchant that is not confirmed, or whose late identity cannot be stored, leaves the saved payment as it is", async () => {
  const models = { merchantSource: 1000 };
  const declined = await (await captureTimeline({ db: 10, models, merchantApproved: false })).applePay();
  assert.equal(declined.status, 200, declined.logText());
  assert.deepEqual(declined.expense.user_overrides, { merchant_auto_resolution_blocked: true });
  assert.deepEqual(declined.patches, []);

  const failing = await (
    await captureTimeline({
      db: 10,
      models,
      intercept: ({ name, operation }) =>
        name === "expenses" && operation === "update"
          ? { data: null, error: { code: "57014", message: "canceling statement" } }
          : undefined,
    })
  ).applePay();
  assert.equal(failing.status, 200);
  assert.equal(failing.body.success, true);
  assert.equal(failing.pushes.length, 1);
  assert.match(failing.logText(), /merchant identity not stored/);
});

test("a runtime that cannot work on after its answer finishes everything before it", async () => {
  const models = { merchantSource: 1000 };
  const [beside, before] = await Promise.all(
    [true, false].map((background) => captureTimeline({ db: 10, http: 10, models, background })),
  );
  const later = await beside.applePay();
  const first = await before.applePay();
  assert.ok(later.backgroundTasks > 0);
  assert.equal(first.backgroundTasks, 0);
  assert.ok(at(first, "update expenses") < first.ms.answered);
  assert.ok(first.ms.pushed < first.ms.answered);
  // The same payment, push and merchant either way.
  const outcome = (run) => {
    const push = plain(run.pushes);
    return {
      status: run.status,
      row: { ...plain(run.expense), id: null, created_at: null },
      patch: { ...plain(run.patches)[0].value, updated_at: null },
      title: push[0].notification.title,
      body: push[0].notification.body,
      pushes: push.length,
    };
  };
  assert.deepEqual(outcome(later), outcome(first));
});

test("the classifier saves in the same process exactly as over the network", async () => {
  const eventClaim = (status, extra = {}) => ({ name }) =>
    name === "claim_wallet_capture_event_v3"
      ? { data: { status, ...extra }, error: null }
      : undefined;
  const scenarios = {
    "it is saved": () => undefined,
    "the payment is stored already": () =>
      eventClaim("duplicate", {
        expenseId: "stored", amountCents: 1250, currency: "EUR", category: "groceries",
      }),
    "another report of it is being saved": () => eventClaim("processing"),
    "the insert fails": () => ({ name, operation }) =>
      name === "expenses" && operation === "insert"
        ? { data: null, error: { code: "XX000", message: "boom" } }
        : undefined,
    "the wallet moved to another person meanwhile": () => {
      let reads = 0;
      return ({ name }) =>
        name === "accounts" && ++reads > 2
          ? { data: { user_id: MERCHANT, household_id: null, currency: "EUR" }, error: null }
          : undefined;
    },
  };
  // Ids and times differ from run to run, and a report's stack (and with it
  // its fingerprint) names the frames it passed.
  const outcome = (run) => {
    const inserted = run.requests.find(
      ({ name, operation }) => name === "expenses" && operation === "insert",
    )?.value.id;
    const text = JSON.stringify({
      status: run.status,
      body: run.body,
      row: run.expense,
      // What was written, in every table and by both functions.
      writes: run.requests
        .filter(({ kind, operation }) => kind === "rpc" || !["select", "auth"].includes(operation))
        .map(({ name, operation, value, args }) => ({
          name,
          operation,
          value,
          args: args?.p_stack ? { ...args, p_stack: null, p_fingerprint: null } : args,
        }))
        .sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1),
      push: run.pushes.map(({ notification }) => notification),
    });
    return JSON.parse(
      text
        .replaceAll(inserted ?? "no-row", "<row>")
        .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>"),
    );
  };
  const seen = new Set();
  for (const [name, intercept] of Object.entries(scenarios)) {
    const run = async (overNetwork) =>
      (await captureTimeline({
        db: 10, http: 10, saveRequest: 500, overNetwork, intercept: intercept(),
      })).notification();
    const network = await run(true);
    const direct = await run(false);
    assert.ok(network.events.some((event) => event.name === "request save-wallet-transaction"), name);
    assert.ok(!direct.events.some((event) => event.name.startsWith("request ")), name);
    assert.deepEqual(outcome(direct), outcome(network), name);
    assert.ok(network.ms.answered - direct.ms.answered >= 500, name);
    seen.add(`${direct.status} ${direct.body.code ?? (direct.body.duplicate ? "duplicate" : "saved")}`);
  }
  assert.deepEqual([...seen], [
    "200 saved", "200 duplicate", "409 REQUEST_IN_PROGRESS", "500 SERVER_ERROR",
    "400 VALIDATION_ERROR",
  ]);
});
