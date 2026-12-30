import assert from "node:assert/strict";
import { test } from "node:test";
import { countRoundTrips } from "./round-trips.mjs";
import { describeTrip } from "./verify-harness.mjs";

// How often the reads people wait for go to the database (or Stripe) before
// they answer. round-trips.mjs explains the steps; a new entry in a list below
// is a wait every reader gets.

const USER = "11111111-1111-4111-8111-111111111111";
const ok = (data) => ({ data, error: null });
const failed = { data: null, error: { code: "57P01", message: "database unavailable" } };
const SIGN_IN = ["auth getUser"];

/** Answers by the name of the call; one nobody expects fails the test. */
const answers = (replies) => (request) => {
  const trip = request.kind === "service" ? request.name : describeTrip(request);
  if (trip === "auth getUser") return replies[trip] ?? ok({ user: { id: USER } });
  if (!(trip in replies)) throw new Error(`Asked for something new: ${trip}`);
  const reply = replies[trip];
  return typeof reply === "function" ? reply(request) : reply;
};

// ── get-subscription: every start of the app ────────────────────────────────

const subscription = {
  id: "22222222-2222-4222-8222-222222222222", user_id: USER, provider: "stripe", plan: "plus", status: "active",
  billing_interval: "monthly", payment_interval: null, commitment_months: null, commitment_end: null,
  current_period_end: "2027-01-12T00:00:00+00:00", cancel_at_period_end: false, stripe_subscription_id: null,
  stripe_customer_id: null, bound_to_user_id: null, bound_to_household_id: null, store_product_id: null,
  app_store_in_app_ownership_type: null, created_at: "2026-12-12T00:00:00+00:00", updated_at: "2026-12-12T00:00:00+00:00",
};
const invoice = {
  id: "in_1", amount_paid: 499, currency: "eur", status: "paid", created: 1765500000,
  hosted_invoice_url: "https://stripe.invalid/in_1", invoice_pdf: "https://stripe.invalid/in_1.pdf",
};
const features = [{ feature: "bank_sync", included: true, limit_value: null }];

async function readSubscription(row, replies = {}, failedLoads = 0, path = "") {
  let clients = 0;
  const counted = await countRoundTrips(
    "get-subscription/index.ts",
    answers({
      "select subscriptions": ok(row),
      "rpc get_user_subscription": ok(row ? [{ ...row }] : []),
      "rpc get_subscription_plan_features": ok(features),
      "stripe invoices": { data: [invoice] },
      "stripe subscription": { default_payment_method: { id: "pm_1", card: { brand: "visa", last4: "4242", exp_month: 1, exp_year: 2030 } }, items: { data: [] } },
      ...replies,
    }),
    {
      services: (ask) => ({
        stubs: {
          "https://esm.sh/stripe@13.10.0": {
            default: class Stripe {
              static createFetchHttpClient = () => ({});
              constructor() {
                if (++clients <= failedLoads) throw new Error("Stripe can't be loaded");
              }
              invoices = { list: () => ask("stripe invoices") };
              subscriptions = { retrieve: () => ask("stripe subscription") };
              prices = { list: () => ask("stripe prices"), retrieve: () => ask("stripe prices") };
            },
          },
        },
      }),
    },
  );
  const read = (path = "") => counted.call(null, { method: "GET", path });
  return { ...(await read(path)), clients, again: read };
}
const BOTH = ["rpc get_user_subscription", "select subscriptions"];
const FEATURES = "rpc get_subscription_plan_features";
const withCustomer = { ...subscription, plan: "lifetime", stripe_customer_id: "cus_1" };

test("the subscription of someone without a Stripe customer waits three times and never loads Stripe", async () => {
  const { steps, body, clients } = await readSubscription(subscription);
  assert.deepEqual(steps, [SIGN_IN, BOTH, [FEATURES]]);
  assert.deepEqual(body.features, features);
  assert.equal(clients, 0);
  const free = await readSubscription(null);
  assert.deepEqual(free.steps, [SIGN_IN, BOTH]);
  assert.equal(free.body.plan, "free");
  assert.equal(free.clients, 0);
});

test("invoices and payment method come while the plan's features are read", async () => {
  const lifetime = await readSubscription(withCustomer);
  assert.deepEqual(lifetime.steps, [SIGN_IN, BOTH, [FEATURES, "stripe invoices"]]);
  assert.equal(lifetime.body.invoices[0].amount_paid, 4.99);
  assert.equal(lifetime.body.payment_method, null);
  const recurring = await readSubscription({ ...withCustomer, stripe_subscription_id: "sub_1" });
  assert.deepEqual(recurring.steps, [SIGN_IN, BOTH, [FEATURES, "stripe invoices", "stripe subscription"]]);
  assert.equal(recurring.body.payment_method.last4, "4242");
});

test("the phone asks for the plan only: two waits, and never a word with Stripe", async () => {
  // As most subscribers have it: Plus, paid in euros at the price of their country.
  const row = { ...withCustomer, plan: "plus", stripe_subscription_id: "sub_1" };
  const price = { id: "price_eur", unit_amount: null, recurring: { interval: "month" } };
  const stripe = {
    "stripe subscription": { currency: "eur", default_payment_method: null, items: { data: [{ price }] } },
    "stripe prices": ({ args: [asked] }) =>
      typeof asked === "string"
        ? { ...price, currency_options: { eur: { unit_amount: 499 } } }
        : { data: [{ id: "price_eur_year", currency: "eur", unit_amount: 3999 }] },
  };
  const page = await readSubscription(row, stripe);
  assert.deepEqual(page.steps.slice(0, 3), [SIGN_IN, BOTH, [FEATURES, "stripe invoices", "stripe subscription"]]);
  assert.ok(page.steps.length > 3, "the prices come one after the other");

  const phone = await readSubscription(row, stripe, 0, "?details=plan");
  assert.deepEqual([phone.status, phone.steps, phone.clients], [200, [SIGN_IN, BOTH], 0]);
  // What the phone reads is the same; the rest is empty, not missing.
  assert.deepEqual(phone.body.subscription, page.body.subscription);
  assert.deepEqual(Object.keys(phone.body), Object.keys(page.body));
  assert.deepEqual([phone.body.features, phone.body.payment_method, phone.body.invoices, phone.body.plan_prices], [null, null, [], null]);
  assert.deepEqual((await readSubscription(null, {}, 0, "?details=plan")).body, (await readSubscription(null)).body);
});

test("a failing part of the subscription answers as before", async () => {
  const row = { ...withCustomer, stripe_subscription_id: "sub_1" };
  const lost = () => {
    throw new Error("Stripe is down");
  };
  // Without the invoices the payment method isn't shown either.
  const noInvoices = await readSubscription(row, { "stripe invoices": lost });
  assert.deepEqual([noInvoices.status, noInvoices.body.invoices, noInvoices.body.payment_method], [200, [], null]);
  const noMethod = await readSubscription(row, { "stripe subscription": lost });
  assert.deepEqual([noMethod.status, noMethod.body.invoices.length, noMethod.body.payment_method], [200, 1, null]);
  const noFeatures = await readSubscription(row, { [FEATURES]: failed });
  assert.deepEqual([noFeatures.status, noFeatures.body.features, noFeatures.body.invoices.length], [200, null, 1]);
  const noAnswer = await readSubscription(row, { "rpc get_user_subscription": failed });
  assert.deepEqual([noAnswer.status, noAnswer.body], [500, { error: "Failed to get subscription" }]);
  const noRow = await readSubscription(row, { "select subscriptions": failed });
  assert.deepEqual([noRow.status, noRow.body.subscription.is_system_granted_trial], [200, false]);
  // Stripe that can't be loaded costs one answer its invoices, not every later one too.
  const noStripe = await readSubscription(row, {}, 1);
  assert.deepEqual([noStripe.status, noStripe.body.subscription.plan, noStripe.body.invoices], [200, "lifetime", []]);
  const next = await noStripe.again();
  assert.deepEqual([next.status, next.body.invoices.length, next.body.payment_method.last4], [200, 1, "4242"]);
});

// ── Spaces ──────────────────────────────────────────────────────────────────

const PARTNER = "33333333-3333-4333-8333-333333333333";
const SPACE = "44444444-4444-4444-8444-444444444444";
const INVITE = "55555555-5555-4555-8555-555555555555";
const invite = {
  id: INVITE, household_id: SPACE, inviter_id: PARTNER, invited_user_id: null, status: "pending", expires_at: null,
  personal_message: null, is_reusable: true, invited_role: "member", token: "token",
  households: { id: SPACE, name: "Home", cover_image_url: null, is_portfolio: false },
};
const joined = {
  success: true, household_id: SPACE, member_id: "member", invite_id: INVITE, inviter_id: PARTNER, member_created: true,
};
const accept = (replies = {}, options = {}) =>
  countRoundTrips(
    "households-accept-invite/index.ts",
    answers({
      "rpc households_accept_invite_v1": ok(joined),
      "select households": ok({ name: "Home", owner_id: PARTNER }),
      "select subscriptions": ({ single }) => ({ ...ok(single ? { ...subscription, user_id: PARTNER } : null), count: 1 }),
      "rpc bind_user_to_household_subscription": ok(true),
      "select users": ok({ id: USER, email: "me@example.invalid", full_name: "Me" }),
      "select household_members": ok([{ user_id: USER }, { user_id: PARTNER }]),
      "insert notification_events": ({ value }) => ok(value),
      "auth getUserById": ok({ user: { id: PARTNER, email: "partner@example.invalid" } }),
      "a mail": { success: true },
      ...replies,
    }),
    {
      services: (ask) => ({ stubs: { "shared/email-service.ts": { sendEmail: (mail) => ask("a mail", mail) } } }),
      ...options,
    },
  );
const BINDING = [
  ["rpc households_accept_invite_v1"],
  ["select households"],
  ["select subscriptions"],
  ["select subscriptions", "select subscriptions"],
  ["rpc bind_user_to_household_subscription"],
];

test("joining a Space doesn't wait for the notifications and two mails", async () => {
  const { status, body, steps, afterwards } = await (await accept()).call({ token: "token" });
  assert.deepEqual([status, body], [200, { success: true, household_id: SPACE, member_id: "member" }]);
  assert.deepEqual(steps, [SIGN_IN, ...BINDING]);
  assert.deepEqual(afterwards, [
    ["select household_members (all)", "select users"],
    ["insert notification_events"],
    ["select subscriptions", "select subscriptions"],
    ["auth getUserById", "select users", "select users"],
    ["a mail"],
    ["a mail"],
  ]);
});

test("whatever fails after joining, the person has joined; without a background all of it comes before the answer", async () => {
  for (const lost of ["insert notification_events", "select household_members", "select users", "a mail"]) {
    const { status, body } = await (await accept({ [lost]: () => { throw new Error("lost"); } })).call({ token: "token" });
    assert.deepEqual([status, body.success], [200, true], lost);
  }
  const waiting = await (await accept({}, { background: false })).call({ token: "token" });
  assert.deepEqual([waiting.steps.length, waiting.afterwards], [12, []]);
  assert.deepEqual(waiting.steps.slice(-2), [["a mail"], ["a mail"]]);
});

test("without shared Plus access joining asks for nothing more and mails nobody", async () => {
  const none = await (await accept({ "select subscriptions": ok(null) })).call({ token: "token" });
  assert.deepEqual(none.steps, [SIGN_IN, ...BINDING.slice(0, 3)]);
  assert.deepEqual(none.afterwards, [["select household_members (all)", "select users"], ["insert notification_events"]]);
  const refused = await (await accept({ "rpc households_accept_invite_v1": ok({ success: false, error_code: "EXPIRED" }) })).call({ token: "token" });
  assert.deepEqual([refused.status, refused.steps.length, refused.afterwards], [410, 2, []]);
});

const preview = (replies = {}) =>
  countRoundTrips(
    "households-validate-invite/index.ts",
    answers({
      "select invites": ok(invite),
      "select household_members": ({ filters }) => ok(JSON.stringify(filters).includes(PARTNER) ? { id: "creator" } : null),
      "select users": ok({ email: "partner@example.invalid", full_name: "Partner", avatar_url: null }),
      ...replies,
    }),
  );

test("an invitation opens after two waits", async () => {
  const signedIn = await (await preview()).call({ token: "token" });
  assert.deepEqual([signedIn.status, signedIn.body.valid, signedIn.body.inviter.full_name], [200, true, "Partner"]);
  assert.deepEqual(signedIn.steps, [
    ["auth getUser", "select invites"],
    ["select household_members (one)", "select household_members (one)", "select users"],
  ]);
  const visitor = await (await preview()).call({ token: "token" }, { headers: { Authorization: "" } });
  assert.deepEqual([visitor.status, visitor.steps.length], [200, 2]);
});

test("an invitation is refused as before, in the same order", async () => {
  const answer = async (replies) => {
    const { status, body } = await (await preview(replies)).call({ token: "token" });
    return [status, body.error_code ?? body.error];
  };
  const member = { "select household_members": ok({ id: "any" }) };
  const lost = { data: { user: null }, error: { name: "AuthRetryableFetchError" } };
  assert.deepEqual(await answer({ "select invites": { data: null, error: { code: "PGRST116" } }, "auth getUser": lost }), [404, "NOT_FOUND"]);
  assert.deepEqual(await answer({ "select invites": failed, "auth getUser": lost }), [500, "Failed to validate invitation"]);
  assert.deepEqual(await answer({ "auth getUser": lost }), [500, "Failed to validate invitation"]);
  for (const status of ["pending", "accepted", "revoked", "expired"])
    assert.deepEqual(await answer({ ...member, "select invites": ok({ ...invite, status }) }), [409, "ALREADY_MEMBER"]);
  for (const [status, code, error] of [["accepted", 409, "ACCEPTED"], ["revoked", 410, "REVOKED"], ["expired", 410, "EXPIRED"], ["odd", 409, "INVALID_STATUS"]])
    assert.deepEqual(await answer({ "select invites": ok({ ...invite, status }) }), [code, error]);
  assert.deepEqual(await answer({ "select household_members": ok(null) }), [409, "INVALID_STATUS"]);
  assert.deepEqual(await answer({ "select household_members": failed }), [500, "Failed to validate invitation"]);
  assert.deepEqual(await answer({ "select users": failed }), [200, undefined]);
});

test("sharing an invitation link waits three times", async () => {
  const create = await countRoundTrips(
    "households-create-invite/index.ts",
    answers({
      "select users": ok({ full_name: "Me", email: "me@example.invalid" }),
      "select households": ok({ id: SPACE, name: "Home", is_portfolio: false }),
      "select household_members": ok({ role: "owner" }),
      "insert invites": ({ value }) => ok(value),
    }),
  );
  const { status, body, steps } = await create.call({ household_id: SPACE, is_reusable: true });
  assert.deepEqual([status, body.invited_role], [200, "admin"]);
  assert.deepEqual(steps, [SIGN_IN, ["select household_members (one)", "select households"], ["insert invites"]]);
});

test("reminding a member waits three times", async () => {
  const remind = (replies = {}) =>
    countRoundTrips(
      "households-remind-member/index.ts",
      answers({
        "select household_members": ok({ id: "member" }),
        "select users": ok({ full_name: "Me", email: "me@example.invalid" }),
        "select households": ok({ name: "Home" }),
        "rpc create_member_reminder_event": ({ args }) => ok({ created: true, event_id: args.p_payload.sender_name }),
        ...replies,
      }),
    );
  const request = { household_id: SPACE, target_user_id: PARTNER };
  const { status, body, steps } = await (await remind()).call(request);
  assert.deepEqual([status, body.notification_id], [200, "Me"]);
  assert.deepEqual(steps, [
    SIGN_IN,
    ["select household_members (one)", "select household_members (one)", "select households", "select users"],
    ["rpc create_member_reminder_event"],
  ]);
  assert.equal((await (await remind({ "select household_members": ok(null) })).call(request)).status, 403);
  assert.equal((await (await remind({ "select users": failed, "select households": failed })).call(request)).body.notification_id, "A member");
});

const spaceExpense = {
  id: "expense", user_id: PARTNER, household_id: SPACE, split_group_id: "group", date: "2026-12-20", amount_cents: 3000,
  currency: "EUR", category: "groceries", privacy_scope: "full", is_recurring: false, analytics_class: "spending",
  analytics_is_final: true, analytics_spending_multiplier: 1, analytics_counts_toward_income: false,
};
/** Only an empty page ends a paged read. */
const pages = (rows) => ({ filters }) => ok(filters.some(([method]) => method === "gt") ? [] : rows);
const summary = (replies = {}) =>
  countRoundTrips(
    "households-summary/index.ts",
    answers({
      "select household_members": ok({ id: "member" }),
      "select expenses": pages([spaceExpense]),
      "select expense_split_groups": pages([{
        id: "group", expense_id: "expense", payer_user_id: PARTNER, total_amount_cents: 3000, created_at: "2026-12-20", currency: "EUR",
        expense_split_lines: [{ user_id: USER, amount_cents: 1000, is_settled: false }, { user_id: PARTNER, amount_cents: 2000, is_settled: false }],
      }]),
      "select household_settlement_event_allocations_v2": pages([
        { id: "paid", payer_user_id: USER, participant_user_id: PARTNER, allocated_amount_cents: 400, split_group_id: "group" },
      ]),
      "select shared_budgets": ok([{
        id: "budget", name: "Home", currency: "EUR", period: "monthly", amount_cents: 6000, budget_type: "household",
        warn_threshold: 0.8, alert_threshold: 1,
      }]),
      ...replies,
    }),
  );
const month = { household_id: SPACE, currency: "EUR", start_date: "2026-12-01", end_date: "2026-12-31" };

test("the summary of a Space waits for one part of it instead of for each in a row", async () => {
  const { status, body, steps } = await (await summary()).call(month);
  assert.equal(status, 200);
  const paged = ["select expense_split_groups", "select expenses", "select household_settlement_event_allocations_v2"];
  assert.deepEqual(steps, [SIGN_IN, [...paged, "select household_members (one)", "select shared_budgets"].sort(), paged]);
  assert.equal(body.totals.total_expenses_cents, 3000);
  assert.equal(body.budgets[0].remaining_cents, 3000);
  assert.deepEqual(body.balances, { [USER]: -1400, [PARTNER]: 1400 });
});

test("a summary is refused and fails as before, in the same order", async () => {
  const order = [
    ["select household_members", 403, "You are not a member of this household"],
    ["select expenses", 500, "Failed to fetch expenses"],
    ["select expense_split_groups", 500, "Failed to fetch splits"],
    ["select household_settlement_event_allocations_v2", 500, "Failed to fetch settlements"],
    ["select shared_budgets", 500, "Failed to fetch budgets"],
  ];
  // Everything from here on fails: the first of them answers.
  for (const [index, [, status, error]] of order.entries()) {
    const answer = await (await summary(Object.fromEntries(order.slice(index).map(([trip]) => [trip, failed])))).call(month);
    assert.deepEqual([answer.status, answer.body], [status, { error }]);
  }
  // Without splits nobody asks what is settled.
  const single = await (await summary({
    "select expenses": pages([{ ...spaceExpense, split_group_id: null }]),
    "select expense_split_groups": ok([]),
    "select household_settlement_event_allocations_v2": failed,
  })).call(month);
  assert.deepEqual([single.status, single.body.balances], [200, {}]);
});

// ── email-import-settings ───────────────────────────────────────────────────

const WALLET = "66666666-6666-4666-8666-666666666666";
const mailContact = {
  id: "contact", email_import_enabled: true, email_import_household_id: SPACE, email_import_is_portfolio: false,
  email_import_account_id: WALLET,
};
const mailSettings = (replies = {}) =>
  countRoundTrips(
    "email-import-settings/index.ts",
    answers({
      "auth getUser": ok({ user: { id: USER, email: "me@example.invalid" } }),
      "select user_contacts": ok(mailContact),
      "select email_import_sender_whitelist": ok([
        { id: "sender", sender_email: "a@example.invalid", normalized_sender_email: "a@example.invalid", created_at: "x", verified_at: null },
      ]),
      "select households": ok({ name: "Home" }),
      "select accounts": ok({ name: "Bank" }),
      "delete email_import_sender_whitelist": ok(null),
      ...replies,
    }),
  );
const CONTACT = ["select email_import_sender_whitelist", "select user_contacts"];

test("the settings of the email import open after two or three waits", async () => {
  const shared = await (await mailSettings()).call({ action: "get" });
  assert.deepEqual([shared.status, shared.body.data.scopeName, shared.body.data.accountName], [200, "Home", "Bank"]);
  assert.equal(shared.body.data.whitelistEmails.length, 1);
  assert.deepEqual(shared.steps, [SIGN_IN, CONTACT, ["select accounts", "select households"]]);
  const personal = await (await mailSettings({ "select user_contacts": ok(null) })).call({ action: "get" });
  assert.deepEqual([personal.body.data.scopeName, personal.body.data.accountName, personal.body.data.enabled], ["Personal", null, false]);
  assert.deepEqual(personal.steps, [SIGN_IN, CONTACT]);
});

test("after a change of the email import its settings are read again", async () => {
  let changed = false;
  const settings = await mailSettings({
    "delete email_import_sender_whitelist": () => ((changed = true), ok(null)),
    "select user_contacts": () => ok({ ...mailContact, email_import_enabled: !changed }),
    "select email_import_sender_whitelist": () => ok(changed ? [] : null),
  });
  const { status, body, steps } = await settings.call({ action: "remove_whitelist", email: "a@example.invalid" });
  assert.deepEqual([status, body.data.enabled, body.data.whitelistEmails], [200, false, []]);
  assert.deepEqual(steps.slice(0, 3), [SIGN_IN, ["select user_contacts"], ["delete email_import_sender_whitelist"]]);
  assert.deepEqual(steps.at(-1), ["select accounts", "select households"]);
});

test("settings of the email import that can't be read fail as before; a name that is missing doesn't matter", async () => {
  for (const trip of ["select user_contacts", "select email_import_sender_whitelist"]) {
    const { status, body } = await (await mailSettings({ [trip]: failed })).call({ action: "get" });
    assert.deepEqual([status, body.code], [500, "SERVER_ERROR"], trip);
  }
  const { status, body } = await (await mailSettings({ "select households": failed, "select accounts": failed })).call({ action: "get" });
  assert.deepEqual([status, body.data.scopeName, body.data.accountName], [200, "Shared space", null]);
});

// ── merchant-user-search: while someone types the name of a shop ────────────

const ENTRY = "77777777-7777-4777-8777-777777777777";
const lidl = { id: "88888888-8888-4888-8888-888888888888", canonical_name: "Lidl", domain: "lidl.example" };
const shops = (replies = {}) =>
  countRoundTrips(
    "merchant-user-search/index.ts",
    answers({
      "rpc merchant_resolution_descriptor_key": ({ args }) => ok(args.p_merchant?.toLowerCase() || null),
      "select expenses": ok({ id: ENTRY, user_id: USER, household_id: null, merchant: "Lidl Berlin", raw_text: "x", merchant_structured_name: "Lidl GmbH" }),
      "select merchant_user_overrides": ok(null),
      "select merchant_aliases": ok([]),
      "select merchants": ({ single }) => ok(single ? null : []),
      "select merchant_search_cache": ok(null),
      "rpc claim_merchant_search_refresh": ok(true),
      "rpc consume_merchant_search_quota": ok(true),
      "rpc complete_merchant_search_refresh": ok(true),
      "rpc release_merchant_search_refresh": ok(true),
      "rpc apply_merchant_user_evidence": ok(true),
      "insert merchants": ({ value }) => ok({ ...lidl, canonical_name: value.canonical_name }),
      "logo.dev": [{ name: "Lidl", domain: "lidl.example" }],
      ...replies,
    }),
    {
      env: { LOGO_DEV_SECRET_KEY: "key" },
      services: (ask) => ({ stubs: { "shared/logo-dev-discovery.ts": { searchLogoDevCandidates: () => ask("logo.dev") } } }),
    },
  );
const KEY = "rpc merchant_resolution_descriptor_key";
const OUTSIDE = [
  ["rpc claim_merchant_search_refresh"], ["rpc consume_merchant_search_quota"], ["logo.dev"],
  ["rpc complete_merchant_search_refresh"],
];
/** The calls of one step without counting how often each is made. */
const kinds = (steps) => steps.map((step) => [...new Set(step)]);

test("a shop is looked up in our own data after three waits", async () => {
  const own = ["select merchant_aliases", "select merchant_search_cache", "select merchant_user_overrides", "select merchants"];
  const cached = await (await shops({ "select merchant_search_cache": ok({ candidates: [{ name: "Lidl", domain: "lidl.example" }] }) }))
    .call({ action: "search", query: "Lidl" });
  assert.deepEqual(cached.body, { success: true, candidates: [{ name: "Lidl", domain: "lidl.example", source: "logo_dev" }], cacheHit: true, suppressed: false });
  assert.deepEqual(kinds(cached.steps), [SIGN_IN, [KEY], own]);
  const known = await (await shops({ "select merchants": ({ single }) => ok(single ? null : [lidl]) })).call({ action: "search", query: "Lidl" });
  assert.deepEqual(known.body.candidates, [{ id: lidl.id, name: "Lidl", domain: "lidl.example", source: "moneko" }]);
  assert.deepEqual(kinds(known.steps), [SIGN_IN, [KEY], own]);
  const outside = await (await shops()).call({ action: "search", query: "Lidl" });
  assert.equal(outside.body.candidates.length, 1);
  assert.deepEqual(kinds(outside.steps), [SIGN_IN, [KEY], own, ...OUTSIDE]);
  const forEntry = await (await shops()).call({ action: "search", query: "Lidl", transactionId: ENTRY });
  assert.deepEqual(kinds(forEntry.steps), [SIGN_IN, [KEY, "select expenses"], [KEY], own, ...OUTSIDE]);
});

test("the shop somebody chose is stored after six waits", async () => {
  const chosen = { query: "Lidl", selectedName: "Lidl", selectedDomain: "lidl.example", transactionId: ENTRY };
  const picked = await (await shops({ "select merchant_search_cache": ok({ candidates: [{ name: "Lidl", domain: "lidl.example" }] }), "select merchants": ok(lidl) }))
    .call({ ...chosen, action: "select" });
  assert.deepEqual([picked.status, picked.steps.length], [200, 6]);
  assert.deepEqual(picked.steps[1], [KEY, KEY, "select expenses"]);
  const own = await (await shops()).call({ ...chosen, action: "manual", selectedSource: "manual" });
  assert.equal(own.status, 200);
  assert.ok(own.steps.flat().includes("insert merchants"));
});

test("a search finds, refuses and fails in the same order as before", async () => {
  const search = async (replies, body = {}) => {
    const { status, body: answer, steps } = await (await shops(replies)).call({ action: "search", query: "Lidl", ...body });
    return [status, answer.candidates?.map(({ source }) => source).join() ?? answer.error, steps.flat().includes("logo.dev")];
  };
  const override = (row) => ({ filters }) => ok(JSON.stringify(filters).includes("merchant_text") ? row : null);
  const mapped = { action: "map", merchant_id: lidl.id, evidence_type: "user" };
  const LOST = [503, "Merchant search is temporarily unavailable", false];
  const inCache = { "select merchant_search_cache": ok({ candidates: [{ name: "Lidl", domain: "lidl.example" }] }) };
  // The user's own choice, then our merchants, then the cache, then Logo.dev.
  assert.deepEqual(await search({ ...inCache, "select merchant_user_overrides": override(mapped), "select merchants": ({ single }) => ok(single ? lidl : [lidl, lidl]) }), [200, "moneko", false]);
  assert.deepEqual(await search({ ...inCache, "select merchants": ({ single }) => ok(single ? null : [lidl, lidl]) }), [200, "moneko,moneko", false]);
  assert.deepEqual(await search(inCache), [200, "logo_dev", false]);
  // Switched off by the user: an explicit search still finds the shop outside.
  assert.deepEqual(await search({ "select merchant_user_overrides": override({ action: "suppress" }), "select merchants": ({ single }) => ok(single ? null : [lidl]) }), [200, "logo_dev", true]);
  assert.deepEqual(await search({ [KEY]: ok(null) }), [200, "", false]);
  assert.deepEqual(await search({ "rpc consume_merchant_search_quota": ok(false) }), [200, "", false]);
  assert.deepEqual(await search({ [KEY]: failed }), LOST);
  assert.deepEqual(await search({ "select expenses": failed }, { transactionId: ENTRY }), LOST);
  assert.deepEqual(await search({ "select merchants": failed }), LOST);
  // What a found answer never looked at may fail.
  assert.deepEqual(await search({ "select merchant_user_overrides": override(mapped), "select merchants": ({ single }) => (single ? ok(lidl) : failed) }), [200, "moneko", false]);
});

// ── Linking a bot: the welcome messages leave after the answer ──────────────

const code = { id: "88888888-8888-4888-8888-888888888888", user_id: null, verified: false };
const link = (channel, replies = {}, options = {}) =>
  countRoundTrips(
    `verify-${channel}-binding/index.ts`,
    answers({
      "rpc begin_bot_link_attempt_v1": ok({ attempt_id: "try", retry_after_seconds: 0 }),
      "delete bot_link_attempts": ok(null),
      "select whatsapp_verifications": ({ single }) => {
        const row = { ...code, channel, subject: channel === "telegram" ? "telegram:777" : "+15550004321", phone_e164: channel === "telegram" ? null : "+15550004321" };
        return ok(single ? row : [row]);
      },
      "update whatsapp_verifications": ok({ ...code, channel, subject: channel === "telegram" ? "telegram:777" : "+15550004321", phone_e164: channel === "telegram" ? null : "+15550004321" }),
      "select user_contacts": ok(null),
      "upsert user_contacts": ok({ id: "contact" }),
      "insert user_contacts": ok({ id: "contact" }),
      "select subscriptions": ok({ plan: "free", status: "active" }),
      sendMessage: () => new Response("{}"),
      sendPhoto: () => new Response("{}"),
      "Messages.json": () => new Response("{}"),
      ...replies,
    }),
    {
      ...options,
      env: { TELEGRAM_BOT_TOKEN: "t", TWILIO_ACCOUNT_SID: "a", TWILIO_AUTH_TOKEN: "b", TWILIO_WHATSAPP_FROM: "whatsapp:+1" },
      services: (ask) => ({ globals: { fetch: (url) => ask(String(url).split("/").at(-1)) } }),
    },
  );
const WELCOME = {
  // In the user's language, which is read first.
  telegram: [["select user_contacts"], ["sendMessage"], ["sendPhoto"], ["select subscriptions"], ["sendMessage"]],
  whatsapp: [["Messages.json"], ["select subscriptions"], ["Messages.json"]],
};

test("a linked bot greets after the answer, in the same order", async () => {
  for (const channel of ["telegram", "whatsapp"]) {
    const linked = await (await link(channel)).call({ code: "123456" });
    assert.deepEqual([linked.status, linked.body.success], [200, true]);
    assert.deepEqual(linked.afterwards, WELCOME[channel]);
    assert.ok(!linked.steps.flat().some((name) => /send|Messages/.test(name)));
    // Without the platform's background work nothing is cut off.
    const waiting = await (await link(channel, {}, { background: false })).call({ code: "123456" });
    assert.deepEqual(waiting.steps.slice(-WELCOME[channel].length), WELCOME[channel]);
    // A messenger that can't be reached changes nothing about the link.
    const lost = () => { throw new Error("unreachable"); };
    const silent = await (await link(channel, { sendMessage: lost, "Messages.json": lost })).call({ code: "123456" });
    assert.deepEqual([silent.status, silent.body], [200, linked.body]);
  }
});

// ── One recurring payment ───────────────────────────────────────────────────

const SERIES = "99999999-9999-4999-8999-999999999999";
const series = { id: SERIES, currency: "EUR", actionable_count: 2, latest_actionable_occurrence_date: "2026-12-01", recurrence_rule: { frequency: "monthly", occurrence_count: 12 } };
const lifecycle = { [SERIES]: { has_history: true, scheduled_elapsed: 3, effective_terms: null } };
const CONTEXT = "rpc list_recurring_series_lifecycle_context_v1";
const recurring = async (body, replies = {}) =>
  await (await countRoundTrips(
    "recurring-read/index.ts",
    answers({
      "rpc get_recurring_series_detail_v2": ok(series),
      "rpc list_recurring_series_summary_v2": ok({ items: [series], next: null }),
      [CONTEXT]: ok(lifecycle),
      ...replies,
    }),
  )).call(body);
const oneSeries = { operation: "getSeries", recurringId: SERIES, reminderHistoryVersion: 1 };

test("one recurring payment opens after two waits", async () => {
  const opened = await recurring(oneSeries);
  assert.deepEqual(opened.steps, [SIGN_IN, ["rpc get_recurring_series_detail_v2", CONTEXT]]);
  assert.equal(opened.status, 200);
  assert.equal(opened.body.data.has_history, true);
  assert.equal(opened.body.data.scheduled_elapsed, 3);
  // The list only knows its ids after the first read.
  const listed = await recurring({ operation: "listSeries", reminderHistoryVersion: 1 });
  assert.deepEqual(listed.steps, [SIGN_IN, ["rpc list_recurring_series_summary_v2"], [CONTEXT]]);
  assert.deepEqual(listed.body.data.items, [opened.body.data]);
});

test("a recurring payment is refused and fails as before", async () => {
  const refused = (message) => ({ "rpc get_recurring_series_detail_v2": { data: null, error: { message } } });
  for (const [replies, status, code] of [
    [refused("OCCURRENCE_UNAUTHORIZED"), 403, "OCCURRENCE_UNAUTHORIZED"],
    [refused("OCCURRENCE_NOT_FOUND"), 404, "OCCURRENCE_NOT_FOUND"],
    [{ ...refused("OCCURRENCE_NOT_FOUND"), [CONTEXT]: failed }, 404, "OCCURRENCE_NOT_FOUND"],
    [{ [CONTEXT]: failed }, 503, "SERVER_ERROR"],
  ]) {
    const answered = await recurring(oneSeries, replies);
    assert.deepEqual([answered.status, answered.body.code], [status, code]);
  }
  // A series the context doesn't know comes without it, and none is null.
  assert.equal((await recurring(oneSeries, { [CONTEXT]: ok({}) })).body.data.has_history, undefined);
  const none = await recurring(oneSeries, { "rpc get_recurring_series_detail_v2": ok(null) });
  assert.deepEqual([none.status, none.body], [200, { success: true, data: null }]);
});
