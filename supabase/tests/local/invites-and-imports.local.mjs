import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { actor, call, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

async function invite(owner, householdId, extra = {}) {
  const created = await ok(owner, "households-create-invite", { household_id: householdId, invited_role: "member", ...extra });
  assert.equal(typeof created.token, "string");
  return created.token;
}

const inviteStatus = async (owner, token) =>
  unwrap(await owner.client.from("invites").select("status").eq("token", token).single()).status;

const memberIds = async (owner, householdId) =>
  unwrap(await owner.client.from("household_members").select("user_id").eq("household_id", householdId))
    .map(({ user_id }) => user_id).sort();

test("contracts: households-validate-invite describes a pending invite and reports each terminal state", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const joiner = await actor();
  const householdId = await sharedSpace(owner, [], { name: "Synthetic invite space" });
  const token = await invite(owner, householdId, { personal_message: "Join us" });

  assert.equal((await call(null, "households-validate-invite", {}, { method: "PUT" })).status, 405);
  assert.equal((await refused(null, "households-validate-invite", {}, 400)).error_code, "NOT_FOUND");
  assert.equal((await refused(null, "households-validate-invite", { token: "   " }, 400)).error_code, "NOT_FOUND");
  assert.equal((await refused(null, "households-validate-invite", { token: randomUUID() }, 404)).error_code, "NOT_FOUND");

  const preview = await ok(null, "households-validate-invite", { token });
  assert.equal(preview.valid, true);
  assert.deepEqual([preview.household.id, preview.household.name], [householdId, "Synthetic invite space"]);
  assert.equal(preview.inviter.id, owner.id);
  assert.deepEqual(preview.invite, { personal_message: "Join us", is_reusable: false, invited_role: "member" });
  assert.equal(preview.status, "pending");
  const viaQuery = await ok(null, `households-validate-invite?${new URLSearchParams({ token })}`, undefined, { method: "GET" });
  assert.equal(viaQuery.household.id, householdId);
  assert.equal((await ok(joiner, "households-validate-invite", { token })).valid, true);
  const alreadyMember = await refused(owner, "households-validate-invite", { token }, 409);
  assert.equal(alreadyMember.error_code, "ALREADY_MEMBER");
  assert.equal(alreadyMember.inviter, undefined);
  assert.equal(await inviteStatus(owner, token), "pending", "validation never consumes an invite");

  assert.equal((await ok(joiner, "households-accept-invite", { token })).success, true);
  assert.equal((await refused(null, "households-validate-invite", { token }, 409)).error_code, "ACCEPTED");
  // The person who used it still gets their Space; another account and a
  // removed member get the refusal.
  const reopened = await refused(joiner, "households-validate-invite", { token }, 409);
  assert.deepEqual([reopened.error_code, reopened.household.id], ["ALREADY_MEMBER", householdId]);
  const outsider = await actor();
  assert.equal((await refused(outsider, "households-validate-invite", { token }, 409)).error_code, "ACCEPTED");
  await sql(`delete from public.household_members
    where household_id = ${literal(householdId)} and user_id = ${literal(joiner.id)}`);
  assert.equal((await refused(joiner, "households-validate-invite", { token }, 409)).error_code, "ACCEPTED");

  // Time passing is simulated by moving the invite's whole lifetime into the
  // past; the valid_expiry constraint requires expires_at > created_at.
  const stale = await invite(owner, householdId);
  await sql(`update public.invites set created_at = now() - interval '8 days', expires_at = now() - interval '1 minute'
    where token = ${literal(stale)}`);
  const expired = await refused(null, "households-validate-invite", { token: stale }, 410);
  assert.equal(expired.error_code, "EXPIRED");
  assert.equal(expired.household, undefined, "an expired invite reveals nothing about the Space");
});

test("regression: households-revoke-invite is limited to the inviter and Space admins and is idempotent", { timeout: 180_000 }, async () => {
  const owner = await actor();
  const member = await actor();
  const outsider = await actor();
  const joiner = await actor();
  const householdId = await sharedSpace(owner, [member]);
  const token = await invite(owner, householdId);

  // fetch cannot send a body with GET; the handler refuses the method before reading one.
  assert.equal((await call(owner, "households-revoke-invite", undefined, { method: "GET" })).status, 405);
  await refused(null, "households-revoke-invite", { token }, 401);
  assert.equal((await refused(owner, "households-revoke-invite", {}, 400)).error, "Either invite_id or token is required");
  assert.equal((await refused(owner, "households-revoke-invite", { token: randomUUID() }, 404)).error, "Invitation not found");
  await refused(outsider, "households-revoke-invite", { token }, 403);
  // A plain member did not create this invite and cannot manage the Space.
  await refused(member, "households-revoke-invite", { token }, 403);
  assert.equal(await inviteStatus(owner, token), "pending");

  assert.deepEqual(await ok(owner, "households-revoke-invite", { token }), { success: true });
  assert.equal(await inviteStatus(owner, token), "revoked");
  assert.deepEqual(await ok(owner, "households-revoke-invite", { token }), { success: true }, "repeating a revoke is harmless");
  const events = unwrap(await owner.client.from("notification_events").select("payload")
    .eq("household_id", householdId).eq("event_type", "invite_revoked"));
  assert.equal(events.length, 1, "only the first revoke records an event");
  assert.equal(events[0].payload.revoked_by, owner.id);

  assert.equal((await refused(null, "households-validate-invite", { token }, 410)).error_code, "REVOKED");
  await refused(joiner, "households-accept-invite", { token }, 410);
  assert.deepEqual(await memberIds(owner, householdId), [owner.id, member.id].sort());

  const accepted = await invite(owner, householdId);
  await ok(joiner, "households-accept-invite", { token: accepted });
  await refused(owner, "households-revoke-invite", { token: accepted }, 409);
  assert.equal(await inviteStatus(owner, accepted), "accepted");
  assert.deepEqual(await memberIds(owner, householdId), [owner.id, member.id, joiner.id].sort());
});

const contactSettings = (userId) => sqlJson(`select email_import_enabled, email_import_household_id, email_import_account_id
  from public.user_contacts where user_id = ${literal(userId)}`);

test("contracts: email-import-settings saves only scopes and wallets the caller may use and requires Plus to enable", { timeout: 180_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const settings = async (caller = user) => (await ok(caller, "email-import-settings", { action: "get" })).data;

  assert.equal((await refused(null, "email-import-settings", { action: "get" }, 401)).code, "UNAUTHORIZED");
  assert.equal((await refused(user, "email-import-settings", "{", 400)).code, "INVALID_JSON");
  assert.equal((await refused(user, "email-import-settings", {}, 400)).code, "VALIDATION_ERROR");
  assert.equal((await refused(user, "email-import-settings", { action: "explode" }, 400)).code, "VALIDATION_ERROR");
  assert.equal((await call(user, "email-import-settings", undefined, { method: "GET" })).status, 405);

  const initial = await settings();
  assert.deepEqual([initial.userId, initial.enabled, initial.scopeId, initial.defaultEmail, initial.whitelistEmails],
    [user.id, false, "personal", user.email.toLowerCase(), []]);

  assert.equal((await refused(user, "email-import-settings", { action: "update_settings", enabled: "yes" }, 400)).code, "VALIDATION_ERROR");
  assert.equal((await refused(user, "email-import-settings", { action: "update_settings", enabled: true }, 403)).code,
    "SUBSCRIPTION_REQUIRED");
  assert((await contactSettings(user.id)).every(({ email_import_enabled }) => email_import_enabled !== true));
  await ok(user, "email-import-settings", { action: "update_settings", enabled: false });
  assert.deepEqual(await contactSettings(user.id), [{ email_import_enabled: false, email_import_household_id: null, email_import_account_id: null }]);

  await grantPlus(user.id);
  const ownWallet = (await ok(user, "save-wallet", { name: "Synthetic import wallet", currency: "EUR", openingBalanceCents: 0 })).data;
  const foreignWallet = (await ok(other, "save-wallet", { name: "Foreign wallet", currency: "EUR", openingBalanceCents: 0 })).data;
  const foreignSpace = await sharedSpace(other, []);
  const ownSpace = await sharedSpace(user, [], { name: "Synthetic import space" });

  assert.equal((await refused(user, "email-import-settings", { action: "update_settings", enabled: true, householdId: "nope" }, 400)).code,
    "VALIDATION_ERROR");
  assert.equal((await refused(user, "email-import-settings", { action: "update_settings", enabled: true, householdId: foreignSpace }, 403)).code,
    "UNAUTHORIZED");
  assert.equal((await refused(user, "email-import-settings", { action: "update_settings", enabled: true, accountId: "nope" }, 400)).code,
    "VALIDATION_ERROR");
  assert.equal((await refused(user, "email-import-settings", {
    action: "update_settings", enabled: true, accountId: foreignWallet.id,
  }, 400)).code, "ACCOUNT_SCOPE_MISMATCH");
  assert.deepEqual(await contactSettings(user.id), [{ email_import_enabled: false, email_import_household_id: null, email_import_account_id: null }],
    "refused updates change nothing");

  const personal = (await ok(user, "email-import-settings", { action: "update_settings", enabled: true, accountId: ownWallet.id })).data;
  assert.deepEqual([personal.enabled, personal.scopeId, personal.accountId, personal.accountName],
    [true, "personal", ownWallet.id, "Synthetic import wallet"]);
  const shared = (await ok(user, "email-import-settings", { action: "update_settings", enabled: true, householdId: ownSpace })).data;
  assert.deepEqual([shared.scopeId, shared.scopeName, shared.accountId], [ownSpace, "Synthetic import space", null]);
  assert.deepEqual(await contactSettings(user.id), [{ email_import_enabled: true, email_import_household_id: ownSpace, email_import_account_id: null }]);
  assert.equal((await settings(other)).enabled, false, "settings are per user");
});

test("contracts: email-import-settings sender list refuses unverifiable additions before sending any email", { timeout: 120_000 }, async () => {
  const free = await actor();
  const sender = `receipts-${randomUUID()}@example.test`;
  const add = (body) => call(free, "email-import-settings", { action: "add_whitelist", senderVerificationVersion: 1, ...body });

  assert.equal((await add({ email: "not-an-email" })).body.code, "INVALID_EMAIL");
  const own = await add({ email: free.email.toUpperCase() });
  assert.deepEqual([own.status, own.body.code], [409, "DEFAULT_EMAIL_ALREADY_INCLUDED"]);
  const outdated = await call(free, "email-import-settings", { action: "add_whitelist", email: sender });
  assert.deepEqual([outdated.status, outdated.body.code], [426, "CLIENT_UPDATE_REQUIRED"]);
  const unpaid = await add({ email: sender });
  assert.deepEqual([unpaid.status, unpaid.body.code], [403, "SUBSCRIPTION_REQUIRED"]);
  assert.deepEqual(await sqlJson(`select id from public.email_import_sender_whitelist where user_id = ${literal(free.id)}`), []);
  assert.deepEqual(await sqlJson(`select id from public.email_import_sender_verifications where user_id = ${literal(free.id)}`), []);

  assert.equal((await refused(free, "email-import-settings", { action: "remove_whitelist", email: free.email }, 400)).code,
    "DEFAULT_EMAIL_IMMUTABLE");
  assert.equal((await refused(free, "email-import-settings", { action: "remove_whitelist" }, 400)).code, "INVALID_EMAIL");
});

// The link token reaches the sender's mailbox by email; the test stands in for
// that mailbox by storing the request row with the hash of a known token.
async function pendingSender(user, { expired = false } = {}) {
  const token = randomBytes(32).toString("base64url");
  const email = `receipts-${randomUUID()}@example.test`;
  const hash = createHash("sha256").update(`email-import-sender:${token}`).digest("hex");
  const whitelistId = randomUUID();
  await sql(`
    insert into public.email_import_sender_whitelist (id, user_id, sender_email, normalized_sender_email, verification_requested_at)
    values (${literal(whitelistId)}, ${literal(user.id)}, ${literal(email)}, ${literal(email)}, now());
    insert into public.email_import_sender_verifications (whitelist_id, user_id, normalized_sender_email, token_hash, expires_at)
    values (${literal(whitelistId)}, ${literal(user.id)}, ${literal(email)}, ${literal(hash)},
      ${expired ? "now() - interval '1 minute'" : "now() + interval '24 hours'"});
  `);
  return { token, email, whitelistId };
}

test("regression: email-import-sender-verify approves exactly the linked sender once and never an expired or unknown link", { timeout: 120_000 }, async () => {
  const user = await actor();
  const other = await actor();
  const verified = () => sqlJson(`select normalized_sender_email, verified_at is not null as verified
    from public.email_import_sender_whitelist where user_id = ${literal(user.id)} order by normalized_sender_email`);
  const handoff = await call(null, "email-import-sender-verify", undefined, { method: "GET" });
  assert.equal(handoff.status, 200);
  assert.match(handoff.text, /^<!doctype html>/);
  assert.equal((await call(null, "email-import-sender-verify", { token: "x" }, { method: "PUT" })).status, 405);

  for (const body of [{}, { token: "short" }, { token: `${"a".repeat(42)}!` }, "{"]) {
    assert.equal((await refused(null, "email-import-sender-verify", body, 400)).code, "INVALID_VERIFICATION_LINK");
  }
  assert.equal((await refused(null, "email-import-sender-verify", { token: randomBytes(32).toString("base64url") }, 400)).code,
    "INVALID_VERIFICATION_LINK", "an unknown well-formed token approves nothing");

  const lapsed = await pendingSender(user, { expired: true });
  assert.equal((await refused(null, "email-import-sender-verify", { token: lapsed.token }, 410)).code, "VERIFICATION_LINK_EXPIRED");
  const pending = await pendingSender(user);
  assert.deepEqual(await verified(), [lapsed.email, pending.email].sort().map((email) => ({ normalized_sender_email: email, verified: false })));

  const confirmed = await ok(null, "email-import-sender-verify", { token: pending.token });
  assert.equal(confirmed.success, true);
  assert.equal(confirmed.data.userId, user.id);
  assert.deepEqual([confirmed.data.sender.id, confirmed.data.sender.email, confirmed.data.sender.verified],
    [pending.whitelistId, pending.email, true]);
  const states = Object.fromEntries((await verified()).map(({ normalized_sender_email, verified: isVerified }) => [normalized_sender_email, isVerified]));
  assert.deepEqual(states, { [pending.email]: true, [lapsed.email]: false });
  const replay = await ok(null, "email-import-sender-verify", { token: pending.token });
  assert.equal(replay.data.sender.verifiedAt, confirmed.data.sender.verifiedAt, "re-opening the link keeps the first approval");

  const listed = (await ok(user, "email-import-settings", { action: "get" })).data.whitelistEmails;
  assert.deepEqual(listed.filter(({ verified: isVerified }) => isVerified).map(({ email }) => email), [pending.email]);
  assert.deepEqual((await ok(other, "email-import-settings", { action: "get" })).data.whitelistEmails, []);

  // Removing a sender is scoped to the caller's own list.
  await ok(other, "email-import-settings", { action: "remove_whitelist", email: pending.email });
  assert.equal((await verified()).length, 2, "another user's removal leaves this list intact");
  const remaining = (await ok(user, "email-import-settings", { action: "remove_whitelist", email: pending.email.toUpperCase() })).data;
  assert.deepEqual(remaining.whitelistEmails.map(({ email }) => email), [lapsed.email]);
});
