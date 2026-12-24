-- One-time repair (owner decision 13): bank rows that lost their
-- classification when their bank was disconnected count again.
--
-- Such a row has no payload, no stored category and class 'unknown', while
-- provider_fields still holds the bank's own category (the import writes the
-- same payload object there). It is classified again by the triggers every
-- write uses (20261226010000), from that copy. Card spending counts again, and
-- so do refunds and bank income; transfers, loan payments, bank fees and cash
-- withdrawals get their class back and stay at 0.
--
-- Not touched:
--   * a row the user classified, and a possible transfer;
--   * a deleted row, and a recurring series;
--   * a charge that was still pending at the disconnect: it never counted, and
--     whether it was charged is unknown;
--   * a row the bank gave no category;
--   * a copy. Until 20261224103000 a bank that was connected again imported its
--     history a second time, so the same payment is stored once per link. Only
--     one copy may count: the one that counts today, else the newest. A later
--     link is the same account when its import started after the earlier link's
--     had stopped and it repeats more than half of that link's payments in the
--     period both cover (same bank date, amount, currency and direction).
--
-- Accounts that no longer exist are read as card or deposit accounts, which
-- classify the same. Plaid also reports student loan payments; those carry a
-- loan category and stay at 0.
--
-- Devices get the rows through the normal sync: every write raises
-- sync_revision (Mobile), and updated_at marks them as the newer copy
-- (Desktop). Nothing is sent to users: no trigger on expenses creates a
-- notification. Amounts, categories, wallets and wallet balances do not change.
-- Running it again changes nothing, as a repaired row has its category.
-- About 9,000 rows took 6 seconds in a local test.
--
-- Rollback: none needed for the schema. The rows can be told apart by
-- updated_at (one value for the whole repair).
begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';

do $$
declare
  v_repaired integer;
begin
  with bank_rows as (
    select
      expense.id,
      expense.provider_fields ->> 'bank_account_id' as link_id,
      expense.provider_fields ->> 'date' as bank_date,
      concat_ws('|', expense.user_id, expense.provider_fields ->> 'date', expense.provider_fields ->> 'amount_cents',
        expense.provider_fields ->> 'currency', expense.provider_fields ->> 'type') as payment,
      expense.created_at,
      expense.deleted_at is not null as is_deleted,
      expense.deleted_at is null
        and expense.analytics_class = 'unknown'
        and expense.classification_source not in ('user_override', 'plaid_possible_transfer')
        and not coalesce(expense.user_overrides, '{}'::jsonb) ? 'analytics_class'
        and expense.provider_pfc_primary is null
        and expense.provider_transaction_code is null
        and public.plaid_classification_details_v1(expense.raw_provider_payload, null) is null
        and coalesce(
          nullif(btrim(expense.provider_fields #>> '{raw_provider_payload,personal_finance_category,primary}'), ''),
          nullif(btrim(expense.provider_fields #>> '{raw_provider_payload,transaction_code}'), '')
        ) is not null as is_lost
    from public.expenses expense
    where expense.provider = 'plaid'
      and expense.is_recurring is not true
      and expense.provider_fields #> '{raw_provider_payload,pending}' is distinct from 'true'::jsonb
  ), links as (
    select link_id, min(created_at) as first_import, max(created_at) as last_import, min(bank_date) as first_date
    from bank_rows
    group by link_id
  ), numbered as (
    -- The nth payment of that day and amount in one link is the nth in another.
    select bank_rows.*,
      payment || '|' || row_number() over (
        partition by link_id, payment
        order by is_deleted, is_lost, created_at, id
      ) as nth_payment
    from bank_rows
  ), repeated as (
    select earlier.link_id as earlier_id, later.link_id as later_id, count(*) as payments
    from numbered earlier
    join numbered later on later.nth_payment = earlier.nth_payment and later.link_id <> earlier.link_id
    join links earlier_link on earlier_link.link_id = earlier.link_id
    join links later_link on later_link.link_id = later.link_id
      and later_link.first_import > earlier_link.last_import
    group by earlier.link_id, later.link_id
  ), same_account as (
    select repeated.earlier_id, repeated.later_id
    from repeated
    join links later_link on later_link.link_id = repeated.later_id
    join numbered earlier on earlier.link_id = repeated.earlier_id
      and earlier.bank_date >= later_link.first_date
    group by repeated.earlier_id, repeated.later_id, repeated.payments
    having repeated.payments * 2 > count(*)
  ), copies as (
    -- A newer copy exists, or an older one counts today.
    select lost.id
    from same_account
    join numbered lost on lost.link_id = same_account.earlier_id and lost.is_lost
    join numbered other on other.nth_payment = lost.nth_payment
      and other.link_id = same_account.later_id and not other.is_deleted
    union
    select lost.id
    from same_account
    join numbered lost on lost.link_id = same_account.later_id and lost.is_lost
    join numbered other on other.nth_payment = lost.nth_payment
      and other.link_id = same_account.earlier_id and not other.is_deleted and not other.is_lost
  )
  update public.expenses expense
  -- Any other source makes the triggers classify the row again; they replace it.
  set classification_source = 'plaid_provider_fields', updated_at = now()
  from bank_rows lost
  where expense.id = lost.id
    and lost.is_lost
    and not exists (select 1 from copies where copies.id = lost.id);
  get diagnostics v_repaired = row_count;
  raise notice 'Bank rows classified again: %', v_repaired;
end;
$$;

commit;
