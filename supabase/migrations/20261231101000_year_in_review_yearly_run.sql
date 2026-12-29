-- Year in Review: the yearly run. Makes the reports in batches and announces
-- them by email, once per account and year.
--
-- Nothing runs or leaves after this migration. The schedule asks every five
-- minutes whether a year is switched on in year_review_control, and does
-- nothing otherwise. A new year starts when an operator adds its row.
--
-- How to run a year (SQL, as an operator; 2026 as the example):
--   1. Try it out with your own account, on Dev and in Production, also before
--      the year is over. Nobody else sees anything:
--        select public.year_review_test_v1('you@example.com');
--      makes your report, shows it in the apps and sends you the email. Once
--      more: a new report and another email. This forgets the test:
--        select public.year_review_test_v1('you@example.com', false);
--      Payments and Pockets you changed in the review stay, so undo them there
--      first. Left on, the yearly run still starts anew with you once your year
--      is over, and you get the real email like everyone else.
--      On Dev the review itself has a switch for this as well: open
--      /year-in-review/2026 in a dashboard started with "bun run dev:browser".
--   2. Reports for everyone, in the apps only:
--        update public.year_review_control set reports_enabled = true, visible_percent = 100 where year = 2026;
--   3. Who would get the email, as numbers, without sending anything:
--        select public.year_review_overview_v1(2026);
--   4. The email, at most 1000 in 24 hours (email_daily_limit):
--        update public.year_review_control set email_enabled = true, email_percent = 100 where year = 2026;
--      It only goes to users who see their report. Lower percentages reach
--      fewer of them first. email_enabled = false stops it at once.
--   5. Three emails refused in a row switch email_enabled off, with a critical
--      report. Refused means not sent. Once the cause is repaired, let these go
--      out again and switch it on:
--        delete from public.year_review_emails
--          where year = 2026 and status = 'failed' and updated_at > '<when it began>';
--
-- One email per account and year: year_review_emails has one row per account
-- and year, written before the email leaves. A send without a clear answer is
-- repeated with the same key for up to 23 hours, while the provider still
-- recognises it, and never after that.
--
-- Rollback: select cron.unschedule('year-in-review'); drop the functions made
-- here.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- The first year. Off.
insert into public.year_review_control (year) values (2026) on conflict (year) do nothing;

-- ---------------------------------------------------------------------------
-- Reports in batches
-- ---------------------------------------------------------------------------

-- Every account with at least ten entries in the year waits for a report: their
-- own, or a part in what someone else in a Space recorded. Runs again after six
-- hours, for accounts that recorded something late.
create or replace function public.year_review_collect_v1(p_year integer, p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  update public.year_review_control control set collected_at = p_now
  where control.year = p_year
    and (control.collected_at is null or control.collected_at < p_now - interval '6 hours');
  if not found then return 0; end if;
  -- What a test user saw before the year was over where they are was a test.
  -- The run starts anew with them.
  perform public.year_review_forget_test_v1(stored.user_id, p_year)
  from public.year_review_control control
  join public.year_review_reports stored
    on stored.year = control.year and stored.user_id = any(control.test_user_ids)
  cross join lateral (select public.user_preferred_timezone_v1(stored.user_id) as name) timezone
  where control.year = p_year
    and public.user_wall_time_v1(timezone.name, stored.built_at)::date <= make_date(p_year, 12, 31)
    and public.user_wall_time_v1(timezone.name, p_now)::date > make_date(p_year, 12, 31);
  insert into public.year_review_reports (user_id, year, status)
  select part.user_id, p_year, 'waiting'
  from (
    select entry.user_id
    from public.expenses entry
    where entry.date between make_date(p_year, 1, 1) and make_date(p_year, 12, 31)
      and entry.deleted_at is null and coalesce(entry.is_recurring, false) = false
    union all
    select split_line.user_id
    from public.expenses entry
    join public.expense_split_groups split_group
      on split_group.expense_id = entry.id and split_group.is_recurring_template is false
    join public.expense_split_lines split_line on split_line.split_group_id = split_group.id
    where entry.date between make_date(p_year, 1, 1) and make_date(p_year, 12, 31)
      and entry.deleted_at is null and coalesce(entry.is_recurring, false) = false
      and split_line.user_id is distinct from entry.user_id
  ) part
  join public.users app_user on app_user.id = part.user_id
  group by part.user_id
  having count(*) >= 10
  on conflict (user_id, year) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Hands out accounts whose report is to be made. One that is not finished
-- within ten minutes is handed out again, five times at most.
create or replace function public.year_review_claim_reports_v1(p_year integer, p_now timestamptz default now())
returns table (user_id uuid, claim_token uuid)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_limit integer;
begin
  select control.report_batch_size into v_limit
  from public.year_review_control control
  where control.year = p_year and control.reports_enabled;
  if not found then return; end if;
  return query
    with due as (
      select stored.user_id
      from public.year_review_reports stored
      where stored.year = p_year
        and (
          stored.status = 'waiting'
          or (stored.status = 'building' and stored.claimed_at < p_now - interval '10 minutes')
          or (stored.status = 'failed' and stored.claimed_at < p_now - interval '1 hour')
        )
        and stored.attempts < 5
        -- Not before the year is over where the user is.
        and public.user_wall_time_v1(public.user_preferred_timezone_v1(stored.user_id), p_now)::date
          > make_date(p_year, 12, 31)
      order by stored.attempts, stored.claimed_at nulls first, stored.user_id
      limit v_limit
      for update skip locked
    )
    update public.year_review_reports stored
    set status = 'building', attempts = stored.attempts + 1, claimed_at = p_now,
      claim_token = gen_random_uuid(), last_error = null, updated_at = now()
    from due
    where stored.user_id = due.user_id and stored.year = p_year
    returning stored.user_id, stored.claim_token;
end;
$$;

-- ---------------------------------------------------------------------------
-- The email
-- ---------------------------------------------------------------------------

-- Everyone with a report, and what decides whether the email may go to them.
create or replace function public.year_review_recipients_v1(p_year integer, p_now timestamptz default now())
returns table (
  user_id uuid, email text, language text, local_hour integer,
  is_opted_out boolean, has_confirmed_email boolean, is_opened boolean, is_visible boolean,
  is_in_rollout boolean, is_told boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select stored.user_id,
    nullif(btrim(account.email), ''),
    (
      select nullif(btrim(contact.preferred_language), '')
      from public.user_contacts contact
      where contact.user_id = stored.user_id
      order by contact.updated_at desc nulls last, contact.created_at desc nulls last, contact.id desc
      limit 1
    ),
    extract(hour from public.user_wall_time_v1(public.user_preferred_timezone_v1(stored.user_id), p_now))::integer,
    coalesce(app_user.unsubscribed_from_newsletter, false),
    account.email_confirmed_at is not null and nullif(btrim(account.email), '') is not null,
    stored.first_opened_at is not null,
    public.year_review_is_visible_v1(stored.user_id, p_year, p_now),
    public.year_review_bucket_v1(stored.user_id, p_year) < control.email_percent,
    exists (
      select 1 from public.year_review_emails told where told.user_id = stored.user_id and told.year = p_year
    )
  from public.year_review_reports stored
  join public.year_review_control control on control.year = stored.year
  join public.users app_user on app_user.id = stored.user_id
  join auth.users account on account.id = stored.user_id
  where stored.year = p_year and stored.status = 'ready';
$$;

-- Hands out the next emails. The row is written here, before anything leaves,
-- so two workers can never tell the same account. The worker deletes the rows it
-- did not get to.
create or replace function public.year_review_claim_emails_v1(p_year integer, p_now timestamptz default now())
returns table (user_id uuid, email text, language text, unsubscribe_token uuid, attempts integer)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_control public.year_review_control%rowtype;
  v_free integer;
  v_again integer;
begin
  select * into v_control from public.year_review_control control
  where control.year = p_year and control.email_enabled
  -- One batch at a time: the daily limit counts what the others claimed.
  for update;
  if not found then return; end if;

  -- The provider forgets a key after 24 hours. Without a clear answer by then
  -- the email may have arrived, so it is not sent again.
  update public.year_review_emails told set status = 'unclear', updated_at = now()
  where told.year = p_year and told.status in ('sending', 'retry')
    and told.first_attempt_at <= p_now - interval '23 hours';
  -- Opted out since the last attempt: no further one.
  update public.year_review_emails told set status = 'skipped', updated_at = now()
  from public.users app_user
  where app_user.id = told.user_id and told.year = p_year and told.status in ('sending', 'retry')
    and told.next_attempt_at <= p_now
    and coalesce(app_user.unsubscribed_from_newsletter, false);

  return query
    with due as (
      select told.user_id
      from public.year_review_emails told
      where told.year = p_year and told.status in ('sending', 'retry') and told.next_attempt_at <= p_now
        -- Another attempt may come later in the day than planned, but not at night.
        and extract(hour from public.user_wall_time_v1(public.user_preferred_timezone_v1(told.user_id), p_now))
          between v_control.email_from_hour and greatest(v_control.email_until_hour, 20) - 1
      order by told.next_attempt_at
      limit v_control.email_batch_size
      for update skip locked
    )
    update public.year_review_emails told
    set status = 'sending', attempts = told.attempts + 1, updated_at = now(),
      next_attempt_at = p_now + least(interval '2 hours', interval '10 minutes' * (1 << least(told.attempts, 4)))
    from due, auth.users account
    where told.user_id = due.user_id and told.year = p_year and account.id = told.user_id
    returning told.user_id, btrim(account.email), told.language, told.unsubscribe_token, told.attempts;
  get diagnostics v_again = row_count;

  select greatest(0, least(
    v_control.email_batch_size - v_again,
    v_control.email_daily_limit - (
      select count(*) from public.year_review_emails told
      where told.year = p_year and told.first_attempt_at > p_now - interval '24 hours'
    )::integer
  )) into v_free;
  if v_free = 0 then return; end if;

  return query
    with chosen as (
      select recipient.user_id, recipient.email, recipient.language
      from public.year_review_recipients_v1(p_year, p_now) recipient
      where recipient.is_visible and recipient.is_in_rollout and recipient.has_confirmed_email
        and not recipient.is_opted_out and not recipient.is_opened and not recipient.is_told
        and recipient.local_hour >= v_control.email_from_hour
        and recipient.local_hour < v_control.email_until_hour
      order by recipient.user_id
      limit v_free
    ),
    written as (
      insert into public.year_review_emails as told
        (user_id, year, status, language, attempts, first_attempt_at, next_attempt_at)
      select chosen.user_id, p_year, 'sending', chosen.language, 1, p_now, p_now + interval '10 minutes'
      from chosen
      on conflict (user_id, year) do nothing
      returning told.user_id, told.unsubscribe_token
    )
    select written.user_id, chosen.email, chosen.language, written.unsubscribe_token, 1
    from written join chosen on chosen.user_id = written.user_id;
end;
$$;

-- What became of an email: sent, retry (the provider asks to wait or did not
-- answer), failed (it refused this address; another attempt would be refused as
-- well) or skipped (opted out just before it left).
create or replace function public.year_review_finish_email_v1(
  p_user_id uuid, p_year integer, p_outcome text, p_provider_id text default null, p_error text default null
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_outcome is null or p_outcome not in ('sent', 'retry', 'failed', 'skipped') then
    raise exception 'YEAR_REVIEW_INVALID_INPUT' using errcode = '22023';
  end if;
  update public.year_review_emails told
  set status = p_outcome,
    sent_at = case when p_outcome = 'sent' then coalesce(told.sent_at, now()) end,
    provider_id = coalesce(left(p_provider_id, 200), told.provider_id),
    last_error = left(p_error, 200),
    updated_at = now()
  where told.user_id = p_user_id and told.year = p_year and told.status in ('sending', 'retry', 'unclear');
end;
$$;

-- Asks the worker to do something. It answers later, in net._http_response.
-- False: this project keeps no address or key for it in the Vault.
create or replace function public.year_review_call_worker_v1(p_request jsonb, p_patience_ms integer default 5000)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_secret text;
begin
  select nullif(btrim(decrypted_secret), '') into v_url
  from vault.decrypted_secrets where name = 'supabase_url' limit 1;
  select nullif(btrim(decrypted_secret), '') into v_secret
  from vault.decrypted_secrets where name = 'internal_service_secret' limit 1;
  if v_url is null or v_secret is null then
    raise warning 'year in review skipped: supabase_url or internal_service_secret is missing in the Vault';
    return false;
  end if;
  perform net.http_post(
    url := rtrim(v_url, '/') || '/functions/v1/year-review-worker',
    headers := jsonb_build_object('Content-Type', 'application/json', 'X-Moneko-Internal-Key', v_secret),
    body := p_request,
    timeout_milliseconds := p_patience_ms
  );
  return true;
end;
$$;

-- As if there had been no test: without the report, the answers given in it and
-- the test email, but never without the record of a real email. The payments and
-- Pockets changed with a tap stay, and can no longer be undone there.
create or replace function public.year_review_forget_test_v1(p_user_id uuid, p_year integer)
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.year_review_reports stored where stored.user_id = p_user_id and stored.year = p_year;
  delete from public.year_review_actions action where action.user_id = p_user_id and action.year = p_year;
  delete from public.year_review_emails told
  where told.user_id = p_user_id and told.year = p_year and told.status = 'skipped' and told.last_error = 'test';
$$;

-- A test user sees the review of that year before everyone else.
create or replace function public.year_review_set_test_user_v1(p_user_id uuid, p_year integer, p_on boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.year_review_control control
  set test_user_ids = array_remove(control.test_user_ids, p_user_id)
      || case when p_on then array[p_user_id] else '{}'::uuid[] end,
    updated_at = now()
  where control.year = p_year;
  if not found then
    raise exception 'YEAR_REVIEW_INVALID_INPUT' using errcode = '22023';
  end if;
  if not p_on then perform public.year_review_forget_test_v1(p_user_id, p_year); end if;
end;
$$;

-- The test for an operator, by email address: the latest year, on or off.
create or replace function public.year_review_test_v1(p_email text, p_on boolean default true)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_year integer;
  v_user_id uuid;
begin
  select max(control.year) into v_year from public.year_review_control control;
  select account.id into v_user_id
  from auth.users account
  join public.users app_user on app_user.id = account.id
  where lower(account.email) = lower(btrim(p_email));
  if v_user_id is null then return 'No account has this email address.'; end if;
  perform public.year_review_set_test_user_v1(v_user_id, v_year, p_on);
  if not p_on then
    return format('Off. The review of %s and the test email are forgotten. '
      'Payments and Pockets changed in it stay.', v_year);
  end if;
  if not public.year_review_call_worker_v1(
    jsonb_build_object('action', 'test', 'year', v_year, 'userId', v_user_id), 30000
  ) then
    return 'On, but without an email: supabase_url or internal_service_secret is missing in the Vault.';
  end if;
  return format(
    'On. The review of %s and the email arrive within a minute. If not, the reason is in: '
      'select status_code, content from net._http_response order by created desc limit 3;', v_year);
end;
$$;

-- The address of a test user, with a working unsubscribe link. The row keeps
-- them out of the real run, so that nobody is told twice about a finished year.
create or replace function public.year_review_test_email_v1(p_user_id uuid, p_year integer)
returns table (user_id uuid, email text, language text, unsubscribe_token uuid)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  perform 1 from public.year_review_control control
  where control.year = p_year and p_user_id = any(control.test_user_ids)
  -- Switching the test off waits for this row, and then forgets it too.
  for share;
  if not found then
    raise exception 'YEAR_REVIEW_NOT_A_TEST_USER' using errcode = '42501';
  end if;
  insert into public.year_review_emails (user_id, year, status, last_error)
  values (p_user_id, p_year, 'skipped', 'test')
  on conflict (user_id, year) do nothing;
  return query
    select told.user_id, btrim(account.email),
      (
        select nullif(btrim(contact.preferred_language), '')
        from public.user_contacts contact
        where contact.user_id = told.user_id
        order by contact.updated_at desc nulls last, contact.created_at desc nulls last, contact.id desc
        limit 1
      ),
      told.unsubscribe_token
    from public.year_review_emails told
    join auth.users account on account.id = told.user_id
    where told.user_id = p_user_id and told.year = p_year
      and account.email_confirmed_at is not null and nullif(btrim(account.email), '') is not null;
end;
$$;

-- From the link in the email, without signing in. The token is all it takes and
-- all it reveals. Returns whether it was found.
create or replace function public.year_review_unsubscribe_v1(p_token uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.users app_user set unsubscribed_from_newsletter = true
  from public.year_review_emails told
  where told.unsubscribe_token = p_token and app_user.id = told.user_id;
  return found;
end;
$$;

-- ---------------------------------------------------------------------------
-- How it is used
-- ---------------------------------------------------------------------------

-- The first time each thing happens. No figure, no text, no address.
create or replace function public.year_review_mark_v1(
  p_user_id uuid, p_year integer, p_event text, p_source text default null
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_event is null or p_event not in ('opened', 'completed', 'followed', 'dismissed') then
    raise exception 'YEAR_REVIEW_INVALID_INPUT' using errcode = '22023';
  end if;
  update public.year_review_reports stored
  set
    first_opened_at = case when p_event = 'opened' then coalesce(stored.first_opened_at, now()) else stored.first_opened_at end,
    first_opened_from = case when p_event = 'opened' and stored.first_opened_at is null
      and p_source in ('email', 'home', 'insights', 'settings', 'link') then p_source else stored.first_opened_from end,
    completed_at = case when p_event = 'completed' then coalesce(stored.completed_at, now()) else stored.completed_at end,
    followed_at = case when p_event = 'followed' then coalesce(stored.followed_at, now()) else stored.followed_at end,
    dismissed_at = case when p_event = 'dismissed' then coalesce(stored.dismissed_at, now()) else stored.dismissed_at end
  where stored.user_id = p_user_id and stored.year = p_year;
end;
$$;

-- Everything an operator needs to know about a year, as counts only. Also the
-- dry run: `email.would_send` says how many the settings would reach.
create or replace function public.year_review_overview_v1(p_year integer, p_now timestamptz default now())
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'year', p_year,
    'settings', (
      select to_jsonb(control) - 'test_user_ids' || jsonb_build_object('test_users', cardinality(control.test_user_ids))
      from public.year_review_control control where control.year = p_year
    ),
    'reports', (
      select coalesce(jsonb_object_agg(by_status.status, by_status.count), '{}'::jsonb) from (
        select stored.status, count(*) as count from public.year_review_reports stored
        where stored.year = p_year group by stored.status
      ) by_status
    ),
    'usage', (
      select jsonb_build_object(
        'opened', count(stored.first_opened_at),
        'opened_from_email', count(*) filter (where stored.first_opened_from = 'email'),
        'opened_from_home', count(*) filter (where stored.first_opened_from = 'home'),
        'opened_from_insights', count(*) filter (where stored.first_opened_from = 'insights'),
        'completed', count(stored.completed_at),
        'went_on_to_pockets', count(stored.followed_at)
      ) from public.year_review_reports stored where stored.year = p_year
    ),
    'actions', (
      select coalesce(jsonb_object_agg(by_kind.kind, by_kind.counts), '{}'::jsonb) from (
        select action.kind, jsonb_build_object(
          'done', count(*), 'undone', count(action.undone_at)) as counts
        from public.year_review_actions action where action.year = p_year group by action.kind
      ) by_kind
    ),
    -- Used Moneko between one and four weeks later: those who opened their
    -- report, and those who had one and did not.
    'came_back', (
      select jsonb_build_object(
        'openers', count(*) filter (where came.is_opener),
        'openers_active', count(*) filter (where came.is_opener and came.is_active),
        'others', count(*) filter (where not came.is_opener),
        'others_active', count(*) filter (where not came.is_opener and came.is_active)
      ) from (
        select stored.first_opened_at is not null as is_opener,
          exists (
            select 1 from public.daily_app_activity activity
            where activity.user_id = stored.user_id
              and activity.activity_day between coalesce(stored.first_opened_at, stored.built_at)::date + 7
                and coalesce(stored.first_opened_at, stored.built_at)::date + 28
          ) as is_active
        from public.year_review_reports stored
        where stored.year = p_year and stored.status = 'ready'
          and coalesce(stored.first_opened_at, stored.built_at) < p_now - interval '28 days'
      ) came
    ),
    'email', jsonb_build_object(
      'by_status', (
        select coalesce(jsonb_object_agg(by_status.status, by_status.count), '{}'::jsonb) from (
          select told.status, count(*) as count from public.year_review_emails told
          where told.year = p_year group by told.status
        ) by_status
      ),
      'would_send', (
        select jsonb_build_object(
          'with_report', count(*),
          'recipients', count(*) filter (where recipient.is_eligible),
          'recipients_in_rollout', count(*) filter (
            where recipient.is_eligible and recipient.is_in_rollout and recipient.is_visible),
          'opted_out', count(*) filter (where recipient.is_opted_out),
          'no_confirmed_email', count(*) filter (where not recipient.has_confirmed_email),
          'already_opened', count(*) filter (where recipient.is_opened),
          'already_told', count(*) filter (where recipient.is_told),
          'by_language', (
            select coalesce(jsonb_object_agg(by_language.language, by_language.count), '{}'::jsonb) from (
              select coalesce(lower(one.language), 'unknown') as language, count(*) as count
              from public.year_review_recipients_v1(p_year, p_now) one
              where one.has_confirmed_email and not one.is_opted_out and not one.is_opened and not one.is_told
              group by 1
            ) by_language
          )
        ) from (
          select every.*, every.has_confirmed_email and not every.is_opted_out
            and not every.is_opened and not every.is_told as is_eligible
          from public.year_review_recipients_v1(p_year, p_now) every
        ) recipient
      )
    )
  );
$$;

-- ---------------------------------------------------------------------------
-- Schedule
-- ---------------------------------------------------------------------------

-- Calls the worker for each year that is switched on, until the end of March.
create or replace function public.year_review_tick_v1(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_control record;
  v_calls integer := 0;
begin
  for v_control in
    select control.year, control.reports_enabled, control.email_enabled
    from public.year_review_control control
    where (control.reports_enabled or control.email_enabled)
      -- The first place on Earth where the year is over, 14 hours before UTC.
      and p_now >= (make_date(control.year + 1, 1, 1)::timestamp at time zone 'UTC') - interval '14 hours'
      and p_now < make_date(control.year + 1, 4, 1)::timestamp at time zone 'UTC'
  loop
    if v_control.reports_enabled then
      perform public.year_review_collect_v1(v_control.year, p_now);
      if exists (
        select 1 from public.year_review_reports stored
        where stored.year = v_control.year and stored.attempts < 5
          and stored.status in ('waiting', 'building', 'failed')
      ) then
        v_calls := v_calls + public.year_review_call_worker_v1(
          jsonb_build_object('action', 'build', 'year', v_control.year))::integer;
      end if;
    end if;
    if v_control.email_enabled then
      v_calls := v_calls + public.year_review_call_worker_v1(
        jsonb_build_object('action', 'send', 'year', v_control.year))::integer;
    end if;
  end loop;
  return v_calls;
end;
$$;

do $$
declare
  v_function regprocedure;
begin
  for v_function in
    select p.oid::regprocedure from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'year\_review\_%' and p.proname <> 'year_review_status_v1'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', v_function);
    execute format('grant execute on function %s to service_role', v_function);
  end loop;

  if to_regnamespace('cron') is null then
    raise notice 'cron unavailable; year-in-review not scheduled';
    return;
  end if;
  if exists (select 1 from cron.job where jobname = 'year-in-review') then
    perform cron.unschedule('year-in-review');
  end if;
  perform cron.schedule('year-in-review', '*/5 * * * *', 'select public.year_review_tick_v1();');
end;
$$;

commit;
