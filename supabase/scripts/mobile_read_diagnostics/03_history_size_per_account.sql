-- READ-ONLY. How large transaction histories are, to size the benchmarks and
-- to know how many accounts the full-history reads hurt most.
begin;
set transaction read only;

with per_account as (
  select e.user_id, count(*) as transactions
  from public.expenses e
  where e.user_id is not null and e.deleted_at is null
  group by e.user_id
)
select
  count(*) as accounts,
  percentile_disc(0.50) within group (order by transactions) as p50,
  percentile_disc(0.90) within group (order by transactions) as p90,
  percentile_disc(0.99) within group (order by transactions) as p99,
  max(transactions) as largest,
  count(*) filter (where transactions >= 1000) as accounts_1k_plus,
  count(*) filter (where transactions >= 10000) as accounts_10k_plus,
  count(*) filter (where transactions >= 50000) as accounts_50k_plus
from per_account;

-- Shared Spaces by size.
with per_space as (
  select e.household_id, count(*) as transactions
  from public.expenses e
  where e.household_id is not null and e.deleted_at is null
  group by e.household_id
)
select
  count(*) as spaces,
  percentile_disc(0.50) within group (order by transactions) as p50,
  percentile_disc(0.99) within group (order by transactions) as p99,
  max(transactions) as largest
from per_space;

-- The ten largest accounts, to pick one for 05_read_timings.sql.
select e.user_id, count(*) as transactions
from public.expenses e
where e.user_id is not null and e.deleted_at is null
group by e.user_id
order by 2 desc
limit 10;

rollback;
