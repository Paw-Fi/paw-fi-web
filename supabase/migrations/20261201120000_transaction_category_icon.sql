begin;

alter table public.expenses add column category_icon_key text
  check (category_icon_key ~ '^[a-z0-9_]{1,32}$');

-- The existing atomic split writers carry user_overrides. Consume only this
-- transient field and persist the icon separately from bank/merchant overrides.
create function public.apply_transaction_category_icon()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.user_overrides ? 'transaction_category_icon_key' then
    new.category_icon_key := new.user_overrides ->> 'transaction_category_icon_key';
    if tg_op = 'UPDATE' and new.user_overrides ? 'preserve_transaction_overrides' then
      new.user_overrides := old.user_overrides;
    else
      new.user_overrides := new.user_overrides - 'transaction_category_icon_key';
    end if;
  elsif tg_op = 'UPDATE' then
    if lower(btrim(new.category)) is distinct from lower(btrim(old.category)) then
      new.category_icon_key := null;
    end if;
  else
    -- Older clients do not include an explicit snapshot. Resolve only at save.
    select c.icon_key into new.category_icon_key
    from public.user_transaction_categories c
    where c.user_id = new.user_id
      and c.transaction_type = coalesce(new.type::text, 'expense')
      and c.name = lower(btrim(new.category));
  end if;
  return new;
end;
$$;

create trigger apply_transaction_category_icon
before insert or update of category, user_overrides on public.expenses
for each row execute function public.apply_transaction_category_icon();

create or replace function public.enrich_merchant_identity_items(p_items jsonb)
returns jsonb language sql stable set search_path = public as $$
  with items as (
    select value, ordinality,
      case when value ->> 'id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (value ->> 'id')::uuid end as expense_id
    from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) with ordinality
  )
  select coalesce(jsonb_agg(items.value || jsonb_build_object(
    'merchant_id', expense.merchant_id,
    'merchant_domain', merchant.domain,
    'merchant_structured_name', expense.merchant_structured_name,
    'merchant_logo_url', public.expense_merchant_logo_url(merchant.logo_identifier),
    'category_icon_key', case when items.value ->> 'category' = expense.category
      then expense.category_icon_key end
  ) order by items.ordinality), '[]'::jsonb)
  from items
  left join public.expenses expense on expense.id = items.expense_id
  left join public.merchants merchant on merchant.id = expense.merchant_id;
$$;

commit;
