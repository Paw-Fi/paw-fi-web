// Shared harness for the end-to-end tests (tests/e2e-*.test.mjs).
//
// A hybrid database for the real edge-function handlers:
//
// - Category learning and everything it is read from lives in a real PGlite
//   database: the prerequisite tables with their production column types, the
//   category migrations from their own files, and the three classification
//   migrations under test. Each round trip a handler makes to one of the
//   ROUTED tables or RPCs is translated to one parameterised SQL statement and
//   run as `service_role`, with the client's X-Client-Info header visible to
//   triggers through `request.headers`, as PostgREST does.
// - Every other round trip (claims, idempotency, contacts, auth, wallets,
//   notifications, ...) is answered by a script, exactly like the verification
//   harness does. Unscripted trips are recorded so a test can assert on them.
//
// The handlers themselves, and every shared module they import, are the real
// source loaded by verify-harness.mjs; only the Supabase client factory, the
// model client and remote imports are replaced.
import { migrationFixtureURL } from "../supabase/tests/migration-fixture.mjs";
import { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import vm from "node:vm";
import { PGlite } from "@electric-sql/pglite";
import {
  describeTrip,
  href,
  loadModule,
  scriptedModel,
  scriptedSupabase,
  SUPABASE_JS,
} from "./verify-harness.mjs";

export { describeTrip, scriptedModel, SUPABASE_JS };

// Deno sets import.meta.main on the module a function is deployed from, and
// save-transactions-batch registers its HTTP handler only then. The shared
// loader gives modules an empty import.meta, so while loadE2EHandler links an
// entry with { main: true }, that one module (and no other) sees main = true.
let mainEntry = null;
const OriginalSourceTextModule = vm.SourceTextModule;
if (!OriginalSourceTextModule.__e2eMain) {
  class SourceTextModuleWithMain extends OriginalSourceTextModule {
    constructor(source, options = {}) {
      const isMain = mainEntry !== null && options.identifier === mainEntry;
      super(
        source,
        isMain
          ? {
              ...options,
              initializeImportMeta(meta) {
                meta.main = true;
                meta.url = options.identifier;
              },
            }
          : options,
      );
    }
  }
  SourceTextModuleWithMain.__e2eMain = true;
  vm.SourceTextModule = SourceTextModuleWithMain;
  syncBuiltinESMExports();
}

export const INTERNAL_KEY = "e2e-internal-key";
export const CONTACT_ID = "c0c0c0c0-0000-4000-8000-000000000001";
export const internalHeaders = { "X-Moneko-Internal-Key": INTERNAL_KEY };
export const session = (token) => ({ Authorization: `Bearer ${token}` });

export const ROUTED_TABLES = new Set([
  "expenses",
  "households",
  "household_members",
  "user_transaction_categories",
  "user_hidden_transaction_categories",
  "user_category_preferences",
  "user_category_remaps",
  "user_category_choices",
  "user_classification_preferences",
]);
export const ROUTED_RPCS = new Set([
  "record_user_category_choice",
  "set_user_classification_preference",
  "match_user_category_choices",
  "rename_user_category_learning",
  "delete_user_category_learning",
  "rename_user_category_v1",
]);
/** What only the classification work added; touching it with switches off is a regression. */
export const NEW_TABLES = ["user_category_choices", "user_classification_preferences"];
export const NEW_RPCS = [...ROUTED_RPCS].filter((name) => name !== "rename_user_category_v1");

const migration = (name) =>
  readFile(migrationFixtureURL(name), "utf8");

export const CHOICES = "20261209120000_user_category_choices.sql";
export const LEARNING = "20261209130000_category_learning.sql";
export const HOLD = "20261209140000_hold_legacy_category_rules.sql";

/**
 * A database shaped like production where the handlers touch it. Column
 * types and foreign keys follow tests/verify-migrations-rollback-postgres
 * (copied from the migrations that created them); the expense columns the
 * handlers write beyond those are added with their production types below.
 */
export async function learningDatabase({ hold = true } = {}) {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
      )::uuid $$;
    create function auth.role() returns text language sql stable as $$
      select coalesce(
        nullif(current_setting('request.jwt.claim.role', true), ''),
        (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
      )::text $$;
    grant usage on schema public, auth to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;

    create function public.update_updated_at_column() returns trigger language plpgsql as $$
      begin new.updated_at = now(); return new; end $$;
    create type public.transaction_type as enum ('expense', 'income');
    create type public.household_role as enum ('owner', 'admin', 'member');
    create type public.privacy_scope as enum ('private', 'balances_only', 'full');
    create table public.households (
      id uuid primary key default gen_random_uuid(),
      name varchar(255) not null,
      owner_id uuid not null references auth.users(id) on delete cascade,
      currency varchar(3) not null,
      is_portfolio boolean not null default false,
      ai_use_default_split boolean not null default false,
      ai_default_split_config jsonb,
      created_at timestamptz default now(),
      updated_at timestamptz default now()
    );
    create table public.household_members (
      id uuid primary key default gen_random_uuid(),
      household_id uuid not null references public.households(id) on delete cascade,
      user_id uuid not null references auth.users(id) on delete cascade,
      role public.household_role not null default 'member',
      joined_at timestamptz default now(),
      created_at timestamptz default now(),
      updated_at timestamptz default now(),
      constraint unique_household_member unique (household_id, user_id)
    );
    create table public.merchants (id uuid primary key default gen_random_uuid());
    create table public.expenses (
      id uuid primary key default gen_random_uuid(),
      contact_id uuid,
      date date not null,
      amount_cents bigint not null,
      currency text default 'USD',
      category text,
      category_icon_key text,
      raw_text text,
      breakdown jsonb,
      receipt_image_url text,
      created_at timestamptz default now(),
      updated_at timestamptz default now(),
      user_id uuid references auth.users(id) on delete cascade,
      household_id uuid references public.households(id) on delete set null,
      type public.transaction_type default 'expense' not null,
      source text,
      deleted_at timestamptz,
      deleted_reason text,
      merchant text,
      merchant_id uuid references public.merchants(id) on delete set null,
      merchant_structured_name text,
      split_group_id uuid,
      is_recurring boolean default false,
      recurrence_rule jsonb,
      bank_account_id uuid,
      account_id uuid,
      provider text,
      provider_transaction_id text,
      provider_fields jsonb,
      user_overrides jsonb,
      analytics_class text,
      classification_source text,
      idempotency_key text,
      import_request_key text,
      import_semantic_key text,
      sync_revision bigint not null default 0,
      privacy_scope public.privacy_scope default 'full'
    );
  `);
  for (const name of [
    "20260302_user_category_remaps.sql",
    "20260302_user_custom_categories.sql",
    "20260302_user_hidden_transaction_categories.sql",
    "20260304_relax_user_category_name_constraints.sql",
    "20260927110000_confirmed_category_preferences.sql",
    CHOICES,
    LEARNING,
    ...(hold ? [HOLD] : []),
  ])
    await db.exec(await migration(name));
  // A rename also relabels recurring terms and Pocket links, which this
  // fixture does not have; tests/category-rename-postgres.test.mjs covers them.
  await db.exec(`
    create function public.relabel_recurring_category_v1(uuid, text, text, text) returns jsonb
      language sql as $$ select '{}'::jsonb $$;
  `);
  await db.exec(await migration("20261228140000_category_rename_is_one_step.sql"));
  await db.exec(`
    drop function public.remap_envelope_category_links_v1(uuid, text, text, boolean);
    create function public.remap_envelope_category_links_v1(uuid, text, text, boolean default false) returns integer
      language sql as $$ select 0 $$;
  `);
  // This fixture has expenses only. Install its production revision trigger
  // without the transfer and delta machinery from the same migration.
  const revisions = await migration("20261212130000_mobile_sync_revisions.sql");
  const expenseRevisionStart = revisions.indexOf("create or replace function public.mobile_sync_stamp_revision()");
  const expenseRevisionEnd = revisions.indexOf("drop trigger if exists mobile_sync_stamp_revision on public.account_transfers;");
  if (expenseRevisionStart < 0 || expenseRevisionEnd <= expenseRevisionStart) {
    throw new Error("Review the expense revision trigger fixture");
  }
  await db.exec(revisions.slice(expenseRevisionStart, expenseRevisionEnd));
  // The import semantic key: computed by the production trigger, and read
  // through the production RPC (standardScript routes it here).
  await db.exec(await importSemanticKeySql);
  return db;
}

const importSemanticKeySql = (async () => {
  const baseline = await migration("20261205000000_production_schema_baseline.sql");
  const statement = (start, end) => {
    const from = baseline.indexOf(start);
    const to = baseline.indexOf(end, from);
    if (from < 0 || to <= from) throw new Error(`Review the baseline statement ${start}`);
    return baseline.slice(from, to + end.length);
  };
  return [
    statement("CREATE FUNCTION public.normalize_import_dedupe_text(", "$$;"),
    statement("CREATE FUNCTION public.build_expense_import_semantic_key(", "$$;"),
    statement("CREATE FUNCTION public.set_expense_import_semantic_key(", "$$;"),
    statement("CREATE TRIGGER trg_set_expense_import_semantic_key ", ";"),
    await migration("20261222130000_import_semantic_keys_from_database.sql"),
  ].join("\n");
})();

const quote = (name) => {
  if (typeof name !== "string" || !name.length) throw new Error(`Bad identifier ${name}`);
  return `"${name.replaceAll('"', '""')}"`;
};

/** A column, or a key in it, as PostgREST names one: provider_fields->>date. */
const field = (name, qualifier = "") => {
  if (typeof name !== "string") throw new Error(`Bad identifier ${name}`);
  const [column, ...path] = name.split(/(->>?)/);
  if (!path.length) return `${qualifier}${quote(column)}`;
  const keys = path.map((part, index) => (index % 2 ? `'${part.replaceAll("'", "''")}'` : part));
  return `(${qualifier}${quote(column)}${keys.join("")})`;
};

/** What the API answers with at most, whatever a request asks for. */
const MAX_ROWS = 1000;

/** Column types the handlers' extra expense fields are stored with. */
const inferredType = (value) =>
  typeof value === "boolean"
    ? "boolean"
    : typeof value === "number"
      ? "numeric"
      : value !== null && typeof value === "object"
        ? "jsonb"
        : "text";

export class UnsupportedQuery extends Error {}

/**
 * Translates one round trip, as recorded by scriptedSupabase, into SQL.
 * Returns what postgrest-js resolves with: { data, error, count }.
 */
export async function runOnPostgres(pg, request) {
  const clientInfo =
    Object.entries(request.headers ?? {}).find(
      ([name]) => name.toLowerCase() === "x-client-info",
    )?.[1] ?? "supabase-js-deno/2.39.7";
  try {
    if (request.kind === "rpc") return await runRpc(pg, request, clientInfo);
    if (request.name === "expenses" && ["insert", "upsert", "update"].includes(request.operation))
      await ensureExpenseColumns(pg, request.value);
    return await asService(pg, clientInfo, (tx) => runTable(tx, request));
  } catch (error) {
    if (error instanceof UnsupportedQuery) throw error;
    return {
      data: null,
      count: null,
      error: { code: error.code ?? "unknown", message: error.message, details: error.detail ?? null, hint: null },
    };
  }
}

async function asService(pg, clientInfo, run) {
  return pg.transaction(async (tx) => {
    await tx.query("set local role service_role");
    await tx.query(
      "select set_config('request.headers', $1, true), set_config('request.jwt.claim.role', 'service_role', true)",
      [JSON.stringify({ "x-client-info": clientInfo })],
    );
    return run(tx);
  });
}

const knownExpenseColumns = new WeakMap();
async function ensureExpenseColumns(pg, value) {
  let known = knownExpenseColumns.get(pg);
  if (!known) {
    known = new Set(
      (
        await pg.query(
          "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'expenses'",
        )
      ).rows.map((row) => row.column_name),
    );
    knownExpenseColumns.set(pg, known);
  }
  for (const row of Array.isArray(value) ? value : [value ?? {}])
    for (const [column, entry] of Object.entries(row ?? {})) {
      if (known.has(column) || entry === undefined) continue;
      await pg.exec(`alter table public.expenses add column if not exists ${quote(column)} ${inferredType(entry)}`);
      known.add(column);
    }
}

function whereClause(request, params, qualifier = "") {
  const conditions = [];
  const column = (name) => field(name, qualifier);
  const bind = (value) => {
    params.push(value);
    return `$${params.length}`;
  };
  for (const [method, name, value, extra] of request.filters) {
    if (["order", "limit", "range"].includes(method)) continue;
    if (method === "eq") conditions.push(`${column(name)} = ${bind(value)}`);
    else if (method === "neq") conditions.push(`${column(name)} <> ${bind(value)}`);
    else if (method === "gt") conditions.push(`${column(name)} > ${bind(value)}`);
    else if (method === "gte") conditions.push(`${column(name)} >= ${bind(value)}`);
    else if (method === "lt") conditions.push(`${column(name)} < ${bind(value)}`);
    else if (method === "lte") conditions.push(`${column(name)} <= ${bind(value)}`);
    else if (method === "is") {
      if (value === null) conditions.push(`${column(name)} is null`);
      else if (value === true || value === false) conditions.push(`${column(name)} is ${value}`);
      else throw new UnsupportedQuery(`is ${value}`);
    } else if (method === "in")
      conditions.push(
        `${column(name)}::text = any(select jsonb_array_elements_text(${bind(JSON.stringify(value ?? []))}::jsonb))`,
      );
    else if (method === "not" && value === "is" && extra === null)
      conditions.push(`${column(name)} is not null`);
    else if (method === "like" || method === "ilike") conditions.push(`${column(name)} ${method} ${bind(value)}`);
    else if (method === "or")
      conditions.push(
        `(${name.match(/[^,(]+(?:\([^)]*\))?/g).map((part) => {
          const [, field, list] = /^(\w+)\.not\.in\.\(([^)]*)\)$/.exec(part) ?? [];
          if (field) return `${column(field)}::text <> all(string_to_array(${bind(list)}, ','))`;
          const [target, operator, ...rest] = part.split(".");
          const operand = rest.join(".");
          if (operator === "is" && ["null", "true", "false"].includes(operand))
            return `${column(target)} is ${operand}`;
          const comparison = { eq: "=", gt: ">", gte: ">=", lt: "<", lte: "<=" }[operator];
          if (!comparison) throw new UnsupportedQuery(`or ${part}`);
          return `${column(target)} ${comparison} ${bind(operand)}`;
        }).join(" or ")})`,
      );
    else throw new UnsupportedQuery(`${request.name}: filter ${method}`);
  }
  return conditions.length ? ` where ${conditions.join(" and ")}` : "";
}

function shaping(request) {
  let sql = "";
  const orders = request.filters.filter(([method]) => method === "order");
  if (orders.length)
    sql += ` order by ${orders
      .map(([, name, options]) => {
        const ascending = options?.ascending !== false;
        const nulls = options?.nullsFirst === undefined ? "" : options.nullsFirst ? " nulls first" : " nulls last";
        return `${field(name)} ${ascending ? "asc" : "desc"}${nulls}`;
      })
      .join(", ")}`;
  const limit = request.filters.find(([method]) => method === "limit");
  const range = request.filters.find(([method]) => method === "range");
  if (range) sql += ` limit ${Math.min(Number(range[2]) - Number(range[1]) + 1, MAX_ROWS)} offset ${Number(range[1])}`;
  else sql += ` limit ${Math.min(Number(limit?.[1] ?? MAX_ROWS), MAX_ROWS)}`;
  return sql;
}

function selectList(columns) {
  if (columns === undefined || columns === null || columns.trim() === "" || columns.trim() === "*") return "*";
  if (columns.includes("(")) throw new UnsupportedQuery(`embedded select ${columns}`);
  return columns
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [alias, name] = entry.includes(":") ? entry.split(":").map((part) => part.trim()) : [null, entry];
      return `${field(name)} as ${quote(alias ?? name.split(/->>?/).at(-1))}`;
    })
    .join(", ");
}

function finish(request, rows, count) {
  const counted = request.counted ? { count } : { count: null };
  if (request.operation !== "select" && !request.returning)
    return { data: null, error: null, ...counted };
  if (request.head) return { data: null, error: null, ...counted };
  if (request.single === "single" || request.single === "maybeSingle") {
    if (rows.length === 1) return { data: rows[0], error: null, ...counted };
    if (rows.length === 0 && request.single === "maybeSingle")
      return { data: null, error: null, ...counted };
    return {
      data: null,
      error: {
        code: "PGRST116",
        message: "JSON object requested, multiple (or no) rows returned",
        details: `The result contains ${rows.length} rows`,
        hint: null,
      },
      ...counted,
    };
  }
  return { data: rows, error: null, ...counted };
}

const aggregate = (inner) => `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as rows from (${inner}) t`;

async function runTable(tx, request) {
  const table = `public.${quote(request.name)}`;
  const params = [];
  if (request.operation === "select") {
    const where = whereClause(request, params);
    const { rows } = await tx.query(
      aggregate(`select ${selectList(request.columns)} from ${table}${where}${shaping(request)}`),
      params,
    );
    let count = null;
    if (request.counted) {
      const counted = [];
      count = Number(
        (await tx.query(`select count(*) as n from ${table}${whereClause(request, counted)}`, counted)).rows[0].n,
      );
    }
    return finish(request, rows[0].rows, count);
  }
  const returning = selectList(request.returning ? request.columns : "*");
  if (request.operation === "insert" || request.operation === "upsert") {
    const values = Array.isArray(request.value) ? request.value : [request.value];
    const columns = [...new Set(values.flatMap((row) => Object.keys(row).filter((key) => row[key] !== undefined)))];
    params.push(JSON.stringify(values));
    const list = columns.map(quote).join(", ");
    let conflict = "";
    if (request.operation === "upsert") {
      const target = (request.options?.onConflict ?? "id").split(",").map((name) => quote(name.trim()));
      const updates = columns.filter((name) => !target.includes(quote(name)));
      conflict =
        request.options?.ignoreDuplicates || !updates.length
          ? ` on conflict (${target.join(", ")}) do nothing`
          : ` on conflict (${target.join(", ")}) do update set ${updates
              .map((name) => `${quote(name)} = excluded.${quote(name)}`)
              .join(", ")}`;
    }
    const { rows } = await tx.query(
      `with r as (insert into ${table} (${list}) select ${list} from jsonb_populate_recordset(null::${table}, $1::jsonb)${conflict} returning *)
       ${aggregate(`select ${returning} from r`)}`,
      params,
    );
    return finish(request, rows[0].rows, null);
  }
  if (request.operation === "update") {
    const columns = Object.keys(request.value ?? {}).filter((key) => request.value[key] !== undefined);
    if (!columns.length) throw new UnsupportedQuery("empty update");
    params.push(JSON.stringify(request.value));
    const where = whereClause(request, params, `${table}.`);
    const { rows } = await tx.query(
      `with r as (update ${table} set ${columns.map((name) => `${quote(name)} = p.${quote(name)}`).join(", ")}
         from (select * from jsonb_populate_record(null::${table}, $1::jsonb)) p${where} returning ${table}.*)
       ${aggregate(`select ${returning} from r`)}`,
      params,
    );
    return finish(request, rows[0].rows, null);
  }
  if (request.operation === "delete") {
    const where = whereClause(request, params);
    const { rows } = await tx.query(
      `with r as (delete from ${table}${where} returning *) ${aggregate(`select ${returning} from r`)}`,
      params,
    );
    return finish(request, rows[0].rows, null);
  }
  throw new UnsupportedQuery(`operation ${request.operation}`);
}

async function runRpc(pg, request, clientInfo) {
  const shape = (
    await pg.query(
      `select p.proretset, t.typtype, t.typname from pg_proc p join pg_type t on t.oid = p.prorettype
       where p.proname = $1 and p.pronamespace = 'public'::regnamespace`,
      [request.name],
    )
  ).rows[0];
  if (!shape)
    return {
      data: null,
      count: null,
      error: { code: "PGRST202", message: `Could not find the function public.${request.name}`, details: null, hint: null },
    };
  const params = [];
  const args = Object.entries(request.args ?? {}).map(([name, value]) => {
    params.push(value !== null && typeof value === "object" ? JSON.stringify(value) : value);
    return `${quote(name)} => $${params.length}`;
  });
  const call = `public.${quote(request.name)}(${args.join(", ")})`;
  return asService(pg, clientInfo, async (tx) => {
    if (shape.typname === "void") {
      await tx.query(`select ${call}`, params);
      return { data: null, error: null, count: null };
    }
    if (shape.proretset || shape.typtype === "c") {
      const { rows } = await tx.query(aggregate(`select * from ${call}`), params);
      const data = rows[0].rows;
      return { data: shape.proretset ? data : (data[0] ?? null), error: null, count: null };
    }
    const { rows } = await tx.query(`select to_jsonb(${call}) as value`, params);
    return { data: rows[0].value, error: null, count: null };
  });
}

/**
 * The hybrid client. `script(request)` answers every round trip that is not
 * routed to PGlite (and may intercept a routed one by returning non-undefined).
 * `sessions` maps bearer tokens to user ids for auth.getUser.
 */
export function hybridSupabase(pg, { script = () => undefined, sessions = {} } = {}) {
  const routed = [];
  const unscripted = [];
  const unsupported = [];
  const db = scriptedSupabase(async (request) => {
    if (request.kind === "auth") {
      const id = sessions[request.token];
      return id
        ? { data: { user: { id } }, error: null }
        : { data: { user: null }, error: { message: "invalid token", status: 401 } };
    }
    const scripted = await script(request);
    if (scripted !== undefined) return scripted;
    const isRouted =
      (request.kind === "table" && ROUTED_TABLES.has(request.name)) ||
      (request.kind === "rpc" && ROUTED_RPCS.has(request.name));
    if (isRouted) {
      routed.push(request);
      try {
        return await runOnPostgres(pg, request);
      } catch (error) {
        unsupported.push(`${describeTrip(request)}: ${error.message}`);
        throw error;
      }
    }
    unscripted.push(describeTrip(request));
    if (request.kind === "rpc") return { data: null, error: null };
    if (request.operation === "select") return { data: request.single ? null : [], error: null, count: 0 };
    const row = Array.isArray(request.value) ? request.value : { ...request.value };
    return { data: request.single ? row : [row].flat(), error: null };
  });
  return {
    ...db,
    routed,
    unscripted,
    unsupported,
    /** Every routed round trip that reached a table or RPC the learning work added. */
    learningTrips: () =>
      routed
        .filter((request) => (request.kind === "rpc" ? NEW_RPCS.includes(request.name) : NEW_TABLES.includes(request.name)))
        .map(describeTrip),
  };
}

/**
 * Scripted answers for the round trips that are not about classification,
 * shared by every handler (taken from tests/verify-wallet-capture.mjs).
 * `extra(request)` runs first.
 */
export function standardScript(pg, extra = () => undefined) {
  return async (request) => {
    const answer = await extra(request);
    if (answer !== undefined) return answer;
    const { kind, name, operation } = request;
    if (kind === "rpc") {
      // The atomic shared-space create: the transaction row is written to the
      // real database; the split rows it would also write are not modelled.
      if (name === "households_create_transaction_with_split_v1") {
        const saved = await runOnPostgres(pg, {
          kind: "table",
          name: "expenses",
          operation: "insert",
          value: request.args.p_expense,
          filters: [],
          returning: true,
          single: "single",
          headers: request.headers,
        });
        return saved.error ? saved : { data: { expense: saved.data }, error: null };
      }
      // Stored duplicates of an import, keyed and counted by the database.
      if (name === "expense_import_semantic_key_occurrences") {
        const { p_rows, p_user_id, p_request_keys } = request.args;
        const { rows } = await pg.query(
          `select ordinal, semantic_key, stored_occurrences::integer as stored_occurrences
           from public.expense_import_semantic_key_occurrences($1::jsonb, $2::uuid, $3::text[])`,
          [JSON.stringify(p_rows), p_user_id, p_request_keys],
        );
        return { data: rows, error: null };
      }
      if (name === "claim_wallet_capture_event_v3")
        return { data: { status: "claimed", claimId: `claim-${request.args?.p_event_key ?? "x"}` }, error: null };
      if (name === "is_feature_enabled") return { data: false, error: null };
      if (
        [
          "resolve_default_account",
          "finalize_android_wallet_capture_event",
          "release_android_wallet_capture_event",
          "match_saved_entries_v1",
        ].includes(name)
      )
        return { data: null, error: null };
      return undefined;
    }
    if (name === "subscriptions")
      return { data: { plan: "lifetime", status: "active" }, error: null };
    if (name === "user_contacts" && operation === "select")
      return {
        data: { id: CONTACT_ID, preferred_currency: "MYR", preferred_timezone: "Asia/Kuala_Lumpur" },
        error: null,
      };
    if (name === "idempotency_keys") {
      if (operation === "insert") return { data: { id: "request-claim" }, error: null };
      return { data: request.single ? null : [], error: null };
    }
    if (name === "users" && operation === "select")
      return { data: request.single ? null : [], error: null };
    return undefined;
  };
}

/**
 * Load a real handler against a hybrid client and a scripted model.
 * options: env, script, sessions, model (body => categories), stubs, globals.
 */
export async function loadE2EHandler(entry, pg, options = {}) {
  const db = hybridSupabase(pg, {
    script: options.script ?? standardScript(pg),
    sessions: options.sessions ?? SESSIONS,
  });
  const model = scriptedModel(options.model ?? (() => ["other"]));
  mainEntry = options.main ? href(entry) : null;
  const loaded = await loadModule(entry, {
    stubs: {
      [SUPABASE_JS]: { createClient: db.createClient },
      "https://deno.land/std@0.224.0/encoding/base64.ts": {},
      "shared/vertex-ai-chat.ts": {
        createVertexGenerativeAI: () => model.genAI,
        getVertexAiConfigFromEnv: () => ({}),
      },
      ...options.stubs,
    },
    env: {
      SUPABASE_URL: "https://example.invalid",
      SUPABASE_SERVICE_ROLE_KEY: "e2e-service-key",
      SUPABASE_ANON_KEY: "e2e-anon-key",
      INTERNAL_SERVICE_SECRET: INTERNAL_KEY,
      ...options.env,
    },
    globals: options.globals,
  }).finally(() => {
    mainEntry = null;
  });
  return { ...loaded, db, model };
}

/** Runs SQL as a signed-in client through the data API (RLS, grants, triggers). */
export async function asClient(pg, userId, run, headers = { "x-client-info": "supabase-flutter/2.9.1" }) {
  return pg.transaction(async (tx) => {
    await tx.query(
      `select set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true),
              set_config('request.headers', $2, true)`,
      [userId, JSON.stringify(headers)],
    );
    await tx.query("set local role authenticated");
    return run(tx);
  });
}

export const rows = async (pg, sql, params = []) => (await pg.query(sql, params)).rows;

// ── People, spaces and rows shared by the e2e tests ─────────────────────────

export const ALICE = "a11ce000-0000-4000-8000-000000000001";
export const BOB = "b0b00000-0000-4000-8000-000000000002";
export const CAROL = "ca201000-0000-4000-8000-000000000003";
/** A shared space with Alice and Bob. */
export const HOME = "40e00000-0000-4000-8000-0000000000b1";
/** Another shared space, Alice only. */
export const AWAY = "a3a90000-0000-4000-8000-0000000000b2";
/** Alice's private (portfolio) space. */
export const PORTFOLIO = "90270000-0000-4000-8000-0000000000b3";
export const SESSIONS = { alice: ALICE, bob: BOB, carol: CAROL };
export const ON = { CATEGORY_CHOICE_RECORDING_ENABLED: "true", CATEGORY_RESOLVER_MODE: "on" };

export async function seedPeople(pg) {
  await pg.exec(`
    insert into auth.users values ('${ALICE}'), ('${BOB}'), ('${CAROL}');
    insert into public.households (id, name, owner_id, currency, is_portfolio) values
      ('${HOME}', 'Home', '${ALICE}', 'MYR', false),
      ('${AWAY}', 'Away', '${ALICE}', 'MYR', false),
      ('${PORTFOLIO}', 'Mine', '${ALICE}', 'MYR', true);
    insert into public.household_members (household_id, user_id, role) values
      ('${HOME}', '${ALICE}', 'owner'), ('${HOME}', '${BOB}', 'member'),
      ('${AWAY}', '${ALICE}', 'owner'), ('${PORTFOLIO}', '${ALICE}', 'owner');
  `);
}

let expenseSequence = 0;
/** One transaction row, as a handler or a sync would have stored it. */
export async function insertExpense(pg, fields = {}) {
  const id = fields.id ?? `e0000000-0000-4000-8000-${String(++expenseSequence).padStart(12, "0")}`;
  await pg.query(
    `insert into public.expenses
       (id, user_id, household_id, date, amount_cents, currency, category, type, merchant, raw_text,
        is_recurring, recurrence_rule, provider, provider_transaction_id, provider_fields, user_overrides,
        analytics_class, classification_source, bank_account_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
    [
      id,
      fields.user ?? ALICE,
      fields.household ?? null,
      fields.date ?? "2026-10-21",
      fields.amountCents ?? 1299,
      fields.currency ?? "MYR",
      "category" in fields ? fields.category : "other",
      fields.type ?? "expense",
      fields.merchant ?? null,
      fields.description ?? null,
      fields.isRecurring ?? false,
      fields.recurrenceRule ? JSON.stringify(fields.recurrenceRule) : null,
      fields.provider ?? null,
      fields.providerTransactionId ?? null,
      fields.providerFields ? JSON.stringify(fields.providerFields) : null,
      fields.userOverrides ? JSON.stringify(fields.userOverrides) : null,
      fields.analyticsClass ?? null,
      fields.classificationSource ?? null,
      fields.bankAccountId ?? null,
    ],
  );
  return id;
}

export async function addCustomCategory(pg, user, name, type = "expense") {
  await pg.query(
    "insert into public.user_transaction_categories (user_id, name, transaction_type) values ($1, $2, $3)",
    [user, name, type],
  );
}

export const choiceRows = (pg) =>
  rows(
    pg,
    `select user_id, expense_id, household_id, transaction_type, category_name, previous_category,
            merchant_id, merchant_key, description_key, source
     from public.user_category_choices order by chosen_at, id`,
  );
export const preferenceRows = (pg) =>
  rows(
    pg,
    `select user_id, household_id, transaction_type, anchor_kind, anchor_key, label, category_name
     from public.user_classification_preferences order by created_at, id`,
  );
export const expenseRow = async (pg, id) =>
  (await rows(pg, "select to_jsonb(e) as row from public.expenses e where id = $1", [id]))[0]?.row ?? null;

export const isCategoryCall = (call) =>
  JSON.stringify(call.config?.tools ?? "").includes("categorize_transactions");

/** A scripted model: the category tool answers with `pick(transaction)`; any other tool gets []. */
export const modelAnswering = (pick) => (body, config) =>
  JSON.stringify(config?.tools ?? "").includes("categorize_transactions")
    ? body.transactions.map(pick)
    : [];

// ── One request through one freshly loaded real handler ─────────────────────

let captureSequence = 0;
/** save-wallet-transaction, as the iOS wallet shortcut sends it. */
export async function capture(pg, options = {}) {
  const f = await loadE2EHandler("save-wallet-transaction/index.ts", pg, {
    env: options.env ?? ON,
    model: options.model ?? modelAnswering(() => "other"),
  });
  const result = await f.send(
    {
      captureSource: "ios_wallet_shortcut",
      idempotencyKey: options.key ?? `e2e-capture-${++captureSequence}`,
      clientCreatedAt: "2026-10-22T12:00:00Z",
      suppressNotification: true,
      ...(options.household ? { householdId: options.household } : {}),
      transaction: { amount: 5, currency: "MYR", date: "2026-10-22", ...options.transaction },
    },
    session(options.token ?? "alice"),
  );
  const id = result.body?.data?.id;
  return {
    f,
    result,
    saved: id ? await expenseRow(pg, id) : null,
    categoryCalls: f.model.calls.filter(isCategoryCall),
    otherCalls: f.model.calls.filter((call) => !isCategoryCall(call)),
  };
}

/** update-expense, as the app sends a user's edit. */
export async function edit(pg, expenseId, updates, options = {}) {
  const f = await loadE2EHandler("update-expense/index.ts", pg, { env: options.env ?? ON, globals: options.globals });
  const result = await f.send(
    { expenseId, updates, ...options.extra },
    options.headers ?? session(options.token ?? "alice"),
  );
  return { f, result };
}

/** manage-user-categories with one action. */
export async function manage(pg, body, options = {}) {
  const f = await loadE2EHandler("manage-user-categories/index.ts", pg, { env: options.env ?? ON });
  const result = await f.send(body, session(options.token ?? "alice"));
  return { f, result };
}

/** save-expense, as the app's manual entry sends it. */
export async function manualSave(pg, body, options = {}) {
  const f = await loadE2EHandler("save-expense/index.ts", pg, {
    env: options.env ?? ON,
    script: options.script,
  });
  const result = await f.send(
    {
      amount: 3,
      currency: "MYR",
      date: "2026-10-23",
      clientCreatedAt: "2026-10-23T12:00:00+08:00",
      ...body,
    },
    options.headers ?? session(options.token ?? "alice"),
  );
  return { f, result };
}
