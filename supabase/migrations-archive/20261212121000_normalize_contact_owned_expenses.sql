-- Give every transaction that was saved through a contact its owner.
--
-- public.expenses began with contact_id only. user_id was added later and
-- filled in once, for contacts that were linked to an account at that moment.
-- A row saved through a contact that was linked afterwards still names no
-- owner, and nothing sets it when the contact is linked or merged. Every read
-- has had to ask "the caller's rows, or rows of the caller's contacts", which
-- no index can answer in one pass, and the shipped mobile app cannot store
-- such a row at all.
--
-- The owner of such a row is not a guess: it is the account its contact is
-- linked to. This migration
--   1. sets user_id on existing rows from that link, one row at a time, and
--      records every row it could not change instead of failing;
--   2. keeps it set from now on, when a row is written through a linked
--      contact and when a contact is linked;
--   3. leaves alone every row whose contact is linked to no account. Nobody
--      can be named as its owner, and no account can read it.
--
-- Read the outcome with:
--   select reason, count(*) from public.expense_owner_normalization_issues group by 1;
--   select public.normalize_contact_owned_expenses();   -- safe to run again
begin;

create table if not exists public.expense_owner_normalization_issues (
  expense_id uuid primary key,
  contact_id uuid,
  intended_user_id uuid,
  reason text not null,
  detail text,
  recorded_at timestamptz not null default now()
);
alter table public.expense_owner_normalization_issues enable row level security;
revoke all on table public.expense_owner_normalization_issues
  from public, anon, authenticated;

-- A row written through a linked contact names that contact's account, unless
-- another row of that account in the same Shared Space already holds the same
-- save key (the unique index on save keys would reject the write).
create or replace function public.set_contact_owned_expense_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
begin
  if new.user_id is not null or new.contact_id is null then
    return new;
  end if;
  select contact.user_id into v_owner
  from public.user_contacts contact
  where contact.id = new.contact_id;
  if v_owner is null then
    return new;
  end if;
  if new.idempotency_key is not null and exists (
    select 1 from public.expenses other
    where other.user_id = v_owner
      and other.household_id = new.household_id
      and other.idempotency_key = new.idempotency_key
      and other.id <> new.id
  ) then
    return new;
  end if;
  new.user_id := v_owner;
  return new;
end;
$$;

revoke all on function public.set_contact_owned_expense_owner()
  from public, anon, authenticated;

drop trigger if exists set_contact_owned_expense_owner on public.expenses;
create trigger set_contact_owned_expense_owner
before insert or update of contact_id, user_id on public.expenses
for each row
when (new.user_id is null and new.contact_id is not null)
execute function public.set_contact_owned_expense_owner();

-- Sets the owner on every row that names none and whose contact is linked to
-- an account; for one contact, or for all. A row that cannot be changed is
-- recorded with the reason and skipped.
create or replace function public.normalize_contact_owned_expenses(
  p_contact_id uuid default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
  v_normalized bigint := 0;
  v_failed bigint := 0;
begin
  for v_row in
    select e.id, e.contact_id, contact.user_id as owner
    from public.expenses e
    join public.user_contacts contact on contact.id = e.contact_id
    where e.user_id is null
      and contact.user_id is not null
      and (p_contact_id is null or e.contact_id = p_contact_id)
  loop
    begin
      update public.expenses
      set user_id = v_row.owner
      where id = v_row.id and user_id is null;
      if found and exists (
        select 1 from public.expenses e where e.id = v_row.id and e.user_id = v_row.owner
      ) then
        v_normalized := v_normalized + 1;
        delete from public.expense_owner_normalization_issues where expense_id = v_row.id;
      else
        raise exception 'the owner was not set';
      end if;
    exception when others then
      v_failed := v_failed + 1;
      insert into public.expense_owner_normalization_issues
        (expense_id, contact_id, intended_user_id, reason, detail)
      values (v_row.id, v_row.contact_id, v_row.owner, sqlstate, sqlerrm)
      on conflict (expense_id) do update set
        contact_id = excluded.contact_id,
        intended_user_id = excluded.intended_user_id,
        reason = excluded.reason,
        detail = excluded.detail,
        recorded_at = now();
    end;
  end loop;

  return jsonb_build_object(
    'normalized', v_normalized,
    'failed', v_failed,
    -- Not errors: nobody can be named as the owner of these.
    'contact_not_linked_to_an_account', (
      select count(*) from public.expenses e
      join public.user_contacts contact on contact.id = e.contact_id
      where e.user_id is null and contact.user_id is null
    ),
    'no_owner_and_no_contact', (
      select count(*) from public.expenses e
      where e.user_id is null and e.contact_id is null
    )
  );
end;
$$;

revoke all on function public.normalize_contact_owned_expenses(uuid)
  from public, anon, authenticated;

-- Linking a contact to an account gives that account the contact's rows.
create or replace function public.normalize_expenses_of_linked_contact()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.normalize_contact_owned_expenses(new.id);
  return null;
end;
$$;

revoke all on function public.normalize_expenses_of_linked_contact()
  from public, anon, authenticated;

drop trigger if exists normalize_expenses_of_linked_contact on public.user_contacts;
create trigger normalize_expenses_of_linked_contact
after insert or update of user_id on public.user_contacts
for each row
when (new.user_id is not null)
execute function public.normalize_expenses_of_linked_contact();

-- Existing rows.
select public.normalize_contact_owned_expenses();

commit;
