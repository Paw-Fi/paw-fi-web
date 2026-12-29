-- Year in Review: a private look back at one calendar year.
--
-- This file makes the tables, the function that collects a year's figures and
-- the one-tap actions. 20261231101000 adds the yearly run (reports in batches,
-- the announcement email and its schedule).
--
-- Nothing is visible or sent after this migration. Every year has one row in
-- year_review_control, and both switches in it start as off:
--   reports_enabled   users see their report in the apps (visible_percent)
--   email_enabled     the yearly email goes out (email_percent)
--
-- Where the figures come from:
--   * Spending and income follow get_user_transactions_summary_v2: the stored
--     analytics columns decide what counts, templates and deleted rows do not.
--   * In a shared Space only the user's own part counts: their line of a split
--     expense, or all of an expense they added without a split.
--   * What two people owe each other follows
--     households_get_pairwise_settlement_balances_v2, up to 31 December.
--   * Pocket months come from get_pocket_rollover_cycles_v2.
--   * Planned payments nobody confirmed come from
--     get_projected_scoped_recurring_expenses_v1. They count nowhere.
-- The function returns figures, not sentences. shared/year-review/ turns them
-- into a report, and the apps write the text in the user's language.
--
-- Privacy: only the service role can call these functions or read the tables.
-- A Space appears only while the user is a member. Expenses other members keep
-- private are never returned, and those shared as balances only have no
-- category, title or total.
--
-- Rollback: drop the functions whose names start with year_review_, the trigger
-- year_review_forget_after_reset on public.users and the tables
-- year_review_emails, year_review_actions, year_review_reports and
-- year_review_control. No other object and no financial row changes here.
-- year_review_emails is the record of who was told: without it an email could
-- go out twice.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table if not exists public.year_review_control (
  year integer primary key check (year between 2020 and 2200),
  reports_enabled boolean not null default false,
  visible_percent integer not null default 0 check (visible_percent between 0 and 100),
  email_enabled boolean not null default false,
  email_percent integer not null default 0 check (email_percent between 0 and 100),
  -- Emails per call of the worker, and per 24 hours. The daily limit protects
  -- the sender, which is shared with sign-in and billing mail, and keeps a
  -- mistake in the email small.
  email_batch_size integer not null default 40 check (email_batch_size between 1 and 100),
  email_daily_limit integer not null default 1000 check (email_daily_limit between 0 and 50000),
  -- The local hours in which an email may arrive: from the first, before the second.
  email_from_hour integer not null default 9 check (email_from_hour between 0 and 23),
  email_until_hour integer not null default 12 check (email_until_hour between 1 and 24),
  report_batch_size integer not null default 40 check (report_batch_size between 1 and 200),
  -- They see the report before everyone else and may receive test emails.
  test_user_ids uuid[] not null default '{}',
  -- When the accounts that get a report were last collected.
  collected_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint year_review_control_email_hours check (email_from_hour < email_until_hour)
);
comment on table public.year_review_control is
  'One row per year: whether reports are visible and whether the yearly email goes out. Changed by an operator only; both start as off.';

create table if not exists public.year_review_reports (
  user_id uuid not null references public.users(id) on delete cascade,
  year integer not null references public.year_review_control(year),
  -- waiting: to be made. building: claimed by a worker. empty: too little was
  -- recorded for a report.
  status text not null default 'waiting' check (status in ('waiting', 'building', 'ready', 'empty', 'failed')),
  report jsonb,
  -- Of the figures the report was made from. Another digest today means that
  -- something in that year, or the answer below, has changed since.
  source_digest text,
  -- Of what the user was allowed to see then (year_review_places_key_v1). When
  -- that changes, the report is made again before it is shown.
  places_key text,
  -- Planned payments the user said they did not make: {"<series id>": ["2026-03-01", ...]}.
  not_paid jsonb not null default '{}'::jsonb check (jsonb_typeof(not_paid) = 'object'),
  attempts integer not null default 0,
  claimed_at timestamptz,
  claim_token uuid,
  last_error text check (length(last_error) <= 200),
  -- When the figures of the report were read. Older ones never replace it.
  built_at timestamptz,
  -- How it is used, without any content. Shown as totals only.
  first_opened_at timestamptz,
  first_opened_from text check (first_opened_from in ('email', 'home', 'insights', 'settings', 'link')),
  completed_at timestamptz,
  followed_at timestamptz,
  dismissed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, year),
  constraint year_review_reports_ready_shape check (
    status <> 'ready' or (
      report is not null and source_digest is not null and places_key is not null and built_at is not null)
  )
);
comment on table public.year_review_reports is
  'One report per user and year, with when it was opened. Private: service role only.';
create index if not exists idx_year_review_reports_work
  on public.year_review_reports (year, status, claimed_at);

create table if not exists public.year_review_actions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  year integer not null references public.year_review_control(year),
  kind text not null check (kind in ('confirm_payments', 'raise_pocket', 'create_pocket')),
  -- What Undo needs: the payments made, or the limit before and after.
  undo jsonb not null check (jsonb_typeof(undo) = 'object'),
  done_at timestamptz not null default now(),
  undone_at timestamptz
);
comment on table public.year_review_actions is
  'What a user did with one tap in their Year in Review, so that it can be undone.';
-- One of each kind at a time: a second tap or a retry finds the first.
create unique index if not exists year_review_actions_open_key
  on public.year_review_actions (user_id, year, kind) where undone_at is null;

create table if not exists public.year_review_emails (
  user_id uuid not null references public.users(id) on delete cascade,
  year integer not null references public.year_review_control(year),
  -- sending: claimed, no answer yet. unclear: no clear answer within 23 hours,
  -- not sent again. skipped: opted out before it left.
  status text not null default 'sending'
    check (status in ('sending', 'retry', 'sent', 'failed', 'unclear', 'skipped')),
  language text,
  -- For the unsubscribe link: says nothing about the account.
  unsubscribe_token uuid not null default gen_random_uuid() unique,
  attempts integer not null default 0,
  first_attempt_at timestamptz,
  next_attempt_at timestamptz,
  sent_at timestamptz,
  provider_id text check (length(provider_id) <= 200),
  last_error text check (length(last_error) <= 200),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, year)
);
comment on table public.year_review_emails is
  'Who was told about their Year in Review. One row per account and year, so nobody is told twice. A financial reset keeps it.';
create index if not exists idx_year_review_emails_work
  on public.year_review_emails (year, next_attempt_at) where status in ('sending', 'retry');

alter table public.year_review_control enable row level security;
alter table public.year_review_reports enable row level security;
alter table public.year_review_actions enable row level security;
alter table public.year_review_emails enable row level security;
revoke all on table public.year_review_control, public.year_review_reports, public.year_review_actions,
  public.year_review_emails
  from public, anon, authenticated;
grant select, insert, update, delete
  on table public.year_review_control, public.year_review_reports, public.year_review_actions,
  public.year_review_emails
  to service_role;

-- ---------------------------------------------------------------------------
-- The figures of one year
-- ---------------------------------------------------------------------------

-- Changes with what the user may see: when they join or leave a Space, when
-- another member does, when a Space becomes private or shared, and when someone
-- hides an expense of that year or a planned payment, or shows it again.
create or replace function public.year_review_places_key_v1(p_user_id uuid, p_year integer)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select md5(coalesce(string_agg(
    space.id::text || ':' || space.is_portfolio::text || ':' || (
      select coalesce(string_agg(other.user_id::text, ',' order by other.user_id), '')
      from public.household_members other where other.household_id = space.id
    ) || ':' || (
      select coalesce(string_agg(hidden.id::text || coalesce(hidden.privacy_scope::text, ''), ',' order by hidden.id), '')
      from public.expenses hidden
      where hidden.household_id = space.id
        and (coalesce(hidden.is_recurring, false)
          or hidden.date between make_date(p_year, 1, 1) and make_date(p_year, 12, 31))
        and hidden.deleted_at is null
        and hidden.user_id is distinct from p_user_id
        and coalesce(hidden.privacy_scope::text, '') <> 'full'
    ), ';' order by space.id), ''))
  from public.household_members member
  join public.households space on space.id = member.household_id
  where member.user_id = p_user_id;
$$;

-- Amounts are integer cents in the currency they were recorded in. `month` is
-- 0 for January. The digest covers `data` and `not_paid`: what changes by itself
-- (today, exchange rates, names, today's Pocket limits) is outside it.
create or replace function public.year_review_facts_v1(
  p_user_id uuid,
  p_year integer,
  p_now timestamptz default now()
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_timezone text := public.user_preferred_timezone_v1(p_user_id);
  v_first date := make_date(p_year, 1, 1);
  v_last date := make_date(p_year, 12, 31);
  v_today date := public.user_wall_time_v1(v_timezone, p_now)::date;
  -- The last day that counts.
  v_through date := least(v_last, v_today);
  v_profile record;
  v_joined_on date;
  v_reset_at timestamptz;
  v_currency text;
  v_contact_ids uuid[];
  v_places jsonb;
  v_places_key text;
  v_months jsonb;
  v_categories jsonb;
  v_largest jsonb;
  v_entry_days jsonb;
  v_currencies text[];
  v_open jsonb;
  v_pockets jsonb;
  v_pairs jsonb;
  v_now_pockets jsonb;
  v_pocket_month date;
  v_bank_gap_from date;
  v_done jsonb;
  v_rates jsonb;
  v_not_paid jsonb;
  v_data jsonb;
begin
  if p_user_id is null or p_year is null then
    raise exception 'YEAR_REVIEW_INVALID_INPUT' using errcode = '22023';
  end if;

  select public.user_wall_time_v1(v_timezone, app_user.created_at)::date, app_user.financial_data_reset_at
  into v_joined_on, v_reset_at
  from public.users app_user where app_user.id = p_user_id;
  if not found then
    raise exception 'YEAR_REVIEW_USER_NOT_FOUND' using errcode = 'P0002';
  end if;

  select contact.preferred_currency, contact.preferred_language into v_profile
  from public.user_contacts contact
  where contact.user_id = p_user_id
  order by contact.updated_at desc nulls last, contact.created_at desc nulls last, contact.id desc
  limit 1;
  v_currency := upper(nullif(btrim(v_profile.preferred_currency), ''));

  select coalesce(array_agg(contact.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts contact where contact.user_id = p_user_id;

  v_places_key := public.year_review_places_key_v1(p_user_id, p_year);

  -- Spaces the user is in today. Those they left are not part of the report.
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', space.id,
      'kind', case when space.is_portfolio then 'private' else 'shared' end,
      'name', left(btrim(space.name), 80),
      'currency', upper(space.currency),
      'joined_on', case when space.owner_id = p_user_id then null
        else public.user_wall_time_v1(v_timezone, member.joined_at)::date end,
      -- The report is often made in January. A Space from then is not part of it.
      'began_on', public.user_wall_time_v1(v_timezone,
        case when space.owner_id = p_user_id then space.created_at else member.joined_at end)::date,
      -- Everyone else, in the order they joined. Null: they have no name.
      'others', (
        select coalesce(jsonb_agg(left(nullif(btrim(person.full_name), ''), 80)
          order by other.joined_at nulls last, other.created_at, other.id), '[]'::jsonb)
        from public.household_members other
        left join public.users person on person.id = other.user_id
        where other.household_id = space.id and other.user_id <> p_user_id
      )
    ) order by member.joined_at nulls first, space.created_at, space.id), '[]'::jsonb)
  into v_places
  from public.household_members member
  join public.households space on space.id = member.household_id
  where member.user_id = p_user_id;

  with spaces as (
    select (place.value ->> 'id')::uuid as id,
      place.value ->> 'kind' as kind,
      (place.value ->> 'joined_on')::date as joined_on
    from jsonb_array_elements(v_places) place
  ),
  rows_of_year as (
    select null::uuid as space_id, 'personal'::text as kind, e as entry, true as is_mine,
      null::uuid as split_group_id, null::bigint as line_cents
    from public.expenses e
    where e.user_id = p_user_id and e.household_id is null
      and e.date between v_first and v_through
      and e.deleted_at is null and coalesce(e.is_recurring, false) = false
    union all
    -- From a chat before the account was linked.
    select null::uuid, 'personal', e, true, null::uuid, null::bigint
    from public.expenses e
    where e.user_id is null and e.contact_id = any(v_contact_ids) and e.household_id is null
      and e.date between v_first and v_through
      and e.deleted_at is null and coalesce(e.is_recurring, false) = false
    union all
    select space.id, space.kind, e, coalesce(e.user_id = p_user_id, false),
      split_group.id, split_line.amount_cents
    from spaces space
    join public.expenses e on e.household_id = space.id
    left join public.expense_split_groups split_group
      on split_group.expense_id = e.id and split_group.is_recurring_template is false
    left join public.expense_split_lines split_line
      on split_line.split_group_id = split_group.id and split_line.user_id = p_user_id
    where e.date between v_first and v_through
      and e.deleted_at is null and coalesce(e.is_recurring, false) = false
      -- From before the user joined: only what they have a part in.
      and (e.user_id = p_user_id or split_line.id is not null
        or space.joined_on is null or e.date >= space.joined_on)
  ),
  entries as materialized (
    select
      r.space_id,
      r.kind,
      (r.entry).id as id,
      (r.entry).date as date,
      extract(month from (r.entry).date)::integer - 1 as month,
      upper(coalesce((r.entry).currency, '')) as currency,
      r.is_mine,
      visible.is_visible,
      r.split_group_id is not null as is_split,
      case when visible.is_visible
        then lower(coalesce(nullif(btrim((r.entry).category), ''), 'uncategorized'))
        else 'uncategorized' end as category,
      case
        when r.split_group_id is not null then abs(coalesce(r.line_cents, 0))
        when r.is_mine or r.kind = 'private' then (r.entry).amount_cents
        else 0
      end::bigint * (r.entry).analytics_spending_multiplier as own_cents,
      case when visible.is_visible then (r.entry).amount_cents else 0 end::bigint
        * (r.entry).analytics_spending_multiplier as whole_cents,
      case when (r.entry).analytics_counts_toward_income and (r.is_mine or r.kind = 'private')
        then abs((r.entry).amount_cents) else 0 end::bigint as income_cents,
      -- A bank payment that waits for the user's answer counts as nothing yet.
      case when (r.entry).classification_review_state = 'needs_review'
          and (r.entry).analytics_spending_multiplier = 0
          and not (r.entry).analytics_counts_toward_income and r.is_mine
        then abs((r.entry).amount_cents) else 0 end::bigint as waiting_cents,
      left(coalesce(nullif(btrim((r.entry).merchant), ''), nullif(btrim((r.entry).raw_text), '')), 80) as title,
      lower(coalesce(nullif(btrim((r.entry).merchant), ''), nullif(btrim((r.entry).raw_text), ''))) as title_key,
      (r.entry).merchant_id as merchant_id,
      (r.entry).parent_recurring_id is not null as is_repeated
    from rows_of_year r
    cross join lateral (
      select r.is_mine or coalesce((r.entry).privacy_scope::text, '') = 'full' as is_visible
    ) visible
    -- What another member keeps private is not in the report at all. What they
    -- share as balances only counts as the user's part, without its category.
    where r.is_mine or coalesce((r.entry).privacy_scope::text, '') in ('full', 'balances_only')
  ),
  by_month as (
    select space_id, month, currency,
      sum(own_cents)::bigint as own,
      sum(whole_cents)::bigint as whole,
      sum(income_cents)::bigint as income,
      sum(waiting_cents)::bigint as waiting,
      count(*) filter (where whole_cents <> 0)::integer as expenses,
      count(*) filter (where is_split and whole_cents <> 0)::integer as split,
      count(*) filter (where not is_split and whole_cents <> 0 and not is_mine)::integer as unsplit_by_others,
      count(*) filter (where own_cents <> 0 or income_cents <> 0)::integer as own_entries
    from entries
    where is_visible or own_cents <> 0
    group by space_id, month, currency
  ),
  by_category as (
    select space_id, category, month, currency,
      sum(own_cents)::bigint as own,
      sum(whole_cents)::bigint as whole,
      count(*) filter (where own_cents <> 0)::integer as own_expenses
    from entries
    where own_cents <> 0 or whole_cents <> 0
    group by space_id, category, month, currency
  ),
  -- Candidates for "one-off": single Personal purchases, not a planned payment.
  -- What was bought twice this year is out before the largest are taken, or one
  -- monthly bill would fill every place.
  purchases as (
    select *,
      count(*) over (partition by title_key) as same_title,
      count(merchant_id) over (partition by merchant_id) as same_merchant
    from entries
    where space_id is null and own_cents > 0 and not is_repeated and title_key is not null
  ),
  largest as (
    select *, row_number() over (partition by currency order by own_cents desc, date, id) as place
    from purchases
    where same_title = 1 and same_merchant <= 1
  ),
  one_offs as (
    select l.month, l.date, l.currency, l.own_cents, l.title, l.category, seen.again, seen.refunds
    from largest l
    cross join lateral (
      select
        count(*) filter (where other.analytics_spending_multiplier > 0)::integer as again,
        count(*) filter (where other.analytics_spending_multiplier < 0)::integer as refunds
      from public.expenses other
      where other.user_id = p_user_id
        and other.household_id is null
        and other.deleted_at is null
        and coalesce(other.is_recurring, false) = false
        and other.id <> l.id
        -- Until the end of the year: what is bought later must not change it.
        and other.date between l.date - 365 and v_through
        and (
          other.merchant_id = l.merchant_id
          or lower(coalesce(nullif(btrim(other.merchant), ''), nullif(btrim(other.raw_text), ''))) = l.title_key
        )
    ) seen
    where l.place <= 12
  )
  select
    (select coalesce(jsonb_agg(jsonb_build_object(
        'place', space_id, 'month', month, 'currency', currency, 'own', own, 'whole', whole,
        'income', income, 'waiting', waiting, 'expenses', expenses, 'split', split,
        'unsplit_by_others', unsplit_by_others, 'own_entries', own_entries
      ) order by space_id nulls first, month, currency), '[]'::jsonb) from by_month),
    (select coalesce(jsonb_agg(jsonb_build_object(
        'place', space_id, 'category', category, 'month', month, 'currency', currency,
        'own', own, 'whole', whole, 'expenses', own_expenses
      ) order by space_id nulls first, category, month, currency), '[]'::jsonb) from by_category),
    (select coalesce(jsonb_agg(jsonb_build_object(
        'month', month, 'date', date, 'currency', currency, 'cents', own_cents, 'title', title,
        'category', category, 'again', again, 'refunds', refunds
      ) order by currency, own_cents desc, date, title), '[]'::jsonb) from one_offs),
    (select coalesce(jsonb_agg(day order by day), '[]'::jsonb) from (
      select distinct extract(doy from date)::integer as day from entries where is_mine
    ) days),
    (select array_agg(distinct currency) from entries where currency <> '')
  into v_months, v_categories, v_largest, v_entry_days, v_currencies;

  -- Without a preferred currency: the one most entries have.
  if v_currency is null or v_currency !~ '^[A-Z]{3}$' then
    select month_row.value ->> 'currency' into v_currency
    from jsonb_array_elements(v_months) month_row
    where month_row.value ->> 'currency' ~ '^[A-Z]{3}$'
    group by 1
    order by sum((month_row.value ->> 'own_entries')::integer) desc, 1
    limit 1;
    v_currency := coalesce(v_currency, 'USD');
  end if;

  -- Hidden rows of others: "everyone together" would then be wrong. The report
  -- learns only that such a total cannot be given, not why.
  select coalesce(jsonb_agg(
      case when place.value ->> 'kind' = 'shared' then place.value || jsonb_build_object(
        'whole_is_known', not exists (
          select 1 from public.expenses e
          where e.household_id = (place.value ->> 'id')::uuid
            and e.date between v_first and v_through
            and e.deleted_at is null and coalesce(e.is_recurring, false) = false
            and e.user_id is distinct from p_user_id
            and coalesce(e.privacy_scope::text, '') <> 'full'
            and e.analytics_spending_multiplier <> 0
        ))
      else place.value end order by place.ordinality), '[]'::jsonb)
  into v_places
  from jsonb_array_elements(v_places) with ordinality place;

  -- Planned payments nobody confirmed. One row per series and set of terms.
  with scopes as (
    select null::uuid as space_id, 'personal'::text as scope
    union all
    select (place.value ->> 'id')::uuid,
      case when place.value ->> 'kind' = 'private' then 'portfolio' else 'household' end
    from jsonb_array_elements(v_places) place
  ),
  slots as (
    select scope.space_id, slot.recurring_id, slot.date, slot.amount_cents, upper(slot.currency) as currency,
      slot.type, lower(coalesce(nullif(btrim(slot.category), ''), 'uncategorized')) as category,
      left(coalesce(nullif(btrim(series.merchant), ''), nullif(btrim(slot.raw_text), '')), 80) as title,
      -- Not when the schedule was moved since: the day is in the past, but not
      -- in the plan any more. Then the month stays open and nobody is asked.
      public.recurring_occurrence_is_scheduled_v1(series.recurrence_rule, slot.date) as can_confirm
    from scopes scope
    cross join lateral public.get_projected_scoped_recurring_expenses_v1(
      p_user_id, scope.scope, scope.space_id, null, v_first, v_through
    ) slot
    join public.expenses series on series.id = slot.recurring_id
    where slot.user_id = p_user_id or coalesce(series.privacy_scope::text, '') = 'full'
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'place', series.space_id, 'id', series.recurring_id, 'title', series.title,
      'category', series.category, 'type', series.type, 'currency', series.currency,
      'cents', series.amount_cents, 'dates', series.dates, 'can_confirm', series.can_confirm
    ) order by series.space_id nulls first, series.amount_cents * jsonb_array_length(series.dates) desc,
      series.recurring_id, series.amount_cents, series.can_confirm), '[]'::jsonb)
  into v_open
  from (
    select space_id, recurring_id, title, category, type, currency, amount_cents, can_confirm,
      jsonb_agg(date order by date) as dates
    from slots
    where amount_cents > 0
    group by space_id, recurring_id, title, category, type, currency, amount_cents, can_confirm
  ) series;

  -- Pockets and how each month went. A month without a stored limit is missing
  -- here: nobody set one.
  with scopes as (
    select null::uuid as space_id, 'personal'::text as scope
    union all
    select (place.value ->> 'id')::uuid,
      case when place.value ->> 'kind' = 'private' then 'portfolio' else 'household' end
    from jsonb_array_elements(v_places) place
  ),
  lineages as (
    select distinct on (scope.space_id, envelope.rollover_group_id, upper(envelope.currency))
      scope.space_id, scope.scope, envelope.rollover_group_id as lineage_id,
      upper(envelope.currency) as currency, btrim(envelope.name) as name, envelope.id as envelope_id
    from scopes scope
    join public.budgets budget on (
      (scope.scope = 'personal' and budget.household_id is null and budget.user_id = p_user_id)
      or (scope.scope = 'portfolio' and budget.household_id = scope.space_id and budget.user_id = p_user_id)
      or (scope.scope = 'household' and budget.household_id = scope.space_id)
    )
    join public.budget_envelopes envelope on envelope.budget_id = budget.id
      and upper(envelope.currency) = upper(budget.currency)
    where budget.period_month between v_first and v_last
    order by scope.space_id, envelope.rollover_group_id, upper(envelope.currency), budget.period_month desc, envelope.id
  ),
  with_months as (
    select lineage.*, months.value as months
    from (select * from lineages order by space_id nulls first, name, lineage_id, currency limit 80) lineage
    cross join lateral (
      select jsonb_agg(jsonb_build_object(
          'month', extract(month from cycle.budget_month)::integer - 1,
          'from', cycle.cycle_start,
          'until', public.next_financial_cycle_start(cycle.cycle_start, public.user_financial_month_start_day(p_user_id)) - 1,
          'base', (cycle.details ->> 'base_budget_cents')::bigint,
          'available', (cycle.details ->> 'available_budget_cents')::bigint,
          'spent', (cycle.details ->> 'spent_cents')::bigint,
          'is_known', coalesce((cycle.details ->> 'fx_missing_count')::integer, 0) = 0
        ) order by cycle.budget_month) as value
      from public.get_pocket_rollover_cycles_v2(
        p_user_id, lineage.scope, lineage.space_id, lineage.currency, null, lineage.lineage_id, v_last
      ) cycle
      where cycle.budget_month between v_first and v_last
    ) months
    where months.value is not null
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'place', pocket.space_id, 'id', pocket.lineage_id, 'name', left(pocket.name, 80),
      'currency', pocket.currency, 'months', pocket.months,
      'categories', (
        select coalesce(jsonb_agg(link.category order by link.category), '[]'::jsonb)
        from (
          select distinct lower(btrim(l.category)) as category
          from public.envelope_category_links l where l.envelope_id = pocket.envelope_id
        ) link
      )
    ) order by pocket.space_id nulls first, pocket.name, pocket.lineage_id, pocket.currency), '[]'::jsonb)
  into v_pockets
  from with_months pocket;

  -- Personal Pockets as they are today, for "raise it" and "first Pocket".
  v_pocket_month := public.pocket_current_anchor_month_v1(p_user_id);
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', envelope.rollover_group_id, 'currency', upper(envelope.currency), 'name', left(btrim(envelope.name), 80),
      'base', coalesce(allocation.amount_cents, envelope.budget_amount_cents, 0)
    ) order by upper(envelope.currency), envelope.name, envelope.id), '[]'::jsonb)
  into v_now_pockets
  from (
    select distinct on (upper(budget.currency)) budget.id, budget.period_month
    from public.budgets budget
    where budget.user_id = p_user_id and budget.household_id is null
      and budget.period_month < v_pocket_month + interval '1 month'
    order by upper(budget.currency), budget.period_month desc, budget.updated_at desc, budget.id
  ) latest
  join public.budget_envelopes envelope on envelope.budget_id = latest.id
  left join public.envelope_allocations allocation
    on allocation.envelope_id = envelope.id and allocation.period_month = latest.period_month;

  -- What the user and each other person paid for one another. Same rules as
  -- households_get_pairwise_settlement_balances_v2, with the day of each part.
  with spaces as (
    select (place.value ->> 'id')::uuid as id, place.value ->> 'currency' as currency
    from jsonb_array_elements(v_places) place
    where place.value ->> 'kind' = 'shared'
  ),
  parts as (
    select split_group.household_id as space_id, split_group.payer_user_id as other_id,
      upper(split_group.currency) as currency, e.date as day, 'for_you' as kind,
      abs(coalesce(split_line.amount_cents, 0))::bigint as cents, coalesce(split_line.is_settled, false) as is_closed
    from spaces space
    join public.expense_split_groups split_group on split_group.household_id = space.id
      and split_group.is_recurring_template is false and split_group.payer_user_id <> p_user_id
    join public.expense_split_lines split_line
      on split_line.split_group_id = split_group.id and split_line.user_id = p_user_id
    join public.expenses e on e.id = split_group.expense_id and e.deleted_at is null and e.type <> 'income'
    union all
    select split_group.household_id, split_line.user_id,
      upper(split_group.currency), e.date, 'for_other',
      abs(coalesce(split_line.amount_cents, 0))::bigint, coalesce(split_line.is_settled, false)
    from spaces space
    join public.expense_split_groups split_group on split_group.household_id = space.id
      and split_group.is_recurring_template is false and split_group.payer_user_id = p_user_id
    join public.expense_split_lines split_line
      on split_line.split_group_id = split_group.id and split_line.user_id <> p_user_id
    join public.expenses e on e.id = split_group.expense_id and e.deleted_at is null and e.type <> 'income'
    union all
    -- The payer of a settlement is the one who is paid back.
    select event.household_id, event.payer_user_id, upper(event.currency),
      public.user_wall_time_v1(v_timezone, event.created_at)::date, 'you_paid_back',
      abs(event.amount_cents)::bigint, false
    from spaces space
    join public.household_settlement_events event on event.household_id = space.id
      and event.participant_user_id = p_user_id
    union all
    select event.household_id, event.participant_user_id, upper(event.currency),
      public.user_wall_time_v1(v_timezone, event.created_at)::date, 'other_paid_back',
      abs(event.amount_cents)::bigint, false
    from spaces space
    join public.household_settlement_events event on event.household_id = space.id
      and event.payer_user_id = p_user_id
  ),
  pairs as (
    select part.space_id, part.other_id, part.currency,
      sum(cents) filter (where kind = 'for_other' and not is_closed and day between v_first and v_last) as for_other,
      sum(cents) filter (where kind = 'for_you' and not is_closed and day between v_first and v_last) as for_you,
      sum(cents) filter (where kind = 'other_paid_back' and day between v_first and v_last) as other_paid_back,
      sum(cents) filter (where kind = 'you_paid_back' and day between v_first and v_last) as you_paid_back,
      -- What was open when the year began. Positive: the other person owed the user.
      sum(case when day >= v_first or is_closed then 0
        when kind in ('for_other', 'you_paid_back') then cents else -cents end) as opening,
      -- Parts closed before settlements were recorded: this year alone does not
      -- explain the balance.
      bool_or(is_closed and cents > 0 and day between v_first and v_last) as has_closed_parts
    from parts part
    where part.other_id is not null
    group by part.space_id, part.other_id, part.currency
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'place', pair.space_id, 'currency', pair.currency,
      'name', left(nullif(btrim(person.full_name), ''), 80),
      'is_member', exists (
        select 1 from public.household_members m
        where m.household_id = pair.space_id and m.user_id = pair.other_id
      ),
      'for_other', coalesce(pair.for_other, 0), 'for_you', coalesce(pair.for_you, 0),
      'other_paid_back', coalesce(pair.other_paid_back, 0), 'you_paid_back', coalesce(pair.you_paid_back, 0),
      'opening', coalesce(pair.opening, 0),
      'is_explained', not coalesce(pair.has_closed_parts, false)
        -- A shared income that a settlement closed is part of the balance too.
        and not exists (
          select 1 from public.household_settlement_settled_income settled
          where settled.household_id = pair.space_id
            and p_user_id in (settled.payer_user_id, settled.participant_user_id)
        )
        -- A split that was never finished: the app gives no balance either.
        and not exists (
          select 1
          from public.expense_split_groups split_group
          join public.expenses e on e.id = split_group.expense_id and e.deleted_at is null
          where split_group.household_id = pair.space_id
            and split_group.is_recurring_template is false
            and not exists (
              select 1 from public.household_settlement_finalized_split_groups finalized
              where finalized.split_group_id = split_group.id
            )
        )
    ) order by pair.space_id, person.full_name nulls last, pair.other_id, pair.currency), '[]'::jsonb)
  into v_pairs
  from pairs pair
  left join public.users person on person.id = pair.other_id;

  -- A bank that stopped sending: its payments are missing from that day on.
  select min(public.user_wall_time_v1(v_timezone, connection.last_successful_sync_at)::date)
  into v_bank_gap_from
  from public.bank_connections connection
  where connection.user_id = p_user_id
    and connection.removed_at is null
    and connection.status in ('error', 'needs_reauth')
    and connection.last_successful_sync_at < p_now - interval '7 days';

  -- What the user did in this review with one tap and has not taken back. The
  -- story keeps showing it, with its Undo.
  select jsonb_build_object(
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object(
          'place', series.space_id, 'id', series.recurring_id, 'title', series.title,
          'category', series.category, 'type', series.type, 'currency', series.currency,
          'cents', series.cents, 'dates', series.dates, 'can_confirm', true
        ) order by series.cents * jsonb_array_length(series.dates) desc, series.recurring_id, series.cents)
      from (
        select template.household_id as space_id, template.id as recurring_id,
          left(coalesce(nullif(btrim(template.merchant), ''), nullif(btrim(template.raw_text), '')), 80) as title,
          lower(coalesce(nullif(btrim(template.category), ''), 'uncategorized')) as category,
          template.type::text as type, upper(template.currency) as currency,
          (payment.value ->> 'cents')::bigint as cents,
          jsonb_agg(payment.value ->> 'dueOn' order by payment.value ->> 'dueOn') as dates
        from public.year_review_actions action
        cross join lateral jsonb_array_elements(action.undo -> 'payments') payment
        join public.expenses template on template.id = (payment.value ->> 'recurringId')::uuid
        where action.user_id = p_user_id and action.year = p_year
          and action.kind = 'confirm_payments' and action.undone_at is null
        group by template.id, (payment.value ->> 'cents')::bigint
      ) series
    ), '[]'::jsonb),
    'raised', (
      select jsonb_build_object('id', action.undo ->> 'lineageId', 'currency', action.undo ->> 'currency',
        'before', (action.undo ->> 'beforeCents')::bigint, 'after', (action.undo ->> 'afterCents')::bigint)
      from public.year_review_actions action
      where action.user_id = p_user_id and action.year = p_year
        and action.kind = 'raise_pocket' and action.undone_at is null
    ),
    'created', (
      select jsonb_build_object('id', action.undo ->> 'lineageId', 'currency', action.undo ->> 'currency')
      from public.year_review_actions action
      where action.user_id = p_user_id and action.year = p_year
        and action.kind = 'create_pocket' and action.undone_at is null
    )
  ) into v_done;

  -- One rate per currency for the whole report: 31 December, or the last one
  -- before it. Null: no rate is stored for that currency.
  select coalesce(jsonb_object_agg(used.currency, (
      select case when quote.status = 'missing' then null else jsonb_build_object(
        'rate', quote.rate_numerator / quote.rate_denominator, 'on', quote.rate_date) end
      from public.pocket_fx_quote_v1(used.currency, v_currency, v_through) quote
    )), '{}'::jsonb)
  into v_rates
  from (
    select distinct currency from (
      select unnest(v_currencies) as currency
      union all select place.value ->> 'currency' from jsonb_array_elements(v_places) place
      union all select series.value ->> 'currency' from jsonb_array_elements(v_open) series
      union all select pocket.value ->> 'currency' from jsonb_array_elements(v_pockets) pocket
      union all select 'USD'
    ) every
    where currency ~ '^[A-Z]{3}$'
  ) used;

  -- Read together with the figures, so that a report never has an older answer
  -- than its digest.
  v_not_paid := coalesce((
    select stored.not_paid from public.year_review_reports stored
    where stored.user_id = p_user_id and stored.year = p_year
  ), '{}'::jsonb);

  v_data := jsonb_build_object(
    'months', v_months,
    'categories', v_categories,
    'largest', v_largest,
    'entry_days', v_entry_days,
    'open', v_open,
    'pockets', v_pockets,
    'pairs', v_pairs
  );

  return jsonb_build_object(
    'version', 1,
    'year', p_year,
    'today', v_today,
    'joined_on', v_joined_on,
    'currency', v_currency,
    'language', nullif(btrim(v_profile.preferred_language), ''),
    'month_start_day', public.user_financial_month_start_day(p_user_id),
    -- Shown as the user wrote them, never as a built-in category that sounds
    -- the same.
    'own_categories', (
      select coalesce(jsonb_agg(distinct lower(btrim(own.name))), '[]'::jsonb)
      from public.user_transaction_categories own where own.user_id = p_user_id
    ),
    'places', v_places,
    'places_key', v_places_key,
    'reset_at', v_reset_at,
    'rates', v_rates,
    'now', jsonb_build_object('pockets', v_now_pockets, 'bank_gap_from', v_bank_gap_from),
    'done', v_done,
    'not_paid', v_not_paid,
    'read_at', now(),
    'digest', md5(v_data::text || v_not_paid::text),
    'data', v_data
  );
end;
$$;
comment on function public.year_review_facts_v1(uuid, integer, timestamptz) is
  'The figures of one user''s calendar year, over Personal and every Space they are in. Service role only.';

-- ---------------------------------------------------------------------------
-- Who may see a report
-- ---------------------------------------------------------------------------

-- 0-99, the same for a user all year: raising a percentage only adds users. One
-- number for the report and the email, so the emails go to those who already
-- see their report.
create or replace function public.year_review_bucket_v1(p_user_id uuid, p_year integer)
returns integer
language sql
immutable
set search_path = ''
as $$
  select ((('x' || substr(md5(p_year::text || ':' || p_user_id::text), 1, 7))::bit(28)::integer) % 100);
$$;

-- Test users see it at any time. Everyone else once the year is over where they
-- are, reports are switched on and the rollout has reached them.
create or replace function public.year_review_is_visible_v1(
  p_user_id uuid, p_year integer, p_now timestamptz default now()
) returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.year_review_control control
    where control.year = p_year
      and (
        p_user_id = any(control.test_user_ids)
        or (
          control.reports_enabled
          and public.year_review_bucket_v1(p_user_id, p_year) < control.visible_percent
          and public.user_wall_time_v1(public.user_preferred_timezone_v1(p_user_id), p_now)::date
            > make_date(p_year, 12, 31)
        )
      )
  );
$$;

-- Keeps the report made from these figures, for the yearly run only while its
-- claim holds. Not if there is one from newer figures: a slow request must not
-- bring back what the user has answered since. And not if the user has reset
-- their data since the figures were read: the lock makes a reset at the same
-- moment come either before, and then nothing is kept, or after, and then it
-- removes this too. Nor for someone whose test was switched off meanwhile.
create or replace function public.year_review_keep_v1(
  p_user_id uuid, p_year integer, p_report jsonb, p_digest text, p_places_key text, p_reset_at timestamptz,
  p_read_at timestamptz, p_claim_token uuid default null
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform 1 from public.users app_user
  where app_user.id = p_user_id and app_user.financial_data_reset_at is not distinct from p_reset_at
  for share;
  if not found then return; end if;

  insert into public.year_review_reports as stored
    (user_id, year, status, report, source_digest, places_key, built_at)
  select p_user_id, p_year, case when jsonb_typeof(p_report) = 'object' then 'ready' else 'empty' end,
    p_report, p_digest, p_places_key, p_read_at
  where case when p_claim_token is null
    then public.year_review_is_visible_v1(p_user_id, p_year)
    else exists (
      select 1 from public.year_review_reports claimed
      where claimed.user_id = p_user_id and claimed.year = p_year
        and claimed.status = 'building' and claimed.claim_token = p_claim_token
    ) end
  on conflict (user_id, year) do update set
    status = excluded.status, report = excluded.report, source_digest = excluded.source_digest,
    places_key = excluded.places_key, built_at = excluded.built_at,
    claim_token = null, claimed_at = null, last_error = null, updated_at = now()
  where (p_claim_token is null or stored.claim_token = p_claim_token)
    and (stored.built_at is null or stored.built_at <= excluded.built_at);
end;
$$;

-- What the Home card and the Insights entry need, without any figure. Null when
-- there is nothing to show. The caller is the signed-in user.
create or replace function public.year_review_status_v1()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_found record;
  v_today date;
begin
  if v_user_id is null then
    raise exception 'YEAR_REVIEW_UNAUTHORIZED' using errcode = '42501';
  end if;
  select stored.year, stored.first_opened_at, stored.completed_at, stored.dismissed_at into v_found
  from public.year_review_reports stored
  where stored.user_id = v_user_id
    and stored.status = 'ready'
    and public.year_review_is_visible_v1(v_user_id, stored.year)
  order by stored.year desc
  limit 1;
  if not found then return null; end if;
  v_today := public.user_wall_time_v1(public.user_preferred_timezone_v1(v_user_id), now())::date;
  return jsonb_build_object(
    'year', v_found.year,
    'isOpened', v_found.first_opened_at is not null,
    'isCompleted', v_found.completed_at is not null,
    -- Prominent on Home until the end of January, or until it is put away.
    'isOnHome', v_found.dismissed_at is null and v_today <= make_date(v_found.year + 1, 1, 31)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- One-tap actions
-- ---------------------------------------------------------------------------

-- Runs a Pocket save as the user it belongs to. save_pockets_month_v1 checks
-- auth.uid(); the caller's claims are put back afterwards, and an error rolls
-- them back with everything else.
create or replace function public.year_review_save_pocket_v1(
  p_user_id uuid, p_period_month date, p_currency text, p_mutation_id text, p_snapshot jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_claims text := current_setting('request.jwt.claims', true);
  v_sub text := current_setting('request.jwt.claim.sub', true);
  v_revision bigint;
  v_result jsonb;
begin
  perform set_config('request.jwt.claim.sub', p_user_id::text, true);
  perform set_config('request.jwt.claims',
    jsonb_build_object('sub', p_user_id, 'role', 'authenticated')::text, true);
  select revisions.revision into v_revision
  from public.pocket_month_revisions revisions
  where revisions.scope_kind = 'personal' and revisions.scope_id = p_user_id
    and revisions.currency = p_currency and revisions.period_month = p_period_month;
  v_result := public.save_pockets_month_v1(
    p_user_id, 'personal', null, p_period_month, p_currency, coalesce(v_revision, 0), p_mutation_id, p_snapshot
  );
  perform set_config('request.jwt.claim.sub', coalesce(v_sub, ''), true);
  perform set_config('request.jwt.claims', coalesce(v_claims, ''), true);
  if coalesce((v_result ->> 'success')::boolean, false) is not true then
    -- Not a serialization error code: PostgREST would repeat the call by itself.
    raise exception 'YEAR_REVIEW_CHANGED' using errcode = 'P0001';
  end if;
  return v_result;
end;
$$;

-- The month's Pocket with its limit, locked. No row: it is not there any more.
create or replace function public.year_review_current_pocket_v1(
  p_user_id uuid, p_lineage_id uuid, p_currency text
) returns table (budget_id uuid, period_month date, envelope_id uuid, name text, base_cents bigint, total_cents bigint)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_month date := public.pocket_current_anchor_month_v1(p_user_id);
begin
  -- Pockets carry on from the last month when they are read, as in the apps.
  perform public.ensure_pocket_months_safe_v1(p_user_id, 'personal', null, v_month);
  return query
    select budget.id, v_month, envelope.id, envelope.name,
      coalesce(allocation.amount_cents, envelope.budget_amount_cents, 0)::bigint, budget.total_budget_cents
    from public.budgets budget
    join public.budget_envelopes envelope on envelope.budget_id = budget.id
    left join public.envelope_allocations allocation
      on allocation.envelope_id = envelope.id and allocation.period_month = budget.period_month
    where budget.user_id = p_user_id and budget.household_id is null
      and upper(budget.currency) = p_currency
      and date_trunc('month', budget.period_month)::date = v_month
      and envelope.rollover_group_id = p_lineage_id
    order by budget.period_month
    limit 1;
end;
$$;

-- Raises a Personal Pocket from this month on. The other Pockets keep their
-- limits; the month's budget grows only as far as they would not fit any more.
create or replace function public.year_review_raise_pocket_v1(
  p_user_id uuid, p_year integer, p_lineage_id uuid, p_currency text, p_limit_cents bigint
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_currency text := upper(btrim(coalesce(p_currency, '')));
  v_open public.year_review_actions%rowtype;
  v_pocket record;
  v_others_cents bigint;
  v_total_cents bigint;
  v_action_id uuid := gen_random_uuid();
begin
  if p_user_id is null or p_lineage_id is null or coalesce(p_limit_cents, 0) <= 0 or v_currency !~ '^[A-Z]{3}$' then
    raise exception 'YEAR_REVIEW_INVALID_INPUT' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('year-review:' || p_user_id::text, 0));
  select * into v_open from public.year_review_actions action
  where action.user_id = p_user_id and action.year = p_year
    and action.kind = 'raise_pocket' and action.undone_at is null;
  if found then
    return jsonb_build_object('actionId', v_open.id, 'isRepeat', true,
      'limitCents', (v_open.undo ->> 'afterCents')::bigint,
      'totalCents', (v_open.undo ->> 'totalAfterCents')::bigint,
      'isTotalRaised', (v_open.undo ->> 'totalAfterCents')::bigint > (v_open.undo ->> 'totalBeforeCents')::bigint);
  end if;

  select * into v_pocket from public.year_review_current_pocket_v1(p_user_id, p_lineage_id, v_currency);
  if not found then raise exception 'YEAR_REVIEW_POCKET_GONE' using errcode = 'P0002'; end if;
  -- Raised in the meantime: nothing to do, and never lower it.
  if v_pocket.base_cents >= p_limit_cents then
    raise exception 'YEAR_REVIEW_ALREADY_HIGHER' using errcode = 'P0001';
  end if;

  select coalesce(sum(coalesce(allocation.amount_cents, envelope.budget_amount_cents, 0)), 0)::bigint
  into v_others_cents
  from public.budget_envelopes envelope
  left join public.envelope_allocations allocation on allocation.envelope_id = envelope.id
    and date_trunc('month', allocation.period_month)::date = v_pocket.period_month
  where envelope.budget_id = v_pocket.budget_id and envelope.id <> v_pocket.envelope_id;
  v_total_cents := greatest(v_pocket.total_cents, v_others_cents + p_limit_cents);

  perform public.year_review_save_pocket_v1(
    p_user_id, v_pocket.period_month, v_currency, 'year-review:' || v_action_id::text,
    jsonb_build_object(
      'budgetId', v_pocket.budget_id,
      'totalBudgetCents', v_total_cents,
      'pockets', jsonb_build_array(jsonb_build_object(
        'id', v_pocket.envelope_id, 'name', v_pocket.name, 'budgetAmountCents', p_limit_cents
      ))
    )
  );
  insert into public.year_review_actions (id, user_id, year, kind, undo) values (
    v_action_id, p_user_id, p_year, 'raise_pocket', jsonb_build_object(
      'lineageId', p_lineage_id, 'currency', v_currency, 'month', v_pocket.period_month,
      'beforeCents', v_pocket.base_cents, 'afterCents', p_limit_cents,
      'totalBeforeCents', v_pocket.total_cents, 'totalAfterCents', v_total_cents
    ));
  return jsonb_build_object('actionId', v_action_id, 'isRepeat', false, 'limitCents', p_limit_cents,
    'totalCents', v_total_cents, 'isTotalRaised', v_total_cents > v_pocket.total_cents);
end;
$$;

-- The first Personal Pocket, for this month and the ones after it.
create or replace function public.year_review_create_pocket_v1(
  p_user_id uuid, p_year integer, p_name text, p_categories text[], p_currency text,
  p_limit_cents bigint, p_icon text default null, p_color text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_currency text := upper(btrim(coalesce(p_currency, '')));
  v_name text := btrim(coalesce(p_name, ''));
  v_month date := public.pocket_current_anchor_month_v1(p_user_id);
  v_open public.year_review_actions%rowtype;
  v_budget record;
  v_total_cents bigint;
  v_action_id uuid := gen_random_uuid();
  v_lineage_id uuid;
begin
  if p_user_id is null or v_name = '' or char_length(v_name) > 80 or coalesce(p_limit_cents, 0) <= 0
    or v_currency !~ '^[A-Z]{3}$' or coalesce(cardinality(p_categories), 0) not between 1 and 20 then
    raise exception 'YEAR_REVIEW_INVALID_INPUT' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('year-review:' || p_user_id::text, 0));
  select * into v_open from public.year_review_actions action
  where action.user_id = p_user_id and action.year = p_year
    and action.kind = 'create_pocket' and action.undone_at is null;
  if found then
    return jsonb_build_object('actionId', v_open.id, 'isRepeat', true,
      'limitCents', (v_open.undo ->> 'afterCents')::bigint);
  end if;

  perform public.ensure_pocket_months_safe_v1(p_user_id, 'personal', null, v_month);
  if exists (
    select 1 from public.budgets budget
    join public.budget_envelopes envelope on envelope.budget_id = budget.id
    where budget.user_id = p_user_id and budget.household_id is null
      and date_trunc('month', budget.period_month)::date = v_month
  ) then
    -- Made in the meantime, on another device.
    raise exception 'YEAR_REVIEW_HAS_POCKETS' using errcode = 'P0001';
  end if;
  select budget.id, budget.total_budget_cents into v_budget
  from public.budgets budget
  where budget.user_id = p_user_id and budget.household_id is null
    and upper(budget.currency) = v_currency
    and date_trunc('month', budget.period_month)::date = v_month
  order by budget.period_month
  limit 1;
  v_total_cents := greatest(coalesce(v_budget.total_budget_cents, 0), p_limit_cents);

  perform public.year_review_save_pocket_v1(
    p_user_id, v_month, v_currency, 'year-review:' || v_action_id::text,
    jsonb_build_object(
      'budgetId', v_budget.id,
      'totalBudgetCents', v_total_cents,
      'pockets', jsonb_build_array(jsonb_build_object(
        'id', 'optimistic-' || v_action_id::text, 'name', v_name, 'budgetAmountCents', p_limit_cents,
        'categories', to_jsonb(p_categories), 'icon', p_icon, 'color', p_color
      ))
    )
  );
  select envelope.rollover_group_id into strict v_lineage_id
  from public.budgets budget
  join public.budget_envelopes envelope on envelope.budget_id = budget.id
  where budget.user_id = p_user_id and budget.household_id is null
    and upper(budget.currency) = v_currency
    and date_trunc('month', budget.period_month)::date = v_month;
  insert into public.year_review_actions (id, user_id, year, kind, undo) values (
    v_action_id, p_user_id, p_year, 'create_pocket', jsonb_build_object(
      'lineageId', v_lineage_id, 'currency', v_currency, 'month', v_month, 'afterCents', p_limit_cents,
      'totalBeforeCents', coalesce(v_budget.total_budget_cents, 0), 'totalAfterCents', v_total_cents
    ));
  return jsonb_build_object('actionId', v_action_id, 'isRepeat', false, 'limitCents', p_limit_cents);
end;
$$;

-- What a user can edit in a payment. Undo removes only what is still as the tap
-- made it.
create or replace function public.year_review_payment_digest_v1(p_expense_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select md5(jsonb_build_array(e.date, e.amount_cents, e.currency, e.type, e.category, e.merchant, e.raw_text,
    e.account_id, e.household_id, e.privacy_scope, e.split_group_id, e.attachments, e.receipt_image_url, e.breakdown)::text)
  from public.expenses e
  where e.id = p_expense_id and e.deleted_at is null;
$$;

-- Confirms planned payments of the past year, each on the day it was due, with
-- the amount planned for that day and without a wallet: the record becomes
-- complete, today's balances stay as they are. Personal and private Spaces only.
-- p_paid and p_not_paid: {"<series id>": ["2026-01-01", ...]}.
create or replace function public.year_review_confirm_payments_v1(
  p_user_id uuid, p_year integer, p_paid jsonb, p_not_paid jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_open_action public.year_review_actions%rowtype;
  v_slot record;
  v_terms public.expenses%rowtype;
  v_result jsonb;
  v_payments jsonb := '[]'::jsonb;
  v_count integer;
  v_action_id uuid := gen_random_uuid();
begin
  if p_user_id is null or jsonb_typeof(coalesce(p_paid, '{}'::jsonb)) <> 'object'
    or jsonb_typeof(coalesce(p_not_paid, '{}'::jsonb)) <> 'object' then
    raise exception 'YEAR_REVIEW_INVALID_INPUT' using errcode = '22023';
  end if;
  select count(*) into v_count
  from jsonb_each(coalesce(p_paid, '{}'::jsonb)) series
  cross join lateral jsonb_array_elements_text(series.value) day;
  -- Every payment is one more row and one more lock; a year of weekly payments
  -- of a few series fits.
  if v_count > 200 then raise exception 'YEAR_REVIEW_TOO_MANY' using errcode = '22023'; end if;

  perform pg_advisory_xact_lock(hashtextextended('year-review:' || p_user_id::text, 0));
  select * into v_open_action from public.year_review_actions action
  where action.user_id = p_user_id and action.year = p_year
    and action.kind = 'confirm_payments' and action.undone_at is null;
  if found then
    return jsonb_build_object('actionId', v_open_action.id, 'isRepeat', true,
      'count', jsonb_array_length(v_open_action.undo -> 'payments'));
  end if;

  for v_slot in
    with scopes as (
      select null::uuid as space_id, 'personal'::text as scope
      union all
      -- Never a shared Space: it would create debts between its members.
      select space.id, 'portfolio'
      from public.household_members member
      join public.households space on space.id = member.household_id and space.is_portfolio is true
      where member.user_id = p_user_id
    ),
    -- What is open at this moment. A payment confirmed, skipped or typed in by
    -- hand since the report was made is not in here, so it cannot count twice.
    still_open as (
      select slot.recurring_id, slot.date
      from scopes scope
      cross join lateral public.get_projected_scoped_recurring_expenses_v1(
        p_user_id, scope.scope, scope.space_id, null, make_date(p_year, 1, 1),
        least(make_date(p_year, 12, 31), public.recurring_user_wall_now_v1(p_user_id)::date)
      ) slot
      where slot.amount_cents > 0
    )
    select template.id as recurring_id, slot.date as due_on, template as template
    from jsonb_each(coalesce(p_paid, '{}'::jsonb)) series
    cross join lateral jsonb_array_elements_text(series.value) day
    join still_open slot on slot.recurring_id = (series.key)::uuid and slot.date = day.value::date
    join public.expenses template on template.id = slot.recurring_id and template.user_id = p_user_id
      and public.recurring_occurrence_is_scheduled_v1(template.recurrence_rule, slot.date)
    group by template.id, slot.date
    order by 1, 2
  loop
    v_terms := public.recurring_slot_terms_v1(v_slot.template, v_slot.due_on);
    v_result := public.confirm_recurring_occurrence_v1(
      p_actor_user_id => p_user_id,
      p_recurring_id => v_slot.recurring_id,
      p_scheduled_occurrence_date => v_slot.due_on,
      p_paid_date => v_slot.due_on,
      p_amount_cents => abs(v_terms.amount_cents),
      p_account_id => null,
      p_merchant => left(v_terms.merchant, 255),
      p_description => v_terms.raw_text,
      p_expected_terms => jsonb_build_object(
        'amount_cents', v_terms.amount_cents, 'currency', v_terms.currency, 'account_id', v_terms.account_id)
    );
    -- Confirmed meanwhile on another device: not ours to undo.
    if (v_result ->> 'duplicate')::boolean is true then continue; end if;
    v_payments := v_payments || jsonb_build_array(jsonb_build_object(
      'recurringId', v_slot.recurring_id, 'dueOn', v_slot.due_on, 'expenseId', v_result #>> '{transaction,id}',
      'cents', abs(v_terms.amount_cents),
      'digest', public.year_review_payment_digest_v1((v_result #>> '{transaction,id}')::uuid)));
  end loop;

  insert into public.year_review_actions (id, user_id, year, kind, undo) values (
    v_action_id, p_user_id, p_year, 'confirm_payments',
    jsonb_build_object('payments', v_payments,
      'notPaidBefore', coalesce((select stored.not_paid from public.year_review_reports stored
        where stored.user_id = p_user_id and stored.year = p_year), '{}'::jsonb)));
  update public.year_review_reports stored
  set not_paid = stored.not_paid || coalesce(p_not_paid, '{}'::jsonb), updated_at = now()
  where stored.user_id = p_user_id and stored.year = p_year;
  return jsonb_build_object('actionId', v_action_id, 'isRepeat', false,
    'count', jsonb_array_length(v_payments));
end;
$$;

-- Takes an action back. What the user has changed since then stays as it is.
create or replace function public.year_review_undo_v1(p_user_id uuid, p_action_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_action public.year_review_actions%rowtype;
  v_payment record;
  v_pocket record;
  v_total_cents bigint;
  v_kept integer := 0;
begin
  perform pg_advisory_xact_lock(hashtextextended('year-review:' || p_user_id::text, 0));
  select * into v_action from public.year_review_actions action
  where action.id = p_action_id and action.user_id = p_user_id
  for update;
  if not found then raise exception 'YEAR_REVIEW_ACTION_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_action.undone_at is not null then
    return jsonb_build_object('kind', v_action.kind, 'isRepeat', true, 'kept', 0);
  end if;

  if v_action.kind = 'confirm_payments' then
    for v_payment in
      select (payment.value ->> 'recurringId')::uuid as recurring_id,
        (payment.value ->> 'dueOn')::date as due_on, (payment.value ->> 'expenseId')::uuid as expense_id,
        payment.value ->> 'digest' as digest
      from jsonb_array_elements(v_action.undo -> 'payments') payment
      order by 1, 2
    loop
      if exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = v_payment.recurring_id
          and occurrence.scheduled_occurrence_date = v_payment.due_on
          and occurrence.status = 'confirmed'
          and occurrence.actual_transaction_id = v_payment.expense_id
          and public.year_review_payment_digest_v1(v_payment.expense_id) = v_payment.digest
      ) then
        perform public.unconfirm_recurring_occurrence_v1(p_user_id, v_payment.recurring_id, v_payment.due_on);
      else
        v_kept := v_kept + 1;
      end if;
    end loop;
    update public.year_review_reports stored
    set not_paid = coalesce(v_action.undo -> 'notPaidBefore', '{}'::jsonb), updated_at = now()
    where stored.user_id = p_user_id and stored.year = v_action.year;
  else
    select * into v_pocket from public.year_review_current_pocket_v1(
      p_user_id, (v_action.undo ->> 'lineageId')::uuid, v_action.undo ->> 'currency');
    -- Deleted, or given another limit since then: the user's own change stays.
    if not found or v_pocket.base_cents <> (v_action.undo ->> 'afterCents')::bigint then
      raise exception 'YEAR_REVIEW_CHANGED' using errcode = 'P0001';
    end if;
    v_total_cents := case when v_pocket.total_cents = (v_action.undo ->> 'totalAfterCents')::bigint
      then (v_action.undo ->> 'totalBeforeCents')::bigint else v_pocket.total_cents end;
    perform public.year_review_save_pocket_v1(
      p_user_id, v_pocket.period_month, v_action.undo ->> 'currency', 'year-review-undo:' || v_action.id::text,
      jsonb_build_object('budgetId', v_pocket.budget_id, 'totalBudgetCents', v_total_cents) ||
      case when v_action.kind = 'raise_pocket' then jsonb_build_object('pockets', jsonb_build_array(jsonb_build_object(
          'id', v_pocket.envelope_id, 'name', v_pocket.name,
          'budgetAmountCents', (v_action.undo ->> 'beforeCents')::bigint)))
        else jsonb_build_object('pockets', '[]'::jsonb,
          'deletedPocketIds', jsonb_build_array(v_pocket.envelope_id)) end
    );
  end if;

  update public.year_review_actions action set undone_at = now() where action.id = v_action.id;
  return jsonb_build_object('kind', v_action.kind, 'isRepeat', false, 'kept', v_kept);
end;
$$;

-- ---------------------------------------------------------------------------
-- A reset removes the stored figures too
-- ---------------------------------------------------------------------------

create or replace function public.year_review_forget_after_reset_v1()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.year_review_reports stored where stored.user_id = new.id;
  delete from public.year_review_actions action where action.user_id = new.id;
  return null;
end;
$$;
drop trigger if exists year_review_forget_after_reset on public.users;
create trigger year_review_forget_after_reset
  after update of financial_data_reset_at on public.users
  for each row
  when (new.financial_data_reset_at is distinct from old.financial_data_reset_at)
  execute function public.year_review_forget_after_reset_v1();

-- ---------------------------------------------------------------------------
-- Access
-- ---------------------------------------------------------------------------

do $$
declare
  v_function regprocedure;
begin
  for v_function in
    select p.oid::regprocedure from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'year\_review\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', v_function);
    execute format('grant execute on function %s to service_role', v_function);
  end loop;
end;
$$;
grant execute on function public.year_review_status_v1() to authenticated;

commit;
