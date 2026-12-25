-- A late payment no longer counts as "no Plus" when a second bank is connected.
-- (Release audit M-3; the owner's decision: one Plus rule everywhere.)
--
-- Paid Plus may connect any number of banks, a trial one. The trigger checked
-- that with a rule of its own, which knew only the status 'active': a renewal
-- that Stripe or the App Store is still collecting ('past_due') was refused
-- although Plus was running.
--
-- What changes:
--   1. enforce_plaid_connection_limit_v1 asks user_has_plus_entitlement, the rule
--      of the rest of the backend (shared/plus-entitlement.ts is the same rule
--      for the functions). The rest of it is the baseline definition
--      (20261205000000), the only place that defines it.
--   2. user_has_plus_entitlement is created with Production's text and rights,
--      because Dev does not have it. On Production nothing changes.
-- CREATE OR REPLACE keeps the trigger, the owner and the rights of (1). No stored
-- row changes; running it again changes nothing.
--
-- Rollback: re-create enforce_plaid_connection_limit_v1 from the baseline.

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

create or replace function public.enforce_plaid_connection_limit_v1() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_is_converted_paid boolean := false;
begin
  if new.provider is distinct from 'plaid'
    or new.removed_at is not null
    or new.status not in ('pending', 'active', 'needs_reauth', 'error')
    or coalesce(new.item_status, '') in ('removed', 'pending_removal') then
    return new;
  end if;

  if new.household_id is not null and not exists (
    select 1
    from public.household_members member
    where member.household_id = new.household_id
      and member.user_id = new.user_id
      and member.role in ('owner', 'admin')
  ) then
    raise exception 'PLAID_HOUSEHOLD_MANAGEMENT_REQUIRED'
      using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(
    'plaid-connection-limit:' || new.user_id::text,
    0
  ));

  -- Paid Plus by the one rule; a trial has Plus too, but connects one bank.
  select
    subscription.status <> 'trialing'
      and public.user_has_plus_entitlement(new.user_id)
  into v_is_converted_paid
  from public.subscriptions subscription
  where subscription.user_id = new.user_id
  order by subscription.created_at desc
  limit 1;

  if coalesce(v_is_converted_paid, false) then
    return new;
  end if;

  if exists (
    select 1
    from public.bank_connections connection
    where connection.user_id = new.user_id
      and connection.provider = 'plaid'
      and connection.removed_at is null
      and connection.status in ('pending', 'active', 'needs_reauth', 'error')
      and coalesce(connection.item_status, '') not in ('removed', 'pending_removal')
  ) then
    raise exception 'PLAID_CONNECTION_LIMIT_REACHED' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

commit;
