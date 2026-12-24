-- Deleting an account ends its Stripe subscription (release audit H-1).
--
-- Before: delete_user_account() removed the subscriptions row and the user,
-- and nothing told Stripe. The card kept being charged every month or year,
-- with no account left to cancel from.
--
-- Owner decision (2026-12-24): the subscription is cancelled at once, without
-- a refund. The cancellation is queued in the deletion's own transaction and
-- a job does it with retries, like plaid_offboarding_jobs; deleting never
-- waits for Stripe. A store subscription cannot be ended from here: the apps
-- tell those subscribers to cancel in the store.
--
-- 1. stripe_offboarding_jobs: one row per subscription to cancel. It carries
--    the Stripe ids, because the rows that named them are gone when the worker
--    runs. Server only: no client can read or write it.
-- 2. delete_user_account() (from its latest definition, 20261226032000; only
--    the block before "delete from public.subscriptions" is new) queues the
--    subscription its own row names, unless Stripe has already ended it
--    (canceled, incomplete_expired). That covers active, trialing, past_due,
--    unpaid, incomplete and a paused trial, which resumes once a card is
--    added. A row of a store purchase that still names a Stripe subscription
--    is queued whatever its status: that status is the store's. Nothing is
--    queued for a row without a Stripe subscription: store purchases, trials
--    without a card, Lifetime, free accounts, and Plus shared by a Space
--    owner (such a row can never name one: check_bound_user_no_stripe).
--    The members' shared Plus ends as before, in the lines that follow.
-- 3. claim_pending_stripe_offboarding_jobs() hands each due job to one worker
--    and counts the attempt. A job whose worker was stopped is handed out
--    again after 15 minutes, and one that is out of attempts becomes failed,
--    so none stays in processing.
-- 4. dispatch_stripe_offboarding_jobs_v1() calls the Edge Function
--    stripe-user-offboarding-cleanup when a job is due. The deletion calls it
--    once the entry is written, and it runs every 5 minutes for retries. It
--    sends the internal secret only, and waits quietly when Vault is not set
--    up.
--
-- No stored row is changed. Subscriptions of accounts deleted before this
-- migration are not known here any more and are not queued.
-- What needs the owner: select * from public.stripe_offboarding_jobs
--   where status = 'failed' or (status <> 'completed' and created_at < now() - interval '1 hour');
-- Rollback: select cron.unschedule('stripe-offboarding-cleanup'); re-create
-- delete_user_account() from 20261226032000; drop the two functions, then the
-- table once it holds no unfinished job.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table if not exists public.stripe_offboarding_jobs (
  id uuid primary key default gen_random_uuid(),
  -- The deleted account. No foreign key: it is gone when the job runs.
  user_id uuid not null,
  stripe_subscription_id text not null,
  stripe_customer_id text,
  -- What the account's row said when it was deleted.
  provider text,
  plan text,
  subscription_status text,
  reason text not null default 'account_deletion',
  status text not null default 'pending',
  attempt_count integer not null default 0,
  max_attempts integer not null default 8,
  next_attempt_at timestamptz,
  processing_started_at timestamptz,
  -- 'canceled': Stripe ended it now. 'already_ended': it had ended before.
  outcome text,
  last_error text,
  last_error_at timestamptz,
  alerted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  processed_at timestamptz,
  constraint stripe_offboarding_jobs_status_check
    check (status in ('pending', 'processing', 'completed', 'failed')),
  constraint stripe_offboarding_jobs_attempt_count_check check (attempt_count >= 0),
  constraint stripe_offboarding_jobs_max_attempts_check check (max_attempts > 0)
);
comment on table public.stripe_offboarding_jobs is
  'Stripe subscriptions of deleted accounts that stripe-user-offboarding-cleanup cancels. Server only.';
create index if not exists idx_stripe_offboarding_jobs_ready
  on public.stripe_offboarding_jobs (status, next_attempt_at, created_at);
alter table public.stripe_offboarding_jobs enable row level security;
revoke all on table public.stripe_offboarding_jobs from public, anon, authenticated;
grant select, insert, update, delete on table public.stripe_offboarding_jobs to service_role;

create or replace function public.claim_pending_stripe_offboarding_jobs(p_batch_size integer default 20)
returns setof public.stripe_offboarding_jobs
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Out of attempts: failed for good, where the owner sees it.
  update public.stripe_offboarding_jobs job
  set status = 'failed',
      processing_started_at = null,
      next_attempt_at = null,
      processed_at = coalesce(job.processed_at, now()),
      last_error = coalesce(job.last_error, 'Stripe cancellation retry limit exhausted'),
      last_error_at = coalesce(job.last_error_at, now()),
      updated_at = now()
  where job.attempt_count >= job.max_attempts
    and (
      job.status = 'pending'
      or (
        job.status = 'processing'
        and coalesce(job.processing_started_at, job.updated_at) < now() - interval '15 minutes'
      )
    );

  return query
  with claimed as (
    select job.id
    from public.stripe_offboarding_jobs job
    where (
        (
          job.status = 'pending'
          and (job.next_attempt_at is null or job.next_attempt_at <= now())
        )
        -- Its worker was stopped before it could record a result.
        or (
          job.status = 'processing'
          and coalesce(job.processing_started_at, job.updated_at) < now() - interval '15 minutes'
        )
      )
      and job.attempt_count < job.max_attempts
    order by coalesce(job.next_attempt_at, job.created_at), job.created_at
    limit greatest(coalesce(p_batch_size, 20), 1)
    for update skip locked
  )
  update public.stripe_offboarding_jobs job
  set status = 'processing',
      attempt_count = job.attempt_count + 1,
      processing_started_at = now(),
      updated_at = now()
  from claimed
  where job.id = claimed.id
  returning job.*;
end;
$$;
revoke all on function public.claim_pending_stripe_offboarding_jobs(integer) from public, anon, authenticated;
grant execute on function public.claim_pending_stripe_offboarding_jobs(integer) to service_role;

-- Calls the worker when it has something to do: a job that is due, one whose
-- worker was stopped, or a failed one that is not reported yet. Returns the
-- number of calls made (0 or 1).
create or replace function public.dispatch_stripe_offboarding_jobs_v1()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_internal_secret text;
begin
  if not exists (
    select 1
    from public.stripe_offboarding_jobs job
    where (job.status = 'pending' and (job.next_attempt_at is null or job.next_attempt_at <= now()))
      or (job.status = 'processing'
        and coalesce(job.processing_started_at, job.updated_at) < now() - interval '15 minutes')
      or (job.status = 'failed' and job.alerted_at is null)
  ) then
    return 0;
  end if;

  if to_regclass('vault.decrypted_secrets') is null or to_regnamespace('net') is null then
    raise notice 'vault or pg_net unavailable; Stripe cancellations wait';
    return 0;
  end if;
  select decrypted_secret into v_url
  from vault.decrypted_secrets where name = 'supabase_url' limit 1;
  select decrypted_secret into v_internal_secret
  from vault.decrypted_secrets where name = 'internal_service_secret' limit 1;
  if v_url is null or v_internal_secret is null then
    raise notice 'vault secrets missing; Stripe cancellations wait';
    return 0;
  end if;

  perform net.http_post(
    url := v_url || '/functions/v1/stripe-user-offboarding-cleanup',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Moneko-Internal-Key', v_internal_secret,
      'X-Internal-Service-Secret', v_internal_secret
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 10000
  );
  return 1;
end;
$$;
revoke all on function public.dispatch_stripe_offboarding_jobs_v1() from public, anon, authenticated;
grant execute on function public.dispatch_stripe_offboarding_jobs_v1() to service_role;

create or replace function public.delete_user_account() returns jsonb
    language plpgsql security definer
    set search_path to ''
    as $$
declare
  current_user_id uuid;
  reset_result jsonb;
  v_failure text;
  v_space record;
  v_kept_space_ids uuid[] := '{}'::uuid[];
  v_wallet_ids uuid[];
  v_finalized_splits jsonb;
  v_borrowers jsonb;
  v_borrower jsonb;
  v_budget record;
begin
  current_user_id := auth.uid();
  if current_user_id is null then
    return jsonb_build_object('success', false, 'message', 'Not authenticated');
  end if;

  for v_space in
    select household.id, successor.user_id as successor_id
    from public.households household
    cross join lateral (
      select member.user_id
      from public.household_members member
      where member.household_id = household.id
        and member.user_id <> current_user_id
      order by member.joined_at nulls last, member.created_at, member.id
      limit 1
    ) successor
    where household.owner_id = current_user_id
    order by household.id
    for update of household
  loop
    update public.household_members
    set role = 'owner'
    where household_id = v_space.id and user_id = v_space.successor_id;
    update public.households
    set owner_id = v_space.successor_id
    where id = v_space.id;
    v_kept_space_ids := v_kept_space_ids || v_space.id;
  end loop;

  -- Before the reset below, which deletes every budget of the user: what they
  -- planned in anybody else's Space, also one they have left, belongs to the
  -- Space and moves to its owner. The plans themselves do not change, so
  -- their revisions stay: queued edits of other members still apply, and
  -- months continued from an earlier one keep following it.
  for v_budget in
    select budget.id, household.owner_id,
      'household:' || budget.household_id || ':' || upper(budget.currency) || ':'
        || date_trunc('month', budget.period_month)::date as revision_key
    from public.budgets budget
    join public.households household on household.id = budget.household_id
    where household.owner_id <> current_user_id
      and (budget.user_id = current_user_id or exists (
        select 1 from public.budget_envelopes envelope
        where envelope.budget_id = budget.id and envelope.user_id = current_user_id
      ))
    order by budget.id
  loop
    perform set_config('moneko.pocket_write_scope', v_budget.revision_key, true);
    update public.budgets
    set user_id = v_budget.owner_id
    where id = v_budget.id and user_id = current_user_id;
    update public.budget_envelopes
    set user_id = v_budget.owner_id
    where budget_id = v_budget.id and user_id = current_user_id;
  end loop;
  perform set_config('moneko.pocket_write_scope', '', true);

  reset_result := public.reset_user_financial_data_for_actor(current_user_id, true);
  if coalesce((reset_result ->> 'success')::boolean, false) is not true then
    v_failure := coalesce(reset_result ->> 'message', 'Failed to delete account');
    -- Undoes the handover above.
    raise exception 'account_reset_failed';
  end if;

  -- The reset cleared this; without it no automatic wallet may move or go.
  perform set_config('moneko.deleting_user_ids', current_user_id::text, true);
  select coalesce(array_agg(wallet.id), '{}'::uuid[])
  into v_wallet_ids
  from public.accounts wallet
  join public.households household on household.id = wallet.household_id
  where wallet.user_id = current_user_id
    and household.owner_id <> current_user_id
    and (
      household.id = any(v_kept_space_ids)
      -- The user's own rows are gone by now; these are other members'.
      or exists (select 1 from public.expenses expense where expense.account_id = wallet.id)
      or exists (select 1 from public.account_transfers transfer where transfer.from_account_id = wallet.id)
      or exists (select 1 from public.account_transfers transfer where transfer.to_account_id = wallet.id)
    );
  if cardinality(v_wallet_ids) > 0 then
    -- A wallet linked to the user's bank cannot belong to someone else.
    delete from public.bank_accounts bank_account
    using public.accounts wallet
    where wallet.linked_bank_account_id = bank_account.id
      and wallet.id = any(v_wallet_ids)
      and bank_account.user_id = current_user_id;
    update public.accounts wallet
    set user_id = household.owner_id, previous_bank_account = null
    from public.households household
    where household.id = wallet.household_id
      and wallet.id = any(v_wallet_ids);
  end if;

  delete from public.user_contacts
  where user_id = current_user_id;

  select coalesce(jsonb_agg(to_jsonb(finalized)), '[]'::jsonb)
  into v_finalized_splits
  from public.household_settlement_finalized_split_groups finalized
  where exists (
    select 1 from public.expense_split_lines line
    where line.split_group_id = finalized.split_group_id
      and line.user_id = current_user_id
  );

  -- The Stripe subscription ends with the account: afterwards nobody could
  -- cancel it, and the card would be charged for good. It is queued here, in
  -- this transaction and before the row that names it goes; the worker
  -- cancels it at Stripe, so the deletion never waits for Stripe.
  insert into public.stripe_offboarding_jobs (
    user_id, stripe_subscription_id, stripe_customer_id, provider, plan,
    subscription_status
  )
  select subscription.user_id, btrim(subscription.stripe_subscription_id),
    nullif(btrim(subscription.stripe_customer_id), ''), subscription.provider,
    subscription.plan, subscription.status
  from public.subscriptions subscription
  where subscription.user_id = current_user_id
    and nullif(btrim(subscription.stripe_subscription_id), '') is not null
    -- Ended at Stripe for good. A store's status says nothing about Stripe.
    and not (subscription.provider = 'stripe'
      and subscription.status in ('canceled', 'incomplete_expired'));
  if found then
    begin
      perform public.dispatch_stripe_offboarding_jobs_v1();
    exception when others then
      -- Only the call that wakes the worker: the schedule makes it again.
      null;
    end;
  end if;

  -- Whoever had Plus through this user loses it, as when the Space was
  -- deleted, unless the Space's new owner has Plus. The user's own row goes
  -- first: ending a borrowed Plus logs an event, which is refused once the
  -- account is gone.
  delete from public.subscriptions
  where user_id = current_user_id;
  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', subscription.user_id,
    'household_id', subscription.bound_to_household_id
  ) order by subscription.user_id), '[]'::jsonb)
  into v_borrowers
  from public.subscriptions subscription
  where subscription.bound_to_user_id = current_user_id
    or subscription.bound_to_household_id = any(v_kept_space_ids);
  for v_borrower in select value from jsonb_array_elements(v_borrowers) loop
    perform public.remove_household_subscription_binding(
      (v_borrower ->> 'user_id')::uuid,
      (v_borrower ->> 'household_id')::uuid
    );
  end loop;
  for v_borrower in
    select borrower.value
    from jsonb_array_elements(v_borrowers) borrower
    join public.household_members member
      on member.user_id = (borrower.value ->> 'user_id')::uuid
      and member.household_id = (borrower.value ->> 'household_id')::uuid
    join public.subscriptions subscription
      on subscription.user_id = member.user_id
      and subscription.bound_to_user_id is null
    where member.household_id = any(v_kept_space_ids)
  loop
    perform public.bind_user_to_household_subscription(
      (v_borrower ->> 'user_id')::uuid,
      (v_borrower ->> 'household_id')::uuid
    );
  end loop;

  -- An accepted invite must name its user (accepted_requires_user).
  delete from public.invites
  where invited_user_id = current_user_id and status = 'accepted';

  -- Before the account goes: a series they pay for would lose its split with it.
  delete from public.household_members
  where user_id = current_user_id;

  delete from auth.users
  where id = current_user_id;

  if not found then
    v_failure := 'User not found';
    raise exception 'account_user_missing';
  end if;

  insert into public.household_settlement_finalized_split_groups
  select finalized.*
  from jsonb_populate_recordset(
    null::public.household_settlement_finalized_split_groups,
    v_finalized_splits
  ) finalized
  where exists (
    select 1 from public.expense_split_groups split_group
    where split_group.id = finalized.split_group_id
  )
  on conflict (split_group_id) do nothing;

  return jsonb_build_object(
    'success', true,
    'message', 'Account deleted successfully',
    'storage_cleanup_queued', true
  );
exception
  when others then
    return jsonb_build_object(
      'success', false,
      'message', coalesce(v_failure, 'Failed to delete account')
    );
end;
$$;

do $$
begin
  if to_regnamespace('cron') is null then
    raise notice 'cron unavailable; stripe-offboarding-cleanup not scheduled';
    return;
  end if;
  if exists (select 1 from cron.job where jobname = 'stripe-offboarding-cleanup') then
    perform cron.unschedule('stripe-offboarding-cleanup');
  end if;
  perform cron.schedule(
    'stripe-offboarding-cleanup',
    '*/5 * * * *',
    'select public.dispatch_stripe_offboarding_jobs_v1();'
  );
end;
$$;

commit;
