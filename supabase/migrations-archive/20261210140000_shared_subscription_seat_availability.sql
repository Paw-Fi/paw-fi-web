create or replace function public.get_shared_subscription_seat_availability()
returns table (seat_limit integer, remaining_seats integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
    v_actor_id uuid := auth.uid();
    v_owner_id uuid := v_actor_id;
    v_visited uuid[] := array[]::uuid[];
    v_subscription record;
    -- Match bind_user_to_household_subscription and the grant limit trigger.
    v_seat_limit constant integer := 5;
begin
    if v_actor_id is null then
        raise insufficient_privilege using message = 'Authentication required';
    end if;

    loop
        if v_owner_id = any(v_visited) or cardinality(v_visited) >= 10 then
            raise data_exception using message = 'Invalid subscription ownership chain';
        end if;
        v_visited := array_append(v_visited, v_owner_id);

        select s.plan, s.status, coalesce(s.current_period_end, s.trial_end) as period_end,
               s.bound_to_user_id
          into v_subscription
          from public.subscriptions s
         where s.user_id = v_owner_id
         order by s.created_at desc
         limit 1;

        if not found then
            if v_owner_id <> v_actor_id then
                raise data_exception using message = 'Subscription sharing owner unavailable';
            end if;
            return query select v_seat_limit, null::integer;
            return;
        end if;

        -- The invite handler checks the Space owner first, and the binding
        -- function checks Plus access again at the root of the grant chain.
        if (v_owner_id = v_actor_id or v_subscription.bound_to_user_id is null)
           and not coalesce(
               (v_subscription.plan = 'lifetime' and v_subscription.status = 'active')
               or (
                   v_subscription.plan <> 'free'
                   and v_subscription.status in ('active', 'trialing', 'past_due')
                   and v_subscription.period_end > now()
               ), false
           ) then
            return query select v_seat_limit, null::integer;
            return;
        end if;

        exit when v_subscription.bound_to_user_id is null;
        v_owner_id := v_subscription.bound_to_user_id;
    end loop;

    -- Each bound subscription consumes a seat in the root pool, regardless of
    -- which Space originally granted it. The owner's subscription uses no seat.
    return query
    select v_seat_limit, greatest(v_seat_limit - count(*)::integer, 0)
      from public.subscriptions s
     where s.bound_to_user_id = v_owner_id;
end;
$$;

revoke all on function public.get_shared_subscription_seat_availability()
    from public, anon, authenticated, service_role;
grant execute on function public.get_shared_subscription_seat_availability()
    to authenticated;

notify pgrst, 'reload schema';
