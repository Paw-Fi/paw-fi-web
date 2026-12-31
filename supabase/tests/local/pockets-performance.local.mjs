import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { localPsqlArgs, unwrap } from "./actors.mjs";
import { actor, literal } from "./edge-http.mjs";

// Incident 2026-12-17: Pocket month reads hit the 8 s statement timeout after
// the release, for users with recurring series. The data is synthetic and
// production-sized: ~297k expenses over 1,500 users and 300 Spaces (Production
// had 297,557 rows, n_distinct(user_id) ~1,400, ~5.4k recurring templates,
// 6.5% deleted, 11% in Spaces). Two signed-in users are shaped like the
// affected accounts: personal scope, two currencies, months of Pockets,
// monthly and yearly series, paid and skipped occurrences. Background rows are
// loaded without triggers, tagged, and removed afterwards; the signed-in
// actors and their rows stay, as in the other suites. Only RPCs are called
// (no Edge Functions).
//
// Phases, all on the same data in this disposable database:
//   before    - the projection and continuation wrapper as released
//               (20261210120000 / 20261215120000): measured, plan reproduced;
//   reference - the newest pre-fix projection (same results as the fix):
//               month and member payloads;
//   after     - the active migration chain: measured, payloads compared.

const exec = promisify(execFile);
const migrations = fileURLToPath(new URL("../../migrations/", import.meta.url));
const migrationFiles = readdirSync(migrations).filter((file) => /^\d{14}_.+\.sql$/.test(file)).sort();
const PROJECTION = "get_projected_scoped_recurring_expenses_v1";
const WRAPPER = "ensure_pocket_months_safe_v1";

const definitionPattern = (name) => new RegExp(`create or replace function public\\.${name}\\(`, "i");
const definingFiles = (name) =>
  migrationFiles.filter((file) => definitionPattern(name).test(readFileSync(join(migrations, file), "utf8")));
// The SQL of one function as a migration file defines it.
function functionSql(file, name) {
  const text = readFileSync(join(migrations, file), "utf8");
  const start = text.search(definitionPattern(name));
  assert(start >= 0, `${file} defines ${name}`);
  const end = text.indexOf("$$;", start);
  assert(end > start, `${file}: end of ${name}`);
  return text.slice(start, end + 3);
}
const projectionFiles = definingFiles(PROJECTION);
const RELEASED_PROJECTION = functionSql("20261210120000_recurring_lifecycle.sql", PROJECTION);
const RELEASED_WRAPPER = functionSql("20261215120000_pockets_unified_system.sql", WRAPPER);
const ACTIVE_PROJECTION = functionSql(projectionFiles.at(-1), PROJECTION);
const ACTIVE_WRAPPER = functionSql(definingFiles(WRAPPER).at(-1), WRAPPER);
// The newest pre-fix definition, pinned so a renamed or reordered file fails
// loudly instead of comparing against an older body.
const REFERENCE_FILE = "20261220091000_recurring_excluded_dates_ledger.sql";
// 20261222166000 changes which slots an unlinked payment hides among identical
// series, and 20261231111000 projects nothing for an interval that is not whole;
// this fixture has neither, so the results must still be the same.
assert.deepEqual(projectionFiles.slice(projectionFiles.indexOf(REFERENCE_FILE)).map((file) => file.slice(0, 14)),
  ["20261220091000", "20261220100000", "20261222166000", "20261231111000"],
  `${REFERENCE_FILE} must be the projection definition right before the plan fix and the active one`);
const REFERENCE_PROJECTION = functionSql(REFERENCE_FILE, PROJECTION);
const REFERENCE_COPY = REFERENCE_PROJECTION.replace(`public.${PROJECTION}(`, "perf_reference.projection(");
// As released (6.0.0/6.0.1), month reads and Pocket members still counted
// forecasts, so they called the projection. Since 20261220110000
// (confirmed-only spending) they no longer do; the concurrent ticket
// reproduction restores these definitions with the released projection.
const FINANCIAL = "get_pockets_month_v2_financial_impl";
const MEMBERS = "pocket_envelope_members_v1";
const baselineFunctionSql = (name) => {
  const text = readFileSync(join(migrations, "20261205000000_production_schema_baseline.sql"), "utf8");
  const start = text.indexOf(`CREATE FUNCTION public.${name}(`);
  assert(start >= 0, `the baseline defines ${name}`);
  return `CREATE OR REPLACE${text.slice(start + "CREATE".length, text.indexOf("$$;", start) + 3)}`;
};
const RELEASED_MONTH_READ = [
  baselineFunctionSql(FINANCIAL),
  functionSql("20261212090000_pockets_v2_explicit_selection.sql", MEMBERS),
];
const ACTIVE_MONTH_READ = [
  functionSql(definingFiles(FINANCIAL).at(-1), FINANCIAL),
  functionSql(definingFiles(MEMBERS).at(-1), MEMBERS),
];

const BACKGROUND_USERS = 1500;
const BACKGROUND_SPACES = 300;
const BACKGROUND_ROWS = 297_000;
const userIdSql = (n) => `('5e1f0000-0000-4000-8000-' || lpad(to_hex(${n}), 12, '0'))::uuid`;
const spaceIdSql = (n) => `('5e1f0000-0000-4000-9000-' || lpad(to_hex(${n}), 12, '0'))::uuid`;
const CATEGORIES = ["groceries", "dining", "transport", "rent", "utilities", "shopping", "health", "entertainment",
  "travel", "education", "subscriptions", "gifts", "coffee", "pets", "insurance", "fuel"];

const addMonths = (month, delta) => {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number - 1 + delta, 1)).toISOString().slice(0, 10);
};
const monthEnd = (month) => new Date(Date.parse(addMonths(month, 1)) - 86_400_000).toISOString().slice(0, 10);
const day = (month, dayOfMonth) => `${month.slice(0, 8)}${String(dayOfMonth).padStart(2, "0")}`;
const sorted = (values) => [...values].sort((a, b) => a - b);
const percentile = (values, p) => sorted(values)[Math.min(values.length - 1, Math.floor(values.length * p))];

async function psql(text, timeout = 900_000) {
  const { stdout } = await exec("psql", [...localPsqlArgs(), "-c", text], { timeout, maxBuffer: 256 << 20 });
  return stdout.trim();
}
const psqlJson = async (text) =>
  JSON.parse(await psql(`select coalesce(json_agg(row_to_json(q)), '[]'::json) from (${text}) q`));
const explainJson = (out) => JSON.parse(out.slice(out.indexOf("[")));

const rpc = async (user, name, args) => unwrap(await user.client.rpc(name, args));
const monthArgs = (user, { month, currency, projected = true }) => ({
  p_user_id: user.id, p_scope: "personal", p_budget_month: month, p_household_id: null, p_currency: currency,
  p_include_projected_recurring: projected, p_allow_currency_fallback: false,
});
const useDefinitions = (...definitions) => psql(definitions.join("\n"));

const fixture = { users: {}, current: null, measurements: {} };

async function loadBackground() {
  await psql(`
    set session_replication_role = replica;
    set statement_timeout = 0;
    insert into auth.users (id, aud, role, email, created_at, updated_at)
    select ${userIdSql("g")}, 'authenticated', 'authenticated', 'perf-fixture-' || g || '@example.test', now(), now()
    from generate_series(1, ${BACKGROUND_USERS}) g;
    insert into public.households (id, name, owner_id, currency)
    select ${spaceIdSql("g")}, 'Perf fixture ' || g, ${userIdSql("g")}, 'USD'
    from generate_series(1, ${BACKGROUND_SPACES}) g;
    insert into public.expenses (user_id, household_id, date, amount_cents, currency, category, raw_text, type,
      is_recurring, recurrence_rule, deleted_at, idempotency_key, created_at, updated_at)
    select ${userIdSql(`1 + g % ${BACKGROUND_USERS}`)},
      case when g % 9 = 0 then ${spaceIdSql(`1 + (g / 9) % ${BACKGROUND_SPACES}`)} end,
      date '2018-12-01' + (g::bigint * 7919 % 2925)::int,
      100 + (g::bigint * 104729 % 25000)::int,
      (array['USD','EUR','GBP','DOP','ETB','PHP','KRW'])[1 + g % 7],
      (array[${CATEGORIES.slice(0, 12).map(literal).join(",")}])[1 + (g * 31) % 12],
      'perf fixture ' || (g % 997),
      'expense',
      g % 55 = 0,
      case when g % 55 = 0 then jsonb_build_object('frequency', 'monthly',
        'anchor_date', (date '2018-12-01' + (g::bigint * 7919 % 2925)::int)::text) end,
      case when g % 15 = 0 then now() end,
      'perf-fixture:' || g, now(), now()
    from generate_series(1, ${BACKGROUND_ROWS}) g;
    set session_replication_role = origin;
    analyze public.expenses;
    analyze public.households;
  `);
}

async function removeBackground() {
  await psql(`
    set session_replication_role = replica;
    set statement_timeout = 0;
    delete from public.expenses where idempotency_key like 'perf-fixture:%';
    delete from public.households where id::text like '5e1f0000-0000-4000-9000-%';
    delete from auth.users where email like 'perf-fixture-%@example.test';
    set session_replication_role = origin;
    analyze public.expenses;
  `);
}

// A signed-in user shaped like an affected account: Pockets saved through the
// month RPC for every month and currency (one lineage per Pocket), recurring
// series, a payment matching every even monthly series in each past month, a
// skipped current slot, ordinary and future-dated spending.
async function affectedUser({ label, currencies, timezone, months, pocketsByCurrency, categoriesPerPocket,
  rolloverPockets, series, expensesPerMonth, futureMonths }) {
  const user = await actor();
  await psql(`insert into public.user_contacts (user_id, preferred_currency, preferred_timezone)
    values (${literal(user.id)}, ${literal(currencies[0])}, ${literal(timezone)})
    on conflict (user_id) do update set preferred_currency = excluded.preferred_currency,
      preferred_timezone = excluded.preferred_timezone`);
  const pocketPlans = Object.fromEntries(currencies.map((currency) => [currency,
    Array.from({ length: pocketsByCurrency[currency] }, (_, index) => ({
      name: `${label} ${currency} Pocket ${index + 1}`,
      budgetAmountCents: 50_000 + index * 10_000,
      rolloverGroupId: randomUUID(),
      rolloverEnabled: index < rolloverPockets,
      categories: Array.from({ length: categoriesPerPocket },
        (_, offset) => CATEGORIES[(index * categoriesPerPocket + offset) % CATEGORIES.length]),
    }))]));
  for (const month of months) {
    for (const currency of currencies) {
      const pockets = pocketPlans[currency];
      const reply = await rpc(user, "save_pockets_month_v1", {
        p_user_id: user.id, p_scope: "personal", p_household_id: null, p_period_month: month, p_currency: currency,
        p_expected_revision: 0, p_mutation_id: randomUUID(),
        p_snapshot: { totalBudgetCents: pockets.reduce((sum, pocket) => sum + pocket.budgetAmountCents, 0), pockets },
      });
      assert.equal(reply.success, true, JSON.stringify(reply));
    }
  }
  const seriesRows = series.map((item, index) => ({
    ...item, anchor: day(months[0], 1 + ((index * 5) % 27)), raw: `${label} series ${index + 1}`,
    category: CATEGORIES[index % CATEGORIES.length], cents: 1500 + index * 731,
  }));
  await psql(`
    insert into public.expenses (user_id, date, amount_cents, currency, category, raw_text, type, is_recurring,
      recurrence_rule, idempotency_key)
    select ${literal(user.id)}, s.anchor::date, s.cents, s.currency, s.category, s.raw, 'expense', true,
      jsonb_build_object('frequency', s.frequency, 'anchor_date', s.anchor), 'perf-target:' || s.raw
    from json_to_recordset(${literal(JSON.stringify(seriesRows))}::json)
      as s(anchor text, cents int, currency text, category text, raw text, frequency text);
  `);
  const rows = [];
  months.forEach((month, monthIndex) => {
    for (let n = 0; n < expensesPerMonth; n++) {
      rows.push({ date: day(month, 1 + ((n * 7) % 28)), cents: 300 + ((n * 977 + monthIndex * 131) % 40_000),
        currency: currencies[n % 9 === 0 ? 1 : 0], category: CATEGORIES[(n * 3 + monthIndex) % CATEGORIES.length],
        raw: `${label} spend ${monthIndex}-${n}` });
    }
    if (month < fixture.current) {
      seriesRows.forEach((item, index) => {
        if (index % 2 === 0 && item.frequency === "monthly") {
          rows.push({ date: day(month, Number(item.anchor.slice(8))), cents: item.cents, currency: item.currency,
            category: item.category, raw: item.raw });
        }
      });
    }
  });
  for (let n = 0; n < futureMonths; n++) {
    rows.push({ date: day(addMonths(fixture.current, n + 1), 15), cents: 900 + n, currency: currencies[0],
      category: CATEGORIES[n % CATEGORIES.length], raw: `${label} planned ${n}` });
  }
  await psql(`
    insert into public.expenses (user_id, date, amount_cents, currency, category, raw_text, type, idempotency_key)
    select ${literal(user.id)}, r.date::date, r.cents, r.currency, r.category, r.raw, 'expense',
      'perf-target:' || ${literal(label)} || ':' || r.n
    from json_to_recordset(${literal(JSON.stringify(rows.map((row, n) => ({ ...row, n }))))}::json)
      as r(date text, cents int, currency text, category text, raw text, n int);
  `);
  const skipped = seriesRows[2];
  await psql(`
    insert into public.recurring_occurrences (recurring_id, scheduled_occurrence_date, status)
    select e.id, ${literal(day(fixture.current, Number(skipped.anchor.slice(8))))}::date, 'skipped'
    from public.expenses e where e.user_id = ${literal(user.id)} and e.raw_text = ${literal(skipped.raw)} and e.is_recurring;
  `);
  return { ...user, label, currencies, months, series: seriesRows, skipped };
}

// A Space with one series per member; the owner paid this month's slot.
async function sharedSpaceFixture(owner) {
  const member = await actor();
  const anchor = day(owner.months[0], 3);
  const space = { id: randomUUID() };
  await psql(`
    insert into public.households (id, name, owner_id, currency)
    values (${literal(space.id)}, 'Perf Space', ${literal(owner.id)}, 'DOP');
    -- The owner's membership is added by the households insert trigger.
    insert into public.household_members (household_id, user_id, role)
    values (${literal(space.id)}, ${literal(member.id)}, 'member');
  `);
  await psql(`
    insert into public.expenses (user_id, household_id, date, amount_cents, currency, category, raw_text, type,
      is_recurring, recurrence_rule, idempotency_key)
    select v.u, ${literal(space.id)}, ${literal(anchor)}::date, v.c, 'DOP', 'rent', 'space series ' || v.n, 'expense', true,
      jsonb_build_object('frequency', 'monthly', 'anchor_date', ${literal(anchor)}), 'perf-target:space-series:' || v.n
    from (values (${literal(owner.id)}::uuid, 120000, 1), (${literal(member.id)}::uuid, 4500, 2)) v(u, c, n);
    insert into public.expenses (user_id, household_id, date, amount_cents, currency, category, raw_text, type, idempotency_key)
    values (${literal(owner.id)}, ${literal(space.id)}, ${literal(day(fixture.current, 3))}::date, 120000, 'DOP', 'rent',
      'space series 1', 'expense', 'perf-target:space-paid');
  `);
  return space.id;
}

// The projection's own SQL, prepared with generic parameters the way
// PostgreSQL 15 plans a non-inlined SQL function on every call.
async function genericPlan(settings = "") {
  const [{ body }] = await psqlJson(
    `select pg_get_functiondef('public.${PROJECTION}(uuid,text,uuid,text,date,date)'::regprocedure) as body`);
  let query = body.slice(body.indexOf("AS $function$") + "AS $function$".length, body.lastIndexOf("$function$"))
    .trim().replace(/;\s*$/, "");
  ["p_user_id", "p_scope", "p_household_id", "p_currency", "p_range_start", "p_range_end"].forEach((name, index) => {
    query = query.replace(new RegExp(`\\b${name}\\b(?!\\s*=>)`, "g"), () => `$${index + 1}`);
  });
  const user = fixture.users.b;
  return explainJson(await psql(`
    set search_path = public;
    set plan_cache_mode = force_generic_plan;
    ${settings}
    prepare projection_plan(uuid, text, uuid, text, date, date) as ${query};
    explain (format json) execute projection_plan(${literal(user.id)}, 'personal', null, 'USD',
      ${literal(fixture.current)}, ${literal(monthEnd(fixture.current))});
  `));
}
const planNodes = (plan, nodes = []) => {
  nodes.push(plan);
  for (const child of plan.Plans ?? []) planNodes(child, nodes);
  return nodes;
};
const expensesSeqScans = (plan) => planNodes(plan[0].Plan)
  .filter((node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "expenses");

// Server-side execution time of one projection call.
async function projectionMs(user, currency, month, settings = "") {
  const [result] = explainJson(await psql(`
    ${settings}
    explain (analyze, timing off, format json)
    select * from public.${PROJECTION}(${literal(user.id)}, 'personal', null, ${literal(currency)},
      ${literal(month)}, ${literal(monthEnd(month))});
  `));
  return result["Execution Time"];
}

// The Mobile 6.0.0 dashboard: month rings (five past months, current, next)
// and the Pockets grid, each in both selected currencies, all at once.
async function dashboardBurst(user, rounds = 3) {
  const months = [-5, -4, -3, -2, -1, 0, 1, 0].map((delta) => addMonths(fixture.current, delta));
  const calls = [];
  for (let round = 0; round < rounds; round++) {
    calls.push(...await Promise.all(months.flatMap((month) => user.currencies.map(async (currency) => {
      const started = performance.now();
      const { error } = await user.client.rpc("get_pockets_month_v4", monthArgs(user, { month, currency }));
      return { ms: performance.now() - started, code: error?.code ?? null };
    }))));
  }
  const ms = calls.map((call) => call.ms);
  return {
    requests: calls.length, failed: calls.filter(({ code }) => code).length,
    timeouts: calls.filter(({ code }) => code === "57014").length,
    p50: Math.round(percentile(ms, 0.5)), p95: Math.round(percentile(ms, 0.95)), max: Math.round(Math.max(...ms)),
  };
}

async function measure(phase) {
  const result = { projectionMs: {}, dashboard: {} };
  for (const user of [fixture.users.a, fixture.users.b]) {
    for (const currency of user.currencies) {
      const samples = [];
      for (let n = 0; n < 5; n++) samples.push(await projectionMs(user, currency, fixture.current));
      result.projectionMs[`${user.label}:${currency}`] = Math.round(percentile(samples, 0.5) * 10) / 10;
    }
    result.dashboard[user.label] = await dashboardBurst(user);
  }
  result.genericPlanSeqScansOnExpenses = expensesSeqScans(await genericPlan()).length;
  fixture.measurements[phase] = result;
  console.log(`[pockets-performance] ${phase}: ${JSON.stringify(result)}`);
  return result;
}

// Month reads (with and without projected recurring) and a Pocket's members.
async function payloads() {
  const out = {};
  for (const user of [fixture.users.a, fixture.users.b]) {
    for (const currency of user.currencies) {
      for (const month of [addMonths(fixture.current, -1), fixture.current]) {
        for (const projected of [true, false]) {
          out[`${user.label}:${currency}:${month}:${projected}`] = await rpc(user, "get_pockets_month_v4",
            monthArgs(user, { month, currency, projected }));
        }
      }
    }
  }
  const b = fixture.users.b;
  const usd = out[`B:USD:${fixture.current}:true`];
  out.members = await rpc(b, "get_pocket_period_members_v1", {
    p_user_id: b.id, p_scope: "personal", p_household_id: null, p_budget_month: fixture.current,
    p_pocket_id: usd.envelopes[0].pocket_id, p_include_projected_recurring: true,
  });
  return out;
}

// Holds the continuation lock of a missing month while an app read runs.
async function readWhileMonthLocked(user, month) {
  const lock = spawn("psql", localPsqlArgs(), { stdio: ["pipe", "pipe", "inherit"] });
  const closed = once(lock, "close");
  const lines = createInterface({ input: lock.stdout })[Symbol.asyncIterator]();
  try {
    lock.stdin.write(`
      begin;
      set local statement_timeout = '40s';
      set local application_name = 'moneko-local-pocket-perf-lock';
      select 'held' from (select pg_advisory_xact_lock(hashtextextended(
        'personal:' || ${literal(user.id)} || ':EUR:' || ${literal(month)}, 0))) locked;
    `);
    assert.equal((await lines.next()).value, "held");
    const started = performance.now();
    const reply = await user.client.rpc("get_pockets_month_v4", monthArgs(user, { month, currency: "EUR", projected: false }));
    return { ms: Math.round(performance.now() - started), error: reply.error, data: reply.data };
  } finally {
    lock.stdin.end("rollback;\n");
    await closed;
  }
}

before(async () => {
  const [{ timeout }] = await psqlJson(`select (select s from unnest(rolconfig) s where s like 'statement_timeout=%')
    as timeout from pg_roles where rolname = 'authenticated'`);
  assert.equal(timeout, "statement_timeout=8s", "app reads run with Production's 8 s statement timeout");
  const anchorUser = await actor();
  fixture.current = await rpc(anchorUser, "pocket_current_anchor_month_v1", { p_user_id: anchorUser.id });
  await loadBackground();
  fixture.users.a = await affectedUser({
    label: "A", currencies: ["DOP", "USD"], timezone: "America/Santo_Domingo",
    months: [-2, -1, 0].map((delta) => addMonths(fixture.current, delta)),
    pocketsByCurrency: { DOP: 8, USD: 3 }, categoriesPerPocket: 4, rolloverPockets: 0,
    series: Array.from({ length: 12 }, () => ({ currency: "DOP", frequency: "monthly" })),
    expensesPerMonth: 110, futureMonths: 0,
  });
  fixture.users.b = await affectedUser({
    label: "B", currencies: ["ETB", "USD"], timezone: "Africa/Addis_Ababa",
    months: Array.from({ length: 15 }, (_, index) => addMonths(fixture.current, index - 14)),
    pocketsByCurrency: { ETB: 4, USD: 3 }, categoriesPerPocket: 8, rolloverPockets: 1,
    series: [
      ...Array.from({ length: 4 }, () => ({ currency: "ETB", frequency: "monthly" })),
      ...Array.from({ length: 6 }, () => ({ currency: "USD", frequency: "monthly" })),
      ...Array.from({ length: 2 }, () => ({ currency: "USD", frequency: "yearly" })),
    ],
    expensesPerMonth: 40, futureMonths: 11,
  });
  fixture.spaceId = await sharedSpaceFixture(fixture.users.a);
  await psql("analyze public.expenses; analyze public.recurring_occurrences; analyze public.budget_envelopes;");
  await psql(`create schema if not exists perf_reference;\n${REFERENCE_COPY}`);
});

after(async () => {
  await useDefinitions(ACTIVE_PROJECTION, ACTIVE_WRAPPER);
  await psql("drop schema if exists perf_reference cascade;");
  await removeBackground();
});

test("regression: the bounded recurring projection returns exactly the pre-fix rows for every scope, currency and range", { timeout: 1_800_000 }, async () => {
  const { a, b } = fixture.users;
  const backgroundSeries = await psqlJson(`
    select distinct on (user_id) user_id::text as id, currency from public.expenses
    where idempotency_key like 'perf-fixture:%' and is_recurring and deleted_at is null and household_id is null
    order by user_id limit 40`);
  const months = Array.from({ length: 27 }, (_, index) => addMonths(fixture.current, index - 15));
  const inputs = [];
  for (const user of [a, b]) {
    for (const currency of [null, ...user.currencies]) {
      for (const month of months) inputs.push([user.id, "personal", null, currency, month, monthEnd(month)]);
      inputs.push([user.id, "personal", null, currency, null, monthEnd(fixture.current)]);
    }
  }
  for (const month of months) {
    inputs.push([a.id, "household", fixture.spaceId, null, month, monthEnd(month)]);
    inputs.push([a.id, "household", fixture.spaceId, "DOP", month, monthEnd(month)]);
    inputs.push([a.id, "portfolio", fixture.spaceId, null, month, monthEnd(month)]);
  }
  for (const { id, currency } of backgroundSeries) {
    for (const month of months.slice(-6)) inputs.push([id, "personal", null, currency, month, monthEnd(month)]);
  }
  const value = (text, type) => (text === null ? `null::${type}` : `${literal(text)}::${type}`);
  const values = inputs.map(([user, scope, space, currency, start, end]) =>
    `(${value(user, "uuid")}, ${value(scope, "text")}, ${value(space, "uuid")}, ${value(currency, "text")},
      ${value(start, "date")}, ${value(end, "date")})`);
  const [summary] = await psqlJson(`
    select count(*) as cases, sum(cardinality(fixed.rows)) as rows,
      count(*) filter (where fixed.rows is distinct from reference.rows) as mismatched
    from (values ${values.join(",\n")}) i(u, s, h, c, rs, re)
    cross join lateral (select coalesce(array_agg(p::text order by p::text), '{}') as rows
      from public.${PROJECTION}(i.u, i.s, i.h, i.c, i.rs, i.re) p) fixed
    cross join lateral (select coalesce(array_agg(p::text order by p::text), '{}') as rows
      from perf_reference.projection(i.u, i.s, i.h, i.c, i.rs, i.re) p) reference`);
  console.log(`[pockets-performance] parity against ${REFERENCE_FILE}: ${JSON.stringify(summary)}`);
  assert.equal(Number(summary.cases), inputs.length);
  assert(Number(summary.rows) > 1000, "the comparison covers projected rows");
  assert.equal(Number(summary.mismatched), 0);

  // The matching payment, the ledger skip and the Space payment remove exactly their own slots.
  const raws = async (user, scope, space, month) => (await psqlJson(`
    select raw_text from public.${PROJECTION}(${literal(user.id)}, ${literal(scope)},
      ${space ? literal(space) : "null"}, null, ${literal(month)}, ${literal(monthEnd(month))})`))
    .map(({ raw_text }) => raw_text).sort();
  const previous = await raws(a, "personal", null, addMonths(fixture.current, -1));
  assert(!previous.includes(a.series[0].raw), "a paid occurrence is not projected");
  assert(previous.includes(a.series[1].raw), "an unpaid occurrence is projected");
  const current = await raws(a, "personal", null, fixture.current);
  assert(!current.includes(a.skipped.raw), "a skipped occurrence is not projected");
  assert(current.includes(a.series[0].raw), "the paid series still projects its unpaid current slot");
  assert.deepEqual(await raws(a, "household", fixture.spaceId, fixture.current), ["space series 2"],
    "the Space's paid slot is excluded, the other member's is not");
});

test("regression: Pocket month reads no longer scan every expense; before and after are measured on the same data", { timeout: 1_800_000 }, async () => {
  await useDefinitions(RELEASED_PROJECTION, RELEASED_WRAPPER);
  try {
    assert(expensesSeqScans(await genericPlan()).length > 0,
      "reproduction: the released projection's generic plan scans the whole expenses table");
    await measure("before");
    await useDefinitions(REFERENCE_PROJECTION);
    fixture.referencePayloads = await payloads();
  } finally {
    await useDefinitions(ACTIVE_PROJECTION, ACTIVE_WRAPPER);
  }
  const afterResult = await measure("after");
  assert.deepEqual(await payloads(), fixture.referencePayloads, "Pocket month and member reads return identical results");

  // Bounded under every join strategy, not one specific plan.
  for (const settings of ["", "set enable_hashjoin = off;", "set enable_nestloop = off;", "set enable_mergejoin = off;",
    "set enable_hashjoin = off; set enable_mergejoin = off;"]) {
    assert.equal(expensesSeqScans(await genericPlan(settings)).length, 0, `generic plan with ${settings || "defaults"}`);
    for (const user of [fixture.users.a, fixture.users.b]) {
      for (const currency of user.currencies) {
        const ms = await projectionMs(user, currency, fixture.current, settings);
        assert(ms < 250, `${user.label} ${currency} projection took ${ms} ms with ${settings || "defaults"}`);
      }
    }
  }
  for (const [label, burst] of Object.entries(afterResult.dashboard)) {
    assert.equal(burst.failed, 0, `${label}: no dashboard read fails`);
    assert(burst.p95 < 4000, `${label}: dashboard p95 ${burst.p95} ms`);
  }
  console.log(`[pockets-performance] summary: ${JSON.stringify(fixture.measurements)}`);
});

// The Mobile 6.0.0 dashboard reads of the two signed-in users as concurrent
// database sessions. Each session is the signed-in user (role
// `authenticated`, its JWT subject) with the given statement timeout. The
// sessions go straight to PostgreSQL because the local PostgREST pool caps
// concurrency well below Production's.
async function concurrentDashboards(sessions, timeoutMs) {
  const months = [-5, -4, -3, -2, -1, 0, 1, 0].map((delta) => addMonths(fixture.current, delta));
  const users = [fixture.users.a, fixture.users.b];
  const script = (user) => `
    set role authenticated;
    select set_config('request.jwt.claims', ${literal(JSON.stringify({ sub: user.id, role: "authenticated" }))}, false);
    set statement_timeout = ${timeoutMs};
    \\timing on
    ${months.flatMap((month) => user.currencies.map((currency) => `select public.get_pockets_month_v4(
      p_user_id => ${literal(user.id)}::uuid, p_scope => 'personal', p_budget_month => ${literal(month)}::date,
      p_household_id => null::uuid, p_currency => ${literal(currency)}, p_include_projected_recurring => true,
      p_allow_currency_fallback => false) is not null;`)).join("\n")}`;
  const runs = await Promise.all(Array.from({ length: sessions }, async (_, index) => {
    const user = users[index % users.length];
    const session = spawn("psql", [...localPsqlArgs(), "-v", "ON_ERROR_STOP=0"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    session.stdout.on("data", (chunk) => { stdout += chunk; });
    session.stderr.on("data", (chunk) => { stderr += chunk; });
    session.stdin.end(script(user));
    await once(session, "close");
    // An answered read prints "t", then its "Time: … ms".
    const lines = stdout.split("\n").map((line) => line.trim());
    const latencies = lines.flatMap((line, at) => line === "t" && lines[at + 1]?.startsWith("Time:")
      ? [Number(lines[at + 1].slice(5).replace("ms", "").trim().split(" ")[0])] : []);
    return { reads: months.length * user.currencies.length, latencies, stderr };
  }));
  const errors = runs.flatMap(({ stderr }) => stderr.split("\n").filter((line) => line.includes("ERROR")));
  const latencies = runs.flatMap((run) => run.latencies);
  return {
    sessions, timeoutMs,
    reads: runs.reduce((sum, run) => sum + run.reads, 0),
    answered: latencies.length,
    timeouts: errors.filter((line) => line.includes("statement timeout")).length,
    otherErrors: errors.filter((line) => !line.includes("statement timeout")),
    p50: Math.round(percentile(latencies, 0.5) ?? 0),
    max: Math.round(Math.max(0, ...latencies)),
  };
}
const logLoad = (phase, load) =>
  console.log(`[pockets-performance] concurrent ${phase}: ${JSON.stringify({ ...load, otherErrors: load.otherErrors.length })}`);
async function releasedLoad(sessions, timeoutMs) {
  await useDefinitions(RELEASED_PROJECTION, RELEASED_WRAPPER, ...RELEASED_MONTH_READ);
  try {
    return await concurrentDashboards(sessions, timeoutMs);
  } finally {
    await useDefinitions(ACTIVE_PROJECTION, ACTIVE_WRAPPER, ...ACTIVE_MONTH_READ);
  }
}

test("regression: the ticket symptom - Pocket reads cancelled by the statement timeout under concurrent load - is reproduced as released and gone after the fix", { timeout: 1_800_000 }, async () => {
  // Tickets 2026-12-16/17 ("Request timed out", PocketsGridSection): Mobile
  // 6.0.0 shows the server's statement-timeout cancel (57014) as that toast.
  // Production logs: 500s of get_pockets_month_v4 at ~8 s for each reporting
  // user in the minute of each ticket.
  const [{ free }] = await psqlJson(`select current_setting('max_connections')::int
    - (select count(*) from pg_stat_activity)::int as free`);
  const sessions = Math.min(64, free - 10);
  assert(sessions >= 16, `free connections: ${free}`);

  // Production's limit first: the released reads may already be cancelled.
  const fixedAt8s = await concurrentDashboards(sessions, 8000);
  logLoad("after (8 s)", fixedAt8s);
  assert.equal(fixedAt8s.timeouts, 0);
  assert.deepEqual(fixedAt8s.otherErrors, []);
  assert.equal(fixedAt8s.answered, fixedAt8s.reads, "every fixed Pocket read answers under load");
  const releasedAt8s = await releasedLoad(sessions, 8000);
  logLoad("before (8 s)", releasedAt8s);
  if (releasedAt8s.timeouts > 0) return; // the exact Production symptom, gone after the fix

  // This database is faster than Production's under its traffic, so 8 s is
  // not reached here. Scaled: a limit between the fixed reads' slowest and
  // the released reads' median cancels the released reads, as in
  // Production, and none of the fixed ones.
  assert(releasedAt8s.p50 >= 2 * fixedAt8s.max,
    `the released reads are much slower under the same load (${releasedAt8s.p50} vs ${fixedAt8s.max} ms)`);
  const limitMs = Math.round(Math.sqrt(releasedAt8s.p50 * fixedAt8s.max));
  const released = await releasedLoad(sessions, limitMs);
  logLoad(`before (${limitMs} ms)`, released);
  assert(released.timeouts > 0, "reproduction: the released Pocket reads are cancelled by the statement timeout");
  const fixed = await concurrentDashboards(sessions, limitMs);
  logLoad(`after (${limitMs} ms)`, fixed);
  assert.equal(fixed.timeouts, 0, "no fixed Pocket read is cancelled under the same load and limit");
  assert.deepEqual(fixed.otherErrors, []);
  assert.equal(fixed.answered, fixed.reads);
});

test("regression: a Pocket read cancelled by its statement timeout fails instead of returning an unfinished month", { timeout: 300_000 }, async (t) => {
  const owner = await actor();
  const persistentFrom = await rpc(owner, "pocket_feature_from_month_v1", {
    p_feature: "persistent_pockets", p_scope_kind: "personal", p_scope_id: owner.id,
  });
  if (persistentFrom > fixture.current) {
    t.skip(`persistence starts ${persistentFrom}, after the current cycle ${fixture.current}`);
    return;
  }
  const reply = await rpc(owner, "save_pockets_month_v1", {
    p_user_id: owner.id, p_scope: "personal", p_household_id: null, p_period_month: addMonths(fixture.current, -1),
    p_currency: "EUR", p_expected_revision: 0, p_mutation_id: randomUUID(),
    p_snapshot: { totalBudgetCents: 5000, pockets: [{ name: "Groceries", budgetAmountCents: 5000, categories: ["groceries"] }] },
  });
  assert.equal(reply.success, true);
  const budgets = () => psqlJson(`select id from public.budgets where user_id = ${literal(owner.id)}
    and household_id is null and upper(currency) = 'EUR' and period_month = ${literal(fixture.current)}`);

  await useDefinitions(RELEASED_WRAPPER);
  let swallowed;
  let writtenBefore;
  try {
    swallowed = await readWhileMonthLocked(owner, fixture.current);
    writtenBefore = await budgets();
  } finally {
    await useDefinitions(ACTIVE_WRAPPER);
  }
  const cancelled = await readWhileMonthLocked(owner, fixture.current);
  console.log(`[pockets-performance] timeout: ${JSON.stringify({
    before: { ms: swallowed.ms, error: swallowed.error?.code ?? null, budget: swallowed.data?.budget ?? null },
    after: { ms: cancelled.ms, error: cancelled.error?.code ?? null },
  })}`);
  // Released wrapper: the cancel was caught and the read answered as a success
  // after its statement timeout, although the month was never continued.
  assert.equal(swallowed.error, null, "the released wrapper swallowed the cancel");
  assert(swallowed.ms >= 7500, `the read was held until its statement timeout (${swallowed.ms} ms)`);
  assert.deepEqual(writtenBefore, [], "the month it answered for was never continued");
  // Fixed: the cancelled read fails as cancelled and wrote nothing.
  assert.equal(cancelled.error?.code, "57014");
  assert.deepEqual(await budgets(), []);
  // Unblocked, the same read continues the month.
  const continued = await rpc(owner, "get_pockets_month_v4",
    monthArgs(owner, { month: fixture.current, currency: "EUR", projected: false }));
  assert.equal(continued.budget.is_continuation, true);
  assert.equal((await budgets()).length, 1);
});
