import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { localPsqlArgs } from "./actors.mjs";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// Persistence paths shared by the automated logging channels: AI multi-item
// saves, bots and email import (save-transactions-batch), Siri (save-expense,
// siri-assistant), Android/iOS wallet capture (classify-notification-capture),
// email receipt review (email-import-review-inspect) and file-import upkeep.
// analyze-expense, save-wallet-transaction, email-import-review-submit and the
// bots are not booted here (deno.lock integrity, see README); their handlers
// are covered with provider stubs. No model or provider key is configured, so
// every model call fails the way a provider outage would.

const date = "2026-10-04";
const internal = () => ({ "X-Moneko-Internal-Key": process.env.MONEKO_LOCAL_INTERNAL_SECRET });
const asService = (body) => call(null, "save-transactions-batch", body, { headers: internal() });

const rowsOf = (userId) => sqlJson(`select id, type, amount_cents, currency, account_id, household_id, category,
    raw_text, idempotency_key from public.expenses where user_id = ${literal(userId)} and deleted_at is null
    order by amount_cents, id`);
const walletBalance = async (who, walletId, currency = "EUR") =>
  (await ok(who, "list-wallets", { currency })).data.find(({ id }) => id === walletId).current_balance_cents;
const wallet = async (who, currency = "EUR", name = `Synthetic ${currency} wallet`) =>
  (await ok(who, "save-wallet", { name, currency, openingBalanceCents: 10_000 })).data;
const item = (overrides = {}) => ({
  type: "expense", amount: 12.34, currency: "EUR", date, category: "groceries", idempotencyKey: randomUUID(), ...overrides,
});
// Same steps as shared/category-colors.ts normalizePreferenceMatchKey.
const matchKey = (text) => Array.from(text.normalize("NFKC").toLowerCase().trim()
  .replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s{2,}/g, " ").trim()).slice(0, 80).join("");

test("contracts: \"save-transactions-batch\" saves each valid row of an AI batch, refuses the rest per row, and never binds a different-currency or foreign wallet", { timeout: 180_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const eur = await wallet(user);
  const foreign = await wallet(other);
  const rows = [
    item({ accountId: eur.id, description: "Mercadona" }),
    item({ amount: 7, currency: "USD", accountId: eur.id }), // currency differs from the wallet
    item({ amount: 8, accountId: foreign.id }), // another user's wallet
    item({ amount: 0 }),
    item({ amount: 9, date: "2026-02-30" }),
    item({ amount: 5, currency: "USD", description: "Café São Jorge" }), // no account field
    item({ type: "income", amount: 20.25, category: "salary", accountId: null }),
  ];

  // A signed-in caller cannot write for someone else by naming them.
  const reply = await ok(user, "save-transactions-batch", { userId: other.id, transactions: rows });
  assert.equal(reply.resolvedUserId, user.id);
  assert.equal(reply.success, false, "a batch with refused rows is not reported as a full success");
  assert.deepEqual(reply.summary, { total: 7, succeeded: 3, failed: 4 });
  assert.deepEqual(reply.results.map(({ index, success }) => [index, success]),
    [[0, true], [1, false], [2, false], [3, false], [4, false], [5, true], [6, true]]);
  for (const refusedRow of reply.results.filter(({ success }) => !success)) {
    assert.equal(refusedRow.id, "", `row ${refusedRow.index} has no stored id`);
    assert.equal(typeof refusedRow.error, "string");
  }

  const stored = await rowsOf(user.id);
  assert.deepEqual(stored.map(({ id }) => id).sort(),
    reply.results.filter(({ success }) => success).map(({ id }) => id).sort(), "every reported id is stored, nothing else");
  assert.deepEqual(stored.map(({ type, amount_cents, currency, account_id }) => [type, amount_cents, currency, account_id]), [
    ["expense", 500, "USD", null],
    ["expense", 1234, "EUR", eur.id],
    ["income", 2025, "EUR", null],
  ]);
  assert.equal(await walletBalance(user, eur.id), 10_000 - 1234, "only the stored EUR expense moves the EUR wallet");
  assert.deepEqual(await rowsOf(other.id), []);
  assert.equal(await walletBalance(other, foreign.id), 10_000);
});

test("regression: \"save-transactions-batch\" replays and simultaneous submissions of one keyed AI batch store each transaction once", { timeout: 180_000 }, async (t) => {
  const user = await actor();
  const body = { transactions: [
    item({ amount: 4.5, description: "珈琲 ひだまり" }),
    item({ amount: 6.75, description: "Ψητοπωλείο Νίκος" }),
  ] };
  const keys = body.transactions.map(({ idempotencyKey }) => idempotencyKey);

  const concurrent = await Promise.all([1, 2, 3].map(() => call(user, "save-transactions-batch", body)));
  const stored = await rowsOf(user.id);
  assert.deepEqual(stored.map(({ idempotency_key }) => idempotency_key).sort(), [...keys].sort(), "one row per key");
  const storedIds = new Set(stored.map(({ id }) => id));
  for (const [index] of keys.entries()) {
    const outcomes = concurrent.map(({ status, body: reply }) => {
      assert.equal(status, 200);
      return reply.results.find((result) => result.index === index);
    });
    assert(outcomes.filter(({ success }) => success).length <= 1, "at most one submission reports the save");
    for (const outcome of outcomes) {
      if (outcome.success || outcome.duplicate) assert(storedIds.has(outcome.id), "a reported transaction exists");
    }
    // A submission that lost the insert race may report the row as failed
    // rather than duplicate; record it so the outcome stays visible.
    const lost = outcomes.filter(({ success, duplicate }) => !success && !duplicate);
    if (lost.length) t.diagnostic(`row ${index}: ${lost.length} concurrent submission(s) reported failure for a stored row`);
  }

  const replay = await ok(user, "save-transactions-batch", body);
  assert.equal(replay.success, true);
  assert.deepEqual(replay.summary, { total: 2, succeeded: 0, failed: 0 });
  assert.deepEqual(replay.results.map(({ duplicate, duplicateKind }) => [duplicate, duplicateKind]),
    [[true, "request"], [true, "request"]]);
  assert.deepEqual(replay.results.map(({ id }) => id).sort(), [...storedIds].sort());
  assert.equal((await rowsOf(user.id)).length, 2);
});

test("contracts: \"save-transactions-batch\" writes to a Space only for its members, as a bot or email import does for a user", { timeout: 180_000 }, async () => {
  assert(process.env.MONEKO_LOCAL_INTERNAL_SECRET, "the runner provides a synthetic internal secret");
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const space = await sharedSpace(owner, [member]);
  const spaceRows = () => sqlJson(`select id, user_id from public.expenses where household_id = ${literal(space)}`);
  const memberEvents = () => sqlJson(`select id from public.notification_events
    where household_id = ${literal(space)} and user_id = ${literal(owner.id)} and event_type = 'expense_added'`);
  const before = (await memberEvents()).length;

  assert.equal((await refused(outsider, "save-transactions-batch", { householdId: space, transactions: [item()] }, 403)).code,
    "UNAUTHORIZED");
  assert.equal((await asService({ userId: outsider.id, householdId: space, transactions: [item()] })).status, 403);
  assert.equal((await asService({ householdId: space, transactions: [item()] })).status, 400, "a service call names its user");
  assert.equal((await call(member, "save-transactions-batch", {
    fileImportLease: randomUUID(), householdId: space, transactions: [item()],
  })).status, 403, "a signed-in user cannot claim an import worker lease");
  await refused(member, "save-transactions-batch", { transactions: [] }, 400);
  assert.deepEqual(await spaceRows(), []);
  assert.deepEqual(await rowsOf(outsider.id), []);

  const saved = await ok(null, "save-transactions-batch", {
    userId: member.id, householdId: space, transactions: [item({ description: "Bäckerei Schmidt" })],
  }, { headers: internal() });
  assert.deepEqual([saved.success, saved.shared, saved.resolvedUserId], [true, true, member.id]);
  const [row] = saved.data;
  assert.deepEqual(await spaceRows(), [{ id: row.id, user_id: member.id }]);
  assert.deepEqual(unwrap(await owner.client.from("expenses").select("id").eq("id", row.id)), [{ id: row.id }],
    "the other member sees the shared row");
  assert.equal((await memberEvents()).length, before + 1, "the other member is told about the confirmed row");
});

test("regression: \"save-transactions-batch\" applies a confirmed category choice only to that user's matching merchant and never learns from a model label", { timeout: 180_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const merchant = "Kaffeerösterei Ölmühle";
  const earlier = (await ok(user, "save-transactions-batch", { transactions: [
    item({ amount: 3, category: "other", description: merchant }),
  ] })).data[0];
  assert.equal(earlier.category, "other");

  await sql(`insert into public.user_category_preferences (user_id, transaction_type, match_key, category_name, is_user_confirmed)
    values (${literal(user.id)}, 'expense', ${literal(matchKey(merchant))}, 'groceries', true)`);
  const preferences = (userId) => sqlJson(`select match_key, category_name, use_count from public.user_category_preferences
    where user_id = ${literal(userId)} order by match_key`);

  const reply = await ok(user, "save-transactions-batch", { transactions: [
    item({ amount: 4, category: "other", description: merchant }),
    item({ amount: 5, category: "other", description: "Ψητοπωλείο Νίκος" }),
    item({ amount: 6, category: "transportation", description: "東京メトロ" }),
  ] });
  assert.deepEqual(reply.data.map(({ amount_cents, category }) => [amount_cents, category]),
    [[400, "groceries"], [500, "other"], [600, "transportation"]]);
  const theirs = await ok(other, "save-transactions-batch", { transactions: [
    item({ amount: 4, category: "other", description: merchant }),
  ] });
  assert.equal(theirs.data[0].category, "other", "one user's choice never classifies another user's transaction");

  assert.equal((await rowsOf(user.id)).find(({ id }) => id === earlier.id).category, "other",
    "a choice applies to later saves, not to stored history");
  assert.deepEqual(await preferences(user.id), [{ match_key: matchKey(merchant), category_name: "groceries", use_count: 1 }],
    "a model-chosen batch category is not training data");
  assert.deepEqual(await preferences(other.id), []);
});

test("regression: \"save-transactions-batch\" refuses a row whose currency is missing or unsupported instead of storing USD", {
  timeout: 120_000,
}, async () => {
  const user = await actor();
  const reply = await ok(user, "save-transactions-batch", { transactions: [
    item({ currency: undefined }), item({ currency: "XYZ" }), item({ currency: "円" }),
  ] });
  assert.deepEqual(reply.summary, { total: 3, succeeded: 0, failed: 3 });
  assert.deepEqual(await rowsOf(user.id), []);
});

const capture = (overrides = {}) => ({
  idempotencyKey: `android:${randomUUID()}`,
  captureSource: "android_notification",
  clientCreatedAt: `${date}T09:30:00+09:00`,
  notification: {
    packageName: "jp.co.smbc.synthetic",
    sourceAppLabel: "三井住友カード",
    title: "ご利用のお知らせ",
    text: "セブン-イレブンで 1,280円 のご利用がありました",
    notificationPostTime: `${date}T00:30:00Z`,
  },
  ...overrides,
});
const claims = (userId) => sqlJson(`select status, expense_id, result from public.notification_capture_classifications
  where user_id = ${literal(userId)}`);

test("contracts: \"classify-notification-capture\" refuses unentitled, disabled, malformed and foreign-wallet captures before any claim or save", { timeout: 180_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const foreignWallet = await wallet(other);

  assert.equal((await call(null, "classify-notification-capture", capture())).status, 401);
  await refused(user, "classify-notification-capture", "{", 400);
  await refused(user, "classify-notification-capture", capture({ idempotencyKey: undefined }), 400);
  await refused(user, "classify-notification-capture", capture({ notification: { packageName: "bad package!", text: "x" } }), 400);
  assert.equal((await call(user, "classify-notification-capture", undefined, { method: "GET" })).status, 405);
  assert.equal((await refused(user, "classify-notification-capture", capture(), 403)).code, "SUBSCRIPTION_REQUIRED");

  await grantPlus(user.id);
  for (const [overrides, error] of [
    [{ householdId: "nope" }, "Valid household id required"],
    [{ accountId: "nope" }, "Valid account id required"],
    [{ accountId: foreignWallet.id }, "Provided account does not belong to this scope"],
  ]) {
    assert.equal((await refused(user, "classify-notification-capture", capture(overrides), 400)).error, error);
  }
  await ok(user, "update-wallet-capture-setting", { enabled: false });
  assert.equal((await refused(user, "classify-notification-capture", capture(), 403)).error, "Wallet capture is disabled");

  assert.deepEqual(await claims(user.id), [], "no refused capture is claimed or sent to a model");
  assert.deepEqual(await rowsOf(user.id), []);
  assert.equal(await walletBalance(other, foreignWallet.id), 10_000);
});

test("regression: \"classify-notification-capture\" never reports a capture as saved while the model is unavailable, and its replays stay retryable", { timeout: 180_000 }, async () => {
  const user = await actor();
  await grantPlus(user.id);
  const eur = await wallet(user);
  const japanese = capture({ accountId: eur.id });

  const replies = await Promise.all([1, 2].map(() => call(user, "classify-notification-capture", japanese)));
  for (let attempt = 0; attempt < 4 && replies.at(-1).status !== 429; attempt++) {
    replies.push(await call(user, "classify-notification-capture", japanese));
  }
  for (const { status, body } of replies) {
    assert.notEqual(body?.success, true, "no capture reports success without a stored transaction");
    assert.equal(body?.ignored, undefined, "an unavailable model never decides to ignore the notification");
    assert(
      (status === 503 && body.code === "CLASSIFICATION_RETRYABLE" && body.retryable === true) ||
      (status === 409 && body.code === "REQUEST_IN_PROGRESS") ||
      (status === 429 && body.code === "RATE_LIMITED"),
      `unexpected reply ${status} ${JSON.stringify(body)}`,
    );
  }
  assert.equal(replies.at(-1).status, 429, "an outage is retried a bounded number of times per notification");
  assert(replies.filter(({ status }) => status === 503).length <= 3);

  const spanish = await call(user, "classify-notification-capture", capture({
    accountId: eur.id,
    notification: { packageName: "es.bbva.synthetic", title: "Pago con tarjeta", text: "Has pagado 23,40 € en Mercadona" },
  }));
  assert.deepEqual([spanish.status, spanish.body.code], [503, "CLASSIFICATION_RETRYABLE"]);

  const stored = await claims(user.id);
  assert.equal(stored.length, 2, "one claim per notification, however often it is replayed");
  for (const claim of stored) {
    assert.deepEqual([claim.status, claim.expense_id, claim.result.retryable], ["failed", null, true]);
  }
  assert.deepEqual(await rowsOf(user.id), []);
  assert.equal(await walletBalance(user, eur.id), 10_000);
});

test("contracts: Siri saves through \"save-expense\" once per item, and \"siri-assistant\" totals and budgets stay in the caller's own scope and currency", { timeout: 180_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const eur = await wallet(user);
  const foreignSpace = await sharedSpace(other, []);
  const captureKey = `siri-${randomUUID()}`;
  // The shape AppDelegate prepares for each verified Siri item.
  const siriItem = (index, overrides = {}) => ({
    userId: user.id, amount: 12.34, category: "groceries", categoryAlreadyResolved: true, currency: "EUR", date,
    idempotencyKey: `${captureKey}-${index}`, clientMutationId: `${captureKey}-${index}`,
    clientCreatedAt: `${date}T08:00:00Z`, accountId: null, ...overrides,
  });

  const first = await ok(user, "save-expense", siriItem(0, { accountId: eur.id, merchant: "Panadería Sol" }));
  const replay = await ok(user, "save-expense", siriItem(0, { accountId: eur.id, merchant: "Panadería Sol" }));
  assert.equal(replay.data.id, first.data.id, "a retried Siri item is the same transaction");
  await ok(user, "save-expense", siriItem(1, { amount: 5, currency: "USD" }));
  await ok(user, "save-income", siriItem(2, { amount: 100, category: "salary" }));
  assert.equal((await refused(user, "save-expense", siriItem(3, { amount: 7, currency: "USD", accountId: eur.id }), 400)).code,
    "VALIDATION_ERROR", "a USD item never binds the EUR wallet");
  await refused(user, "save-expense", siriItem(4, { amount: 8, householdId: foreignSpace, isPortfolio: false }), 403);
  assert.deepEqual((await rowsOf(user.id)).map(({ type, amount_cents, currency, account_id, household_id }) =>
    [type, amount_cents, currency, account_id, household_id]), [
    ["expense", 500, "USD", null, null],
    ["expense", 1234, "EUR", eur.id, null],
    ["income", 10_000, "EUR", null, null],
  ]);
  assert.equal(await walletBalance(user, eur.id), 10_000 - 1234);

  await refused(null, "siri-assistant", { action: "spend.total" }, 401);
  await refused(user, "siri-assistant", { action: "spend.total", resolutionVersion: 1 }, 400);
  const total = await ok(user, "siri-assistant", { action: "spend.total", startDate: date, endDate: date, currency: "EUR" });
  assert.deepEqual([total.data.currency, total.data.totalCents], ["EUR", 1234], "EUR spending only, without income or USD");
  const theirs = await ok(other, "siri-assistant", { action: "spend.total", startDate: date, endDate: date, currency: "EUR" });
  assert.equal(theirs.data.totalCents ?? 0, 0, "another user's saves are never counted");

  const budgets = () => sqlJson(`select user_id, household_id, currency, total_budget_cents from public.budgets
    where user_id = ${literal(user.id)} or household_id = ${literal(foreignSpace)}`);
  for (const householdId of [foreignSpace, randomUUID()]) {
    const denied = await call(user, "siri-assistant", {
      action: "budget.set_total", amount: 300, currency: "EUR", periodMonth: "2026-10", householdId,
    });
    assert([403, 404, 422].includes(denied.status), `${denied.status} ${denied.text.slice(0, 200)}`);
    assert.notEqual(denied.body?.success, true);
    const read = await call(user, "siri-assistant", { action: "spend.total", startDate: date, endDate: date, currency: "EUR", householdId });
    assert([403, 404, 422].includes(read.status), "a Space the caller cannot use is never read or replaced by Personal");
  }
  assert.deepEqual(await budgets(), []);
  const set = await ok(user, "siri-assistant", { action: "budget.set_total", amount: 300, currency: "EUR", periodMonth: "2026-10" });
  assert.equal(set.data.status, "complete");
  assert.deepEqual(await budgets(), [{ user_id: user.id, household_id: null, currency: "EUR", total_budget_cents: 30_000 }]);
  // Without a currency the budget is in the user's own.
  await sql(`insert into public.user_contacts (user_id, preferred_currency) values (${literal(user.id)}, 'EUR')
    on conflict (user_id) do update set preferred_currency = 'EUR'`);
  await ok(user, "siri-assistant", { action: "budget.set_total", amount: 400, periodMonth: "2026-10" });
  assert.deepEqual(await budgets(), [{ user_id: user.id, household_id: null, currency: "EUR", total_budget_cents: 40_000 }]);
});

test("regression: \"save-expense\" and \"save-income\" never store a currency nobody chose as the user's preferred one", { timeout: 120_000 }, async () => {
  for (const [name, category] of [["save-expense", "groceries"], ["save-income", "salary"]]) {
    const user = await actor();
    await sql(`insert into public.user_contacts (user_id) values (${literal(user.id)})
      on conflict (user_id) do update set preferred_currency = null`);
    const preferred = async () => (await sqlJson(`select preferred_currency from public.user_contacts
      where user_id = ${literal(user.id)}`))[0].preferred_currency;
    const entry = (overrides) => ({ ...item({ category }), clientCreatedAt: `${date}T08:00:00Z`, ...overrides });

    const guess = entry({ currency: "USD", currencyIsFallback: true });
    const first = await ok(user, name, guess);
    assert.equal(await preferred(), null, "USD nobody chose stays with its entry");
    // An offline replay, also from a client that dropped the field, is the same transaction.
    assert.equal((await ok(user, name, guess)).data.id, first.data.id);
    assert.equal(await preferred(), null);
    assert.equal((await ok(user, name, { ...guess, currencyIsFallback: undefined })).data.id, first.data.id);

    await sql(`update public.user_contacts set preferred_currency = null where user_id = ${literal(user.id)}`);
    await ok(user, name, entry({ currency: "MXN" }));
    assert.equal(await preferred(), "MXN", "the first currency the user chose is stored, as before");
    await ok(user, name, entry({ currency: "USD", currencyIsFallback: true }));
    assert.equal(await preferred(), "MXN");
    assert.deepEqual((await rowsOf(user.id)).map(({ currency }) => currency).sort(), ["MXN", "USD", "USD"]);
  }
});

test("contracts: \"email-import-review-inspect\" shows a pending receipt review only for its token, without evidence or a saved transaction", { timeout: 120_000 }, async () => {
  const user = await actor();
  const token = randomBytes(32).toString("base64url");
  const eventId = randomUUID();
  const reviewId = randomUUID();
  const evidence = `Recibo ${randomUUID()} PANADERIA SOL TOTAL 12,50`;
  await sql(`
    insert into public.email_import_events (id, provider_email_id, sender_email, normalized_sender_email, user_id, status, result)
    values (${literal(eventId)}, ${literal(randomUUID())}, 'receipts@example.test', 'receipts@example.test',
      ${literal(user.id)}, 'awaiting_review', '{"emailSummary":{"subjectLine":"Su recibo"}}'::jsonb);
    insert into public.email_import_reviews (id, email_import_event_id, user_id, token_hash, expires_at)
    values (${literal(reviewId)}, ${literal(eventId)}, ${literal(user.id)},
      ${literal(createHash("sha256").update(token).digest("hex"))}, now() + interval '1 day');
    insert into public.email_import_review_items (review_id, source_index, candidate, evidence_text, issues, options,
      save_idempotency_key, evidence_expires_at)
    values (${literal(reviewId)}, 0,
      '{"type":"expense","amount":12.5,"merchant":"Panadería Sol","date":"${date}","category":"groceries"}'::jsonb,
      ${literal(evidence)}, '[{"field":"currency"}]'::jsonb, '[]'::jsonb, ${literal(randomUUID())}, now() + interval '1 hour');
  `);
  const inspect = (body) => call(null, "email-import-review-inspect", body, { token: undefined });

  const shown = await inspect({ reviewId, token });
  assert.equal(shown.status, 200, shown.text.slice(0, 200));
  assert.deepEqual([shown.body.status, shown.body.source.subjectLine], ["pending", "Su recibo"]);
  assert.deepEqual(shown.body.items.map(({ saveStatus, transactionId, transaction }) => [saveStatus, transactionId, transaction.currency]),
    [["pending", null, undefined]], "an unresolved currency is shown as unresolved, never defaulted");
  assert(!shown.text.includes(evidence), "email evidence never leaves the database");

  for (const body of [{ reviewId, token: randomBytes(32).toString("base64url") }, { reviewId: randomUUID(), token }]) {
    const denied = await inspect(body);
    assert.deepEqual([denied.status, denied.body], [404, { status: "invalid" }]);
  }
  assert.deepEqual(await sqlJson(`select r.status, i.save_status from public.email_import_reviews r
    join public.email_import_review_items i on i.review_id = r.id where r.id = ${literal(reviewId)}`),
  [{ status: "pending", save_status: "pending" }], "inspection is read-only");

  await sql(`update public.email_import_reviews set expires_at = now() - interval '1 minute' where id = ${literal(reviewId)}`);
  assert.equal((await inspect({ reviewId, token })).body.status, "expired");
  assert.deepEqual(await sqlJson(`select status, (result->>'reviewExpired')::boolean as expired from public.email_import_events
    where id = ${literal(eventId)}`), [{ status: "processed", expired: true }]);
  assert.deepEqual(await rowsOf(user.id), [], "an expired review saves nothing");
});

test("regression: \"email-import-review-inspect\" asks where to save once the user has left the review's Space, offering only Personal and their Spaces", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const leftSpace = await sharedSpace(owner, [member], { name: "Piso compartido" });
  const ownSpace = await sharedSpace(member, [], { name: "Familie Müller" });
  const token = randomBytes(32).toString("base64url");
  const eventId = randomUUID();
  const reviewId = randomUUID();
  await sql(`
    insert into public.email_import_events (id, provider_email_id, sender_email, normalized_sender_email, user_id, status, result)
    values (${literal(eventId)}, ${literal(randomUUID())}, 'receipts@example.test', 'receipts@example.test',
      ${literal(member.id)}, 'awaiting_review',
      ${literal(JSON.stringify({ importContext: { householdId: leftSpace, isPortfolio: false, accountId: null } }))}::jsonb);
    insert into public.email_import_reviews (id, email_import_event_id, user_id, token_hash, expires_at)
    values (${literal(reviewId)}, ${literal(eventId)}, ${literal(member.id)},
      ${literal(createHash("sha256").update(token).digest("hex"))}, now() + interval '1 day');
    insert into public.email_import_review_items (review_id, source_index, candidate, evidence_text, issues, options,
      save_idempotency_key, evidence_expires_at)
    values (${literal(reviewId)}, 0,
      '{"type":"expense","amount":12.5,"currency":"EUR","merchant":"Panadería Sol","date":"${date}","category":"groceries","heldForDestination":true}'::jsonb,
      '', '[]'::jsonb, '[]'::jsonb, ${literal(randomUUID())}, now() + interval '1 hour');
  `);
  const inspect = async () => {
    const reply = await call(null, "email-import-review-inspect", { reviewId, token }, { token: undefined });
    assert.equal(reply.status, 200, reply.text.slice(0, 200));
    return reply;
  };

  const asMember = await inspect();
  assert.equal(asMember.body.actionRequired, undefined, "a member saves to the Space without being asked");
  assert.equal(asMember.body.destinations, undefined);

  await sql(`delete from public.household_members where household_id = ${literal(leftSpace)} and user_id = ${literal(member.id)}`);
  const left = await inspect();
  assert.equal(left.body.status, "pending", "the review and its transaction stay available");
  assert.equal(left.body.actionRequired, "choose_destination");
  assert.deepEqual(left.body.destinations, [
    { id: "personal", kind: "personal", name: null },
    { id: ownSpace, kind: "space", name: "Familie Müller" },
  ], "never the Space the user left, nor anyone else's");
  assert.deepEqual(left.body.items.map(({ saveStatus, transaction }) => [saveStatus, transaction.merchant]), [["pending", "Panadería Sol"]]);
  assert(!left.text.includes("heldForDestination"), "the review's internal marker is not shown");
  assert.deepEqual(await sqlJson(`select r.status, i.save_status from public.email_import_reviews r
    join public.email_import_review_items i on i.review_id = r.id where r.id = ${literal(reviewId)}`),
  [{ status: "pending", save_status: "pending" }], "inspection is read-only");
  assert.deepEqual(await rowsOf(member.id), [], "nothing was saved anywhere, Personal included");

  // An item an earlier attempt already saved stays where it is: with nothing
  // left to save, the review no longer asks for a destination.
  await sql(`update public.email_import_review_items set save_status = 'saved' where review_id = ${literal(reviewId)}`);
  const saved = await inspect();
  assert.deepEqual([saved.body.status, saved.body.actionRequired, saved.body.items[0].saveStatus],
    ["pending", undefined, "saved"]);
});

test("contracts: \"file-import-maintenance\" runs for the scheduler only and is safe to repeat", { timeout: 60_000 }, async () => {
  const user = await actor();
  assert.equal((await call(user, "file-import-maintenance", {})).status, 403);
  for (let run = 0; run < 2; run++) {
    const reply = await call(null, "file-import-maintenance", {}, { headers: internal() });
    assert.equal(reply.status, 204, reply.text.slice(0, 200));
  }
});

// ── email-import-review-submit, live ──────────────────────────────────────
// The submit step calls no provider: it reads the stored review, saves through
// save-transactions-batch and records each item's outcome. These scenarios run
// the real Edge Function against the real database (the handler suite
// tests/email-import-review-submit-handler.test.mjs keeps the in-memory cases).

const submitReview = (review, body = {}) => call(null, "email-import-review-submit",
  { reviewId: review.reviewId, token: review.token, version: 1, ...body }, { token: undefined });
const decide = (review, choices) => ({
  decisions: review.itemIds.map((itemId, index) => choices[index] === "decline"
    ? { itemId, decline: true }
    : { itemId, optionIds: choices[index] }),
});
const currencyQuestion = (codes) => [{
  field: "currency", choices: codes.map((code) => ({ id: `issue:0:${code}`, value: code })),
}];
const heldItem = (overrides = {}) => ({
  candidate: { type: "expense", amount: 12.5, currency: "EUR", merchant: "Panadería Sol", date, category: "groceries",
    heldForDestination: true, ...overrides },
  issues: [], evidence: "",
});

async function seedReview(user, { importContext = {}, items }) {
  const reviewId = randomUUID();
  const eventId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const itemIds = items.map(() => randomUUID());
  const context = { householdId: null, isPortfolio: false, accountId: null, ...importContext };
  await sql(`
    insert into public.email_import_events (id, provider_email_id, sender_email, normalized_sender_email, user_id, status, result)
    values (${literal(eventId)}, ${literal(randomUUID())}, 'receipts@example.test', 'receipts@example.test',
      ${literal(user.id)}, 'awaiting_review',
      ${literal(JSON.stringify({ importContext: context, emailSummary: { subjectLine: "Tickets" } }))}::jsonb);
    insert into public.email_import_reviews (id, email_import_event_id, user_id, token_hash, expires_at)
    values (${literal(reviewId)}, ${literal(eventId)}, ${literal(user.id)},
      ${literal(createHash("sha256").update(token).digest("hex"))}, now() + interval '1 day');
    insert into public.email_import_review_items (id, review_id, source_index, candidate, evidence_text, issues, options,
      save_idempotency_key, evidence_expires_at)
    values ${items.map((item, index) => `(${literal(itemIds[index])}, ${literal(reviewId)}, ${index},
      ${literal(JSON.stringify(item.candidate))}::jsonb, ${literal(item.evidence ?? "")},
      ${literal(JSON.stringify(item.issues ?? []))}::jsonb, '[]'::jsonb,
      ${literal(`email-review-item:${randomUUID()}`)}, now() + interval '1 hour')`).join(",\n")};
  `);
  return { reviewId, eventId, token, itemIds };
}
const reviewState = async (review) => ({
  review: (await sqlJson(`select status, processing_attempt_count::int as attempts, last_error from public.email_import_reviews
    where id = ${literal(review.reviewId)}`))[0],
  event: (await sqlJson(`select status, result->'reviewSummary' as summary from public.email_import_events
    where id = ${literal(review.eventId)}`))[0],
  items: await sqlJson(`select save_status, save_result->>'id' as saved_id, save_result->>'code' as code
    from public.email_import_review_items where review_id = ${literal(review.reviewId)} order by source_index`),
});

// Holds a lock in an open transaction while `request` is in flight, waits until
// the request is genuinely blocked behind it, runs `whileBlocked`, then commits.
async function overlapWithLock(lockSql, fixtureId, request, whileBlocked) {
  const lock = spawn("psql", [...localPsqlArgs(), "-v", `fixture_id=${fixtureId}`], { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(lock, "close");
  const lines = createInterface({ input: lock.stdout })[Symbol.asyncIterator]();
  let pending;
  try {
    lock.stdin.write(`begin;
      set local statement_timeout = '30s';
      set local idle_in_transaction_session_timeout = '60s';
      set local application_name = 'moneko-automation-lock';
      ${lockSql}
    `);
    assert.equal((await lines.next()).value, fixtureId);
    pending = request();
    const deadline = Date.now() + 20_000;
    let waiting = 0;
    while (waiting < 1 && Date.now() < deadline) {
      waiting = Number(await sql(`with recursive blocked(pid) as (
          select pid from pg_stat_activity where application_name = 'moneko-automation-lock'
          union
          select a.pid from pg_stat_activity a join blocked b on b.pid = any(pg_blocking_pids(a.pid))
        ) select count(*) - 1 from blocked`));
      if (waiting < 1) await delay(50);
    }
    assert.equal(waiting >= 1, true, "the request must be queued behind the fixture's lock");
    await whileBlocked();
    lock.stdin.end("commit;\n");
    assert.equal((await closed)[0], 0);
    return await pending;
  } finally {
    if (lock.exitCode === null && lock.signalCode === null) lock.kill();
    await closed;
    await pending?.catch(() => {});
  }
}

test("regression: \"email-import-review-submit\" saves each answered item once, in its chosen currency, and reports only what is stored", { timeout: 240_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const eur = await wallet(user);
  const review = await seedReview(user, {
    importContext: { accountId: eur.id },
    items: [
      { candidate: { type: "expense", amount: 12.5, merchant: "Panadería Sol", date, category: "groceries" },
        evidence: "Panadería Sol — Ticket 0042 — Importe total 12.50", issues: currencyQuestion(["EUR", "JPY"]) },
      { candidate: { type: "expense", amount: 1280, merchant: "セブンイレブン", date, category: "groceries" },
        evidence: "セブンイレブン 新宿店 合計 1280 円", issues: currencyQuestion(["JPY", "EUR"]) },
      { candidate: { type: "expense", amount: 99, merchant: "Never Wanted", date, category: "groceries", currency: "EUR" },
        evidence: "Never Wanted 99.00 EUR" },
    ],
  });

  // Nothing is saved for a stale version, a foreign answer, a missing answer or an answer outside the stored choices.
  assert.equal((await submitReview(review, { ...decide(review, [["issue:0:EUR"], ["issue:0:JPY"], "decline"]), version: 2 })).status, 409);
  for (const choices of [[["issue:0:USD"], ["issue:0:JPY"], "decline"], [[], ["issue:0:JPY"], "decline"]]) {
    assert.deepEqual((await submitReview(review, decide(review, choices))).body, { status: "invalid" });
  }
  assert.equal((await submitReview(review, { decisions: [{ itemId: randomUUID(), optionIds: ["issue:0:EUR"] }] })).status, 400);
  assert.deepEqual(await rowsOf(user.id), []);
  assert.equal((await reviewState(review)).review.status, "pending");

  const done = await submitReview(review, decide(review, [["issue:0:EUR"], ["issue:0:JPY"], "decline"]));
  assert.equal(done.status, 200, done.text.slice(0, 300));
  assert.equal(done.body.status, "completed");
  assert(!done.text.includes("Ticket 0042"), "email evidence never leaves the database");

  const stored = await rowsOf(user.id);
  assert.deepEqual(stored.map(({ currency, amount_cents, account_id, household_id }) => [currency, amount_cents, account_id, household_id]), [
    ["EUR", 1250, eur.id, null],
    ["JPY", 128_000, null, null], // never bound to the EUR import wallet
  ]);
  assert.equal(await walletBalance(user, eur.id), 10_000 - 1250, "only the EUR receipt moves the EUR wallet");
  assert.deepEqual(done.body.items.map(({ saveStatus, transactionId }) => [saveStatus, transactionId ?? null]),
    [["saved", stored[0].id], ["saved", stored[1].id], ["declined", null]],
    "each item reports the transaction that exists");
  assert.deepEqual(await sqlJson(`select count(*)::int as n from public.expenses where import_request_key like 'email-review-item:%' and user_id = ${literal(user.id)}`),
    [{ n: 2 }]);
  const state = await reviewState(review);
  assert.deepEqual([state.review.status, state.event.status, state.items.map(({ save_status }) => save_status)],
    ["completed", "processed", ["saved", "saved", "declined"]]);
  assert.deepEqual({ ...state.event.summary }, { savedCount: 2, duplicateCount: 0, declinedCount: 1, failedCount: 0 });

  // A finished review is only shown again; another user's rows and wallet are untouched.
  const replay = await submitReview(review, decide(review, [["issue:0:EUR"], ["issue:0:JPY"], "decline"]));
  assert.equal(replay.body.status, "completed");
  assert.equal((await rowsOf(user.id)).length, 2);
  assert.deepEqual(await rowsOf(other.id), []);
});

test("regression: \"email-import-review-submit\" with a refused, a duplicate and a valid item stores only the valid one and does not call the review complete", { timeout: 240_000 }, async () => {
  const user = await actor();
  // A transaction the user already has: same type, day, amount, currency, category and description.
  const existing = await ok(user, "save-expense", {
    userId: user.id, amount: 20, category: "groceries", categoryAlreadyResolved: true, currency: "EUR", date, accountId: null,
    idempotencyKey: randomUUID(), clientMutationId: randomUUID(),
  });
  const review = await seedReview(user, { items: [
    heldItem({ amount: 8.4, merchant: "Kiosk Ost" }),
    heldItem({ currency: "XYZ", amount: 3 }), // a currency Moneko does not record is refused, never replaced
    heldItem({ amount: 20, merchant: "Same as the one saved by hand" }),
    heldItem({ amount: 5.1, currency: "USD", merchant: "Deli" }),
  ] });

  const reply = await submitReview(review, decide(review, [[], [], [], []]));
  assert.equal(reply.status, 200, reply.text.slice(0, 300));
  assert.equal(reply.body.status, "failed", "a refused item makes the review failed, not completed");
  const stored = await rowsOf(user.id);
  assert.deepEqual(stored.map(({ currency, amount_cents }) => [currency, amount_cents]),
    [["USD", 510], ["EUR", 840], ["EUR", 2000]],
    "the refused currency stored nothing; the duplicate stored nothing new");
  assert(stored.some(({ id }) => id === existing.data.id));
  const state = await reviewState(review);
  assert.deepEqual(state.items.map(({ save_status }) => save_status), ["saved", "failed", "duplicate", "saved"]);
  assert.deepEqual(reply.body.items.map(({ saveStatus, transactionId }) => [saveStatus, transactionId ?? null]), [
    ["saved", stored.find(({ amount_cents }) => amount_cents === 840).id], ["failed", null], ["duplicate", null],
    ["saved", stored.find(({ amount_cents }) => amount_cents === 510).id],
  ], "only stored transactions are reported with an id");
  assert.deepEqual([state.review.status, state.event.status], ["failed", "failed"]);
  assert.deepEqual({ ...state.event.summary }, { savedCount: 2, duplicateCount: 1, declinedCount: 0, failedCount: 1 });

  const again = await submitReview(review, decide(review, [[], [], [], []]));
  assert.equal(again.body.status, "failed");
  assert.equal((await rowsOf(user.id)).length, 3, "a terminal review saves nothing more");
});

test("regression: leaving the Space between the claim and the save keeps the review pending, saves nothing in the Space, and saves once to the chosen destination", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const space = await sharedSpace(owner, [member], { name: "Piso compartido" });
  const review = await seedReview(member, { importContext: { householdId: space }, items: [
    heldItem({ amount: 7.25 }), heldItem({ amount: 3.5, merchant: "Kiosk Ost" }),
  ] });

  // Hold the first item's row: the submission has claimed the review and is
  // about to mark the item, so the user leaves the Space at exactly that point.
  const interrupted = await overlapWithLock(
    "select id from public.email_import_review_items where id = :'fixture_id' for update;", review.itemIds[0],
    () => submitReview(review, decide(review, [[], []])),
    () => sql(`delete from public.household_members where household_id = ${literal(space)} and user_id = ${literal(member.id)}`),
  );
  assert.equal(interrupted.status, 200, interrupted.text.slice(0, 300));
  assert.equal(interrupted.body.status, "pending", "the review stays open with its transactions");
  assert.equal(interrupted.body.actionRequired, "choose_destination");
  assert(!interrupted.body.destinations.some(({ id }) => id === space), "the Space they left is not offered");
  assert.deepEqual(await rowsOf(member.id), [], "nothing was saved: not in the Space, not in Personal");
  assert.deepEqual(await sqlJson(`select id from public.expenses where household_id = ${literal(space)}`), []);
  const held = await reviewState(review);
  assert.deepEqual([held.review.status, held.review.last_error, held.event.status],
    ["pending", "DESTINATION_UNAVAILABLE", "awaiting_review"], "not retried, not finalized");

  const chosen = await submitReview(review, { ...decide(review, [[], []]), destinationId: "personal" });
  assert.equal(chosen.status, 200, chosen.text.slice(0, 300));
  assert.equal(chosen.body.status, "completed");
  assert.deepEqual((await rowsOf(member.id)).map(({ amount_cents, household_id }) => [amount_cents, household_id]),
    [[350, null], [725, null]], "each item exists once, in Personal");
  assert.deepEqual(await sqlJson(`select id from public.expenses where household_id = ${literal(space)}`), []);
  assert.deepEqual((await reviewState(review)).items.map(({ save_status }) => save_status), ["saved", "saved"]);
  assert.equal((await submitReview(review, { ...decide(review, [[], []]), destinationId: "personal" })).body.status, "completed");
  assert.equal((await rowsOf(member.id)).length, 2, "a repeated submission stores nothing more");
});

test("regression: \"email-import-review-submit\" refuses a review of more than 100 items before claiming or saving anything", { timeout: 240_000 }, async () => {
  const user = await actor();
  const review = await seedReview(user, { items: Array.from({ length: 101 }, (_, index) => heldItem({ amount: 1 + index })) });
  const reply = await submitReview(review, decide(review, review.itemIds.map(() => [])));
  assert.notEqual(reply.status, 200, "an oversized review is never saved");
  assert.deepEqual(await rowsOf(user.id), []);
  const state = await reviewState(review);
  assert.deepEqual([state.review.status, state.review.attempts, state.event.status], ["pending", 0, "awaiting_review"]);
  assert(state.items.every(({ save_status }) => save_status === "pending"));
});

// ── save-wallet-transaction (iOS Wallet / notification shortcut and the Android
// listener's save step), live. No model key is configured, so the category
// falls back the way a provider outage does; everything else is the real path.

const walletCapture = (overrides = {}, transaction = {}) => ({
  captureSource: "ios_wallet_shortcut",
  idempotencyKey: `ios:${randomUUID()}`,
  clientCreatedAt: `${date}T09:30:00Z`,
  transaction: { amount: 23.4, currency: "EUR", merchantName: "Mercadona", date, ...transaction },
  ...overrides,
});
const captureEvents = (userId) => sqlJson(`select status, expense_id from public.wallet_capture_events
  where user_id = ${literal(userId)} order by created_at`);

test("contracts: \"save-wallet-transaction\" stores a capture once, only in a matching wallet, and replays return the stored row", { timeout: 240_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const eur = await wallet(user);
  const foreign = await wallet(other);

  assert.equal((await refused(user, "save-wallet-transaction", walletCapture({ accountId: eur.id }), 403)).code, "SUBSCRIPTION_REQUIRED");
  assert.deepEqual(await rowsOf(user.id), [], "an unentitled capture saves nothing");
  await grantPlus(user.id);

  for (const [body, status, what] of [
    [walletCapture({ captureSource: "bogus" }), 400, "unknown source"],
    [walletCapture({}, { amount: 0 }), 400, "zero amount"],
    [walletCapture({ accountId: "nope" }), 400, "malformed wallet id"],
    [walletCapture({ accountId: foreign.id }), 400, "another user's wallet"],
    [walletCapture({}, { currency: "XYZ" }), 400, "an unsupported currency"],
  ]) {
    const reply = await call(user, "save-wallet-transaction", body);
    assert.equal(reply.status, status, `${what}: ${reply.status} ${reply.text.slice(0, 200)}`);
    assert.notEqual(reply.body?.success, true, what);
  }
  assert.deepEqual(await rowsOf(user.id), []);
  assert.deepEqual(await captureEvents(user.id), [], "refused captures leave no claim behind");
  assert.equal(await walletBalance(user, eur.id), 10_000);
  assert.equal(await walletBalance(other, foreign.id), 10_000);

  const body = walletCapture({ accountId: eur.id });
  const saved = await ok(user, "save-wallet-transaction", body);
  assert.deepEqual([saved.success, saved.duplicate, saved.data.currency, saved.data.amount_cents], [true, false, "EUR", 2340]);
  const [row] = await rowsOf(user.id);
  assert.deepEqual([row.id, row.type, row.amount_cents, row.currency, row.account_id, row.household_id, row.category],
    [saved.data.id, "expense", 2340, "EUR", eur.id, null, saved.data.category], "the reply describes the stored row");
  assert.equal(await walletBalance(user, eur.id), 10_000 - 2340);
  assert.deepEqual(await captureEvents(user.id), [{ status: "saved", expense_id: row.id }]);

  const replay = await ok(user, "save-wallet-transaction", body);
  assert.deepEqual([replay.duplicate, replay.data.id], [true, row.id]);
  const concurrent = await Promise.all([1, 2, 3].map(() => call(user, "save-wallet-transaction", body)));
  for (const { status, body: reply } of concurrent) {
    assert(status === 200 || status === 409, `${status}`);
    if (status === 200) assert.equal(reply.data.id, row.id);
  }
  assert.equal((await rowsOf(user.id)).length, 1, "a redelivered capture is one transaction");
  assert.equal(await walletBalance(user, eur.id), 10_000 - 2340);

  const income = await ok(user, "save-wallet-transaction", walletCapture({ accountId: eur.id },
    { type: "income", amount: 100, merchantName: "Employer" }));
  assert.equal(income.data.amount_cents, 10_000);
  assert.deepEqual((await rowsOf(user.id)).map(({ type, amount_cents }) => [type, amount_cents]), [["expense", 2340], ["income", 10_000]]);
  assert.equal(await walletBalance(user, eur.id), 10_000 - 2340 + 10_000);
});

test("regression: a \"save-wallet-transaction\" capture whose wallet was archived or deleted is saved once, with no wallet, even beside an active primary wallet", { timeout: 240_000 }, async () => {
  const user = await actor();
  await grantPlus(user.id);
  const primary = await wallet(user);
  const removed = [["archive-wallet", await wallet(user)], ["delete-wallet", await wallet(user)]];
  for (const [remove, { id: accountId }] of removed) {
    const known = new Set((await rowsOf(user.id)).map(({ id }) => id));
    await ok(user, remove, { accountId, confirmDestructiveDelete: true });
    const body = walletCapture({ accountId });
    const saved = await ok(user, "save-wallet-transaction", body);
    assert.equal((await ok(user, "save-wallet-transaction", body)).data.id, saved.data.id);
    const added = (await rowsOf(user.id)).filter(({ id }) => !known.has(id));
    assert.deepEqual(added.map(({ id, account_id, currency, amount_cents }) => [id, account_id, currency, amount_cents]),
      [[saved.data.id, null, "EUR", 2340]], remove);
  }
  assert.equal(await walletBalance(user, primary.id), 10_000, "the primary wallet does not stand in");
});

test("regression: a \"save-wallet-transaction\" capture replayed after leaving its Space says it was saved; one never stored is saved to Personal with no wallet", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const user = await actor();
  const householdId = await sharedSpace(owner, [user]);
  await grantPlus(user.id);
  const body = walletCapture({ householdId });
  await ok(user, "save-wallet-transaction", body);
  const before = await rowsOf(user.id);
  assert.deepEqual(before.map((row) => row.household_id), [householdId]);
  assert.equal((await user.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", user.id).select("id")).data.length, 1);
  assert.deepEqual(await refused(user, "save-wallet-transaction", body, 403), {
    success: false, code: "SAVED_NOT_ACCESSIBLE",
    error: "This was already saved in a Space you can no longer access.",
  });
  assert.deepEqual(await rowsOf(user.id), before);
  const unsaved = walletCapture({ householdId }, { amount: 5 });
  const saved = await ok(user, "save-wallet-transaction", unsaved);
  assert.equal((await ok(user, "save-wallet-transaction", unsaved)).data.id, saved.data.id);
  assert.deepEqual((await rowsOf(user.id)).filter(({ id }) => id !== before[0].id)
    .map(({ id, household_id, account_id, amount_cents }) => [id, household_id, account_id, amount_cents]),
  [[saved.data.id, null, null, 500]]);
});

test("regression: a \"classify-notification-capture\" notification replayed after leaving its Space says it was saved; one never stored is read for Personal", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const user = await actor();
  const householdId = await sharedSpace(owner, [user]);
  await grantPlus(user.id);
  // Local has no model, so the classified capture is stored the way
  // classify-notification-capture sends it: same source, same derived key.
  const notified = capture({ householdId });
  await ok(user, "save-wallet-transaction", {
    ...walletCapture({ householdId }),
    captureSource: "android_notification_listener",
    idempotencyKey: `${notified.idempotencyKey}|transaction`,
  });
  const before = await rowsOf(user.id);
  assert.deepEqual(before.map((row) => row.household_id), [householdId]);
  assert.equal((await user.client.from("household_members").delete()
    .eq("household_id", householdId).eq("user_id", user.id).select("id")).data.length, 1);
  assert.deepEqual(await refused(user, "classify-notification-capture", notified, 403), {
    success: false, code: "SAVED_NOT_ACCESSIBLE",
    error: "This was already saved in a Space you can no longer access.",
  });
  assert.deepEqual(await claims(user.id), [], "a capture already stored is not claimed or sent to a model");
  // Local has no model: being asked to retry says it was not refused.
  const unsaved = await call(user, "classify-notification-capture", capture({ householdId }));
  assert.deepEqual([unsaved.status, unsaved.body.code], [503, "CLASSIFICATION_RETRYABLE"]);
  assert.deepEqual(await rowsOf(user.id), before);
});

test("regression: \"save-wallet-transaction\" never stores a guessed currency when the capture and the account name none", {
  timeout: 240_000,
}, async (t) => {
  const user = await actor();
  await grantPlus(user.id);
  const [contact] = await sqlJson(`select preferred_currency, wallet_capture_enabled from public.user_contacts where user_id = ${literal(user.id)}`);
  t.diagnostic(`new user's contact row: ${JSON.stringify(contact)}`);
  // Neither the capture nor the user's contact names a currency.
  const reply = await call(user, "save-wallet-transaction", walletCapture({}, { currency: undefined }));
  t.diagnostic(`no currency anywhere: ${reply.status} ${reply.text.slice(0, 300)}`);
  assert.notEqual(reply.body?.success, true, "a capture with no currency evidence is refused");
  assert.deepEqual(await rowsOf(user.id), []);
  await sql(`insert into public.user_contacts (user_id, wallet_capture_enabled) values (${literal(user.id)}, true)
    on conflict (user_id) do update set preferred_currency = null, wallet_capture_enabled = true`);
  const noPreference = await call(user, "save-wallet-transaction", walletCapture({}, { currency: undefined }));
  t.diagnostic(`contact without a preferred currency: ${noPreference.status} ${noPreference.text.slice(0, 300)}`);
  assert.notEqual(noPreference.body?.success, true, "a missing preferred currency never becomes USD");
  assert.deepEqual(await rowsOf(user.id), []);

  // The user's preferred currency is the documented default when the capture states none.
  await sql(`update public.user_contacts set preferred_currency = 'JPY' where user_id = ${literal(user.id)}`);
  const defaulted = await ok(user, "save-wallet-transaction", walletCapture({}, { currency: undefined, amount: 500 }));
  assert.equal(defaulted.data.currency, "JPY");
  assert.deepEqual((await rowsOf(user.id)).map(({ currency, amount_cents }) => [currency, amount_cents]), [["JPY", 50_000]]);
});

for (const isPortfolio of [false, true]) {
  test(`regression: "save-wallet-transaction" does not store into a ${isPortfolio ? "Portfolio " : ""}Space the user leaves while the capture is being claimed`, {
    timeout: 240_000,
  }, async (t) => {
    const owner = await actor();
    const member = await actor();
    const space = await sharedSpace(owner, [member]);
    if (isPortfolio) await sql(`update public.households set is_portfolio = true where id = ${literal(space)}`);
    await grantPlus(member.id);
    const scope = `${space}:${isPortfolio ? "portfolio" : "household"}`;
    const body = walletCapture({ householdId: space, isPortfolio }, { amount: 17.77 });

    const reply = await overlapWithLock(
      `select :'fixture_id' from (select pg_advisory_xact_lock(hashtext(concat_ws('|', ${literal(member.id)}, ${literal(scope)}, 'expense', '1777'))::bigint)) s;`,
      randomUUID(),
      () => call(member, "save-wallet-transaction", body),
      () => sql(`delete from public.household_members where household_id = ${literal(space)} and user_id = ${literal(member.id)}`),
    );
    t.diagnostic(`${reply.status} ${reply.text.slice(0, 300)}`);
    const inSpace = await sqlJson(`select id, user_id from public.expenses where household_id = ${literal(space)}`);
    const claimed = await captureEvents(member.id);
    if (reply.body?.success === true) {
      // A success must be a real stored row, and a former member must not have written into the Space.
      assert.deepEqual(inSpace, [], "a capture saved after the user left the Space must not land in it");
    } else {
      assert.deepEqual(inSpace, []);
      assert(claimed.every(({ status }) => status !== "processing"), "a refused capture releases its claim");
    }
    assert.deepEqual(await rowsOf(member.id), [], "the interrupted attempt stores nothing");
    // The device sends it again: saved to Personal, with no wallet.
    const retried = await ok(member, "save-wallet-transaction", body);
    assert.deepEqual((await rowsOf(member.id)).map(({ id, household_id, account_id }) => [id, household_id, account_id]),
      [[retried.data.id, null, null]]);
  });
}

// One payment, however it is reported. Local has no model, so a notification
// arrives the way classify-notification-capture sends it after reading it:
// from the internal service, with what the notice says beyond one amount.
const classifiedNotice = (userId, overrides, transaction) => ({
  ...walletCapture(overrides, { sourceAppLabel: "Bank", ...transaction }),
  captureSource: "ios_notification_shortcut",
  userId,
});
const saveClassified = (body) => ok(null, "save-wallet-transaction", body, { headers: internal() });

test("regression: \"save-wallet-transaction\" saves a purchase abroad once: Apple Pay's amount at the till and the bank's charged amount are one transaction in the charged amount", { timeout: 240_000 }, async () => {
  const user = await actor();
  await grantPlus(user.id);
  const pln = await wallet(user, "PLN");
  const eur = await wallet(user);

  const atTill = walletCapture({ accountId: pln.id }, { amount: 71, currency: "PLN", merchantName: "Żabka" });
  const till = await ok(user, "save-wallet-transaction", atTill);
  assert.deepEqual([till.duplicate, till.data.amount_cents, till.data.currency], [false, 7100, "PLN"]);
  assert.equal(await walletBalance(user, pln.id, "PLN"), 10_000 - 7100);

  const charged = classifiedNotice(user.id, { accountId: eur.id }, {
    amount: 16.09, currency: "EUR", merchantName: "Zabka Polska",
    originalAmount: 71, originalCurrency: "PLN", reportKind: "payment_confirmation",
  });
  const bank = await saveClassified(charged);
  assert.deepEqual([bank.duplicate, bank.data.id, bank.data.amount_cents, bank.data.currency],
    [true, till.data.id, 1609, "EUR"], "the bank's report joins the saved payment and corrects its amount");
  assert.deepEqual(await sqlJson(`select amount_cents, currency, account_id, original_amount_cents, original_currency
    from public.expenses where user_id = ${literal(user.id)}`), [{
    amount_cents: 1609, currency: "EUR", account_id: eur.id, original_amount_cents: 7100, original_currency: "PLN",
  }], "one transaction: the charged amount, with the merchant's amount beside it");
  assert.equal(await walletBalance(user, pln.id, "PLN"), 10_000, "the PLN wallet is no longer charged");
  assert.equal(await walletBalance(user, eur.id), 10_000 - 1609, "the EUR wallet carries the charge");
  assert.deepEqual((await captureEvents(user.id)).map(({ status }) => status), ["saved", "duplicate"]);

  // Either report sent again finds the one transaction.
  assert.equal((await ok(user, "save-wallet-transaction", atTill)).data.id, till.data.id);
  assert.equal((await saveClassified(charged)).data.id, till.data.id);
  assert.equal((await rowsOf(user.id)).length, 1);
});

test("regression: an Apple Pay payment abroad reaches \"save-wallet-transaction\" with the EUR wallet chosen in the settings and is saved in its own currency, never in that wallet", { timeout: 240_000 }, async () => {
  const user = await actor();
  await grantPlus(user.id);
  const eur = await wallet(user);
  const abroad = (amount) => walletCapture({ accountId: eur.id }, { amount, currency: "PLN", merchantName: "Żabka" });
  const stored = async (id) => (await rowsOf(user.id)).filter((row) => row.id === id)
    .map(({ amount_cents, currency, account_id }) => [amount_cents, currency, account_id]);

  const first = abroad(71);
  const till = await ok(user, "save-wallet-transaction", first);
  assert.deepEqual(await stored(till.data.id), [[7100, "PLN", null]], "no wallet holds PLN");
  assert.equal((await ok(user, "save-wallet-transaction", first)).data.id, till.data.id);
  assert.equal(await walletBalance(user, eur.id), 10_000, "a PLN amount never changes the EUR wallet");

  const pln = await wallet(user, "PLN");
  const second = await ok(user, "save-wallet-transaction", abroad(12));
  assert.deepEqual(await stored(second.data.id), [[1200, "PLN", pln.id]], "the primary PLN wallet takes it");
  assert.equal(await walletBalance(user, pln.id, "PLN"), 10_000 - 1200);

  // The bank's notice of the first payment then charges the EUR wallet.
  const bank = await saveClassified(classifiedNotice(user.id, { accountId: eur.id }, {
    amount: 16.09, currency: "EUR", merchantName: "Zabka Polska",
    originalAmount: 71, originalCurrency: "PLN", reportKind: "payment_confirmation",
  }));
  assert.deepEqual([bank.duplicate, bank.data.id], [true, till.data.id]);
  assert.deepEqual(await stored(till.data.id), [[1609, "EUR", eur.id]]);
  assert.equal(await walletBalance(user, eur.id), 10_000 - 1609);
  assert.equal((await rowsOf(user.id)).length, 2);
});

test("regression: \"save-wallet-transaction\" corrects a purchase abroad that is split in a Space to the charged amount, together with each member's share", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const user = await actor();
  const householdId = await sharedSpace(owner, [user]);
  await grantPlus(user.id);
  const eur = (await ok(owner, "save-wallet", { name: "Shared EUR", currency: "EUR", openingBalanceCents: 10_000, householdId })).data;
  const expense = () => sqlJson(`select amount_cents, currency, account_id, household_id, original_amount_cents, original_currency,
    split_group_id is not null as split from public.expenses where user_id = ${literal(user.id)} and deleted_at is null`);
  const shares = (id) => sqlJson(`select g.currency, g.total_amount_cents, l.amount_cents, l.is_settled
    from public.expense_split_lines l join public.expense_split_groups g on g.id = l.split_group_id
    where g.expense_id = ${literal(id)} order by l.amount_cents desc`);

  const till = await ok(user, "save-wallet-transaction",
    walletCapture({ householdId }, { amount: 71, currency: "PLN", merchantName: "Żabka" }));
  assert.deepEqual([till.duplicate, till.data.amount_cents, till.data.currency], [false, 7100, "PLN"]);
  assert.deepEqual(await expense(), [{ amount_cents: 7100, currency: "PLN", account_id: null, household_id: householdId,
    original_amount_cents: null, original_currency: null, split: true }], "a Space capture is split between its members");
  assert.deepEqual(await shares(till.data.id), [
    { currency: "PLN", total_amount_cents: 7100, amount_cents: 3550, is_settled: false },
    { currency: "PLN", total_amount_cents: 7100, amount_cents: 3550, is_settled: false },
  ]);

  const charged = classifiedNotice(user.id, { householdId, accountId: eur.id }, {
    amount: 16.09, currency: "EUR", merchantName: "Zabka Polska",
    originalAmount: 71, originalCurrency: "PLN", reportKind: "payment_confirmation",
  });
  const bank = await saveClassified(charged);
  assert.deepEqual([bank.duplicate, bank.data.id, bank.data.amount_cents, bank.data.currency],
    [true, till.data.id, 1609, "EUR"], "the bank's report joins the saved payment and corrects it");
  assert.deepEqual(await expense(), [{ amount_cents: 1609, currency: "EUR", account_id: eur.id, household_id: householdId,
    original_amount_cents: 7100, original_currency: "PLN", split: true }]);
  assert.deepEqual(await shares(till.data.id), [
    { currency: "EUR", total_amount_cents: 1609, amount_cents: 805, is_settled: false },
    { currency: "EUR", total_amount_cents: 1609, amount_cents: 804, is_settled: false },
  ], "each member's share follows the charged amount");
  assert.deepEqual((await captureEvents(user.id)).map(({ status }) => status), ["saved", "duplicate"]);

  // Either report sent again finds the one transaction and changes nothing.
  assert.equal((await saveClassified(charged)).data.id, till.data.id);
  assert.equal((await expense()).length, 1);
  assert.equal((await shares(till.data.id)).length, 2);
});

test("regression: \"save-wallet-transaction\" saves one payment once when one app sends two kinds of notice about it, and a repeated notice as another purchase", { timeout: 240_000 }, async () => {
  const user = await actor();
  await grantPlus(user.id);
  const cny = await wallet(user, "CNY");
  const notice = (reportKind, at) => classifiedNotice(user.id,
    { accountId: cny.id, clientCreatedAt: `${date}T09:30:${at}Z` },
    { amount: 35, currency: "CNY", merchantName: "便利蜂", sourceAppLabel: "支付宝", reportKind });

  const payment = await saveClassified(notice("payment_confirmation", "00"));
  assert.equal(payment.duplicate, false);
  const card = await saveClassified(notice("account_movement", "05"));
  assert.deepEqual([card.duplicate, card.data.id], [true, payment.data.id], "a card notice about the same payment");
  const again = await saveClassified(notice("payment_confirmation", "40"));
  assert.equal(again.duplicate, false, "the same kind of notice again is another purchase");
  assert.notEqual(again.data.id, payment.data.id);
  const cardAgain = await saveClassified(notice("account_movement", "45"));
  assert.deepEqual([cardAgain.duplicate, cardAgain.data.id], [true, again.data.id]);

  assert.deepEqual((await rowsOf(user.id)).map(({ amount_cents, currency }) => [amount_cents, currency]),
    [[3500, "CNY"], [3500, "CNY"]]);
  assert.equal(await walletBalance(user, cny.id, "CNY"), 10_000 - 2 * 3500);
});

test("regression: unlabelled iOS notices at \"save-wallet-transaction\" pair by original time and different known kinds only", { timeout: 240_000 }, async () => {
  const user = await actor();
  await grantPlus(user.id);
  const cny = await wallet(user, "CNY");
  const notice = (reportKind, at) => classifiedNotice(user.id, { accountId: cny.id }, {
    packageName: "ios.notification.shortcut", sourceAppLabel: null, merchantName: null,
    merchantEntityType: "unknown", note: "通知自动记账", amount: 10, currency: "CNY",
    reportKind, notificationPostTime: `${date}T09:${at}Z`,
  });
  const first = notice("activity_alert", "20:00");
  const debit = await saveClassified(first);
  const card = await saveClassified(notice("account_movement", "20:30"));
  assert.deepEqual([card.duplicate, card.data.id], [true, debit.data.id]);
  assert.equal((await saveClassified(first)).data.id, debit.data.id);
  for (const [kind, at] of [
    ["activity_alert", "20:01"], [null, "20:02"], ["account_movement", "20:32"],
  ]) {
    assert.equal((await saveClassified(notice(kind, at))).duplicate, false);
  }
  const rows = await sqlJson(`select merchant, raw_text, currency, amount_cents, account_id
    from public.expenses where user_id = ${literal(user.id)}`);
  assert.equal(rows.length, 4);
  assert(rows.every((row) => row.merchant === null && row.raw_text === "通知自动记账" &&
    row.currency === "CNY" && row.amount_cents === 1000 && row.account_id === cny.id));
  assert.equal(await walletBalance(user, cny.id, "CNY"), 6000);
});

// ── provider-fed entry points: they boot and fail closed with no provider, signature or key ──

test("contracts: the provider-fed entry points boot and persist nothing without a verified provider message", { timeout: 240_000 }, async (t) => {
  const user = await actor();
  const before = (await rowsOf(user.id)).length;
  const probes = [
    ["analyze-expense", user, { text: "lunch 12 EUR", currency: "EUR" }],
    ["analyze-expense", null, { text: "lunch 12 EUR" }],
    ["telegram-ai-bot", null, { update_id: 1, message: { message_id: 1, chat: { id: 1 }, text: "spent 5 eur" } }],
    ["twilio-whatsapp-ai-bot", null, "From=whatsapp%3A%2B15550001111&Body=spent+5+eur&MessageSid=SMsynthetic"],
    ["twilio-sms-receiver", null, "From=%2B15550001111&Body=hello&MessageSid=SMsynthetic"],
    ["resend-inbound-webhook", null, { type: "email.received", data: { email_id: randomUUID(), from: "a@example.test", to: ["b@example.test"] } }],
  ];
  for (const [name, caller, body] of probes) {
    const headers = typeof body === "string" ? { "content-type": "application/x-www-form-urlencoded" } : {};
    const reply = await call(caller, name, body, { headers, token: caller ? undefined : undefined });
    t.diagnostic(`${name}${caller ? " (signed in)" : ""}: ${reply.status} ${reply.text.slice(0, 160)}`);
    assert.notEqual(reply.body?.success, true, `${name} must not report success`);
    assert(reply.status !== 404 && reply.status < 600, `${name} responded`);
    // The SMS receiver only acknowledges (an empty TwiML reply); it must still serve.
    if (name === "twilio-sms-receiver") assert(reply.status === 200 && reply.text.includes("<Response>"), reply.text);
  }
  assert.equal((await rowsOf(user.id)).length, before);
  assert.deepEqual(await sqlJson(`select id from public.email_import_events where user_id = ${literal(user.id)}`), []);
});
