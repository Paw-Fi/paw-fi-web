create table public.recurring_reminder_term_boundaries (
  series_id uuid not null references public.expenses(id) on delete cascade,
  request_id text not null,
  through_date date not null,
  old_terms jsonb not null,
  request_fingerprint jsonb not null,
  result jsonb not null,
  primary key (series_id, request_id)
);

alter table public.recurring_reminder_term_boundaries enable row level security;
revoke all on public.recurring_reminder_term_boundaries from public, anon, authenticated, service_role;
create unique index recurring_reminder_term_boundary_date
  on public.recurring_reminder_term_boundaries(series_id, through_date)
  where old_terms <> '{}'::jsonb;

create function public.recurring_template_for_slot_v1(p_template public.expenses, p_date date)
returns public.expenses language sql stable set search_path = '' as $$
  select jsonb_populate_record(p_template, coalesce((
    select b.old_terms from public.recurring_reminder_term_boundaries b
    where b.series_id = p_template.id and b.through_date >= p_date and b.old_terms <> '{}'::jsonb
    order by b.through_date limit 1
  ), '{}'::jsonb));
$$;

revoke all on function public.recurring_template_for_slot_v1(public.expenses,date)
  from public, anon, authenticated, service_role;

-- Batch the snapshot read for rows already returned by the scoped read API.
-- Recheck access here rather than treating a caller-provided list as proof.
create function public.list_recurring_series_lifecycle_context_v1(p_actor uuid, p_series_ids uuid[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(e.id, jsonb_build_object(
    'has_history', public.recurring_series_has_history_v1(e.id),
    'is_active', (not (e.recurrence_rule ? 'stopped_at')) and coalesce(
      nullif(e.recurrence_rule ->> 'end_date', '')::date >= wall.local_now::date, true),
    'scheduled_elapsed', case when e.recurrence_rule ? 'occurrence_count' then coalesce(
      public.recurring_calendar_ordinal_v1((e.recurrence_rule ->> 'anchor_date')::date,
        e.recurrence_rule ->> 'frequency', coalesce((e.recurrence_rule ->> 'interval')::integer, 1),
        least(nullif(e.recurrence_rule ->> 'end_date', '')::date,
          wall.local_now::date - case when wall.local_now::time <
            coalesce(nullif(e.recurrence_rule ->> 'due_time', '')::time, time '00:00') then 1 else 0 end)), 0) end,
    'effective_terms', case when e.recurrence_rule -> 'has_dated_terms' = 'true'::jsonb then (
      select coalesce(jsonb_agg(b.old_terms || jsonb_build_object('through_date', b.through_date)
        order by b.through_date), '[]'::jsonb)
      from public.recurring_reminder_term_boundaries b where b.series_id = e.id and b.old_terms <> '{}'::jsonb
    ) end
  )), '{}'::jsonb)
    from public.expenses e
    cross join lateral (select public.recurring_recipient_wall_now_v1(e.user_id, statement_timestamp()) as local_now) wall
    where (auth.uid() = p_actor or auth.jwt() ->> 'role' = 'service_role') and p_actor is not null
      and cardinality(p_series_ids) <= 100 and e.id = any(p_series_ids)
      and e.deleted_at is null and e.is_recurring is true
      and ((e.household_id is null and e.user_id = p_actor) or
        (e.household_id is not null and public.is_member_of_household(e.household_id, p_actor) is true
          and (e.user_id = p_actor or e.privacy_scope::text = 'full')))
  ;
$$;
revoke all on function public.list_recurring_series_lifecycle_context_v1(uuid,uuid[]) from public, anon;
grant execute on function public.list_recurring_series_lifecycle_context_v1(uuid,uuid[]) to authenticated, service_role;

create or replace function public.skip_recurring_occurrence_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text := coalesce(nullif(auth.jwt() ->> 'role', ''), nullif(current_setting('request.jwt.claim.role', true), ''), '');
  v_template public.expenses%rowtype;
  v_status text;
  v_rule jsonb;
begin
  if v_role <> 'service_role' or p_actor_user_id is null then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  select * into v_template from public.expenses where id = p_recurring_id and deleted_at is null
    and is_recurring is true and recurrence_rule is not null for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if (v_template.household_id is null and v_template.user_id is distinct from p_actor_user_id)
    or (v_template.household_id is not null and (
      public.is_member_of_household(v_template.household_id, p_actor_user_id) is not true
      or (v_template.user_id is distinct from p_actor_user_id and v_template.privacy_scope::text is distinct from 'full')
    )) then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  select status into v_status from public.recurring_occurrences where recurring_id = p_recurring_id
    and scheduled_occurrence_date = p_scheduled_occurrence_date for update;
  if v_status = 'skipped' then return jsonb_build_object('skipped', true); end if;
  if v_status in ('confirmed', 'completed_no_transaction') then raise exception 'OCCURRENCE_CONFLICT'; end if;
  if not public.recurring_occurrence_is_scheduled_v1(v_template.recurrence_rule, p_scheduled_occurrence_date) then
    raise exception 'OCCURRENCE_NOT_SCHEDULED';
  end if;
  insert into public.recurring_occurrences(recurring_id, scheduled_occurrence_date, status, confirmation_source,
    confirmed_by_user_id, was_skipped_before_confirmation)
    values (p_recurring_id, p_scheduled_occurrence_date, 'skipped', 'user', p_actor_user_id, true)
  on conflict (recurring_id, scheduled_occurrence_date) do update set status = 'skipped',
    confirmation_source = 'user', actual_transaction_id = null, paid_date = null, amount_cents = null,
    confirmed_at = null, confirmed_by_user_id = excluded.confirmed_by_user_id, was_skipped_before_confirmation = true;
  v_rule := v_template.recurrence_rule;
  update public.expenses set recurrence_rule = jsonb_set(v_rule, '{excluded_dates}',
    coalesce(v_rule -> 'excluded_dates', '[]'::jsonb) || to_jsonb(p_scheduled_occurrence_date))
  where id = p_recurring_id and not (coalesce(v_rule -> 'excluded_dates', '[]'::jsonb) ? p_scheduled_occurrence_date::text);
  delete from public.recurring_transaction_reminders_sent where expense_id = p_recurring_id
    and occurrence_date = p_scheduled_occurrence_date;
  delete from public.notification_events where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_recurring_id::text and payload ->> 'occurrence_date' = p_scheduled_occurrence_date::text;
  if (public.recurring_template_for_slot_v1(v_template, p_scheduled_occurrence_date)).recurrence_rule -> 'is_reminder' = 'true'::jsonb then
    insert into public.recurring_reminder_receipts(recurring_id, request_id, scheduled_date, operation, actor_id, fingerprint, outcome)
    values (p_recurring_id, 'skip:' || gen_random_uuid()::text, p_scheduled_occurrence_date, 'skip', p_actor_user_id,
      'skip', jsonb_build_object('status', 'skipped'));
  end if;
  return jsonb_build_object('skipped', true);
end;
$$;
revoke all on function public.skip_recurring_occurrence_v1(uuid,uuid,date) from public, anon, authenticated;
grant execute on function public.skip_recurring_occurrence_v1(uuid,uuid,date) to service_role;

create function public.convert_recurring_reminder_v1(
  p_actor uuid, p_series uuid, p_reminder boolean, p_cents bigint,
  p_expected_updated_at timestamptz, p_request_id text, p_financial_terms jsonb default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_series public.expenses%rowtype;
  v_rule jsonb;
  v_cutoff date;
  v_previous date;
  v_now timestamptz;
  v_wall timestamp;
  v_fingerprint jsonb := jsonb_build_array(p_actor,p_reminder,p_cents,p_expected_updated_at,p_financial_terms);
  v_receipt public.recurring_reminder_term_boundaries%rowtype;
  v_result jsonb;
  v_currency text;
  v_category text;
  v_account uuid;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor is null then
    raise exception 'OCCURRENCE_UNAUTHORIZED';
  end if;
  if coalesce(current_setting('moneko.recurring_reminder_conversion', true), '') <> 'on' then
    raise exception 'RECURRING_WRITES_DISABLED';
  end if;
  if nullif(btrim(p_request_id), '') is null or char_length(p_request_id) > 128
    or p_reminder is null or p_cents is null or (p_reminder and p_cents <> 0)
    or (not p_reminder and p_cents <= 0) then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;

  select * into v_series from public.expenses where id = p_series and is_recurring is true
    and deleted_at is null and recurrence_rule is not null for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if (v_series.household_id is null and v_series.user_id is distinct from p_actor)
    or (v_series.household_id is not null and (
      public.is_member_of_household(v_series.household_id, p_actor) is not true
      or (v_series.user_id is distinct from p_actor and v_series.privacy_scope::text is distinct from 'full')
    )) then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;

  select * into v_receipt from public.recurring_reminder_term_boundaries
    where series_id = p_series and request_id = p_request_id;
  if found then
    if v_receipt.request_fingerprint = v_fingerprint then return v_receipt.result; end if;
    raise exception 'OCCURRENCE_CONFLICT';
  end if;
  if v_series.updated_at is distinct from p_expected_updated_at then raise exception 'OCCURRENCE_CONFLICT'; end if;
  v_rule := v_series.recurrence_rule;
  if v_rule ? 'stopped_at' or v_series.split_group_id is not null or v_series.provider_fields ->> 'source' = 'plaid_recurring_template'
    or coalesce(v_rule -> 'is_reminder' = 'true'::jsonb, false) = p_reminder then
    raise exception 'OCCURRENCE_CONVERSION_NOT_ELIGIBLE';
  end if;
  if not p_reminder then
    v_currency := upper(btrim(p_financial_terms ->> 'currency'));
    v_category := nullif(btrim(p_financial_terms ->> 'category'), '');
    if v_currency is null or char_length(v_currency) <> 3 or translate(v_currency, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', '') <> ''
      or v_category is null or char_length(v_category) > 255 then
      raise exception 'OCCURRENCE_INVALID_INPUT';
    end if;
    begin
      v_account := (p_financial_terms ->> 'account_id')::uuid;
    exception when invalid_text_representation then raise exception 'OCCURRENCE_INVALID_INPUT';
    end;
    if v_account is not null then
      perform 1 from public.accounts a where a.id = v_account and not a.is_archived
        and upper(a.currency) = v_currency and a.household_id is not distinct from v_series.household_id
        and (v_series.household_id is not null or a.user_id = v_series.user_id) for share;
      if not found then raise exception 'OCCURRENCE_ACCOUNT_SCOPE_MISMATCH'; end if;
    end if;
  end if;
  v_now := clock_timestamp();
  v_wall := public.recurring_recipient_wall_now_v1(v_series.user_id, v_now);
  v_cutoff := v_wall::date - case when v_wall::time <
    coalesce(nullif(v_rule ->> 'due_time', '')::time, time '00:00') then 1 else 0 end;
  select max(through_date) into v_previous from public.recurring_reminder_term_boundaries
    where series_id = p_series and old_terms <> '{}'::jsonb;

  perform set_config('moneko.recurring_conversion_series', p_series::text, true);
  update public.expenses e set
    recurrence_rule = (v_rule - 'is_reminder' - 'projection_enabled') ||
      case when p_reminder then '{"is_reminder":true,"projection_enabled":false}'::jsonb else '{}'::jsonb end
      || '{"has_dated_terms":true}'::jsonb,
    amount_cents = p_cents, account_id = v_account, updated_at = v_now,
    category = coalesce(v_category, v_series.category), currency = coalesce(v_currency, v_series.currency)
  where e.id = p_series returning jsonb_build_object('id', e.id, 'recurrence_rule', e.recurrence_rule,
    'amount_cents', e.amount_cents, 'updated_at', e.updated_at, 'category', e.category,
    'currency', e.currency, 'account_id', e.account_id) into v_result;
  perform set_config('moneko.recurring_conversion_series', '', true);

  insert into public.recurring_reminder_term_boundaries values (p_series,p_request_id,v_cutoff,
    case when v_previous is null or v_cutoff > v_previous then jsonb_build_object(
      'amount_cents',v_series.amount_cents,'account_id',v_series.account_id,
      'recurrence_rule',v_rule - 'excluded_dates') || coalesce((select jsonb_object_agg(key,value)
        from jsonb_each(to_jsonb(v_series)) where key in ('currency','category','merchant',
          'merchant_id','merchant_structured_name','raw_text','type','source','analytics_class',
          'analytics_is_final','analytics_spending_multiplier','analytics_counts_toward_income')), '{}'::jsonb)
      else '{}'::jsonb end, v_fingerprint,v_result);

  delete from public.notification_events where event_type = 'recurring_reminder' and is_sent is false
    and payload ->> 'expense_id' = p_series::text and payload ->> 'occurrence_date' > v_cutoff::text;
  delete from public.recurring_transaction_reminders_sent where expense_id = p_series and occurrence_date > v_cutoff;
  return v_result;
end;
$$;

do $$
declare
  v_definition text;
  v_anchor constant text := 'case p_operation';
begin
  v_definition := pg_get_functiondef('public.dispatch_recurring_lifecycle_v1(text,jsonb)'::regprocedure);
  if position(v_anchor in v_definition) = 0 then raise exception 'Unexpected recurring dispatcher definition'; end if;
  execute replace(v_definition, v_anchor, v_anchor || $branch$
    when 'convert_recurring_reminder_v1' then
      return public.convert_recurring_reminder_v1((p_args ->> 'p_actor')::uuid,
        (p_args ->> 'p_series')::uuid, (p_args ->> 'p_reminder')::boolean,
        (p_args ->> 'p_cents')::bigint, (p_args ->> 'p_expected_updated_at')::timestamptz,
        p_args ->> 'p_request_id', p_args -> 'p_financial_terms');
$branch$);
end;
$$;

revoke all on function public.convert_recurring_reminder_v1(uuid,uuid,boolean,bigint,timestamptz,text,jsonb)
  from public, anon, authenticated, service_role;

do $$
declare
  v_definition text;
  v_anchor constant text := 'if tg_op = ''UPDATE'' and v_reminder is distinct from';
  v_actual_copy constant text := '(to_jsonb(v_template) - ''id''';
begin
  v_definition := pg_get_functiondef('public.guard_recurring_reminder_template_v1()'::regprocedure);
  if position(v_anchor in v_definition) = 0 then raise exception 'Unexpected reminder guard definition'; end if;
  execute replace(v_definition, v_anchor, 'if tg_op = ''UPDATE'' and not coalesce('
    || 'current_setting(''moneko.recurring_conversion_series'', true) = new.id::text and current_user = '
    || '(select pg_get_userbyid(proowner) from pg_proc where oid = '
    || '''public.convert_recurring_reminder_v1(uuid,uuid,boolean,bigint,timestamptz,text,jsonb)''::regprocedure), false) '
    || 'and v_reminder is distinct from');

  v_definition := pg_get_functiondef('public.guard_recurring_reminder_template_v1()'::regprocedure);
  execute replace(v_definition, 'if not v_reminder then return new; end if;', $guard$
    if tg_op = 'UPDATE' and old.recurrence_rule -> 'has_dated_terms' = 'true'::jsonb then
      if new.recurrence_rule is null or new.is_recurring is not true
        or new.household_id is distinct from old.household_id
        or new.user_id is distinct from old.user_id
        or new.date is distinct from old.date
        or (to_jsonb(new) -> 'type') is distinct from (to_jsonb(old) -> 'type')
        or exists (select 1 from unnest(array['anchor_date', 'frequency', 'due_time']) as field(key)
          where new.recurrence_rule ->> key is distinct from old.recurrence_rule ->> key)
        or coalesce(new.recurrence_rule ->> 'interval', '1') is distinct from coalesce(old.recurrence_rule ->> 'interval', '1')
      then raise exception 'OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED'; end if;
      if new.recurrence_rule ->> 'end_date' is distinct from old.recurrence_rule ->> 'end_date'
        and not coalesce(current_setting('moneko.recurring_stop_series', true) = new.id::text and current_user =
          pg_get_userbyid((select proowner from pg_proc where oid = 'public.stop_recurring_series_v1(uuid,uuid)'::regprocedure)), false)
        and not coalesce(current_setting('moneko.recurring_count_series', true) = new.id::text and current_user =
          pg_get_userbyid((select proowner from pg_proc where oid = 'public.set_recurring_count_v1(uuid,uuid,integer,timestamptz)'::regprocedure)), false)
      then raise exception 'OCCURRENCE_HISTORICAL_SCHEDULE_LOCKED'; end if;
      new.recurrence_rule := new.recurrence_rule || '{"has_dated_terms":true}'::jsonb;
    end if;
    new.recurrence_rule := new.recurrence_rule - 'effective_terms';
    if not v_reminder then return new; end if;
$guard$);

  v_definition := pg_get_functiondef('public.complete_recurring_reminder_v1(uuid,uuid,date,date,text,text)'::regprocedure);
  if position('v_rule := v_series.recurrence_rule;' in v_definition) = 0 then raise exception 'Unexpected reminder completion definition'; end if;
  execute replace(replace(v_definition,
    'if v_rule -> ''is_reminder'' is distinct from ''true''::jsonb or v_series.amount_cents <> 0 then',
    'if (public.recurring_template_for_slot_v1(v_series,p_scheduled)).recurrence_rule -> ''is_reminder'' is distinct from ''true''::jsonb then'),
    'p_scheduled + coalesce(nullif(v_rule ->> ''due_time'', '''')::time',
    'p_scheduled + coalesce(nullif((public.recurring_template_for_slot_v1(v_series,p_scheduled)).recurrence_rule ->> ''due_time'', '''')::time');

  v_definition := pg_get_functiondef(
    'public.confirm_recurring_occurrence_v1(uuid,uuid,date,date,bigint,uuid,text,text,jsonb,uuid,boolean,uuid,text)'::regprocedure);
  if position('raise exception ''OCCURRENCE_NOT_FINANCIAL''' in v_definition) = 0 then raise exception 'Unexpected recurring confirmation guard'; end if;
  if position(v_actual_copy in v_definition) = 0 then raise exception 'Unexpected financial template copy'; end if;
  v_definition := replace(v_definition, v_actual_copy,
    '(to_jsonb(public.recurring_template_for_slot_v1(v_template,p_scheduled_occurrence_date)) - ''id''');
  v_definition := replace(v_definition, '''merchant'', nullif(btrim(p_merchant), ''''), ''raw_text''',
    '''merchant'', case when v_template.recurrence_rule -> ''has_dated_terms'' = ''true''::jsonb then '
    || '(public.recurring_template_for_slot_v1(v_template,p_scheduled_occurrence_date)).merchant '
    || 'else nullif(btrim(p_merchant), '''') end, ''raw_text''');
  v_definition := replace(v_definition, 'upper(v_template.currency)',
    'upper((public.recurring_template_for_slot_v1(v_template,p_scheduled_occurrence_date)).currency)');
  execute replace(v_definition, 'if v_template.recurrence_rule -> ''is_reminder'' = ''true''::jsonb then',
    'if (public.recurring_template_for_slot_v1(v_template,p_scheduled_occurrence_date)).recurrence_rule -> ''is_reminder'' = ''true''::jsonb '
    || 'or (p_update_future_amount and exists (select 1 from public.recurring_reminder_term_boundaries b '
    || 'where b.series_id = v_template.id and b.through_date >= p_scheduled_occurrence_date and b.old_terms <> ''{}''::jsonb)) then');

  -- Put this after the duplicate return so an existing successful payment can
  -- still be acknowledged, but never let a stale client default a new posting.
  v_definition := pg_get_functiondef(
    'public.confirm_recurring_occurrence_v1(uuid,uuid,date,date,bigint,uuid,text,text,jsonb,uuid,boolean,uuid,text)'::regprocedure);
  if position('  insert into public.expenses' in v_definition) = 0 then raise exception 'Unexpected financial insert'; end if;
  execute replace(v_definition, '  insert into public.expenses', $check$
  if v_template.recurrence_rule -> 'has_dated_terms' = 'true'::jsonb
    and not coalesce(current_setting('moneko.dated_confirmation_series', true) = v_template.id::text, false)
    and (p_amount_cents, p_account_id) is distinct from (
      (public.recurring_template_for_slot_v1(v_template,p_scheduled_occurrence_date)).amount_cents,
      (public.recurring_template_for_slot_v1(v_template,p_scheduled_occurrence_date)).account_id
    ) then raise exception 'OCCURRENCE_HISTORICAL_TERMS_REQUIRED'; end if;
  insert into public.expenses$check$);

  v_definition := pg_get_functiondef(
    'public.update_recurring_occurrence_v1(uuid,uuid,date,date,bigint,uuid,text,text,boolean)'::regprocedure);
  if position('upper(v_template.currency)' in v_definition) = 0
    or position('if p_update_future_amount then update public.expenses' in v_definition) = 0 then
    raise exception 'Unexpected financial occurrence edit definition';
  end if;
  v_definition := replace(v_definition, 'upper(v_template.currency)', 'upper(v_actual.currency)');
  execute replace(v_definition, 'if p_update_future_amount then update public.expenses',
    'if p_update_future_amount and not exists (select 1 from public.recurring_reminder_term_boundaries b '
    || 'where b.series_id = v_template.id and b.through_date >= p_scheduled_occurrence_date and b.old_terms <> ''{}''::jsonb) '
    || 'then update public.expenses');
end;
$$;

-- A selected slot's terms are a compare-and-set precondition for an explicit
-- amount/wallet override. The template lock also fences concurrent conversion.
create function public.confirm_recurring_occurrence_with_terms_v1(
  p_actor_user_id uuid, p_recurring_id uuid, p_scheduled_occurrence_date date, p_paid_date date,
  p_amount_cents bigint, p_account_id uuid, p_merchant text, p_description text, p_custom_splits jsonb,
  p_payer_user_id uuid, p_update_future_amount boolean, p_client_record_id uuid, p_idempotency_key text,
  p_expected_terms jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_series public.expenses%rowtype;
  v_terms public.expenses%rowtype;
  v_result jsonb;
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' or p_actor_user_id is null then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  select * into v_series from public.expenses where id = p_recurring_id and deleted_at is null and is_recurring is true for update;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;
  if (v_series.household_id is null and v_series.user_id is distinct from p_actor_user_id)
    or (v_series.household_id is not null and (public.is_member_of_household(v_series.household_id, p_actor_user_id) is not true
      or (v_series.user_id is distinct from p_actor_user_id and v_series.privacy_scope::text is distinct from 'full')))
  then raise exception 'OCCURRENCE_UNAUTHORIZED'; end if;
  v_terms := public.recurring_template_for_slot_v1(v_series,p_scheduled_occurrence_date);
  -- The category comes from v_terms in the insert; clients cannot override it.
  if (p_expected_terms - 'category') is distinct from jsonb_build_object('amount_cents', v_terms.amount_cents,
      'currency', upper(v_terms.currency), 'account_id', v_terms.account_id)
    and not exists (select 1 from public.recurring_occurrences o where o.recurring_id = p_recurring_id
      and o.scheduled_occurrence_date = p_scheduled_occurrence_date and o.status = 'confirmed')
  then raise exception 'OCCURRENCE_HISTORICAL_TERMS_REQUIRED'; end if;
  perform set_config('moneko.dated_confirmation_series', p_recurring_id::text, true);
  v_result := public.confirm_recurring_occurrence_v1(p_actor_user_id,p_recurring_id,p_scheduled_occurrence_date,
    p_paid_date,p_amount_cents,p_account_id,p_merchant,p_description,p_custom_splits,p_payer_user_id,p_update_future_amount,
    p_client_record_id,p_idempotency_key);
  perform set_config('moneko.dated_confirmation_series', '', true);
  return v_result;
end;
$$;
revoke all on function public.confirm_recurring_occurrence_with_terms_v1(uuid,uuid,date,date,bigint,uuid,text,text,jsonb,uuid,boolean,uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.confirm_recurring_occurrence_with_terms_v1(uuid,uuid,date,date,bigint,uuid,text,text,jsonb,uuid,boolean,uuid,text,jsonb) to service_role;

create or replace function public.list_recurring_occurrences_v2(
  p_actor_user_id uuid, p_recurring_id uuid, p_before_scheduled_date date default null, p_limit integer default 50
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_template public.expenses%rowtype;
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_latest date;
  v_candidate date;
  v_pending date[] := '{}';
  v_exclusions jsonb;
  v_oldest_stored date;
begin
  v_template := public.recurring_read_template_v1(p_actor_user_id, p_recurring_id);
  v_latest := public.recurring_latest_actionable_occurrence_v1(p_actor_user_id, v_template.id, v_template.recurrence_rule);
  v_exclusions := coalesce(v_template.recurrence_rule -> 'excluded_dates', '[]'::jsonb);
  select o.scheduled_occurrence_date into v_oldest_stored from public.recurring_occurrences o
  where o.recurring_id = p_recurring_id and (p_before_scheduled_date is null or o.scheduled_occurrence_date < p_before_scheduled_date)
  order by o.scheduled_occurrence_date desc offset v_limit limit 1;
  if v_latest is not null then
    v_candidate := public.recurring_previous_occurrence_on_or_before_v1(v_template.recurrence_rule,
      least(v_latest, p_before_scheduled_date - 1));
  end if;
  -- Seek directly to the cursor; inspect older slots only until this page is full.
  while v_candidate is not null and cardinality(v_pending) <= v_limit
    and (v_oldest_stored is null or v_candidate > v_oldest_stored) loop
    if not (v_exclusions ? v_candidate::text) and not exists (
      select 1 from public.recurring_occurrences o
      where o.recurring_id = p_recurring_id and o.scheduled_occurrence_date = v_candidate
    ) then v_pending := array_append(v_pending, v_candidate); end if;
    v_candidate := public.recurring_previous_occurrence_on_or_before_v1(v_template.recurrence_rule, v_candidate - 1);
  end loop;

  return (
    with stored as (
      select o.scheduled_occurrence_date as day,
        to_jsonb(o) - 'request_fingerprint' - 'idempotency_key' as row_data
      from public.recurring_occurrences o where o.recurring_id = p_recurring_id
        and (p_before_scheduled_date is null or o.scheduled_occurrence_date < p_before_scheduled_date)
      order by o.scheduled_occurrence_date desc limit v_limit + 1
    ), page as materialized (
      select * from (
        select * from stored
        union all
        select pending.day, jsonb_build_object('id', 'pending:' || p_recurring_id::text || ':' || pending.day::text,
          'recurring_id', p_recurring_id, 'scheduled_occurrence_date', pending.day,
          'status', 'pending', 'was_skipped_before_confirmation', false)
        from unnest(v_pending) pending(day)
      ) timeline order by day desc limit v_limit + 1
    ), visible as (
      select * from page order by day desc limit v_limit
    ), resolved as materialized (
      select v.day, v.row_data, public.recurring_template_for_slot_v1(v_template, v.day) as terms from visible v
    ) select jsonb_build_object(
      'items', coalesce((select jsonb_agg(r.row_data || jsonb_build_object(
        'is_reminder', case r.row_data ->> 'status'
          when 'confirmed' then false
          when 'completed_no_transaction' then true
          else coalesce((r.terms).recurrence_rule -> 'is_reminder' = 'true'::jsonb, false) end,
        'effective_account_id', (r.terms).account_id,
        'effective_category', (r.terms).category,
        'effective_merchant', (r.terms).merchant,
        'effective_notes', to_jsonb(r.terms) -> 'raw_text',
        'effective_due_time', (r.terms).recurrence_rule ->> 'due_time',
        'can_complete_reminder', coalesce(r.row_data ->> 'status' = 'pending'
          and (r.terms).recurrence_rule -> 'is_reminder' = 'true'::jsonb
          and public.recurring_occurrence_is_scheduled_v1(v_template.recurrence_rule, r.day)
          and not (v_exclusions ? r.day::text)
          and r.day + coalesce(nullif((r.terms).recurrence_rule ->> 'due_time','')::time, time '00:00')
            <= public.recurring_recipient_wall_now_v1(v_template.user_id, statement_timestamp()), false),
        'amount_cents', case when r.row_data ->> 'status' = 'pending' then to_jsonb(nullif((r.terms).amount_cents,0))
          else r.row_data -> 'amount_cents' end,
        'currency', case when r.row_data ->> 'status' = 'pending' then to_jsonb(upper((r.terms).currency))
          else r.row_data -> 'currency' end
      ) order by r.day desc) from resolved r), '[]'::jsonb),
      'has_more', (select count(*) > v_limit from page),
      'next_cursor', case when (select count(*) > v_limit from page) then (select min(day) from visible) end
    )
  );
end;
$$;
revoke all on function public.list_recurring_occurrences_v2(uuid,uuid,date,integer) from public, anon, authenticated;
grant execute on function public.list_recurring_occurrences_v2(uuid,uuid,date,integer) to service_role;

create or replace function public.tag_nonfinancial_recurring_notification_v1()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_slot date;
  v_template public.expenses%rowtype;
  v_terms public.expenses%rowtype;
begin
  begin
    v_slot := (new.payload ->> 'occurrence_date')::date;
    select * into v_template from public.expenses
    where id = (new.payload ->> 'expense_id')::uuid and is_recurring is true and deleted_at is null;
  exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then
    return new;
  end;
  if v_template.id is null or v_slot is null then return new; end if;
  v_terms := public.recurring_template_for_slot_v1(v_template, v_slot);
  new.payload := new.payload || jsonb_build_object(
    'is_reminder', coalesce(v_terms.recurrence_rule -> 'is_reminder' = 'true'::jsonb, false),
    'amount_cents', v_terms.amount_cents, 'currency', v_terms.currency, 'category', v_terms.category);
  return new;
end;
$$;

create function public.is_recurring_reminder_deliverable_v1(p_event_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(auth.jwt() ->> 'role' = 'service_role', false) and exists (
    select 1 from public.notification_events n
    join public.expenses e on e.id::text = n.payload ->> 'expense_id'
    where n.id = p_event_id and n.event_type = 'recurring_reminder' and n.is_sent is false
      and e.deleted_at is null and e.is_recurring is true
      and public.recurring_occurrence_is_scheduled_v1(e.recurrence_rule,
        case when n.payload ->> 'occurrence_date' is not null then (n.payload ->> 'occurrence_date')::date end)
      and not (coalesce(e.recurrence_rule -> 'excluded_dates', '[]'::jsonb) ? (n.payload ->> 'occurrence_date'))
      and not exists (select 1 from public.recurring_occurrences o
        where o.recurring_id = e.id and o.scheduled_occurrence_date::text = n.payload ->> 'occurrence_date'
          and o.status in ('confirmed', 'skipped', 'completed_no_transaction'))
  );
$$;
revoke all on function public.is_recurring_reminder_deliverable_v1(uuid) from public, anon, authenticated;
grant execute on function public.is_recurring_reminder_deliverable_v1(uuid) to service_role;

-- The main projection RPC remains SECURITY INVOKER and retains expenses RLS.
-- Only the historical payload lookup crosses the private boundary table.
create function public.recurring_financial_slot_terms_v1(p_actor uuid, p_series uuid, p_date date)
returns table (amount_cents bigint, currency text, category text, raw_text text, account_id uuid)
language sql stable security definer set search_path = '' as $$
  with resolved as materialized (
    select public.recurring_template_for_slot_v1(e, p_date) as terms
    from public.expenses e where e.id = p_series and e.deleted_at is null and e.is_recurring is true
      and (auth.uid() = p_actor or coalesce(auth.jwt() ->> 'role' = 'service_role', false))
      and ((e.household_id is null and e.user_id = p_actor) or
        (e.household_id is not null and public.is_member_of_household(e.household_id, p_actor) is true
          and (e.user_id = p_actor or e.privacy_scope::text = 'full')))
  )
  select (terms).amount_cents, upper((terms).currency), (terms).category,
    (terms).raw_text, (terms).account_id from resolved
  where (terms).amount_cents > 0
    and (terms).recurrence_rule -> 'is_reminder' is distinct from 'true'::jsonb
    and (terms).recurrence_rule -> 'projection_enabled' is distinct from 'false'::jsonb;
$$;
revoke all on function public.recurring_financial_slot_terms_v1(uuid,uuid,date) from public, anon;
grant execute on function public.recurring_financial_slot_terms_v1(uuid,uuid,date) to authenticated, service_role;

create or replace function public.get_projected_scoped_recurring_expenses_v1(
  p_user_id uuid, p_scope text, p_household_id uuid default null, p_currency text default null,
  p_range_start date default null, p_range_end date default null
) returns table (
  id text, recurring_id uuid, date date, amount_cents bigint, currency text, category text,
  household_id uuid, user_id uuid, split_group_id uuid, raw_text text, created_at timestamptz,
  updated_at timestamptz, type text, is_recurring boolean, account_id uuid
)
language sql stable security invoker set search_path = '' as $$
  with candidates as (
    select e.*, s.day, e.recurrence_rule -> 'has_dated_terms' = 'true'::jsonb as has_dated_terms
    from public.expenses e
    cross join lateral public.project_recurring_occurrence_dates_v1(
      greatest(coalesce(nullif(e.recurrence_rule ->> 'anchor_date', '')::date, e.date), e.date),
      e.recurrence_rule ->> 'frequency', greatest(coalesce(nullif(e.recurrence_rule ->> 'interval', '')::integer, 1), 1),
      p_range_start, p_range_end, nullif(e.recurrence_rule ->> 'end_date', '')::date,
      case when jsonb_typeof(e.recurrence_rule -> 'excluded_dates') = 'array' then
        array(select value::date from jsonb_array_elements_text(e.recurrence_rule -> 'excluded_dates')) else '{}'::date[] end
    ) s(day)
    where e.is_recurring is true and e.deleted_at is null and e.provider is null and e.bank_account_id is null
      and case lower(coalesce(nullif(trim(p_scope), ''), 'personal'))
        when 'personal' then e.user_id = p_user_id and e.household_id is null
        when 'portfolio' then e.user_id = p_user_id and e.household_id = p_household_id
        when 'household' then e.household_id = p_household_id else false end
      and (e.recurrence_rule -> 'has_dated_terms' = 'true'::jsonb or
        (lower(coalesce(e.recurrence_rule ->> 'projection_enabled','true')) <> 'false'
          and e.recurrence_rule -> 'is_reminder' is distinct from 'true'::jsonb
          and e.amount_cents <> 0 and (p_currency is null or upper(e.currency) = upper(p_currency))))
      and not exists (select 1 from public.recurring_occurrences o
        where o.recurring_id = e.id and o.scheduled_occurrence_date = s.day
          and o.status in ('confirmed', 'skipped', 'completed_no_transaction'))
  ), terms as (
    select c.id, c.day, c.household_id, c.user_id, c.split_group_id, c.created_at, c.updated_at,
      lower(coalesce(c.type::text, 'expense')) as type, false as dated,
      abs(c.amount_cents) as amount_cents, upper(c.currency) as currency, c.category, c.raw_text, c.account_id
    from candidates c where c.has_dated_terms is not true
    union all
    select c.id, c.day, c.household_id, c.user_id, c.split_group_id, c.created_at, c.updated_at,
      lower(coalesce(c.type::text, 'expense')), true,
      t.amount_cents, t.currency, t.category, t.raw_text, t.account_id
    from candidates c cross join lateral public.recurring_financial_slot_terms_v1(p_user_id, c.id, c.day) t
    where c.has_dated_terms is true and (p_currency is null or t.currency = upper(p_currency))
  )
  select public.build_projected_recurring_expense_id_v1(t.id::text, t.day), t.id, t.day, t.amount_cents,
    t.currency, t.category, t.household_id, t.user_id, t.split_group_id, t.raw_text, t.created_at,
    t.updated_at, t.type, false, t.account_id
  from terms t where not exists (select 1 from public.expenses a where a.deleted_at is null
    and coalesce(a.is_recurring, false) = false and (
      (a.parent_recurring_id = t.id and coalesce(a.scheduled_occurrence_date, a.date) = t.day)
      or (not t.dated and a.parent_recurring_id is null and a.date = t.day and upper(a.currency) = t.currency
        and lower(trim(coalesce(a.category,''))) = lower(trim(coalesce(t.category,'')))
        and abs(a.amount_cents) = t.amount_cents and a.household_id is not distinct from t.household_id
        and a.user_id is not distinct from t.user_id and a.split_group_id is not distinct from t.split_group_id
        and a.account_id is not distinct from t.account_id and lower(trim(coalesce(a.raw_text,''))) = lower(trim(coalesce(t.raw_text,'')))
        and lower(coalesce(a.type::text,'expense')) = t.type))
  );
$$;
