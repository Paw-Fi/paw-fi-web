-- Read-only, all owners and all Spaces. One row per reused key, including soft deletions.
-- No rows means no existing keyed collisions for the proposed receipt identity.
select e.user_id, e.idempotency_key, count(*) as total_rows,
       count(*) filter (where e.deleted_at is null) as active_rows,
       jsonb_agg(jsonb_build_object('id', e.id, 'type', e.type,
         'household_id', e.household_id, 'created_at', e.created_at,
         'deleted_at', e.deleted_at) order by e.created_at, e.id) as records
from public.expenses e
where e.user_id is not null and e.idempotency_key is not null
group by e.user_id, e.idempotency_key
having count(*) > 1
order by count(*) desc, e.user_id, e.idempotency_key;
