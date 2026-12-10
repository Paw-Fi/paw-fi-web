-- Category learning: learned preferences per user per space, the relevance
-- lookup over recorded choices, the category rename/delete lifecycle for both,
-- and the "held" marker on category rules.
-- Nothing calls the new functions until the edge functions that use them are
-- deployed, and every existing rule stays active (held = false).
--
-- Rollback (first roll back 20261209140000_hold_legacy_category_rules.sql if
-- it was applied, because its trigger writes the held column):
--   drop function if exists public.delete_user_category_learning(uuid, text, text);
--   drop function if exists public.rename_user_category_learning(uuid, text, text, text);
--   drop function if exists public.match_user_category_choices(uuid, uuid, text, uuid, text, text, integer);
--   drop function if exists public.set_user_classification_preference(uuid, uuid, text, text, text);
--   drop index if exists public.user_category_choices_match_idx;
--   alter table public.user_category_remaps drop column if exists held;
--   drop table if exists public.user_classification_preferences;
begin;
-- Adding the column needs a brief exclusive lock on the rules table. Give up
-- instead of queueing behind a long transaction and blocking readers.
set local lock_timeout = '5s';

create table public.user_classification_preferences (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  -- The space the preference applies in. Null is the personal space.
  household_id uuid references public.households(id) on delete cascade,
  transaction_type text not null check (transaction_type in ('expense', 'income')),
  anchor_kind text not null check (anchor_kind in ('merchant', 'description')),
  anchor_key text not null check (char_length(anchor_key) between 1 and 80),
  merchant_id uuid,
  -- What the user sees for this preference.
  label text not null check (char_length(label) between 1 and 96),
  category_name text not null check (char_length(category_name) between 1 and 96),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Exactly one preference per user, space, type and anchor. Two partial
-- indexes, because a plain unique index treats every null space as different
-- and would allow duplicates in the personal space.
create unique index user_classification_preferences_personal_key
  on public.user_classification_preferences (user_id, transaction_type, anchor_kind, anchor_key)
  where household_id is null;
create unique index user_classification_preferences_space_key
  on public.user_classification_preferences (user_id, household_id, transaction_type, anchor_kind, anchor_key)
  where household_id is not null;
-- Serves the cascade when a space is deleted.
create index user_classification_preferences_household_idx
  on public.user_classification_preferences (household_id)
  where household_id is not null;

-- The owner may read their own rows. Every write goes through the server.
alter table public.user_classification_preferences enable row level security;
revoke all on public.user_classification_preferences from public, anon, authenticated;
grant select on public.user_classification_preferences to authenticated;
grant select, insert, update, delete on public.user_classification_preferences to service_role;
create policy user_classification_preferences_owner_select
  on public.user_classification_preferences
  for select to authenticated
  using (user_id = (select auth.uid()));

-- Remembers the actor's category for a transaction's merchant, or for its
-- description when it has no merchant. Space, type and text are read from the
-- transaction row, never from the caller. Returns null without storing
-- anything when the transaction is missing or deleted, the actor may not act
-- on it, the row no longer holds the category, or there is nothing to anchor.
create function public.set_user_classification_preference(
  p_user_id uuid,
  p_expense_id uuid,
  p_category text,
  p_merchant_key text,
  p_description_key text
)
returns public.user_classification_preferences
language plpgsql
set search_path = ''
as $$
declare
  v_expense record;
  v_type text;
  v_category text;
  v_merchant_key text := nullif(btrim(left(p_merchant_key, 80)), '');
  v_description_key text := nullif(btrim(left(p_description_key, 80)), '');
  v_kind text;
  v_key text;
  v_label text;
  v_merchant_id uuid;
  v_preference public.user_classification_preferences;
begin
  select e.user_id, e.household_id, e.category, e.type::text as type,
    e.merchant_id, e.merchant, e.raw_text
  into v_expense
  from public.expenses e
  where e.id = p_expense_id and e.deleted_at is null;

  if not found then
    return null;
  end if;

  v_category := lower(btrim(v_expense.category));
  if p_user_id is null
    or v_category is null
    or char_length(v_category) not between 1 and 96
    or v_category is distinct from lower(btrim(p_category))
  then
    return null;
  end if;

  -- The actor must own the transaction or belong to its space.
  if v_expense.user_id is distinct from p_user_id and not exists (
    select 1
    from public.household_members m
    where m.household_id = v_expense.household_id and m.user_id = p_user_id
  ) then
    return null;
  end if;

  if nullif(btrim(v_expense.merchant), '') is not null and v_merchant_key is not null then
    v_kind := 'merchant';
    v_key := v_merchant_key;
    v_label := btrim(left(btrim(v_expense.merchant), 96));
    v_merchant_id := v_expense.merchant_id;
  elsif nullif(btrim(v_expense.raw_text), '') is not null and v_description_key is not null then
    v_kind := 'description';
    v_key := v_description_key;
    v_label := btrim(left(btrim(v_expense.raw_text), 96));
  else
    return null;
  end if;

  v_type := case when lower(v_expense.type) = 'income' then 'income' else 'expense' end;

  -- One statement per kind of space, each resolved by its own unique index,
  -- so concurrent calls for the same anchor end as a single row.
  if v_expense.household_id is null then
    insert into public.user_classification_preferences as p (
      user_id, household_id, transaction_type, anchor_kind, anchor_key,
      merchant_id, label, category_name
    ) values (
      p_user_id, null, v_type, v_kind, v_key, v_merchant_id, v_label, v_category
    )
    on conflict (user_id, transaction_type, anchor_kind, anchor_key)
      where household_id is null
    do update set
      merchant_id = excluded.merchant_id,
      label = excluded.label,
      category_name = excluded.category_name,
      updated_at = now()
    returning p.* into v_preference;
  else
    insert into public.user_classification_preferences as p (
      user_id, household_id, transaction_type, anchor_kind, anchor_key,
      merchant_id, label, category_name
    ) values (
      p_user_id, v_expense.household_id, v_type, v_kind, v_key, v_merchant_id,
      v_label, v_category
    )
    on conflict (user_id, household_id, transaction_type, anchor_kind, anchor_key)
      where household_id is not null
    do update set
      merchant_id = excluded.merchant_id,
      label = excluded.label,
      category_name = excluded.category_name,
      updated_at = now()
    returning p.* into v_preference;
  end if;

  return v_preference;
end;
$$;

-- Serves the relevance lookup below: one user's choices in one space and type.
create index user_category_choices_match_idx
  on public.user_category_choices (user_id, household_id, transaction_type);

-- The user's own earlier choices that are relevant to a new transaction in the
-- same space and of the same type, strongest signal first, then most recent:
--   1 same merchant id            2 same merchant key
--   3 same description key
--   4 one side's merchant key is a whole word sequence of the other side's
--     description key
-- Nothing else makes a choice relevant, and nothing is returned when no signal
-- matches. Text and amounts come from the transaction, which must still exist,
-- not be deleted, and still be in the space the choice was made in.
-- At most 6 choices are ever shown to the model. A caller may read up to 24,
-- so that it can drop choices whose category the user has since hidden or
-- deleted and still fill those 6 places; the default stays 6.
create function public.match_user_category_choices(
  p_user_id uuid,
  p_household_id uuid,
  p_transaction_type text,
  p_merchant_id uuid,
  p_merchant_key text,
  p_description_key text,
  p_limit integer
)
returns table (
  category_name text,
  signal integer,
  merchant text,
  raw_text text,
  amount_cents bigint,
  currency text,
  date date,
  chosen_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  select m.category_name, m.signal, e.merchant, e.raw_text,
    e.amount_cents::bigint, e.currency::text, e.date::date, m.chosen_at
  from (
    select c.id, c.expense_id, c.household_id, c.category_name, c.chosen_at,
      case
        when p_merchant_id is not null and c.merchant_id = p_merchant_id then 1
        when c.merchant_key = k.merchant_key then 2
        when c.description_key = k.description_key then 3
        -- Keys are words separated by single spaces. Padding both sides with
        -- a space makes a plain substring test match whole words only.
        when position(' ' || c.merchant_key || ' ' in ' ' || k.description_key || ' ') > 0
          or position(' ' || k.merchant_key || ' ' in ' ' || c.description_key || ' ') > 0
        then 4
      end as signal
    from public.user_category_choices c
    cross join (
      select nullif(btrim(p_merchant_key), '') as merchant_key,
        nullif(btrim(p_description_key), '') as description_key
    ) k
    where c.user_id = p_user_id
      -- Written so that a null space can only ever match the personal space.
      and (
        c.household_id = p_household_id
        or (c.household_id is null and p_household_id is null)
      )
      and c.transaction_type = p_transaction_type
  ) m
  join public.expenses e
    on e.id = m.expense_id
    and e.deleted_at is null
    and e.household_id is not distinct from m.household_id
  where m.signal is not null
  order by m.signal, m.chosen_at desc, m.id
  limit least(greatest(coalesce(p_limit, 6), 0), 24);
$$;

-- A renamed category keeps what the user taught it, in every space.
create function public.rename_user_category_learning(
  p_user_id uuid,
  p_transaction_type text,
  p_old text,
  p_new text
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_old text := lower(btrim(p_old));
  v_new text := lower(btrim(p_new));
begin
  if p_user_id is null or v_old is null or v_new is null
    or char_length(v_new) not between 1 and 96
  then
    raise exception 'Invalid category rename' using errcode = '22023';
  end if;
  if v_old = v_new then
    return;
  end if;

  update public.user_category_choices c
  set category_name = v_new
  where c.user_id = p_user_id
    and c.transaction_type = p_transaction_type
    and lower(btrim(c.category_name)) = v_old;

  update public.user_classification_preferences p
  set category_name = v_new, updated_at = now()
  where p.user_id = p_user_id
    and p.transaction_type = p_transaction_type
    and lower(btrim(p.category_name)) = v_old;
end;
$$;

-- A deleted category takes what the user taught it with it. Rows are removed,
-- never pointed at a fallback category the user did not choose.
create function public.delete_user_category_learning(
  p_user_id uuid,
  p_transaction_type text,
  p_name text
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_name text := lower(btrim(p_name));
begin
  if p_user_id is null or v_name is null then
    raise exception 'Invalid category delete' using errcode = '22023';
  end if;

  delete from public.user_category_choices c
  where c.user_id = p_user_id
    and c.transaction_type = p_transaction_type
    and lower(btrim(c.category_name)) = v_name;

  delete from public.user_classification_preferences p
  where p.user_id = p_user_id
    and p.transaction_type = p_transaction_type
    and lower(btrim(p.category_name)) = v_name;
end;
$$;

revoke all on function
  public.set_user_classification_preference(uuid, uuid, text, text, text),
  public.match_user_category_choices(uuid, uuid, text, uuid, text, text, integer),
  public.rename_user_category_learning(uuid, text, text, text),
  public.delete_user_category_learning(uuid, text, text)
  from public, anon, authenticated;
grant execute on function
  public.set_user_classification_preference(uuid, uuid, text, text, text),
  public.match_user_category_choices(uuid, uuid, text, uuid, text, text, integer),
  public.rename_user_category_learning(uuid, text, text, text),
  public.delete_user_category_learning(uuid, text, text)
  to service_role;

-- A held rule is kept and shown to the user but never applied. Existing rules
-- stay active.
alter table public.user_category_remaps
  add column held boolean not null default false;

commit;
