import assert from "node:assert/strict";
import { test } from "node:test";
import { actor, call, grantPlus, literal, ok, refused, sql, sqlJson, unwrap } from "./edge-http.mjs";

test("contracts: referral codes are stable per user and validation reveals only a masked referrer", { timeout: 120_000 }, async () => {
  const referrer = await actor();
  const other = await actor();
  const first = await ok(referrer, "get-referral-code", undefined, { method: "GET" });
  assert.match(first.code, /^[A-Z0-9]+$/);
  assert.equal((await ok(referrer, "get-referral-code", undefined, { method: "GET" })).code, first.code);
  assert.notEqual((await ok(other, "get-referral-code", undefined, { method: "GET" })).code, first.code);
  assert.equal(first.acceptanceCount, 0);
  assert.equal((await call(null, "get-referral-code", undefined, { method: "GET", token: "not-a-jwt" })).status, 401);

  const valid = await ok(other, "validate-referral-code", { code: first.code.toLowerCase() });
  assert.equal(valid.valid, true);
  assert.equal(valid.referrer.userId, referrer.id);
  assert.notEqual(valid.referrer.email, referrer.email, "the referrer's email is masked");
  assert.equal(valid.referrer.email.split("@")[1], referrer.email.split("@")[1]);
  assert.deepEqual(await ok(other, "validate-referral-code", { code: "NOPE0000" }), { valid: false, error: "Invalid referral code" });
  await refused(other, "validate-referral-code", { code: 42 }, 400);
  // An unreadable body is a final 400 (not a reported server error) without
  // internal error text.
  const unreadable = await call(other, "validate-referral-code", "{not json");
  assert.equal(unreadable.status, 400, unreadable.text);
  assert.deepEqual(unreadable.body, { error: "Invalid code parameter" }, unreadable.text);

  await sql(`update public.referral_codes set is_active = false where user_id = ${literal(referrer.id)}`);
  assert.equal((await ok(other, "validate-referral-code", { code: first.code })).valid, false);
});

test("regression: accept-referral refuses self, inactive, unknown and already-paid referees without granting access", { timeout: 120_000 }, async () => {
  const referrer = await actor();
  const referee = await actor();
  const subscriber = await actor();
  const { code } = await ok(referrer, "get-referral-code", undefined, { method: "GET" });
  const granted = (userId) => sqlJson(`select plan, status from public.subscriptions where user_id = ${literal(userId)}`);
  const acceptances = () => sqlJson(`select referee_user_id from public.referral_acceptances where referrer_user_id = ${literal(referrer.id)}`);

  assert.equal((await refused(referrer, "accept-referral", { code }, 400)).error, "You cannot use your own referral code");
  assert.equal((await refused(referee, "accept-referral", { code: "UNKNOWN1" }, 400)).error, "Invalid referral code");
  assert.equal((await refused(referee, "accept-referral", {}, 400)).error, "Invalid code parameter");
  await grantPlus(subscriber.id);
  assert.match((await refused(subscriber, "accept-referral", { code }, 400)).error, /without premium access/);

  // A valid acceptance continues to Stripe checkout; the local suite never
  // reaches the provider, so only the refusals before that call are run here.
  assert.deepEqual(await granted(referee.id), []);
  assert.deepEqual(await acceptances(), []);

  await sql(`update public.referral_codes set is_active = false where user_id = ${literal(referrer.id)}`);
  assert.equal((await refused(referee, "accept-referral", { code }, 400)).error, "This referral code is no longer active");
});

test("regression: support tickets belong to the caller and invalid attachments never leave a ticket", { timeout: 120_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const tickets = () => sqlJson(`select type, message, source, platform from public.support_tickets where user_id = ${literal(user.id)}`);

  await refused(user, "support-ticket-create", { message: "too short" }, 400);
  await refused(user, "support-ticket-create", { message: "x".repeat(20), attachments: Array(6).fill({ base64: "AA==" }) }, 400);
  const oversize = Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64");
  const tooLarge = await refused(user, "support-ticket-create", {
    message: "The wallet total looks wrong", attachments: [{ base64: oversize, fileName: "big.png" }],
  }, 400);
  assert.equal(tooLarge.error, "Each attachment must be smaller than 5 MB");
  await refused(user, "support-ticket-create", {
    message: "The wallet total looks wrong", attachments: [{ base64: "%%%not-base64%%%", fileName: "bad.png" }],
  }, 400);
  assert.deepEqual(await tickets(), [], "rejected requests write nothing");
  assert.equal((await call(null, "support-ticket-create", { message: "x".repeat(20) }, { token: "not-a-jwt" })).status, 401);

  const created = await ok(user, "support-ticket-create", {
    message: "  The wallet total looks wrong after a transfer  ", type: "bug", platform: "ios", source: "mobile",
    userId: other.id,
  });
  assert.equal(created.success, true);
  const again = await ok(user, "support-ticket-create", {
    message: "The wallet total looks wrong after a transfer", type: "bug", platform: "ios", source: "mobile",
  });
  assert.equal(again.ticketId, created.ticketId, "sending it again answers with the stored ticket");
  assert.deepEqual(await tickets(), [{ type: "bug", message: "The wallet total looks wrong after a transfer", source: "mobile", platform: "ios" }]);
  assert.deepEqual(await sqlJson(`select id from public.support_tickets where user_id = ${literal(other.id)}`), [],
    "a body user id cannot file a ticket for someone else");
  assert.deepEqual(unwrap(await other.client.from("support_tickets").select("id").eq("id", created.ticketId)), []);
});

test("regression: a referrer sees accepted referrals and their completion status", { timeout: 90_000 }, async () => {
  const referrer = await actor();
  const referee = await actor();
  const { code } = await ok(referrer, "get-referral-code", undefined, { method: "GET" });
  // The Stripe webhook records acceptances; it is the external authority here.
  await sql(`
    insert into public.referral_acceptances (referral_code_id, referrer_user_id, referee_user_id, referral_code_text, status, completed_at)
    select id, user_id, ${literal(referee.id)}, code, 'completed', now() from public.referral_codes
    where user_id = ${literal(referrer.id)} and code = ${literal(code)};
  `);
  const summary = await ok(referrer, "get-referral-code", undefined, { method: "GET" });
  assert.equal(summary.acceptanceCount, 1);
  assert.equal(summary.completedCount, 1);
  assert.deepEqual(summary.acceptedBy.map(({ userId, status }) => [userId, status]), [[referee.id, "completed"]]);
  const refereeView = await ok(referee, "get-referral-code", undefined, { method: "GET" });
  assert.deepEqual(refereeView.acceptedBy, [], "acceptances are listed only for their referrer");
});
