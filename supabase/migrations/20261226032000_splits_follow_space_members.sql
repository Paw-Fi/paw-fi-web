-- When someone leaves a Space, is removed or deletes their account, their share
-- of future recurring payments and of the Space's saved default split goes to
-- the members who stay.
--
-- Until now the split of a series kept naming the former member. Confirming it
-- failed: Desktop did not offer it, and the server refused every request with
-- the old split (OCCURRENCE_SPLIT_MEMBER_NOT_ACTIVE) or the old payer. When the
-- former member had deleted their account, the rest no longer added up to the
-- amount, or the whole split was gone with its payer.
--
-- - households_fit_splits_to_members_v1 divides what former members had among
--   the remaining participants in their current proportions, exact to the cent;
--   equally among all members when nobody who stays has a share. Percentages
--   add up to 100 again; numbers of shares stay as they are. It runs whenever
--   a membership ends (trigger on household_members), however that happens.
-- - Saving a Space writes its default split again, also when only the name was
--   changed. A default split that still names a former member is fitted then
--   too (trigger on households), so an open settings page cannot bring it back.
-- - A series whose payer left has no payer (expense_split_groups.payer_user_id
--   may be null for a series only): whoever confirms a payment paid it.
-- - confirm_recurring_occurrence_v1 applies both rules to a request that still
--   names former members, such as a payment confirmed offline.
-- - delete_user_account ends the memberships before it deletes the user.
--
-- Payments already recorded, their splits and settlements do not change. A
-- series split with settlement activity of its own is left alone, as in the
-- series editor.
--
-- Existing data: the same function runs once for every Space with such a
-- split. A split that lost its link to its series, and could not be linked
-- again by 20261221110000 because of a former member, is linked now. A split
-- deleted together with its payer's account cannot be restored.
--
-- Definitions changed: confirm_recurring_occurrence_v1 and
-- recurring_template_split_future_amount_v1 from 20261222140000,
-- households_commit_recurring_template_split_v1 from 20261222171000,
-- delete_user_account from 20261226030000.
-- Rollback: drop the two triggers and re-create those functions. The column can
-- only be required again after a payer is set for the series without one.
begin;

alter table public.expense_split_groups
  alter column payer_user_id drop not null,
  add constraint payer_required_unless_series
    check (payer_user_id is not null or is_recurring_template);
comment on column public.expense_split_groups.payer_user_id is
  'Who paid. Null only for a recurring series whose payer left the Space: whoever confirms a payment paid it.';

-- Divides an amount by weights, exact to the cent: the largest fractions, then
-- the first positions, get the odd cents. Without any weight, equally.
create function public.split_cents_by_weight_v1(p_total bigint, p_weights numeric[])
returns bigint[]
language sql
immutable
set search_path to ''
as $$
  with weighted as (
    select position,
      case when sum(weight) over () > 0 then weight else 1 end as weight
    from unnest(p_weights) with ordinality as input(weight, position)
  ), exact as (
    select position, p_total * weight / sum(weight) over () as cents from weighted
  ), ranked as (
    select position, floor(cents) as cents,
      p_total - sum(floor(cents)) over () as odd_cents,
      row_number() over (order by cents - floor(cents) desc, position) as rank
    from exact
  )
  select array_agg((cents + case when rank <= odd_cents then 1 else 0 end)::bigint order by position)
  from ranked;
$$;
revoke all on function public.split_cents_by_weight_v1(bigint, numeric[]) from public, anon, authenticated;
grant execute on function public.split_cents_by_weight_v1(bigint, numeric[]) to service_role;

-- Leaves out former members of the default split that is being written.
create function public.fit_default_split_to_members_v1()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_config jsonb := new.ai_default_split_config;
  v_members uuid[];
  v_weights numeric[];
  v_cents bigint[];
  v_field text;
  v_entries jsonb[];
  v_total numeric;
begin
  select array_agg(member.user_id) into v_members
  from public.household_members member where member.household_id = new.id;
  if v_members is null or jsonb_typeof(v_config -> 'memberSplits') is distinct from 'array' or not exists (
    select 1 from jsonb_array_elements(v_config -> 'memberSplits') entry
    where entry ->> 'userId' <> all (v_members::text[])
  ) then
    return new;
  end if;
  v_field := case lower(btrim(v_config ->> 'splitType'))
    when 'percentage' then 'percentage' when 'shares' then 'shares' when 'amount' then 'amount' end;
  select array_agg(entry.value order by entry.ordinality) filter (where entry.member),
    array_agg(entry.weight order by entry.ordinality) filter (where entry.member),
    sum(entry.weight)
  into v_entries, v_weights, v_total
  from (
    select item.value, item.ordinality, item.value ->> 'userId' = any (v_members::text[]) as member,
      case when v_field is null then 1
        when jsonb_typeof(item.value -> v_field) = 'number' then greatest(0, (item.value ->> v_field)::numeric)
        else 0 end as weight
    from jsonb_array_elements(v_config -> 'memberSplits') with ordinality item(value, ordinality)
  ) entry;
  if coalesce((select sum(weight) from unnest(v_weights) weight), 0) = 0 then
    -- No saved split means equal parts, in both apps and on the server.
    v_config := null;
  else
    v_cents := case v_field
      when 'percentage' then public.split_cents_by_weight_v1(10000, v_weights)
      when 'amount' then public.split_cents_by_weight_v1(round(v_total * 100)::bigint, v_weights) end;
    select jsonb_set(v_config, '{memberSplits}', jsonb_agg(
      case when v_cents is null then entry.value
        else jsonb_set(entry.value, array[v_field], to_jsonb(trim_scale(v_cents[entry.position] / 100.0))) end
      order by entry.position))
    into v_config
    from unnest(v_entries) with ordinality entry(value, position);
  end if;
  new.ai_default_split_config := v_config;
  return new;
end;
$$;
revoke all on function public.fit_default_split_to_members_v1() from public, anon, authenticated;

create trigger fit_default_split_to_members
  before update of ai_default_split_config on public.households
  for each row execute function public.fit_default_split_to_members_v1();

create function public.households_fit_splits_to_members_v1(p_household_id uuid)
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_members uuid[];
  v_group public.expense_split_groups%rowtype;
  v_participants uuid[];
  v_declared numeric[];
  v_amounts numeric[];
  v_weights numeric[];
  v_nobody_has_a_share boolean;
  v_cents bigint[];
  v_percentages bigint[];
begin
  -- The lock every split write takes.
  perform pg_advisory_xact_lock(hashtextextended('household:' || p_household_id::text, 0));
  select array_agg(member.user_id order by member.user_id) into v_members
  from public.household_members member where member.household_id = p_household_id;
  -- The Space itself is being deleted.
  if v_members is null then return; end if;

  for v_group in
    select split_group.* from public.expense_split_groups split_group
    join public.expenses series on series.id = split_group.expense_id
    where split_group.household_id = p_household_id and split_group.is_recurring_template
      and series.is_recurring is true and series.deleted_at is null
      and series.household_id = p_household_id
      and (split_group.payer_user_id <> all (v_members)
        or exists (select 1 from public.expense_split_lines line
          where line.split_group_id = split_group.id and line.user_id <> all (v_members))
        -- The lines of a deleted account are gone already.
        or (select coalesce(sum(line.amount_cents), 0) from public.expense_split_lines line
          where line.split_group_id = split_group.id) < split_group.total_amount_cents)
      and not public.recurring_occurrence_has_settlement_activity_v1(series.id, split_group.id)
    order by split_group.id
  loop
    select array_agg(line.user_id order by line.created_at, line.user_id),
      array_agg(greatest(0, coalesce(case v_group.split_type::text
        when 'equal' then 1
        when 'percentage' then line.percentage
        when 'shares' then line.shares
        else line.amount_cents end, 0)) order by line.created_at, line.user_id),
      array_agg(greatest(0, coalesce(line.amount_cents, 0)) order by line.created_at, line.user_id)
    into v_participants, v_declared, v_amounts
    from public.expense_split_lines line
    where line.split_group_id = v_group.id and line.user_id = any (v_members);
    v_weights := case when (select sum(weight) from unnest(v_declared) weight) > 0
      then v_declared else v_amounts end;
    v_nobody_has_a_share := coalesce((select sum(weight) from unnest(v_weights) weight), 0) = 0;
    if v_nobody_has_a_share then
      v_participants := v_members;
      v_weights := array_fill(1::numeric, array[cardinality(v_members)]);
    end if;
    v_cents := public.split_cents_by_weight_v1(v_group.total_amount_cents, v_weights);
    v_percentages := public.split_cents_by_weight_v1(10000, v_weights);

    perform set_config('moneko.settlement_split_write_expense_id', v_group.expense_id::text, true);
    delete from public.expense_split_lines line
    where line.split_group_id = v_group.id and line.user_id <> all (v_participants);
    insert into public.expense_split_lines (
      split_group_id, user_id, amount_cents, percentage, shares, is_settled, settled_at)
    select v_group.id, person.user_id, v_cents[person.position],
      case when v_group.split_type::text = 'percentage' then v_percentages[person.position] / 100.0 end,
      case when v_group.split_type::text = 'shares' then
        case when v_nobody_has_a_share then 1 else nullif(v_declared[person.position], 0)::integer end end,
      false, null
    from unnest(v_participants) with ordinality person(user_id, position)
    on conflict (split_group_id, user_id) do update set
      amount_cents = excluded.amount_cents, percentage = excluded.percentage, shares = excluded.shares;
    update public.expense_split_groups split_group
    set payer_user_id = case when split_group.payer_user_id = any (v_members) then split_group.payer_user_id end,
      updated_at = clock_timestamp()
    where split_group.id = v_group.id;
    perform set_config('moneko.settlement_split_write_expense_id', '', true);
    begin
      -- Devices read the split again when they receive the series again.
      update public.expenses set updated_at = clock_timestamp() where id = v_group.expense_id;
    exception when raise_exception then
      -- A series whose stored schedule is not valid any more cannot be
      -- confirmed either; it must not keep someone in the Space.
      raise warning 'households_fit_splits_to_members_v1: series % was not marked as changed (%)',
        v_group.expense_id, sqlerrm;
    end;
  end loop;

  -- The trigger on households fits the default split.
  update public.households set ai_default_split_config = ai_default_split_config
  where id = p_household_id and ai_default_split_config is not null;
end;
$$;
revoke all on function public.households_fit_splits_to_members_v1(uuid) from public, anon, authenticated;
grant execute on function public.households_fit_splits_to_members_v1(uuid) to service_role;

create function public.fit_splits_after_member_left_v1()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_household_id uuid;
begin
  -- In one order, so that two people leaving the same Spaces cannot deadlock.
  for v_household_id in
    select distinct departed.household_id from departed order by departed.household_id
  loop
    perform public.households_fit_splits_to_members_v1(v_household_id);
  end loop;
  return null;
end;
$$;
revoke all on function public.fit_splits_after_member_left_v1() from public, anon, authenticated;

create trigger fit_splits_after_member_left
  after delete on public.household_members
  referencing old table as departed
  for each statement execute function public.fit_splits_after_member_left_v1();

CREATE OR REPLACE FUNCTION public.confirm_recurring_occurrence_v1(p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date, p_amount_cents bigint, p_account_id uuid, p_merchant text, p_description text, p_custom_splits jsonb DEFAULT NULL::jsonb, p_payer_user_id uuid DEFAULT NULL::uuid, p_update_future_amount boolean DEFAULT false, p_client_record_id uuid DEFAULT NULL::uuid, p_idempotency_key text DEFAULT NULL::text, p_expected_terms jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_household_id uuid;
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
  v_terms public.expenses%rowtype;
  v_occurrence public.recurring_occurrences%rowtype;
  v_actual public.expenses%rowtype;
  v_account record;
  v_split_group_id uuid;
  v_fingerprint text;
  v_rule jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_split_type text;
  v_participants uuid[];
  v_cents bigint[];
  v_member_count integer;
  v_remainder bigint;
  v_user_wall_now timestamp;
  v_next_available_occurrence date;
  v_is_next_preconfirmation boolean := false;
begin
  if v_role <> 'service_role' then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  if p_actor_user_id is null or p_recurring_id is null or p_scheduled_occurrence_date is null
    or p_paid_date is null or p_amount_cents is null or p_amount_cents <= 0 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  if p_merchant is not null and char_length(btrim(p_merchant)) > 255 then raise exception 'OCCURRENCE_INVALID_MERCHANT'; end if;

  -- Split writes take the Space lock before the template row
  -- (households_commit_recurring_template_split_v1,
  -- households_commit_expense_split_write_v3); so does this command, so a
  -- concurrent series edit cannot deadlock with it.
  select household_id into v_household_id from public.expenses where id = p_recurring_id;
  if v_household_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('household:' || v_household_id::text, 0));
  end if;
  select * into v_template from public.expenses where id = p_recurring_id and deleted_at is null for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  -- Moved to or from a Space meanwhile: retried with its current Space.
  if v_template.household_id is distinct from v_household_id then
    raise exception 'recurring_series_scope_changed_retry';
  end if;
  if v_template.is_recurring is not true or v_template.recurrence_rule is null then
    raise exception 'OCCURRENCE_NOT_MANUALLY_CONFIRMABLE';
  end if;
  if v_template.household_id is null then
    if v_template.user_id is distinct from p_actor_user_id then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  elsif not public.is_member_of_household(v_template.household_id, p_actor_user_id)
    or (v_template.user_id is distinct from p_actor_user_id and v_template.privacy_scope::text is distinct from 'full') then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if not public.recurring_occurrence_is_scheduled_v1(v_template.recurrence_rule, p_scheduled_occurrence_date) then
    raise exception 'OCCURRENCE_NOT_SCHEDULED';
  end if;
  v_terms := public.recurring_slot_terms_v1(v_template, p_scheduled_occurrence_date);
  if v_terms.recurrence_rule -> 'is_reminder' = 'true'::jsonb then
    raise exception 'OCCURRENCE_NOT_FINANCIAL';
  end if;

  v_user_wall_now := public.recurring_user_wall_now_v1(p_actor_user_id);
  v_next_available_occurrence := public.recurring_next_available_occurrence_v1(
    p_recurring_id, v_template.recurrence_rule, v_user_wall_now::date);
  v_is_next_preconfirmation :=
    p_scheduled_occurrence_date > v_user_wall_now::date
    and (
      p_scheduled_occurrence_date = v_next_available_occurrence
      or exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = p_recurring_id
          and occurrence.scheduled_occurrence_date = p_scheduled_occurrence_date
          and occurrence.status = 'confirmed')
    )
    and not exists (
      select 1 from public.recurring_occurrences occurrence
      where occurrence.recurring_id = p_recurring_id
        and occurrence.scheduled_occurrence_date > v_user_wall_now::date
        and occurrence.scheduled_occurrence_date <> p_scheduled_occurrence_date
        and occurrence.status in ('confirmed', 'completed_no_transaction'));
  if p_paid_date > v_user_wall_now::date and not v_is_next_preconfirmation then
    raise exception 'OCCURRENCE_PAID_DATE_IN_FUTURE';
  end if;
  if public.recurring_occurrence_confirmation_opens_at_v1(v_terms.recurrence_rule, p_scheduled_occurrence_date) > v_user_wall_now
    and not v_is_next_preconfirmation then
    raise exception 'OCCURRENCE_NOT_DUE';
  end if;

  if v_template.provider_fields ->> 'source' = 'plaid_recurring_template' then
    perform public.reconcile_bank_recurring_occurrences_v1(v_template.user_id, array[p_recurring_id], null);
  end if;
  v_fingerprint := md5(jsonb_build_object('paid_date', p_paid_date, 'amount_cents', p_amount_cents,
    'account_id', p_account_id, 'merchant', nullif(btrim(p_merchant), ''), 'description', coalesce(p_description, ''),
    'payer_user_id', p_payer_user_id, 'custom_splits', coalesce(p_custom_splits, 'null'::jsonb))::text);
  select * into v_occurrence from public.recurring_occurrences
  where recurring_id = p_recurring_id and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if found and v_occurrence.status = 'confirmed' then
    if v_occurrence.request_fingerprint = v_fingerprint or v_occurrence.confirmation_source = 'system' then
      select * into strict v_actual from public.expenses where id = v_occurrence.actual_transaction_id;
      return jsonb_build_object('duplicate', true, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual));
    end if;
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  if found and v_occurrence.status = 'completed_no_transaction' then
    raise exception 'OCCURRENCE_CONFLICT';
  end if;

  -- A new future amount changes the series' terms: only its creator, the
  -- Space owner or a Space admin (any member may record the payment itself).
  if p_update_future_amount then
    perform public.recurring_series_manage_authorize_v1(p_recurring_id, p_actor_user_id);
  end if;

  if public.recurring_slot_is_historical_v1(v_template, p_scheduled_occurrence_date) then
    if p_update_future_amount then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;
    if p_expected_terms is not null then
      if (p_expected_terms ->> 'amount_cents')::bigint is distinct from v_terms.amount_cents
        or upper(p_expected_terms ->> 'currency') is distinct from upper(v_terms.currency)
        or nullif(p_expected_terms ->> 'account_id', '')::uuid is distinct from v_terms.account_id then
        raise exception 'OCCURRENCE_HISTORICAL_TERMS_CHANGED';
      end if;
    elsif p_amount_cents is distinct from v_terms.amount_cents or p_account_id is distinct from v_terms.account_id then
      -- An older client shows current template terms for this historical slot.
      raise exception 'OCCURRENCE_HISTORICAL_TERMS_REQUIRED';
    end if;
  end if;

  if p_account_id is not null then
    select * into v_account from public.accounts where id = p_account_id for key share;
    if not found or v_account.is_archived or upper(v_account.currency) <> upper(v_terms.currency)
      or (v_template.household_id is null and (v_account.user_id is distinct from p_actor_user_id or v_account.household_id is not null))
      or (v_template.household_id is not null and v_account.household_id is distinct from v_template.household_id) then
      raise exception 'OCCURRENCE_ACCOUNT_SCOPE_MISMATCH';
    end if;
  end if;

  -- An undone payment keeps its row as a tombstone. It no longer represents
  -- the slot, so it gives up the slot key the new payment is recorded under.
  update public.expenses
  set idempotency_key = null
  where parent_recurring_id = p_recurring_id
    and scheduled_occurrence_date = p_scheduled_occurrence_date
    and deleted_at is not null
    and idempotency_key = 'recurring-occurrence:v1:' || p_recurring_id::text || ':' || p_scheduled_occurrence_date::text;

  insert into public.expenses
  select (jsonb_populate_record(null::public.expenses,
    (to_jsonb(v_terms) - 'id' - 'idempotency_key' - 'wallet_capture_idempotency_key' - 'wallet_capture_id'
      - 'import_request_key') ||
    jsonb_build_object('id', coalesce(p_client_record_id, gen_random_uuid()), 'date', p_paid_date,
      'amount_cents', p_amount_cents, 'merchant', nullif(btrim(p_merchant), ''), 'raw_text', coalesce(p_description, ''),
      'is_recurring', false, 'recurrence_rule', null, 'parent_recurring_id', p_recurring_id,
      'scheduled_occurrence_date', p_scheduled_occurrence_date, 'recurring_confirmed_at', clock_timestamp(),
      'recurring_confirmation_source', 'user', 'account_id', p_account_id, 'split_group_id', null,
      'idempotency_key', 'recurring-occurrence:v1:' || p_recurring_id::text || ':' || p_scheduled_occurrence_date::text,
      'deleted_at', null, 'deleted_reason', null, 'created_at', clock_timestamp(), 'updated_at', clock_timestamp(),
      'provider', null, 'bank_account_id', null, 'provider_transaction_id', null,
      'provider_pending_transaction_id', null, 'provider_posted_from_pending_transaction_id', null,
      'provider_pending', false, 'provider_fields', '{}'::jsonb, 'raw_provider_payload', null,
      'user_overrides', '{}'::jsonb))).*
  returning * into v_actual;

  insert into public.recurring_occurrences (
    recurring_id, scheduled_occurrence_date, status, confirmation_source, actual_transaction_id,
    paid_date, amount_cents, currency, confirmed_at, confirmed_by_user_id, idempotency_key, request_fingerprint
  ) values (p_recurring_id, p_scheduled_occurrence_date, 'confirmed', 'user', v_actual.id,
    p_paid_date, p_amount_cents, upper(v_terms.currency), clock_timestamp(), p_actor_user_id,
    nullif(btrim(p_idempotency_key), ''), v_fingerprint)
  on conflict (recurring_id, scheduled_occurrence_date) do update set
    status = excluded.status, confirmation_source = excluded.confirmation_source,
    actual_transaction_id = excluded.actual_transaction_id, paid_date = excluded.paid_date,
    amount_cents = excluded.amount_cents, currency = excluded.currency, confirmed_at = excluded.confirmed_at,
    confirmed_by_user_id = excluded.confirmed_by_user_id, idempotency_key = excluded.idempotency_key,
    request_fingerprint = excluded.request_fingerprint
  returning * into v_occurrence;

  -- Shared expense splits are created only for the materialized actual.
  if v_template.household_id is not null and coalesce(v_terms.type, 'expense') <> 'income' and p_custom_splits is not null then
    v_split_type := p_custom_splits ->> 'splitType';
    if v_split_type not in ('equal', 'amount', 'percentage', 'shares') then raise exception 'OCCURRENCE_INVALID_SPLIT'; end if;
    if not exists (select 1 from jsonb_array_elements(coalesce(p_custom_splits -> 'memberSplits', '[]'::jsonb))) then raise exception 'OCCURRENCE_INVALID_SPLIT'; end if;
    -- Someone who has left the Space since the split was read (a payment
    -- confirmed offline, for example) takes no part: their share is divided
    -- among the others in their proportions, equally when nobody has any.
    select array_agg((line.value ->> 'userId')::uuid order by line.ordinality) into v_participants
    from jsonb_array_elements(p_custom_splits -> 'memberSplits') with ordinality line(value, ordinality)
    where public.is_member_of_household(v_template.household_id, (line.value ->> 'userId')::uuid);
    if v_participants is null then
      select array_agg(member.user_id order by member.user_id) into v_participants
      from public.household_members member where member.household_id = v_template.household_id;
    end if;
    if v_split_type = 'amount' then
      select coalesce(jsonb_agg(jsonb_build_object('user_id', line.value ->> 'userId',
        'amount_cents', round((line.value ->> 'amount')::numeric * 100)::bigint)), '[]'::jsonb)
      into v_lines from jsonb_array_elements(p_custom_splits -> 'memberSplits') line(value);
      if (select coalesce(sum((line.value ->> 'amount_cents')::bigint), 0) from jsonb_array_elements(v_lines) line(value)) <> p_amount_cents then
        raise exception 'OCCURRENCE_SPLIT_TOTAL_MISMATCH';
      end if;
      if exists (select 1 from jsonb_array_elements(v_lines) line(value)
        where (line.value ->> 'user_id')::uuid <> all (v_participants)) then
        select public.split_cents_by_weight_v1(p_amount_cents, array_agg(coalesce(line.amount_cents, 0) order by person.position))
        into v_cents
        from unnest(v_participants) with ordinality person(user_id, position)
        left join jsonb_to_recordset(v_lines) line(user_id uuid, amount_cents bigint) on line.user_id = person.user_id;
        select jsonb_agg(jsonb_build_object('user_id', person.user_id, 'amount_cents', v_cents[person.position])
          order by person.position)
        into v_lines from unnest(v_participants) with ordinality person(user_id, position);
      end if;
    else
      -- Equal/percentage/shares must be concretely allocated before settlement sees them.
      v_member_count := cardinality(v_participants);
      if v_split_type = 'equal' then
        v_remainder := p_amount_cents % v_member_count;
        select jsonb_agg(jsonb_build_object('user_id', person.user_id,
          'amount_cents', p_amount_cents / v_member_count + case when person.position <= v_remainder then 1 else 0 end))
        into v_lines
        from unnest(v_participants) with ordinality person(user_id, position);
      else
        raise exception 'OCCURRENCE_SPLIT_TYPE_REQUIRES_SERVER_ALLOCATION';
      end if;
    end if;
    v_split_group_id := gen_random_uuid();
    perform public.households_commit_expense_split_write_v3(p_actor_user_id, v_actual.id, v_split_group_id,
      v_template.household_id,
      -- A payer who has left: whoever confirms the payment paid it.
      case when public.is_member_of_household(v_template.household_id, p_payer_user_id)
        then p_payer_user_id else p_actor_user_id end,
      v_split_type, upper(v_terms.currency),
      p_amount_cents, coalesce(p_description, ''), v_lines,
      jsonb_build_object('household_id', v_template.household_id, 'currency', upper(v_terms.currency),
        'amount_cents', p_amount_cents, 'split_group_id', null, 'account_id', p_account_id), null, p_account_id);
    update public.expense_split_groups set recurring_occurrence_id = v_occurrence.id where id = v_split_group_id;
    update public.recurring_occurrences set split_group_id = v_split_group_id where id = v_occurrence.id returning * into v_occurrence;
  end if;

  v_rule := jsonb_set(v_template.recurrence_rule, '{excluded_dates}',
    (select jsonb_agg(value order by value) from (
      select jsonb_array_elements_text(coalesce(v_template.recurrence_rule -> 'excluded_dates', '[]'::jsonb)) value
      union select p_scheduled_occurrence_date::text) dates), true);
  update public.expenses set recurrence_rule = v_rule,
    amount_cents = case when p_update_future_amount and v_template.split_group_id is null
      then p_amount_cents else amount_cents end
  where id = p_recurring_id;
  -- A split Space template: its split owns the amount (as in the series editor).
  if p_update_future_amount and v_template.split_group_id is not null then
    perform public.recurring_template_split_future_amount_v1(p_actor_user_id, p_recurring_id, p_amount_cents);
  end if;
  delete from public.recurring_transaction_reminders_sent
  where expense_id = p_recurring_id and occurrence_date = p_scheduled_occurrence_date;
  delete from public.notification_events
  where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text
    and payload ->> 'occurrence_date' = p_scheduled_occurrence_date::text;
  return jsonb_build_object('duplicate', false, 'occurrence', to_jsonb(v_occurrence), 'transaction', to_jsonb(v_actual),
    'split_group_id', v_split_group_id);
end;
$function$;

create or replace function public.recurring_template_split_future_amount_v1(
  p_actor_user_id uuid,
  p_recurring_id uuid,
  p_amount_cents bigint
)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_template public.expenses%rowtype;
  v_group public.expense_split_groups%rowtype;
  v_line_count integer;
  v_line_total numeric;
  v_weight_total numeric;
  v_invalid boolean;
  v_payer_listed boolean;
  v_lines jsonb;
begin
  -- The caller holds this row lock (recurring_occurrence_authorize_v1).
  select * into v_template from public.expenses
  where id = p_recurring_id and deleted_at is null for update;
  if not found or v_template.split_group_id is null or v_template.household_id is null
    or p_amount_cents is null or p_amount_cents <= 0 then
    raise exception 'OCCURRENCE_INVALID_INPUT';
  end if;
  if p_amount_cents = v_template.amount_cents then
    return;
  end if;

  select * into v_group from public.expense_split_groups where id = v_template.split_group_id;
  if not found or v_group.expense_id is distinct from v_template.id
    or v_group.household_id is distinct from v_template.household_id
    or upper(v_group.currency) is distinct from upper(v_template.currency)
    -- households_commit_recurring_template_split_v1 requires a current payer
    -- (or none, after the payer left) and refuses an unlinked template group
    -- that payments use.
    or (v_group.payer_user_id is not null and not exists (select 1 from public.household_members member
      where member.household_id = v_group.household_id and member.user_id = v_group.payer_user_id))
    or exists (select 1 from public.expense_split_groups stale
      where stale.expense_id = v_template.id and stale.id <> v_group.id and stale.is_recurring_template
        and (public.recurring_occurrence_has_settlement_activity_v1(v_template.id, stale.id)
          or exists (select 1 from public.recurring_occurrences occurrence where occurrence.split_group_id = stale.id)
          or exists (select 1 from public.expenses other where other.split_group_id = stale.id))) then
    raise exception 'OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED';
  end if;

  select count(*), coalesce(sum(line.amount_cents), 0),
    coalesce(sum(case v_group.split_type::text
      when 'equal' then 1::numeric
      when 'percentage' then case when coalesce(line.percentage, 0) > 0 then line.percentage else line.amount_cents end
      when 'shares' then case when coalesce(line.shares, 0) > 0 then line.shares else line.amount_cents end
      else line.amount_cents end), 0),
    coalesce(bool_or(line.is_settled is true or line.amount_cents is null or line.amount_cents < 0), false),
    v_group.payer_user_id is null or coalesce(bool_or(line.user_id = v_group.payer_user_id), false)
  into v_line_count, v_line_total, v_weight_total, v_invalid, v_payer_listed
  from public.expense_split_lines line where line.split_group_id = v_group.id;
  if v_line_count = 0 or v_invalid or not v_payer_listed
    or v_line_total <> v_group.total_amount_cents or v_weight_total <= 0 then
    raise exception 'OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED';
  end if;

  with weighted as (
    select line.user_id, line.percentage, line.shares,
      row_number() over (order by line.created_at, line.user_id) as line_order,
      greatest(0, case v_group.split_type::text
        when 'equal' then 1::numeric
        when 'percentage' then case when coalesce(line.percentage, 0) > 0 then line.percentage else line.amount_cents end
        when 'shares' then case when coalesce(line.shares, 0) > 0 then line.shares else line.amount_cents end
        else line.amount_cents end) as weight
    from public.expense_split_lines line where line.split_group_id = v_group.id
  ), shares_of_total as (
    select weighted.*, p_amount_cents * weight / sum(weight) over () as exact
    from weighted
  ), floored as (
    select shares_of_total.*, floor(exact) as base,
      p_amount_cents - sum(floor(exact)) over () as remainder,
      row_number() over (order by exact - floor(exact) desc, line_order) as remainder_rank
    from shares_of_total
  )
  select jsonb_agg(jsonb_build_object(
      'user_id', floored.user_id,
      'amount_cents', (floored.base
        + case when floored.remainder_rank <= floored.remainder then 1 else 0 end)::bigint,
      'percentage', case when v_group.split_type::text = 'percentage' then coalesce(floored.percentage, 0) end,
      'shares', case when v_group.split_type::text = 'shares' and coalesce(floored.shares, 0) > 0
        then trunc(floored.shares)::integer end)
    order by floored.line_order)
  into v_lines
  from floored;

  begin
    perform public.households_commit_recurring_template_split_v1(
      p_actor_user_id, v_template.id, v_group.id, v_group.household_id,
      v_group.payer_user_id, v_group.split_type::text, upper(v_template.currency),
      p_amount_cents, v_group.description, v_lines,
      jsonb_build_object('amount_cents', v_template.amount_cents, 'currency', v_template.currency),
      null, '{}'::jsonb);
  exception when raise_exception then
    -- A refusal of the split write itself (the RPC or the split triggers) is
    -- final, as in the series editor. Its *_retry messages (a concurrent
    -- change, e.g. settlement_split_parent_changed_retry) stay retryable, as
    -- do lock, deadlock and serialization failures (their own SQLSTATE).
    if (starts_with(sqlerrm, 'settlement_split_') or starts_with(sqlerrm, 'recurring_template_split_'))
      and right(sqlerrm, length('_retry')) <> '_retry'
    then
      raise exception 'OCCURRENCE_SHARED_SPLIT_REVIEW_REQUIRED';
    end if;
    raise;
  end;
end;
$function$;

create or replace function public.households_commit_recurring_template_split_v1(p_actor_user_id uuid, p_expense_id uuid, p_split_group_id uuid, p_household_id uuid, p_payer_user_id uuid, p_split_type text, p_currency text, p_total_amount_cents bigint, p_description text, p_lines jsonb, p_expected_parent jsonb, p_target_account_id uuid DEFAULT NULL::uuid, p_expense_patch jsonb DEFAULT '{}'::jsonb, p_clear_account boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare v_expense public.expenses%rowtype;
declare v_stale_group_id uuid;
declare v_role text := coalesce(nullif((select auth.jwt() ->> 'role'), ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
begin
  if v_role <> 'service_role'
    or not public.is_member_of_household(p_household_id, p_actor_user_id) then
    raise exception 'recurring_template_split_unauthorized';
  end if;
  if p_clear_account and p_target_account_id is not null then
    raise exception 'recurring_template_split_wallet_set_and_cleared';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('household:' || p_household_id::text, 0));
  select * into strict v_expense from public.expenses
  where id = p_expense_id and deleted_at is null for update;
  -- The split owns the template's amount and currency (update-expense leaves
  -- them out of the patch). The stored row must still be the one the caller
  -- read; without a snapshot the template must already carry the new total.
  if v_expense.is_recurring is not true or v_expense.household_id is distinct from p_household_id
    or p_total_amount_cents is null or p_total_amount_cents <= 0 or nullif(btrim(p_currency), '') is null
    or (jsonb_typeof(p_expected_parent) = 'object' and (
      v_expense.amount_cents is distinct from (p_expected_parent ->> 'amount_cents')::bigint
      or upper(v_expense.currency) is distinct from upper(p_expected_parent ->> 'currency')))
    or (jsonb_typeof(p_expected_parent) is distinct from 'object' and (
      v_expense.amount_cents <> p_total_amount_cents or upper(v_expense.currency) <> upper(p_currency))) then
    raise exception 'recurring_template_split_parent_mismatch';
  end if;
  -- Only a series whose payer has left has no payer, until someone names one.
  if not exists (select 1 from public.household_members where household_id = p_household_id and user_id = p_payer_user_id)
    and not (p_payer_user_id is null and exists (select 1 from public.expense_split_groups split_group
      where split_group.id = p_split_group_id and split_group.expense_id = p_expense_id
        and split_group.is_recurring_template and split_group.payer_user_id is null)) then
    raise exception 'recurring_template_split_payer_not_member';
  end if;
  -- A settled line is settlement history: the split cannot be re-split or
  -- relinked away from it (as in households_commit_expense_split_write_v3).
  -- Checked under the Space lock, which every split line write takes
  -- (households_prepare_split_line_cycle_v3), so a line settled after the
  -- caller read the split is seen here and never silently unsettled below.
  if exists (select 1 from public.expense_split_lines line
    where line.split_group_id in (p_split_group_id, v_expense.split_group_id)
      and line.is_settled is true) then
    raise exception 'settlement_split_group_with_settled_lines_is_immutable';
  end if;
  perform set_config('moneko.settlement_split_write_expense_id', p_expense_id::text, true);
  -- A template group the template does not link (one relink_recurring_template_splits_v1
  -- could not link) is replaced by the caller's group, never duplicated. A
  -- linked group is the one the caller reuses and is never removed here.
  -- Removal never touches payment history: a group with settlement
  -- activity or other references is refused (a final 400 in update-expense).
  select stale.id into v_stale_group_id from public.expense_split_groups stale
  where stale.expense_id = p_expense_id and stale.id <> p_split_group_id
    and stale.is_recurring_template
    and v_expense.split_group_id is distinct from stale.id;
  if v_stale_group_id is not null then
    if public.recurring_occurrence_has_settlement_activity_v1(p_expense_id, v_stale_group_id)
      or exists (select 1 from public.recurring_occurrences occurrence
        where occurrence.split_group_id = v_stale_group_id)
      or exists (select 1 from public.expenses other
        where other.split_group_id = v_stale_group_id) then
      raise exception 'settlement_split_group_with_payments_cannot_be_removed';
    end if;
    delete from public.expense_split_groups where id = v_stale_group_id;
  end if;
  insert into public.expense_split_groups (
    id, household_id, expense_id, payer_user_id, split_type, currency,
    total_amount_cents, description, is_recurring_template
  ) values (
    p_split_group_id, p_household_id, p_expense_id, p_payer_user_id,
    p_split_type::public.split_type, upper(p_currency), p_total_amount_cents,
    p_description, true
  ) on conflict (id) do update set
    payer_user_id = excluded.payer_user_id, split_type = excluded.split_type,
    currency = excluded.currency, total_amount_cents = excluded.total_amount_cents,
    description = excluded.description, is_recurring_template = true;
  insert into public.expense_split_lines (
    split_group_id, user_id, amount_cents, percentage, shares, is_settled, settled_at
  ) select p_split_group_id, line.user_id, line.amount_cents, line.percentage,
    line.shares, false, null
  from jsonb_to_recordset(p_lines) as line(user_id uuid, amount_cents bigint, percentage numeric, shares integer)
  on conflict (split_group_id, user_id) do update set
    amount_cents = excluded.amount_cents, percentage = excluded.percentage,
    shares = excluded.shares, is_settled = false, settled_at = null;
  delete from public.expense_split_lines line where line.split_group_id = p_split_group_id
    and not exists (select 1 from jsonb_to_recordset(p_lines) as input(user_id uuid) where input.user_id = line.user_id);
  update public.expenses set split_group_id = p_split_group_id,
    amount_cents = p_total_amount_cents, currency = upper(btrim(p_currency)),
    account_id = case when p_clear_account then null else coalesce(p_target_account_id, account_id) end where id = p_expense_id;
  perform public.households_apply_expense_patch_v3(
    p_expense_id,
    coalesce(p_expense_patch, '{}'::jsonb)
  );
  return jsonb_build_object('split_group_id', p_split_group_id);
end; $$;

create or replace function public.delete_user_account() returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  current_user_id uuid;
  reset_result jsonb;
  v_failure text;
  v_space record;
  v_kept_space_ids uuid[] := '{}'::uuid[];
  v_wallet_ids uuid[];
  v_finalized_splits jsonb;
  v_borrowers jsonb;
  v_borrower jsonb;
  v_budget record;
begin
  current_user_id := auth.uid();
  if current_user_id is null then
    return jsonb_build_object('success', false, 'message', 'Not authenticated');
  end if;

  for v_space in
    select household.id, successor.user_id as successor_id
    from public.households household
    cross join lateral (
      select member.user_id
      from public.household_members member
      where member.household_id = household.id
        and member.user_id <> current_user_id
      order by member.joined_at nulls last, member.created_at, member.id
      limit 1
    ) successor
    where household.owner_id = current_user_id
    order by household.id
    for update of household
  loop
    update public.household_members
    set role = 'owner'
    where household_id = v_space.id and user_id = v_space.successor_id;
    update public.households
    set owner_id = v_space.successor_id
    where id = v_space.id;
    v_kept_space_ids := v_kept_space_ids || v_space.id;
  end loop;

  -- Before the reset below, which deletes every budget of the user: what they
  -- planned in anybody else's Space, also one they have left, belongs to the
  -- Space and moves to its owner. The plans themselves do not change, so
  -- their revisions stay: queued edits of other members still apply, and
  -- months continued from an earlier one keep following it.
  for v_budget in
    select budget.id, household.owner_id,
      'household:' || budget.household_id || ':' || upper(budget.currency) || ':'
        || date_trunc('month', budget.period_month)::date as revision_key
    from public.budgets budget
    join public.households household on household.id = budget.household_id
    where household.owner_id <> current_user_id
      and (budget.user_id = current_user_id or exists (
        select 1 from public.budget_envelopes envelope
        where envelope.budget_id = budget.id and envelope.user_id = current_user_id
      ))
    order by budget.id
  loop
    perform set_config('moneko.pocket_write_scope', v_budget.revision_key, true);
    update public.budgets
    set user_id = v_budget.owner_id
    where id = v_budget.id and user_id = current_user_id;
    update public.budget_envelopes
    set user_id = v_budget.owner_id
    where budget_id = v_budget.id and user_id = current_user_id;
  end loop;
  perform set_config('moneko.pocket_write_scope', '', true);

  reset_result := public.reset_user_financial_data_for_actor(current_user_id, true);
  if coalesce((reset_result ->> 'success')::boolean, false) is not true then
    v_failure := coalesce(reset_result ->> 'message', 'Failed to delete account');
    -- Undoes the handover above.
    raise exception 'account_reset_failed';
  end if;

  -- The reset cleared this; without it no automatic wallet may move or go.
  perform set_config('moneko.deleting_user_ids', current_user_id::text, true);
  select coalesce(array_agg(wallet.id), '{}'::uuid[])
  into v_wallet_ids
  from public.accounts wallet
  join public.households household on household.id = wallet.household_id
  where wallet.user_id = current_user_id
    and household.owner_id <> current_user_id
    and (
      household.id = any(v_kept_space_ids)
      -- The user's own rows are gone by now; these are other members'.
      or exists (select 1 from public.expenses expense where expense.account_id = wallet.id)
      or exists (select 1 from public.account_transfers transfer where transfer.from_account_id = wallet.id)
      or exists (select 1 from public.account_transfers transfer where transfer.to_account_id = wallet.id)
    );
  if cardinality(v_wallet_ids) > 0 then
    -- A wallet linked to the user's bank cannot belong to someone else.
    delete from public.bank_accounts bank_account
    using public.accounts wallet
    where wallet.linked_bank_account_id = bank_account.id
      and wallet.id = any(v_wallet_ids)
      and bank_account.user_id = current_user_id;
    update public.accounts wallet
    set user_id = household.owner_id, previous_bank_account = null
    from public.households household
    where household.id = wallet.household_id
      and wallet.id = any(v_wallet_ids);
  end if;

  delete from public.user_contacts
  where user_id = current_user_id;

  select coalesce(jsonb_agg(to_jsonb(finalized)), '[]'::jsonb)
  into v_finalized_splits
  from public.household_settlement_finalized_split_groups finalized
  where exists (
    select 1 from public.expense_split_lines line
    where line.split_group_id = finalized.split_group_id
      and line.user_id = current_user_id
  );

  -- Whoever had Plus through this user loses it, as when the Space was
  -- deleted, unless the Space's new owner has Plus. The user's own row goes
  -- first: ending a borrowed Plus logs an event, which is refused once the
  -- account is gone.
  delete from public.subscriptions
  where user_id = current_user_id;
  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', subscription.user_id,
    'household_id', subscription.bound_to_household_id
  ) order by subscription.user_id), '[]'::jsonb)
  into v_borrowers
  from public.subscriptions subscription
  where subscription.bound_to_user_id = current_user_id
    or subscription.bound_to_household_id = any(v_kept_space_ids);
  for v_borrower in select value from jsonb_array_elements(v_borrowers) loop
    perform public.remove_household_subscription_binding(
      (v_borrower ->> 'user_id')::uuid,
      (v_borrower ->> 'household_id')::uuid
    );
  end loop;
  for v_borrower in
    select borrower.value
    from jsonb_array_elements(v_borrowers) borrower
    join public.household_members member
      on member.user_id = (borrower.value ->> 'user_id')::uuid
      and member.household_id = (borrower.value ->> 'household_id')::uuid
    join public.subscriptions subscription
      on subscription.user_id = member.user_id
      and subscription.bound_to_user_id is null
    where member.household_id = any(v_kept_space_ids)
  loop
    perform public.bind_user_to_household_subscription(
      (v_borrower ->> 'user_id')::uuid,
      (v_borrower ->> 'household_id')::uuid
    );
  end loop;

  -- An accepted invite must name its user (accepted_requires_user).
  delete from public.invites
  where invited_user_id = current_user_id and status = 'accepted';

  -- Before the account goes: a series they pay for would lose its split with it.
  delete from public.household_members
  where user_id = current_user_id;

  delete from auth.users
  where id = current_user_id;

  if not found then
    v_failure := 'User not found';
    raise exception 'account_user_missing';
  end if;

  insert into public.household_settlement_finalized_split_groups
  select finalized.*
  from jsonb_populate_recordset(
    null::public.household_settlement_finalized_split_groups,
    v_finalized_splits
  ) finalized
  where exists (
    select 1 from public.expense_split_groups split_group
    where split_group.id = finalized.split_group_id
  )
  on conflict (split_group_id) do nothing;

  return jsonb_build_object(
    'success', true,
    'message', 'Account deleted successfully',
    'storage_cleanup_queued', true
  );
exception
  when others then
    return jsonb_build_object(
      'success', false,
      'message', coalesce(v_failure, 'Failed to delete account')
    );
end;
$$;

-- Existing splits that still name someone who left.
do $$
declare
  v_household_id uuid;
begin
  for v_household_id in
    select household.id from public.households household
    where not household.is_portfolio
      and (exists (
        select 1 from jsonb_path_query(household.ai_default_split_config, '$.memberSplits[*].userId') named(user_id)
        where not exists (select 1 from public.household_members member
          where member.household_id = household.id and member.user_id::text = named.user_id #>> '{}')
      ) or exists (
        select 1 from public.expense_split_groups split_group
        where split_group.household_id = household.id and split_group.is_recurring_template))
    order by household.id
  loop
    perform public.households_fit_splits_to_members_v1(v_household_id);
  end loop;
  raise notice 'relink_recurring_template_splits_v1: %', public.relink_recurring_template_splits_v1();
end;
$$;

commit;
