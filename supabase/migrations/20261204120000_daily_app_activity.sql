create table public.daily_app_activity (
  activity_day date not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform in ('mobile', 'desktop')),
  primary key (activity_day, user_id, platform)
);

create index daily_app_activity_user_id_idx on public.daily_app_activity (user_id);
alter table public.daily_app_activity enable row level security;
revoke all on public.daily_app_activity from public, anon, authenticated;

create function public.record_daily_app_activity(p_platform text, p_expected_actor uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
begin
  if v_actor is null or v_actor is distinct from p_expected_actor then
    raise exception 'Matching authenticated session required' using errcode = '42501';
  end if;
  if p_platform is null or p_platform not in ('mobile', 'desktop') then
    raise exception 'Unsupported activity platform' using errcode = '22023';
  end if;

  insert into public.daily_app_activity (activity_day, user_id, platform)
  values ((statement_timestamp() at time zone 'UTC')::date, v_actor, p_platform)
  on conflict (activity_day, user_id, platform) do nothing;
  return true;
end;
$$;

create function public.get_creator_app_usage()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_today date := (statement_timestamp() at time zone 'UTC')::date;
  v_first_day date;
  v_result jsonb;
begin
  if not exists (select 1 from public.users where id = auth.uid() and is_creator is true) then
    raise exception 'Creator access required' using errcode = '42501';
  end if;

  select min(activity_day) into v_first_day
  from public.daily_app_activity where activity_day between v_today - 89 and v_today;

  with recent as materialized (
    select activity_day, user_id, platform
    from public.daily_app_activity
    where activity_day between v_today - 29 and v_today
  ), user_days as (
    select activity_day, user_id,
      bool_or(platform = 'mobile') as mobile,
      bool_or(platform = 'desktop') as desktop
    from recent group by activity_day, user_id
  ), daily_counts as (
    select activity_day as day, count(*) as total,
      count(*) filter (where mobile) as mobile,
      count(*) filter (where desktop) as desktop,
      count(*) filter (where mobile and desktop) as both
    from user_days group by activity_day
  ), calendar as (
    select v_today - offset_days as day
    from generate_series(0, 29) as offsets(offset_days)
    where v_today - offset_days >= v_first_day
  ), user_windows as (
    select user_id,
      bool_or(platform = 'mobile') as mobile,
      bool_or(platform = 'desktop') as desktop,
      bool_or(activity_day >= v_today - 6) as last7,
      count(*) filter (where activity_day >= v_today - 6 and platform = 'mobile') as mobile_days,
      count(*) filter (where activity_day >= v_today - 6 and platform = 'desktop') as desktop_days
    from recent group by user_id
  )
  select jsonb_build_object(
    'today', v_today,
    'firstDay', v_first_day,
    'last7', (select count(*) from user_windows where last7),
    'weeklyPlatforms', (select jsonb_build_object(
      'mobile', jsonb_build_object('active', count(*) filter (where mobile_days > 0), 'repeat', count(*) filter (where mobile_days > 1)),
      'desktop', jsonb_build_object('active', count(*) filter (where desktop_days > 0), 'repeat', count(*) filter (where desktop_days > 1))
    ) from user_windows),
    'last30', (select jsonb_build_object(
      'total', count(*),
      'mobile', count(*) filter (where mobile),
      'desktop', count(*) filter (where desktop),
      'both', count(*) filter (where mobile and desktop)
    ) from user_windows),
    'daily', coalesce((select jsonb_agg(jsonb_build_object(
      'day', calendar.day,
      'total', coalesce(daily_counts.total, 0),
      'mobile', coalesce(daily_counts.mobile, 0),
      'desktop', coalesce(daily_counts.desktop, 0),
      'both', coalesce(daily_counts.both, 0)
    ) order by calendar.day) from calendar left join daily_counts using (day)), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

revoke all on function public.record_daily_app_activity(text, uuid) from public, anon, authenticated;
revoke all on function public.get_creator_app_usage() from public, anon, authenticated;
grant execute on function public.record_daily_app_activity(text, uuid) to authenticated;
grant execute on function public.get_creator_app_usage() to authenticated;

-- Server-side retention only; app requests never perform cleanup.
select cron.schedule('daily-app-activity-retention', '17 3 * * *', $job$
  delete from public.daily_app_activity
  where activity_day < (statement_timestamp() at time zone 'UTC')::date - 89;
$job$);
