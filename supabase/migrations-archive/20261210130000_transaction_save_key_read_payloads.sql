-- Mobile keeps a create's local row authoritative until its own save reply is
-- reconciled. If that reply is lost after the server commits, a delta, feed or
-- analytics read can deliver the canonical copy first and count it twice.
-- These reads now carry the caller's own save key so the client can recognise
-- the copy. Keys on other members' rows are never returned. Additive only:
-- clients that ignore the field are unaffected, so deployment order is free.
begin;

create or replace function public.enrich_transaction_save_key_items(
  p_items jsonb,
  p_user_id uuid
) returns jsonb
language sql stable
set search_path = ''
as $$
  with items as (
    select value, ordinality,
      case when value ->> 'id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (value ->> 'id')::uuid end as expense_id
    from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) with ordinality
  )
  select coalesce(jsonb_agg(
    case when expense.idempotency_key is not null
      then items.value || jsonb_build_object('idempotency_key', expense.idempotency_key)
      else items.value - 'idempotency_key'
    end order by items.ordinality
  ), '[]'::jsonb)
  from items
  left join public.expenses expense
    on expense.id = items.expense_id and expense.user_id = p_user_id;
$$;

revoke all on function public.enrich_transaction_save_key_items(jsonb, uuid)
  from public, anon, authenticated;

create or replace function public.get_mobile_delta_v6(
  p_user_id uuid, p_since timestamptz default null, p_since_id uuid default null,
  p_limit integer default 500
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare v_payload jsonb; v_transactions jsonb;
begin
  v_payload := public.get_mobile_delta_v5(p_user_id, p_since, p_since_id, p_limit);
  v_transactions := public.enrich_transaction_save_key_items(
    public.enrich_merchant_identity_items(v_payload -> 'transactions'),
    p_user_id
  );
  return jsonb_set(v_payload, '{transactions}', v_transactions, true);
end;
$$;

revoke all on function public.get_mobile_delta_v6(uuid, timestamptz, uuid, integer)
  from public, anon;
grant execute on function public.get_mobile_delta_v6(uuid, timestamptz, uuid, integer)
  to authenticated;

create or replace function public.get_user_transactions_page_v6(
  p_user_id uuid, p_household_id uuid default null, p_currency text default null,
  p_currencies text[] default null, p_category text default null,
  p_account_id uuid default null, p_include_unassigned_account boolean default false,
  p_categories text[] default null, p_type text default 'all',
  p_search_query text default null, p_start_date date default null,
  p_end_date date default null, p_page_size integer default 60,
  p_cursor_date date default null, p_cursor_created_at timestamptz default null,
  p_cursor_id text default null
) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare v_payload jsonb;
begin
  v_payload := public.get_user_transactions_page_v5(
    p_user_id, p_household_id, p_currency, p_currencies, p_category,
    p_account_id, p_include_unassigned_account, p_categories, p_type,
    p_search_query, p_start_date, p_end_date, p_page_size, p_cursor_date,
    p_cursor_created_at, p_cursor_id
  );
  return jsonb_set(v_payload, '{items}',
    public.enrich_transaction_save_key_items(
      public.enrich_wallet_transfer_time_items(
        public.enrich_merchant_identity_items(v_payload -> 'items')
      ),
      p_user_id
    ), true);
end;
$$;

revoke all on function public.get_user_transactions_page_v6(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text) from public, anon;
grant execute on function public.get_user_transactions_page_v6(
  uuid, uuid, text, text[], text, uuid, boolean, text[], text, text,
  date, date, integer, date, timestamptz, text) to authenticated;

create or replace function public.get_user_analytics_v2(p_user_id uuid)
returns json
language plpgsql
stable
security definer
set search_path = ''
as $$
declare v_payload jsonb;
begin
  v_payload := public.get_user_analytics(p_user_id)::jsonb;
  return jsonb_set(
    v_payload,
    '{expenses}',
    public.enrich_transaction_save_key_items(
      public.enrich_merchant_identity_items(v_payload -> 'expenses'),
      p_user_id
    ),
    true
  )::json;
end;
$$;

revoke execute on function public.get_user_analytics_v2(uuid)
from public, anon;
grant execute on function public.get_user_analytics_v2(uuid)
to authenticated;

commit;
