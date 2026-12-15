// Isolated PostgreSQL execution. No connection to a deployed database.
// Run with Deno's cached @electric-sql/pglite 0.3.14 runtime.
import { migrationFixtureURL } from "./migration-fixture.mjs";
import { PGlite } from "npm:@electric-sql/pglite@0.3.14";

const actor = "00000000-0000-0000-0000-000000000001";
const member = "00000000-0000-0000-0000-000000000002";
const space = "00000000-0000-0000-0000-000000000003";
const lineage = "00000000-0000-0000-0000-000000000004";
const migrations = new URL("../migrations/", import.meta.url);

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function fixture(withCarry = false) {
  const db = new PGlite();
  // Auth and household infrastructure are fixtures; the relevant Pocket DDL,
  // deletion function and both new migrations are executed from repository SQL.
  await db.exec(`
    create role anon; create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create table public.household_members (household_id uuid, user_id uuid);
    create function public.is_member_of_household(p_id uuid) returns boolean
      language sql stable as $$ select exists(select 1 from public.household_members
        where household_id = p_id and user_id = auth.uid()) $$;
    create table public.shared_budgets (
      id uuid primary key default gen_random_uuid(), household_id uuid not null,
      user_id uuid, budget_type text not null, currency text, period text,
      constraint unique_household_currency_period unique(household_id, currency, period));
    insert into auth.users values ('${actor}'), ('${member}');
    insert into public.household_members values ('${space}', '${actor}'), ('${space}', '${member}');
    select set_config('request.jwt.claim.sub', '${actor}', false);
  `);
  const initial = await Deno.readTextFile(
    migrationFixtureURL("20251009_envelopes.sql"),
  );
  await db.exec(initial.slice(0, initial.indexOf("-- Row Level Security:")));
  await db.exec(`alter table public.budget_envelopes
    add column budget_amount_cents bigint not null default 0,
    add column logo_url text,
    add column rollover_group_id uuid not null default gen_random_uuid(),
    add column rollover_enabled boolean not null default false,
    add column rollover_negative boolean not null default false,
    add column rollover_cap_cents bigint,
    add column opening_rollover_cents bigint not null default 0;
    create function public.get_pockets_month_v3(uuid,text,date,uuid,text,boolean,boolean)
    returns jsonb language sql stable as $$ select jsonb_build_object('selected_currency', $5) $$;
  `);
  // Named argument names must match the production read contract.
  await db.exec(
    `drop function public.get_pockets_month_v3(uuid,text,date,uuid,text,boolean,boolean);
    create function public.get_pockets_month_v3(p_user_id uuid,p_scope text,p_budget_month date,
      p_household_id uuid,p_currency text,p_include_projected_recurring boolean,p_allow_currency_fallback boolean)
    returns jsonb language sql stable as $$ select jsonb_build_object('selected_currency', p_currency) $$;`,
  );
  const deletion = await Deno.readTextFile(
    migrationFixtureURL("20260708093000_pocket_delete_cleanup.sql"),
  );
  const start = deletion.indexOf(
    "create or replace function public.delete_pocket_envelope_with_allocations(",
  );
  await db.exec(deletion.slice(start, deletion.indexOf("$$;", start) + 3));
  for (
    const file of [
      "20261004120000_scope_shared_budget_uniqueness.sql",
      "20261004143000_pocket_month_revision_rpc.sql",
    ]
  ) {
    await db.exec(await Deno.readTextFile(migrationFixtureURL(file)));
  }
  if (withCarry) {
    await db.exec(`
      create role service_role;
      create function public.user_financial_month_start_day(uuid) returns integer
      language sql stable as $$ select 15 $$;
      create function public.recurring_recipient_wall_now_v1(uuid, timestamptz)
      returns timestamp language sql stable as $$ select timestamp '2026-12-17 00:00:00' $$;
      create table public.expenses (
        id uuid not null default gen_random_uuid(), amount_cents bigint,
        analytics_spending_multiplier smallint, analytics_is_final boolean,
        currency text, date date, deleted_at timestamptz, is_recurring boolean,
        user_id uuid, household_id uuid, category text, privacy_scope text
      );
      create function public.get_pockets_month_v1(p_user_id uuid, p_scope text,
        p_period_month date, p_household_id uuid, p_currency text,
        p_allow_currency_fallback boolean)
      returns jsonb language sql stable as $$
        with selected_budget as (
          select b.* from public.budgets b
          where b.period_month = p_period_month and b.currency = p_currency
            and b.household_id is not distinct from p_household_id
            and (p_scope = 'household' or b.user_id = p_user_id)
        )
        select jsonb_build_object(
          'budget', (select to_jsonb(b) from selected_budget b),
          'selected_currency', p_currency,
          'envelopes', coalesce((
            select jsonb_agg(to_jsonb(e)) from public.budget_envelopes e
            join selected_budget b on b.id = e.budget_id
          ), '[]'::jsonb),
          'category_links', coalesce((
            select jsonb_agg(to_jsonb(l)) from public.envelope_category_links l
            join public.budget_envelopes e on e.id = l.envelope_id
            join selected_budget b on b.id = e.budget_id
          ), '[]'::jsonb)
        )
      $$;
      create function public.get_pockets_month_v2_financial_impl(p_user_id uuid,
        p_scope text, p_period_month date, p_household_id uuid, p_currency text,
        p_include_projected_recurring boolean, p_allow_currency_fallback boolean)
      returns jsonb language sql stable as $$
        select jsonb_build_object(
          'selected_currency', p_currency,
          'actual_expenses', coalesce((
            select jsonb_agg(jsonb_build_object(
              'category', case when e.user_id is distinct from p_user_id and
                e.privacy_scope = 'balances_only' then 'uncategorized' else e.category end,
              'amount_cents', abs(e.amount_cents) * e.analytics_spending_multiplier,
              'date', e.date
            ))
            from public.expenses e where e.date >= p_period_month
              and e.date < p_period_month + interval '1 month'
              and e.is_recurring is not true and e.analytics_is_final
              and e.analytics_spending_multiplier <> 0 and e.deleted_at is null
              and e.currency = p_currency and e.household_id is not distinct from p_household_id
              and (p_scope = 'household' or e.user_id = p_user_id)
          ), '[]'::jsonb)
        );
      $$;
    `);
    const calendar = await Deno.readTextFile(
      migrationFixtureURL("20260715120000_restore_financial_month_helpers.sql"),
    );
    await db.exec(calendar.slice(
      calendar.indexOf("create or replace function public.normalize_financial_month_start_day"),
      calendar.indexOf("create or replace function public.previous_financial_cycle_start"),
    ));
    await db.exec(await Deno.readTextFile(migrationFixtureURL("20261203141500_pocket_carry_override_and_rollover_actuals.sql")));
  }
  return db;
}

async function save(
  db: PGlite,
  id: string,
  revision: number,
  snapshot: object,
  scope = "personal",
  household: string | null = null,
  month = "2026-10-05",
) {
  const result = await db.query<{ result: Record<string, unknown> }>(
    `select public.save_pockets_month_v1(auth.uid(),$1,$2::uuid,$3::date,'USD',$4::bigint,$5,$6::jsonb) result`,
    [scope, household, month, revision, id, JSON.stringify(snapshot)],
  );
  return result.rows[0].result;
}
const pocket = (id: string, amount = 10000, group?: string) => ({
  id,
  name: "Groceries",
  currency: "USD",
  budgetAmountCents: amount,
  categories: ["groceries"],
  ...(group ? { rolloverGroupId: group, rolloverEnabled: true } : {}),
});
const plan = (pockets: object[], total = 10000) => ({
  totalBudgetCents: total,
  pockets,
});


async function executeDefinition(db: PGlite, file: string, startText: string) {
  const sql = await Deno.readTextFile(migrationFixtureURL(file));
  const start = sql.indexOf(startText);
  const end = sql.indexOf("$$;", start);
  assert(start >= 0 && end > start, file + " definition missing");
  await db.exec(sql.slice(start, end + 3));
}

async function realReaderFixture() {
  const db = await fixture(true);
  await db.exec(`
    create function auth.role() returns text language sql stable as $$ select current_user::text $$;
    alter table expenses add column split_group_id uuid, add column raw_text text,
      add column created_at timestamptz, add column updated_at timestamptz, add column type text default 'expense',
      add column bank_account_id text, add column analytics_class text, add column analytics_counts_toward_income boolean;
    create function public.get_projected_scoped_recurring_expenses_v1(
      p_user_id uuid, p_scope text, p_household_id uuid, p_currency text, p_range_start date, p_range_end date
    ) returns table(id uuid, recurring_id uuid, date date, amount_cents bigint, currency text, category text, household_id uuid,
      user_id uuid, raw_text text, type text) language sql stable as $$
      select id, id, date, amount_cents, currency, category, household_id, user_id, raw_text, type
      from public.expenses e where e.is_recurring and e.date between p_range_start and p_range_end
        and e.currency = p_currency and e.household_id is not distinct from p_household_id
        and (p_scope = 'household' or e.user_id = p_user_id)
    $$;
    alter table expenses enable row level security;
    grant usage on schema auth to authenticated;
    grant select, update on budgets, budget_envelopes to authenticated;
    grant select on household_members, expenses, envelope_allocations, envelope_category_links to authenticated;
  `);
  await executeDefinition(db, "20260715120000_restore_financial_month_helpers.sql",
    "create or replace function public.previous_financial_cycle_start");
  await executeDefinition(db, "20260709123000_financial_month_cycle_pocket_rpcs.sql",
    "create or replace function public.get_pockets_month_v1");
  const legacySql = await Deno.readTextFile(migrationFixtureURL("20260709123000_financial_month_cycle_pocket_rpcs.sql"));
  const start = legacySql.indexOf("create or replace function public.get_pockets_month_v2(");
  await db.exec(legacySql.slice(start, legacySql.indexOf("$$;", start) + 3)
    .replace("public.get_pockets_month_v2(", "public.get_pockets_month_v2_legacy_impl("));
  await db.exec(await Deno.readTextFile(migrationFixtureURL("20260910103000_pockets_actuals_without_envelopes.sql")));
  const policyFile = await Deno.readTextFile(migrationFixtureURL("20260716230000_plaid_analytics_classification.sql"));
  const policy = policyFile.indexOf('create policy "Users can view expenses and income with privacy"');
  await db.exec(policyFile.slice(policy, policyFile.indexOf(";", policy) + 1));
  return db;
}

async function json<T>(db: PGlite, query: string, params: unknown[] = []) {
  return (await db.query<{ value: T }>(query, params)).rows[0].value;
}

Deno.test("audit: authenticated personal 600 to 100 to zero to reset, receipts and later cycles", async () => {
  const db = await realReaderFixture();
  try {
    await db.exec("set role authenticated");
    const october = "2026-10-15", november = "2026-11-15", december = "2026-12-15", january = "2027-01-15";
    const ids: string[] = [];
    for (const [i, date] of [october, november, december, january].entries()) {
      const row = {...pocket("optimistic-free", [30000, 25000, 45000, 10000][i], lineage),
        openingRolloverCents: i === 2 ? 5000 : 0, name: "Free-to-spend money"};
      const created = await save(db, "make-" + i, 0, plan([row], row.budgetAmountCents), "personal", null, date);
      ids.push((created.canonicalPocketIds as Record<string, string>)[row.id]);
    }
    await db.exec("reset role");
    await db.query(`insert into expenses(amount_cents, analytics_spending_multiplier, analytics_is_final, currency, date,
      is_recurring, user_id, category, privacy_scope) values
        (7000, 1, true, 'USD', '2026-12-15', false, $1, 'groceries', 'full'),
        (3000, 1, true, 'USD', '2026-12-18', true, $1, 'groceries', 'full'),
        (2000, 1, true, 'EUR', '2026-12-15', false, $1, 'groceries', 'full')`, [actor]);
    await db.exec("set role authenticated");
    const month = async (date: string, forecast = false) => (await json<
      {envelopes: Record<string, number>[]; period_month: string}
    >(db, "select get_pockets_month_v4(auth.uid(),'personal',$1::date,null,'USD',$2,false) value", [date, forecast]));
    const overview = async (carry: number, available: number, remaining: number) => {
      const payload = await month(december);
      const row = payload.envelopes[0];
      assert(payload.period_month === december, "custom cycle start retained");
      assert(row.effective_carry_over_cents === carry && row.rollover_from_previous_cents + row.opening_rollover_cents === carry,
        "new and old badge values");
      assert(row.available_budget_cents === available && row.remaining_cents === remaining, "available and remaining");
      const breakdown = await json<{current_rollover_total_cents:number; total_incoming_rollover_cents:number;
        carry_override_cents:number | null; adjustments:unknown[]; monthly_history:Record<string,number>[]; next_month_preview:{carry_cents:number}}>(
        db, "select get_pocket_rollover_breakdown_v2(auth.uid(),'personal',null,'USD',$1,$2::date) value", [lineage, december]);
      assert(breakdown.current_rollover_total_cents === carry && breakdown.monthly_history.at(-1)?.remaining_cents === remaining
        && breakdown.next_month_preview.carry_cents === remaining, "breakdown and next preview");
      assert((await month(january)).envelopes[0].automatic_incoming_cents === remaining, "January derives carry");
      console.log({carry, available, remaining, january:remaining, legacyBreakdownInherited:breakdown.total_incoming_rollover_cents,
        legacyBreakdownAdjustments:breakdown.adjustments.length});
    };
    await overview(60000, 105000, 98000);
    const draft = {...pocket(ids[2], 45000, lineage), openingRolloverCents:5000, name:"Free-to-spend money"};
    const write = (key: string, rev: number, overrides: object) =>
      save(db, key, rev, plan([{...draft, ...overrides}], 45000), "personal", null, december);
    const receipt = await write("set-100", 1, {carryOverrideCents:10000});
    await overview(10000, 55000, 48000);
    assert(JSON.stringify(await write("set-100", 1, {carryOverrideCents:10000})) === JSON.stringify(receipt), "exact retry returns receipt");
    const loser = await write("stale-overlapping", 1, {carryOverrideCents:20000});
    assert(loser.code === "REVISION_CONFLICT", "stale edit does not overwrite confirmed value");
    await write("legacy-write", 2, {});
    await overview(10000, 55000, 48000);
    await write("set-zero", 3, {carryOverrideCents:0});
    await overview(0, 45000, 38000);
    await write("reset", 4, {carryOverrideCents:null});
    await overview(60000, 105000, 98000);
    const withForecast = (await month(december, true)).envelopes[0];
    assert(withForecast.remaining_cents === 95000, "forecast is included on month display when requested");
    await db.exec("reset role");
    const rs = await db.query(`select actor_id, mutation_id, response_payload->'carryOverrideChanges' changes
      from pocket_month_mutation_receipts where mutation_id in ('set-100','set-zero','reset') order by (response_payload->>'revision')::int`);
    const got = (rs.rows as {actor_id:string, changes:{previousOverrideCents:number|null, overrideCents:number|null}[]}[]).map(r =>
      [r.actor_id, r.changes[0].previousOverrideCents, r.changes[0].overrideCents]);
    assert(JSON.stringify(got) === JSON.stringify([[actor,null,10000],[actor,10000,0],[actor,0,null]]), "receipt actor and previous/new values");
  } finally { await db.close(); }
});

Deno.test("shared history uses the same balances-only redaction as the month", async () => {
  const db = await realReaderFixture();
  try {
    const row = {...pocket("optimistic-other", 10000, lineage), categories:["uncategorized"], name:"Other"};
    for (const [i, month] of ["2026-11-15", "2026-12-15"].entries()) {
      await save(db, "shared-" + i, 0, plan([row]), "household", space, month);
    }
    await db.query(`insert into expenses(amount_cents, analytics_spending_multiplier, analytics_is_final, currency, date,
      is_recurring, user_id, household_id, category, privacy_scope) values
        (3000, 1, true, 'USD', '2026-11-16', false, $1, $2, 'groceries', 'balances_only'),
        (1900, 1, true, 'USD', '2026-11-16', false, $1, $2, 'uncategorized', 'private')`, [member, space]);
    await db.exec("set role authenticated");
    const data = await json<{envelopes: Record<string,number>[]; actual_expenses:{category:string}[]}>(db,
      "select get_pockets_month_v4(auth.uid(),'household','2026-11-15',$1,'USD',false,false) value", [space]);
    const history = await json<Record<string,number>[]>(db,
      "select get_pocket_rollover_history_v2(auth.uid(),'household',$1,'USD',$2,'2026-12-15',12) value", [space,lineage]);
    const [month] = data.envelopes;
    assert(data.actual_expenses[0].category === "uncategorized" && month.spent_cents === 3000 && month.remaining_cents === 7000,
      "month sees $30 as uncategorized");
    assert(history[0].spent_cents === 3000 && history[1].automatic_incoming_cents === 7000, "redacted spending carries the same balance under the authenticated role");
    console.log({monthSpent:month.spent_cents, monthRemaining:month.remaining_cents,
      historySpent:history[0].spent_cents, nextInherited:history[1].automatic_incoming_cents});
  } finally { await db.close(); }
});

Deno.test("historical aggregate rejects an impersonated actor and a nonmember", async () => {
  const db = await realReaderFixture();
  const outsider = "00000000-0000-4000-8000-000000000099";
  try {
    await db.query("insert into auth.users values ($1)", [outsider]);
    await db.exec("set role authenticated");
    const query = `select budget_month from public.get_pocket_rollover_cycles_v2(
      $1,'household',$2,'USD',null,$3,'2026-12-15')`;
    for (const [subject, user, reason] of [[actor, member, "access"], [outsider, outsider, "scope"]]) {
      await db.query("select set_config('request.jwt.claim.sub', $1, false)", [subject]);
      try {
        await db.query(query, [user, space, lineage]);
        throw new Error("historical helper accepted invalid authorization");
      } catch (error) {
        assert(String(error).includes(`Unauthorized Pocket rollover ${reason}`), String(error));
      }
    }
  } finally { await db.close(); }
});

Deno.test("audit: shared rollover date depends on member calendar and historical replay guard allows an open anchor for one member", async () => {
  const db = await realReaderFixture();
  try {
    await db.exec(`create or replace function public.user_financial_month_start_day(uuid) returns integer
      language sql stable as $$ select case when $1 = '${actor}' then 15 else 25 end $$;`);
    const row = {...pocket("optimistic-food", 10000, lineage)};
    const create = await save(db, "shared-calendar", 0, plan([row]), "household", space, "2026-11-15");
    const id = (create.canonicalPocketIds as Record<string, string>)[row.id];
    const draft = plan([{...row, id, carryOverrideCents:2000}]);
    let rejected = false;
    try {
      await save(db, "old-anchor-actor", 1, draft, "household", space, "2026-11-15");
    } catch (e) { rejected = String(e).includes("previous financial cycle"); }
    await db.query("select set_config('request.jwt.claim.sub', $1, false)", [member]);
    const saved = await save(db, "old-anchor-member", 1, draft, "household", space, "2026-11-25");
    assert(rejected && saved.success === true, "same shared anchor is closed for one member and editable for the other");
    console.log({actorCycleStartDay:15, memberCycleStartDay:25, wallDate:"2026-12-17", actorRejected:rejected, memberSaved:saved.success});
  } finally { await db.close(); }
});

Deno.test("audit: EUR refund, unpaid template, receipt retry and rejection after crossing a cycle", async () => {
  const db = await realReaderFixture();
  try {
    await db.exec(`create or replace function public.recurring_recipient_wall_now_v1(uuid, timestamptz)
      returns timestamp language sql stable as $$
        select coalesce(nullif(current_setting('audit.wall_time', true), ''), '2026-12-17')::timestamp
      $$;`);
    const eur = (id: string, patch: object = {}) => ({...pocket(id, 10000, lineage),currency:"EUR",...patch});
    const write = (date: string, key: string, revision: number, row: object) => json<Record<string,unknown>>(db,
      "select save_pockets_month_v1(auth.uid(),'personal',null,$1,'EUR',$2,$3,$4::jsonb) value",
      [date,revision,key,JSON.stringify(plan([row]))]);
    await write("2026-11-15","eur-nov",0,eur("optimistic-eur"));
    const creation = await write("2026-12-15","eur-dec",0,eur("optimistic-eur"));
    const id = (creation.canonicalPocketIds as Record<string,string>)["optimistic-eur"];
    await db.query(`insert into expenses(amount_cents, analytics_spending_multiplier, analytics_is_final, currency, date,
      is_recurring, user_id, category, privacy_scope) values
        (1500, -1, true, 'EUR', '2026-12-14', false, $1, 'groceries', 'full'),
        (5000, 1, true, 'EUR', '2026-11-20', true, $1, 'groceries', 'full'),
        (3000, 1, true, 'EUR', '2026-12-15', false, $1, 'groceries', 'full'),
        (7777, 1, true, 'USD', '2026-11-20', false, $1, 'groceries', 'full')`,[actor]);
    await db.exec("set role authenticated");
    const month = async (date:string) => (await json<{envelopes:Record<string,number>[];selected_currency:string}>(db,
      "select get_pockets_month_v4(auth.uid(),'personal',$1,null,'EUR',false,false) value",[date]));
    const nov = await month("2026-11-15");
    const dec = await month("2026-12-15");
    assert(nov.selected_currency === "EUR" && nov.envelopes[0].spent_cents === -1500
      && nov.envelopes[0].remaining_cents === 11500 && dec.envelopes[0].automatic_incoming_cents === 11500
      && dec.envelopes[0].spent_cents === 3000, "native currency, refund, template exclusion and adjacent boundary");
    console.log({currency:nov.selected_currency, novemberSpent:nov.envelopes[0].spent_cents,
      novemberRemaining:nov.envelopes[0].remaining_cents, decemberSpent:dec.envelopes[0].spent_cents});
    const snapshot = eur(id,{carryOverrideCents:10000});
    const received = await write("2026-12-15","received-before-boundary",1,snapshot);
    await db.query("select set_config('audit.wall_time','2027-01-15',false)");
    const replay = await write("2026-12-15","received-before-boundary",1,snapshot);
    assert(JSON.stringify(received) === JSON.stringify(replay), "already committed edit retries after rollover");
    let refused = false;
    try {
      await write("2026-12-15","first-delivery-after-boundary",2,eur(id,{carryOverrideCents:0}));
    } catch (e) { refused = String(e).includes("previous financial cycle"); }
    assert(refused && (await month("2026-12-15")).envelopes[0].carry_override_cents === 10000,
      "new delivery to closed anchor leaves the original override intact");
  } finally { await db.close(); }
});

Deno.test("an older RPC rejects the sparse carry write without changing the saved Pocket", async () => {
  const db = await fixture();
  try {
    const created = await save(db, "legacy-create", 0, plan([pocket("optimistic-food", 10007)], 10007));
    const id = (created.canonicalPocketIds as Record<string, string>)["optimistic-food"];
    const original = await db.query(`select b.*, e.* from budgets b join budget_envelopes e on b.id = e.budget_id where e.id = $1`, [id]);
    try {
      await save(db, "legacy-carry", 1, {carryOverridesOnly:true, budgetId:created.budgetId, pockets:[{id,carryOverrideCents:10000}]});
      throw new Error("legacy RPC accepted a sparse carry request");
    } catch (error) {
      assert(String(error).includes("Pocket name is required"), String(error));
    }
    const after = await db.query(`select b.*, e.* from budgets b join budget_envelopes e on b.id = e.budget_id where e.id = $1`, [id]);
    assert(JSON.stringify(after.rows) === JSON.stringify(original.rows), "legacy request must roll back all writes");
  } finally { await db.close(); }
});

Deno.test("carry-only saves preserve exact sibling allocation and category link identity", async () => {
  const db = await realReaderFixture();
  try {
    const target = pocket("optimistic-target",45000,lineage);
    const sibling = {...pocket("optimistic-sibling",40007),name:"Sibling",categories:["coffee"]};
    const created = await save(db, "preserve-plan", 0, plan([target,sibling],85007), "personal", null, "2026-12-15");
    const ids = created.canonicalPocketIds as Record<string,string>;
    const query = `select e.budget_amount_cents, a.amount_cents, a.carryover_policy, l.id as link_id
      from budget_envelopes e join envelope_allocations a on a.envelope_id=e.id
      join envelope_category_links l on l.envelope_id=e.id where e.id=$1`;
    const before = (await db.query<{amount_cents:number; link_id:string}>(query,[ids[sibling.id]])).rows[0];
    const targetBefore = (await db.query(query, [ids[target.id]])).rows[0];
    const payload = {carryOverridesOnly:true, pockets:[
      {id:ids[target.id],carryOverrideCents:10000},
    ]};
    const receipt = await save(db,"carry-only",1,payload,"personal",null,"2026-12-15");
    assert(receipt.carryOverridesOnly === true, "the server acknowledges a carry-only write");
    const targetAfter = (await db.query(query, [ids[target.id]])).rows[0];
    assert(JSON.stringify(targetBefore) === JSON.stringify(targetAfter), "target allocation and category link are unchanged");
    const after = (await db.query<{amount_cents:number; link_id:string}>(query,[ids[sibling.id]])).rows[0];
    assert(before.amount_cents === 40007 && after.amount_cents === 40007 && after.link_id === before.link_id, "sibling allocation and category link are unchanged");
    console.log({beforeAllocation:before.amount_cents,afterAllocation:after.amount_cents,replacedCategoryLink:after.link_id!==before.link_id});
  } finally { await db.close(); }
});
