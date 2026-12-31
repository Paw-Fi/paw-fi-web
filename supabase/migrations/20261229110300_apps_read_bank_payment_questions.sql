-- What the apps show about bank payments, and what they ask.
--
-- get_bank_payment_questions_v1 lists what is worth a look among the user's own
-- bank payments, in Personal ('household_id' null) and every Space they are in.
-- None of it has to be answered, and everything counts in the meantime:
--   'questions'  payments nobody can explain, one entry per payee. Not what the
--                user has recorded as well, which counts as they recorded it;
--   'pairs'      an entry and a bank payment that can be the same one and are
--                still two: mostly only the amount and the day say so. Not when
--                the user has left the bank's out: they count once either way;
--   'transfers'  money that was only moved, borrowed or paid back by the word of
--                the bank, and no own account shows the other side. It counts as
--                nothing, one entry per payee. What was bought with a card that
--                is not connected shows nowhere else.
-- Nobody is asked about a bank they have disconnected: its payments can still be
-- changed one by one.
-- The answers go to set_transaction_analytics_override_group_v1, and for pairs
-- to join_bank_payment_v1 and separate_bank_payment_v1. 'expense_ids' are the
-- payments an entry stands for, so the apps can show an answer at once.
--
-- get_mobile_bank_connection_sync_snapshot also answers the owner and admins of
-- a Space: they may reconnect a member's bank, and see how its sync goes.
--
-- Before anybody is asked, sort-bank-payments may ask AI for a category, if the
-- user has agreed to it (get_unsorted_bank_payments_v1 and
-- save_ai_bank_categories_v1). That names a purchase or an income. It never says
-- that money only moved, because such money counts as nothing. 'has_unsorted'
-- tells the apps that it has something to do.
--
-- The phones get three more keys with every transaction: whether it is pending,
-- who decided what it is, and whether it holds a bank payment that the user had
-- recorded as well. The chat gets one more in its lists: how a transaction
-- counts. Its chart of a list added transfers and income to the spending.
--
-- Rollback: re-create mobile_sync_transaction_json from 20261217110000, and
-- read_chat_finance_v1 and get_mobile_bank_connection_sync_snapshot from the
-- baseline, and drop the other three functions.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create function public.get_bank_payment_questions_v1()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception 'Unauthorized bank payment questions' using errcode = '42501';
  end if;
  return (
    with spaces as (
      select member.household_id
      from public.household_members member
      where member.user_id = v_user_id
    ), payments as (
      select e.id, e.household_id, e.date, e.created_at, e.merchant, e.raw_text, e.analytics_class,
        e.analytics_direction as direction, upper(e.currency) as currency, e.amount_cents,
        e.classification_review_state = 'needs_review' as is_question,
        coalesce(public.bank_payee_key_v1(e), e.id::text) as payee
      from public.expenses e
      where e.user_id = v_user_id
        and e.provider is not null
        and e.bank_account_id is not null
        and e.deleted_at is null
        and e.is_recurring is not true
        and e.provider_pending is not true
        and (e.household_id is null or e.household_id in (select spaces.household_id from spaces))
        and ((e.classification_review_state = 'needs_review' and not public.is_recorded_by_user_v1(e))
          or (e.classification_source not in (
              'user_override', 'user_category', 'payee_answer', 'matched_transfer', 'ai_category'
            )
            and (e.analytics_class in ('transfer_in', 'transfer_out', 'loan_disbursement')
              -- What a loan charges is in the payments for it.
              or (e.analytics_class = 'debt_payment' and e.analytics_direction = 'out' and not exists (
                select 1
                from public.bank_accounts account
                where account.id = e.bank_account_id and lower(trim(account.type)) = 'loan'
              )))))
    ), summed as (
      select payments.*, sum(amount_cents) over same_currency as cents, row_number() over same_currency as nth
      from payments
      -- Nothing of a payee the user has left out is asked again, also not an
      -- entry of theirs, which stays as it is.
      where not exists (
        select 1
        from public.bank_payee_answers answer
        where answer.user_id = v_user_id
          and answer.analytics_class = 'unknown'
          and answer.household_id is not distinct from payments.household_id
          and answer.direction = payments.direction
          and answer.payee = payments.payee
      )
      window same_currency as (
        partition by is_question, household_id, analytics_class, direction, payee, currency
        rows between unbounded preceding and unbounded following
      )
    ), entries as (
      -- The latest payment stands for the others.
      select is_question, household_id, analytics_class, direction, payee,
        array_agg(id order by date desc, created_at desc, id) as ids,
        (array_agg(merchant order by date desc, created_at desc, id))[1] as merchant,
        (array_agg(raw_text order by date desc, created_at desc, id))[1] as raw_text,
        min(date) as first_date, max(date) as last_date, max(cents) as largest,
        jsonb_agg(jsonb_build_object('currency', currency, 'amount_cents', cents::bigint) order by cents desc, currency)
          filter (where nth = 1) as totals
      from summed
      group by is_question, household_id, analytics_class, direction, payee
    ), listed as (
      select entries.*, row_number() over (partition by is_question order by largest desc, payee) as place
      from entries
    ), items as (
      select is_question, place, jsonb_build_object(
        'expense_id', ids[1],
        'expense_ids', ids,
        'household_id', household_id,
        'merchant', merchant,
        'raw_text', raw_text,
        'direction', direction,
        'analytics_class', analytics_class,
        'payment_count', cardinality(ids),
        'totals', totals,
        'first_date', first_date,
        'last_date', last_date
      ) as item
      from listed
      where place <= 100
    ), suspects as (
      -- Each row once, with the one that fits it best.
      select pair.own_id, pair.bank_id,
        row_number() over (
          partition by pair.own_id order by pair.evidence is null, pair.is_same_category desc, pair.days, pair.bank_id
        ) as own_rank,
        row_number() over (
          partition by pair.bank_id order by pair.evidence is null, pair.is_same_category desc, pair.days, pair.own_id
        ) as bank_rank
      from public.bank_payment_pairs_v1(v_user_id, current_date - 365, null) pair
      where not pair.is_left_out
    ), pairs as (
      select own.date, jsonb_build_object(
        'household_id', own.household_id,
        'entry', jsonb_build_object(
          'expense_id', own.id, 'merchant', own.merchant, 'raw_text', own.raw_text, 'category', own.category,
          'date', own.date, 'account_id', own.account_id
        ),
        'payment', jsonb_build_object(
          'expense_id', bank.id, 'merchant', bank.merchant, 'raw_text', bank.raw_text, 'category', bank.category,
          'date', bank.date, 'account_id', bank.account_id
        ),
        'direction', case when own.type = 'income' then 'in' else 'out' end,
        'amount_cents', bank.amount_cents,
        'currency', upper(bank.currency)
      ) as item
      from suspects
      join public.expenses own on own.id = suspects.own_id
      join public.expenses bank on bank.id = suspects.bank_id
      where suspects.own_rank = 1
        and suspects.bank_rank = 1
        and (own.household_id is null or own.household_id in (select spaces.household_id from spaces))
      order by own.date desc, own.id
      limit 20
    )
    select jsonb_build_object(
      'questions', coalesce((select jsonb_agg(item order by place) from items where is_question), '[]'::jsonb),
      'pairs', coalesce((select jsonb_agg(item order by date desc) from pairs), '[]'::jsonb),
      'transfers', coalesce((select jsonb_agg(item order by place) from items where not is_question), '[]'::jsonb),
      'question_count', (select count(*) from entries where is_question),
      'transfer_count', (select count(*) from entries where not is_question),
      'has_unsorted', exists (select 1 from public.get_unsorted_bank_payments_v1(v_user_id, 1))
    )
  );
end;
$$;

revoke all on function public.get_bank_payment_questions_v1() from public, anon;
grant execute on function public.get_bank_payment_questions_v1() to authenticated, service_role;

create or replace function public.get_mobile_bank_connection_sync_snapshot(p_connection_id uuid)
returns table (
  status text,
  item_status text,
  relink_state text,
  last_successful_sync_at timestamptz,
  metadata jsonb
)
language sql
stable
security definer
set search_path = ''
as $$
  select connection.status, connection.item_status, connection.relink_state, connection.last_successful_sync_at,
    public.sanitize_bank_connection_metadata(coalesce(connection.metadata, '{}'::jsonb))
  from public.bank_connections connection
  where connection.id = p_connection_id
    and connection.removed_at is null
    and (connection.user_id = auth.uid()
      or (connection.household_id is not null
        and public.is_admin_or_owner_of_household(connection.household_id, auth.uid())));
$$;

-- What the bank gave no category, or did not explain, one row per payee, the
-- latest first, in the bank's own words: what the user has written about a
-- payment is not for AI. Once a payee is sorted, its next payments follow by
-- themselves (settle_bank_transactions_v1).
create function public.get_unsorted_bank_payments_v1(p_user_id uuid, p_limit integer)
returns table (
  expense_ids uuid[],
  household_id uuid,
  type text,
  merchant text,
  raw_text text,
  currency text
)
language sql
stable
set search_path = ''
as $$
  with unsorted as (
    select e.*, coalesce(public.bank_payee_key_v1(e), e.id::text) as payee,
      coalesce(e.provider_fields ->> 'merchant', case when not e.user_overrides ? 'merchant' then e.merchant end) as bank_merchant,
      coalesce(e.provider_fields ->> 'raw_text', case when not e.user_overrides ? 'raw_text' then e.raw_text end) as bank_text
    from public.expenses e
    where e.user_id = p_user_id
      and e.provider is not null
      and e.bank_account_id is not null
      and e.provider_fields is not null
      and e.deleted_at is null
      and e.is_recurring is not true
      and e.provider_pending is not true
      and (e.household_id is null or exists (
        select 1
        from public.household_members member
        where member.household_id = e.household_id and member.user_id = p_user_id
      ))
      and e.analytics_direction <> 'none'
      and not e.user_overrides ? 'category'
      and e.provider_fields ->> 'category_source' is null
      and not e.provider_fields ? 'ai_checked_at'
      and (e.classification_review_reason = 'unknown_provider_intent'
        or (lower(trim(coalesce(e.category, ''))) in ('', 'uncategorized', 'other')
          and e.analytics_class in ('consumer_spend', 'income')))
  )
  select array_agg(unsorted.id order by unsorted.date desc, unsorted.id),
    unsorted.household_id,
    case unsorted.analytics_direction when 'in' then 'income' else 'expense' end,
    (array_agg(unsorted.bank_merchant order by unsorted.date desc, unsorted.id))[1],
    (array_agg(unsorted.bank_text order by unsorted.date desc, unsorted.id))[1],
    (array_agg(unsorted.currency order by unsorted.date desc, unsorted.id))[1]
  from unsorted
  group by unsorted.household_id, unsorted.analytics_direction, unsorted.payee
  order by max(unsorted.date) desc, unsorted.payee
  limit p_limit;
$$;

-- Stores what AI has found: [{"expense_ids": [...], "category": "..."}]. Without
-- a category the payment is only marked, so it is not sent again. Whatever the
-- user has decided meanwhile stays.
create function public.save_ai_bank_categories_v1(p_user_id uuid, p_answers jsonb)
returns integer
language plpgsql
set search_path = ''
as $$
declare
  v_sorted integer;
begin
  with updated as (
    update public.expenses e
    set category = coalesce(answer.category, e.category),
      provider_fields = e.provider_fields || case
        when answer.category is null then jsonb_build_object('ai_checked_at', now())
        else jsonb_build_object('category', answer.category, 'category_source', 'ai')
      end,
      updated_at = now()
    from (
      select id.value::uuid as expense_id, nullif(trim(item.value ->> 'category'), '') as category
      from jsonb_array_elements(p_answers) item
      cross join lateral jsonb_array_elements_text(item.value -> 'expense_ids') id
    ) answer
    where e.id = answer.expense_id
      and e.user_id = p_user_id
      and e.provider is not null
      and e.deleted_at is null
      and not e.user_overrides ? 'category'
      and e.provider_fields ->> 'category_source' is null
    returning answer.category
  )
  select count(updated.category) into v_sorted from updated;
  return v_sorted;
end;
$$;

revoke all on function public.get_unsorted_bank_payments_v1(uuid, integer) from public, anon, authenticated;
grant execute on function public.get_unsorted_bank_payments_v1(uuid, integer) to service_role;
revoke all on function public.save_ai_bank_categories_v1(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.save_ai_bank_categories_v1(uuid, jsonb) to service_role;

create or replace function public.mobile_sync_transaction_json(
  p_expense public.expenses,
  p_user_id uuid
) returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_expense.id,
    'contact_id', p_expense.contact_id,
    'user_id', coalesce(p_expense.user_id, (
      select owner.user_id
      from public.user_contacts owner
      where owner.id = p_expense.contact_id
    )),
    'household_id', p_expense.household_id,
    'date', p_expense.date,
    'amount_cents', p_expense.amount_cents,
    'currency', p_expense.currency,
    'category', p_expense.category,
    'created_at', p_expense.created_at,
    'updated_at', p_expense.updated_at,
    'raw_text', p_expense.raw_text,
    'merchant', p_expense.merchant,
    'breakdown', p_expense.breakdown,
    'receipt_image_url', p_expense.receipt_image_url,
    'split_group_id', p_expense.split_group_id,
    'bank_account_id', p_expense.bank_account_id,
    'account_id', p_expense.account_id,
    'type', p_expense.type,
    'analytics_class', p_expense.analytics_class,
    'analytics_is_final', p_expense.analytics_is_final,
    'analytics_spending_multiplier', p_expense.analytics_spending_multiplier,
    'analytics_counts_toward_income', p_expense.analytics_counts_toward_income,
    'is_recurring', p_expense.is_recurring,
    'sync_revision', p_expense.sync_revision,
    'provider_recurring', (
      p_expense.deleted_at is null
      and p_expense.provider = 'plaid'
      and p_expense.bank_account_id is not null
      and nullif(btrim(p_expense.provider_transaction_id), '') is not null
      and exists (
        select 1
        from public.expenses template
        where template.user_id = p_expense.user_id
          and template.household_id is not distinct from p_expense.household_id
          and template.deleted_at is null
          and coalesce(template.is_recurring, false)
          and template.provider_fields ->> 'source' = 'plaid_recurring_template'
          and template.provider_fields ->> 'bank_account_id' = p_expense.bank_account_id::text
          and jsonb_typeof(template.provider_fields -> 'transaction_ids') = 'array'
          and (template.provider_fields -> 'transaction_ids') ? p_expense.provider_transaction_id
      )
    ),
    'parent_recurring_id', p_expense.parent_recurring_id,
    'scheduled_occurrence_date', p_expense.scheduled_occurrence_date,
    'recurring_confirmed_at', p_expense.recurring_confirmed_at,
    'recurring_confirmation_source', p_expense.recurring_confirmation_source,
    'merchant_id', p_expense.merchant_id,
    'merchant_domain', merchant.domain,
    'merchant_structured_name', p_expense.merchant_structured_name,
    'merchant_logo_url', public.expense_merchant_logo_url(merchant.logo_identifier),
    'category_icon_key', p_expense.category_icon_key,
    'transfer_fee_transfer_id', p_expense.transfer_fee_transfer_id,
    'provider_pending', p_expense.provider_pending,
    'classification_source', p_expense.classification_source,
    'has_bank_match', p_expense.provider is not null and exists (
      select 1
      from public.bank_payment_matches held
      where held.expense_id = p_expense.id and held.separated_at is null
    )
  ) || case
    when p_expense.user_id = p_user_id and p_expense.idempotency_key is not null
      then jsonb_build_object('idempotency_key', p_expense.idempotency_key)
    else '{}'::jsonb
  end
  from (select 1) as one
  left join public.merchants merchant on merchant.id = p_expense.merchant_id;
$$;

-- Adds one key to the 'transactions' of the definition from
-- 20261205000000_production_schema_baseline.sql.
do $migration$
declare
  fn constant regprocedure := 'public.read_chat_finance_v1(uuid, text, uuid, jsonb)'::regprocedure;
  anchor constant text := $old$'is_recurring',i->'is_recurring') order by n$old$;
  ddl constant text := pg_get_functiondef(fn);
begin
  if cardinality(string_to_array(ddl, anchor)) <> 2 then
    raise exception 'Unexpected definition of %', fn;
  end if;
  execute replace(ddl, anchor,
    $new$'is_recurring',i->'is_recurring','spending_multiplier',i->'analytics_spending_multiplier') order by n$new$);
end;
$migration$;

commit;
