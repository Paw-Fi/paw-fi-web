-- Keep a zero-priced subscription in the series list. Mark the rule at the
-- database boundary so partial edits and outbox replays get the same schedule.
begin;

create function public.sync_tracking_only_recurring_expense_v1()
returns trigger language plpgsql set search_path = '' as $$
declare
  first_paid_day date;
begin
  if new.recurrence_rule is null and
    (tg_op = 'INSERT' or old.recurrence_rule is null) then
    return new;
  end if;
  if new.is_recurring and new.recurrence_rule is not null
    and coalesce(new.type::text, 'expense') = 'expense'
    and new.provider is null and new.bank_account_id is null
    and new.provider_fields ->> 'source' is distinct from 'plaid_recurring_template'
    and new.amount_cents = 0 then
    new.recurrence_rule := new.recurrence_rule || '{"tracking_only":true}'::jsonb;
  else
    if tg_op = 'UPDATE' and old.recurrence_rule @> '{"tracking_only":true}' then
      if new.amount_cents = 0 then
        raise exception 'A zero-priced subscription requires a manual recurring expense';
      end if;
      if new.is_recurring and new.amount_cents > 0 and new.recurrence_rule is not null then
        first_paid_day := greatest((new.recurrence_rule ->> 'anchor_date')::date,
          public.recurring_user_wall_now_v1(new.user_id)::date);
        new.recurrence_rule := jsonb_set(new.recurrence_rule, '{anchor_date}', to_jsonb(first_paid_day));
        new.date := first_paid_day;
      end if;
    end if;
    if new.recurrence_rule ? 'tracking_only' then
      new.recurrence_rule := new.recurrence_rule - 'tracking_only';
    end if;
  end if;
  return new;
end;
$$;

create trigger sync_tracking_only_recurring_expense
before insert or update of amount_cents, is_recurring, recurrence_rule, type, provider, bank_account_id, provider_fields
on public.expenses for each row execute function public.sync_tracking_only_recurring_expense_v1();

-- Add narrow guards to the installed definitions. Later migrations have
-- extended these functions independently, including their authorization checks.
do $migration$
declare
  patch record;
  definition text;
begin
  for patch in select * from (values
    ('recurring_occurrence_is_scheduled_v1(jsonb,date)',
      'if p_rule is null or p_scheduled_date is null',
      $s$if p_rule @> '{"tracking_only":true}' or p_rule is null or p_scheduled_date is null$s$),
    ('recurring_next_available_occurrence_v1(uuid,jsonb,date)',
      'if p_recurring_id is null or p_rule is null',
      $s$if p_rule @> '{"tracking_only":true}' or p_recurring_id is null or p_rule is null$s$),
    ('recurring_latest_actionable_occurrence_v1(uuid,uuid,jsonb)',
      'if p_actor_user_id is null or p_recurring_id is null or p_rule is null',
      $s$if p_rule @> '{"tracking_only":true}' or p_actor_user_id is null or p_recurring_id is null or p_rule is null$s$),
    ('recurring_actionable_occurrence_count_v1(uuid,uuid,jsonb)',
      'if p_actor_user_id is null or p_recurring_id is null or p_rule is null',
      $s$if p_rule @> '{"tracking_only":true}' or p_actor_user_id is null or p_recurring_id is null or p_rule is null$s$),
    ('get_projected_scoped_recurring_expenses_v1(uuid,text,uuid,text,date,date)',
      $s$and lower(coalesce(e.recurrence_rule ->> 'projection_enabled', 'true')) <> 'false'$s$,
      $s$and not (coalesce(e.recurrence_rule, '{}'::jsonb) @> '{"tracking_only":true}')
      and lower(coalesce(e.recurrence_rule ->> 'projection_enabled', 'true')) <> 'false'$s$),
    ('check_recurring_reminders(timestamptz)',
      $s$and recurrence_rule->'reminder'->>'enabled' = 'true'$s$,
      $s$and not (recurrence_rule @> '{"tracking_only":true}')
      and recurrence_rule->'reminder'->>'enabled' = 'true'$s$),
    -- Reprice and recreate a shared template split under the parent's snapshot
    -- lock. Apply schedule edits first so the resume trigger sees the final rule.
    ('households_commit_recurring_template_split_v1(uuid,uuid,uuid,uuid,uuid,text,text,bigint,text,jsonb,jsonb,uuid,jsonb)',
      '  if v_expense.is_recurring is not true',
      $s$  if v_expense.recurrence_rule @> '{"tracking_only":true}'
    and v_expense.amount_cents = 0 and p_total_amount_cents > 0 then
    perform public.households_apply_expense_patch_v3(p_expense_id, p_expense_patch);
    perform public.households_commit_expense_split_write_v3(
      p_actor_user_id, p_expense_id, p_split_group_id, p_household_id,
      p_payer_user_id, p_split_type, p_currency, p_total_amount_cents,
      p_description, p_lines, p_expected_parent, null, p_target_account_id);
    update public.expense_split_groups set is_recurring_template = true
      where id = p_split_group_id;
    return jsonb_build_object('split_group_id', p_split_group_id);
  end if;
  if v_expense.is_recurring is not true$s$),
    -- A paid shared template can relinquish its split as it becomes free.
    -- Validate the exception against the locked parent before removing it.
    ('households_remove_expense_split_v3(uuid,uuid,uuid,uuid,text,bigint,uuid,jsonb)',
      'or p_target_amount_cents <= 0', 'or p_target_amount_cents < 0'),
    ('households_remove_expense_split_v3(uuid,uuid,uuid,uuid,text,bigint,uuid,jsonb)',
      $s$  if coalesce(v_expense.household_id::text, '')$s$,
      $s$  if p_target_amount_cents = 0 and not (
    v_group.is_recurring_template is true
    and v_expense.is_recurring is true and v_expense.recurrence_rule is not null
    and coalesce(v_expense.type::text, 'expense') = 'expense'
    and v_expense.provider is null and v_expense.bank_account_id is null
    and v_expense.provider_fields ->> 'source' is distinct from 'plaid_recurring_template'
  ) then
    raise exception 'Zero is only valid for a manual recurring expense';
  end if;

  if coalesce(v_expense.household_id::text, '')$s$)
  ) as edits(signature, original, replacement)
  loop
    definition := pg_get_functiondef(('public.' || patch.signature)::regprocedure);
    if strpos(definition, patch.original) = 0 then
      raise exception 'Unexpected definition of %', patch.signature;
    end if;
    execute replace(definition, patch.original, patch.replacement);
  end loop;
end;
$migration$;

commit;
