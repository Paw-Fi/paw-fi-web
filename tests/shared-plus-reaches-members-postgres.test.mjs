// Every member of a Space shares the owner's Plus (release audit M-9): also a
// member who joined before the plan started, and a member whose own Stripe plan
// has ended. The whole shipped schema runs in-process.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyMigration,
  createSpace,
  createUser,
  fullSchema,
  grantPlus,
} from "./full-schema-postgres.mjs";

const MIGRATION = "20261228040000_shared_plus_reaches_every_member.sql";
const SOON = "now() + interval '20 days'";
const PAST = "now() - interval '20 days'";

/** The account's own subscription row; `at` columns take SQL, the rest values. */
async function plan(db, user, fields, at = {}) {
  const columns = ["user_id", ...Object.keys(fields), ...Object.keys(at)];
  const values = [
    "$1",
    ...Object.keys(fields).map((_, index) => `$${index + 2}`),
    ...Object.values(at),
  ];
  await db.query(
    `insert into public.subscriptions(${columns.join(", ")}) values (${values.join(", ")})`,
    [user, ...Object.values(fields)],
  );
}

const free = (db, user) => plan(db, user, { plan: "free", status: "active" });
/** What the Stripe downgrade leaves: a free row that still names the subscription. */
const endedStripePlan = (db, user) =>
  plan(db, user, {
    plan: "free",
    status: "canceled",
    provider: "stripe",
    stripe_subscription_id: `sub_ended_${user}`,
    stripe_customer_id: `cus_${user}`,
  });
/** A Stripe trial that ended without a card. */
const pausedTrial = (db, user) =>
  plan(
    db,
    user,
    {
      plan: "plus",
      status: "paused",
      provider: "stripe",
      stripe_subscription_id: `sub_paused_${user}`,
      stripe_customer_id: `cus_${user}`,
    },
    { trial_end: PAST },
  );
const runningStripePlan = (db, user) =>
  plan(
    db,
    user,
    {
      plan: "plus",
      status: "active",
      provider: "stripe",
      stripe_subscription_id: `sub_live_${user}`,
      stripe_customer_id: `cus_${user}`,
    },
    { current_period_end: SOON },
  );
const runningStripeTrial = (db, user) =>
  plan(
    db,
    user,
    {
      plan: "plus",
      status: "trialing",
      provider: "stripe",
      stripe_subscription_id: `sub_trial_${user}`,
      stripe_customer_id: `cus_${user}`,
    },
    { trial_end: SOON },
  );
const endedAppStorePlan = (db, user) =>
  plan(db, user, {
    plan: "plus",
    status: "canceled",
    provider: "app_store",
    store_product_id: "monthly",
    app_store_original_transaction_id: `1000${user}`,
  });
/** The trial Moneko gives itself: no purchase id, and the marker on the account. */
async function runningOwnTrial(db, user, ends = SOON) {
  await plan(
    db,
    user,
    { plan: "plus", status: "trialing", provider: "stripe" },
    { trial_end: ends },
  );
  await db.query(
    "update public.users set paywall_return_trial_granted_at = now() where id = $1",
    [user],
  );
}

const own = async (db, user) =>
  (
    await db.query(
      `select plan, status, bound_to_user_id as shares, bound_to_household_id as space,
        stripe_subscription_id as stripe, stripe_customer_id as customer,
        app_store_original_transaction_id as store
      from public.subscriptions where user_id = $1`,
      [user],
    )
  ).rows[0] ?? null;
const call = async (db, sql, params) =>
  Object.values((await db.query(`select ${sql}`, params)).rows[0])[0];
const planStarts = (db, owner) =>
  call(db, "public.cascade_subscription_upgrade($1, 'plus', 'active')", [owner]);
const shared = (owner, space) => ({
  plan: "plus",
  status: "active",
  shares: owner,
  space,
  stripe: null,
  customer: null,
  store: null,
});

async function users(db, count) {
  const ids = [];
  for (let index = 0; index < count; index += 1) ids.push(await createUser(db));
  return ids;
}

test("a member who joined before the owner subscribed gets the plan when it starts", async (t) => {
  const db = await fullSchema(t);
  const [owner, early, later] = await users(db, 3);
  await free(db, early);
  const space = await createSpace(db, owner, [early, later]);

  await grantPlus(db, owner);
  assert.equal(await planStarts(db, owner), 2);

  assert.deepEqual(await own(db, early), shared(owner, space));
  assert.deepEqual(await own(db, later), shared(owner, space), "also without a row of their own");
  assert.equal(await planStarts(db, owner), 2, "a later notice refreshes the two, and binds nobody twice");
});

test("a member whose own Stripe plan has ended shares the owner's plan", async (t) => {
  const db = await fullSchema(t);
  const [owner, former] = await users(db, 2);
  await grantPlus(db, owner);
  await endedStripePlan(db, former);
  const space = await createSpace(db, owner, [former]);

  // What households-accept-invite asks when someone joins.
  assert.equal(
    await call(db, "public.bind_user_to_household_subscription($1, $2)", [former, space]),
    true,
  );
  assert.deepEqual(await own(db, former), shared(owner, space));
  assert.deepEqual(
    (
      await db.query(
        "select stripe_customer_id from public.user_stripe_mapping where user_id = $1",
        [former],
      )
    ).rows,
    [{ stripe_customer_id: `cus_${former}` }],
    "the Stripe customer stays known",
  );
});

test("a member is bound at the moment their own trial pauses or their plan ends", async (t) => {
  const db = await fullSchema(t);
  const [owner, paused, ended] = await users(db, 3);
  await grantPlus(db, owner);
  await runningStripeTrial(db, paused);
  await runningStripePlan(db, ended);
  const space = await createSpace(db, owner, [paused, ended]);
  assert.equal(await planStarts(db, owner), 0, "both have a running plan of their own");

  // stripe-webhook writes the row, then calls the cascade for that account.
  await db.query(
    "update public.subscriptions set status = 'paused', trial_end = now() - interval '1 minute' where user_id = $1",
    [paused],
  );
  assert.equal(
    await call(db, "public.cascade_subscription_upgrade($1, 'plus', 'paused')", [paused]),
    1,
  );
  assert.deepEqual(await own(db, paused), shared(owner, space));

  await db.query(
    "update public.subscriptions set plan = 'free', status = 'canceled', current_period_end = null, ended_at = now() where user_id = $1",
    [ended],
  );
  assert.equal(await call(db, "public.cascade_subscription_cancellation($1)", [ended]), 1);
  assert.deepEqual(await own(db, ended), shared(owner, space));
});

test("a running plan, a running Stripe trial and a store purchase are left alone", async (t) => {
  const db = await fullSchema(t);
  const [owner, paying, trying, store] = await users(db, 4);
  await runningStripePlan(db, paying);
  await runningStripeTrial(db, trying);
  await endedAppStorePlan(db, store);
  await createSpace(db, owner, [paying, trying, store]);
  const before = [await own(db, paying), await own(db, trying), await own(db, store)];

  await grantPlus(db, owner);
  assert.equal(await planStarts(db, owner), 0);

  assert.deepEqual([await own(db, paying), await own(db, trying), await own(db, store)], before);
  assert.equal(before[2].store, `1000${store}`, "the store purchase still names its account");
});

test("the limit of five shared seats holds, and earlier members come first", async (t) => {
  const db = await fullSchema(t);
  const [owner, ...members] = await users(db, 8);
  const space = await createSpace(db, owner, members);

  await grantPlus(db, owner);
  assert.equal(await planStarts(db, owner), 5);

  const bound = [];
  for (const member of members) bound.push((await own(db, member))?.shares ?? null);
  assert.deepEqual(bound, [owner, owner, owner, owner, owner, null, null]);
  assert.deepEqual(await own(db, members[0]), shared(owner, space));
});

test("members of a Space owned by someone who borrows the plan get it too", async (t) => {
  const db = await fullSchema(t);
  const [owner, partner, friend] = await users(db, 3);
  const home = await createSpace(db, owner, [partner]);
  const trip = await createSpace(db, partner, [friend], "Trip");

  await grantPlus(db, owner);
  assert.equal(await planStarts(db, owner), 2);

  assert.deepEqual(await own(db, partner), shared(owner, home));
  assert.deepEqual(await own(db, friend), shared(owner, trip));
});

test("a late notice that a member's old Stripe plan has ended leaves the plan they share alone", async (t) => {
  const db = await fullSchema(t);
  const [owner, former, paused] = await users(db, 3);
  await grantPlus(db, owner);
  await endedStripePlan(db, former);
  await pausedTrial(db, paused);
  const space = await createSpace(db, owner, [former, paused]);
  assert.equal(await planStarts(db, owner), 2);
  // The payment functions write with the server's role (this database ends with the test).
  await db.exec("set role service_role");

  // stripe-webhook (downgradeOwnerSubscriptionToFree): Stripe says once more that the old plan has ended.
  const downgrade = await db.query(
    `update public.subscriptions set provider = 'stripe', plan = 'free', status = 'canceled',
        billing_interval = null, stripe_subscription_id = $2, current_period_end = null,
        cancel_at_period_end = false, trial_start = null, trial_end = null, ended_at = now(),
        last_event_id = 'evt_late', updated_at = now()
      where user_id = $1`,
    [former, `sub_ended_${former}`],
  );
  assert.equal(downgrade.affectedRows, 0);
  assert.equal(await call(db, "public.cascade_subscription_cancellation($1)", [former]), 0);
  assert.deepEqual(await own(db, former), shared(owner, space));

  // stripe-webhook (handleSubscriptionUpdated): the trial that paused sends another update.
  const ownStripePlan = (status, ends) =>
    db.query(
      `insert into public.subscriptions (user_id, provider, plan, status, stripe_subscription_id,
          stripe_customer_id, bound_to_user_id, bound_to_household_id, current_period_end, last_event_id)
        values ($1, 'stripe', 'plus', $2, $3, $4, null, null, ${ends}, 'evt_update')
        on conflict (user_id) do update set provider = excluded.provider, plan = excluded.plan,
          status = excluded.status, stripe_subscription_id = excluded.stripe_subscription_id,
          stripe_customer_id = excluded.stripe_customer_id, bound_to_user_id = null,
          bound_to_household_id = null, current_period_end = excluded.current_period_end,
          last_event_id = excluded.last_event_id`,
      [paused, status, `sub_paused_${paused}`, `cus_${paused}`],
    );
  await ownStripePlan("paused", "null");
  assert.deepEqual(await own(db, paused), shared(owner, space));

  // The member adds a card and pays: that plan is their own, and the seat is free again.
  await ownStripePlan("active", SOON);
  assert.deepEqual(await own(db, paused), {
    plan: "plus",
    status: "active",
    shares: null,
    space: null,
    stripe: `sub_paused_${paused}`,
    customer: `cus_${paused}`,
    store: null,
  });
});

test("sharing never shortens a trial of the member's own", async (t) => {
  const db = await fullSchema(t);
  const [owner, longer, shorter, forever, late] = await users(db, 5);
  // The owner starts a Stripe trial that ends in 3 days.
  await plan(
    db,
    owner,
    {
      plan: "plus",
      status: "trialing",
      provider: "stripe",
      stripe_subscription_id: "sub_owner",
      stripe_customer_id: "cus_owner",
    },
    { trial_end: "now() + interval '3 days'", current_period_end: "now() + interval '3 days'" },
  );
  await runningOwnTrial(db, longer, "now() + interval '6 days'");
  await runningOwnTrial(db, shorter, "now() + interval '1 day'");
  const space = await createSpace(db, owner, [longer, shorter]);
  const ownTrial = await own(db, longer);

  assert.equal(await call(db, "public.cascade_subscription_upgrade($1, 'plus', 'trialing')", [owner]), 1);
  assert.deepEqual(await own(db, longer), ownTrial, "its own trial lasts longer than the owner's");
  assert.equal((await own(db, shorter)).shares, owner);

  // The owner's trial becomes a paid plan, which lasts longer than the member's trial.
  await db.query(
    `update public.subscriptions set status = 'active', trial_end = null,
        current_period_end = now() + interval '30 days' where user_id = $1`,
    [owner],
  );
  assert.equal(await planStarts(db, owner), 2);
  assert.deepEqual(await own(db, longer), shared(owner, space));

  // Lifetime never ends, so it is shared at once.
  await plan(db, forever, {
    plan: "lifetime",
    status: "active",
    provider: "stripe",
    lifetime_source: "stripe",
    lifetime_source_id: "pi_forever",
  });
  await runningOwnTrial(db, late, "now() + interval '6 days'");
  await createSpace(db, forever, [late], "Forever");
  assert.equal(await call(db, "public.cascade_subscription_upgrade($1, 'lifetime', 'active')", [forever]), 1);
  assert.deepEqual([(await own(db, late)).plan, (await own(db, late)).shares], ["lifetime", forever]);
});

/** A trial Moneko gave the owner ends without any notice: the rows only grow old. */
const trialEndsSilently = (db, owner) =>
  db.query(
    `update public.subscriptions set trial_end = ${PAST}, current_period_end = ${PAST}
      where $1 in (user_id, bound_to_user_id)`,
    [owner],
  );
const bind = (db, member, space) =>
  call(db, "public.bind_user_to_household_subscription($1, $2)", [member, space]);

test("a member still bound to a plan that has ended gets the next owner's plan", async (t) => {
  const db = await fullSchema(t);
  const [first, paused, next, member, other, happy, running] = await users(db, 7);
  // Two owners on a trial, each with a member who shares it; both trials end.
  for (const [owner, sharer] of [[first, member], [paused, other]]) {
    await plan(
      db,
      owner,
      { plan: "plus", status: "trialing", provider: "stripe" },
      { trial_end: SOON, current_period_end: SOON },
    );
    assert.equal(await bind(db, sharer, await createSpace(db, owner, [sharer])), true);
  }
  await trialEndsSilently(db, first);
  await db.query(
    `update public.subscriptions set status = 'paused', trial_end = ${PAST}, current_period_end = null
      where user_id = $1`,
    [paused],
  );
  assert.equal(await call(db, "public.cascade_subscription_upgrade($1, 'plus', 'paused')", [paused]), 1);
  assert.deepEqual([(await own(db, member)).shares, (await own(db, other)).shares], [first, paused]);
  // Somebody else shares a plan that runs.
  await grantPlus(db, running);
  const runningSpace = await createSpace(db, running, [happy]);
  assert.equal(await bind(db, happy, runningSpace), true);

  const space = await createSpace(db, next, [member, other, happy], "Next");
  await grantPlus(db, next);
  assert.equal(await planStarts(db, next), 2);

  assert.deepEqual(await own(db, member), shared(next, space));
  assert.deepEqual(await own(db, other), shared(next, space));
  assert.deepEqual(await own(db, happy), shared(running, runningSpace), "a plan that runs stays");
});

test("an account bound to a plan that has ended takes the plan of another Space it belongs to", async (t) => {
  const db = await fullSchema(t);
  const [first, next, member] = await users(db, 3);
  await plan(
    db,
    first,
    { plan: "plus", status: "trialing", provider: "stripe" },
    { trial_end: SOON, current_period_end: SOON },
  );
  assert.equal(await bind(db, member, await createSpace(db, first, [member])), true);
  await trialEndsSilently(db, first);
  await grantPlus(db, next);
  const space = await createSpace(db, next, [member], "Next");

  // stripe-webhook: a late notice for an old plan of the member's own.
  assert.equal(await call(db, "public.cascade_subscription_cancellation($1)", [member]), 1);
  assert.deepEqual(await own(db, member), shared(next, space));
});

test("the refund of a member's own Lifetime never takes the Lifetime they share", async (t) => {
  const db = await fullSchema(t);
  const [owner, member] = await users(db, 2);
  const ownLifetime = (user, purchase) =>
    plan(db, user, {
      plan: "lifetime", status: "active", provider: "stripe", lifetime_source: "stripe", lifetime_source_id: purchase,
    });
  await ownLifetime(owner, "pi_owner");
  await ownLifetime(member, "pi_member");
  const space = await createSpace(db, owner, [member]);
  const refund = (source, purchase, event) =>
    call(db, "public.revoke_lifetime_entitlement_v1($1, $2, $3, $4)", [member, source, purchase, event]);
  const sharesLifetime = { ...shared(owner, space), plan: "lifetime" };

  // Stripe sends several notices for one refund (charge.refunded, refund.created, refund.updated).
  assert.equal(await refund("stripe", "pi_member", "evt_charge_refunded"), true);
  assert.deepEqual(await own(db, member), sharesLifetime);
  assert.equal(await refund("stripe", "pi_member", "evt_refund_updated"), false);
  assert.deepEqual(await own(db, member), sharesLifetime);

  // An App Store Lifetime from before the sharing moves to another account.
  await db.query(
    "update public.subscriptions set lifetime_source = 'app_store', lifetime_source_id = '2000' where user_id = $1",
    [member],
  );
  assert.equal(await refund("app_store", "2000", "app_store_ownership_transfer:2000"), false);
  assert.deepEqual(await own(db, member), sharesLifetime);
});

test("the repair binds the members who should share a plan today, and nobody else", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const [owner, early, paused, former, paying, trial, store, stranger] = await users(db, 8);
  await free(db, early);
  await pausedTrial(db, paused);
  await endedStripePlan(db, former);
  await runningStripePlan(db, paying);
  await runningOwnTrial(db, trial);
  await endedAppStorePlan(db, store);
  await free(db, stranger);
  const space = await createSpace(db, owner, [early, paused, former, paying, trial, store]);
  const [freeOwner, other] = await users(db, 2);
  await free(db, other);
  await createSpace(db, freeOwner, [other], "No plan");
  await grantPlus(db, owner);

  // The causes, before the migration: the plan starts and nobody is bound, and
  // a join is refused for the id of a plan that has ended.
  assert.equal(await planStarts(db, owner), 0);
  assert.equal(
    await call(db, "public.bind_user_to_household_subscription($1, $2)", [paused, space]),
    false,
  );
  const untouched = async () => [
    await own(db, owner),
    await own(db, paying),
    await own(db, trial),
    await own(db, store),
    await own(db, stranger),
    await own(db, other),
  ];
  const before = await untouched();

  await applyMigration(db, MIGRATION);

  for (const member of [early, paused, former]) {
    assert.deepEqual(await own(db, member), shared(owner, space));
  }
  assert.deepEqual(await untouched(), before, "own plans, the running trial, the store purchase and other Spaces");

  const once = (await db.query("select * from public.subscriptions order by user_id")).rows;
  await applyMigration(db, MIGRATION);
  assert.deepEqual(
    (await db.query("select * from public.subscriptions order by user_id")).rows,
    once,
    "running it again changes nothing",
  );
});

test("the repair reaches the members of a Space whose owner it has just bound", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const [owner, partner, friend] = await users(db, 3);
  await free(db, partner);
  const home = await createSpace(db, owner, [partner]);
  const trip = await createSpace(db, partner, [friend], "Trip");
  await grantPlus(db, owner);

  await applyMigration(db, MIGRATION);

  assert.deepEqual(await own(db, partner), shared(owner, home));
  assert.deepEqual(await own(db, friend), shared(owner, trip));
});

test("the repair also binds a member who is still bound to a plan that has ended", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const [first, next, running, member, stale, happy] = await users(db, 6);
  for (const owner of [first, running]) await grantPlus(db, owner);
  const ended = await createSpace(db, first, [member, stale]);
  const runningSpace = await createSpace(db, running, [happy]);
  for (const [sharer, space] of [[member, ended], [stale, ended], [happy, runningSpace]]) {
    assert.equal(await bind(db, sharer, space), true);
  }
  await trialEndsSilently(db, first);
  // This member's row still says that the plan runs; the plan it borrows has ended.
  await db.query(`update public.subscriptions set current_period_end = ${SOON} where user_id = $1`, [stale]);
  await grantPlus(db, next);
  const space = await createSpace(db, next, [member, stale, happy], "Next");
  // Dev has no such function before the release.
  await db.exec("drop function public.user_has_plus_entitlement(uuid)");

  await applyMigration(db, MIGRATION);

  assert.deepEqual(await own(db, member), shared(next, space));
  assert.deepEqual(await own(db, stale), shared(next, space));
  assert.deepEqual(await own(db, happy), shared(running, runningSpace), "a plan that runs stays");
  const once = (await db.query("select * from public.subscriptions order by user_id")).rows;
  await applyMigration(db, MIGRATION);
  assert.deepEqual((await db.query("select * from public.subscriptions order by user_id")).rows, once);
});

test("the repair brings a member's copy up to date when the owner got Lifetime by hand", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const [owner, member] = await users(db, 2);
  await plan(
    db,
    owner,
    { plan: "plus", status: "trialing", provider: "stripe" },
    { trial_end: SOON, current_period_end: SOON },
  );
  const space = await createSpace(db, owner, [member]);
  assert.equal(await bind(db, member, space), true);
  await trialEndsSilently(db, owner);
  // Written in the database: no function passes it on to the members.
  await db.query(
    `update public.subscriptions set plan = 'lifetime', status = 'active', lifetime_source = 'manual',
      trial_end = null, current_period_end = null where user_id = $1`,
    [owner],
  );
  assert.equal(await call(db, "public.user_has_plus_entitlement($1)", [member]), false);

  await applyMigration(db, MIGRATION);

  assert.equal(await call(db, "public.user_has_plus_entitlement($1)", [member]), true);
  assert.deepEqual(await own(db, member), { ...shared(owner, space), plan: "lifetime" });
});

test("the repair respects a Space that is already full", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const [owner, ...members] = await users(db, 8);
  const space = await createSpace(db, owner, members);
  await grantPlus(db, owner);
  // Four members were bound when they joined; three never were.
  for (const member of members.slice(0, 4)) {
    assert.equal(
      await call(db, "public.bind_user_to_household_subscription($1, $2)", [member, space]),
      true,
    );
  }

  await applyMigration(db, MIGRATION);

  const bound = [];
  for (const member of members) bound.push((await own(db, member))?.shares ?? null);
  assert.deepEqual(bound, [owner, owner, owner, owner, owner, null, null]);
});

test("only the server may call the new function, and the old ones keep their rights", async (t) => {
  const db = await fullSchema(t, { until: MIGRATION });
  const settings = async () =>
    (
      await db.query(
        `select proname, prosecdef, proconfig::text, proacl::text, pg_get_userbyid(proowner) as owner,
          pg_get_function_identity_arguments(oid) as arguments
        from pg_proc where pronamespace = 'public'::regnamespace and proname in
          ('bind_user_to_household_subscription', 'cascade_subscription_upgrade', 'cascade_subscription_cancellation',
            'revoke_lifetime_entitlement_v1')
        order by proname`,
      )
    ).rows;
  const before = await settings();
  await applyMigration(db, MIGRATION);
  assert.deepEqual(await settings(), before);

  const may = async (role) =>
    call(db, "has_function_privilege($1, 'public.share_plus_with_space_members_v1(uuid)', 'execute')", [role]);
  assert.deepEqual(
    [await may("anon"), await may("authenticated"), await may("service_role")],
    [false, false, true],
  );
});
