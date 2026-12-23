-- A Pocket's name belongs to one Pocket of a month, and a copied month keeps
-- its Pockets' settings.
--
-- save_pockets_month_v1 saved a new Pocket with the name of another one over
-- it (on conflict (budget_id, name) do update). It now refuses a new or renamed
-- Pocket whose name another Pocket of that month has, ignoring capitals and
-- outer spaces: POCKET_NAME_TAKEN (P0001). Months that already have similar
-- names still save, continue and copy.
--
-- Two more rules in the same function:
--   a Pocket deleted and a new one with its name in one save (both made
--   offline) are two Pockets: the new one was saved over the old one, which
--   was then deleted. Renames in one save may take over each other's names;
--   a copied Pocket (new, with the lineage of an earlier month's Pocket) keeps
--   that Pocket's currency tracking and percentage, as
--   pocket_copy_period_v1 does for a month that continues by itself. The apps
--   send the tracking; copies queued by older versions do not.
--
-- save_pockets_month_v1: identical to 20261226060000 except the above.
-- Existing data is not changed. Signature and grants are unchanged. Rollback:
-- re-run the definition from that file and drop pocket_name_key_v1.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

-- What two Pocket names are compared by. Same steps as pocketNameKey in the
-- apps: no outer white space, lower case, and the letters whose lower case
-- alone does not match their other forms (final sigma, sharp s, dotted I).
create or replace function public.pocket_name_key_v1(p_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select replace(replace(replace(
    lower(normalize(btrim(
      p_name,
      E'\t\n\u000b\f\r \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
    ), nfc)),
    'ς', 'σ'), 'ß', 'ss'), E'i\u0307', 'i')
$$;
revoke all on function public.pocket_name_key_v1(text) from public, anon, authenticated;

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
  v_is_copy boolean;
  v_copied_percentage numeric;
  v_replace_missing boolean := coalesce((p_snapshot ->> 'replaceMissingPockets')::boolean, false);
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

    -- A new or renamed Pocket may not take the name of another Pocket of the
    -- month. Names are compared as they are after this save, so a deleted
    -- Pocket frees its own. Similar names the month already has stay as they
    -- are, and a copied month (its Pockets carry their lineage) keeps its own.
    if exists (
      with submitted as (
        select s.position, e.id as stored_id,
          e.id is null and nullif(s.pocket ->> 'rolloverGroupId', '') is not null as is_copy,
          coalesce(btrim(e.name) = btrim(s.pocket ->> 'name'), false) as is_unchanged,
          public.pocket_name_key_v1(s.pocket ->> 'name') as name_key
        from jsonb_array_elements(v_pockets) with ordinality s(pocket, position)
        left join public.budget_envelopes e
          on e.budget_id = v_budget_id and e.id::text = lower(s.pocket ->> 'id')
      ), month_names as (
        select s.position, s.stored_id, s.is_copy, s.name_key from submitted s
        union all
        select null, e.id, false, public.pocket_name_key_v1(e.name)
        from public.budget_envelopes e
        where e.budget_id = v_budget_id
          and not v_replace_missing
          and not exists (select 1 from submitted s where s.stored_id = e.id)
      )
      select 1
      from submitted s
      join month_names other
        on other.name_key = s.name_key and other.position is distinct from s.position
      where not s.is_unchanged
        and not (s.is_copy and other.is_copy)
        and not (s.stored_id is not null and v_deleted_ids ? s.stored_id::text)
        and not (other.stored_id is not null and v_deleted_ids ? other.stored_id::text)
    ) then
      raise exception 'POCKET_NAME_TAKEN' using errcode = 'P0001';
    end if;

    -- Names this save gives up are free before the first Pocket is written: an
    -- insert must not reuse the row of a Pocket about to be deleted, and
    -- several renames may take over each other's names.
    update public.budget_envelopes e
    set name = e.id::text
    where e.budget_id = v_budget_id
      and (
        v_deleted_ids ? e.id::text
        or exists (
          select 1 from jsonb_array_elements(v_pockets) item
          where lower(item ->> 'id') = e.id::text
            and btrim(item ->> 'name') <> btrim(e.name)
        )
      );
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

    -- A copy of an earlier month's Pocket keeps the settings that Pocket has,
    -- as an automatically continued month does.
    v_is_copy := v_pocket_id is null and nullif(v_pocket ->> 'rolloverGroupId', '') is not null;
    v_previous_tracking := null;
    v_copied_percentage := null;
    if v_is_copy then
      select e.currency_tracking, e.budget_percentage
        into v_previous_tracking, v_copied_percentage
      from public.budget_envelopes e
      join public.budgets b on b.id = e.budget_id
      where e.rollover_group_id = (v_pocket ->> 'rolloverGroupId')::uuid
        and upper(e.currency) = v_currency
        and b.period_month < v_period_month
        and (
          (v_scope_kind = 'personal' and e.user_id = p_user_id and e.household_id is null)
          or (v_scope_kind = 'household' and e.household_id = p_household_id)
        )
      order by b.period_month desc
      limit 1;
    end if;

    -- V2: optional per-Pocket currency policy. Absent key = unchanged, so
    -- released clients can never reset it. Enabling conversion is admitted
    -- only where multi-currency Pockets are active and every Space member's
    -- client can represent the result.
    v_next_tracking := v_previous_tracking;
    if v_pocket ? 'currencyTracking' then
      if jsonb_typeof(v_pocket -> 'currencyTracking') not in ('string', 'null') then
        raise exception 'Invalid Pocket currency tracking' using errcode = '22023';
      end if;
      v_next_tracking := nullif(lower(trim(coalesce(v_pocket ->> 'currencyTracking', ''))), '');
      if v_next_tracking is not null and v_next_tracking not in ('base', 'all') then
        raise exception 'Invalid Pocket currency tracking' using errcode = '22023';
      end if;
      if v_next_tracking = 'all' then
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
        budget_percentage,
        currency, icon, color, logo_url, rollover_group_id, rollover_enabled,
        rollover_negative, rollover_cap_cents, opening_rollover_cents,
        currency_tracking, updated_at
      ) values (
        p_user_id,
        v_budget_id,
        case when v_scope_kind = 'personal' then null else p_household_id end,
        case when v_is_copy then v_pocket ->> 'name' else trim(v_pocket ->> 'name') end,
        coalesce((v_pocket ->> 'budgetAmountCents')::bigint, 0),
        coalesce(v_copied_percentage, 0),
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
          name = case when btrim(e.name) = btrim(v_pocket ->> 'name')
            then e.name else trim(v_pocket ->> 'name') end,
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

    -- Without the key the client could not read this Pocket's categories: its
    -- links stay as they are.
    v_categories := coalesce(v_pocket -> 'categories', '[]'::jsonb);
    if jsonb_typeof(v_categories) <> 'array' then
      raise exception 'Pocket categories must be an array' using errcode = '22023';
    end if;
    if v_pocket ? 'categories'
       and coalesce((p_snapshot ->> 'replaceCategories')::boolean, true) then
      delete from public.envelope_category_links l
      where l.envelope_id = v_resolved_pocket_id;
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

    if v_replace_missing then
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
