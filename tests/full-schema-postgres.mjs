// The whole migration chain in one in-process PostgreSQL, for tests whose
// subject spans many tables, triggers and functions. Only what the Supabase
// platform provides is stubbed; every public object is the shipped one.
import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { uuid_ossp } from "@electric-sql/pglite/contrib/uuid_ossp";

const migrations = new URL("../supabase/migrations/", import.meta.url);

const platform = `
  do $$ begin
    create role anon nologin; create role authenticated nologin;
    create role service_role nologin bypassrls;
  exception when duplicate_object then null; -- Roles belong to the whole server.
  end $$;
  create schema extensions; create schema auth; create schema storage;
  create schema vault; create schema net; create schema cron;
  grant usage on schema public, auth, extensions, storage to anon, authenticated, service_role;
  create extension "uuid-ossp" with schema extensions;
  create extension pg_trgm with schema extensions;
  create function extensions.digest(value text, algorithm text) returns bytea
    language sql immutable as $$ select sha256(convert_to(value, 'UTF8')) $$;
  create function extensions.digest(value bytea, algorithm text) returns bytea
    language sql immutable as $$ select sha256(value) $$;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text,
    raw_user_meta_data jsonb default '{}', raw_app_meta_data jsonb default '{}', phone text,
    created_at timestamptz default now(), updated_at timestamptz default now(),
    email_confirmed_at timestamptz, last_sign_in_at timestamptz);
  create table auth.identities (id uuid primary key default gen_random_uuid(),
    user_id uuid references auth.users on delete cascade, provider text,
    identity_data jsonb default '{}', provider_id text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as
    $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'service_role') $$;
  create function auth.jwt() returns jsonb language sql stable as
    $$ select jsonb_build_object('sub', auth.uid(), 'role', auth.role()) $$;
  create table storage.buckets (id text primary key, name text, public boolean,
    file_size_limit bigint, allowed_mime_types text[], owner uuid);
  create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text,
    name text, owner uuid, owner_id text, metadata jsonb, created_at timestamptz default now(),
    updated_at timestamptz default now());
  create function storage.foldername(name text) returns text[] language sql immutable as
    $$ select (string_to_array(name, '/'))[1:cardinality(string_to_array(name, '/')) - 1] $$;
  create function storage.filename(name text) returns text language sql immutable as
    $$ select (string_to_array(name, '/'))[cardinality(string_to_array(name, '/'))] $$;
  create table vault.decrypted_secrets (name text, decrypted_secret text);
  create table net.requests (id bigint generated always as identity, url text, body jsonb, headers jsonb);
  create function net.http_post(url text, body jsonb default '{}', params jsonb default '{}',
    headers jsonb default '{}', timeout_milliseconds integer default 5000) returns bigint
    language sql as $$ insert into net.requests(url, body, headers) values (url, body, headers) returning id $$;
  create table cron.job (jobid bigint generated always as identity primary key,
    jobname text unique, schedule text, command text, active boolean default true);
  create table cron.job_run_details (runid bigint, jobid bigint, end_time timestamptz);
  create function cron.schedule(job_name text, schedule text, command text) returns bigint
    language sql as $$ insert into cron.job(jobname, schedule, command) values (job_name, schedule, command)
      on conflict (jobname) do update set schedule = excluded.schedule, command = excluded.command returning jobid $$;
  create function cron.alter_job(job_id bigint, schedule text default null, command text default null,
    database text default null, username text default null, active boolean default null) returns void
    language sql as $$ update cron.job set schedule = coalesce($2, schedule), command = coalesce($3, command),
      active = coalesce($6, active) where jobid = $1 $$;
  create function cron.unschedule(job_id bigint) returns boolean language sql as
    $$ with gone as (delete from cron.job where jobid = job_id returning 1) select exists (select 1 from gone) $$;
  create function cron.unschedule(job_name text) returns boolean language sql as
    $$ with gone as (delete from cron.job where jobname = job_name returning 1) select exists (select 1 from gone) $$;
  create publication supabase_realtime;
`;

/** A fresh database with every migration before `until` (all by default). */
export async function fullSchema(t, { until } = {}) {
  const db = new PGlite({ extensions: { pg_trgm, uuid_ossp } });
  t?.after(() => db.close());
  await applySchema(db, { until });
  return db;
}

/** The same in any empty database: PGlite, or a client of a real server. */
export async function applySchema(db, { until } = {}) {
  await db.exec(platform);
  for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
    if (until && file >= until) break;
    await applyMigration(db, file);
  }
}

export async function applyMigration(db, file) {
  const sql = (await readFile(new URL(file, migrations), "utf8"))
    // PGlite has neither extension; their schemas are stubbed above.
    .replace(/^create extension if not exists pg_(net|cron)[^;]*;$/gim, "");
  try {
    await db.exec(sql);
    await db.exec("reset all; set search_path = public, extensions");
  } catch (error) {
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
}

/** Runs `sql` as a signed-in client of `userId`, as PostgREST does. */
export async function asUser(db, userId, sql, params = []) {
  await db.query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.role', 'authenticated', false)", [userId]);
  await db.exec("set role authenticated");
  try {
    return (await db.query(sql, params)).rows;
  } finally {
    await db.exec("reset role");
    await db.query("select set_config('request.jwt.claim.sub', '', false), set_config('request.jwt.claim.role', '', false)");
  }
}

export const newId = () => crypto.randomUUID();

/** A user with the rows sign-up creates. */
export async function createUser(db, email = `${newId()}@example.test`) {
  const id = newId();
  await db.query("insert into auth.users(id, email) values ($1, $2)", [id, email]);
  return id;
}

/** A shared Space owned by `owner`; `members` joined after them, in order. */
export async function createSpace(db, owner, members = [], name = "Home") {
  const id = newId();
  await db.query("insert into public.households(id, name, owner_id, currency) values ($1, $2, $3, 'EUR')", [id, name, owner]);
  for (const [index, member] of members.entries()) {
    await db.query("insert into public.household_members(household_id, user_id, role, joined_at) values ($1, $2, 'member', now() + $3 * interval '1 minute')",
      [id, member, index + 1]);
  }
  return id;
}

export const grantPlus = (db, user) => db.query(`insert into public.subscriptions
    (user_id, plan, status, current_period_end, billing_interval, payment_interval)
  values ($1, 'plus', 'active', now() + interval '30 days', 'monthly', 'monthly')`, [user]);
