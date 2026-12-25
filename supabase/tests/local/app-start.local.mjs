import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { client } from "./actors.mjs";
import { actor, grantPlus, literal, ok, refused, sharedSpace, sql, sqlJson, unwrap } from "./edge-http.mjs";

// What every app launch and the onboarding flow read and write, through the
// exact calls the apps make:
// - initialize_app_v2 (Mobile core/app/app_initialization_provider_v2.dart),
// - get_user_profile_snapshot_v1 (Mobile features/home/.../analytics_notifier.dart),
// - feature flags through "feature-flags-check" (Mobile core/services/feature_flag_service.dart;
//   is_feature_enabled itself is service-role only since 20261212123500),
// - upsert_onboarding_flow_session_checkpoint (Mobile core/analytics/onboarding_flow_analytics_service.dart),
// - get_shared_subscription_seat_availability (Mobile features/subscription/.../shared_subscription_seats_provider.dart).
// Desktop calls none of these. Preferences are set through the Edge
// endpoints the apps use; Plus comes from grantPlus (a store webhook stand-in).
// Edge endpoints exercised (register in backend-inventory.mjs):
// "feature-flags-check", "update-preferred-currency", "update-preferred-timezone",
// "update-preferred-language", "update-financial-month-start-day", "save-wallet",
// "list-wallets", "save-expense", "households-create-invite", "households-accept-invite".

const rpc = (user, name, params) => user.client.rpc(name, params);
const bootstrap = async (user) => unwrap(await rpc(user, "initialize_app_v2", { p_user_id: user.id }));
const profile = async (user) => unwrap(await rpc(user, "get_user_profile_snapshot_v1", { p_user_id: user.id }));
const seats = async (user) => unwrap(await rpc(user, "get_shared_subscription_seat_availability", {}));

async function refusedRpc(request, code = "42501") {
  const { data, error } = await request;
  assert(error, `expected an error, got ${JSON.stringify(data)}`);
  if (code) assert.equal(error.code, code, JSON.stringify(error));
  return error;
}

async function setPreferences(user, { currency, timezone, language, startDay }) {
  const contactIds = new Set();
  const save = async (endpoint, body, field, value) => {
    const reply = await ok(user, endpoint, body);
    assert.equal(reply.ok, true);
    assert.equal(reply.results[field], value);
    contactIds.add(reply.results.contactId);
  };
  if (currency) await save("update-preferred-currency", { currency: currency.toLowerCase() }, "preferredCurrency", currency);
  if (timezone) await save("update-preferred-timezone", { timezone }, "preferredTimezone", timezone);
  if (language) await save("update-preferred-language", { language }, "preferredLanguage", language);
  if (startDay) await save("update-financial-month-start-day", { financialMonthStartDay: startDay }, "financialMonthStartDay", startDay);
  assert.equal(contactIds.size, 1, "every preference lands on one contact");
  return [...contactIds][0];
}

const walletsOf = (userId) => sqlJson(`select id, currency, is_default, is_system from public.accounts
  where user_id = ${literal(userId)} order by created_at, id`);

test("app-start: a brand-new account bootstraps empty, gets no automatic wallet, and reflects the preferences it then sets", { timeout: 180_000 }, async () => {
  const user = await actor();
  const fresh = await bootstrap(user);
  assert.deepEqual(Object.keys(fresh).sort(), ["households", "metadata", "subscription", "user_contact", "whatsapp_binding"]);
  assert.deepEqual([fresh.user_contact, fresh.subscription, fresh.whatsapp_binding, fresh.households], [null, null, null, []]);
  assert.deepEqual([fresh.metadata.user_id, fresh.metadata.version], [user.id, "2.1"]);
  assert(!Number.isNaN(Date.parse(fresh.metadata.fetched_at)));
  assert.deepEqual(await profile(user), { contact: null, budgets: [] });
  assert.deepEqual(await seats(user), [{ seat_limit: 5, remaining_seats: null }], "a free account has no seat pool");
  assert.deepEqual(await sqlJson(`select id from public.users where id = ${literal(user.id)}`), [{ id: user.id }],
    "signup creates the public user row");

  // No Spending wallet appears at signup, on the first wallet read, or when the first expense is saved unassigned.
  assert.deepEqual((await ok(user, "list-wallets", {})).data, []);
  assert.deepEqual(await walletsOf(user.id), []);
  const first = (await ok(user, "save-expense", {
    amount: 4.5, category: "groceries", currency: "EUR", date: "2026-12-01", accountId: null,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  })).data;
  assert.equal(first.account_id ?? null, null, "the first expense stays unassigned");
  assert.deepEqual(await walletsOf(user.id), [], "no automatic wallet after the first save");
  assert.deepEqual((await ok(user, "list-wallets", {})).data, []);

  // Onboarding preferences, as the apps send them.
  const contactId = await setPreferences(user, { currency: "EUR", timezone: "Asia/Tokyo", language: "ja", startDay: 25 });
  const after = await bootstrap(user);
  assert.deepEqual(
    [after.user_contact.id, after.user_contact.user_id, after.user_contact.preferred_currency, after.user_contact.preferred_timezone,
      after.user_contact.preferred_language, after.user_contact.financial_month_start_day, after.user_contact.verified,
      after.user_contact.phone_e164],
    [contactId, user.id, "EUR", "Asia/Tokyo", "ja", 25, false, null],
  );
  // is_bound only reports that a contact row exists (WhatsAppBinding: "based on user_contacts table existence").
  assert.deepEqual(after.whatsapp_binding, { is_bound: true, phone_e164: null, verified: false, user_id: user.id });
  assert.deepEqual([after.subscription, after.households], [null, []]);

  const snapshot = await profile(user);
  assert.deepEqual(Object.keys(snapshot.contact).sort(), ["created_at", "financial_month_start_day", "id", "phone_e164",
    "preferred_currency", "preferred_timezone", "updated_at", "user_id", "verified"]);
  assert.deepEqual([snapshot.contact.id, snapshot.contact.preferred_currency, snapshot.contact.preferred_timezone,
    snapshot.contact.financial_month_start_day], [contactId, "EUR", "Asia/Tokyo", 25]);
  assert.deepEqual(snapshot.budgets, []);

  // A later change is what the next launch reads.
  await setPreferences(user, { currency: "JPY", startDay: 1 });
  const relaunch = await bootstrap(user);
  assert.deepEqual([relaunch.user_contact.id, relaunch.user_contact.preferred_currency, relaunch.user_contact.preferred_timezone,
    relaunch.user_contact.financial_month_start_day], [contactId, "JPY", "Asia/Tokyo", 1]);
  assert.deepEqual([(await profile(user)).contact.preferred_currency, (await profile(user)).contact.financial_month_start_day], ["JPY", 1]);
  assert.deepEqual(await walletsOf(user.id), [], "preferences never create wallets");
});

test("app-start: a returning Plus owner, the Space members it shares Plus with, and free users each get their own bootstrap and seat pool", { timeout: 180_000 }, async () => {
  const [owner, first, second, freeOwner, freeMember] = await Promise.all([actor(), actor(), actor(), actor(), actor()]);
  await grantPlus(owner.id);
  const ownerContact = await setPreferences(owner, { currency: "USD", timezone: "America/New_York" });
  assert.deepEqual(await seats(owner), [{ seat_limit: 5, remaining_seats: 5 }], "an unshared Plus pool");

  // Returning-user data: a wallet and a transaction (not part of the bootstrap, which must stay the same shape).
  const wallet = (await ok(owner, "save-wallet", { name: "Synthetic checking", currency: "USD", openingBalanceCents: 10_000 })).data;
  await ok(owner, "save-expense", {
    amount: 12, category: "groceries", currency: "USD", date: "2026-12-02", accountId: wallet.id,
    categoryAlreadyResolved: true, idempotencyKey: randomUUID(),
  });
  const home = await sharedSpace(owner, [first, second], { name: "Synthetic Home", currency: "EUR" });
  const solo = await sharedSpace(owner, [], { name: "Alpha Space", currency: "USD" });

  const ownerBoot = await bootstrap(owner);
  assert.deepEqual([ownerBoot.user_contact.id, ownerBoot.user_contact.preferred_currency], [ownerContact, "USD"]);
  assert.deepEqual([ownerBoot.subscription.user_id, ownerBoot.subscription.plan, ownerBoot.subscription.status,
    ownerBoot.subscription.bound_to_user_id], [owner.id, "plus", "active", null]);
  assert(Date.parse(ownerBoot.subscription.current_period_end) > Date.now());
  assert.deepEqual(ownerBoot.households.map(({ id, name, owner_id: ownerId, role }) => [id, name, ownerId, role]),
    [[solo, "Alpha Space", owner.id, "owner"], [home, "Synthetic Home", owner.id, "owner"]], "Spaces ordered by name");
  for (const household of ownerBoot.households) {
    // Fields Household.fromJson reads.
    for (const key of ["id", "name", "owner_id", "currency", "cover_image_url", "theme_color", "is_portfolio",
      "ai_use_default_split", "ai_default_split_config", "created_at", "updated_at", "role", "joined_at"]) {
      assert(Object.hasOwn(household, key), `household.${key}`);
    }
    assert.equal(household.is_portfolio, false);
  }
  assert.equal(ownerBoot.households[1].currency.toUpperCase(), "EUR");

  // Members joined a Plus owner's Space: each is bound to the owner's pool, which now has two seats used.
  assert.deepEqual((await sqlJson(`select user_id from public.subscriptions where bound_to_user_id = ${literal(owner.id)}
    order by user_id`)).map(({ user_id: id }) => id), [first.id, second.id].sort());
  for (const member of [first, second]) {
    const boot = await bootstrap(member);
    assert.deepEqual(boot.households.map(({ id, role, owner_id: ownerId }) => [id, role, ownerId]), [[home, "member", owner.id]]);
    assert.deepEqual([boot.subscription.user_id, boot.subscription.bound_to_user_id, boot.subscription.bound_to_household_id],
      [member.id, owner.id, home]);
    assert.equal(boot.user_contact, null, "a member's bootstrap never carries the owner's contact");
    assert.deepEqual(await seats(member), [{ seat_limit: 5, remaining_seats: 3 }], "members read the root pool");
  }
  assert.deepEqual(await seats(owner), [{ seat_limit: 5, remaining_seats: 3 }]);

  // A removed member's next launch no longer lists the Space.
  unwrap(await owner.client.from("household_members").delete().eq("household_id", home).eq("user_id", second.id));
  assert.deepEqual((await bootstrap(second)).households, []);
  assert.deepEqual((await bootstrap(first)).households.map(({ id }) => id), [home]);

  // A free owner's Space shares no Plus: no subscription rows, no seat pool for either side.
  const freeHome = await sharedSpace(freeOwner, [freeMember], { name: "Free Space" });
  const freeBoot = await bootstrap(freeMember);
  assert.deepEqual([freeBoot.subscription, freeBoot.households.map(({ id, role }) => [id, role])], [null, [[freeHome, "member"]]]);
  assert.deepEqual((await bootstrap(freeOwner)).subscription, null);
  for (const user of [freeOwner, freeMember]) {
    assert.deepEqual(await seats(user), [{ seat_limit: 5, remaining_seats: null }]);
  }

  // The free owner subscribes later. The payment functions call this cascade when a plan starts, and the member
  // who joined before shares the plan from then on (20261228040000).
  await grantPlus(freeOwner.id);
  await sql(`select public.cascade_subscription_upgrade(${literal(freeOwner.id)}, 'plus', 'active')`);
  const lateBoot = await bootstrap(freeMember);
  assert.deepEqual([lateBoot.subscription.plan, lateBoot.subscription.bound_to_user_id, lateBoot.subscription.bound_to_household_id],
    ["plus", freeOwner.id, freeHome]);
  assert.deepEqual(await seats(freeOwner), [{ seat_limit: 5, remaining_seats: 4 }]);
});

test("app-start: trial, expired and lifetime plans report seat pools exactly as the entitlement rules define", { timeout: 180_000 }, async () => {
  const [trial, expired, lifetime, pastDue] = await Promise.all([actor(), actor(), actor(), actor()]);
  await grantPlus(trial.id, { status: "trialing" });
  await grantPlus(expired.id, { days: -1 });
  // A lifetime row carries no period end and names its source (lifetime_no_period_end,
  // subscriptions_active_lifetime_source_required); grantPlus always sets a period end.
  await sql(`insert into public.subscriptions (user_id, plan, status, current_period_end, lifetime_source)
    values (${literal(lifetime.id)}, 'lifetime', 'active', null, 'manual')`);
  await grantPlus(pastDue.id, { status: "past_due" });
  assert.deepEqual(await seats(trial), [{ seat_limit: 5, remaining_seats: 5 }]);
  assert.deepEqual(await seats(expired), [{ seat_limit: 5, remaining_seats: null }], "an ended period has no pool");
  assert.deepEqual(await seats(lifetime), [{ seat_limit: 5, remaining_seats: 5 }], "lifetime ignores the period end");
  assert.deepEqual(await seats(pastDue), [{ seat_limit: 5, remaining_seats: 5 }]);
  assert.deepEqual([(await bootstrap(trial)).subscription.status, (await bootstrap(expired)).subscription.status,
    (await bootstrap(lifetime)).subscription.plan], ["trialing", "active", "lifetime"],
  "the bootstrap carries the stored row; the app derives access from it");
  await refusedRpc(client().rpc("get_shared_subscription_seat_availability", {}), null);
});

test("app-start: one user can never read another user's bootstrap, profile, plan or seat pool", { timeout: 180_000 }, async () => {
  const [owner, other] = await Promise.all([actor(), actor()]);
  await grantPlus(owner.id);
  await setPreferences(owner, { currency: "EUR", timezone: "Europe/Berlin" });
  await sharedSpace(owner, [], { name: "Private Space" });

  await refusedRpc(rpc(other, "initialize_app_v2", { p_user_id: owner.id }));
  await refusedRpc(rpc(other, "get_user_profile_snapshot_v1", { p_user_id: owner.id }));
  await refusedRpc(client().rpc("initialize_app_v2", { p_user_id: owner.id }), null);
  await refusedRpc(client().rpc("get_user_profile_snapshot_v1", { p_user_id: owner.id }), null);

  const otherBoot = await bootstrap(other);
  assert.deepEqual([otherBoot.user_contact, otherBoot.subscription, otherBoot.whatsapp_binding, otherBoot.households],
    [null, null, null, []]);
  assert.deepEqual(await profile(other), { contact: null, budgets: [] });
  assert.deepEqual(await seats(other), [{ seat_limit: 5, remaining_seats: null }]);
  for (const table of ["user_contacts", "subscriptions"]) {
    const { data, error } = await other.client.from(table).select("id").eq("user_id", owner.id);
    assert(error?.code === "42501" || (error === null && data.length === 0), `${table}: ${JSON.stringify({ data, error })}`);
  }
  // The owner's own reads are unaffected.
  const ownerBoot = await bootstrap(owner);
  assert.deepEqual([ownerBoot.user_contact.preferred_currency, ownerBoot.subscription.plan, ownerBoot.households.length],
    ["EUR", "plus", 1]);
});

// is_feature_enabled's percentage rollout: the first 8 hex digits of
// md5(user_id || key) as a signed 32-bit integer, abs, mod 100.
function inRollout(userId, key, percentage) {
  const value = Number.parseInt(createHash("md5").update(`${userId}${key}`).digest("hex").slice(0, 8), 16) | 0;
  return Math.abs(value) % 100 < percentage;
}

test("app-start: feature flags are evaluated by feature-flags-check for the signed-in user only", { timeout: 180_000 }, async () => {
  const [user, other] = await Promise.all([actor(), actor()]);
  const tag = randomUUID().slice(0, 8);
  const key = (name) => `qa.${tag}.${name}`;
  // Flags are operator-managed state (no client writes them).
  const flag = (name, { enabled = true, rollout = 100, environment = "production", whitelist = [], blacklist = [], metadata = {} } = {}) =>
    `(${literal(key(name))}, ${enabled}, ${Number(rollout)}, ${literal(environment)},
      array[${whitelist.map(literal).join(",")}]::uuid[], array[${blacklist.map(literal).join(",")}]::uuid[], ${literal(JSON.stringify(metadata))}::jsonb)`;
  await sql(`insert into public.feature_flags (key, enabled, rollout_percentage, environment, user_whitelist, user_blacklist, metadata)
    values ${[
    flag("on", { metadata: { documentation_url: "https://example.test/flag" } }),
    flag("off", { enabled: false }),
    flag("dev", { environment: "development" }),
    flag("all", { environment: "all" }),
    flag("listed", { rollout: 0, whitelist: [user.id] }),
    flag("blocked", { blacklist: [user.id] }),
    flag("half", { rollout: 50 }),
  ].join(",")}`);

  // The app sends only the key.
  const check = async (caller, name, extra = {}) => ok(caller, "feature-flags-check", { feature_key: key(name), ...extra });
  const on = await check(user, "on");
  assert.deepEqual(on, { enabled: true, feature_key: key("on"), metadata: { documentation_url: "https://example.test/flag" } });
  const expected = {
    off: [false, false], dev: [false, false], all: [true, true], listed: [true, false], blocked: [false, true],
    missing: [false, false],
  };
  for (const [name, [forUser, forOther]] of Object.entries(expected)) {
    assert.equal((await check(user, name)).enabled, forUser, `${name} for the user`);
    assert.equal((await check(other, name)).enabled, forOther, `${name} for another user`);
  }
  assert.equal((await check(user, "missing")).metadata, null);
  assert.equal((await check(user, "dev", { environment: "development" })).enabled, true);
  for (const caller of [user, other]) {
    const first = (await check(caller, "half")).enabled;
    assert.equal(first, inRollout(caller.id, key("half"), 50), "deterministic rollout bucket");
    assert.equal((await check(caller, "half")).enabled, first, "stable across launches");
  }

  // A flag is evaluated only for the caller.
  assert.equal((await check(user, "listed", { user_id: user.id })).enabled, true);
  await refused(user, "feature-flags-check", { feature_key: key("blocked"), user_id: other.id }, 403);
  await refused(user, "feature-flags-check", {}, 400);
  await refused(null, "feature-flags-check", { feature_key: key("on") }, 401);
  // The database function is service-role only (20261212123500); clients cannot probe other users' flags.
  await refusedRpc(rpc(user, "is_feature_enabled", { feature_key: key("listed"), user_id: user.id }));
  await refusedRpc(rpc(other, "is_feature_enabled", { feature_key: key("listed"), user_id: user.id }));
  await refusedRpc(client().rpc("is_feature_enabled", { feature_key: key("on") }));
});

// The Mobile checkpoint call (onboarding_flow_analytics_service.dart
// _upsertSessionSnapshot), with nulls removed as the app removes them.
function checkpoint({ sessionId, anonymousId, userId, page, step, seenAt, rank, completedAt, event = "page_view", properties = {} }) {
  return Object.fromEntries(Object.entries({
    p_session_id: sessionId, p_anonymous_id: anonymousId, p_user_id: userId, p_flow_name: "onboarding_funnel",
    p_current_page_id: page, p_current_step_index: step, p_classification: "in_app_new_user", p_excluded_from_metrics: false,
    p_acquisition_source: "app_onboarding", p_platform: "ios", p_app_version: "6.1.0+610", p_last_seen_at: seenAt,
    p_completed_at: completedAt, p_last_event_name: event, p_last_transition_to: null, p_max_stage_rank: rank,
    p_properties: { ...properties, classification: "in_app_new_user", excluded_from_metrics: false, acquisition_source: "app_onboarding" },
  }).filter(([, value]) => value !== null && value !== undefined));
}
const sessionRows = (sessionId) => sqlJson(`select session_id, anonymous_id, user_id, current_page_id, current_step_index,
  platform, app_version, max_stage_rank, last_event_name, properties,
  (extract(epoch from first_seen_at) * 1000)::bigint as first_seen, (extract(epoch from last_seen_at) * 1000)::bigint as last_seen,
  (extract(epoch from completed_at) * 1000)::bigint as completed
  from public.onboarding_flow_sessions where session_id = ${literal(sessionId)}`);
const upsert = async (caller, params) => unwrap(await caller.rpc("upsert_onboarding_flow_session_checkpoint", params));

test("app-start: onboarding checkpoints start anonymous, attach to the account at signup, and replay idempotently", { timeout: 180_000 }, async () => {
  const sessionId = randomUUID();
  const anonymousId = randomUUID();
  const at = (minutes) => new Date(Date.UTC(2026, 11, 18, 9, minutes)).toISOString();
  const ms = (minutes) => Date.UTC(2026, 11, 18, 9, minutes);
  const anon = client();

  await upsert(anon, checkpoint({ sessionId, anonymousId, page: "welcome", step: 0, seenAt: at(0), rank: 1, properties: { locale: "ja-JP" } }));
  let [row] = await sessionRows(sessionId);
  assert.deepEqual([row.user_id, row.anonymous_id, row.current_page_id, row.max_stage_rank, row.first_seen, row.last_seen, row.platform],
    [null, anonymousId, "welcome", 1, ms(0), ms(0), "ios"]);

  // Signed up mid-flow: the same session now carries the account.
  const user = await actor();
  const signedIn = checkpoint({ sessionId, anonymousId, userId: user.id, page: "currency", step: 1, seenAt: at(5), rank: 3, properties: { currency: "EUR" } });
  await upsert(user.client, signedIn);
  [row] = await sessionRows(sessionId);
  assert.deepEqual([row.user_id, row.current_page_id, row.current_step_index, row.max_stage_rank, row.first_seen, row.last_seen],
    [user.id, "currency", 1, 3, ms(0), ms(5)]);
  assert.deepEqual([row.properties.locale, row.properties.currency], ["ja-JP", "EUR"], "properties merge");

  // An outbox replay of the same checkpoint changes nothing.
  await upsert(user.client, signedIn);
  assert.deepEqual(await sessionRows(sessionId), [row]);

  // A late, older checkpoint never moves progress or the last-seen time backwards.
  await upsert(user.client, checkpoint({ sessionId, anonymousId, userId: user.id, page: "welcome", step: 0, seenAt: at(2), rank: 1 }));
  [row] = await sessionRows(sessionId);
  assert.deepEqual([row.user_id, row.max_stage_rank, row.last_seen, row.first_seen], [user.id, 3, ms(5), ms(0)]);

  // Completion is recorded once and kept by later checkpoints.
  await upsert(user.client, checkpoint({ sessionId, anonymousId, userId: user.id, page: "done", step: 6, seenAt: at(9), rank: 9, completedAt: at(9), event: "onboarding_completed" }));
  await upsert(user.client, checkpoint({ sessionId, anonymousId, userId: user.id, page: "home", step: 7, seenAt: at(10), rank: 9 }));
  [row] = await sessionRows(sessionId);
  assert.deepEqual([row.completed, row.max_stage_rank, row.last_seen, row.user_id], [ms(9), 9, ms(10), user.id]);
  assert.equal((await sqlJson(`select count(*)::int as n from public.onboarding_flow_sessions where session_id = ${literal(sessionId)}`))[0].n, 1);

  // The owner reads its own session; another account sees nothing, and cannot attach it to the owner's id.
  const other = await actor();
  assert.deepEqual(unwrap(await user.client.from("onboarding_flow_sessions").select("session_id").eq("session_id", sessionId)),
    [{ session_id: sessionId }]);
  assert.deepEqual(unwrap(await other.client.from("onboarding_flow_sessions").select("session_id").eq("session_id", sessionId)), []);
  const forged = await other.client.rpc("upsert_onboarding_flow_session_checkpoint",
    checkpoint({ sessionId: randomUUID(), anonymousId, userId: user.id, page: "welcome", step: 0, seenAt: at(11), rank: 1 }));
  assert.match(forged.error?.message ?? "", /invalid_user_id/);
  assert.deepEqual(await sessionRows(sessionId), [row]);

  // A blank session id is ignored.
  await upsert(user.client, checkpoint({ sessionId: "  ", anonymousId, userId: user.id, page: "x", step: 0, seenAt: at(12), rank: 1 }));
  assert.deepEqual(await sqlJson(`select session_id from public.onboarding_flow_sessions where user_id = ${literal(user.id)}`),
    [{ session_id: sessionId }]);
});

test("app-start: onboarding checkpoints cannot be attributed to, or taken over from, another account", { timeout: 180_000 }, async () => {
  const [owner, other] = await Promise.all([actor(), actor()]);
  const sessionId = randomUUID();
  const seenAt = new Date().toISOString();
  await upsert(owner.client, checkpoint({ sessionId, anonymousId: randomUUID(), userId: owner.id, page: "currency", step: 1, seenAt, rank: 3 }));
  const [ownerRow] = await sessionRows(sessionId);

  // Another signed-in account replaying the owner's session id (without naming a user) must not take it over:
  // the table's own policies allow updates only to unowned or own rows.
  await other.client.rpc("upsert_onboarding_flow_session_checkpoint",
    checkpoint({ sessionId, anonymousId: randomUUID(), page: "hijacked", step: 9, seenAt, rank: 1 }));
  // Without signing in, nobody can file a session under an account (anon may insert only unowned rows).
  const spoofed = randomUUID();
  await client().rpc("upsert_onboarding_flow_session_checkpoint",
    checkpoint({ sessionId: spoofed, anonymousId: randomUUID(), userId: other.id, page: "welcome", step: 0, seenAt, rank: 1 }));

  const [after] = await sessionRows(sessionId);
  assert.deepEqual({
    ownerSession: { user_id: after.user_id, current_page_id: after.current_page_id },
    spoofedSessionOwners: (await sessionRows(spoofed)).map(({ user_id: id }) => id).filter(Boolean),
  }, {
    ownerSession: { user_id: owner.id, current_page_id: "currency" },
    spoofedSessionOwners: [],
  }, "upsert_onboarding_flow_session_checkpoint must apply the onboarding_flow_sessions ownership rule (20261221090000)");
  assert.deepEqual([after], [ownerRow]);
});

test("app-start: onboarding feedback is one JSON record per submission, readable by no client", { timeout: 120_000 }, async () => {
  const user = await actor();
  const submissionId = randomUUID();
  const feedback = {
    rating: 4, reasons: ["budget_fit", "too_long"], reason: "Import was hard to find",
    answers: { intent: "make_budget", currency: "EUR", monthly_spending_limit: 1500 },
  };
  const submit = (who, value) =>
    who.rpc("submit_onboarding_feedback_v1", { p_submission_id: submissionId, p_feedback: value });
  assert.equal((await submit(client(), feedback)).error?.code, "42501");
  assert.equal((await submit(user.client, { ...feedback, rating: 5 })).error?.code, "22023");
  unwrap(await submit(user.client, feedback));
  unwrap(await submit(user.client, feedback));
  assert.deepEqual(
    await sqlJson(`select submission_id, feedback from public.onboarding_feedback_responses where user_id = ${literal(user.id)}`),
    [{ submission_id: submissionId, feedback }],
  );
  assert.equal((await user.client.from("onboarding_feedback_responses").select("feedback")).error?.code, "42501");
});
