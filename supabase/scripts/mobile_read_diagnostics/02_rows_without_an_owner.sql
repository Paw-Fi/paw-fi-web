-- READ-ONLY. Transactions saved through a contact that carry no user_id.
--
-- Shipped mobile clients cannot store such a row: the write throws, the whole
-- delta page is rolled back and the sync cursor never advances. Every account
-- counted in query 2 has therefore had no working delta sync, and has been
-- loading transactions through full reads instead.
begin;
set transaction read only;

-- 1. How many rows, and whether their contact resolves to an account.
select
  (e.household_id is not null) as in_shared_space,
  (contact.user_id is not null) as contact_has_account,
  count(*) as transactions,
  count(*) filter (where e.deleted_at is null) as not_deleted
from public.expenses e
left join public.user_contacts contact on contact.id = e.contact_id
where e.user_id is null
group by 1, 2
order by 1, 2;

-- 2. Accounts whose delta delivers at least one such row.
select count(distinct contact.user_id) as accounts_with_a_blocked_delta
from public.expenses e
join public.user_contacts contact on contact.id = e.contact_id
where e.user_id is null and contact.user_id is not null;

-- 3. Rows nobody can be named as owner of. The new delta leaves them out;
--    this should be zero or close to it.
select count(*) as rows_without_any_resolvable_owner
from public.expenses e
left join public.user_contacts contact on contact.id = e.contact_id
where e.user_id is null and contact.user_id is null and e.deleted_at is null;

rollback;
