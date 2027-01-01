import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { actor, call, literal, ok, refused, sharedSpace, sqlJson } from "./edge-http.mjs";
import { startProviderStub } from "./provider-stub.mjs";

// AI transaction logging, end to end: the app's interactive capture request
// (moneko-desktop interactive-ai-capture-api.ts buildAiCaptureBody, Mobile
// home_ai_fab.dart) against the real analyze-expense Edge Function, its two
// independent readings and server validation, then the app's save through
// save-transactions-batch into PostgreSQL. The model is the deterministic
// loopback stub in provider-stub.mjs, answered by request shape; no provider
// is reachable. Stored rows are read back by SQL.
//
// Endpoints: "analyze-expense" (interactive JSON and SSE, legacy JSON and SSE),
// "save-transactions-batch", "save-wallet", "manage-user-categories".

let stub;
before(async () => { stub = await startProviderStub(); });
after(async () => {
  if (stub?.unhandled.length) console.log("provider stub: unscripted requests", JSON.stringify(stub.unhandled));
  await stub?.close();
});

const today = new Date().toISOString().slice(0, 10);
const rowsOf = (userId) => sqlJson(`select type, amount_cents, currency, account_id, household_id
  from public.expenses where user_id = ${literal(userId)} and deleted_at is null order by amount_cents`);
const categoriesOf = async (userId) => (await sqlJson(`select category from public.expenses
  where user_id = ${literal(userId)} and deleted_at is null`)).map(({ category }) => category);
const wallet = async (who, currency, name) =>
  (await ok(who, "save-wallet", { name, currency, openingBalanceCents: 0 })).data;

// The body the apps send for one capture (buildAiCaptureBody), interactive v1.
function capture(user, { text, currency, householdId = null, accountId = null, walletExplicit = false, answers = [],
  resolvedDestination } = {}) {
  return {
    userId: user.id,
    currency,
    householdId,
    isPortfolio: false,
    ...(accountId ? { accountId } : {}),
    text,
    destinationPolicy: { version: 1, spaceLocked: true, walletLocked: walletExplicit && Boolean(accountId), pocketLocked: false },
    captureDefaults: { version: 1, capturedAt: new Date().toISOString(), date: today, currency, preferredTimezone: "UTC" },
    interactive: { version: 1, answers, ...(resolvedDestination ? { resolvedDestination } : {}) },
  };
}

// One reader answer: ready transactions in the caller's own allowed catalog.
const pick = (list, wanted) => (list.includes(wanted) ? wanted : list.includes("other") ? "other" : list[0]);
const reading = (items) => (payload) => ({
  decision: "ready",
  items: items.map(({ category = "other", ...item }) => ({
    ...item,
    category: pick(item.type === "income" ? payload.context.incomeCategories : payload.context.expenseCategories, category),
  })),
  sourceReview: { transactionCount: items.length, unrepresented: [] },
});
const readsFor = (marker) => stub.requests.filter((request) => request.marker === marker && request.kind === "read").length;
const unscripted = (marker) => stub.unhandled.filter((request) => request.marker === marker);

// The app's confirmation step: the verified items, saved as one keyed batch.
function batchOf(items, extra = {}) {
  return {
    ...extra,
    transactions: items.map((item) => ({
      type: item.type, amount: item.amount, currency: item.currency, category: item.category, date: item.date,
      accountId: item.destination.accountId, idempotencyKey: randomUUID(),
    })),
  };
}

function sseEvents(text) {
  return text.split("\n\n").filter(Boolean).map((block) => {
    const event = block.match(/^event: (.*)$/m)?.[1];
    const data = block.match(/^data: (.*)$/m)?.[1];
    return { event, data: data ? JSON.parse(data) : null };
  });
}

test("ai-logging: a Japanese capture into a selected JPY wallet is read twice, agreed and saved natively to that wallet", { timeout: 180_000 }, async () => {
  const user = await actor();
  const jpy = await wallet(user, "JPY", "現金");
  const marker = stub.marker();
  stub.model.script(marker, { read: reading([{ type: "expense", amount: 980, category: "food", explicitFields: ["type", "amount"] }]) });

  const reply = await ok(user, "analyze-expense",
    capture(user, { text: `ラーメン 980円 ${marker}`, currency: "JPY", accountId: jpy.id, walletExplicit: true }));
  assert.equal(reply.success, true);
  assert.equal(reply.data.requireCorrection, false);
  assert.equal(reply.data.items.length, 1);
  const [item] = reply.data.items;
  assert.deepEqual([item.type, item.amount, item.currency, item.date], ["expense", 980, "JPY", today]);
  assert.deepEqual([item.destination.householdId, item.destination.accountId, item.destination.accountCurrency],
    [null, jpy.id, "JPY"], "the selected wallet binds the native-currency item");
  assert(readsFor(marker) >= 2, "two independent readings decide the transaction");
  assert.deepEqual(unscripted(marker), []);
  assert.deepEqual(await rowsOf(user.id), [], "analysis alone stores nothing");

  const saved = await ok(user, "save-transactions-batch", batchOf(reply.data.items));
  assert.deepEqual(saved.summary, { total: 1, succeeded: 1, failed: 0 });
  assert.deepEqual(await rowsOf(user.id), [{ type: "expense", amount_cents: 98000, currency: "JPY", account_id: jpy.id, household_id: null }]);
});

test("ai-logging: a German capture stating CHF into a selected EUR wallet asks, never converts, and saves CHF without a wallet once resolved", { timeout: 180_000 }, async () => {
  const user = await actor();
  const eur = await wallet(user, "EUR", "Girokonto");
  const marker = stub.marker();
  stub.model.script(marker, {
    read: reading([{ type: "expense", amount: 18.5, currency: "CHF", category: "food", explicitFields: ["amount", "currency"] }]),
  });
  const text = `Mittagessen in Zürich 18,50 CHF ${marker}`;

  const asked = await ok(user, "analyze-expense", capture(user, { text, currency: "EUR", accountId: eur.id, walletExplicit: true }));
  assert.equal(asked.data.requireCorrection, true);
  assert.deepEqual(asked.data.items, []);
  assert.deepEqual([asked.data.correction.destinationConflict.kind, asked.data.correction.destinationConflict.currency],
    ["currency", "CHF"]);
  assert.deepEqual(await rowsOf(user.id), []);

  const resolved = await ok(user, "analyze-expense", capture(user, {
    text, currency: "EUR", accountId: eur.id, walletExplicit: true, resolvedDestination: { walletId: null },
  }));
  assert.equal(resolved.data.requireCorrection, false);
  const [item] = resolved.data.items;
  assert.deepEqual([item.amount, item.currency, item.destination.accountId], [18.5, "CHF", null],
    "the stated currency is kept and the EUR wallet is not used");
  await ok(user, "save-transactions-batch", batchOf(resolved.data.items));
  assert.deepEqual(await rowsOf(user.id), [{ type: "expense", amount_cents: 1850, currency: "CHF", account_id: null, household_id: null }]);
  assert.deepEqual(unscripted(marker), []);
});

test("ai-logging: an Arabic capture whose readings claim a currency the source never states is refused and stores nothing", { timeout: 180_000 }, async () => {
  const user = await actor();
  const marker = stub.marker();
  // Both readings return SAR without stating where it came from; the server
  // never guesses a native currency.
  stub.model.script(marker, {
    read: reading([{ type: "expense", amount: 15, currency: "SAR", category: "food", explicitFields: ["amount"] }]),
  });
  const reply = await call(user, "analyze-expense", capture(user, { text: `قهوة ١٥ ${marker}`, currency: "EUR" }));
  assert.equal(reply.status, 503, reply.text.slice(0, 300));
  assert.equal(reply.body.code, "AI_CLARIFICATION_FAILED");
  assert(readsFor(marker) >= 2);
  assert.deepEqual(await rowsOf(user.id), []);
});

test("ai-logging: readings that only name different categories never block or ask; the entry is saved once, unclassified or by the user's own rule", { timeout: 180_000 }, async () => {
  const user = await actor();
  const marker = stub.marker();
  // The second reader is not asked to write a description, so its request
  // does not offer the field. Both readers hold on to their own category.
  const isSecond = (body) => !JSON.stringify(body.systemInstruction).includes('\\"description\\"?');
  const expense = (category) => [{ type: "expense", amount: 64.5, category, explicitFields: ["amount", "category"] }];
  stub.model.script(marker, {
    read: (payload, body) => reading(expense(isSecond(body) ? "shopping" : "groceries"))(payload),
  });
  const body = capture(user, { text: `خریداری 64.50 ${marker}`, currency: "EUR" });

  const reply = await ok(user, "analyze-expense", body);
  assert.equal(readsFor(marker), 4, "two readings and one second look each, and no question");
  assert.equal(reply.data.requireCorrection, false);
  assert.deepEqual(reply.data.items.map(({ amount, currency, category }) => [amount, currency, category]), [[64.5, "EUR", "other"]]);
  assert.deepEqual(await rowsOf(user.id), [], "analysis alone stores nothing");

  // The user's own rules lead both labels to one category: that one is used.
  for (const fromCategory of ["groceries", "shopping"]) {
    await ok(user, "manage-user-categories", { action: "save_rule", transactionType: "expense", fromCategory, toCategory: "household" });
  }
  const ruled = await ok(user, "analyze-expense", body);
  assert.deepEqual(ruled.data.items.map(({ category }) => category), ["household"]);

  const batch = batchOf(ruled.data.items);
  await ok(user, "save-transactions-batch", batch);
  const replay = await ok(user, "save-transactions-batch", batch);
  assert.deepEqual(replay.results.map(({ duplicateKind }) => duplicateKind), ["request"]);
  assert.deepEqual(await rowsOf(user.id), [{ type: "expense", amount_cents: 6450, currency: "EUR", account_id: null, household_id: null }]);
  assert.deepEqual(await categoriesOf(user.id), ["household"]);
  assert.deepEqual(unscripted(marker), []);
});

test("ai-logging: income whose named category matches nothing is saved unclassified, but never on amounts the readings disagree on", { timeout: 180_000 }, async () => {
  const user = await actor();
  // The income catalog the server sends offers "income", not "other".
  const income = (amount) => (payload) => {
    assert(!payload.context.incomeCategories.includes("other"));
    return {
      decision: "ready",
      items: [{ type: "income", amount, category: "other", explicitFields: ["type", "amount"] }],
      sourceReview: { transactionCount: 1, unrepresented: [] },
    };
  };
  const marker = stub.marker();
  stub.model.script(marker, { read: income(50) });
  const reply = await ok(user, "analyze-expense", capture(user, { text: `５０ユーロ受け取った、カテゴリは「青いフォルダ」 ${marker}`, currency: "EUR" }));
  assert.equal(readsFor(marker), 2);
  assert.equal(reply.data.requireCorrection, false);
  await ok(user, "save-transactions-batch", batchOf(reply.data.items));
  assert.deepEqual(await rowsOf(user.id), [{ type: "income", amount_cents: 5000, currency: "EUR", account_id: null, household_id: null }]);
  assert.deepEqual(await categoriesOf(user.id), ["other"]);

  // The same wording with an amount that changes from reading to reading.
  const disputed = stub.marker();
  let amount = 50;
  stub.model.script(disputed, { read: (payload) => income(amount++)(payload) });
  const held = await call(user, "analyze-expense", capture(user, { text: `５０ユーロ受け取った、カテゴリは「青いフォルダ」 ${disputed}`, currency: "EUR" }));
  assert(held.status === 503 || held.body?.data?.requireCorrection === true, held.text.slice(0, 300));
  assert.deepEqual(held.body?.data?.items ?? [], []);
  assert.equal((await rowsOf(user.id)).length, 1, "nothing was added");
});

test("ai-logging: a capture naming a Space the caller does not belong to yields no Space transaction, and its save is refused", { timeout: 180_000 }, async (t) => {
  const owner = await actor();
  const outsider = await actor();
  const space = await sharedSpace(owner, [], { name: "Wohngemeinschaft" });
  const marker = stub.marker();
  stub.model.script(marker, { read: reading([{ type: "expense", amount: 24, category: "groceries", explicitFields: ["amount"] }]) });

  const reply = await call(outsider, "analyze-expense",
    capture(outsider, { text: `Einkauf 24 EUR ${marker}`, currency: "EUR", householdId: space }));
  t.diagnostic(`foreign Space analysis: ${reply.status} ${reply.text.slice(0, 200)}`);
  const items = reply.status === 200 ? reply.body.data.items : [];
  assert(reply.status !== 200 || reply.body.data.requireCorrection === true || items.length === 0, "no transaction is offered");
  assert(items.every(({ destination }) => destination.householdId !== space), "never into the foreign Space");

  const batch = { householdId: space, transactions: [{ type: "expense", amount: 24, currency: "EUR", category: "groceries",
    date: today, idempotencyKey: randomUUID() }] };
  assert.equal((await refused(outsider, "save-transactions-batch", batch, 403)).code, "UNAUTHORIZED");
  assert.deepEqual(await sqlJson(`select id from public.expenses where household_id = ${literal(space)}`), []);
  assert.deepEqual(await rowsOf(outsider.id), []);
});

test("ai-logging: with AI turned off no text reaches the model, for this account and on every device, until it is turned on again", { timeout: 180_000 }, async () => {
  const [user, other] = [await actor(), await actor()];
  const marker = stub.marker();
  stub.model.script(marker, { read: reading([{ type: "expense", amount: 12, category: "groceries", explicitFields: ["amount"] }]) });
  const body = (who) => capture(who, { text: `Хлеб 12 EUR ${marker}`, currency: "EUR" });
  const choose = async (who, allowed) => {
    const { data, error } = await who.client.rpc("set_ai_processing_choice_v1", { p_is_allowed: allowed, p_disclosure_version: "2026-12-30.v1" });
    assert.equal(error, null, JSON.stringify(error));
    assert.deepEqual([data.user_id, data.is_allowed], [who.id, allowed]);
  };
  await choose(user, false);
  assert.equal((await refused(user, "analyze-expense", body(user), 403)).code, "AI_PROCESSING_OFF");
  assert.equal(readsFor(marker), 0);
  // The choice is theirs alone: another account neither sees nor changes it.
  assert.deepEqual((await other.client.from("ai_processing_choices").select("*")).data, []);
  const forged = await other.client.from("ai_processing_choices")
    .upsert({ user_id: user.id, is_allowed: true, disclosure_version: "2026-12-30.v1" });
  assert.equal(forged.error?.code, "42501");
  assert.equal((await user.client.from("ai_processing_choices").select("is_allowed").single()).data.is_allowed, false);

  await choose(user, true);
  assert.equal((await ok(user, "analyze-expense", body(user))).data.items[0].amount, 12);
  assert(readsFor(marker) >= 2);
});

test("ai-logging: a streamed Korean capture reports progress, then the verified transaction, and the save stores it once", { timeout: 180_000 }, async () => {
  const user = await actor();
  const marker = stub.marker();
  stub.model.script(marker, { read: reading([{ type: "expense", amount: 15000, category: "transport", explicitFields: ["amount"] }]) });

  const reply = await call(user, "analyze-expense?stream=true", capture(user, { text: `택시 15000원 ${marker}`, currency: "KRW" }));
  assert.equal(reply.status, 200, reply.text.slice(0, 300));
  const events = sseEvents(reply.text);
  assert.equal(events[0].event, "progress");
  const complete = events.find(({ event }) => event === "complete");
  assert(complete, `a complete event: ${reply.text.slice(0, 300)}`);
  assert.equal(events.some(({ event }) => event === "error"), false);
  const [item] = complete.data.data.items;
  assert.deepEqual([item.amount, item.currency, item.destination.accountId, item.destination.householdId], [15000, "KRW", null, null]);

  const batch = batchOf(complete.data.data.items);
  await ok(user, "save-transactions-batch", batch);
  const replay = await ok(user, "save-transactions-batch", batch);
  assert.deepEqual(replay.results.map(({ duplicateKind }) => duplicateKind), ["request"]);
  assert.deepEqual(await rowsOf(user.id), [{ type: "expense", amount_cents: 1500000, currency: "KRW", account_id: null, household_id: null }]);
});

test("ai-logging: the legacy (non-interactive) analysis returns the extracted transaction as JSON and as SSE without storing it", { timeout: 180_000 }, async () => {
  const user = await actor();
  const marker = stub.marker();
  stub.model.script(marker, {
    extract: () => [{ type: "expense", amount: 7.4, currency: "EUR", currencySource: "stated", currencyEvidence: "€",
      category: "groceries", date: today }],
  });
  const body = { text: `Brot und Milch 7,40 € ${marker}`, currency: "EUR", date: today };

  const json = await ok(user, "analyze-expense", body);
  assert.equal(json.success, true);
  assert.deepEqual(json.data.items.map(({ type, amount, currency }) => [type, amount, currency]), [["expense", 7.4, "EUR"]]);

  const streamed = await call(user, "analyze-expense?stream=true", body);
  assert.equal(streamed.status, 200, streamed.text.slice(0, 300));
  const complete = sseEvents(streamed.text).find(({ event }) => event === "complete");
  assert(complete, streamed.text.slice(0, 300));
  assert.equal(complete.data.success, true);
  assert.deepEqual(complete.data.data.items.map(({ amount, currency }) => [amount, currency]), [[7.4, "EUR"]]);
  assert(stub.requests.some((request) => request.marker === marker && request.kind === "extract"));
  assert.deepEqual(unscripted(marker), []);
  assert.deepEqual(await rowsOf(user.id), []);
});
