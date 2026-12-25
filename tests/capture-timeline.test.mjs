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
  // In a Space the wallet's own membership check and the one before the
  // insert are added.
  assert.deepEqual(
    await chain("applePay", { householdId: HOUSEHOLD, isPortfolio: true }),
    { saved: 10, answered: 11 },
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
