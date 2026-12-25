-- The recurring history shows what a confirmed payment costs now (release
-- audit L-14, owner decision).
--
-- A confirmed occurrence keeps the amount and currency recorded when it was
-- confirmed (recurring_occurrences.amount_cents, currency). The payment itself
-- is an ordinary transaction. Editing it through the series
-- (update_recurring_occurrence_v1) changes both rows; editing it as a
-- transaction (update-expense, the bots) changes only the transaction. The
-- history then still showed the old amount, on Mobile, on Desktop and in the
-- bots, which all read list_recurring_occurrences_v2.
--
-- The history now reads amount and currency of a confirmed payment from its
-- transaction. When that transaction is gone or deleted, the recorded values
-- are shown as before. Pending, skipped and reminder rows are unchanged.
--
-- The same for one payment's detail (get_recurring_occurrence_detail_v1):
-- Mobile fills its "edit payment" sheet from the occurrence in that answer, so
-- it showed the old amount and saving the sheet wrote the old amount back onto
-- the transaction.
--
-- No stored row is changed, and nobody reads anything new: the detail already
-- returned the whole transaction to the same readers.
--
-- Functions redefined, each from its latest definition; only the marked lines
-- differ, same arguments, owner, rights and settings:
-- - list_recurring_occurrences_v2, from 20261210120000_recurring_lifecycle.sql;
-- - get_recurring_occurrence_detail_v1, from
--   20261205000000_production_schema_baseline.sql.
-- Rollback: re-create both from those migrations.

begin;

set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.list_recurring_occurrences_v2(
  p_actor_user_id uuid, p_recurring_id uuid, p_before_scheduled_date date default null, p_limit integer default 50
) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_template public.expenses%rowtype;
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  v_latest_actionable date;
  v_projection_end date;
  v_anchor_date date;
  v_end_date date;
  v_frequency text;
  v_interval integer;
  v_excluded_dates date[];
begin
  v_template := public.recurring_read_template_v1(p_actor_user_id, p_recurring_id);
  v_latest_actionable := public.recurring_latest_actionable_occurrence_v1(
    p_actor_user_id, v_template.id, v_template.recurrence_rule);
  v_projection_end := case when v_latest_actionable is null then null
    else least(v_latest_actionable, coalesce(p_before_scheduled_date - 1, v_latest_actionable)) end;

  if v_latest_actionable is not null then
    begin
      v_anchor_date := nullif(v_template.recurrence_rule ->> 'anchor_date', '')::date;
      v_end_date := nullif(v_template.recurrence_rule ->> 'end_date', '')::date;
      v_frequency := lower(coalesce(nullif(v_template.recurrence_rule ->> 'frequency', ''), 'monthly'));
      v_interval := case when coalesce(v_template.recurrence_rule ->> 'interval', '') ~ '^[0-9]+$'
        then greatest((v_template.recurrence_rule ->> 'interval')::integer, 1) else 1 end;
      select coalesce(array_agg(excluded.value::date), '{}'::date[]) into v_excluded_dates
      from jsonb_array_elements_text(coalesce(v_template.recurrence_rule -> 'excluded_dates', '[]'::jsonb)) excluded(value);
    exception when others then
      v_anchor_date := null;
      v_projection_end := null;
      v_excluded_dates := '{}'::date[];
    end;
  else
    v_excluded_dates := '{}'::date[];
  end if;

  return (
    with timeline as (
      select occurrence.scheduled_occurrence_date,
        jsonb_build_object(
          'id', occurrence.id, 'recurring_id', occurrence.recurring_id,
          'scheduled_occurrence_date', occurrence.scheduled_occurrence_date, 'status', occurrence.status,
          'confirmation_source', occurrence.confirmation_source,
          'actual_transaction_id', occurrence.actual_transaction_id, 'paid_date', occurrence.paid_date,
          'amount_cents', occurrence.amount_cents, 'currency', occurrence.currency,
          'confirmed_at', occurrence.confirmed_at, 'confirmed_by_user_id', occurrence.confirmed_by_user_id,
          'completion_date', occurrence.completion_date, 'completion_notes', occurrence.completion_notes,
          'was_skipped_before_confirmation', occurrence.was_skipped_before_confirmation,
          'created_at', occurrence.created_at, 'updated_at', occurrence.updated_at) as payload
      from public.recurring_occurrences occurrence
      where occurrence.recurring_id = v_template.id
      union all
      select projected.occurrence_date,
        jsonb_build_object(
          'id', 'pending:' || v_template.id::text || ':' || projected.occurrence_date::text,
          'recurring_id', v_template.id, 'scheduled_occurrence_date', projected.occurrence_date,
          'status', 'pending', 'confirmation_source', null, 'actual_transaction_id', null,
          'paid_date', null, 'amount_cents', null, 'currency', null, 'confirmed_at', null,
          'confirmed_by_user_id', null, 'completion_date', null, 'completion_notes', null,
          'was_skipped_before_confirmation', false, 'created_at', null, 'updated_at', null)
      from public.project_recurring_occurrence_dates_v1(v_anchor_date, v_frequency, v_interval,
        v_anchor_date, v_projection_end, v_end_date, v_excluded_dates) projected(occurrence_date)
      where not exists (
        select 1 from public.recurring_occurrences occurrence
        where occurrence.recurring_id = v_template.id
          and occurrence.scheduled_occurrence_date = projected.occurrence_date)
    ), page as (
      select item.* from timeline item
      where p_before_scheduled_date is null or item.scheduled_occurrence_date < p_before_scheduled_date
      order by item.scheduled_occurrence_date desc
      limit v_limit + 1
    ), visible_page as (
      select page.* from page order by page.scheduled_occurrence_date desc limit v_limit
    ), resolved as (
      select visible.scheduled_occurrence_date, visible.payload,
        public.recurring_slot_terms_v1(v_template, visible.scheduled_occurrence_date) as terms
      from visible_page visible
    )
    select jsonb_build_object(
      'items', coalesce((
        select jsonb_agg(resolved.payload || jsonb_build_object(
            'is_reminder', case resolved.payload ->> 'status'
              when 'confirmed' then false
              when 'completed_no_transaction' then true
              else coalesce((resolved.terms).recurrence_rule -> 'is_reminder' = 'true'::jsonb, false) end,
            'effective_account_id', (resolved.terms).account_id,
            'effective_category', (resolved.terms).category,
            'effective_merchant', (resolved.terms).merchant,
            'effective_notes', (resolved.terms).raw_text)
          || case when resolved.payload ->> 'status' = 'pending' then jsonb_build_object(
              'amount_cents', nullif((resolved.terms).amount_cents, 0),
              'currency', upper((resolved.terms).currency)) else '{}'::jsonb end
          -- A confirmed payment shows what its transaction costs now. An edit
          -- of the transaction itself leaves the occurrence row as recorded.
          || coalesce((
              select jsonb_build_object('amount_cents', actual.amount_cents, 'currency', actual.currency)
              from public.expenses actual
              where resolved.payload ->> 'status' = 'confirmed'
                and actual.id = (resolved.payload ->> 'actual_transaction_id')::uuid
                and actual.deleted_at is null), '{}'::jsonb)
          order by resolved.scheduled_occurrence_date desc)
        from resolved), '[]'::jsonb),
      'has_more', (select count(*) > v_limit from page),
      'next_cursor', case when (select count(*) > v_limit from page)
        then (select min(visible.scheduled_occurrence_date) from visible_page visible) end
    )
  );
end;
$$;

create or replace function public.get_recurring_occurrence_detail_v1(p_actor_user_id uuid, p_occurrence_id uuid) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
declare
  v_occurrence public.recurring_occurrences%rowtype;
  v_template public.expenses%rowtype;
  v_actual public.expenses%rowtype;
  v_split_group public.expense_split_groups%rowtype;
begin
  if p_occurrence_id is null then raise exception 'OCCURRENCE_INVALID_INPUT'; end if;

  select occurrence.* into v_occurrence
  from public.recurring_occurrences occurrence
  where occurrence.id = p_occurrence_id;
  if not found then raise exception 'OCCURRENCE_NOT_FOUND'; end if;

  v_template := public.recurring_read_template_v1(
    p_actor_user_id,
    v_occurrence.recurring_id
  );

  if v_occurrence.actual_transaction_id is not null then
    select actual.* into v_actual
    from public.expenses actual
    where actual.id = v_occurrence.actual_transaction_id
      and actual.deleted_at is null;
  end if;
  if v_occurrence.split_group_id is not null then
    select split_group.* into v_split_group
    from public.expense_split_groups split_group
    where split_group.id = v_occurrence.split_group_id;
  end if;

  return jsonb_build_object(
    -- A confirmed payment shows what its transaction costs now, as in the
    -- history: an edit of the transaction leaves the occurrence row as recorded.
    'occurrence', to_jsonb(v_occurrence) || case
      when v_occurrence.status = 'confirmed' and v_actual.id is not null
        then jsonb_build_object('amount_cents', v_actual.amount_cents, 'currency', v_actual.currency)
      else '{}'::jsonb
    end,
    'transaction', case
      when v_actual.id is null then null
      else to_jsonb(v_actual)
    end,
    'split_group', case
      when v_split_group.id is null then null
      else to_jsonb(v_split_group)
    end,
    'settlement_locked', public.recurring_occurrence_has_settlement_activity_v1(
      v_actual.id,
      v_occurrence.split_group_id
    )
  );
end;
$$;

revoke all on function public.list_recurring_occurrences_v2(uuid, uuid, date, integer) from public, anon, authenticated;
grant execute on function public.list_recurring_occurrences_v2(uuid, uuid, date, integer) to service_role;
revoke all on function public.get_recurring_occurrence_detail_v1(uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_recurring_occurrence_detail_v1(uuid, uuid) to service_role;

notify pgrst, 'reload schema';

commit;
