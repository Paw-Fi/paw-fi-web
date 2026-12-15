// Authorization hardening, checked against the production SQL.
//
// Loaded verbatim from the migrations (and create_tables.sql for the tables
// production created outside them): users with its row policies, the
// user_contacts row policies, chat_sessions and chat_messages,
// whatsapp_verifications with its multi-channel columns, cron_job_logs,
// expense_categories with its defaults, financial_health_profiles,
// get_whatsapp_context, get_user_stripe_customer_id,
// get_latest_financial_health_profile, calculate_budget_spending,
// is_member_of_household, the expenses row policies, and the
// active_subscriptions, v_envelope_monthly_spend and invitation_reminder_stats
// views. Every other function the migration changes is created with its exact
// production argument list (so a wrong signature in the migration is caught)
// and an empty body, and the production grants and revokes on these functions
// are replayed. Objects get Supabase's default grants. The exploits are
// reproduced, then 20261212123500_authorization_hardening.sql is applied
// verbatim (twice in the idempotency test).
//
// Other tables keep only the columns these definitions read.
import { migrationFixtureNames, migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const read = (name) => readFile(migrationFixtureURL(name), "utf8");
const chain = migrationFixtureNames().filter((name) => /^\d+_.*\.sql$/.test(name)).sort();
const sources = new Map(await Promise.all(chain.map(async (name) => [name, await read(name)])));
const src = {
  joint: sources.get("20251021_households_joint_accounts.sql"),
  outsideChain: await read("create_tables.sql"),
  whatsapp: sources.get("20251008_whatsapp_verification.sql"),
  telegram: sources.get("20260206_telegram_integration.sql"),
  cronLogs: sources.get("20251021_households_scheduled_jobs.sql"),
  categories: sources.get("20251007_whatsapp_budgeting.sql"),
  contactsRls: sources.get("20251019_rls_policies.sql"),
  usersRls: sources.get("20250129_add_users_rls_policies.sql"),
  health: sources.get("20250117_financial_health_profiles.sql"),
  budgets: sources.get("20250122_add_personal_budgets.sql"),
  subscriptions: sources.get("20250629_subscription_functions.sql"),
  whatsappContext: sources.get("20260315_whatsapp_context_portfolio_flag.sql"),
  expensePolicy: sources.get("20260716230000_plaid_analytics_classification.sql"),
  deletedPolicy: sources.get("20260713084130_cleanup_soft_deleted_expense_splits.sql"),
  envelopes: sources.get("20260430_expenses_amount_cents_bigint.sql"),
  invites: sources.get("20260120_invitation_reminders.sql"),
  hardening: sources.get("20261212123500_authorization_hardening.sql"),
  income: sources.get("20251104_income_support.sql"),
  preflight: await readFile(new URL(
    "../supabase/scripts/mobile_read_diagnostics/07_release_preflight.sql", import.meta.url), "utf8"),
};

function between(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `start marker: ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `end marker: ${end}`);
  return source.slice(from, to);
}

function productionFunction(source, name, prefix = "create or replace function") {
  const start = `${prefix} public.${name}(`;
  const from = source.indexOf(start);
  assert.ok(from >= 0, `production function ${name}`);
  assert.equal(source.indexOf(start, from + 1), -1, `one definition of ${name}`);
  const to = source.indexOf("\n$$;", from);
  assert.ok(to > from, `end of ${name}`);
  return source.slice(from, to + 4);
}

function statement(source, text) {
  assert.ok(source.includes(text), `production statement: ${text}`);
  return text;
}

/** The argument list of a function's latest definition in the migrations. */
function productionArguments(name) {
  let latest = null;
  const pattern = new RegExp(`create\\s+(?:or\\s+replace\\s+)?function\\s+(?:public\\.)?${name}\\s*\\(`, "gi");
  for (const file of chain) {
    if (file >= "20261212123000") break;
    const sql = sources.get(file);
    for (const match of sql.matchAll(pattern)) {
      let depth = 0;
      let index = match.index + match[0].length - 1;
      const open = index;
      for (; index < sql.length; index++) {
        if (sql[index] === "(") depth++;
        else if (sql[index] === ")" && --depth === 0) break;
      }
      latest = { file, args: sql.slice(open + 1, index) };
    }
  }
  assert.ok(latest, `production definition of ${name}`);
  return latest;
}

/** The signatures the migration lists, in its two groups. */
function listedSignatures() {
  const blocks = [...src.hardening.matchAll(/foreach v_signature in array array\[([\s\S]*?)\] loop/g)];
  assert.equal(blocks.length, 2);
  return blocks.map((block) => [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
}
const [SERVICE_ONLY, SIGNED_IN] = listedSignatures();
const KEPT_FOR_ANON = [
  "is_member_of_household", "is_owner_of_household", "is_admin_or_owner_of_household",
  "track_download_attribution_session",
];
const nameOf = (signature) => signature.replace(/^public\./, "").replace(/\(.*$/, "");
const REAL = new Set([
  "get_whatsapp_context", "get_user_stripe_customer_id", "get_latest_financial_health_profile",
  "calculate_budget_spending", "is_member_of_household",
]);

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const H = id(100);
// A owns the private data; B shares Space H with A; X is signed in elsewhere;
// C is a creator.
const [A, B, X, C] = [1, 2, 3, 4].map(id);
const CONTACT = { A: id(11), B: id(12), X: id(13) };
const BUDGET = { personal: id(21), household: id(22) };
const ENVELOPE = id(31);

async function loadProductionSchema(db) {
  await db.exec(`
    set timezone = 'UTC';
    create role anon; create role authenticated; create role service_role bypassrls;
    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public
      grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public
      grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public
      grant all on sequences to anon, authenticated, service_role;
    create schema auth;
    grant usage on schema auth to anon, authenticated, service_role;
    create table auth.users(id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    create function auth.role() returns text language sql stable as $$
      select nullif(current_setting('request.jwt.claim.role', true), '');
    $$;
    create function auth.jwt() returns jsonb language sql stable as $$
      select jsonb_build_object('role', auth.role(), 'sub', auth.uid());
    $$;
    create type privacy_scope as enum ('private', 'balances_only', 'full');
    create table public.households(id uuid primary key, name text, is_portfolio boolean default false);
    create table public.household_members(household_id uuid references public.households(id),
      user_id uuid references auth.users(id), role text default 'member',
      primary key (household_id, user_id));
    create table public.user_contacts(id uuid primary key, user_id uuid, phone_e164 text,
      verified boolean default false, preferred_currency text, preferred_language text,
      preferred_timezone text, created_at timestamptz default now());
    create table public.subscriptions(id uuid primary key default gen_random_uuid(),
      user_id uuid, plan text, status text, current_period_end timestamptz,
      stripe_customer_id text, created_at timestamptz default now());
    create table public.expenses(id uuid primary key default gen_random_uuid(),
      user_id uuid, household_id uuid, contact_id uuid, type text default 'expense',
      amount_cents bigint not null, currency text, category text, date date not null,
      privacy_scope privacy_scope default 'full', deleted_at timestamptz);
    create table public.expense_split_groups(id uuid primary key, expense_id uuid);
    create table public.expense_split_lines(id uuid primary key, split_group_id uuid,
      user_id uuid, amount_cents bigint);
    create table public.budget_envelopes(id uuid primary key, user_id uuid);
    create table public.envelope_category_links(envelope_id uuid, category text);
    create table public.invites(id uuid primary key default gen_random_uuid(), status text,
      reminder_count integer default 0, created_at timestamptz default now(),
      last_reminder_sent_at timestamptz, expires_at timestamptz);
  `);
  await db.exec(statement(src.budgets, "CREATE TYPE budget_type AS ENUM ('household', 'personal');"));
  await db.exec(`
    create table public.shared_budgets(id uuid primary key, household_id uuid, user_id uuid,
      budget_type budget_type not null default 'household', currency varchar(3),
      count_split_portion_only boolean not null default false);
  `);
  // Created outside the migration chain in production.
  await db.exec(between(src.outsideChain, "create table if not exists public.users (", "-- CHAT_SESSIONS TABLE"));
  await db.exec(between(src.outsideChain, "create table if not exists public.chat_sessions (", "-- CHAT_MESSAGES TABLE"));
  await db.exec(between(src.outsideChain, "create table if not exists public.chat_messages (", "-- Indexes for performance"));
  await db.exec(statement(src.telegram,
    "alter table public.chat_sessions\n  add column if not exists channel text not null default 'whatsapp';"));
  await db.exec(between(src.usersRls, "ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;", "-- Comments for documentation"));
  await db.exec(statement(src.contactsRls, "ALTER TABLE public.user_contacts ENABLE ROW LEVEL SECURITY;"));
  await db.exec(between(src.contactsRls, 'CREATE POLICY "Users can view own contact"',
    "-- =========================================\n-- DAILY_BUDGETS POLICIES"));
  await db.exec(statement(src.contactsRls, "ALTER TABLE public.expenses ENABLE ROW LEVEL SECURITY;"));
  await db.exec(between(src.expensePolicy, 'drop policy if exists "Users can view expenses and income with privacy"',
    "update public.expenses"));
  await db.exec(between(src.deletedPolicy, 'create policy "Deleted transactions are hidden"', ";\n") + ";");
  await db.exec(between(src.whatsapp, "CREATE TABLE IF NOT EXISTS public.whatsapp_verifications (",
    "-- Indexes for fast lookups"));
  await db.exec(between(src.telegram, "-- whatsapp_verifications: generalize for multi-channel",
    "create index if not exists whatsapp_verifications_channel_subject_idx"));
  await db.exec(between(src.cronLogs, "CREATE TABLE IF NOT EXISTS public.cron_job_logs (",
    "-- Index for querying job execution history"));
  await db.exec(between(src.categories, "create table if not exists public.expense_categories (",
    "comment on table public.expense_categories"));
  await db.exec(between(src.categories, "insert into public.expense_categories (contact_id, name, is_default)",
    ") as x(name)") + ") as x(name) on conflict do nothing;");
  await db.exec(between(src.health, "create table if not exists public.financial_health_profiles (",
    "-- Create indexes for performance"));

  // Functions with their production bodies.
  await db.exec(productionFunction(src.joint, "is_member_of_household", "CREATE OR REPLACE FUNCTION"));
  await db.exec(productionFunction(src.whatsappContext, "get_whatsapp_context"));
  await db.exec(productionFunction(src.subscriptions, "get_user_stripe_customer_id", "CREATE OR REPLACE FUNCTION"));
  await db.exec(between(src.health, "create or replace function public.get_latest_financial_health_profile(",
    "-- Grant usage on the function to authenticated users"));
  await db.exec(productionFunction(src.budgets, "calculate_budget_spending", "CREATE OR REPLACE FUNCTION"));
  // Every other function: the exact production argument list, an empty body.
  const names = new Set([...SERVICE_ONLY, ...SIGNED_IN].map(nameOf).concat(KEPT_FOR_ANON));
  const definedIn = new Map();
  for (const name of names) {
    const { file, args } = productionArguments(name);
    definedIn.set(name, file);
    if (REAL.has(name)) continue;
    await db.exec(`create function public.${name}(${args}) returns void
      language plpgsql security definer as $$ begin end; $$;`);
  }
  // The production grants and revokes on these functions, from the file of
  // each one's latest definition on (a later drop and create resets them).
  const grants = /^[ \t]*(?:grant|revoke)\b[^;]*?\bon\s+function\b[^;]*;/gim;
  for (const file of chain) {
    if (file >= "20261212123000") break;
    for (const match of sources.get(file).matchAll(grants)) {
      const touched = [...names].filter((name) => new RegExp(`\\b${name}\\b`).test(match[0]));
      if (touched.length === 0 || touched.some((name) => file < definedIn.get(name))) continue;
      try {
        await db.exec(match[0]);
      } catch {
        // A statement naming an older signature no longer applies.
      }
    }
  }
  // Views.
  await db.exec(between(src.subscriptions, "CREATE OR REPLACE VIEW public.active_subscriptions AS",
    "-- Function to get current subscription information for a user"));
  await db.exec(between(src.envelopes, "create or replace view public.v_envelope_monthly_spend as",
    "comment on view public.v_envelope_monthly_spend is"));
  await db.exec(between(src.invites, "CREATE OR REPLACE VIEW public.invitation_reminder_stats AS",
    "COMMENT ON VIEW public.invitation_reminder_stats"));
  await db.exec(statement(src.invites, "GRANT SELECT ON public.invitation_reminder_stats TO authenticated;"));
}

async function seed(db) {
  await db.exec(`
    insert into auth.users values ('${A}', 'ana@example.com'), ('${B}', 'ben@example.com'),
      ('${X}', 'xavier@example.com'), ('${C}', 'creator@example.com');
    insert into public.users(id, email, is_creator) values ('${A}', 'ana@example.com', false),
      ('${B}', 'ben@example.com', false), ('${X}', 'xavier@example.com', false),
      ('${C}', 'creator@example.com', true);
    insert into public.households values ('${H}', 'Flat', false);
    insert into public.household_members(household_id, user_id) values ('${H}', '${A}'), ('${H}', '${B}');
    insert into public.user_contacts(id, user_id, phone_e164, verified, preferred_currency) values
      ('${CONTACT.A}', '${A}', '+15550001', true, 'EUR'),
      ('${CONTACT.B}', '${B}', '+15550002', true, 'EUR'),
      ('${CONTACT.X}', '${X}', '+15550003', true, 'EUR');
    insert into public.subscriptions(user_id, plan, status, current_period_end, stripe_customer_id)
      values ('${A}', 'plus', 'active', now() + interval '20 days', 'cus_ana');
    insert into public.financial_health_profiles(user_id, profile_description, quiz_answers, profile_data)
      values ('${A}', 'Ana pays down debt', '{"debt": "credit card"}', '{}');
    insert into public.expenses(user_id, household_id, contact_id, amount_cents, currency, category, date)
      values ('${A}', '${H}', '${CONTACT.A}', -5000, 'EUR', 'health', '2026-12-05');
    insert into public.shared_budgets(id, household_id, user_id, budget_type, currency) values
      ('${BUDGET.personal}', '${H}', '${A}', 'personal', 'EUR'),
      ('${BUDGET.household}', '${H}', null, 'household', 'EUR');
    insert into public.budget_envelopes values ('${ENVELOPE}', '${A}');
    insert into public.envelope_category_links values ('${ENVELOPE}', 'health');
    insert into public.invites(status) values ('pending');
    insert into public.chat_sessions(id, user_id, session_id, channel)
      values ('${id(41)}', '${A}', 'whatsapp:+15550001', 'whatsapp');
    insert into public.chat_messages(chat_session_id, role, content)
      values ('${id(41)}', 'user', 'I spent 300 on therapy');
    insert into public.expense_categories(contact_id, name, is_default) values
      ('${CONTACT.A}', 'therapy', false), ('${CONTACT.X}', 'darts', false);
    insert into public.whatsapp_verifications(channel, subject, verification_code, expires_at)
      values ('telegram', 'telegram:4242', '654321', now() + interval '10 minutes');
    insert into public.cron_job_logs(job_name, rows_affected) values ('check-recurring-reminders', 1);
  `);
}

/** Runs `work` as a signed-in user, anon (null) or the service role. */
async function as(db, user, work) {
  const role = user === "service" ? "service_role" : user ? "authenticated" : "anon";
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [
    user && user !== "service" ? user : "",
  ]);
  await db.query("select set_config('request.jwt.claim.role', $1, false)", [role]);
  await db.exec(`set role ${role};`);
  try {
    return await work();
  } finally {
    await db.exec("reset role;");
    await db.query("select set_config('request.jwt.claim.sub', '', false)");
    await db.query("select set_config('request.jwt.claim.role', '', false)");
  }
}
const rows = async (db, user, sql, values = []) =>
  as(db, user, async () => (await db.query(sql, values)).rows);
const scalar = async (db, user, sql, values = []) => (await rows(db, user, sql, values))[0]?.value;
const canRun = async (db, role, signature) =>
  (await db.query("select has_function_privilege($1, to_regprocedure($2), 'execute') as value",
    [role, signature])).rows[0].value;
const signatureOf = async (db, name) =>
  (await db.query(
    `select p.oid::regprocedure::text as value from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = $1`,
    [name])).rows.map((row) => row.value);

async function productionSpace(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await loadProductionSchema(db);
  await seed(db);
  return db;
}

async function preparedSpace(t) {
  const db = await productionSpace(t);
  await db.exec(src.hardening);
  return db;
}

const spending = (db, user, budget) =>
  scalar(db, user, "select public.calculate_budget_spending($1, '2026-12-01', '2026-12-31') as value", [budget]);
const insertVerification = (db, user) => rows(db, user,
  `insert into public.whatsapp_verifications(channel, subject, phone_e164, verification_code,
     user_id, verified, expires_at)
   values ('whatsapp', '+15559999', '+15559999', '111111', $1, true, now() + interval '1 hour')`, [A]);
const creatorMessageCount = (db, user) => rows(db, user,
  `select m.timestamp, s.channel from public.chat_messages m
   join public.chat_sessions s on s.id = m.chat_session_id`);

test("before the migration every exploit is reproducible", async (t) => {
  const db = await productionSpace(t);

  // A phone number gives anyone the user, their Spaces, plan and chat.
  const [context] = await rows(db, null, "select * from public.get_whatsapp_context('+15550001')");
  assert.equal(context.user_id, A);
  assert.equal(context.subscription_plan, "plus");
  assert.deepEqual(context.households, [{ household_id: H, name: "Flat", is_portfolio: false }]);
  // Any user's Stripe customer id and financial health answers.
  assert.equal(await scalar(db, null, "select public.get_user_stripe_customer_id($1) as value", [A]), "cus_ana");
  const [profile] = await rows(db, null, "select * from public.get_latest_financial_health_profile($1)", [A]);
  assert.equal(profile.profile_description, "Ana pays down debt");
  // Any budget's spending, for someone outside the Space.
  assert.equal(Number(await spending(db, X, BUDGET.personal)), 5000);
  assert.equal(Number(await spending(db, X, BUDGET.household)), 5000);

  // A verified binding of the sender's phone to A's account, and pending codes.
  await insertVerification(db, X);
  const codes = await rows(db, null, "select verification_code from public.whatsapp_verifications");
  assert.ok(codes.some((row) => row.verification_code === "654321"));
  // Every user's chat with the assistant, every user's categories, job logs.
  assert.deepEqual(await rows(db, null, "select content from public.chat_messages"),
    [{ content: "I spent 300 on therapy" }]);
  assert.ok((await rows(db, null, "select name from public.expense_categories where contact_id = $1",
    [CONTACT.A])).some((row) => row.name === "therapy"));
  await rows(db, X, "insert into public.expense_categories(contact_id, name) values ($1, 'planted')", [CONTACT.A]);
  await rows(db, null, "insert into public.cron_job_logs(job_name) values ('forged')");
  // Every subscriber's email, every user's envelope spending, invite statistics.
  assert.deepEqual(await rows(db, null, "select email, stripe_customer_id from public.active_subscriptions"),
    [{ email: "ana@example.com", stripe_customer_id: "cus_ana" }]);
  assert.equal(Number(await scalar(db, null,
    "select spent_cents as value from public.v_envelope_monthly_spend where envelope_id = $1", [ENVELOPE])), -5000);
  assert.equal(Number(await scalar(db, X, "select total_pending_invites as value from public.invitation_reminder_stats")), 1);

  // Every listed function is executable by a client today.
  for (const signature of [...SERVICE_ONLY, ...SIGNED_IN])
    assert.ok(await canRun(db, "anon", signature) || await canRun(db, "authenticated", signature), signature);
  // merge_user_contacts was closed to anon but not to signed-in users.
  assert.equal(await canRun(db, "anon", "public.merge_user_contacts(uuid, uuid)"), false);
  assert.equal(await canRun(db, "authenticated", "public.merge_user_contacts(uuid, uuid)"), true);
});

async function catalogState(db) {
  const query = async (sql) => (await db.query(sql)).rows;
  return {
    policies: await query(`
      select tablename, policyname, permissive, roles::text as roles, cmd, qual, with_check
      from pg_policies where schemaname = 'public' order by tablename, policyname`),
    relations: await query(`
      select c.relname, c.relkind, c.relrowsecurity, c.relacl::text as acl,
        coalesce(c.reloptions::text, '') as options
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'v', 'S') order by c.relname`),
    functions: await query(`
      select p.oid::regprocedure::text as signature, p.proacl::text as acl,
        pg_get_functiondef(p.oid) as definition
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' order by 1`),
  };
}

test("the migration can be applied again without changing anything", async (t) => {
  const db = await preparedSpace(t);
  const once = await catalogState(db);
  await db.exec(src.hardening);
  assert.deepEqual(await catalogState(db), once);
});

test("every listed function has exactly its new grants; the anon helpers keep theirs", async (t) => {
  const db = await preparedSpace(t);
  for (const signature of SERVICE_ONLY) {
    assert.equal(await canRun(db, "anon", signature), false, signature);
    assert.equal(await canRun(db, "authenticated", signature), false, signature);
    assert.equal(await canRun(db, "service_role", signature), true, signature);
  }
  for (const signature of SIGNED_IN) {
    assert.equal(await canRun(db, "anon", signature), false, signature);
    assert.equal(await canRun(db, "authenticated", signature), true, signature);
    assert.equal(await canRun(db, "service_role", signature), true, signature);
  }
  for (const name of KEPT_FOR_ANON)
    for (const signature of await signatureOf(db, name))
      assert.equal(await canRun(db, "anon", signature), true, signature);
});

test("lookups by phone, user or profile are for the service role only", async (t) => {
  const db = await preparedSpace(t);
  for (const user of [null, X, A]) {
    await assert.rejects(rows(db, user, "select * from public.get_whatsapp_context('+15550001')"),
      /permission denied for function get_whatsapp_context/);
    await assert.rejects(rows(db, user, "select public.get_user_stripe_customer_id($1)", [A]),
      /permission denied for function get_user_stripe_customer_id/);
    await assert.rejects(rows(db, user, "select * from public.get_latest_financial_health_profile($1)", [A]),
      /permission denied for function get_latest_financial_health_profile/);
  }
  // The bots and get-subscription (service role) still read them.
  const [context] = await rows(db, "service", "select * from public.get_whatsapp_context('+15550001')");
  assert.equal(context.user_id, A);
  assert.equal(await scalar(db, "service", "select public.get_user_stripe_customer_id($1) as value", [A]), "cus_ana");
});

test("budget spending is for the service role only; its answers are unchanged", async (t) => {
  const db = await preparedSpace(t);
  // It sums every transaction of a Space, other members' private ones
  // included, so no client may call it: not the public key, not a stranger,
  // not even the budget's owner or a member of its Space.
  for (const user of [null, X, A, B]) {
    for (const budget of [BUDGET.personal, BUDGET.household])
      await assert.rejects(spending(db, user, budget), /permission denied for function calculate_budget_spending/);
  }
  // The service role gets the same answers as before.
  assert.equal(Number(await spending(db, "service", BUDGET.personal)), 5000);
  assert.equal(Number(await spending(db, "service", BUDGET.household)), 5000);
  await assert.rejects(spending(db, "service", id(99)), /Budget not found/);
});

test("binding codes and job logs are for the service role only", async (t) => {
  const db = await preparedSpace(t);
  for (const user of [null, X]) {
    await assert.rejects(insertVerification(db, user), /permission denied for table whatsapp_verifications/);
    await assert.rejects(rows(db, user, "select verification_code from public.whatsapp_verifications"),
      /permission denied for table whatsapp_verifications/);
    await assert.rejects(rows(db, user, "insert into public.cron_job_logs(job_name) values ('forged')"),
      /permission denied for table cron_job_logs/);
  }
  await insertVerification(db, "service");
  assert.equal((await rows(db, "service", "select id from public.whatsapp_verifications")).length, 2);
  await rows(db, "service", "insert into public.cron_job_logs(job_name) values ('check-recurring-reminders')");
});

test("categories: the defaults and one's own contacts, as the web dashboard needs", async (t) => {
  const db = await preparedSpace(t);
  await assert.rejects(rows(db, null, "select name from public.expense_categories"),
    /permission denied for table expense_categories/);
  const names = async (user) =>
    (await rows(db, user, "select name, contact_id from public.expense_categories")).map((row) =>
      row.contact_id ? `${row.contact_id === CONTACT.A ? "A" : "X"}:${row.name}` : row.name);
  const xSees = await names(X);
  assert.ok(xSees.includes("groceries") && xSees.includes("X:darts"));
  assert.ok(!xSees.some((name) => name.startsWith("A:")));
  assert.ok((await names(A)).includes("A:therapy"));
  // Adding to someone else's contact is refused; adding to one's own works.
  await assert.rejects(rows(db, X,
    "insert into public.expense_categories(contact_id, name, is_default) values ($1, 'planted', false)",
    [CONTACT.A]), /row-level security/);
  await rows(db, X,
    "insert into public.expense_categories(contact_id, name, is_default) values ($1, 'bowling', false)",
    [CONTACT.X]);
  assert.ok((await names(X)).includes("X:bowling"));
  for (const sql of ["update public.expense_categories set name = 'x'", "delete from public.expense_categories"])
    await assert.rejects(rows(db, X, sql), /permission denied for table expense_categories/);
});

test("a permissive policy created by hand does not survive the migration", async (t) => {
  const db = await productionSpace(t);
  // Production may hold policies created outside the migrations; policies
  // are OR-ed, so one "using (true)" would undo every restriction.
  await db.exec(`
    alter table public.expense_categories enable row level security;
    create policy "Anyone reads categories" on public.expense_categories for select using (true);
    alter table public.chat_messages enable row level security;
    create policy "Anyone reads chats" on public.chat_messages for select using (true);
  `);
  await db.exec(src.hardening);
  const { rows: policies } = await db.query(
    `select tablename, policyname from pg_policies
     where schemaname = 'public' and tablename in ('expense_categories', 'chat_messages')
     order by 1, 2`);
  assert.ok(!policies.some((policy) => policy.policyname.startsWith("Anyone")), JSON.stringify(policies));
  const xSees = (await rows(db, X, "select contact_id from public.expense_categories")).map((row) => row.contact_id);
  assert.ok(!xSees.includes(CONTACT.A));
  assert.deepEqual(await creatorMessageCount(db, X), []);
});

test("assistant chats: only creators read them, for the dashboard's channel counts", async (t) => {
  const db = await preparedSpace(t);
  await assert.rejects(rows(db, null, "select content from public.chat_messages"),
    /permission denied for table chat_messages/);
  for (const user of [A, X]) assert.deepEqual(await creatorMessageCount(db, user), []);
  const counted = await creatorMessageCount(db, C);
  assert.equal(counted.length, 1);
  assert.equal(counted[0].channel, "whatsapp");
  await assert.rejects(rows(db, X, "insert into public.chat_sessions(user_id) values ($1)", [X]),
    /permission denied for table chat_sessions/);
  await rows(db, "service", "insert into public.chat_sessions(user_id) values ($1)", [X]);
});

test("views: subscriber emails and statistics are service-only; envelope spending is the caller's own", async (t) => {
  const db = await preparedSpace(t);
  for (const user of [null, X, A]) {
    await assert.rejects(rows(db, user, "select email from public.active_subscriptions"),
      /permission denied for (view|table) active_subscriptions/);
    await assert.rejects(rows(db, user, "select * from public.invitation_reminder_stats"),
      /permission denied for (view|table) invitation_reminder_stats/);
  }
  assert.deepEqual(await rows(db, "service", "select email from public.active_subscriptions"),
    [{ email: "ana@example.com" }]);
  await assert.rejects(rows(db, null, "select * from public.v_envelope_monthly_spend"),
    /permission denied for (view|table) v_envelope_monthly_spend/);
  assert.deepEqual(await rows(db, X, "select * from public.v_envelope_monthly_spend"), []);
  // The web dashboard's own read is unchanged.
  assert.equal(Number(await scalar(db, A,
    "select spent_cents as value from public.v_envelope_monthly_spend where envelope_id = $1", [ENVELOPE])), -5000);
});

test("a transaction written with a user's token lands only in a Space its writer belongs to", async (t) => {
  const db = await productionSpace(t);
  // The production insert and update policies (20251104_income_support).
  await db.exec(between(src.income, 'CREATE POLICY "Users can create their own transactions"', "-- Delete policy"));
  let n = 900;
  const write = (user, household) => {
    const rowId = id(++n);
    return rows(db, user,
      `insert into public.expenses(id, user_id, household_id, amount_cents, currency, category, date)
       values ($1, $2, $3, 500, 'EUR', 'groceries', '2026-12-01')`, [rowId, user, household]).then(() => rowId);
  };
  const move = (user, rowId, household) =>
    rows(db, user, "update public.expenses set household_id = $1 where id = $2", [household, rowId]);
  const spaceOf = async (rowId) =>
    (await db.query("select household_id from public.expenses where id = $1", [rowId])).rows[0]?.household_id ?? null;

  // Before: an outsider places a row in a Space and moves their own row there.
  assert.equal(await spaceOf(await write(X, H)), H);
  const outsiders = await write(X, null);
  await move(X, outsiders, H);
  assert.equal(await spaceOf(outsiders), H);

  await db.exec(src.hardening);
  await assert.rejects(write(X, H), /row-level security/);
  const personal = await write(X, null);
  await assert.rejects(move(X, personal, H), /row-level security/);
  assert.equal(await spaceOf(personal), null);
  // Members still write in their Space; their own rows still move there.
  assert.equal(await spaceOf(await write(A, H)), H);
  const own = await write(A, null);
  await move(A, own, H);
  assert.equal(await spaceOf(own), H);
});

test("the release preflight lists what this migration closes, and afterwards only the deliberate exceptions", async (t) => {
  const check = between(src.preflight, "\\echo '--- 8c.", "\\echo '--- 9.");
  const audit = check.slice(check.indexOf("\n") + 1);
  const db = await productionSpace(t);
  const listed = async () => (await db.query(audit)).rows.map((row) => `${row.kind} ${row.object}`);
  const closed = [
    "table whatsapp_verifications", "table cron_job_logs", "table expense_categories",
    "table chat_sessions", "table chat_messages", "view active_subscriptions",
    "view v_envelope_monthly_spend", "view invitation_reminder_stats",
  ];
  const before = await listed();
  for (const object of closed) assert.ok(before.includes(object), object);
  assert.ok(before.includes("function get_whatsapp_context(text)"));

  await db.exec(src.hardening);
  const after = await listed();
  for (const object of closed) assert.ok(!after.includes(object), object);
  // Tables the fixture reduced to bare columns (households, invites, ...) carry
  // row level security in production; the functions are the real answer.
  assert.deepEqual(after.filter((entry) => entry.startsWith("function ")), [
    "function is_admin_or_owner_of_household(uuid,uuid)",
    "function is_member_of_household(uuid,uuid)",
    "function is_owner_of_household(uuid,uuid)",
    `function track_download_attribution_session(${(await signatureOf(db, "track_download_attribution_session"))[0]
      .replace(/^[^(]*\(/, "").replace(/\)$/, "")})`,
  ]);
});
