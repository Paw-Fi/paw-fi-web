-- Pockets V2: persistent Pocket configuration.
--
-- Monthly budgets/budget_envelopes rows stay the effective-dated configuration
-- store and the historical record. The configuration of an anchor month is its
-- own saved row; when persistence is active and a month at or after the
-- activation month has no row, the server continues the nearest earlier saved
-- month into it (same semantics as the existing "copy last month": lineage,
-- name, presentation, allocation, categories, rollover and currency policy are
-- kept; opening carry and carry override are cleared). Continued rows are
-- ordinary rows, so every released client, bot, widget and report reads them
-- without changes.
--
-- Safety boundaries:
--   * never before the activation month (historical gaps keep their behaviour)
--   * never after the reader's current financial-cycle anchor month
--   * never from a source month without Pockets (explicit removals stay removed)
--   * never over an existing row, including legacy custom-date keyed rows
--   * idempotent under the same advisory lock as save_pockets_month_v1
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- Copies one saved period onto a target anchor month.
--   p_target_budget_id null: create the target budget (continuation).
--   p_target_budget_id set: replace an untouched continued target
--   (propagation of a current-period edit).
-- Revision bumps inside the copy are suppressed and replaced by one explicit
-- bump whose value is recorded as continued_revision.
create or replace function public.pocket_copy_period_v1(
  p_source_budget_id uuid,
  p_target_month date,
  p_target_budget_id uuid default null
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_source public.budgets%rowtype;
  v_target_id uuid := p_target_budget_id;
  v_month date := date_trunc('month', p_target_month)::date;
  v_source_anchor date;
  v_currency text;
  v_scope_kind text;
  v_scope_id uuid;
  v_key text;
  v_previous_write_scope text;
  v_envelope record;
  v_new_envelope_id uuid;
  v_revision bigint;
  v_now timestamptz := now();
begin
  select * into v_source from public.budgets where id = p_source_budget_id;
  if not found then
    raise exception 'Unknown Pocket source period' using errcode = '22023';
  end if;
  v_source_anchor := date_trunc('month', v_source.period_month)::date;
  if v_month <= v_source_anchor then
    raise exception 'Pocket continuation only moves forward' using errcode = '22023';
  end if;
  v_currency := upper(v_source.currency);
  v_scope_kind := case when v_source.household_id is null then 'personal' else 'household' end;
  v_scope_id := coalesce(v_source.household_id, v_source.user_id);
  v_key := v_scope_kind || ':' || v_scope_id::text || ':' || v_currency || ':' || v_month::text;
  v_previous_write_scope := current_setting('moneko.pocket_write_scope', true);
  perform set_config('moneko.pocket_write_scope', v_key, true);

  if v_target_id is null then
    insert into public.budgets (
      user_id, household_id, period_month, currency, total_budget_cents,
      continued_from_budget_id, created_at, updated_at
    ) values (
      v_source.user_id, v_source.household_id, v_month, v_source.currency,
      v_source.total_budget_cents, v_source.id, v_now, v_now
    )
    on conflict do nothing
    returning id into v_target_id;
    if v_target_id is null then
      perform set_config('moneko.pocket_write_scope', coalesce(v_previous_write_scope, ''), true);
      return null;
    end if;
  else
    delete from public.budget_envelopes e where e.budget_id = v_target_id;
    update public.budgets b
    set total_budget_cents = v_source.total_budget_cents,
        continued_from_budget_id = v_source.id,
        updated_at = v_now
    where b.id = v_target_id;
  end if;

  for v_envelope in
    select e.*,
      coalesce(alloc.amount_cents, e.budget_amount_cents, 0)::bigint as base_cents,
      coalesce(alloc.carryover_policy, 'carryover') as policy
    from public.budget_envelopes e
    left join lateral (
      select a.amount_cents, a.carryover_policy
      from public.envelope_allocations a
      where a.envelope_id = e.id and a.period_month = v_source_anchor
      limit 1
    ) alloc on true
    where e.budget_id = v_source.id
      and upper(e.currency) = v_currency
    order by e.name, e.id
  loop
    insert into public.budget_envelopes (
      budget_id, user_id, household_id, name, budget_percentage, currency,
      icon, color, logo_url, budget_amount_cents, rollover_group_id,
      rollover_enabled, rollover_negative, rollover_cap_cents,
      opening_rollover_cents, carry_override_cents, currency_tracking,
      created_at, updated_at
    ) values (
      v_target_id, v_envelope.user_id, v_envelope.household_id, v_envelope.name,
      v_envelope.budget_percentage, v_envelope.currency, v_envelope.icon,
      v_envelope.color, v_envelope.logo_url, v_envelope.base_cents,
      v_envelope.rollover_group_id, v_envelope.rollover_enabled,
      v_envelope.rollover_negative, v_envelope.rollover_cap_cents,
      0, null, v_envelope.currency_tracking, v_now, v_now
    ) returning id into v_new_envelope_id;

    insert into public.envelope_allocations (
      envelope_id, period_month, amount_cents, carryover_policy, created_at, updated_at
    ) values (
      v_new_envelope_id, v_month, v_envelope.base_cents, v_envelope.policy, v_now, v_now
    );

    insert into public.envelope_category_links (envelope_id, category, created_at, updated_at)
    select v_new_envelope_id, l.category, v_now, v_now
    from public.envelope_category_links l
    where l.envelope_id = v_envelope.id
    on conflict (envelope_id, category) do nothing;
  end loop;

  insert into public.pocket_month_revisions as r (
    scope_kind, scope_id, currency, period_month, revision, updated_at
  ) values (v_scope_kind, v_scope_id, v_currency, v_month, 1, v_now)
  on conflict (scope_kind, scope_id, currency, period_month)
  do update set revision = r.revision + 1, updated_at = excluded.updated_at
  returning r.revision into v_revision;

  update public.budgets b set continued_revision = v_revision where b.id = v_target_id;
  perform set_config('moneko.pocket_write_scope', coalesce(v_previous_write_scope, ''), true);
  return v_target_id;
end;
$$;
revoke all on function public.pocket_copy_period_v1(uuid, date, uuid) from public, anon, authenticated;

create or replace function public.ensure_pocket_months_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_through_month date
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope text := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
  v_scope_kind text;
  v_scope_id uuid;
  v_from date;
  v_through date;
  v_currency text;
  v_month date;
  v_source_id uuid;
  v_count integer := 0;
begin
  if auth.role() is distinct from 'service_role'
     and (auth.uid() is null or auth.uid() is distinct from p_user_id) then
    raise exception 'Unauthorized Pocket continuation' using errcode = '42501';
  end if;
  if p_through_month is null then
    return 0;
  end if;
  if v_scope not in ('personal', 'portfolio', 'household')
     or (v_scope = 'personal' and p_household_id is not null)
     or (v_scope <> 'personal' and (p_household_id is null or not exists (
       select 1 from public.household_members m
       where m.household_id = p_household_id and m.user_id = p_user_id
     ))) then
    raise exception 'Unauthorized Pocket continuation scope' using errcode = '42501';
  end if;
  v_scope_kind := case when v_scope = 'personal' then 'personal' else 'household' end;
  v_scope_id := case when v_scope = 'personal' then p_user_id else p_household_id end;

  if not public.pocket_feature_writes_enabled_v1('persistent_pockets') then
    return 0;
  end if;
  v_from := public.pocket_feature_from_month_v1('persistent_pockets', v_scope_kind, v_scope_id);
  if v_from is null then
    return 0;
  end if;
  v_through := least(
    date_trunc('month', p_through_month)::date,
    public.pocket_current_anchor_month_v1(p_user_id)
  );
  if v_through < v_from then
    return 0;
  end if;
  -- Bound the work of a single read; a later read continues the remainder.
  v_from := greatest(v_from, (v_through - interval '36 months')::date);

  for v_currency in
    select distinct upper(b.currency)
    from public.budgets b
    where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
      and date_trunc('month', b.period_month)::date < v_through
    order by 1
  loop
    for v_month in
      select m::date from generate_series(v_from, v_through, interval '1 month') m
    loop
      if exists (
        select 1 from public.budgets b
        where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
          and upper(b.currency) = v_currency
          and date_trunc('month', b.period_month)::date = v_month
      ) then
        continue;
      end if;

      perform pg_advisory_xact_lock(hashtextextended(
        v_scope_kind || ':' || v_scope_id::text || ':' || v_currency || ':' || v_month::text, 0
      ));
      -- Re-check under the writer lock (concurrent devices or Space members).
      if exists (
        select 1 from public.budgets b
        where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
          and upper(b.currency) = v_currency
          and date_trunc('month', b.period_month)::date = v_month
      ) then
        continue;
      end if;

      v_source_id := null;
      select b.id into v_source_id
      from public.budgets b
      where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
        and upper(b.currency) = v_currency
        and date_trunc('month', b.period_month)::date < v_month
      order by date_trunc('month', b.period_month)::date desc,
        (b.period_month = date_trunc('month', b.period_month)::date) desc,
        b.updated_at desc nulls last, b.created_at desc nulls last, b.id
      limit 1;
      if v_source_id is null or not exists (
        select 1 from public.budget_envelopes e
        where e.budget_id = v_source_id and upper(e.currency) = v_currency
      ) then
        continue;
      end if;

      if public.pocket_copy_period_v1(v_source_id, v_month, null) is not null then
        v_count := v_count + 1;
      end if;
    end loop;
  end loop;
  return v_count;
end;
$$;
revoke all on function public.ensure_pocket_months_v1(uuid, text, uuid, date) from public, anon;
grant execute on function public.ensure_pocket_months_v1(uuid, text, uuid, date) to authenticated, service_role;

-- Read paths call this wrapper. Continuation is an optimisation of the read,
-- never a reason for the read to fail: read-only transactions (STABLE RPCs
-- through PostgREST), lock timeouts and unexpected errors fall back to the
-- pre-V2 behaviour for this request and are logged without financial data.
create or replace function public.ensure_pocket_months_safe_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_through_month date
) returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.pocket_feature_activations a
    where a.feature = 'persistent_pockets'
      and (
        a.scope_kind = 'global'
        or a.scope_id = case when lower(coalesce(p_scope, 'personal')) = 'personal'
          then p_user_id else p_household_id end
      )
  ) then
    return 0;
  end if;
  return public.ensure_pocket_months_v1(p_user_id, p_scope, p_household_id, p_through_month);
exception
  when read_only_sql_transaction or lock_not_available or deadlock_detected
    or serialization_failure or query_canceled then
    raise log 'pocket continuation skipped: %', sqlstate;
    return 0;
  when others then
    raise warning 'pocket continuation failed: %', sqlstate;
    return 0;
end;
$$;
revoke all on function public.ensure_pocket_months_safe_v1(uuid, text, uuid, date) from public, anon;
grant execute on function public.ensure_pocket_months_safe_v1(uuid, text, uuid, date) to authenticated, service_role;

-- Raises a coded, terminal error when new Pockets V2 state is not admitted
-- for a scope. Clients map the message code to an upgrade/unavailable state.
create or replace function public.assert_pocket_feature_write_v1(
  p_feature text, p_scope_kind text, p_scope_id uuid, p_month date
) returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.pocket_feature_writes_enabled_v1(p_feature)
     or not public.pocket_feature_active_v1(p_feature, p_scope_kind, p_scope_id, p_month) then
    raise exception 'POCKET_FEATURE_NOT_ACTIVE' using errcode = 'P0001',
      hint = p_feature;
  end if;
  if p_scope_kind = 'household'
     and not public.pocket_household_members_capable_v1(p_scope_id, 1) then
    raise exception 'POCKET_CLIENT_UPGRADE_REQUIRED' using errcode = 'P0001',
      hint = p_feature;
  end if;
end;
$$;
revoke all on function public.assert_pocket_feature_write_v1(text, text, uuid, date) from public, anon;
grant execute on function public.assert_pocket_feature_write_v1(text, text, uuid, date) to authenticated, service_role;

-- With persistence active the reminder would ask already-configured users to
-- review a plan that now continues automatically. Identical to
-- 20260910120000 except the final eligibility predicate.
CREATE OR REPLACE FUNCTION public.enqueue_pockets_month_review_notifications_v1()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_created INTEGER := 0;
BEGIN
  WITH latest_contacts AS (
    SELECT DISTINCT ON (contact.user_id)
      contact.user_id,
      CASE WHEN EXISTS (
        SELECT 1 FROM pg_timezone_names timezone_name
        WHERE timezone_name.name = NULLIF(TRIM(contact.preferred_timezone), '')
      ) THEN NULLIF(TRIM(contact.preferred_timezone), '') ELSE 'UTC' END AS timezone_name
    FROM public.user_contacts contact
    WHERE contact.user_id IS NOT NULL
    ORDER BY contact.user_id, contact.updated_at DESC NULLS LAST,
      contact.created_at DESC, contact.id DESC
  ), eligible_users AS (
    SELECT
      contact.user_id,
      contact.timezone_name,
      public.financial_cycle_start_for_month(
        (timezone(contact.timezone_name, now()))::date,
        public.user_financial_month_start_day(contact.user_id)
      ) AS cycle_start
    FROM latest_contacts contact
    WHERE (timezone(contact.timezone_name, now()))::time >= time '09:00'
      AND (timezone(contact.timezone_name, now()))::time < time '12:00'
      AND public.financial_cycle_start_for_month(
        (timezone(contact.timezone_name, now()))::date,
        public.user_financial_month_start_day(contact.user_id)
      ) = (timezone(contact.timezone_name, now()))::date
      AND NOT EXISTS (
        SELECT 1 FROM public.sharing_prefs preference
        WHERE preference.user_id = contact.user_id
          AND preference.household_id IS NULL
          AND preference.enable_nudges IS FALSE
      )
  ), candidates AS (
    SELECT eligible.user_id, eligible.timezone_name, eligible.cycle_start
    FROM eligible_users eligible
    WHERE NOT public.pocket_feature_active_v1(
        'persistent_pockets', 'personal', eligible.user_id, eligible.cycle_start
      )
      AND EXISTS (
      SELECT 1
      FROM public.budgets budget
      JOIN public.budget_envelopes envelope ON envelope.budget_id = budget.id
      WHERE date_trunc('month', budget.period_month)::date =
          date_trunc('month', eligible.cycle_start - interval '1 month')::date
        AND (
          (budget.household_id IS NULL AND budget.user_id = eligible.user_id)
          OR EXISTS (
            SELECT 1 FROM public.household_members member
            WHERE member.household_id = budget.household_id
              AND member.user_id = eligible.user_id
              AND member.role IN ('owner', 'admin')
          )
        )
    )
  ), inserted AS (
    INSERT INTO public.notification_events (user_id, event_type, payload)
    SELECT candidate.user_id, 'pockets_month_review', jsonb_build_object(
      'cycle_start', candidate.cycle_start,
      'financial_cycle_label',
        to_char(candidate.cycle_start, 'Mon FMDD') || ' - ' ||
        to_char(
          public.next_financial_cycle_start(
            candidate.cycle_start,
            public.user_financial_month_start_day(candidate.user_id)
          ) - 1,
          'Mon FMDD, YYYY'
        ),
      'expires_at',
        ((candidate.cycle_start + 1)::timestamp AT TIME ZONE candidate.timezone_name),
      'action', 'openPocketsPage'
    )
    FROM candidates candidate
    ON CONFLICT DO NOTHING
    RETURNING id
  )
  SELECT count(*) INTO v_created FROM inserted;

  RETURN jsonb_build_object('created', v_created);
END;
$$;

-- save_pockets_month_v1: identical to 20261203141500 except the marked V2
-- additions (currencyTracking, feature admission, current-period propagation).
create or replace function public.save_pockets_month_v1(
  p_user_id uuid,
  p_scope text,
  p_household_id uuid,
  p_period_month date,
  p_currency text,
  p_expected_revision bigint,
  p_mutation_id text,
  p_snapshot jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope text := lower(coalesce(nullif(trim(p_scope), ''), 'personal'));
  v_scope_kind text;
  v_scope_id uuid;
  v_period_month date;
  v_currency text;
  v_revision bigint;
  v_next_revision bigint;
  v_request jsonb;
  v_receipt jsonb;
  v_budget_id uuid;
  v_candidate_budget_id uuid;
  v_total_budget_cents bigint;
  v_pocket jsonb;
  v_pocket_id uuid;
  v_resolved_pocket_id uuid;
  v_pockets jsonb;
  v_categories jsonb;
  v_category text;
  v_delete_id uuid;
  v_deleted_ids jsonb;
  v_kept_ids uuid[] := array[]::uuid[];
  v_sibling_allocations jsonb;
  v_delete_result jsonb;
  v_replaced_ids jsonb := '[]'::jsonb;
  v_id_map jsonb := '{}'::jsonb;
  v_response jsonb;
  v_now timestamptz := now();
  v_previous_write_scope text;
  v_previous_override bigint;
  v_next_override bigint;
  v_local_date date;
  v_active_period date;
  v_start_day integer;
  v_rollover_enabled boolean;
  v_carry_changes jsonb := '[]'::jsonb;
  v_carry_only boolean := coalesce(p_snapshot -> 'carryOverridesOnly' = 'true'::jsonb, false);
  -- V2 additions
  v_next_tracking text;
  v_previous_tracking text;
  v_target record;
  v_propagated jsonb := '[]'::jsonb;
begin
  if auth.uid() is null or auth.uid() <> p_user_id then
    raise exception 'Pocket scope does not belong to the authenticated user'
      using errcode = '42501';
  end if;
  if p_period_month is null then
    raise exception 'Missing Pocket period' using errcode = '22023';
  end if;
  if p_expected_revision is null or p_expected_revision < 0 then
    raise exception 'Invalid expected Pocket revision' using errcode = '22023';
  end if;
  if p_mutation_id is null or length(trim(p_mutation_id)) = 0 or length(p_mutation_id) > 200 then
    raise exception 'Invalid Pocket mutation id' using errcode = '22023';
  end if;
  if p_snapshot is null or jsonb_typeof(p_snapshot) <> 'object'
     or jsonb_typeof(coalesce(p_snapshot -> 'pockets', '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_snapshot -> 'deletedPocketIds', '[]'::jsonb)) <> 'array' then
    raise exception 'Invalid Pocket snapshot' using errcode = '22023';
  end if;
  if v_scope not in ('personal', 'portfolio', 'household') then
    raise exception 'Invalid Pocket scope' using errcode = '22023';
  end if;
  if v_scope = 'personal' then
    if p_household_id is not null then
      raise exception 'Personal Pocket scope cannot include a household'
        using errcode = '22023';
    end if;
    v_scope_kind := 'personal';
    v_scope_id := p_user_id;
  else
    if p_household_id is null then
      raise exception 'Missing household id' using errcode = '22023';
    end if;
    if not public.is_member_of_household(p_household_id) then
      raise exception 'Not authorized to edit this household Pocket plan'
        using errcode = '42501';
    end if;
    v_scope_kind := 'household';
    v_scope_id := p_household_id;
  end if;

  -- Mobile sends the selected financial-cycle start (which can be any day of
  -- the month), while the canonical budget and allocation rows are keyed by
  -- the first day of the anchor calendar month. Match get_pockets_month_v3.
  v_period_month := date_trunc('month', p_period_month)::date;
  v_currency := upper(trim(coalesce(p_currency, '')));
  if v_currency !~ '^[A-Z]{3}$' then
    raise exception 'Invalid Pocket currency' using errcode = '22023';
  end if;
  v_total_budget_cents := coalesce((p_snapshot ->> 'totalBudgetCents')::bigint, 0);
  if v_total_budget_cents < 0 then
    raise exception 'Pocket budget cannot be negative' using errcode = '22023';
  end if;
  v_pockets := coalesce(p_snapshot -> 'pockets', '[]'::jsonb);
  v_deleted_ids := coalesce(p_snapshot -> 'deletedPocketIds', '[]'::jsonb);
  if v_carry_only and (
    jsonb_typeof(v_pockets) is distinct from 'array'
    or v_pockets = '[]'::jsonb
    or v_deleted_ids <> '[]'::jsonb
    or p_snapshot -> 'replaceMissingPockets' = 'true'::jsonb
  ) then
    raise exception 'Invalid carry-over edit' using errcode = '22023';
  end if;
  v_sibling_allocations := (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', item ->> 'id',
      'amountCents', coalesce((item ->> 'budgetAmountCents')::bigint, 0)
    )), '[]'::jsonb)
    from jsonb_array_elements(v_pockets) item
    where coalesce(item ->> 'id', '') ~* '^[0-9a-f-]{36}$'
  );

  -- Serialize reuse of an actor mutation key even if a malformed caller tries
  -- to submit the same key for two different Pocket scopes.
  perform pg_advisory_xact_lock(hashtextextended(
    'pocket-mutation:' || p_user_id::text || ':' || trim(p_mutation_id),
    0
  ));

  -- Serialize first creation and all later writes for the same persisted scope.
  perform pg_advisory_xact_lock(hashtextextended(
    v_scope_kind || ':' || v_scope_id::text || ':' || v_currency || ':' || v_period_month::text,
    0
  ));

  v_request := jsonb_build_object(
    'scope', v_scope,
    'householdId', p_household_id,
    'periodMonth', v_period_month,
    'currency', v_currency,
    'expectedRevision', p_expected_revision,
    'snapshot', p_snapshot
  );
  select mr.response_payload into v_receipt
  from public.pocket_month_mutation_receipts mr
  where mr.actor_id = p_user_id and mr.mutation_id = p_mutation_id
  for update;
  if found then
    if (select mr.request_payload
        from public.pocket_month_mutation_receipts mr
        where mr.actor_id = p_user_id and mr.mutation_id = p_mutation_id) <> v_request then
      raise exception 'Pocket mutation id was reused with a different request'
        using errcode = '22023';
    end if;
    return v_receipt;
  end if;

  if v_scope_kind = 'personal' then
    select b.id into v_budget_id
    from public.budgets b
    where b.user_id = p_user_id
      and b.household_id is null
      and upper(b.currency) = v_currency
      and b.period_month = v_period_month
    for no key update;
  elsif v_scope = 'portfolio' then
    select b.id into v_budget_id
    from public.budgets b
    where b.user_id = p_user_id
      and b.household_id = p_household_id
      and upper(b.currency) = v_currency
      and b.period_month = v_period_month
    for no key update;
  else
    select b.id into v_budget_id
    from public.budgets b
    where b.household_id = p_household_id
      and upper(b.currency) = v_currency
      and b.period_month = v_period_month
    for no key update;
  end if;

  -- Older clients sometimes stored the financial-cycle start date in
  -- budgets.period_month. When the active client supplies that exact budget
  -- row, normalize it inside this same revision-checked transaction instead
  -- of issuing an unversioned table update before the snapshot save.
  if v_budget_id is null
     and nullif(p_snapshot ->> 'budgetId', '') is not null then
    begin
      v_candidate_budget_id := (p_snapshot ->> 'budgetId')::uuid;
    exception when invalid_text_representation then
      v_candidate_budget_id := null;
    end;
    if v_candidate_budget_id is not null then
      if v_scope_kind = 'personal' then
        select b.id into v_budget_id
        from public.budgets b
        where b.id = v_candidate_budget_id
          and b.user_id = p_user_id
          and b.household_id is null
          and upper(b.currency) = v_currency
          and date_trunc('month', b.period_month)::date = v_period_month
        for no key update;
      else
        select b.id into v_budget_id
        from public.budgets b
        where b.id = v_candidate_budget_id
          and b.household_id = p_household_id
          and (v_scope <> 'portfolio' or b.user_id = p_user_id)
          and upper(b.currency) = v_currency
          and date_trunc('month', b.period_month)::date = v_period_month
        for no key update;
      end if;
    end if;
  end if;

  -- Lock extant financial rows before the revision row. A released table
  -- writer locks its edited row before its BEFORE trigger advances the token;
  -- using the same order avoids a row/revision deadlock with the CAS writer.
  -- NO KEY UPDATE also permits unrelated FK inserts to reach their revision
  -- trigger before they insert, rather than holding a parent-key lock.
  if v_budget_id is not null then
    perform e.id from public.budget_envelopes e
      where e.budget_id = v_budget_id order by e.id for no key update;
    perform a.id from public.envelope_allocations a
      join public.budget_envelopes e on e.id = a.envelope_id
      where e.budget_id = v_budget_id order by a.id for no key update of a;
    perform l.id from public.envelope_category_links l
      join public.budget_envelopes e on e.id = l.envelope_id
      where e.budget_id = v_budget_id order by l.id for no key update of l;
  end if;

  insert into public.pocket_month_revisions (
    scope_kind, scope_id, currency, period_month, revision, updated_at
  ) values (
    v_scope_kind, v_scope_id, v_currency, v_period_month, 0, v_now
  ) on conflict (scope_kind, scope_id, currency, period_month) do nothing;
  select r.revision into v_revision
  from public.pocket_month_revisions r
  where r.scope_kind = v_scope_kind
    and r.scope_id = v_scope_id
    and r.currency = v_currency
    and r.period_month = v_period_month
  for update;

  if v_revision <> p_expected_revision then
    return jsonb_build_object(
      'success', false,
      'code', 'REVISION_CONFLICT',
      'expectedRevision', p_expected_revision,
      'currentRevision', v_revision
    );
  end if;

  -- Table writers from released clients also advance revisions. Suppress
  -- only this snapshot's exact scope; other affected months still advance.
  v_previous_write_scope := current_setting('moneko.pocket_write_scope', true);
  perform set_config('moneko.pocket_write_scope',
    v_scope_kind || ':' || v_scope_id::text || ':' || v_currency || ':' || v_period_month::text,
    true);

  if v_carry_only then
    if v_budget_id is null then
      raise exception 'Carry-over requires an existing Pocket budget' using errcode = '22023';
    end if;
  else
    if v_budget_id is not null then
      update public.budgets set period_month = v_period_month, updated_at = v_now
        where id = v_budget_id and period_month <> v_period_month;
    end if;

    if v_budget_id is null then
      insert into public.budgets (
        user_id, household_id, currency, period_month,
        total_budget_cents, updated_at
      ) values (
        p_user_id,
        case when v_scope_kind = 'personal' then null else p_household_id end,
        v_currency,
        v_period_month,
        v_total_budget_cents,
        v_now
      ) returning id into v_budget_id;
    else
      update public.budgets
      set total_budget_cents = v_total_budget_cents,
          updated_at = v_now
      where id = v_budget_id;
    end if;

  end if;

  for v_pocket in select value from jsonb_array_elements(v_pockets)
  loop
    if jsonb_typeof(v_pocket) <> 'object'
       or (not v_carry_only and nullif(trim(v_pocket ->> 'name'), '') is null) then
      raise exception 'Pocket name is required' using errcode = '22023';
    end if;
    if coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0) < 0 then
      raise exception 'Pocket amount cannot be negative' using errcode = '22023';
    end if;
    if nullif(v_pocket ->> 'currency', '') is not null
       and upper(trim(v_pocket ->> 'currency')) <> v_currency then
      raise exception 'Pocket currency does not match its budget'
        using errcode = '22023';
    end if;

    v_pocket_id := null;
    if coalesce(v_pocket ->> 'id', '') !~ '^optimistic-' then
      begin
        v_pocket_id := nullif(v_pocket ->> 'id', '')::uuid;
      exception when invalid_text_representation then
        v_pocket_id := null;
      end;
    end if;

    if v_carry_only and (v_pocket_id is null or not (v_pocket ? 'carryOverrideCents')) then
      raise exception 'Carry-over requires an existing Pocket and an amount or reset'
        using errcode = '22023';
    end if;

    if v_pocket ? 'carryOverrideCents' then
      if jsonb_typeof(v_pocket -> 'carryOverrideCents') not in ('number', 'null') then
        raise exception 'Carry-over must be integer cents or null' using errcode = '22023';
      end if;
      v_next_override := (v_pocket ->> 'carryOverrideCents')::bigint;
      if v_next_override is not null and
         v_next_override not between -9007199254740991 and 9007199254740991 then
        raise exception 'Carry-over amount is outside the supported range' using errcode = '22023';
      end if;
      select e.carry_override_cents, e.rollover_enabled
        into v_previous_override, v_rollover_enabled
      from public.budget_envelopes e
      where e.id = v_pocket_id and e.budget_id = v_budget_id
      for update;
      if v_carry_only or v_next_override is distinct from v_previous_override then
        if not found or not coalesce(v_rollover_enabled, false) or
           not coalesce((v_pocket ->> 'rolloverEnabled')::boolean, true) then
          raise exception 'Carry-over requires an existing rollover-enabled Pocket' using errcode = '22023';
        end if;
        v_local_date := public.recurring_recipient_wall_now_v1(p_user_id, v_now)::date;
        v_start_day := public.user_financial_month_start_day(p_user_id);
        v_active_period := date_trunc('month', v_local_date)::date;
        if v_local_date < public.financial_cycle_start_for_month(v_active_period, v_start_day) then
          v_active_period := (v_active_period - interval '1 month')::date;
        end if;
        if v_active_period <> v_period_month then
          raise exception 'This carry-over edit belongs to a previous financial cycle' using errcode = '22023';
        end if;
        if v_next_override is distinct from v_previous_override then
          v_carry_changes := v_carry_changes || jsonb_build_array(jsonb_build_object(
            'pocketId', v_pocket_id,
            'previousOverrideCents', v_previous_override,
            'overrideCents', v_next_override,
            'calculationVersion', 2
          ));
        end if;
      end if;
    end if;

    if v_carry_only then
      update public.budget_envelopes e
      set carry_override_cents = v_next_override
      where e.id = v_pocket_id
        and e.budget_id = v_budget_id
        and upper(e.currency) = v_currency
        and (
          (v_scope_kind = 'personal' and e.user_id = p_user_id and e.household_id is null)
          or (v_scope_kind = 'household' and e.household_id = p_household_id)
        );
      if not found then
        raise exception 'Pocket does not belong to this budget scope' using errcode = '42501';
      end if;
      continue;
    end if;

    -- V2: optional per-Pocket currency policy. Absent key = unchanged, so
    -- released clients can never reset it. Enabling conversion is admitted
    -- only where multi-currency Pockets are active and every Space member's
    -- client can represent the result.
    v_next_tracking := null;
    if v_pocket ? 'currencyTracking' then
      if jsonb_typeof(v_pocket -> 'currencyTracking') not in ('string', 'null') then
        raise exception 'Invalid Pocket currency tracking' using errcode = '22023';
      end if;
      v_next_tracking := nullif(lower(trim(coalesce(v_pocket ->> 'currencyTracking', ''))), '');
      if v_next_tracking is not null and v_next_tracking not in ('base', 'all') then
        raise exception 'Invalid Pocket currency tracking' using errcode = '22023';
      end if;
      if v_next_tracking = 'all' then
        v_previous_tracking := null;
        if v_pocket_id is not null then
          select e.currency_tracking into v_previous_tracking
          from public.budget_envelopes e
          where e.id = v_pocket_id and e.budget_id = v_budget_id;
        end if;
        if v_previous_tracking is distinct from 'all' then
          perform public.assert_pocket_feature_write_v1(
            'multi_currency_pockets', v_scope_kind, v_scope_id, v_period_month
          );
        end if;
      end if;
    end if;

    if v_pocket_id is null then
      insert into public.budget_envelopes (
        user_id, budget_id, household_id, name, budget_amount_cents,
        currency, icon, color, logo_url, rollover_group_id, rollover_enabled,
        rollover_negative, rollover_cap_cents, opening_rollover_cents,
        currency_tracking, updated_at
      ) values (
        p_user_id,
        v_budget_id,
        case when v_scope_kind = 'personal' then null else p_household_id end,
        trim(v_pocket ->> 'name'),
        coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0),
        v_currency,
        nullif(v_pocket ->> 'icon', ''),
        nullif(v_pocket ->> 'color', ''),
        nullif(v_pocket ->> 'logoUrl', ''),
        coalesce(nullif(v_pocket ->> 'rolloverGroupId', '')::uuid, gen_random_uuid()),
        coalesce((v_pocket ->> 'rolloverEnabled')::boolean, false),
        coalesce((v_pocket ->> 'rolloverNegative')::boolean, false),
        nullif(v_pocket ->> 'rolloverCapCents', '')::bigint,
        coalesce((v_pocket ->> 'openingRolloverCents')::bigint, 0),
        v_next_tracking,
        v_now
      ) on conflict (budget_id, name) do update set
        currency_tracking = case
          when v_pocket ? 'currencyTracking' then excluded.currency_tracking
          else budget_envelopes.currency_tracking
        end,
        budget_amount_cents = excluded.budget_amount_cents,
        currency = excluded.currency,
        icon = excluded.icon,
        color = excluded.color,
        logo_url = excluded.logo_url,
        rollover_group_id = case
          when nullif(v_pocket ->> 'rolloverGroupId', '') is not null
            then excluded.rollover_group_id
          else budget_envelopes.rollover_group_id
        end,
        rollover_enabled = excluded.rollover_enabled,
        rollover_negative = excluded.rollover_negative,
        rollover_cap_cents = excluded.rollover_cap_cents,
        opening_rollover_cents = excluded.opening_rollover_cents,
        updated_at = excluded.updated_at
      returning id into v_resolved_pocket_id;
      if nullif(v_pocket ->> 'id', '') is not null then
        v_id_map := v_id_map || jsonb_build_object(v_pocket ->> 'id', v_resolved_pocket_id);
      end if;
    else
      update public.budget_envelopes e
      set user_id = case
            when v_scope_kind = 'personal' then p_user_id
            else e.user_id
          end,
          budget_id = v_budget_id,
          household_id = case when v_scope_kind = 'personal' then null else p_household_id end,
          name = trim(v_pocket ->> 'name'),
          budget_amount_cents = coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0),
          currency = v_currency,
          icon = case when v_pocket ? 'icon' then nullif(v_pocket ->> 'icon', '') else e.icon end,
          color = case when v_pocket ? 'color' then nullif(v_pocket ->> 'color', '') else e.color end,
          logo_url = case when v_pocket ? 'logoUrl' then nullif(v_pocket ->> 'logoUrl', '') else e.logo_url end,
          rollover_group_id = coalesce(nullif(v_pocket ->> 'rolloverGroupId', '')::uuid, e.rollover_group_id),
          rollover_enabled = case when v_pocket ? 'rolloverEnabled' then (v_pocket ->> 'rolloverEnabled')::boolean else e.rollover_enabled end,
          rollover_negative = case when v_pocket ? 'rolloverNegative' then (v_pocket ->> 'rolloverNegative')::boolean else e.rollover_negative end,
          rollover_cap_cents = case when v_pocket ? 'rolloverCapCents' then nullif(v_pocket ->> 'rolloverCapCents', '')::bigint else e.rollover_cap_cents end,
          opening_rollover_cents = case when v_pocket ? 'openingRolloverCents' then coalesce((v_pocket ->> 'openingRolloverCents')::bigint, 0) else e.opening_rollover_cents end,
          carry_override_cents = case when v_pocket ? 'carryOverrideCents' then v_next_override else e.carry_override_cents end,
          currency_tracking = case when v_pocket ? 'currencyTracking' then v_next_tracking else e.currency_tracking end,
          updated_at = v_now
      where e.id = v_pocket_id
        and e.budget_id = v_budget_id
        and (
          (
            v_scope_kind = 'personal'
            and e.user_id = p_user_id
            and e.household_id is null
          )
          or (
            v_scope_kind = 'household'
            and e.household_id = p_household_id
          )
        )
      returning e.id into v_resolved_pocket_id;
      if v_resolved_pocket_id is null then
        raise exception 'Pocket does not belong to this budget scope'
          using errcode = '42501';
      end if;
    end if;

    insert into public.envelope_allocations (
      envelope_id, period_month, amount_cents, carryover_policy, updated_at
    ) values (
      v_resolved_pocket_id,
      v_period_month,
      coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0),
      'carryover',
      v_now
    ) on conflict (envelope_id, period_month) do update set
      amount_cents = excluded.amount_cents,
      carryover_policy = case
        when v_pocket ? 'carryOverrideCents'
          then envelope_allocations.carryover_policy
        else excluded.carryover_policy
      end,
      updated_at = excluded.updated_at;
    v_kept_ids := array_append(v_kept_ids, v_resolved_pocket_id);

    if coalesce((p_snapshot ->> 'replaceCategories')::boolean, true) then
      delete from public.envelope_category_links l
      where l.envelope_id = v_resolved_pocket_id;
    end if;
    v_categories := coalesce(v_pocket -> 'categories', '[]'::jsonb);
    if jsonb_typeof(v_categories) <> 'array' then
      raise exception 'Pocket categories must be an array' using errcode = '22023';
    end if;
    for v_category in
      select distinct lower(trim(value #>> '{}'))
      from jsonb_array_elements(v_categories)
      where nullif(trim(value #>> '{}'), '') is not null
    loop
      insert into public.envelope_category_links (envelope_id, category, updated_at)
      values (v_resolved_pocket_id, v_category, v_now)
      on conflict (envelope_id, category) do update set updated_at = excluded.updated_at;
    end loop;
  end loop;

  if not v_carry_only then
    select coalesce(jsonb_agg(value), '[]'::jsonb)
    into v_deleted_ids
    from jsonb_array_elements(v_deleted_ids) value;
    for v_delete_id in
      select distinct nullif(value #>> '{}', '')::uuid
      from jsonb_array_elements(v_deleted_ids) value
      where coalesce(value #>> '{}', '') ~* '^[0-9a-f-]{36}$'
    loop
      v_delete_result := public.delete_pocket_envelope_with_allocations(
        v_delete_id,
        v_budget_id,
        v_period_month,
        v_sibling_allocations
      );
      if coalesce((v_delete_result ->> 'success')::boolean, false) = false then
        raise exception 'Pocket deletion failed: %', coalesce(v_delete_result ->> 'error', 'unknown error')
          using errcode = 'P0001';
      end if;
    end loop;

    if coalesce((p_snapshot ->> 'replaceMissingPockets')::boolean, false) then
      for v_delete_id in
        select e.id
        from public.budget_envelopes e
        where e.budget_id = v_budget_id
          and not (e.id = any(v_kept_ids))
        union
        select nullif(value #>> '{}', '')::uuid
        from jsonb_array_elements(v_deleted_ids) value
        where coalesce(value #>> '{}', '') ~* '^[0-9a-f-]{36}$'
      loop
        if exists (select 1 from public.budget_envelopes e where e.id = v_delete_id and e.budget_id = v_budget_id) then
          v_delete_result := public.delete_pocket_envelope_with_allocations(
            v_delete_id,
            v_budget_id,
            v_period_month,
            v_sibling_allocations
          );
          if coalesce((v_delete_result ->> 'success')::boolean, false) = false then
            raise exception 'Pocket replacement deletion failed: %', coalesce(v_delete_result ->> 'error', 'unknown error')
              using errcode = 'P0001';
          end if;
          v_replaced_ids := v_replaced_ids || jsonb_build_array(v_delete_id);
        end if;
      end loop;
    end if;

    -- The allocation-aware delete RPC may redistribute same-month sibling
    -- amounts. Re-apply the submitted snapshot after deletions so its explicit
    -- allocations remain authoritative within this same transaction.
    for v_pocket in select value from jsonb_array_elements(v_pockets)
    loop
      v_resolved_pocket_id := null;
      begin
        v_resolved_pocket_id := nullif(v_pocket ->> 'id', '')::uuid;
      exception when invalid_text_representation then
        v_resolved_pocket_id := nullif(v_id_map ->> (v_pocket ->> 'id'), '')::uuid;
      end;
      if v_resolved_pocket_id is null then
        v_resolved_pocket_id := nullif(v_id_map ->> (v_pocket ->> 'id'), '')::uuid;
      end if;
      if v_resolved_pocket_id is not null then
        insert into public.envelope_allocations (
          envelope_id, period_month, amount_cents, carryover_policy, updated_at
        ) values (
          v_resolved_pocket_id,
          v_period_month,
          coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0),
          'carryover',
          v_now
        ) on conflict (envelope_id, period_month) do update set
          amount_cents = excluded.amount_cents,
          carryover_policy = case
            when v_pocket ? 'carryOverrideCents'
              then envelope_allocations.carryover_policy
            else excluded.carryover_policy
          end,
          updated_at = excluded.updated_at;
      end if;
    end loop;

  end if;

  v_next_revision := v_revision + 1;
  update public.pocket_month_revisions
  set revision = v_next_revision, updated_at = v_now
  where scope_kind = v_scope_kind
    and scope_id = v_scope_id
    and currency = v_currency
    and period_month = v_period_month;

  -- V2: an edit to the editor's current period applies to later periods the
  -- server continued and nobody has changed since (their revision still
  -- equals continued_revision). User-saved later periods are never touched,
  -- and edits to historical periods never propagate.
  -- Targets only exist where persistence was active (continued rows), so
  -- activation is implied by the target; the edited month itself may be the
  -- last pre-activation period.
  if not v_carry_only
     and public.pocket_feature_writes_enabled_v1('persistent_pockets')
     and v_period_month = public.pocket_current_anchor_month_v1(p_user_id) then
    for v_target in
      select b.id, date_trunc('month', b.period_month)::date as month, b.continued_revision
      from public.budgets b
      where ((v_scope = 'personal' and b.household_id is null and b.user_id = p_user_id)
        or (v_scope = 'portfolio' and b.household_id = p_household_id and b.user_id = p_user_id)
        or (v_scope = 'household' and b.household_id = p_household_id))
        and upper(b.currency) = v_currency
        and date_trunc('month', b.period_month)::date > v_period_month
        and b.continued_from_budget_id is not null
        and b.continued_revision is not null
      order by 2
    loop
      perform pg_advisory_xact_lock(hashtextextended(
        v_scope_kind || ':' || v_scope_id::text || ':' || v_currency || ':' || v_target.month::text, 0
      ));
      if exists (
        select 1 from public.pocket_month_revisions r
        where r.scope_kind = v_scope_kind and r.scope_id = v_scope_id
          and r.currency = v_currency and r.period_month = v_target.month
          and r.revision = v_target.continued_revision
      ) then
        perform public.pocket_copy_period_v1(v_budget_id, v_target.month, v_target.id);
        v_propagated := v_propagated || jsonb_build_array(v_target.month);
      end if;
    end loop;
  end if;

  v_response := jsonb_build_object(
    'success', true,
    'budgetId', v_budget_id,
    'revision', v_next_revision,
    'canonicalPocketIds', v_id_map,
    'deletedPocketIds', v_replaced_ids
  );
  if jsonb_array_length(v_propagated) > 0 then
    v_response := v_response || jsonb_build_object('propagatedMonths', v_propagated);
  end if;
  if v_carry_only then
    v_response := v_response || jsonb_build_object('carryOverridesOnly', true);
  end if;
  if jsonb_array_length(v_carry_changes) > 0 then
    v_response := v_response || jsonb_build_object('carryOverrideChanges', v_carry_changes);
  end if;
  insert into public.pocket_month_mutation_receipts (
    actor_id, mutation_id, scope_kind, scope_id, currency, period_month,
    request_payload, response_payload
  ) values (
    p_user_id, p_mutation_id, v_scope_kind, v_scope_id, v_currency,
    v_period_month, v_request, v_response
  );
  perform set_config('moneko.pocket_write_scope', coalesce(v_previous_write_scope, ''), true);
  return v_response;
end;
$$;

commit;
