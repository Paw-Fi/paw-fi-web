-- Verify the same installed database and rows after applying the remaining migrations.
begin;
do $$
begin
  if not exists (select from public.expenses
    where id = 'd1150000-0000-4000-8000-000000000015'
      and contact_id = 'd1150000-0000-4000-8000-000000000013'
      and user_id = 'd1150000-0000-4000-8000-000000000011'
      and account_id = 'd1150000-0000-4000-8000-000000000012'
      and amount_cents = 1234 and currency = 'EUR' and category = 'groceries'
      and date = '2026-10-25' and created_at = '2026-10-25T00:30:00Z' and deleted_at is null
  ) then raise exception 'Linked historical expense was not preserved and assigned to its owner';
  end if;
  if not exists (select from public.expenses
    where id = 'd1150000-0000-4000-8000-000000000016'
      and contact_id = 'd1150000-0000-4000-8000-000000000014'
      and user_id is null and account_id is null
      and amount_cents = 456 and currency = 'CHF'
      and created_at = '2026-10-25T01:30:00Z' and deleted_at is null
  ) then raise exception 'Unlinked historical expense was lost, changed, or assigned to an account';
  end if;
  if not exists (select from public.accounts
    where id = 'd1150000-0000-4000-8000-000000000012'
      and user_id = 'd1150000-0000-4000-8000-000000000011'
      and currency = 'EUR' and opening_balance_cents = 10550
  ) then raise exception 'Historical wallet balance or ownership changed';
  end if;
  if not exists (
    select from public.chat_sessions s join public.chat_messages m on m.chat_session_id = s.id
    where s.id = 'd1150000-0000-4000-8000-000000000017'
      and s.user_id = 'd1150000-0000-4000-8000-000000000011'
      and s.session_id = 'historical-chat'
      and s.model = 'financial_advisor' and not s.is_active
      and m.id = 'd1150000-0000-4000-8000-000000000018' and m.role = 'user'
      and m.content = 'Synthetic historical chat' and m.metadata = '{"fixture":true}'::jsonb
      and m.timestamp = '2026-10-25T01:30:00.123456Z'
  ) then raise exception 'Historical chat ownership, relationship, content, or time changed';
  end if;
end $$;

-- 20261220091000_recurring_excluded_dates_ledger.sql restored only the missing
-- ledger-recorded dates and changed nothing else; a rerun changes nothing.
create temporary table recurring_ledger_fixture_expected (check_name text, digest text) on commit drop;
insert into recurring_ledger_fixture_expected
select 'ledger', md5(string_agg(row_to_json(o)::text, '|' order by o.id))
from public.recurring_occurrences o
where o.recurring_id in ('d1150000-0000-4000-8000-000000000021', 'd1150000-0000-4000-8000-000000000024',
  'd1150000-0000-4000-8000-000000000025', 'd1150000-0000-4000-8000-000000000026')
union all
select 'rules', md5(string_agg(e.id::text || e.recurrence_rule::text, '|' order by e.id))
from public.expenses e
where e.id in ('d1150000-0000-4000-8000-000000000021', 'd1150000-0000-4000-8000-000000000024',
  'd1150000-0000-4000-8000-000000000025', 'd1150000-0000-4000-8000-000000000026');

do $$
begin
  if (select recurrence_rule -> 'excluded_dates' from public.expenses
      where id = 'd1150000-0000-4000-8000-000000000021')
    is distinct from '["2026-07-01", "2026-10-01", "2026-06-01", "2026-08-01"]'::jsonb then
    raise exception 'Repair did not append exactly the missing confirmed and skipped dates';
  end if;
  if (select recurrence_rule - 'excluded_dates' from public.expenses
      where id = 'd1150000-0000-4000-8000-000000000021')
    is distinct from '{"frequency":"monthly","interval":1,"anchor_date":"2026-06-01","end_date":"2026-11-01"}'::jsonb then
    raise exception 'Repair changed more than excluded_dates';
  end if;
  if exists (select from public.expenses e join (values
      ('d1150000-0000-4000-8000-000000000024'::uuid, '{"frequency":"monthly","interval":1,"anchor_date":"2026-06-01","end_date":"2026-07-01","excluded_dates":["2026-06-01"]}'::jsonb),
      ('d1150000-0000-4000-8000-000000000025'::uuid, '{"frequency":"monthly","interval":1,"anchor_date":"2026-06-01","end_date":"2026-07-01"}'::jsonb),
      ('d1150000-0000-4000-8000-000000000026'::uuid, '{"frequency":"monthly","interval":1,"anchor_date":"2026-06-01","end_date":"2026-07-01"}'::jsonb)
    ) expected(id, rule) on expected.id = e.id
    where e.recurrence_rule is distinct from expected.rule) then
    raise exception 'Repair changed a complete, deleted or provider-managed template';
  end if;
  if (select count(*) from public.expenses e join (values
      ('d1150000-0000-4000-8000-000000000021'::uuid, date '2026-06-01', 2500::bigint, null::timestamptz, null::text),
      ('d1150000-0000-4000-8000-000000000022'::uuid, date '2026-06-03', 2600::bigint, null::timestamptz, null::text),
      ('d1150000-0000-4000-8000-000000000023'::uuid, date '2026-09-01', 2500::bigint, '2026-09-02T09:00:00Z'::timestamptz, 'recurring_occurrence_unconfirmed')
    ) expected(id, day, cents, deleted, reason) on expected.id = e.id
    where e.date = expected.day and e.amount_cents = expected.cents and e.currency = 'EUR'
      and e.category = 'housing' and e.account_id = 'd1150000-0000-4000-8000-000000000012'
      and e.deleted_at is not distinct from expected.deleted and e.deleted_reason is not distinct from expected.reason
      and e.split_group_id is null) <> 3 then
    raise exception 'Repair changed a template amount or a recorded payment';
  end if;
  if (select count(*) from public.recurring_occurrences o join (values
      ('d1150000-0000-4000-8000-000000000031'::uuid, 'confirmed', 'd1150000-0000-4000-8000-000000000022'::uuid, 2600::bigint, '2026-06-03T09:00:00Z'::timestamptz),
      ('d1150000-0000-4000-8000-000000000032'::uuid, 'skipped', null::uuid, null::bigint, '2026-07-01T09:00:00Z'::timestamptz),
      ('d1150000-0000-4000-8000-000000000033'::uuid, 'skipped', null::uuid, null::bigint, '2026-08-01T09:00:00Z'::timestamptz),
      ('d1150000-0000-4000-8000-000000000034'::uuid, 'pending', null::uuid, null::bigint, '2026-09-02T09:00:00Z'::timestamptz),
      ('d1150000-0000-4000-8000-000000000035'::uuid, 'skipped', null::uuid, null::bigint, '2026-06-01T09:00:00Z'::timestamptz),
      ('d1150000-0000-4000-8000-000000000036'::uuid, 'skipped', null::uuid, null::bigint, '2026-06-01T09:00:00Z'::timestamptz),
      ('d1150000-0000-4000-8000-000000000037'::uuid, 'skipped', null::uuid, null::bigint, '2026-06-01T09:00:00Z'::timestamptz)
    ) expected(id, status, actual, cents, updated) on expected.id = o.id
    where o.status = expected.status and o.actual_transaction_id is not distinct from expected.actual
      and o.amount_cents is not distinct from expected.cents and o.updated_at = expected.updated
      and o.split_group_id is null) <> 7 then
    raise exception 'Repair changed an occurrence ledger row';
  end if;
  if exists (select from public.expense_split_groups grp
    where grp.expense_id in ('d1150000-0000-4000-8000-000000000021', 'd1150000-0000-4000-8000-000000000022',
      'd1150000-0000-4000-8000-000000000023')) then
    raise exception 'Repair created a split';
  end if;
  -- Recorded and legacy-excluded slots are not projected; the undone one is.
  if (select array_agg(p.date order by p.date) from public.get_projected_scoped_recurring_expenses_v1(
      'd1150000-0000-4000-8000-000000000011', 'personal', null, 'EUR', date '2026-06-01', date '2026-11-30') p
      where p.recurring_id = 'd1150000-0000-4000-8000-000000000021')
    is distinct from array[date '2026-09-01', date '2026-11-01'] then
    raise exception 'Upgraded projection shows a recorded slot or hides the undone one';
  end if;
end $$;

-- Rerun the migration: it must find nothing to add or change.
\ir ../../migrations/20261220091000_recurring_excluded_dates_ledger.sql
do $$
begin
  if exists (
    select check_name, digest from recurring_ledger_fixture_expected
    except
    select 'ledger', md5(string_agg(row_to_json(o)::text, '|' order by o.id))
    from public.recurring_occurrences o
    where o.recurring_id in ('d1150000-0000-4000-8000-000000000021', 'd1150000-0000-4000-8000-000000000024',
      'd1150000-0000-4000-8000-000000000025', 'd1150000-0000-4000-8000-000000000026')
    except
    select 'rules', md5(string_agg(e.id::text || e.recurrence_rule::text, '|' order by e.id))
    from public.expenses e
    where e.id in ('d1150000-0000-4000-8000-000000000021', 'd1150000-0000-4000-8000-000000000024',
      'd1150000-0000-4000-8000-000000000025', 'd1150000-0000-4000-8000-000000000026')
  ) then raise exception 'Rerunning the excluded_dates repair changed a rule or a ledger row';
  end if;
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub', 'd1150000-0000-4000-8000-000000000011', true);
do $$
declare page jsonb;
begin
  page := public.get_user_transactions_page_v6(
    p_user_id => 'd1150000-0000-4000-8000-000000000011',
    p_start_date => '2026-10-25', p_end_date => '2026-10-25'
  );
  if jsonb_array_length(page->'items') is distinct from 1
    or (page->'items'->0->>'id') is distinct from 'd1150000-0000-4000-8000-000000000015'
  then raise exception 'Upgraded transaction feed does not match historical ownership';
  end if;
  if not exists (
    select from public.pocket_period_rows_v1(
      auth.uid(), 'personal', null, date '2026-10-25', date '2026-10-26', array['EUR'], false
    ) r
    where r.expense_id = 'd1150000-0000-4000-8000-000000000015'
      and r.amount_cents = 1234 and r.currency = 'EUR' and r.user_id = auth.uid()
      and r.privacy_scope is not null
  ) then raise exception 'Upgraded Pocket rows lost the historical owner or expense';
  end if;
end $$;
rollback;
