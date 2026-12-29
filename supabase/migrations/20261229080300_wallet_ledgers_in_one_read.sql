-- The whole history of several wallets in one answer (performance after 6.0.5).
--
-- Desktop's Insights works out the net worth, and what a save still waiting
-- in its queue changes about it, from every entry of every wallet. It read
-- them with get_user_transactions_page_v6: 200 per request, each page waiting
-- for the one before. 4,200 entries took 21 requests and about 8 seconds.
--
-- This function returns the same rows for all wallets at once: those that
-- get_user_transactions_page_v6 returns for one wallet in the wallet's own
-- currency, in the same order and under the same names, but only what a
-- balance needs. Left out are the texts and pictures, and what is the same
-- for the whole wallet: its id, Space and currency.
--
--   {"<wallet id>": [{"id", "date", "amount_cents", "type", ...}, ...], ...}
--
-- Every wallet that exists has a list, also an empty one. Keys without a
-- value are left out of a row.
--
-- Run by hand on Production on 29 December 2026, because the live dashboard
-- already calls it. This file records it there and brings it to Dev; running it
-- again changes nothing.
--
-- Rollback: drop function public.get_wallet_ledgers_v1(uuid, uuid, uuid[]);

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.get_wallet_ledgers_v1(
  p_user_id uuid,
  p_household_id uuid default null,
  p_account_ids uuid[] default '{}'
) returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_contact_ids uuid[];
begin
  if (select auth.uid()) is null or (select auth.uid()) <> p_user_id then
    raise exception 'Unauthorized wallet ledger access' using errcode = '42501';
  end if;
  if p_household_id is not null and not exists (
    select 1 from public.household_members membership
    where membership.household_id = p_household_id and membership.user_id = p_user_id
  ) then
    raise exception 'Unauthorized household wallet ledger access' using errcode = '42501';
  end if;

  select coalesce(array_agg(contact.id), '{}'::uuid[]) into v_contact_ids
  from public.user_contacts contact
  where contact.user_id = p_user_id;

  return (
    with wallets as (
      select account.id, account.currency
      from public.accounts account
      where account.id = any (p_account_ids)
    ), entries as (
      select wallets.id as wallet_id, e.date, e.created_at, e.id::text as sort_id,
        jsonb_build_object(
          'user_id', e.user_id,
          'amount_cents', e.amount_cents,
          'type', lower(coalesce(e.type::text, 'expense')),
          'analytics_is_final', e.analytics_is_final,
          'parent_recurring_id', e.parent_recurring_id,
          'scheduled_occurrence_date', e.scheduled_occurrence_date,
          'transfer_fee_transfer_id', e.transfer_fee_transfer_id,
          -- The save key is the caller's only.
          'idempotency_key', case when e.user_id = p_user_id then e.idempotency_key end
        ) as item
      from wallets
      join public.expenses e on e.account_id = wallets.id
        and upper(coalesce(e.currency, '')) = wallets.currency
      where e.deleted_at is null
        and coalesce(e.is_recurring, false) = false
        and case
          when p_household_id is null then e.household_id is null
            and (e.user_id = p_user_id or (e.user_id is null and e.contact_id = any (v_contact_ids)))
          -- Another member's restricted rows are never shown in a Shared Space.
          else e.household_id = p_household_id
            and (e.user_id is not distinct from p_user_id or coalesce(e.privacy_scope::text, '') = 'full')
        end
      union all
      select wallets.id, t.date, t.created_at, 'transfer:' || t.id::text || ':' || leg.direction,
        jsonb_build_object(
          'user_id', t.created_by_user_id,
          'amount_cents', abs(leg.amount_cents),
          'type', case when leg.direction = 'in' then 'income' else 'expense' end,
          'analytics_is_final', true,
          'transfer_id', t.id,
          'from_account_id', t.from_account_id,
          'to_account_id', t.to_account_id,
          'client_record_id', case when t.created_by_user_id = p_user_id then t.client_record_id end
        )
      from wallets
      join public.account_transfers t on wallets.id in (t.from_account_id, t.to_account_id)
      cross join lateral (values
        ('in', t.to_account_id, t.to_currency, t.to_amount_cents),
        ('out', t.from_account_id, t.currency, t.amount_cents)
      ) as leg(direction, account_id, currency, amount_cents)
      where leg.account_id = wallets.id
        and upper(coalesce(leg.currency, '')) = wallets.currency
        and case
          when p_household_id is null then t.household_id is null and t.created_by_user_id = p_user_id
          else t.household_id = p_household_id
        end
    ), ledgers as (
      select entries.wallet_id, jsonb_agg(
        jsonb_strip_nulls(entries.item) || jsonb_build_object('id', entries.sort_id, 'date', entries.date)
        order by entries.date desc, entries.created_at desc, entries.sort_id desc
      ) as items
      from entries
      group by entries.wallet_id
    )
    select coalesce(jsonb_object_agg(wallets.id, coalesce(ledgers.items, '[]'::jsonb)), '{}'::jsonb)
    from wallets
    left join ledgers on ledgers.wallet_id = wallets.id
  );
end;
$$;

revoke all on function public.get_wallet_ledgers_v1(uuid, uuid, uuid[]) from public, anon;
grant execute on function public.get_wallet_ledgers_v1(uuid, uuid, uuid[]) to authenticated;

commit;
