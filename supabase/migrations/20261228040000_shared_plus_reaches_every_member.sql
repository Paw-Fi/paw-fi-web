-- Every member of a Space shares the owner's Plus, also when they joined before
-- the plan started or had a plan of their own that has ended. (Release audit M-9)
--
-- Sharing was only tried once, when a member joined:
--   A. The owner had no plan yet: the member was not bound, and
--      cascade_subscription_upgrade only refreshed members who were bound.
--   B. The member had a plan of their own that ended later. Nothing tried again,
--      and bind_user_to_household_subscription refused every row that still
--      carried a purchase id; the Stripe downgrade and a trial that paused
--      without a card both keep the Stripe subscription id.
--
-- What changes:
--   1. bind_user_to_household_subscription: the Stripe subscription id of a plan
--      that has ended (plan free, or status canceled, unpaid, incomplete_expired
--      or paused) no longer refuses. Everything else is as before: a running own
--      plan, a store purchase (App Store, Play) and the limit of 5 shared seats
--      still refuse. The customer id is kept in user_stripe_mapping, as before.
--   2. New share_plus_with_space_members_v1(user): binds this account to a Space
--      it belongs to when it has no plan of its own, then binds the members of
--      its Spaces who borrow no plan yet. Every decision is made by
--      bind_user_to_household_subscription. Sharing here never shortens what an
--      account has: a running trial of its own gives way only to a plan that
--      lasts at least as long (joining a Space keeps its old rule). Server only.
--      Someone still bound to a plan that has ended borrows no plan: a trial can
--      end without any notice, and a paused one keeps its members bound. "Ended"
--      is user_has_plus_entitlement of the account the plan belongs to. That
--      function is created here with Production's text and rights, because Dev
--      gets it only with 20261228132000 and the repair needs it.
--   3. cascade_subscription_upgrade and cascade_subscription_cancellation call
--      it. The payment functions already call one of the two every time an
--      account's plan starts, changes, pauses or ends.
--   4. New trigger keep_shared_plan_when_own_stripe_plan_has_ended: Stripe can
--      still send a notice for the old plan of a member who shares a plan now.
--      A write that would put that ended plan back on the member's row is
--      skipped, so the shared plan stays. Before, such a member could not
--      exist; without the trigger the notice would fail on
--      check_bound_user_no_stripe each time Stripe repeats it.
--   5. Repair, once: members of Spaces whose owner has Plus today, who borrow no
--      plan that runs and have none of their own, are bound in the order they
--      joined. Nobody with a running plan or trial is touched, and a full Space
--      (5 seats) stays as it is. Running it again changes nothing. A member
--      whose copy of a running plan has ended gets a new one: a plan given by
--      hand in the database is not passed on by itself (one member on
--      Production; afterwards run cascade_subscription_upgrade for its owner).
--   6. revoke_lifetime_entitlement_v1 leaves a shared Lifetime alone. Stripe
--      sends several notices for one refund. The first ends the member's own
--      Lifetime, and with (3) the member shares the owner's plan at once; the
--      next one would have taken that shared Lifetime away, because the row
--      keeps the id of the member's own purchase.
--
-- The four redefined functions start from the baseline (20261205000000), the
-- only place that defines them. CREATE OR REPLACE keeps owner and grants.
-- Rollback: drop the trigger and its function, re-create the four functions
-- from the baseline and drop share_plus_with_space_members_v1. The repaired
-- members keep their shared plan.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.user_has_plus_entitlement(p_user_id uuid) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  select exists (
    select 1
    from public.subscriptions s
    where s.user_id = p_user_id
      and coalesce(s.plan, 'free') <> 'free'
      and (
        (s.plan = 'lifetime' and s.status = 'active')
        or (
          s.status in ('trialing', 'active', 'past_due')
          and s.current_period_end is not null
          and s.current_period_end > now()
        )
      )
  );
$$;

revoke all on function public.user_has_plus_entitlement(uuid) from public, anon, authenticated;
grant execute on function public.user_has_plus_entitlement(uuid) to service_role;

create or replace function public.bind_user_to_household_subscription(p_user_id uuid, p_household_id uuid)
returns boolean
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_household_owner_id uuid;
    v_effective_owner_id uuid;
    v_owner_subscription record;
    v_existing_subscription record;
    v_hop_count integer := 0;
    v_owner_period_end timestamptz;
    v_existing_period_end timestamptz;
    v_has_existing_subscription boolean := false;
    v_existing_has_direct_access boolean := false;
    v_existing_has_purchase_identifiers boolean := false;
    v_existing_is_auto_granted_trial boolean := false;
    v_existing_plan_has_ended boolean := false;
    v_existing_grant_count integer := 0;
    v_descendant_grant_count integer := 0;
    v_descendant_has_purchase_identifiers boolean := false;
    v_descendant_chain_has_cycle boolean := false;
    v_binding_created boolean := false;
    v_owner_chain_ids uuid[] := array[]::uuid[];
    v_lock_user_id uuid;
    v_locked_root_id uuid;
begin
    select owner_id into v_household_owner_id
    from public.households
    where id = p_household_id;

    if v_household_owner_id is null then
        raise exception 'Household not found';
    end if;

    if v_household_owner_id = p_user_id then
        return false;
    end if;

    if not exists (
        select 1
        from public.household_members
        where household_id = p_household_id
          and user_id = p_user_id
    ) then
        raise exception 'User is not a member of this household';
    end if;

    select *
    into v_existing_subscription
    from public.subscriptions
    where user_id = p_user_id
    order by created_at desc
    limit 1;

    v_has_existing_subscription := found;

    if v_has_existing_subscription then
        v_existing_has_purchase_identifiers :=
            v_existing_subscription.stripe_subscription_id is not null
            or v_existing_subscription.store_product_id is not null
            or v_existing_subscription.app_store_transaction_id is not null
            or v_existing_subscription.app_store_original_transaction_id is not null
            or v_existing_subscription.play_purchase_token is not null
            or v_existing_subscription.play_order_id is not null;

        -- A Stripe plan that has ended leaves its subscription id on the row
        -- (downgrade to free, or a trial that paused without a card). That id
        -- is no purchase any more and does not refuse sharing. Store purchases
        -- keep refusing: their ids are how later store notices find the account.
        v_existing_plan_has_ended :=
            v_existing_subscription.bound_to_user_id is null
            and v_existing_subscription.stripe_subscription_id is not null
            and v_existing_subscription.store_product_id is null
            and v_existing_subscription.app_store_transaction_id is null
            and v_existing_subscription.app_store_original_transaction_id is null
            and v_existing_subscription.play_purchase_token is null
            and v_existing_subscription.play_order_id is null
            and (
                coalesce(v_existing_subscription.plan, 'free') = 'free'
                or v_existing_subscription.status in (
                    'canceled',
                    'unpaid',
                    'incomplete_expired',
                    'paused'
                )
            );

        -- The onboarding trial reservation marker is written atomically before
        -- the identifier-free trial row. A Stripe customer id alone is not
        -- purchase evidence because opening the billing portal can create one.
        select exists (
            select 1
            from public.users
            where id = p_user_id
              and paywall_return_trial_granted_at is not null
        )
        into v_existing_is_auto_granted_trial;

        v_existing_is_auto_granted_trial :=
            v_existing_is_auto_granted_trial
            and v_existing_subscription.status = 'trialing'
            and not v_existing_has_purchase_identifiers;

        -- Durable provider purchase identifiers always win, including genuine
        -- Stripe, App Store, and Play Store trials.
        if v_existing_has_purchase_identifiers
           and not v_existing_plan_has_ended then
            return false;
        end if;
    end if;

    if v_has_existing_subscription
       and v_existing_subscription.bound_to_user_id is null then
        v_existing_period_end := coalesce(
            v_existing_subscription.current_period_end,
            v_existing_subscription.trial_end
        );

        v_existing_has_direct_access :=
            (
                v_existing_subscription.plan = 'lifetime'
                and v_existing_subscription.status = 'active'
            )
            or (
                v_existing_subscription.plan <> 'free'
                and v_existing_subscription.status = 'active'
                and (
                    v_existing_subscription.plan = 'lifetime'
                    or (
                        v_existing_period_end is not null
                        and v_existing_period_end > now()
                    )
                )
            )
            or (
                v_existing_subscription.plan <> 'free'
                and v_existing_subscription.status = 'trialing'
                and v_existing_period_end is not null
                and v_existing_period_end > now()
            )
            or (
                v_existing_subscription.plan <> 'free'
                and v_existing_subscription.status = 'past_due'
                and v_existing_period_end is not null
                and v_existing_period_end > now()
            );

        -- Only trials carrying Moneko's authoritative automatic-grant marker
        -- may replace active direct access. Identifier-free trial rows without
        -- that marker remain protected.
        if v_existing_has_direct_access
           and not v_existing_is_auto_granted_trial then
            return false;
        end if;
    end if;

    v_effective_owner_id := v_household_owner_id;
    v_owner_chain_ids := array[v_household_owner_id];

    loop
        v_hop_count := v_hop_count + 1;

        if v_hop_count > 10 then
            raise exception 'Subscription ownership chain is too deep';
        end if;

        select *
        into v_owner_subscription
        from public.subscriptions
        where user_id = v_effective_owner_id
        order by created_at desc
        limit 1;

        if not found or v_owner_subscription.plan is null then
            return false;
        end if;

        exit when v_owner_subscription.bound_to_user_id is null;

        if v_owner_subscription.bound_to_user_id = v_effective_owner_id then
            raise exception 'Subscription ownership chain contains a cycle';
        end if;

        v_effective_owner_id := v_owner_subscription.bound_to_user_id;

        if not v_effective_owner_id = any(v_owner_chain_ids) then
            v_owner_chain_ids := array_append(
                v_owner_chain_ids,
                v_effective_owner_id
            );
        end if;
    end loop;

    if v_effective_owner_id = p_user_id then
        return false;
    end if;

    v_owner_period_end := coalesce(
        v_owner_subscription.current_period_end,
        v_owner_subscription.trial_end
    );

    if not (
        (
            v_owner_subscription.plan = 'lifetime'
            and v_owner_subscription.status = 'active'
        )
        or (
            v_owner_subscription.plan <> 'free'
            and v_owner_subscription.status = 'active'
            and (
                v_owner_subscription.plan = 'lifetime'
                or (
                    v_owner_period_end is not null
                    and v_owner_period_end > now()
                )
            )
        )
        or (
            v_owner_subscription.plan <> 'free'
            and v_owner_subscription.status = 'trialing'
            and v_owner_period_end is not null
            and v_owner_period_end > now()
        )
        or (
            v_owner_subscription.plan <> 'free'
            and v_owner_subscription.status = 'past_due'
            and v_owner_period_end is not null
            and v_owner_period_end > now()
        )
    ) then
        return false;
    end if;

    -- Serialize the target and every ownership-chain node in deterministic
    -- order. This prevents both double-binding and an intermediate owner being
    -- rebound while a downstream grant is being created.
    v_locked_root_id := v_effective_owner_id;

    for v_lock_user_id in
        select distinct lock_user_id
        from unnest(v_owner_chain_ids || array[p_user_id]) as lock_ids(lock_user_id)
        order by lock_user_id
    loop
        perform pg_advisory_xact_lock(hashtext(v_lock_user_id::text));
    end loop;

    perform 1
    from public.subscriptions
    where user_id = any(v_owner_chain_ids)
    order by user_id
    for update;

    -- Provider webhooks do not use the advisory locks, so validate the locked
    -- chain again after waiting for any concurrent row update.
    v_effective_owner_id := v_household_owner_id;
    v_hop_count := 0;

    loop
        v_hop_count := v_hop_count + 1;

        if v_hop_count > 10 then
            raise exception 'Subscription ownership chain is too deep';
        end if;

        select *
        into v_owner_subscription
        from public.subscriptions
        where user_id = v_effective_owner_id
        order by created_at desc
        limit 1;

        if not found then
            return false;
        end if;

        exit when v_owner_subscription.bound_to_user_id is null;
        v_effective_owner_id := v_owner_subscription.bound_to_user_id;
    end loop;

    if v_effective_owner_id is distinct from v_locked_root_id then
        return false;
    end if;

    -- Re-read and lock the root after serialization so a concurrent provider
    -- webhook cannot invalidate the lifecycle between validation and binding.
    select *
    into v_owner_subscription
    from public.subscriptions
    where user_id = v_effective_owner_id
    order by created_at desc
    limit 1
    for update;

    if not found or v_owner_subscription.bound_to_user_id is not null then
        return false;
    end if;

    v_owner_period_end := coalesce(
        v_owner_subscription.current_period_end,
        v_owner_subscription.trial_end
    );

    if not (
        (
            v_owner_subscription.plan = 'lifetime'
            and v_owner_subscription.status = 'active'
        )
        or (
            v_owner_subscription.plan <> 'free'
            and v_owner_subscription.status in ('active', 'trialing', 'past_due')
            and v_owner_period_end is not null
            and v_owner_period_end > now()
        )
    ) then
        return false;
    end if;

    -- Re-read and lock the target too. The earlier check is only a fast exit;
    -- this locked check is authoritative against a simultaneous purchase.
    select *
    into v_existing_subscription
    from public.subscriptions
    where user_id = p_user_id
    order by created_at desc
    limit 1
    for update;

    v_has_existing_subscription := found;
    v_existing_has_purchase_identifiers := false;
    v_existing_plan_has_ended := false;
    v_existing_is_auto_granted_trial := false;
    v_existing_has_direct_access := false;

    if v_has_existing_subscription then
        v_existing_has_purchase_identifiers :=
            v_existing_subscription.stripe_subscription_id is not null
            or v_existing_subscription.store_product_id is not null
            or v_existing_subscription.app_store_transaction_id is not null
            or v_existing_subscription.app_store_original_transaction_id is not null
            or v_existing_subscription.play_purchase_token is not null
            or v_existing_subscription.play_order_id is not null;

        -- A Stripe plan that has ended leaves its subscription id on the row
        -- (downgrade to free, or a trial that paused without a card). That id
        -- is no purchase any more and does not refuse sharing. Store purchases
        -- keep refusing: their ids are how later store notices find the account.
        v_existing_plan_has_ended :=
            v_existing_subscription.bound_to_user_id is null
            and v_existing_subscription.stripe_subscription_id is not null
            and v_existing_subscription.store_product_id is null
            and v_existing_subscription.app_store_transaction_id is null
            and v_existing_subscription.app_store_original_transaction_id is null
            and v_existing_subscription.play_purchase_token is null
            and v_existing_subscription.play_order_id is null
            and (
                coalesce(v_existing_subscription.plan, 'free') = 'free'
                or v_existing_subscription.status in (
                    'canceled',
                    'unpaid',
                    'incomplete_expired',
                    'paused'
                )
            );

        if v_existing_has_purchase_identifiers
           and not v_existing_plan_has_ended then
            return false;
        end if;

        select exists (
            select 1
            from public.users
            where id = p_user_id
              and paywall_return_trial_granted_at is not null
        )
        into v_existing_is_auto_granted_trial;

        v_existing_is_auto_granted_trial :=
            v_existing_is_auto_granted_trial
            and v_existing_subscription.status = 'trialing';

        if v_existing_subscription.bound_to_user_id is null then
            v_existing_period_end := coalesce(
                v_existing_subscription.current_period_end,
                v_existing_subscription.trial_end
            );

            v_existing_has_direct_access :=
                (
                    v_existing_subscription.plan = 'lifetime'
                    and v_existing_subscription.status = 'active'
                )
                or (
                    v_existing_subscription.plan <> 'free'
                    and v_existing_subscription.status in (
                        'active',
                        'trialing',
                        'past_due'
                    )
                    and v_existing_period_end is not null
                    and v_existing_period_end > now()
                );

            if v_existing_has_direct_access
               and not v_existing_is_auto_granted_trial then
                return false;
            end if;
        end if;
    end if;

    -- A user can already be a grant owner before joining another household.
    -- Flatten their entire borrowed subtree to the new root owner so future
    -- upgrade/cancellation cascades cannot leave stale intermediate grants.
    with recursive descendants(user_id) as (
        select user_id
        from public.subscriptions
        where bound_to_user_id = p_user_id

        union

        select child.user_id
        from public.subscriptions child
        join descendants parent
          on child.bound_to_user_id = parent.user_id
    )
    select
        count(*)::integer,
        coalesce(bool_or(
            s.stripe_subscription_id is not null
            or s.store_product_id is not null
            or s.app_store_transaction_id is not null
            or s.app_store_original_transaction_id is not null
            or s.play_purchase_token is not null
            or s.play_order_id is not null
        ), false),
        coalesce(bool_or(descendants.user_id = p_user_id), false)
    into
        v_descendant_grant_count,
        v_descendant_has_purchase_identifiers,
        v_descendant_chain_has_cycle
    from descendants
    join public.subscriptions s on s.user_id = descendants.user_id;

    if v_descendant_chain_has_cycle then
        raise exception 'Subscription grant chain contains a cycle';
    end if;

    if v_descendant_has_purchase_identifiers then
        return false;
    end if;

    select count(*)
    into v_existing_grant_count
    from public.subscriptions
    where bound_to_user_id = v_effective_owner_id
      and user_id <> p_user_id;

    -- The target user consumes one root grant and every descendant remains a
    -- distinct grant after flattening.
    if v_existing_grant_count + v_descendant_grant_count + 1 > 5 then
        return false;
    end if;

    -- A Stripe customer id alone is account metadata, not purchase evidence.
    -- Preserve it in the dedicated mapping before clearing the borrowed row.
    if v_has_existing_subscription
       and nullif(trim(v_existing_subscription.stripe_customer_id), '') is not null then
        insert into public.user_stripe_mapping (user_id, stripe_customer_id)
        values (p_user_id, v_existing_subscription.stripe_customer_id)
        on conflict (user_id) do update set
            stripe_customer_id = excluded.stripe_customer_id;
    end if;

    with recursive descendants(user_id) as (
        select user_id
        from public.subscriptions
        where bound_to_user_id = p_user_id

        union

        select child.user_id
        from public.subscriptions child
        join descendants parent
          on child.bound_to_user_id = parent.user_id
    )
    insert into public.user_stripe_mapping (user_id, stripe_customer_id)
    select descendants.user_id, subscriptions.stripe_customer_id
    from descendants
    join public.subscriptions subscriptions
      on subscriptions.user_id = descendants.user_id
    where nullif(trim(subscriptions.stripe_customer_id), '') is not null
    on conflict (user_id) do update set
        stripe_customer_id = excluded.stripe_customer_id;

    insert into public.subscriptions (
        user_id,
        plan,
        status,
        bound_to_user_id,
        bound_to_household_id,
        provider,
        stripe_subscription_id,
        stripe_customer_id,
        billing_interval,
        current_period_end,
        cancel_at_period_end,
        trial_start,
        trial_end,
        ended_at,
        store_product_id,
        app_store_transaction_id,
        app_store_original_transaction_id,
        app_store_environment,
        app_store_in_app_ownership_type,
        play_purchase_token,
        play_order_id,
        play_package_name,
        created_at,
        updated_at
    )
    values (
        p_user_id,
        v_owner_subscription.plan,
        v_owner_subscription.status,
        v_effective_owner_id,
        p_household_id,
        v_owner_subscription.provider,
        null,
        null,
        v_owner_subscription.billing_interval,
        v_owner_subscription.current_period_end,
        false,
        v_owner_subscription.trial_start,
        v_owner_subscription.trial_end,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        now(),
        now()
    )
    on conflict (user_id) do update set
        plan = excluded.plan,
        status = excluded.status,
        bound_to_user_id = excluded.bound_to_user_id,
        bound_to_household_id = excluded.bound_to_household_id,
        provider = excluded.provider,
        stripe_subscription_id = null,
        stripe_customer_id = null,
        billing_interval = excluded.billing_interval,
        current_period_end = excluded.current_period_end,
        cancel_at_period_end = false,
        trial_start = excluded.trial_start,
        trial_end = excluded.trial_end,
        ended_at = null,
        store_product_id = null,
        app_store_transaction_id = null,
        app_store_original_transaction_id = null,
        app_store_environment = null,
        app_store_in_app_ownership_type = null,
        play_purchase_token = null,
        play_order_id = null,
        play_package_name = null,
        updated_at = now()
    where (
            public.subscriptions.bound_to_user_id is not null
            or coalesce(public.subscriptions.plan, 'free') = 'free'
            or public.subscriptions.status = 'trialing'
            or (
                coalesce(public.subscriptions.plan, 'free') <> 'free'
                and not (
                    (
                        public.subscriptions.plan = 'lifetime'
                        and public.subscriptions.status = 'active'
                    )
                    or (
                        public.subscriptions.plan <> 'free'
                        and public.subscriptions.status = 'active'
                        and (
                            public.subscriptions.plan = 'lifetime'
                            or (
                                coalesce(
                                    public.subscriptions.current_period_end,
                                    public.subscriptions.trial_end
                                ) is not null
                                and coalesce(
                                    public.subscriptions.current_period_end,
                                    public.subscriptions.trial_end
                                ) > now()
                            )
                        )
                    )
                    or (
                        public.subscriptions.plan <> 'free'
                        and public.subscriptions.status = 'past_due'
                        and coalesce(
                            public.subscriptions.current_period_end,
                            public.subscriptions.trial_end
                        ) is not null
                        and coalesce(
                            public.subscriptions.current_period_end,
                            public.subscriptions.trial_end
                        ) > now()
                    )
                )
            )
        )
      and (
            public.subscriptions.stripe_subscription_id is null
            or v_existing_plan_has_ended
          )
      and public.subscriptions.store_product_id is null
      and public.subscriptions.app_store_transaction_id is null
      and public.subscriptions.app_store_original_transaction_id is null
      and public.subscriptions.play_purchase_token is null
      and public.subscriptions.play_order_id is null;

    v_binding_created := found;

    if not v_binding_created then
        return false;
    end if;

    with recursive descendants(user_id) as (
        select user_id
        from public.subscriptions
        where bound_to_user_id = p_user_id

        union

        select child.user_id
        from public.subscriptions child
        join descendants parent
          on child.bound_to_user_id = parent.user_id
    )
    update public.subscriptions s
    set
        plan = v_owner_subscription.plan,
        status = v_owner_subscription.status,
        bound_to_user_id = v_effective_owner_id,
        provider = v_owner_subscription.provider,
        stripe_subscription_id = null,
        stripe_customer_id = null,
        billing_interval = v_owner_subscription.billing_interval,
        current_period_end = v_owner_subscription.current_period_end,
        cancel_at_period_end = false,
        trial_start = v_owner_subscription.trial_start,
        trial_end = v_owner_subscription.trial_end,
        ended_at = null,
        store_product_id = null,
        app_store_transaction_id = null,
        app_store_original_transaction_id = null,
        app_store_environment = null,
        app_store_in_app_ownership_type = null,
        play_purchase_token = null,
        play_order_id = null,
        play_package_name = null,
        updated_at = now()
    where s.user_id in (select user_id from descendants);

    return true;
end;
$$;

create or replace function public.share_plus_with_space_members_v1(p_user_id uuid)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_candidate record;
    v_bound_count integer := 0;
    v_bound_in_round integer;
    v_round integer := 0;
begin
    if p_user_id is null then
        return 0;
    end if;

    -- This account itself, newest Space first, as when a shared plan is removed.
    -- An account with a running plan of its own is refused by the binding, and
    -- a binding to a plan that has ended counts as none.
    if not exists (
        select 1
        from public.subscriptions own
        where own.user_id = p_user_id
          and public.user_has_plus_entitlement(own.bound_to_user_id)
    ) then
        for v_candidate in
            select member.household_id
            from public.household_members member
            join public.households space on space.id = member.household_id
            where member.user_id = p_user_id
              and space.owner_id <> p_user_id
              -- Sharing never shortens what an account has: a running trial
              -- of its own gives way only to a plan that lasts as long.
              and not exists (
                  select 1
                  from public.subscriptions own
                  left join public.subscriptions owner_plan
                    on owner_plan.user_id = space.owner_id
                  join public.subscriptions shared_plan
                    on shared_plan.user_id
                      = coalesce(owner_plan.bound_to_user_id, space.owner_id)
                  where own.user_id = member.user_id
                    and own.bound_to_user_id is null
                    and own.plan <> 'free'
                    and own.status = 'trialing'
                    and coalesce(own.current_period_end, own.trial_end) > now()
                    and shared_plan.plan <> 'lifetime'
                    and coalesce(own.current_period_end, own.trial_end)
                        > coalesce(
                            shared_plan.current_period_end,
                            shared_plan.trial_end
                        )
              )
            order by member.joined_at desc, member.created_at desc,
                member.household_id
        loop
            begin
                if public.bind_user_to_household_subscription(
                    p_user_id,
                    v_candidate.household_id
                ) then
                    v_bound_count := v_bound_count + 1;
                    exit;
                end if;
            exception when others then
                -- One Space that cannot be used must not fail the plan change.
                raise warning 'share_plus_with_space_members_v1: account % was not bound to Space %: % (%)',
                    p_user_id, v_candidate.household_id, sqlerrm, sqlstate;
            end;
        end loop;
    end if;

    -- The members of this account's Spaces, and of the Spaces of the accounts
    -- that borrow its plan, in the order they joined. A newly bound member may
    -- own a Space too, so the search repeats while it still binds someone.
    loop
        v_round := v_round + 1;
        v_bound_in_round := 0;

        for v_candidate in
            select candidate.user_id, candidate.household_id
            from (
                select distinct on (member.user_id)
                    member.user_id,
                    member.household_id,
                    member.joined_at,
                    member.created_at
                from public.household_members member
                join public.households space on space.id = member.household_id
                left join public.subscriptions borrowed
                  on borrowed.user_id = member.user_id
                where (
                        space.owner_id = p_user_id
                        or space.owner_id in (
                            select grantee.user_id
                            from public.subscriptions grantee
                            where grantee.bound_to_user_id = p_user_id
                        )
                    )
                  and member.user_id <> space.owner_id
                  and member.user_id <> p_user_id
                  and not public.user_has_plus_entitlement(borrowed.bound_to_user_id)
                  -- Sharing never shortens what an account has: a running trial
                  -- of its own gives way only to a plan that lasts as long.
                  and not exists (
                      select 1
                      from public.subscriptions own
                      left join public.subscriptions owner_plan
                        on owner_plan.user_id = space.owner_id
                      join public.subscriptions shared_plan
                        on shared_plan.user_id
                          = coalesce(owner_plan.bound_to_user_id, space.owner_id)
                      where own.user_id = member.user_id
                        and own.bound_to_user_id is null
                        and own.plan <> 'free'
                        and own.status = 'trialing'
                        and coalesce(own.current_period_end, own.trial_end) > now()
                        and shared_plan.plan <> 'lifetime'
                        and coalesce(own.current_period_end, own.trial_end)
                            > coalesce(
                                shared_plan.current_period_end,
                                shared_plan.trial_end
                            )
                  )
                order by member.user_id, member.joined_at, member.created_at,
                    member.household_id
            ) candidate
            order by candidate.joined_at, candidate.created_at, candidate.user_id
        loop
            begin
                if public.bind_user_to_household_subscription(
                    v_candidate.user_id,
                    v_candidate.household_id
                ) then
                    v_bound_in_round := v_bound_in_round + 1;
                end if;
            exception when others then
                -- One member who cannot be bound must not fail the plan change.
                raise warning 'share_plus_with_space_members_v1: member % of Space % was not bound: % (%)',
                    v_candidate.user_id, v_candidate.household_id, sqlerrm, sqlstate;
            end;
        end loop;

        v_bound_count := v_bound_count + v_bound_in_round;
        exit when v_bound_in_round = 0 or v_round >= 5;
    end loop;

    return v_bound_count;
end;
$$;

revoke all on function public.share_plus_with_space_members_v1(uuid) from public, anon, authenticated;
grant execute on function public.share_plus_with_space_members_v1(uuid) to service_role;

create or replace function public.cascade_subscription_upgrade(p_owner_user_id uuid, p_new_plan text, p_new_status text)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_affected_count integer;
    v_newly_bound_count integer;
    v_owner_subscription record;
begin
    select
        plan,
        status,
        provider,
        billing_interval,
        current_period_end,
        trial_start,
        trial_end
    into v_owner_subscription
    from public.subscriptions
    where user_id = p_owner_user_id
    order by created_at desc
    limit 1;

    if not found then
        return 0;
    end if;

    -- Members who joined before this plan started were never given it. They are
    -- bound before the rows below are locked: the binding takes its advisory
    -- locks first and its rows second, and so does this function.
    v_newly_bound_count :=
        public.share_plus_with_space_members_v1(p_owner_user_id);

    update public.subscriptions
    set
        plan = v_owner_subscription.plan,
        status = v_owner_subscription.status,
        provider = v_owner_subscription.provider,
        billing_interval = v_owner_subscription.billing_interval,
        current_period_end = v_owner_subscription.current_period_end,
        cancel_at_period_end = false,
        trial_start = v_owner_subscription.trial_start,
        trial_end = v_owner_subscription.trial_end,
        stripe_subscription_id = null,
        stripe_customer_id = null,
        ended_at = null,
        updated_at = now()
    where bound_to_user_id = p_owner_user_id
      and stripe_subscription_id is null
      and store_product_id is null
      and app_store_transaction_id is null
      and app_store_original_transaction_id is null
      and play_purchase_token is null
      and play_order_id is null;

    get diagnostics v_affected_count = row_count;

    -- The members bound above are among the rows refreshed here.
    return greatest(v_affected_count, v_newly_bound_count);
end;
$$;

create or replace function public.cascade_subscription_cancellation(p_owner_user_id uuid)
returns integer
language plpgsql
security definer
set search_path to 'public'
as $$
declare
    v_affected_count integer;
    v_owner_stripe_customer_id text;
    v_candidate record;
begin
    select stripe_customer_id
    into v_owner_stripe_customer_id
    from public.subscriptions
    where user_id = p_owner_user_id
    order by created_at desc
    limit 1;

    v_affected_count := 0;

    for v_candidate in
        select user_id, bound_to_household_id
        from public.subscriptions
        where (
                bound_to_user_id = p_owner_user_id
                or (
                    bound_to_user_id is not null
                    and stripe_customer_id = v_owner_stripe_customer_id
                    and stripe_customer_id is not null
                    and user_id <> p_owner_user_id
                )
            )
          and stripe_subscription_id is null
          and store_product_id is null
          and app_store_transaction_id is null
          and app_store_original_transaction_id is null
          and play_purchase_token is null
          and play_order_id is null
    loop
        perform public.remove_household_subscription_binding(
            v_candidate.user_id,
            v_candidate.bound_to_household_id
        );
        v_affected_count := v_affected_count + 1;
    end loop;

    -- The plan that ended may be all that kept this account from sharing the
    -- plan of a Space it belongs to.
    return v_affected_count
        + public.share_plus_with_space_members_v1(p_owner_user_id);
end;
$$;

create or replace function public.revoke_lifetime_entitlement_v1(p_user_id uuid, p_source text, p_source_id text, p_event_id text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
declare
  v_subscription public.subscriptions%rowtype;
begin
  if p_user_id is null
     or p_source not in ('stripe', 'app_store', 'play_store')
     or nullif(trim(p_source_id), '') is null
     or nullif(trim(p_event_id), '') is null
  then
    raise exception 'Invalid lifetime revocation request';
  end if;

  select *
  into v_subscription
  from public.subscriptions
  where user_id = p_user_id
  for update;

  -- A Lifetime somebody shares with this account is not its own: the refund of
  -- an own purchase does not take it away.
  if not found
     or v_subscription.plan <> 'lifetime'
     or v_subscription.status <> 'active'
     or v_subscription.bound_to_user_id is not null
  then
    return false;
  end if;

  -- Legacy Lifetime rows without a durable purchase key are intentionally not
  -- auto-revoked. They require review instead of risking removal of a newer or
  -- manually granted Lifetime entitlement.
  if v_subscription.lifetime_source is distinct from p_source
     or nullif(trim(v_subscription.lifetime_source_id), '') is null
     or v_subscription.lifetime_source_id is distinct from p_source_id
  then
    return false;
  end if;

  perform set_config('moneko.allow_lifetime_revocation', 'on', true);

  update public.subscriptions
  set
    provider = p_source,
    plan = 'free',
    status = 'canceled',
    billing_interval = null,
    current_period_end = null,
    cancel_at_period_end = false,
    trial_start = null,
    trial_end = null,
    stripe_subscription_id = null,
    store_product_id = null,
    app_store_transaction_id = null,
    app_store_original_transaction_id = null,
    app_store_environment = null,
    play_purchase_token = null,
    play_order_id = null,
    play_package_name = null,
    ended_at = now(),
    last_event_id = p_event_id,
    updated_at = now()
  where user_id = p_user_id;

  -- Keep owner revocation and dependent household cancellation in the same
  -- transaction. A retry can therefore never observe a revoked owner whose
  -- borrowed entitlements were left active by a failed second RPC.
  perform public.cascade_subscription_cancellation(p_user_id);

  return true;
end;
$$;

-- A member who shares a plan can still get a Stripe notice for a plan of their
-- own that has ended: the notice of the ending arrives twice (subscription and
-- invoice), and a trial that paused stays at Stripe. The payment function then
-- writes that ended plan onto the row. For a member who shares a plan that
-- write is skipped: the plan they share is what they have. "Ended" is what the
-- binding accepts above. A plan of their own that runs is written as before.
create or replace function public.keep_shared_plan_when_own_stripe_plan_has_ended_v1()
returns trigger
language plpgsql
set search_path to 'public'
as $$
begin
    if coalesce(new.plan, 'free') = 'free'
       or new.status in ('canceled', 'unpaid', 'incomplete_expired', 'paused') then
        return null;
    end if;

    return new;
end;
$$;

revoke all on function public.keep_shared_plan_when_own_stripe_plan_has_ended_v1() from public, anon, authenticated;

commit;

-- The trigger, alone in its transaction: it locks public.subscriptions for a
-- moment and changes no row.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop trigger if exists keep_shared_plan_when_own_stripe_plan_has_ended
    on public.subscriptions;

create trigger keep_shared_plan_when_own_stripe_plan_has_ended
    before update on public.subscriptions
    for each row
    when (
        old.bound_to_user_id is not null
        and new.stripe_subscription_id is not null
    )
    execute function public.keep_shared_plan_when_own_stripe_plan_has_ended_v1();

commit;

-- The repair. It reads the members who should share a plan today and asks the
-- binding for each of them; the binding decides and writes. It changes only
-- subscription rows of members who borrow no plan that runs and have no running
-- plan or trial of their own (and user_stripe_mapping, which keeps their
-- customer id).
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
declare
    v_member record;
    v_bound integer := 0;
    v_bound_in_round integer;
    v_refused integer;
    v_round integer := 0;
begin
    -- A member bound in one round may own a Space whose members can share the
    -- plan from then on, so the search repeats while it still binds someone.
    loop
        v_round := v_round + 1;
        v_bound_in_round := 0;
        v_refused := 0;

        for v_member in
            select candidate.user_id, candidate.household_id
            from (
                select distinct on (member.user_id)
                    member.user_id,
                    member.household_id,
                    member.joined_at,
                    member.created_at
                from public.household_members member
                join public.households space on space.id = member.household_id
                left join public.subscriptions owner_plan
                  on owner_plan.user_id = space.owner_id
                join public.subscriptions root_plan
                  on root_plan.user_id
                    = coalesce(owner_plan.bound_to_user_id, space.owner_id)
                left join public.subscriptions own on own.user_id = member.user_id
                where member.user_id <> space.owner_id
                  and member.user_id <> root_plan.user_id
                  -- The plan that would be shared is running.
                  and root_plan.bound_to_user_id is null
                  and (
                        (root_plan.plan = 'lifetime' and root_plan.status = 'active')
                        or (
                            root_plan.plan <> 'free'
                            and root_plan.status in ('active', 'trialing', 'past_due')
                            and coalesce(
                                root_plan.current_period_end,
                                root_plan.trial_end
                            ) > now()
                        )
                    )
                  -- The member borrows no plan that runs, and has no running plan
                  -- or trial (the row of a bound member is a copy, not their own:
                  -- an old copy of a plan that runs gives no Plus either).
                  and not (
                        public.user_has_plus_entitlement(own.bound_to_user_id)
                        and public.user_has_plus_entitlement(own.user_id)
                    )
                  and (
                        own.bound_to_user_id is not null
                        or not coalesce(
                            (own.plan = 'lifetime' and own.status = 'active')
                            or (
                                own.plan <> 'free'
                                and own.status in ('active', 'trialing', 'past_due')
                                and coalesce(own.current_period_end, own.trial_end)
                                    > now()
                            ),
                            false
                        )
                    )
                order by member.user_id, member.joined_at, member.created_at,
                    member.household_id
            ) candidate
            order by candidate.joined_at, candidate.created_at, candidate.user_id
        loop
            begin
                if public.bind_user_to_household_subscription(
                    v_member.user_id,
                    v_member.household_id
                ) then
                    v_bound_in_round := v_bound_in_round + 1;
                else
                    v_refused := v_refused + 1;
                end if;
            exception when others then
                v_refused := v_refused + 1;
                raise warning 'shared Plus repair: member % of Space % was not bound: % (%)',
                    v_member.user_id, v_member.household_id, sqlerrm, sqlstate;
            end;
        end loop;

        v_bound := v_bound + v_bound_in_round;
        exit when v_bound_in_round = 0 or v_round >= 5;
    end loop;

    raise notice 'shared Plus repair: % members bound, % left as they were', v_bound, v_refused;
end;
$$;

commit;
