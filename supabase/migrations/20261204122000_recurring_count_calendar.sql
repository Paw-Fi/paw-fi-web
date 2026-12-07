-- Compute the inclusive end_date compatibility bound without enumerating slots.
create or replace function public.recurring_final_slot_date_v1(
  p_anchor date, p_frequency text, p_interval integer, p_occurrence_count integer
) returns date
language plpgsql immutable strict set search_path = ''
as $$
declare
  v_steps bigint := p_occurrence_count::bigint - 1;
  v_units bigint;
  v_date date;
begin
  if p_occurrence_count < 1 or p_interval < 1
    or p_anchor < date '0001-01-01' or p_anchor > date '9999-12-31' then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;

  v_units := v_steps * p_interval;
  case lower(p_frequency)
    when 'monthly' then
      if v_units > 119987 then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
      v_date := (p_anchor + make_interval(months => v_units::integer))::date;
    when 'yearly' then
      if v_units > 9998 then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
      v_date := (p_anchor + make_interval(years => v_units::integer))::date;
    when 'daily', 'weekly', 'biweekly', 'semi_monthly' then
      if lower(p_frequency) = 'weekly' then
        if v_units > (date '9999-12-31' - p_anchor) / 7 then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
        v_units := v_units * 7;
      elsif lower(p_frequency) = 'biweekly' then
        v_units := v_steps * 14;
      elsif lower(p_frequency) = 'semi_monthly' then
        if v_units > (date '9999-12-31' - p_anchor) / 15 then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
        v_units := v_units * 15;
      end if;
      if v_units > date '9999-12-31' - p_anchor then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
      v_date := p_anchor + v_units::integer;
    else raise exception 'OCCURRENCE_INVALID_INPUT';
  end case;
  if v_date > date '9999-12-31' then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
  return v_date;
end;
$$;

revoke all on function public.recurring_final_slot_date_v1(date, text, integer, integer)
  from public, anon, authenticated;

-- Nominal calendar ordinal (one based). Holidays/exclusions consume a slot;
-- they must never rebase the schedule or postpone its count-based end.
create function public.recurring_calendar_ordinal_v1(p_anchor date, p_frequency text, p_interval integer, p_reference date)
returns integer language plpgsql immutable strict set search_path = '' as $$
declare
  v_ordinal integer;
  v_months integer;
  v_frequency text := lower(coalesce(nullif(trim(p_frequency), ''), 'monthly'));
  v_interval integer := greatest(1, p_interval);
begin
  if p_reference < p_anchor or p_reference > date '9999-12-31' or p_anchor < date '0001-01-01' then return null; end if;
  case v_frequency
    when 'daily' then v_ordinal := 1 + (p_reference - p_anchor) / v_interval;
    when 'weekly' then v_ordinal := 1 + (p_reference - p_anchor) / (7 * v_interval::bigint);
    when 'biweekly' then v_ordinal := 1 + (p_reference - p_anchor) / 14;
    when 'semi_monthly' then v_ordinal := 1 + (p_reference - p_anchor) / (15 * v_interval::bigint);
    when 'monthly', 'yearly' then
      v_months := (extract(year from p_reference)::integer - extract(year from p_anchor)::integer) * 12
        + extract(month from p_reference)::integer - extract(month from p_anchor)::integer;
      v_ordinal := 1 + v_months / (v_interval::bigint * case when v_frequency = 'yearly' then 12 else 1 end);
      if public.recurring_final_slot_date_v1(p_anchor, v_frequency, v_interval, v_ordinal) > p_reference then
        v_ordinal := v_ordinal - 1;
      end if;
    else return null;
  end case;
  return nullif(v_ordinal, 0);
end;
$$;
revoke all on function public.recurring_calendar_ordinal_v1(date,text,integer,date) from public, anon;
grant execute on function public.recurring_calendar_ordinal_v1(date,text,integer,date) to authenticated, service_role;

create or replace function public.recurring_previous_occurrence_on_or_before_v1(p_rule jsonb, p_reference_date date)
returns date language plpgsql immutable set search_path = '' as $$
declare
  v_anchor date := nullif(p_rule ->> 'anchor_date','')::date;
  v_end date := least(p_reference_date, nullif(p_rule ->> 'end_date','')::date);
  v_frequency text := lower(coalesce(nullif(trim(p_rule ->> 'frequency'),''),'monthly'));
  v_interval integer := greatest(1, coalesce(nullif(p_rule ->> 'interval','')::integer,1));
  v_ordinal integer;
begin
  if p_reference_date is null or v_end < v_anchor then return null; end if;
  v_ordinal := public.recurring_calendar_ordinal_v1(v_anchor,v_frequency,v_interval,v_end);
  if v_ordinal is null then return v_anchor; end if;
  return public.recurring_final_slot_date_v1(v_anchor,v_frequency,v_interval,v_ordinal);
exception when data_exception or raise_exception then return null;
end;
$$;

create or replace function public.calculate_next_occurrence_on_or_after(
  p_anchor_date date, p_frequency text, p_interval integer, p_end_date date, p_reference_date date
) returns date language plpgsql immutable set search_path = '' as $$
declare
  v_frequency text := lower(coalesce(nullif(trim(p_frequency), ''), 'monthly'));
  v_interval integer := greatest(1, coalesce(p_interval, 1));
  v_prior integer;
  v_candidate date;
begin
  if p_anchor_date is null or p_reference_date is null or p_reference_date > p_end_date then return null; end if;
  if p_reference_date <= p_anchor_date then
    v_candidate := p_anchor_date;
  else
    v_prior := public.recurring_calendar_ordinal_v1(p_anchor_date,v_frequency,v_interval,p_reference_date - 1);
    if v_prior is null then return null; end if;
    v_candidate := public.recurring_final_slot_date_v1(p_anchor_date,v_frequency,v_interval,v_prior+1);
  end if;
  return case when p_end_date is null or v_candidate <= p_end_date then v_candidate end;
exception when data_exception or raise_exception then return null;
end;
$$;
grant execute on function public.calculate_next_occurrence_on_or_after(date,text,integer,date,date) to authenticated;

create or replace function public.recurring_occurrence_is_scheduled_v1(p_rule jsonb, p_scheduled_date date)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(lower(coalesce(nullif(trim(p_rule ->> 'frequency'), ''), 'monthly')) in
    ('daily','weekly','biweekly','semi_monthly','monthly','yearly') and public.calculate_next_occurrence_on_or_after(
      nullif(p_rule ->> 'anchor_date','')::date, p_rule ->> 'frequency', nullif(p_rule ->> 'interval','')::integer,
      nullif(p_rule ->> 'end_date','')::date, p_scheduled_date) = p_scheduled_date, false);
$$;

create or replace function public.project_recurring_occurrence_dates_v1(
  p_anchor_date date, p_frequency text, p_interval integer default 1, p_range_start date default null,
  p_range_end date default null, p_end_date date default null, p_excluded_dates date[] default '{}'::date[]
) returns setof date language plpgsql stable set search_path = '' as $$
declare
  v_end date := least(p_range_end, p_end_date);
  v_day date;
begin
  if p_range_start is null or p_range_end is null or p_range_start > v_end then return; end if;
  v_day := public.calculate_next_occurrence_on_or_after(p_anchor_date,p_frequency,p_interval,v_end,p_range_start);
  while v_day is not null loop
    if not (v_day = any(coalesce(p_excluded_dates, '{}'::date[]))) then return next v_day; end if;
    exit when v_day >= v_end;
    v_day := public.calculate_next_occurrence_on_or_after(p_anchor_date,p_frequency,p_interval,v_end,v_day+1);
  end loop;
end;
$$;
