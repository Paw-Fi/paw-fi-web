-- Notification privacy.
--
-- A notification row belongs to its recipient. It never shows anyone a
-- transaction they may not see: a transaction whose privacy_scope is not
-- 'full' (NULL included, as in the expenses row policy) belongs to its owner
-- (expenses.user_id) alone.
--
-- Before this migration:
-- 1. notify_household_members_expense (SECURITY DEFINER, no actor or
--    membership check) could be called by every signed-in user and, through
--    the default PUBLIC grant, with the public anon key. Anyone could write
--    rows with any event type, payload and actor for every member of any
--    Space, and every row is pushed at once (notification_event_realtime_push),
--    so any text could be pushed to any Space. Every caller is an Edge
--    Function using the service role.
-- 2. acknowledge_transaction (SECURITY DEFINER) could be called by every
--    client with any p_user_id: a member could acknowledge as another member,
--    anyone could add any user to the acknowledgements of another user's
--    Personal transaction, and a member could acknowledge another member's
--    restricted transaction. Only acknowledge-income calls it, with the
--    service role.
-- 3. Every member of a Space could read every notification row of the Space:
--    other members' settlement pushes (pair balances), reminders between two
--    other members (with their message), and rows written before this release
--    about other members' restricted transactions.
-- 4. The daily-nudge helpers get_last_expense_per_user (the latest expense of
--    any user: amount, currency, category and raw text, whatever its privacy),
--    get_recent_log_expense_reminder_users and get_log_expense_reminder_stats
--    could be called by every client. Only expense-daily-nudges calls them,
--    with the service role.
-- 5. recurring_transaction_reminders_sent and subscription_followup_email_queue
--    had no row level security and kept the default client grants: anyone
--    could read the queued emails (address, name, subject, body), queue an
--    email with any recipient and text for the worker to send, and suppress or
--    replay recurring reminders.
--
-- After it:
-- - A notification row is readable by its recipient only, and only while the
--   recipient may see the transaction its payload names (expense_id): they own
--   it, or it is 'full' and they are a member of its Space. A row naming a
--   transaction that cannot be checked is hidden. No row is deleted.
-- - The sender of a member reminder reads it during its 24-hour cooldown. The
--   app checks that cooldown before sending; create_member_reminder_event
--   enforces the same one (per sender and recipient).
-- - Clients can read notification rows and nothing else; they never wrote
--   them directly (no row policy allowed it).
-- - The functions and tables in 1, 2, 4 and 5 are for the service role only.
--   acknowledge_transaction also refuses, as 'Transaction not found', another
--   user's Personal transaction and another member's restricted one.
--
-- Safe in any order with the Edge Function deploys: every caller of these
-- functions and tables is an Edge Function using the service role or a
-- SECURITY DEFINER function. Applying it again changes nothing.
begin;

-- 1. Member notifications are written by Edge Functions only.
revoke all on function public.notify_household_members_expense(
  uuid, uuid, uuid, public.notification_event_type, jsonb
) from public, anon, authenticated;
grant execute on function public.notify_household_members_expense(
  uuid, uuid, uuid, public.notification_event_type, jsonb
) to service_role;

-- 2. Acknowledgements are written by acknowledge-income only, for a
-- transaction the acknowledger may see.
create or replace function public.acknowledge_transaction(
  p_transaction_id uuid,
  p_user_id uuid default auth.uid()
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_household_id uuid;
  v_privacy_scope text;
begin
  select e.user_id, e.household_id, e.privacy_scope::text
  into v_owner, v_household_id, v_privacy_scope
  from public.expenses e
  where e.id = p_transaction_id
    and e.deleted_at is null;

  if not found then
    raise exception 'Transaction not found';
  end if;

  -- Another user's Personal transaction, and another member's restricted
  -- one, do not exist for the acknowledger.
  if v_owner is distinct from p_user_id
    and (v_household_id is null or coalesce(v_privacy_scope, '') <> 'full') then
    raise exception 'Transaction not found';
  end if;

  if v_household_id is not null and not exists (
    select 1
    from public.household_members m
    where m.household_id = v_household_id
      and m.user_id = p_user_id
  ) then
    raise exception 'User is not a member of the household';
  end if;

  update public.expenses
  set acknowledged_by = array_append(coalesce(acknowledged_by, '{}'), p_user_id)
  where id = p_transaction_id
    and deleted_at is null
    and not (p_user_id = any(coalesce(acknowledged_by, '{}')));

  return true;
end;
$$;

revoke all on function public.acknowledge_transaction(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.acknowledge_transaction(uuid, uuid)
  to service_role;

-- 3. Notification rows: the recipient, and the transaction rule.
-- True when the payload names no transaction, or names one the caller may
-- see: their own, or a 'full' one in a Space they belong to. A transaction
-- that cannot be checked (malformed id, row gone) counts as not visible.
create or replace function public.notification_payload_visible_v1(p_payload jsonb)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_transaction_id uuid;
begin
  if p_payload -> 'expense_id' is null
    or jsonb_typeof(p_payload -> 'expense_id') = 'null' then
    return true;
  end if;

  begin
    v_transaction_id := (p_payload ->> 'expense_id')::uuid;
  exception when invalid_text_representation then
    return false;
  end;

  return exists (
    select 1
    from public.expenses e
    where e.id = v_transaction_id
      and (
        e.user_id = (select auth.uid())
        or (
          coalesce(e.privacy_scope::text, '') = 'full'
          and public.is_member_of_household(e.household_id)
        )
      )
  );
end;
$$;

revoke all on function public.notification_payload_visible_v1(jsonb) from public, anon;
grant execute on function public.notification_payload_visible_v1(jsonb)
  to authenticated, service_role;

-- Replace every policy on the table, including any created outside the
-- migrations, so these are the only ones.
do $$
declare
  v_policy name;
begin
  for v_policy in
    select p.policyname
    from pg_catalog.pg_policies p
    where p.schemaname = 'public'
      and p.tablename = 'notification_events'
  loop
    execute format('drop policy %I on public.notification_events', v_policy);
  end loop;
end;
$$;

alter table public.notification_events enable row level security;

create policy "Recipients can view their notifications"
on public.notification_events
for select
to authenticated
using (
  user_id = (select auth.uid())
  and (
    payload -> 'expense_id' is null
    or public.notification_payload_visible_v1(payload)
  )
);

-- The app's reminder cooldown reads the sender's own reminder to a member.
create policy "Reminder senders can view their reminders during the cooldown"
on public.notification_events
for select
to authenticated
using (
  event_type = 'member_reminded'
  and payload ->> 'sender_id' = (select auth.uid())::text
  and created_at >= now() - interval '24 hours'
  and public.is_member_of_household(household_id)
);

revoke all on table public.notification_events from public, anon, authenticated;
grant select on table public.notification_events to authenticated;
grant all on table public.notification_events to service_role;

-- 4. Daily-nudge helpers: expense-daily-nudges (service role) only.
revoke all on function public.get_last_expense_per_user(uuid[])
  from public, anon, authenticated;
grant execute on function public.get_last_expense_per_user(uuid[])
  to service_role;

revoke all on function public.get_recent_log_expense_reminder_users(uuid[], timestamptz)
  from public, anon, authenticated;
grant execute on function public.get_recent_log_expense_reminder_users(uuid[], timestamptz)
  to service_role;

revoke all on function public.get_log_expense_reminder_stats(uuid[], timestamptz)
  from public, anon, authenticated;
grant execute on function public.get_log_expense_reminder_stats(uuid[], timestamptz)
  to service_role;

-- 5. Delivery tables: written and read by the service role and SECURITY
-- DEFINER functions only.
alter table public.recurring_transaction_reminders_sent enable row level security;
revoke all on table public.recurring_transaction_reminders_sent
  from public, anon, authenticated;
grant all on table public.recurring_transaction_reminders_sent to service_role;

alter table public.subscription_followup_email_queue enable row level security;
revoke all on table public.subscription_followup_email_queue
  from public, anon, authenticated;
grant all on table public.subscription_followup_email_queue to service_role;

commit;
