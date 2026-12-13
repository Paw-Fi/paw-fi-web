-- Authorization hardening.
--
-- Supabase grants EXECUTE on every new function in public to anon and
-- authenticated as well as PUBLIC, and every privilege on every new table and
-- view to anon and authenticated. A "revoke ... from public" therefore never
-- closed a function to clients, a table without row level security is open to
-- anyone holding the public anon key, and a view (which reads with its owner's
-- rights) shows rows the row policies of its tables would hide.
--
-- Before this migration:
-- 1. whatsapp_verifications had no row level security: anyone could read
--    pending binding codes and insert a verified row naming any account, and
--    the WhatsApp bot's self-heal (twilio-whatsapp-ai-bot) then links the
--    sending phone to that account. Only service-role Edge Functions use it.
-- 2. SECURITY DEFINER functions acting for a user, phone, chat or budget the
--    caller names were executable by every client, most with only the anon
--    key: get_whatsapp_context and get_telegram_context (a phone number or
--    chat id gives the user id, Spaces, subscription and settings), the
--    subscription helpers (any user's plan and Stripe customer id),
--    get_latest_financial_health_profile (any user's quiz answers),
--    merge_user_contacts (signed-in users: merges contacts without an owner,
--    moving their transactions), calculate_budget_spending (any budget's
--    spending), is_feature_enabled (any user's flags), the email-review,
--    referral, XP, waitlist, early-access, invitation-reminder and goal
--    writers, the bank token and advisory locks, and maintenance jobs.
-- 3. cron_job_logs, expense_categories and, where they exist, chat_sessions and
--    chat_messages (created outside the migrations) had no row level
--    security: anyone could read every user's chat with the assistant and
--    everyone's categories, and write them.
-- 4. active_subscriptions (every active subscriber with their email, read
--    through auth.users) and v_envelope_monthly_spend (every user's envelope
--    spending) were readable with the anon key; invitation_reminder_stats by
--    any signed-in user.
-- 5. A transaction written directly with a user's token could name any Space:
--    the insert and update policies of expenses checked only its owner, so a
--    signed-in user could place a row in a Space they do not belong to, where
--    its members would see it. The mobile and desktop apps write through
--    service-role Edge Functions; the web dashboard updates and deletes its
--    own rows directly. After this, a row that names a Space can be written
--    directly only by a member of that Space, as update-expense already
--    requires: someone who left a Space can no longer re-categorise rows
--    still filed under it from the web dashboard.
--
-- After it:
-- - whatsapp_verifications and cron_job_logs: service role only.
-- - expense_categories: a signed-in user reads the defaults and their own
--   contacts' categories, and adds categories to their own contacts (the web
--   dashboard does); nothing else.
-- - chat_sessions and chat_messages: creators read them (the creator
--   dashboard counts messages per channel); service-role Edge Functions write.
-- - The functions in 2: service role only, except the creator analytics and the
--   custom-category functions (which check users.is_creator and act for
--   auth.uid()), kept for signed-in users. calculate_budget_spending sums
--   every transaction of a Space, other members' private and deleted ones
--   included, so it is service role only too (no client calls it; the
--   desktop's only call was removed in October).
-- - active_subscriptions and invitation_reminder_stats: service role only.
--   v_envelope_monthly_spend reads with its caller's rights, so the web
--   dashboard still sees its own envelopes' spending and nobody else's.
-- - expenses: a row written with a user's token lands only in a Space the
--   writer belongs to (or in no Space). Who may write which row is unchanged.
-- - Executable by anon on purpose: the row-policy helpers
--   is_member_of_household, is_owner_of_household and
--   is_admin_or_owner_of_household, and track_download_attribution_session
--   (the public website).
--
-- Every caller was checked: the service-role Edge Functions, pg_cron, other
-- SECURITY DEFINER functions, the web creator and analytics dashboards, and the
-- mobile and desktop apps (which call none of the restricted functions). A
-- listed function or view a database lacks is skipped. Applying the migration
-- again changes nothing.
begin;

-- 1. Binding codes and job logs: service role only.
alter table public.whatsapp_verifications enable row level security;
revoke all on table public.whatsapp_verifications from public, anon, authenticated;
grant all on table public.whatsapp_verifications to service_role;

alter table public.cron_job_logs enable row level security;
revoke all on table public.cron_job_logs from public, anon, authenticated;
grant all on table public.cron_job_logs to service_role;
do $$
declare
  v_sequence text := pg_get_serial_sequence('public.cron_job_logs', 'id');
begin
  if v_sequence is not null then
    execute format('revoke all on sequence %s from public, anon, authenticated', v_sequence);
    execute format('grant usage, select, update on sequence %s to service_role', v_sequence);
  end if;
end;
$$;

-- Policies are OR-ed: one created by hand outside the migrations (for
-- example "using (true)") would undo the ones below. Every existing policy
-- on these tables is replaced, so the ones below are the only ones.
do $$
declare
  v_policy record;
begin
  for v_policy in
    select p.tablename, p.policyname
    from pg_catalog.pg_policies p
    where p.schemaname = 'public'
      and p.tablename in ('expense_categories', 'chat_sessions', 'chat_messages')
  loop
    execute format('drop policy %I on public.%I', v_policy.policyname, v_policy.tablename);
  end loop;
end;
$$;

-- 2. Categories: the defaults and the caller's own contacts.
alter table public.expense_categories enable row level security;

drop policy if exists "Users can read default and own categories"
  on public.expense_categories;
create policy "Users can read default and own categories"
on public.expense_categories
for select
to authenticated
using (
  contact_id is null
  or contact_id in (
    select uc.id from public.user_contacts uc
    where uc.user_id = (select auth.uid())
  )
);

drop policy if exists "Users can add their own categories"
  on public.expense_categories;
create policy "Users can add their own categories"
on public.expense_categories
for insert
to authenticated
with check (
  contact_id in (
    select uc.id from public.user_contacts uc
    where uc.user_id = (select auth.uid())
  )
);

revoke all on table public.expense_categories from public, anon, authenticated;
grant select, insert on table public.expense_categories to authenticated;
grant all on table public.expense_categories to service_role;

-- 3. Assistant chats: created outside the migrations, so only where present.
do $$
declare
  v_table text;
begin
  foreach v_table in array array['chat_sessions', 'chat_messages'] loop
    if to_regclass(format('public.%I', v_table)) is null then
      continue;
    end if;
    execute format('alter table public.%I enable row level security', v_table);
    execute format('drop policy if exists %I on public.%I',
      'Creators can read ' || replace(v_table, '_', ' '), v_table);
    execute format(
      'create policy %I on public.%I for select to authenticated using ('
        || 'exists (select 1 from public.users u '
        || 'where u.id = (select auth.uid()) and u.is_creator is true))',
      'Creators can read ' || replace(v_table, '_', ' '), v_table);
    execute format('revoke all on table public.%I from public, anon, authenticated', v_table);
    execute format('grant select on table public.%I to authenticated', v_table);
    execute format('grant all on table public.%I to service_role', v_table);
  end loop;
end;
$$;

-- 4. Views.
do $$
begin
  if to_regclass('public.active_subscriptions') is not null then
    revoke all on table public.active_subscriptions from public, anon, authenticated;
    grant select on table public.active_subscriptions to service_role;
  end if;
  if to_regclass('public.invitation_reminder_stats') is not null then
    revoke all on table public.invitation_reminder_stats from public, anon, authenticated;
    grant select on table public.invitation_reminder_stats to service_role;
  end if;
  if to_regclass('public.v_envelope_monthly_spend') is not null then
    alter view public.v_envelope_monthly_spend set (security_invoker = true);
    revoke all on table public.v_envelope_monthly_spend from public, anon, authenticated;
    grant select on table public.v_envelope_monthly_spend to authenticated, service_role;
  end if;
end;
$$;

-- 5. Budget spending: service role only (below). Should a definer function
-- ever call it for a client, it still answers only for a budget the caller
-- can see: a household budget is its members', a personal budget its
-- owner's; anything else is reported like a missing budget. The calculation
-- is unchanged.
create or replace function public.calculate_budget_spending(
  p_budget_id uuid,
  p_start_date date,
  p_end_date date
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_budget_type text;
  v_user_id uuid;
  v_household_id uuid;
  v_currency varchar(3);
  v_count_split_portion boolean;
  v_total_spending bigint := 0;
begin
  select b.budget_type::text, b.user_id, b.household_id, b.currency,
    b.count_split_portion_only
  into v_budget_type, v_user_id, v_household_id, v_currency, v_count_split_portion
  from public.shared_budgets b
  where b.id = p_budget_id;

  if not found then
    raise exception 'Budget not found';
  end if;

  if coalesce(auth.role(), '') <> 'service_role' and not coalesce(
    case
      when v_budget_type = 'household'
        then public.is_member_of_household(v_household_id)
      else v_user_id = auth.uid()
    end,
    false
  ) then
    raise exception 'Budget not found';
  end if;

  if v_budget_type = 'household' then
    -- Household budget: sum all household expenses
    select coalesce(sum(abs(e.amount_cents)), 0)
    into v_total_spending
    from public.expenses e
    where e.household_id = v_household_id
      and e.currency = v_currency
      and e.date >= p_start_date
      and e.date <= p_end_date
      and e.amount_cents < 0; -- Only expenses, not income
  elsif v_count_split_portion then
    -- Personal budget counting only the user's split portion
    with user_expense_splits as (
      select
        e.id as expense_id,
        e.amount_cents,
        esl.amount_cents as split_amount
      from public.expenses e
      left join public.expense_split_groups esg on esg.expense_id = e.id
      left join public.expense_split_lines esl
        on esl.split_group_id = esg.id and esl.user_id = v_user_id
      where e.user_id = v_user_id
        and e.household_id = v_household_id
        and e.currency = v_currency
        and e.date >= p_start_date
        and e.date <= p_end_date
        and e.amount_cents < 0
    )
    select coalesce(sum(
      case
        when split_amount is not null then split_amount
        else abs(amount_cents)
      end
    ), 0)
    into v_total_spending
    from user_expense_splits;
  else
    -- Personal budget counting the full transaction amount
    select coalesce(sum(abs(e.amount_cents)), 0)
    into v_total_spending
    from public.expenses e
    where e.user_id = v_user_id
      and e.household_id = v_household_id
      and e.currency = v_currency
      and e.date >= p_start_date
      and e.date <= p_end_date
      and e.amount_cents < 0;
  end if;

  return v_total_spending;
end;
$$;

-- 6. Function privileges, by exact signature.
do $$
declare
  v_signature text;
begin
  -- Service role only. Callers: service-role Edge Functions (get-subscription,
  -- the bots, binding, email import, invitation reminders, referral, XP,
  -- waitlist, early access, feature flags, goals), pg_cron and other SECURITY
  -- DEFINER functions.
  foreach v_signature in array array[
    'public.get_user_subscription(uuid)',
    'public.get_user_subscription_enhanced(uuid)',
    'public.get_user_stripe_customer_id(uuid)',
    'public.has_active_subscription(uuid)',
    'public.is_lifetime_subscription(uuid)',
    'public.get_subscription_plan_features(text)',
    'public.get_whatsapp_context(text)',
    'public.get_telegram_context(text)',
    'public.merge_user_contacts(uuid, uuid)',
    'public.cleanup_expired_verifications()',
    'public.get_latest_financial_health_profile(uuid)',
    'public.is_feature_enabled(character varying, uuid, character varying)',
    'public.get_or_create_referral_code(uuid)',
    'public.generate_unique_referral_code()',
    'public.increment_user_xp(uuid, integer)',
    'public.claim_early_access_spot(text, text, text, text, text, text[], text[], text[], uuid)',
    'public.get_remaining_spots()',
    'public.join_couple_budgeting_waitlist(text, text, text, text, text, text[], text[], text, uuid)',
    'public.check_couple_budgeting_waitlist_claim(uuid, text)',
    'public.get_couple_budgeting_waitlist_count()',
    'public.create_email_import_review(uuid, integer, uuid, text, timestamptz, jsonb, jsonb)',
    'public.claim_email_import_review(uuid, text, integer, integer)',
    'public.release_email_import_review_delivery(uuid, uuid, integer)',
    'public.expire_email_import_review_evidence()',
    'public.increment_invite_reminder_tracking(uuid)',
    'public.is_invite_eligible_for_reminder(uuid)',
    'public.expire_old_invites()',
    'public.acknowledge_goal(uuid, uuid)',
    'public.create_complete_financial_goal(uuid, jsonb, jsonb, jsonb, jsonb, text)',
    'public.get_household_goal_summary(uuid, uuid)',
    'public.calculate_goal_on_track_status(uuid)',
    'public.normalize_goal_amount(uuid, bigint, text, uuid)',
    'public.households_backfill_settlement_allocations_v2(uuid, uuid, uuid, text, integer)',
    'public.resolve_spending_account(uuid, uuid)',
    'public.validate_split_sum(uuid)',
    'public.acquire_token_refresh_lock(uuid, integer)',
    'public.release_token_refresh_lock(uuid)',
    'public.try_advisory_lock(bigint)',
    'public.advisory_unlock(bigint)',
    'public.cleanup_expired_tink_auth_states()',
    'public.cleanup_old_tracking_data()',
    'public.cleanup_household_subscription_binding()',
    'public.verify_bank_sync_cron_config()',
    'public.calculate_budget_spending(uuid, date, date)'
  ] loop
    if to_regprocedure(v_signature) is not null then
      execute format('revoke all on function %s from public, anon, authenticated', v_signature);
      execute format('grant execute on function %s to service_role', v_signature);
    end if;
  end loop;

  -- Signed-in users and the service role. The web creator dashboard calls the
  -- creator analytics, which refuse anyone without users.is_creator; the
  -- custom-category functions act for auth.uid().
  foreach v_signature in array array[
    'public.get_creator_daily_signups_by_timezone()',
    'public.get_creator_dau_by_timezone()',
    'public.get_creator_subscription_analytics()',
    'public.get_creator_subscription_daily_trends(text, text)',
    'public.get_creator_total_dau()',
    'public.get_creator_trialing_users()',
    'public.get_creator_users_by_timezone()',
    'public.get_creator_users_by_timezones(text[], boolean)',
    'public.get_paid_subscriptions_daily(text, text)',
    'public.upsert_user_custom_category(text, text, bigint, text)',
    'public.delete_user_custom_category(text, text, text)',
    'public.rename_user_custom_category(text, text, text, text)',
    'public.set_user_category_hidden(text, text, boolean)',
    'public.set_user_custom_category_style(text, text, bigint, text)'
  ] loop
    if to_regprocedure(v_signature) is not null then
      execute format('revoke all on function %s from public, anon', v_signature);
      execute format('grant execute on function %s to authenticated, service_role', v_signature);
    end if;
  end loop;
end;
$$;


-- 7. Direct transaction writes land only in the writer's Spaces. The policies
--    keep their names and their USING rules; only the new row is checked.
drop policy if exists "Users can create their own transactions" on public.expenses;
create policy "Users can create their own transactions" on public.expenses
  for insert
  with check (
    user_id = (select auth.uid())
    and (household_id is null or public.is_member_of_household(household_id))
  );

drop policy if exists "Users can update their own transactions" on public.expenses;
create policy "Users can update their own transactions" on public.expenses
  for update
  using (
    user_id = (select auth.uid())
    or (
      household_id is not null
      and exists (
        select 1
        from public.household_members member
        where member.household_id = expenses.household_id
          and member.user_id = (select auth.uid())
          and member.role in ('owner', 'admin')
      )
    )
  )
  with check (
    (household_id is null or public.is_member_of_household(household_id))
    and (
      user_id = (select auth.uid())
      or (
        household_id is not null
        and exists (
          select 1
          from public.household_members member
          where member.household_id = expenses.household_id
            and member.user_id = (select auth.uid())
            and member.role in ('owner', 'admin')
        )
      )
    )
  );

commit;
