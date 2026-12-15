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
