-- A file import skips a row as a stored duplicate per occurrence of its
-- import semantic key. The stored key is computed by the database: the
-- trg_set_expense_import_semantic_key trigger always overwrites
-- expenses.import_semantic_key with build_expense_import_semantic_key(), whose
-- normalize_import_dedupe_text() strips [[:space:][:punct:]] as the database
-- locale classifies them. save-transactions-batch looked the keys up with its
-- own TypeScript copy, which keeps only Unicode letters and digits and
-- truncates by UTF-16 unit. The copies disagree on combining marks (Thai,
-- Devanagari, Bengali, Arabic harakat, Hebrew niqqud, decomposed Latin) and on
-- long text, so a re-import of such rows never found the stored rows and
-- stored them again.
--
-- This function makes the database the only source of the key: it takes the
-- rows exactly as they will be inserted (the columns the trigger reads) and
-- answers, per row, the key the trigger will store and how many non-deleted
-- expenses already carry it. No BEFORE INSERT trigger that fires earlier
-- (alphabetical order) changes those columns for these inserts:
-- expenses_account_id_defaults only upper-cases/trims the currency, which the
-- key does too; set_contact_owned_expense_owner only fires without user_id.
--
-- Rows the same import request stored (a resend after a lost reply, or an
-- earlier attempt still running) are answered as its replays, never as
-- stored duplicates: the count leaves out the caller's rows stored under the
-- request keys it passes, in this same statement. A separate later read of
-- those rows would be another snapshot (a row stored in between would be
-- taken off a count that never held it).
--
-- The rows travel in the request body (no URL limit) and the counting happens
-- here (no PostgREST max_rows truncation). The key embeds user, Space and
-- wallet, so a count by key is scoped to them. build_expense_import_semantic_key,
-- normalize_import_dedupe_text and the trigger are unchanged: stored keys stay
-- valid and need no backfill.
--
-- file_import_existing_keys(uuid, text[], text[]) is unchanged; the updated
-- Edge Function passes it no semantic keys and asks this function instead.
-- Deploy this migration before the Edge Function. Rollback: drop the function
-- after rolling the Edge Function back.

create function public.expense_import_semantic_key_occurrences(
  p_rows jsonb,
  p_user_id uuid,
  p_request_keys text[]
)
returns table(ordinal integer, semantic_key text, stored_occurrences bigint)
language plpgsql
stable
set search_path = ''
as $$
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'expense_import_semantic_key_occurrences: rows must be an array'
      using errcode = '22023';
  end if;
  if p_user_id is null then
    raise exception 'expense_import_semantic_key_occurrences: user is required'
      using errcode = '22023';
  end if;
  -- save-transactions-batch asks for at most 500 rows per call.
  if jsonb_array_length(p_rows) > 500 then
    raise exception 'expense_import_semantic_key_occurrences: at most 500 rows'
      using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_rows) as input(value)
    where jsonb_typeof(input.value) is distinct from 'object'
  ) then
    raise exception 'expense_import_semantic_key_occurrences: each row must be an object'
      using errcode = '22023';
  end if;

  return query
  with keyed as (
    select
      input.position::integer as row_position,
      public.build_expense_import_semantic_key(
        (input.value ->> 'user_id')::uuid,
        (input.value ->> 'household_id')::uuid,
        (input.value ->> 'account_id')::uuid,
        input.value ->> 'type',
        (input.value ->> 'date')::date,
        (input.value ->> 'amount_cents')::bigint,
        input.value ->> 'currency',
        input.value ->> 'category',
        input.value ->> 'raw_text'
      ) as row_key
    from jsonb_array_elements(p_rows) with ordinality as input(value, position)
  ),
  stored as (
    select distinct_keys.row_key, counted.occurrences
    from (select distinct keyed.row_key from keyed) as distinct_keys
    cross join lateral (
      select count(*) as occurrences
      from public.expenses as e
      where e.import_semantic_key = distinct_keys.row_key
        and e.deleted_at is null
        -- Null-safe: an unknown comparison must not drop a stored row.
        and not (
          e.user_id is not distinct from p_user_id
          and coalesce(e.import_request_key = any(p_request_keys), false)
        )
    ) as counted
  )
  select keyed.row_position, keyed.row_key, stored.occurrences
  from keyed
  join stored on stored.row_key = keyed.row_key
  order by keyed.row_position;
end;
$$;

revoke all on function public.expense_import_semantic_key_occurrences(jsonb, uuid, text[])
  from public, anon, authenticated;
grant execute on function public.expense_import_semantic_key_occurrences(jsonb, uuid, text[])
  to service_role;
