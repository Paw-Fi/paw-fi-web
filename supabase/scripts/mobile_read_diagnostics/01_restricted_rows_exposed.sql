-- READ-ONLY. How many Shared-Space transactions were readable by other members
-- despite being marked 'private' or 'balances_only'.
--
-- Before migration 20261212120000_mobile_read_privacy_parity.sql the mobile
-- delta returned such rows in full to every member of the Space, and the
-- transaction page returned the 'private' ones. A row counts as exposed only
-- if the Space has at least one other member.
begin;
set transaction read only;

-- 1. Restricted rows by scope, and how many sit in a Space with other members.
select
  e.privacy_scope::text as privacy_scope,
  count(*) as transactions,
  count(*) filter (where e.deleted_at is null) as not_deleted,
  count(distinct e.household_id) as spaces,
  count(distinct e.user_id) as owners,
  count(*) filter (where exists (
    select 1 from public.household_members other
    where other.household_id = e.household_id
      and other.user_id is distinct from e.user_id
  )) as readable_by_another_member
from public.expenses e
where e.household_id is not null
  and e.privacy_scope::text in ('private', 'balances_only')
group by e.privacy_scope::text
order by 1;

-- 2. Rows with no privacy value. The fix treats these as 'full', as before.
--    The row policy on public.expenses hides them from direct reads instead,
--    so a non-zero count is worth a look.
select count(*) as shared_rows_without_privacy_scope
from public.expenses e
where e.household_id is not null and e.privacy_scope is null;

-- 3. When the restricted rows were written, to judge how long the exposure
--    could have lasted.
select
  date_trunc('month', e.created_at)::date as month,
  e.privacy_scope::text as privacy_scope,
  count(*) as transactions
from public.expenses e
where e.household_id is not null
  and e.privacy_scope::text in ('private', 'balances_only')
group by 1, 2
order by 1, 2;

rollback;
