// Verification workstream: with the category resolver on, a wallet capture
// survives every failure of the resolver's own lookups, and never costs more
// model calls than with the resolver off.
//
// The real save-wallet-transaction handler and every shared module run from
// source (see verify-harness.mjs). A lookup "fails" at the level of one
// database round trip: it answers with an error, makes the awaited query
// reject, answers with data of the wrong shape, or never answers.
//
// A test marked `todo` asserts the behaviour the brief asks for and fails
// today: it documents a finding this workstream reports and does not fix.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mock, test } from "node:test";
import {
  describeTrip,
  loadModule,
  RejectRoundTrip,
  scriptedSupabase,
  SUPABASE_JS,
} from "./verify-harness.mjs";
import { HOUSEHOLD, USER, walletCapture } from "./verify-wallet-capture.mjs";

const LOOKUPS = {
  preference: "user_classification_preferences",
  evidence: "match_user_category_choices",
  flag: "is_feature_enabled",
};
const never = () => new Promise(() => {});

/** Every way one round trip can go wrong, short of never answering. */
const FAILURES = {
  "answers with an error": () => ({
    data: null,
    error: { code: "57014", message: "canceling statement due to statement timeout" },
  }),
  "answers with an error that has no code": () => ({ data: null, error: { message: "bad gateway" } }),
  "answers that the object does not exist": () => ({
    data: null,
    error: { code: "PGRST202", message: "Could not find the function in the schema cache" },
  }),
  "fails on the network": () => {
    throw new TypeError("fetch failed");
  },
  "makes the awaited query reject": () => {
    throw new RejectRoundTrip("client threw");
  },
  "answers with nothing at all": () => Promise.resolve(undefined),
  "answers with null": () => Promise.resolve(null),
  "answers with a string": () => ({ data: "coffee & tea", error: null }),
  "answers with an object instead of rows": () => ({
    data: { category_name: "coffee & tea", anchor_kind: "merchant", anchor_key: "佐藤商店" },
    error: null,
  }),
  "answers with a number": () => ({ data: 1, error: null }),
  "answers with rows of the wrong shape": () => ({
    data: [null, 7, "coffee & tea", [], { category_name: 5 }, { anchor_kind: "merchant" }, { category_name: "not a category of this user", anchor_kind: "merchant", anchor_key: "佐藤商店", merchant: {}, amount_cents: "12" }],
    error: null,
  }),
};

const preference = (fields = {}) => ({
  id: "preference-1",
  user_id: USER,
  household_id: null,
  transaction_type: "expense",
  anchor_kind: "merchant",
  anchor_key: "佐藤商店",
  merchant_id: null,
  category_name: "coffee & tea",
  updated_at: "2026-12-01T00:00:00Z",
  ...fields,
});
const pastChoice = {
  user_id: USER,
  household_id: null,
  transaction_type: "expense",
  category_name: "restaurants",
  merchant: "佐藤商店",
  raw_text: "ランチ",
  amount_cents: 1500,
  currency: "MYR",
  date: "2026-09-01",
  signal: 2,
};
const rule = (from, to) => ({
  user_id: USER,
  transaction_type: "expense",
  from_category_name: from,
  to_category_name: to,
  use_count: 1,
  held: false,
});
const remembered = (category) => ({
  user_id: USER,
  transaction_type: "expense",
  // save-wallet-transaction remembers by "merchant – note".
  match_key: "佐藤商店 牛乳と卵",
  category_name: category,
  is_user_confirmed: true,
});

/** With history beside the transaction the model answers differently. */
const model = (body) =>
  body.transactions.map((item) =>
    item.type === "income" ? "salary" : item.pastChoices?.length ? "restaurants" : "groceries",
  );
const requestSha = (call) =>
  createHash("sha256").update(JSON.stringify([call.config, call.request])).digest("hex").slice(0, 16);
/** The request of (f) in verify-switches-off.test.mjs: no history, as in production. */
const NO_HISTORY_REQUEST_SHA = "09c03d236e7f9b02";

/** What the user has learned and set up, in four different states. */
const WORLDS = {
  "nothing learned": {},
  "a remembered description": { remembered: [remembered("car repairs")] },
  "a rule for the model's answer": { remaps: [rule("groceries", "snacks"), rule("restaurants", "bars & drinks")] },
  "a rule and a remembered description": {
    remaps: [rule("groceries", "snacks")],
    remembered: [remembered("car repairs")],
  },
};

async function capture(options, send = (f) => f.capture()) {
  const f = await walletCapture({ model, ...options });
  const result = await send(f);
  return { f, result, category: f.inserts[0]?.category ?? null };
}
const on = { env: { CATEGORY_RESOLVER_MODE: "on" } };
const flagged = { env: { CATEGORY_RESOLVER_MODE: "flag" }, flag: () => true };
const failing = (lookup, fail) => (request) => (request.name === LOOKUPS[lookup] ? fail() : undefined);
const degraded = (f) =>
  f.logs
    .filter((entry) => entry.text.includes("[category-resolver] lookup degraded"))
    .map((entry) => entry.args[1].lookup);

// ── The lookups do something when they work ─────────────────────────────────

test("when healthy, each lookup changes the outcome (so its failure below is observable)", async () => {
  for (const [name, world] of Object.entries(WORLDS)) {
    // A learned preference decides, before everything else.
    const preferred = await capture({ ...on, ...world, preferences: [preference()] });
    assert.equal(preferred.category, "coffee & tea", name);
    assert.equal(preferred.f.categoryModelCalls().length, 0, name);
    // Matching past choices reach the model.
    const informed = await capture({ ...on, ...world, choices: [pastChoice] });
    if (!world.remembered) {
      assert.equal(informed.f.categoryModelCalls().length, 1);
      assert.equal(informed.f.categoryModelCalls()[0].body.transactions[0].pastChoices.length, 1, name);
      assert.equal(informed.category, world.remaps ? "bars & drinks" : "restaurants", name);
    }
    // The flag switches the resolver on for this user.
    const byFlag = await capture({ ...flagged, ...world, preferences: [preference()] });
    assert.equal(byFlag.category, "coffee & tea", name);
  }
});

// ── Failures that answer ────────────────────────────────────────────────────

test("preference lookup fails: the capture saves the category of the remaining tiers", async (t) => {
  let checked = 0;
  for (const [name, world] of Object.entries(WORLDS)) {
    // The remaining tiers: the same user with no learned preference.
    const expected = await capture({ ...on, ...world });
    assert.equal(expected.result.status, 200);
    for (const [mode, fail] of Object.entries(FAILURES)) {
      const label = `${name}; preference lookup ${mode}`;
      const actual = await capture({
        ...on,
        ...world,
        preferences: [preference()],
        intercept: failing("preference", fail),
      });
      assert.equal(actual.result.status, 200, `${label}: ${JSON.stringify(actual.result.body)}`);
      assert.equal(actual.category, expected.category, label);
      assert.equal(actual.result.body.meta.resolvedCategory, expected.category, label);
      assert.ok(actual.f.categoryModelCalls().length <= expected.f.categoryModelCalls().length, label);
      assert.deepEqual(actual.f.unscripted, [], label);
      checked++;
    }
  }
  t.diagnostic(`${checked} captures`);
});

test("evidence lookup fails: the model is asked exactly as without history, and its answer is saved", async (t) => {
  let checked = 0;
  for (const [name, world] of Object.entries(WORLDS)) {
    const expected = await capture({ ...on, ...world });
    for (const [mode, fail] of Object.entries(FAILURES)) {
      const label = `${name}; evidence lookup ${mode}`;
      const actual = await capture({
        ...on,
        ...world,
        choices: [pastChoice],
        intercept: failing("evidence", fail),
      });
      assert.equal(actual.result.status, 200, `${label}: ${JSON.stringify(actual.result.body)}`);
      assert.equal(actual.category, expected.category, label);
      const calls = actual.f.categoryModelCalls();
      assert.equal(calls.length, expected.f.categoryModelCalls().length, label);
      // No half-read history reaches the model: the request is production's.
      for (const call of calls) assert.equal(requestSha(call), NO_HISTORY_REQUEST_SHA, label);
      checked++;
    }
  }
  t.diagnostic(`${checked} captures`);
});

test("feature-flag lookup fails: the capture is exactly the resolver-off capture", async (t) => {
  let checked = 0;
  for (const [name, world] of Object.entries(WORLDS)) {
    const data = { ...world, preferences: [preference()], choices: [pastChoice] };
    // The remaining tiers here are today's path.
    const off = await capture(data);
    assert.equal(off.result.status, 200);
    const anything = {
      ...FAILURES,
      // Only the boolean true switches the resolver on.
      "answers with the string true": () => ({ data: "true", error: null }),
      "answers with a row": () => ({ data: [{ is_feature_enabled: true }], error: null }),
      "answers false": () => ({ data: false, error: null }),
    };
    for (const [mode, fail] of Object.entries(anything)) {
      const label = `${name}; flag lookup ${mode}`;
      const actual = await capture({
        ...data,
        env: { CATEGORY_RESOLVER_MODE: "flag" },
        intercept: failing("flag", fail),
      });
      assert.equal(actual.result.status, 200, `${label}: ${JSON.stringify(actual.result.body)}`);
      assert.equal(actual.category, off.category, label);
      // Same reads as with the resolver off, plus the one flag lookup.
      assert.deepEqual(
        actual.f.categoryTrips().filter((trip) => trip !== "rpc is_feature_enabled"),
        off.f.categoryTrips(),
        label,
      );
      assert.equal(actual.f.categoryModelCalls().length, off.f.categoryModelCalls().length, label);
      assert.equal(requestSha(actual.f.categoryModelCalls()[0]), NO_HISTORY_REQUEST_SHA, label);
      checked++;
    }
  }
  t.diagnostic(`${checked} captures`);
});

test("every new lookup failing at once still saves, and each failure is logged by code only", async () => {
  const expected = await capture({ ...WORLDS["a rule for the model's answer"] });
  for (const [mode, fail] of Object.entries(FAILURES)) {
    const actual = await capture({
      ...WORLDS["a rule for the model's answer"],
      env: { CATEGORY_RESOLVER_MODE: "on" },
      preferences: [preference()],
      choices: [pastChoice],
      intercept: (request) =>
        Object.values(LOOKUPS).includes(request.name) ? fail() : undefined,
    });
    assert.equal(actual.result.status, 200, mode);
    assert.equal(actual.category, expected.category, mode);
    assert.equal(actual.category, "snacks");
    const lines = actual.f.logs.filter((entry) => entry.text.includes("lookup degraded"));
    for (const line of lines) {
      assert.deepEqual(Object.keys(line.args[1]).sort(), ["code", "lookup"], mode);
      assert.ok(!line.text.includes("佐藤") && !line.text.includes("coffee"), mode);
    }
    // The resolution log names what degraded.
    const resolution = actual.f.logs.find((entry) => entry.text.includes("Category resolution:"));
    if (lines.length)
      assert.deepEqual(
        JSON.parse(JSON.stringify(resolution.args[1].degraded)).sort(),
        [...new Set(degraded(actual.f))].sort(),
        mode,
      );
  }
});

test("a lookup that fails is not retried and adds no read", async () => {
  const healthy = await capture({ ...on });
  for (const lookup of ["preference", "evidence"]) {
    const actual = await capture({ ...on, intercept: failing(lookup, FAILURES["answers with an error"]) });
    assert.deepEqual(actual.f.categoryTrips(), healthy.f.categoryTrips(), lookup);
  }
});

// ── Lookups that never answer ───────────────────────────────────────────────

/**
 * Run a capture on mock timers and report how much virtual time it took.
 * Only time the code itself waits for passes: the model and the database
 * answer at once unless told to stall.
 */
async function timedCapture(options, send = (f) => f.capture()) {
  const f = await walletCapture({ model, ...options });
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse("2026-12-10T00:00:00Z") });
  try {
    let result = null;
    send(f).then((value) => (result = value));
    let elapsed = 0;
    const flush = async () => {
      for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
    };
    await flush();
    while (!result && elapsed < 60_000) {
      mock.timers.tick(250);
      elapsed += 250;
      await flush();
    }
    return { f, result, elapsed, category: f.inserts[0]?.category ?? null };
  } finally {
    mock.timers.reset();
  }
}
const stalled =
  (...lookups) =>
  (request) =>
    lookups.some((lookup) => request.name === LOOKUPS[lookup]) ? never() : undefined;

test("a lookup that never answers is cut off at its 2 second limit and the capture saves from the remaining tiers", async (t) => {
  const world = WORLDS["a rule for the model's answer"];
  const expected = await capture({ ...on, ...world });
  const off = await capture({ ...world });
  const cases = [
    ["preference", { ...on, preferences: [preference()], intercept: stalled("preference") }, expected.category, 2000],
    ["evidence", { ...on, choices: [pastChoice], intercept: stalled("evidence") }, expected.category, 2000],
    // Both run in the same round, so they are cut off together.
    ["preference and evidence", { ...on, preferences: [preference()], choices: [pastChoice], intercept: stalled("preference", "evidence") }, expected.category, 2000],
    ["flag", { env: { CATEGORY_RESOLVER_MODE: "flag" }, preferences: [preference()], intercept: stalled("flag") }, off.category, 2000],
  ];
  for (const [name, options, category, limit] of cases) {
    const actual = await timedCapture({ ...world, ...options });
    assert.ok(actual.result, `${name}: the capture answered`);
    assert.equal(actual.result.status, 200, `${name}: ${JSON.stringify(actual.result.body)}`);
    assert.equal(actual.category, category, name);
    assert.equal(actual.elapsed, limit, `${name}: waited ${actual.elapsed}ms`);
    // Every stalled round trip carried a signal, and that signal ended it.
    const stuck = actual.f.db.requests.filter((request) => Object.values(LOOKUPS).includes(request.name));
    assert.ok(stuck.length >= 1 && stuck.every((request) => request.bounded && request.settled), name);
    assert.ok(actual.f.timeoutRequests.every((ms) => ms === 2000), name);
    assert.ok(actual.f.categoryModelCalls().length <= off.f.categoryModelCalls().length, name);
    t.diagnostic(`${name} never answers: saved after ${actual.elapsed}ms of waiting`);
  }
});

test("worst case measured: stalled flag lookup, then stalled preference and evidence lookups, then a model that never answers", async (t) => {
  const silentModel = () => never();
  const off = await timedCapture({ model: silentModel });
  const worst = await timedCapture({
    model: silentModel,
    env: { CATEGORY_RESOLVER_MODE: "flag" },
    flag: () => true,
    intercept: stalled("preference", "evidence"),
  });
  const flagStalled = await timedCapture({
    model: silentModel,
    env: { CATEGORY_RESOLVER_MODE: "flag" },
    intercept: stalled("flag"),
  });
  for (const run of [off, worst, flagStalled]) {
    assert.equal(run.result?.status, 200);
    // No answer from anything: the capture is still saved, as "other".
    assert.equal(run.category, "other");
  }
  t.diagnostic(`resolver off, model silent: ${off.elapsed}ms`);
  t.diagnostic(`flag lookup stalled, model silent: ${flagStalled.elapsed}ms`);
  t.diagnostic(`flag answered, preference and evidence stalled, model silent: ${worst.elapsed}ms`);
  // What the code does today, pinned so a change is noticed.
  assert.equal(off.elapsed, 6000);
  assert.equal(flagStalled.elapsed, 8000);
  assert.equal(worst.elapsed, 8000);
  // Well inside the 25 seconds the native capture request allows.
  assert.ok(worst.elapsed <= 25_000);
});

test(
  "category resolution stays inside the existing 6 second categorisation budget when a resolver lookup stalls",
  {
    todo:
      "FINDING: a stalled resolver lookup adds its own 2 s limit (NEW_LOOKUP_TIMEOUT_MS in shared/category-resolver.ts) in front of " +
      "the unchanged 6 s model budget (WALLET_CATEGORIZATION_TIMEOUT_MS in save-wallet-transaction/index.ts), so category " +
      "resolution can take 8 s instead of 6 s; the merchant-enrichment deadline (enrichmentDeadlineAt) set before it is then already spent",
  },
  async () => {
    const worst = await timedCapture({
      model: () => never(),
      ...on,
      intercept: stalled("preference", "evidence"),
    });
    assert.equal(worst.result?.status, 200);
    assert.ok(worst.elapsed <= 6000, `category resolution took ${worst.elapsed}ms`);
  },
);

test("a stalled lookup leaves merchant enrichment the time the model did not use", async (t) => {
  // The enrichment deadline is fixed before category resolution starts. With
  // an instant model a 2 s stall leaves 4 s of it, so enrichment still runs.
  const healthy = await timedCapture({ ...on });
  const slow = await timedCapture({ ...on, intercept: stalled("preference", "evidence") });
  assert.equal(healthy.f.otherModelCalls().length, 1);
  assert.equal(slow.f.otherModelCalls().length, 1);
  t.diagnostic(`merchant verification model calls: healthy ${healthy.f.otherModelCalls().length}, stalled ${slow.f.otherModelCalls().length}`);
});

// ── Cost: model calls and database reads per path ───────────────────────────

const hint = (category, verified) => ({ transaction: { categoryHint: category, ...(verified ? { categoryHintVerified: true } : {}) } });
const INPUTS = {
  "client capture, no hint": [{}, (f) => f.capture()],
  "client capture, specific hint": [{}, (f) => f.capture(hint("transfers"))],
  "client capture, generic hint": [{}, (f) => f.capture(hint("other"))],
  "client capture, hint not in the user's categories": [{}, (f) => f.capture(hint("not a category"))],
  "client capture claiming a verified hint": [{}, (f) => f.capture(hint("transfers", true))],
  "relayed capture, verified specific hint": [{}, (f) => f.internalCapture(hint("transfers", true))],
  "relayed capture, verified generic hint": [{}, (f) => f.internalCapture(hint("other", true))],
  "relayed capture, verified hint with a rule": [{ remaps: [rule("transfers", "car repairs")] }, (f) => f.internalCapture(hint("transfers", true))],
  "relayed capture, unverified hint": [{}, (f) => f.internalCapture(hint("transfers"))],
  "capture with a rule for the model's answer": [{ remaps: [rule("groceries", "snacks")] }, (f) => f.capture()],
  "capture with a remembered description": [{ remembered: [remembered("car repairs")] }, (f) => f.capture()],
  "capture with a learned preference": [{ preferences: [preference()] }, (f) => f.capture()],
  "capture with matching past choices": [{ choices: [pastChoice] }, (f) => f.capture()],
  "capture in a space": [{ memberships: [{ household_id: HOUSEHOLD, user_id: USER }] }, (f) => f.capture({ householdId: HOUSEHOLD })],
  "capture with a note and no merchant": [{}, (f) => f.capture({ transaction: { merchantName: "" } })],
  "income capture": [{}, (f) => f.capture({ transaction: { type: "income" } })],
};
const MODES = {
  off: {},
  on: { env: { CATEGORY_RESOLVER_MODE: "on" } },
  "flag, enabled": { env: { CATEGORY_RESOLVER_MODE: "flag" }, flag: () => true },
  "flag, not enabled": { env: { CATEGORY_RESOLVER_MODE: "flag" }, flag: () => false },
};
const short = (trips) =>
  trips
    .slice(0, trips.includes("rpc households_create_transaction_with_split_v1") ? trips.indexOf("rpc households_create_transaction_with_split_v1") : undefined)
    .map((trip) => trip.replace("select ", "").replace("rpc ", "rpc:"));

test("the resolver never makes more model calls than the same capture with the resolver off", async (t) => {
  for (const [name, [data, send]] of Object.entries(INPUTS)) {
    const runs = {};
    for (const [mode, options] of Object.entries(MODES)) {
      const { f, result } = await capture({ ...data, ...options }, send);
      assert.equal(result.status, 200, `${name} (${mode}): ${JSON.stringify(result.body)}`);
      runs[mode] = {
        category: result.body.meta.resolvedCategory,
        categoryCalls: f.categoryModelCalls().length,
        otherCalls: f.otherModelCalls().length,
        reads: short(f.categoryTrips()),
      };
    }
    for (const mode of ["on", "flag, enabled", "flag, not enabled"]) {
      assert.ok(runs[mode].categoryCalls <= runs.off.categoryCalls, `${name}: ${mode} made ${runs[mode].categoryCalls} category model calls, off made ${runs.off.categoryCalls}`);
      assert.ok(runs[mode].otherCalls <= runs.off.otherCalls, `${name}: ${mode} other model calls`);
      assert.ok(runs[mode].categoryCalls <= 1, name);
    }
    // Flag mode costs exactly one extra round trip over the same mode decided
    // by the environment.
    assert.equal(runs["flag, enabled"].reads.length, runs.on.reads.length + 1, name);
    assert.equal(runs["flag, not enabled"].reads.length, runs.off.reads.length + 1, name);
    assert.equal(runs["flag, not enabled"].category, runs.off.category, name);
    assert.equal(runs["flag, enabled"].category, runs.on.category, name);
    t.diagnostic(
      `${name}: model calls off ${runs.off.categoryCalls} / on ${runs.on.categoryCalls}; ` +
        `category reads off ${runs.off.reads.length} / on ${runs.on.reads.length} / flag ${runs["flag, enabled"].reads.length}; ` +
        `saved off "${runs.off.category}" / on "${runs.on.category}"`,
    );
    t.diagnostic(`    on reads: ${runs.on.reads.join(", ")}`);
  }
});

test("measured database reads of the category stage, per path", async () => {
  const reads = async (data, options, send = (f) => f.capture()) =>
    short((await capture({ ...data, ...options }, send)).f.categoryTrips());
  const catalogue = ["user_transaction_categories", "user_hidden_transaction_categories"];
  // Resolver off: the catalogue, the rule for the model's answer, the remembered description.
  assert.deepEqual(await reads({}, MODES.off), [...catalogue, "user_category_remaps", "user_category_preferences"]);
  // Resolver on: catalogue; one parallel round of learned preference,
  // remembered description and past choices; then the rule for the answer.
  assert.deepEqual(await reads({}, MODES.on), [
    ...catalogue,
    "user_classification_preferences",
    "user_category_preferences",
    "rpc:match_user_category_choices",
    "user_category_remaps",
  ]);
  // Flag mode reads the flag together with the catalogue.
  assert.deepEqual((await reads({}, MODES["flag, enabled"])).slice().sort(), [
    ...catalogue,
    "rpc:is_feature_enabled",
    "user_classification_preferences",
    "user_category_preferences",
    "rpc:match_user_category_choices",
    "user_category_remaps",
  ].sort());
  // A learned preference ends resolution: no model call, no rule read.
  assert.deepEqual(await reads({ preferences: [preference()] }, MODES.on), [
    ...catalogue,
    "user_classification_preferences",
    "user_category_preferences",
    "rpc:match_user_category_choices",
  ]);
  // A relayed, verified, specific hint: no model call, so no past choices
  // are read; its rule is read in the same round.
  assert.deepEqual(
    (await reads({}, MODES.on, (f) => f.internalCapture(hint("transfers", true)))).slice().sort(),
    [...catalogue, "user_classification_preferences", "user_category_preferences", "user_category_remaps"].sort(),
  );
});

// ── The same bound on the batch path ────────────────────────────────────────

test("batch save with the resolver on: a failing or stalled preference read still saves every row", async () => {
  const env = {
    SUPABASE_URL: "https://example.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-key",
    CATEGORY_RESOLVER_MODE: "on",
  };
  const run = async (preferenceRead) => {
    const db = scriptedSupabase((request) => {
      if (request.kind === "auth") return { data: { user: { id: USER } }, error: null };
      if (request.name === "user_classification_preferences") return preferenceRead();
      if (request.kind === "rpc") return { data: null, error: null };
      if (request.name === "user_contacts" && request.operation === "select")
        return { data: { id: "contact-1", user_id: USER, preferred_currency: "MYR" }, error: null };
      if (request.operation === "select") return { data: request.single ? null : [], error: null, count: 0 };
      const row = { id: "saved", ...request.value };
      return { data: request.single ? row : [row], error: null };
    });
    const f = await loadModule("save-transactions-batch/index.ts", {
      stubs: { [SUPABASE_JS]: { createClient: db.createClient } },
      env,
    });
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse("2026-12-10T00:00:00Z") });
    try {
      let result = null;
      let failure = null;
      f.exports
        .saveTransactionsBatchInternal(
          new Request("https://example.invalid/save-transactions-batch", {
            method: "POST",
            headers: { Authorization: "Bearer session-token" },
          }),
          {
            transactions: [
              { amount: 12.99, currency: "MYR", date: "2026-10-21", category: "groceries", description: "牛乳と卵", merchant: "佐藤商店", type: "expense" },
              { amount: 5, currency: "MYR", date: "2026-10-22", category: "coffee & tea", description: "قهوة", merchant: "مقهى", type: "expense" },
            ],
          },
        )
        .then(
          (value) => (result = value),
          (error) => (failure = error),
        );
      let elapsed = 0;
      const flush = async () => {
        for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
      };
      await flush();
      while (!result && !failure && elapsed < 30_000) {
        mock.timers.tick(250);
        elapsed += 250;
        await flush();
      }
      assert.equal(failure, null, String(failure));
      return {
        elapsed,
        categories: JSON.parse(JSON.stringify(result.data.map((row) => row.category))),
        preferenceReads: db.requests.filter((request) => request.name === "user_classification_preferences").length,
      };
    } finally {
      mock.timers.reset();
    }
  };
  const healthy = await run(() => ({ data: [], error: null, count: 0 }));
  assert.deepEqual(healthy.categories, ["groceries", "coffee & tea"]);
  assert.equal(healthy.elapsed, 0);
  // One preference read for the whole batch, not one per row.
  assert.equal(healthy.preferenceReads, 1);
  for (const [mode, fail] of Object.entries(FAILURES)) {
    const failed = await run(fail);
    assert.deepEqual(failed.categories, healthy.categories, mode);
    assert.equal(failed.elapsed, 0, mode);
  }
  const stalledRun = await run(never);
  assert.deepEqual(stalledRun.categories, healthy.categories);
  assert.equal(stalledRun.elapsed, 2000);
});
