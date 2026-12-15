-- Evidence of a user's own explicit category choices, kept per space.
-- Record-only: nothing reads this table yet, so classification is unchanged.
--
-- Rollback (no other object depends on these):
--   drop function if exists public.record_user_category_choice(uuid, uuid, text, text, text, text, text);
--   drop table if exists public.user_category_choices;

create table public.user_category_choices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  expense_id uuid not null references public.expenses(id) on delete cascade,
  -- The space the choice was made in. Null is the personal space.
  household_id uuid references public.households(id) on delete cascade,
  transaction_type text not null check (transaction_type in ('expense', 'income')),
  category_name text not null check (char_length(category_name) between 1 and 96),
  -- What the transaction held before the user's first recorded choice.
  previous_category text check (char_length(previous_category) <= 96),
  -- Match signals copied at the time of the choice. Text stays on the
  -- transaction itself and is never duplicated here.
  merchant_id uuid,
  merchant_key text check (char_length(merchant_key) between 1 and 80),
  description_key text check (char_length(description_key) between 1 and 80),
  source text not null check (source in ('correction', 'manual_entry')),
  chosen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  -- One row per user per transaction makes recording idempotent, and its
  -- leading column serves the cascade when a transaction is deleted.
  constraint user_category_choices_one_per_transaction unique (expense_id, user_id)
);

create index user_category_choices_recent_idx
  on public.user_category_choices (user_id, household_id, chosen_at desc);
create index user_category_choices_household_idx
  on public.user_category_choices (household_id)
  where household_id is not null;

-- Server-only: no client role can read or write another user's choices.
alter table public.user_category_choices enable row level security;
revoke all on public.user_category_choices from public, anon, authenticated;
grant select, insert, update, delete on public.user_category_choices to service_role;

-- Records the actor's category choice for a transaction. Space, type and
-- merchant identity are read from the transaction row, and the choice is
-- stored only while the row still holds the category the actor picked. A late
-- or replayed request, or one overtaken by another member's edit, therefore
-- records nothing instead of attributing someone else's category to the actor.
create function public.record_user_category_choice(
  p_user_id uuid,
  p_expense_id uuid,
  p_category text,
  p_previous_category text,
  p_merchant_key text,
  p_description_key text,
  p_source text
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_expense record;
  -- Storage bounds per user per space: two years covers yearly payments
  -- twice, and the row cap bounds bulk edits.
  c_keep_for constant interval := interval '24 months';
  c_keep_rows constant integer := 1000;
begin
  select e.user_id, e.household_id, e.category, e.type, e.merchant_id
  into v_expense
  from public.expenses e
  where e.id = p_expense_id and e.deleted_at is null;

  if not found
    or v_expense.category is null
    or char_length(v_expense.category) not between 1 and 96
    or lower(btrim(v_expense.category)) is distinct from lower(btrim(p_category))
  then
    return;
  end if;

  -- The actor must own the transaction or belong to its space.
  if v_expense.user_id is distinct from p_user_id and not exists (
    select 1
    from public.household_members m
    where m.household_id = v_expense.household_id and m.user_id = p_user_id
  ) then
    return;
  end if;

  insert into public.user_category_choices (
    user_id, expense_id, household_id, transaction_type, category_name,
    previous_category, merchant_id, merchant_key, description_key, source
  ) values (
    p_user_id,
    p_expense_id,
    v_expense.household_id,
    case when lower(v_expense.type::text) = 'income' then 'income' else 'expense' end,
    v_expense.category,
    nullif(left(btrim(p_previous_category), 96), ''),
    v_expense.merchant_id,
    nullif(left(p_merchant_key, 80), ''),
    nullif(left(p_description_key, 80), ''),
    p_source
  )
  on conflict (expense_id, user_id) do update set
    household_id = excluded.household_id,
    transaction_type = excluded.transaction_type,
    category_name = excluded.category_name,
    merchant_id = excluded.merchant_id,
    merchant_key = excluded.merchant_key,
    description_key = excluded.description_key,
    source = excluded.source,
    chosen_at = now();

  delete from public.user_category_choices c
  where c.user_id = p_user_id
    and c.household_id is not distinct from v_expense.household_id
    and (
      c.chosen_at < now() - c_keep_for
      -- A transaction the user has since deleted keeps no evidence.
      or exists (
        select 1 from public.expenses e
        where e.id = c.expense_id and e.deleted_at is not null
      )
      or c.id in (
        select k.id
        from public.user_category_choices k
        where k.user_id = p_user_id
          and k.household_id is not distinct from v_expense.household_id
        order by k.chosen_at desc, k.id
        offset c_keep_rows
      )
    );
end;
$$;

revoke all on function public.record_user_category_choice(uuid, uuid, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.record_user_category_choice(uuid, uuid, text, text, text, text, text)
  to service_role;
