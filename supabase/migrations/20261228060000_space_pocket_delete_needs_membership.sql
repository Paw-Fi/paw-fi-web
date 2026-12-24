-- Someone who left a Space no longer deletes the Pockets they created there
-- (release audit M-6).
--
-- delete_pocket_envelope_with_allocations runs with owner rights and every
-- signed-in user may call it. It let the Pocket's creator through without
-- asking whether they still belong to the Space, so a former member could
-- delete a Space Pocket, with its allocations and category links, and rewrite
-- the amounts of the Pockets beside it. 20261224100000 closed the same door on
-- the tables; this closes it in the function.
--
-- Now a Space Pocket needs a current membership, whoever created it, and a
-- Personal Pocket still needs its owner. The same rule decides the answer for
-- a Pocket that no longer exists. Members, including one who is not the
-- creator, delete as before. No app calls the function directly: they save
-- the month (save_pockets_month_v1), which checks the membership before it
-- gets here.
--
-- The body is otherwise verbatim from 20261205000000 (baseline), which is also
-- what Production and Dev run. Signature, owner, settings and grants are
-- unchanged (CREATE OR REPLACE). Existing data is not changed.
-- Rollback: re-run the definition from 20261205000000 (baseline).

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

CREATE OR REPLACE FUNCTION public.delete_pocket_envelope_with_allocations(p_envelope_id uuid, p_budget_id uuid, p_period_month date, p_sibling_allocations jsonb DEFAULT '[]'::jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $_$
declare
  v_envelope record;
  v_budget record;
  v_item jsonb;
  v_sibling_id uuid;
  v_amount_cents bigint;
  v_updated_siblings integer := 0;
  v_logo_marker constant text := '/storage/v1/object/public/public/';
  v_logo_marker_pos integer;
  v_logo_storage_path text;
  v_logo_still_referenced boolean := false;
begin
  if auth.uid() is null then
    return jsonb_build_object(
      'success', false,
      'error', 'Unauthorized',
      'code', 'UNAUTHORIZED'
    );
  end if;

  if p_envelope_id is null or p_budget_id is null or p_period_month is null then
    return jsonb_build_object(
      'success', false,
      'error', 'Valid envelopeId, budgetId, and periodMonth are required',
      'code', 'VALIDATION_ERROR'
    );
  end if;

  select e.*
  into v_envelope
  from public.budget_envelopes e
  where e.id = p_envelope_id
    and e.budget_id = p_budget_id
  for update;

  if not found then
    select b.*
    into v_budget
    from public.budgets b
    where b.id = p_budget_id
    limit 1;

    if not found then
      return jsonb_build_object(
        'success', false,
        'error', 'Pocket not found',
        'code', 'NOT_FOUND'
      );
    end if;

    if (v_budget.household_id is null and v_budget.user_id is distinct from auth.uid())
       or (
         v_budget.household_id is not null
         and not public.is_member_of_household(v_budget.household_id)
       ) then
      return jsonb_build_object(
        'success', false,
        'error', 'Forbidden',
        'code', 'UNAUTHORIZED'
      );
    end if;

    return jsonb_build_object(
      'success', true,
      'data', jsonb_build_object(
        'id', p_envelope_id,
        'deleted', false,
        'budgetId', p_budget_id,
        'periodMonth', p_period_month,
        'logoUrl', null,
        'logoStoragePath', null,
        'logoStillReferenced', false,
        'updatedSiblingCount', 0
      )
    );
  end if;

  if (v_envelope.household_id is null and v_envelope.user_id is distinct from auth.uid())
     or (
       v_envelope.household_id is not null
       and not public.is_member_of_household(v_envelope.household_id)
     ) then
    return jsonb_build_object(
      'success', false,
      'error', 'Forbidden',
      'code', 'UNAUTHORIZED'
    );
  end if;

  if v_envelope.logo_url is not null and trim(v_envelope.logo_url) <> '' then
    v_logo_marker_pos := position(v_logo_marker in v_envelope.logo_url);
    if v_logo_marker_pos > 0 then
      v_logo_storage_path := substring(
        v_envelope.logo_url
        from v_logo_marker_pos + char_length(v_logo_marker)
      );
      v_logo_storage_path :=
        split_part(split_part(v_logo_storage_path, '?', 1), '#', 1);

      if v_logo_storage_path !~ ('^' || v_envelope.user_id::text || '/pocket-logos/[^?#]+$') then
        v_logo_storage_path := null;
      end if;
    end if;
  end if;

  if v_logo_storage_path is not null then
    select exists (
      select 1
      from public.budget_envelopes e
      where e.id <> p_envelope_id
        and e.logo_url is not null
        and position(v_logo_marker in e.logo_url) > 0
        and split_part(
          split_part(
            substring(e.logo_url from position(v_logo_marker in e.logo_url) + char_length(v_logo_marker)),
            '?',
            1
          ),
          '#',
          1
        ) = v_logo_storage_path
      limit 1
    ) into v_logo_still_referenced;
  end if;

  for v_item in
    select value
    from jsonb_array_elements(coalesce(p_sibling_allocations, '[]'::jsonb))
  loop
    v_sibling_id := nullif(v_item ->> 'id', '')::uuid;
    v_amount_cents := coalesce((v_item ->> 'amountCents')::bigint, 0);

    if v_sibling_id is null or v_sibling_id = p_envelope_id then
      continue;
    end if;

    update public.budget_envelopes e
    set
      budget_amount_cents = v_amount_cents,
      updated_at = now()
    where e.id = v_sibling_id
      and e.budget_id = p_budget_id
      and e.user_id = v_envelope.user_id
      and e.household_id is not distinct from v_envelope.household_id;

    if found then
      insert into public.envelope_allocations (
        envelope_id,
        period_month,
        amount_cents,
        carryover_policy,
        updated_at
      )
      values (
        v_sibling_id,
        p_period_month,
        v_amount_cents,
        'carryover',
        now()
      )
      on conflict (envelope_id, period_month)
      do update set
        amount_cents = excluded.amount_cents,
        carryover_policy = excluded.carryover_policy,
        updated_at = excluded.updated_at;

      v_updated_siblings := v_updated_siblings + 1;
    end if;
  end loop;

  delete from public.budget_envelopes e
  where e.id = p_envelope_id
    and e.budget_id = p_budget_id;

  return jsonb_build_object(
    'success', true,
    'data', jsonb_build_object(
      'id', p_envelope_id,
      'deleted', true,
      'budgetId', p_budget_id,
      'periodMonth', p_period_month,
      'logoUrl', v_envelope.logo_url,
      'logoStoragePath',
        case when v_logo_still_referenced then null else v_logo_storage_path end,
      'logoStillReferenced', v_logo_still_referenced,
      'updatedSiblingCount', v_updated_siblings
    )
  );
exception
  when invalid_text_representation then
    return jsonb_build_object(
      'success', false,
      'error', 'Invalid sibling allocation payload',
      'code', 'VALIDATION_ERROR'
    );
end;
$_$;

commit;
