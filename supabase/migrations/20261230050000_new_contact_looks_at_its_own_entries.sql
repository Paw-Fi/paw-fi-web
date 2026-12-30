-- Creating a person's contact no longer reads all entries of all people.
--
-- When a contact is linked to an account, the account gets the entries that
-- were saved through the contact before (20261212121000). The function that does
-- this also counts all entries without an owner, for whoever runs it by hand:
-- two complete reads of public.expenses (308,000 rows). The trigger ran it for
-- every new account, and again when the language or currency was saved together
-- with the user id, and threw the numbers away: 0.4 s on average, 2.9 s at most,
-- while the person waited.
--
-- The trigger now asks by index whether this contact has such entries, and only
-- then calls the function. A contact with entries is treated as before.
--
-- Rollback: re-create the function from 20261212121000.

create or replace function public.normalize_expenses_of_linked_contact()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1
    from public.expenses expense
    where expense.contact_id = new.id
      and expense.user_id is null
  ) then
    perform public.normalize_contact_owned_expenses(new.id);
  end if;
  return null;
end;
$$;
