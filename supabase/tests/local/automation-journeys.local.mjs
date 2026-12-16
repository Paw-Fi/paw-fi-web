import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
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

test("contracts: \"classify-notification-capture\" refuses unentitled, disabled, malformed and foreign-scope captures before any claim or save", { timeout: 180_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const foreignWallet = await wallet(other);
  const foreignSpace = await sharedSpace(other, []);

  assert.equal((await call(null, "classify-notification-capture", capture())).status, 401);
  await refused(user, "classify-notification-capture", "{", 400);
  await refused(user, "classify-notification-capture", capture({ idempotencyKey: undefined }), 400);
  await refused(user, "classify-notification-capture", capture({ notification: { packageName: "bad package!", text: "x" } }), 400);
  assert.equal((await call(user, "classify-notification-capture", undefined, { method: "GET" })).status, 405);
  assert.equal((await refused(user, "classify-notification-capture", capture(), 403)).code, "SUBSCRIPTION_REQUIRED");

  await grantPlus(user.id);
  for (const [overrides, error] of [
    [{ householdId: "nope" }, "Valid household id required"],
    [{ householdId: foreignSpace }, "Destination scope is not accessible"],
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
