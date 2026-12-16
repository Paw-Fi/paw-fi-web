-- One interpretation of user_contacts.preferred_timezone for every recurring
-- path (confirm, complete/revise reminder, occurrence lists, due cutoff,
-- Stop/replace, actionable counts, overdue nudges and reminder delivery).
--
-- Before this migration three functions disagreed about the same stored value:
--   recurring_recipient_wall_now_v1 and recurring_wall_timestamp_to_utc_v1
--   read "UTC+5:30" as 5h30 ahead of UTC; recurring_user_wall_now_v1 accepted
--   only "+HH:MM" and passed "UTC+5:30" to AT TIME ZONE, which reads it as a
--   POSIX zone, 5h30 *behind* UTC. Confirmation and the due cutoff were 11
--   hours apart, and an unknown name made recurring_user_wall_now_v1 raise.
--
-- Authoritative interpretation (user_wall_time_v1 / user_wall_time_instant_v1):
--   * IANA identifiers ("Asia/Kolkata", "America/New_York", "UTC", "Japan")
--     use the PostgreSQL time zone database, including DST.
--   * Fixed offsets "UTC±H", "UTC±HH", "UTC±H:MM", "UTC±HH:MM", "UTC±HHMM",
--     the same with "GMT", or a bare "±HH:MM", use the ISO 8601 sign: "+" is
--     ahead of (east of) UTC. Range: at most 14:00, minutes 00-59. Mobile,
--     Desktop, update-preferred-timezone and the Edge helpers
--     (shared/timezone.ts) already use this sign.
--   * Anything else, including an out-of-range offset, a missing value or an
--     unknown name, is UTC (the existing fallback of the recipient helper).
--
-- The three recurring helpers keep their signatures, SECURITY DEFINER,
-- search_path and grants (CREATE OR REPLACE) and delegate to the new helpers.
--
-- Stored data: offsets that are valid but not in the canonical "UTC±HH:MM"
-- form that both apps parse (for example "UTC+5:30", "GMT-3", "UTC+0530") are
-- rewritten to that form. The meaning under the interpretation above is
-- unchanged; IANA names, already canonical offsets and unrecognised values
-- are left exactly as stored, and updated_at is not touched.
--
-- Rollback: re-run the three function definitions from
-- 20261205000000_production_schema_baseline.sql and drop the four new helpers.
-- The canonicalised offsets keep their meaning under both definitions of the
-- east-reading helpers.

set lock_timeout = '10s';

create function public.resolve_user_time_zone_v1(
  p_timezone text, out zone_name text, out utc_offset interval
)
language plpgsql stable set search_path = ''
as $$
declare
  v_value text := btrim(coalesce(p_timezone, ''));
  v_upper text := upper(btrim(coalesce(p_timezone, '')));
  v_body text;
  v_digits text;
  v_hours text;
  v_minutes text;
  v_total integer;
begin
  if v_value = '' or v_upper in ('UTC', 'GMT', 'Z') then
    zone_name := 'UTC';
    return;
  end if;

  -- Fixed offsets never reach AT TIME ZONE as text: PostgreSQL would read
  -- them as POSIX zones, where "+" means west of Greenwich.
  v_body := case when left(v_upper, 3) in ('UTC', 'GMT') then substr(v_upper, 4) else v_upper end;
  if left(v_body, 1) in ('+', '-') then
    v_digits := substr(v_body, 2);
    if length(v_digits) - length(replace(v_digits, ':', '')) = 1 then
      v_hours := split_part(v_digits, ':', 1);
      v_minutes := split_part(v_digits, ':', 2);
    elsif length(v_digits) <= 2 then
      v_hours := v_digits;
      v_minutes := '00';
    else
      v_hours := left(v_digits, length(v_digits) - 2);
      v_minutes := right(v_digits, 2);
    end if;
    zone_name := 'UTC';
    if length(v_hours) between 1 and 2 and length(v_minutes) = 2
      and translate(v_hours || v_minutes, '0123456789', '') = '' then
      v_total := v_hours::integer * 60 + v_minutes::integer;
      if v_minutes::integer <= 59 and v_total <= 14 * 60 then
        zone_name := null;
        utc_offset := make_interval(mins => case when left(v_body, 1) = '-' then -v_total else v_total end);
      end if;
    end if;
    return;
  end if;

  -- An area/location name loads a zone file; a POSIX rule with a slash also
  -- carries a comma, so it is not accepted here.
  if position('/' in v_value) > 0 and position(',' in v_value) = 0 then
    begin
      perform timestamptz '2000-01-01 00:00:00+00' at time zone v_value;
      zone_name := v_value;
    exception when invalid_parameter_value then
      zone_name := 'UTC';
    end;
    return;
  end if;

  -- Names without a slash ("Japan", "EST5EDT", "Singapore") must be zone
  -- names, not abbreviations or POSIX rules.
  select timezone_name.name into zone_name
  from pg_catalog.pg_timezone_names timezone_name
  where lower(timezone_name.name) = lower(v_value)
  order by timezone_name.name = v_value desc
  limit 1;
  zone_name := coalesce(zone_name, 'UTC');
end;
$$;

-- Wall-clock time in the user's zone at an instant.
create function public.user_wall_time_v1(p_timezone text, p_instant timestamptz)
returns timestamp
language plpgsql stable set search_path = ''
as $$
declare
  v_zone record;
begin
  if p_instant is null then return null; end if;
  select * into v_zone from public.resolve_user_time_zone_v1(p_timezone);
  if v_zone.utc_offset is not null then
    return (p_instant at time zone 'UTC') + v_zone.utc_offset;
  end if;
  return p_instant at time zone v_zone.zone_name;
end;
$$;

-- The instant at which the user's wall clock shows p_wall.
create function public.user_wall_time_instant_v1(p_timezone text, p_wall timestamp)
returns timestamptz
language plpgsql stable set search_path = ''
as $$
declare
  v_zone record;
begin
  if p_wall is null then return null; end if;
  select * into v_zone from public.resolve_user_time_zone_v1(p_timezone);
  if v_zone.utc_offset is not null then
    return (p_wall - v_zone.utc_offset) at time zone 'UTC';
  end if;
  return p_wall at time zone v_zone.zone_name;
end;
$$;

-- The user's latest contact row decides, as before.
create function public.user_preferred_timezone_v1(p_user_id uuid)
returns text
language sql stable set search_path = ''
as $$
  select nullif(btrim(contact.preferred_timezone), '')
  from public.user_contacts contact
  where contact.user_id = p_user_id
  order by contact.updated_at desc nulls last, contact.created_at desc, contact.id desc
  limit 1;
$$;

revoke all on function public.resolve_user_time_zone_v1(text) from public, anon, authenticated;
revoke all on function public.user_wall_time_v1(text, timestamptz) from public, anon, authenticated;
revoke all on function public.user_wall_time_instant_v1(text, timestamp) from public, anon, authenticated;
revoke all on function public.user_preferred_timezone_v1(uuid) from public, anon, authenticated;
grant execute on function public.resolve_user_time_zone_v1(text) to service_role;
grant execute on function public.user_wall_time_v1(text, timestamptz) to service_role;
grant execute on function public.user_wall_time_instant_v1(text, timestamp) to service_role;
grant execute on function public.user_preferred_timezone_v1(uuid) to service_role;

create or replace function public.recurring_recipient_wall_now_v1(p_user_id uuid, p_now timestamp with time zone)
returns timestamp without time zone
language plpgsql stable security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  return public.user_wall_time_v1(public.user_preferred_timezone_v1(p_user_id), p_now);
end;
$$;

create or replace function public.recurring_user_wall_now_v1(p_actor_user_id uuid)
returns timestamp without time zone
language plpgsql stable security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  return public.user_wall_time_v1(public.user_preferred_timezone_v1(p_actor_user_id), current_timestamp);
end;
$$;

create or replace function public.recurring_wall_timestamp_to_utc_v1(p_wall_time timestamp without time zone, p_user_id uuid)
returns timestamp with time zone
language plpgsql stable security definer
set search_path to 'public', 'pg_temp'
as $$
begin
  return public.user_wall_time_instant_v1(public.user_preferred_timezone_v1(p_user_id), p_wall_time);
end;
$$;

-- Canonical "UTC±HH:MM" for stored offsets the apps could not parse.
update public.user_contacts contact
set preferred_timezone = canonical.value
from (
  select stored.id,
    'UTC' || case when zone.utc_offset < interval '0' then '-' else '+' end
      || to_char(abs(extract(epoch from zone.utc_offset))::integer / 3600, 'FM00') || ':'
      || to_char(abs(extract(epoch from zone.utc_offset))::integer % 3600 / 60, 'FM00') as value
  from public.user_contacts stored
  cross join lateral public.resolve_user_time_zone_v1(stored.preferred_timezone) zone
  where zone.utc_offset is not null
) canonical
where contact.id = canonical.id
  and contact.preferred_timezone is distinct from canonical.value;

reset lock_timeout;
