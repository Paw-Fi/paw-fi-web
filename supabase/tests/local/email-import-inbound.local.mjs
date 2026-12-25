import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { actor, call, grantPlus, literal, ok, sharedSpace, sqlJson, unwrap } from "./edge-http.mjs";
import { startProviderStub } from "./provider-stub.mjs";

// Inbound email import, end to end: a Resend "email.received" webhook, signed
// as Svix signs it, against the real resend-inbound-webhook Edge Function, its
// sender authorization, Plus check, Resend metadata and attachment reads,
// extraction and multilingual review, the save into PostgreSQL, the review
// and its email. Resend and the model are the deterministic loopback stub in
// provider-stub.mjs; no provider is reachable. Users set up the import the way
// the apps do (email-import-settings, email-import-sender-verify); Plus is
// granted by SQL as the store would. Stored rows are read back by SQL.
//
// Endpoints: "resend-inbound-webhook", "email-import-settings",
// "email-import-sender-verify", "email-import-review-inspect",
// "email-import-review-submit".

let stub;
before(async () => { stub = await startProviderStub(); });
after(async () => {
  if (stub?.unhandled.length) console.log("provider stub: unscripted requests", JSON.stringify(stub.unhandled));
  await stub?.close();
});

const INBOX = "files@inbound.moneko.io";
const rowsOf = (userId) => sqlJson(`select type, amount_cents, currency, account_id, household_id, date::text as date
  from public.expenses where user_id = ${literal(userId)} and deleted_at is null order by amount_cents`);
const eventsOf = (emailId) => sqlJson(`select user_id, status, error_text from public.email_import_events
  where provider_email_id = ${literal(emailId)} order by created_at`);
const reviewsOf = (userId) => sqlJson(`select r.id, r.status, count(i.id)::int as items
  from public.email_import_reviews r left join public.email_import_review_items i on i.review_id = r.id
  where r.user_id = ${literal(userId)} group by r.id, r.status order by r.created_at`);
const sentTo = (address) => stub.resend.sent.filter(({ to }) => [].concat(to).includes(address));
const unscripted = (marker) => stub.unhandled.filter((request) => request.marker === marker);

// A Plus user with email import enabled, as the app's settings screen saves it.
async function importUser({ householdId } = {}) {
  const user = await actor();
  await grantPlus(user.id);
  await ok(user, "email-import-settings", { action: "update_settings", enabled: true, ...(householdId ? { householdId } : {}) });
  return user;
}

// Resend's webhook for one received email; the stub serves its content.
async function deliver({ from, emailId, subject = "Receipt", signed = true, headers }) {
  const createdAt = new Date().toISOString();
  const body = JSON.stringify({
    type: "email.received",
    created_at: createdAt,
    data: { email_id: emailId, from, to: [INBOX], subject, created_at: createdAt },
  });
  return await call(null, "resend-inbound-webhook", body, { headers: headers ?? (signed ? stub.sign(body) : {}) });
}

const accept = (candidate) => ({ action: "accept", candidate, reasonCodes: [] });

test("email-import: a signed Japanese receipt is saved once to Personal and a redelivery is recognised as a duplicate", { timeout: 240_000 }, async () => {
  const user = await importUser();
  const marker = stub.marker();
  const text = `領収書 ${marker}\n2026年10月3日\nパン屋でのお買い物\n合計 1,280円\nお支払い: クレジットカード`;
  const transaction = { type: "expense", amount: 1280, currency: "JPY", date: "2026-10-03", category: "groceries" };
  stub.model.script(marker, {
    extract: () => [{ ...transaction, currencySource: "stated", currencyEvidence: "円" }],
    review: () => [accept({ ...transaction, typeEvidence: "お支払い: クレジットカード", dateEvidence: "2026年10月3日",
      amountEvidence: "合計 1,280円", currencyEvidence: "円" })],
  });
  const emailId = stub.resend.inbound({ text });

  const first = await deliver({ from: user.email, emailId, subject: "領収書" });
  assert.equal(first.status, 200, first.text.slice(0, 400));
  assert.deepEqual(first.body.deliveries.map(({ success, data }) => [success, data?.savedCount]), [[true, 1]]);
  assert.deepEqual(await rowsOf(user.id),
    [{ type: "expense", amount_cents: 128000, currency: "JPY", account_id: null, household_id: null, date: "2026-10-03" }]);
  assert.deepEqual((await eventsOf(emailId)).map(({ user_id, status }) => [user_id, status]), [[user.id, "processed"]]);
  assert.equal(sentTo(user.email).length, 1, "one follow-up email to the account");
  assert.deepEqual(unscripted(marker), []);

  const again = await deliver({ from: user.email, emailId, subject: "領収書" });
  assert.equal(again.status, 200, again.text.slice(0, 400));
  assert.deepEqual(again.body.deliveries.map(({ duplicate, status }) => [duplicate, status]), [[true, "processed"]]);
  assert.equal((await rowsOf(user.id)).length, 1, "a redelivered email stores nothing more");
  assert.equal(sentTo(user.email).length, 1, "and sends nothing more");
});

test("email-import: two equal tickets in one email are both saved, and the same email forwarded again adds none", { timeout: 240_000 }, async () => {
  const user = await importUser();
  const marker = stub.marker();
  const text = `Билеты ${marker}\n2026-10-03\nБилет на автобус 2,50 EUR\nБилет на автобус 2,50 EUR\nОплачено картой`;
  const ticket = { type: "expense", amount: 2.5, currency: "EUR", date: "2026-10-03", category: "transport" };
  stub.model.script(marker, {
    extract: () => [ticket, ticket].map((item) => ({ ...item, currencySource: "stated", currencyEvidence: "EUR" })),
    review: () => [ticket, ticket].map((item) => accept({ ...item, typeEvidence: "Оплачено картой", dateEvidence: "2026-10-03",
      amountEvidence: "2,50 EUR", currencyEvidence: "EUR" })),
  });
  const counts = async (emailId) => {
    const reply = await deliver({ from: user.email, emailId });
    assert.equal(reply.status, 200, reply.text.slice(0, 400));
    return reply.body.deliveries.map(({ data }) => [data?.savedCount, data?.duplicateCount]);
  };
  assert.deepEqual(await counts(stub.resend.inbound({ text })), [[2, 0]]);
  assert.deepEqual((await rowsOf(user.id)).map(({ amount_cents }) => amount_cents), [250, 250]);
  assert.deepEqual(await counts(stub.resend.inbound({ text })), [[0, 2]]);
  assert.equal((await rowsOf(user.id)).length, 2, "forwarded again, nothing is stored twice");
  assert.deepEqual(unscripted(marker), []);
});

test("email-import: a review email that fails once is retried by redelivery, which counts the earlier save as saved and stores each transaction once", { timeout: 240_000 }, async () => {
  const user = await importUser();
  const marker = stub.marker();
  const text = `إيصال ${marker}\nاشتراك شهري: 45.00 AED بتاريخ 2026-10-01\nرسوم توصيل: 12.00 AED بتاريخ 2026-10-02 أو 2026-10-03`;
  const monthly = { type: "expense", amount: 45, currency: "AED", date: "2026-10-01", category: "other" };
  const delivery = { type: "expense", amount: 12, currency: "AED", date: "2026-10-02", category: "other" };
  stub.model.script(marker, {
    extract: () => [monthly, delivery].map((item) => ({ ...item, currencySource: "stated", currencyEvidence: "AED" })),
    review: () => [
      accept({ ...monthly, typeEvidence: "اشتراك شهري", dateEvidence: "2026-10-01", amountEvidence: "45.00", currencyEvidence: "AED" }),
      {
        action: "review",
        candidate: { ...delivery, typeEvidence: "رسوم توصيل", dateEvidence: "2026-10-02", amountEvidence: "12.00", currencyEvidence: "AED" },
        issues: [{ field: "date", code: "AMBIGUOUS_DATE", choices: [
          { value: "2026-10-02", label: "2026-10-02", evidence: "2026-10-02" },
          { value: "2026-10-03", label: "2026-10-03", evidence: "2026-10-03" },
        ] }],
        reasonCodes: [],
      },
    ],
  });
  const emailId = stub.resend.inbound({ text });

  stub.resend.failNextSend(422);
  const failed = await deliver({ from: user.email, emailId });
  assert.equal(failed.status, 503, failed.text.slice(0, 400));
  assert.deepEqual(failed.body.deliveries.map(({ success, code }) => [success, code]), [[false, "SERVER_ERROR"]]);
  assert.deepEqual((await rowsOf(user.id)).map(({ amount_cents, currency }) => [amount_cents, currency]), [[4500, "AED"]],
    "the accepted transaction was saved before the review email failed");
  assert.equal(sentTo(user.email).filter(({ failed: status }) => status === 422).length, 1);

  const retried = await deliver({ from: user.email, emailId });
  assert.equal(retried.status, 200, retried.text.slice(0, 400));
  assert.deepEqual(retried.body.deliveries.map(({ success, data }) => [success, data?.savedCount, data?.duplicateCount]),
    [[true, 1, 0]], "the earlier save of this same email is reported as saved, not as a duplicate");
  assert.deepEqual((await rowsOf(user.id)).map(({ amount_cents, currency }) => [amount_cents, currency]), [[4500, "AED"]],
    "each transaction exists once");
  assert.deepEqual((await reviewsOf(user.id)).map(({ status, items }) => [status, items]), [["pending", 1]],
    "the uncertain transaction waits in one review");
  assert.equal(sentTo(user.email).filter(({ id }) => id).length, 1, "the review email is delivered on the retry");
  assert.deepEqual((await eventsOf(emailId)).map(({ status }) => status), ["awaiting_review"]);
  assert.deepEqual(unscripted(marker), []);
});

test("email-import: unsigned or wrongly signed webhooks are refused before anything is read or recorded", { timeout: 120_000 }, async () => {
  const user = await importUser();
  const emailId = stub.resend.inbound({ text: "Квитанция: 300 RUB" });
  const before = stub.requests.filter((request) => request.emailId === emailId).length;

  const unsigned = await deliver({ from: user.email, emailId, signed: false });
  assert.deepEqual([unsigned.status, unsigned.body?.code], [401, "UNAUTHORIZED"]);
  const body = JSON.stringify({ type: "email.received", data: { email_id: emailId, from: user.email, to: [INBOX] } });
  const forged = stub.sign(body, { secret: `whsec_${Buffer.from(randomUUID()).toString("base64")}` });
  const wrong = await call(null, "resend-inbound-webhook", body, { headers: forged });
  assert.deepEqual([wrong.status, wrong.body?.code], [401, "UNAUTHORIZED"]);
  const stale = await call(null, "resend-inbound-webhook", body,
    { headers: stub.sign(body, { timestamp: Math.floor(Date.now() / 1000) - 3600 }) });
  assert.deepEqual([stale.status, stale.body?.code], [401, "UNAUTHORIZED"], "a replayed old signature is refused");

  assert.deepEqual(await eventsOf(emailId), []);
  assert.equal(stub.requests.filter((request) => request.emailId === emailId).length, before, "Resend is never asked");
  assert.deepEqual(await rowsOf(user.id), []);
});

test("email-import: only a verified, authenticated sender imports: unknown and pending senders are ignored, an unauthenticated message is not trusted", { timeout: 240_000 }, async () => {
  const user = await importUser();
  const sender = `quittungen-${randomUUID()}@example.test`;
  const marker = stub.marker();
  const text = `영수증 ${marker}\n2026년 10월 2일\n택시 요금 15,000원\n카드 결제`;
  const transaction = { type: "expense", amount: 15000, currency: "KRW", date: "2026-10-02", category: "transport" };
  stub.model.script(marker, {
    extract: () => [{ ...transaction, currencySource: "stated", currencyEvidence: "원" }],
    review: () => [accept({ ...transaction, typeEvidence: "카드 결제", dateEvidence: "2026년 10월 2일",
      amountEvidence: "15,000원", currencyEvidence: "원" })],
  });

  const unknown = stub.resend.inbound({ text });
  const ignored = await deliver({ from: sender, emailId: unknown });
  assert.equal(ignored.status, 200, ignored.text.slice(0, 300));
  assert.deepEqual(ignored.body.deliveries, [{ success: true, ignored: true }]);
  assert.deepEqual(await eventsOf(unknown), [{ user_id: null, status: "ignored", error_text: "SENDER_NOT_WHITELISTED" }]);

  // The app adds the sender; the link reaches the sender's mailbox (the stub).
  await ok(user, "email-import-settings", { action: "add_whitelist", email: sender, senderVerificationVersion: 1 });
  const link = sentTo(sender).map(({ text: body, html }) => `${body ?? ""} ${html ?? ""}`).join(" ")
    .match(/verify-email-sender#([A-Za-z0-9_-]{43})/);
  assert(link, "the verification email carries the link token");

  const pending = stub.resend.inbound({ text });
  await deliver({ from: sender, emailId: pending });
  assert.deepEqual((await eventsOf(pending)).map(({ status, error_text }) => [status, error_text]),
    [["ignored", "SENDER_NOT_WHITELISTED"]], "a sender awaiting confirmation imports nothing");

  const confirmed = await ok(null, "email-import-sender-verify", { token: link[1] });
  assert.equal(confirmed.data.userId, user.id);

  const spoofed = stub.resend.inbound({ text, sentBy: null });
  const untrusted = await deliver({ from: sender, emailId: spoofed });
  assert.deepEqual(untrusted.body.deliveries, [{ success: true, ignored: true }]);
  assert.deepEqual(await eventsOf(spoofed), [{ user_id: user.id, status: "ignored", error_text: "SENDER_NOT_VERIFIED" }]);
  assert.deepEqual(await rowsOf(user.id), [], "nothing is saved from an unverified or unauthenticated sender");

  const genuine = stub.resend.inbound({ text });
  const saved = await deliver({ from: sender, emailId: genuine });
  assert.deepEqual(saved.body.deliveries.map(({ data }) => data?.savedCount), [1], saved.text.slice(0, 300));
  assert.deepEqual((await rowsOf(user.id)).map(({ amount_cents, currency }) => [amount_cents, currency]), [[1500000, "KRW"]]);
  assert.deepEqual(unscripted(marker), []);
});

test("email-import: a receipt in the user's name that another domain sent waits in review and is saved only when the user confirms it", { timeout: 240_000 }, async () => {
  const user = await importUser();
  const marker = stub.marker();
  const text = `Чек ${marker}\n02.10.2026\nПродукты: 1 250,00 RUB\nОплата картой`;
  const transaction = { type: "expense", amount: 1250, currency: "RUB", date: "2026-10-02", category: "groceries" };
  stub.model.script(marker, {
    extract: () => [{ ...transaction, currencySource: "stated", currencyEvidence: "RUB" }],
    review: () => [accept({ ...transaction, typeEvidence: "Оплата картой", dateEvidence: "02.10.2026",
      amountEvidence: "1 250,00", currencyEvidence: "RUB" })],
  });
  const emailId = stub.resend.inbound({ text, sentBy: "stranger.test" });

  const held = await deliver({ from: user.email, emailId });
  assert.equal(held.status, 200, held.text.slice(0, 400));
  assert.deepEqual(held.body.deliveries, [{ success: true, awaitingReview: true }]);
  assert.deepEqual(await rowsOf(user.id), [], "nothing is saved without the user");
  const again = await deliver({ from: user.email, emailId });
  assert.deepEqual(again.body.deliveries.map(({ duplicate, status }) => [duplicate, status]), [[true, "awaiting_review"]]);
  assert.deepEqual((await reviewsOf(user.id)).map(({ status, items }) => [status, items]), [["pending", 1]]);

  const asked = sentTo(user.email).map(({ text: body, html }) => `${body ?? ""} ${html ?? ""}`);
  assert.equal(asked.length, 1, "asked once, at the account's own address");
  assert(asked[0].includes(`could not confirm that this email really came from ${user.email}`), "and told why");
  const [, reviewId, token] = asked[0].match(/import-review\/([0-9a-f-]{36})#([A-Za-z0-9_-]+)/);
  const inspected = await call(null, "email-import-review-inspect", { reviewId, token }, { token: undefined });
  assert.equal(inspected.status, 200, inspected.text.slice(0, 300));
  assert.equal(inspected.body.actionRequired, undefined, "the destination of the import is still there");
  const [item] = await sqlJson(`select id from public.email_import_review_items where review_id = ${literal(reviewId)}`);
  const confirm = () => call(null, "email-import-review-submit", {
    reviewId, token, version: 1, decisions: [{ itemId: item.id, optionIds: [] }],
  }, { token: undefined });
  for (const reply of [await confirm(), await confirm()]) {
    assert.deepEqual([reply.status, reply.body.status], [200, "completed"], reply.text.slice(0, 300));
  }
  assert.deepEqual(await rowsOf(user.id),
    [{ type: "expense", amount_cents: 125000, currency: "RUB", account_id: null, household_id: null, date: "2026-10-02" }],
    "saved once, after the user confirmed it");
  assert.deepEqual(unscripted(marker), []);
});

test("email-import: a receipt for a Space the user left waits in review, saves nothing anywhere, and is saved once to the destination the user chooses", { timeout: 240_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const space = await sharedSpace(owner, [member], { name: "Κοινό σπίτι" });
  await grantPlus(member.id);
  await ok(member, "email-import-settings", { action: "update_settings", enabled: true, householdId: space });
  unwrap(await member.client.from("household_members").delete().eq("household_id", space).eq("user_id", member.id));

  const marker = stub.marker();
  const text = `Απόδειξη ${marker}\nΚαφές και γλυκό\nΣύνολο: 9,60 EUR\nΗμερομηνία: 04/10/2026\nΠληρωμή με κάρτα`;
  const transaction = { type: "expense", amount: 9.6, currency: "EUR", date: "2026-10-04", category: "food" };
  stub.model.script(marker, {
    extract: () => [{ ...transaction, currencySource: "stated", currencyEvidence: "EUR" }],
    review: () => [accept({ ...transaction, typeEvidence: "Πληρωμή με κάρτα", dateEvidence: "04/10/2026",
      amountEvidence: "Σύνολο: 9,60 EUR", currencyEvidence: "EUR" })],
  });
  const emailId = stub.resend.inbound({ text });

  const held = await deliver({ from: member.email, emailId });
  assert.equal(held.status, 200, held.text.slice(0, 400));
  assert.deepEqual(held.body.deliveries, [{ success: true, awaitingReview: true }]);
  assert.deepEqual(await rowsOf(member.id), [], "nothing is saved, Personal included");
  assert.deepEqual(await sqlJson(`select id from public.expenses where household_id = ${literal(space)}`), []);

  const link = sentTo(member.email).map(({ text: body, html }) => `${body ?? ""} ${html ?? ""}`).join(" ")
    .match(/import-review\/([0-9a-f-]{36})#([A-Za-z0-9_-]+)/);
  assert(link, "the review email links to the review");
  const [, reviewId, token] = link;
  const inspected = await call(null, "email-import-review-inspect", { reviewId, token }, { token: undefined });
  assert.equal(inspected.status, 200, inspected.text.slice(0, 300));
  assert.equal(inspected.body.actionRequired, "choose_destination");
  assert(!inspected.body.destinations.some(({ id }) => id === space), "the Space the user left is not offered");

  const itemIds = (await sqlJson(`select id from public.email_import_review_items where review_id = ${literal(reviewId)}
    order by source_index`)).map(({ id }) => id);
  assert.equal(itemIds.length, 1);
  const submit = () => call(null, "email-import-review-submit", {
    reviewId, token, version: 1, decisions: itemIds.map((itemId) => ({ itemId, optionIds: [] })), destinationId: "personal",
  }, { token: undefined });
  const chosen = await submit();
  assert.equal(chosen.status, 200, chosen.text.slice(0, 300));
  assert.equal(chosen.body.status, "completed");
  assert.equal((await submit()).body.status, "completed");
  assert.deepEqual(await rowsOf(member.id),
    [{ type: "expense", amount_cents: 960, currency: "EUR", account_id: null, household_id: null, date: "2026-10-04" }],
    "saved once, in Personal");
  assert.deepEqual(unscripted(marker), []);
});

test("email-import: a 101-row statement for a Space the user left is rejected whole: nothing saved, no review, the user is told", { timeout: 240_000 }, async (t) => {
  const owner = await actor();
  const member = await actor();
  const space = await sharedSpace(owner, [member], { name: "Общая квартира" });
  await grantPlus(member.id);
  await ok(member, "email-import-settings", { action: "update_settings", enabled: true, householdId: space });
  unwrap(await member.client.from("household_members").delete().eq("household_id", space).eq("user_id", member.id));

  const rows = Array.from({ length: 101 }, (_, index) =>
    `2026-${String(9 + Math.floor(index / 28)).padStart(2, "0")}-${String((index % 28) + 1).padStart(2, "0")},${100 + index}.50,RUB`);
  const statement = ["дата,списание,валюта", ...rows].join("\n");
  const emailId = stub.resend.inbound({
    attachments: [{ filename: "выписка.csv", contentType: "text/csv", body: statement }],
  });
  const sentBefore = sentTo(member.email).length;

  const reply = await deliver({ from: member.email, emailId });
  t.diagnostic(`delivery ${reply.status}; event ${JSON.stringify(await eventsOf(emailId))}; rows ${(await rowsOf(member.id)).length}`);
  assert.equal(reply.status, 200, reply.text.slice(0, 400));
  assert.deepEqual(reply.body.deliveries, [{ success: true, failed: true, reason: "EMAIL_IMPORT_TOO_MANY_TO_REVIEW" }]);
  assert.deepEqual(await rowsOf(member.id), []);
  assert.deepEqual(await sqlJson(`select id from public.expenses where household_id = ${literal(space)}`), []);
  assert.deepEqual(await reviewsOf(member.id), [], "no review is created");
  assert.deepEqual(await eventsOf(emailId), [{ user_id: member.id, status: "failed", error_text: "EMAIL_IMPORT_TOO_MANY_TO_REVIEW" }]);
  assert.equal(sentTo(member.email).length, sentBefore + 1, "the user is told how to proceed");

  const redelivered = await deliver({ from: member.email, emailId });
  assert.deepEqual(redelivered.body.deliveries.map(({ duplicate }) => duplicate), [true], "a redelivery finds the import final");
  assert.deepEqual(await rowsOf(member.id), []);
});
