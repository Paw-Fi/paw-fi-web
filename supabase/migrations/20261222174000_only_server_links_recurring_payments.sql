-- Only the server links a transaction to a recurring payment
-- (parent_recurring_id, scheduled_occurrence_date), and only to a series of the
-- transaction's own user or one shared in its Space.
--
-- Signed-in users can insert and update their own expenses directly, and the
-- policies check only the row's own user and Space. Anyone who knew the ID of
-- another user's series (a former Space member, for example) could store a row
-- of their own under one of its slots. One live row per slot is allowed
-- (recurring_occurrences_active_actual_idx), so that slot could never be
-- recorded, a bank payment for it made the whole bank sync fail, and the
-- series' owner could not see why.
--
-- 1. Client sessions (authenticated, anon) may not set, change or clear the two
--    columns. No client does: they record payments through Edge Functions.
--    A write that carries the stored values unchanged is accepted, also an
--    upsert, whose insert check runs before the row turns into an update. A
--    row really inserted with a link is refused after the insert as well: the
--    stored row it seemed to match may be deleted at the same moment.
--    Every other direct write works as before. Functions that run with their
--    owner's rights count as the server.
-- 2. The server may link only to a series that belongs to the same user or is
--    shared in the transaction's Space. Every server path already does:
--    confirm, edits and bank matching keep the series' user, association joins
--    series of one user, and an import links a member's payment to a series
--    shared in the same Space. Moving a linked payment keeps its link.
--
-- Stored rows are not changed.
--
-- Rollback: drop trigger zz_guard_recurring_payment_link on public.expenses;
--   drop trigger "A_refuse_client_recurring_payment_link" on public.expenses;
--   drop trigger zz_guard_recurring_payment_link_client on public.expenses;
--   drop function public.guard_recurring_payment_link_v1();

begin;

set local lock_timeout = '10s';

create function public.guard_recurring_payment_link_v1()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.parent_recurring_id is not distinct from old.parent_recurring_id
      and new.scheduled_occurrence_date is not distinct from old.scheduled_occurrence_date then
      return new;
    end if;
  elsif new.parent_recurring_id is null and new.scheduled_occurrence_date is null then
    return new;
  elsif tg_when = 'BEFORE' and exists (
    -- An upsert of a stored row with its own link.
    select 1 from public.expenses stored
    where stored.id = new.id
      and stored.parent_recurring_id is not distinct from new.parent_recurring_id
      and stored.scheduled_occurrence_date is not distinct from new.scheduled_occurrence_date
  ) then
    return new;
  end if;
  if tg_argv[0] = 'client' then
    raise exception 'RECURRING_LINK_NOT_WRITABLE' using errcode = '42501';
  end if;
  if new.parent_recurring_id is not null and not exists (
    select 1 from public.expenses series
    where series.id = new.parent_recurring_id
      and (series.user_id = new.user_id
        or (series.household_id = new.household_id and series.privacy_scope::text = 'full'))
  ) then
    raise exception 'RECURRING_SERIES_NOT_ACCESSIBLE' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function public.guard_recurring_payment_link_v1() from public, anon, authenticated;

-- The conditions see the writing role; inside the function it is the owner.
create trigger zz_guard_recurring_payment_link_client
before insert or update of parent_recurring_id, scheduled_occurrence_date on public.expenses
for each row when (current_user in ('authenticated', 'anon'))
execute function public.guard_recurring_payment_link_v1('client');

-- Fires only for rows really inserted, before the foreign key check (by name),
-- so the answer never tells whether a series exists.
create trigger "A_refuse_client_recurring_payment_link"
after insert on public.expenses
for each row when ((new.parent_recurring_id is not null or new.scheduled_occurrence_date is not null)
  and current_user in ('authenticated', 'anon'))
execute function public.guard_recurring_payment_link_v1('client');

create trigger zz_guard_recurring_payment_link
before insert or update of parent_recurring_id, scheduled_occurrence_date on public.expenses
for each row when (new.parent_recurring_id is not null and current_user not in ('authenticated', 'anon'))
execute function public.guard_recurring_payment_link_v1('server');

commit;
