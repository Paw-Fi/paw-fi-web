-- Decides the bank payments stored so far again, once, with the new rules.
--
-- Without this they would go on waiting for an answer and count as nothing,
-- while the same payments count from now on, so no month could be compared with
-- the one before. For every user with bank payments:
--   * money that left the account, stored as income because the bank's category
--     said so, becomes an expense without that category;
--   * what a bill says that the user had confirmed by hand before the bank sent
--     its payment is marked as theirs, as 20261229110100 does since;
--   * every payment is decided again (20261229110000), except what the user has
--     answered. One without a category gets that of its payee's other payments;
--   * what the user had recorded as well becomes one payment with it
--     (20261229110100);
--   * transfers between their accounts are matched.
-- What is left to ask is listed in the apps and never has to be answered.
--
-- Nothing else changes: no amount, date, text, wallet, receipt or split, no
-- category that is there, and no balance of a wallet kept by hand. A payment of
-- a bank that is gone is decided by the words of the bank that are still there,
-- and one without any counts by its direction. Only a second copy stays as it is:
-- until 20261224103000 a bank that was connected again sent its payments twice.
-- Whole histories are compared to find these. Nothing is called a copy because
-- its day and amount are those of another payment.
--
-- The repair checks itself. For each user it compares every row with a copy from
-- before. When one is missing, hidden without the entry that holds its payment,
-- back, changed in what the user sees, or without something the user had
-- decided, all of it is undone for this user and a warning names them. They keep
-- what they had, and repair_bank_payments_v1 can be called for them again. At
-- the end the totals before and after are printed, and the calls for whoever is
-- left. psql shows both, "supabase db push" does not. After it, this must end
-- without an error; one says who was left, and why:
--   select count(public.repair_bank_payments_v1(user_id))
--   from (select distinct user_id from public.expenses
--     where provider is not null and classification_version < 3) stored;
--
-- A user's payments cannot be changed while they are decided again. So that few
-- have to wait, and not for long, a sixteenth of the users is done at a time,
-- each in a transaction of its own. If the migration stops on the way, run it
-- again: a second run changes nothing that is done.
--
-- Devices get the rows through the normal sync. No notification is sent: none is
-- made from stored rows.
--
-- Rollback: drop repair_bank_payments_v1. The rows need none: every rule reads
-- what the bank and the user have said, and that is all still there.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create or replace function public.repair_bank_payments_v1(p_user_id uuid)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  -- Stored with the user's changes, but filled in by triggers. The last two say
  -- that nobody knew the shop, which ends when the bank names it.
  v_marks constant text[] := array[
    'analytics_class', 'classification_source', 'classification_review_state', 'classification_review_reason',
    'merchant_auto_resolution_blocked', 'merchant_auto_resolution_blocked_inherited_from'
  ];
  v_old public.expenses[];
  v_copies uuid[];
  v_stay_out uuid[];
  v_turned integer;
  v_matched uuid[];
  v_broken record;
begin
  perform pg_advisory_xact_lock(hashtextextended('bank_payments:' || p_user_id::text, 0));
  -- Nobody else changes these rows meanwhile, so whatever differs was done here.
  perform e.id from public.expenses e where e.user_id = p_user_id order by e.id for update;
  select array_agg(e) into v_old from public.expenses e where e.user_id = p_user_id;

  -- 1. The direction is the sign of the bank's amount. The balance of a linked
  -- wallet is the bank's figure, so it does not change with it.
  update public.expenses e
  set type = turned.type,
    category = case when turned.is_no_income then 'uncategorized' else e.category end,
    provider_fields = e.provider_fields || jsonb_build_object('type', turned.type)
      || case when turned.is_no_income then '{"category": "uncategorized"}'::jsonb else '{}'::jsonb end,
    updated_at = now()
  from (
    select stored.id, case bank.direction when 'in' then 'income' else 'expense' end::public.transaction_type as type,
      bank.direction = 'out' and stored.provider_pfc_primary is not distinct from 'INCOME'
        and not stored.user_overrides ? 'category' as is_no_income
    from public.expenses stored
    join public.bank_accounts account on account.id = stored.bank_account_id
    cross join lateral public.bank_payment_evidence_v1(stored) bank
    where stored.user_id = p_user_id
      and stored.provider_fields is not null
      and (stored.deleted_at is null or stored.deleted_reason = 'bank_account_inactive')
      and stored.is_recurring is not true
      and stored.parent_recurring_id is null
      and stored.split_group_id is null
      and not stored.user_overrides ? 'type'
      and bank.direction <> 'none'
      and (stored.account_id is null or exists (
        select 1
        from public.accounts wallet
        where wallet.id = stored.account_id and wallet.linked_bank_account_id = stored.bank_account_id
      ))
  ) turned
  where e.id = turned.id and e.type <> turned.type;
  get diagnostics v_turned = row_count;

  -- 2. A bill confirmed by hand that took in the bank's payment: the bank's own
  -- row for it is there, hidden.
  update public.expenses e
  set user_overrides = jsonb_strip_nulls(jsonb_build_object(
      'category', case
        when lower(trim(e.category)) not in ('', 'uncategorized')
          and e.category is distinct from e.provider_fields ->> 'category' then e.category
      end,
      'merchant', case
        when trim(e.merchant) <> '' and e.merchant is distinct from e.provider_fields ->> 'merchant' then e.merchant
      end,
      'raw_text', case
        when trim(e.raw_text) <> '' and e.raw_text is distinct from e.provider_fields ->> 'raw_text' then e.raw_text
      end
    )) || e.user_overrides,
    updated_at = now()
  where e.user_id = p_user_id
    and e.provider is not null
    and e.deleted_at is null
    and e.parent_recurring_id is not null
    and e.classification_version < 3
    and exists (
      select 1
      from public.expenses hidden
      where hidden.user_id = p_user_id
        and hidden.deleted_reason = 'recurring_reconciled'
        and hidden.provider_fields #>> '{raw_provider_payload,transaction_id}' in (
          e.provider_transaction_id, e.provider_pending_transaction_id, e.provider_posted_from_pending_transaction_id
        )
    );

  -- 3. An answer of the user is fitted to the direction, and one that an earlier
  -- sync had written over counts again.
  update public.expenses e
  set analytics_class = coalesce(e.user_overrides ->> 'analytics_class', e.analytics_class),
    classification_source = 'user_override',
    updated_at = now()
  where e.user_id = p_user_id
    and e.provider is not null
    and e.classification_version < 3
    and (e.deleted_at is null or e.deleted_reason = 'bank_account_inactive')
    and (e.user_overrides ->> 'analytics_class' is not null or e.classification_source = 'user_override');

  -- 4. What the user had recorded as well becomes one payment with it.
  v_matched := public.match_bank_payments_v1(p_user_id, null, null, true);

  -- 5. What every other payment is. Until 20261224103000 a bank that was
  -- connected again sent its history a second time, so a payment can be there
  -- once per link. One of them counts in each Space: what the user has answered,
  -- else what they had recorded themselves, else that of a bank that is still
  -- there, else the newest. The others are left out. Two links are the same
  -- account when the later one began after the earlier one had ended and more than
  -- half of the earlier payments from then on came again, with the bank's words
  -- (the rule of 20261226010100, which had no words). The same day and amount
  -- alone never make a copy.
  with payments as materialized (
    select e.id, e.deleted_at is null as is_there,
      -- An entry of the user that took in a payment can be older than the import.
      -- The bank's own row for it, which is hidden, says when that was.
      coalesce(hidden.created_at, e.created_at) as created_at,
      hidden.id is not null as is_recorded,
      e.parent_recurring_id is not null as is_bill,
      e.provider_fields ->> 'bank_account_id' as link,
      -- Where the bank had sent it. The user can have moved it since.
      e.provider_fields ->> 'household_id' as space,
      public.bank_payment_day_v1(e) as day,
      e.provider_fields #> '{raw_provider_payload,amount}' as amount,
      e.provider_fields ->> 'currency' as currency,
      lower(trim(e.provider_fields ->> 'raw_text')) as words,
      e.provider_fields #> '{raw_provider_payload,pending}' is not distinct from 'true'::jsonb as was_pending,
      -- Left out is no answer here: that is what an earlier run says of a copy.
      e.classification_source = 'user_override' and e.analytics_class <> 'unknown' as is_answered,
      e.classification_source = 'user_override' and e.analytics_class = 'unknown' as is_left_out,
      e.analytics_spending_multiplier <> 0 or e.analytics_counts_toward_income as counts,
      e.classification_version < 3 as is_undecided,
      e.bank_account_id is not null as is_connected
    from public.expenses e
    left join public.bank_payment_matches held on held.expense_id = e.id and held.separated_at is null
    left join public.expenses hidden on hidden.id = held.bank_expense_id
    where e.user_id = p_user_id
      and e.provider is not null
      and e.is_recurring is not true
      and e.deleted_reason is distinct from 'bank_payment_matched'
  ), numbered as materialized (
    -- The nth payment of a day and amount in one link is the nth in another.
    select payments.*, row_number() over (
        partition by link, day, amount, currency order by is_there desc, was_pending, created_at, id
      ) as nth
    from payments
  ), links as (
    select link, min(day) as first_day,
      min(created_at) filter (where not is_bill) as first_import,
      max(created_at) filter (where not is_bill) as last_import
    from payments
    group by link
  ), same_account as materialized (
    select earlier.link as earlier_link, later.link as later_link
    from links earlier
    join links later on later.first_import > earlier.last_import
    join numbered sent on sent.link = earlier.link and sent.day >= later.first_day and not sent.was_pending
    left join numbered again on again.link = later.link and again.day = sent.day
      and again.amount = sent.amount and again.currency = sent.currency and again.nth = sent.nth
    group by earlier.link, later.link
    having count(*) filter (where again.words = sent.words) * 2 > count(*)
  ), copies as materialized (
    select copy.id, copy.counts, copy.is_left_out, kept.id as kept_id, kept.is_left_out as kept_is_left_out,
      kept.is_undecided and not kept.counts as kept_waited
    from (
      select earlier_link as link, later_link as other_link from same_account
      union all
      select later_link, earlier_link from same_account
    ) one_account
    join numbered copy on copy.link = one_account.link and copy.is_there
    join numbered kept on kept.link = one_account.other_link and kept.is_there
      -- Two entries of the user are two payments.
      and not (kept.is_recorded and copy.is_recorded)
      and kept.space is not distinct from copy.space
      and kept.amount = copy.amount and kept.currency = copy.currency
      and case
        when kept.day = copy.day and kept.nth = copy.nth
          then (kept.is_answered, kept.is_recorded, kept.is_connected, kept.created_at, kept.id)
            > (copy.is_answered, copy.is_recorded, copy.is_connected, copy.created_at, copy.id)
        -- What was pending when its bank went away was booked some days later.
        else copy.was_pending and not copy.is_answered
          and kept.day between copy.day and copy.day + 10
          and not exists (
            select 1
            from numbered known
            where known.link = copy.link and known.day = kept.day
              and known.amount = kept.amount and known.currency = kept.currency and known.nth = kept.nth
          )
      end
  )
  -- Who left out one of two that counted wants the payment once. So the one the
  -- user has left out takes the place of the others only when none of them
  -- counts, and then the one that only waited stays out as well.
  select coalesce(array_agg(distinct copies.id) filter (where not copies.kept_is_left_out or not others.counts), '{}'),
    coalesce(array_agg(distinct copies.kept_id) filter (
      where copies.is_left_out and copies.kept_waited and not others.counts
    ), '{}')
  into v_copies, v_stay_out
  from copies
  cross join lateral (
    select exists (select 1 from copies other where other.kept_id = copies.kept_id and other.counts) as counts
  ) others;

  update public.expenses e
  set classification_source = 'bank', updated_at = now()
  from public.expenses stored
  left join public.bank_accounts account on account.id = stored.bank_account_id
  cross join lateral public.bank_payment_evidence_v1(stored) bank
  where e.id = stored.id
    and stored.user_id = p_user_id
    and stored.provider is not null
    and stored.classification_version < 3
    and (stored.deleted_at is null or stored.deleted_reason = 'bank_account_inactive')
    and stored.id <> all(v_copies)
    -- Without the account less is known, so what was known before goes first.
    and (
      account.id is not null
      or coalesce(stored.provider_pfc_primary, stored.provider_transaction_code) is null
      or bank.bank_class <> 'unknown'
      or stored.analytics_class = 'unknown'
    );

  -- A copy that counts already, or that the next sync of its bank or an answer for
  -- its payee would count, is left out like by an answer of the user.
  update public.expenses e
  set analytics_class = 'unknown', classification_source = 'user_override', updated_at = now()
  where e.id = any(v_copies)
    and (e.bank_account_id is not null or e.analytics_class <> 'unknown'
      or e.analytics_spending_multiplier <> 0 or e.analytics_counts_toward_income)
    and e.classification_source <> 'user_override'
    and not e.user_overrides ? 'analytics_class';

  -- 6. Transfers. What is none of them, and stays out, does now.
  perform public.settle_bank_transactions_v1(p_user_id, null);
  update public.expenses e
  set analytics_class = 'unknown', classification_source = 'user_override', updated_at = now()
  where e.id = any(v_stay_out)
    and (e.analytics_spending_multiplier <> 0 or e.analytics_counts_toward_income);

  -- 7. The check
  select checked.id, checked.problem into v_broken
  from (
    select old.id, case
        when stored.id is null then 'is gone'
        when old.deleted_at is not null then case when stored.deleted_at is null then 'is back' end
        when stored.deleted_at is not null then case
          when stored.deleted_reason = 'bank_payment_matched'
            and entry.deleted_at is null
            and entry.provider_transaction_id = old.provider_transaction_id
            and (entry.bank_account_id, entry.household_id, entry.type, entry.amount_cents, entry.currency)
              is not distinct from (old.bank_account_id, old.household_id, stored.type, old.amount_cents, old.currency)
            then null
          else 'is hidden'
        end
        when not stored.user_overrides - v_marks @> old.user_overrides - v_marks then 'has lost a change of the user'
        when old.user_overrides ? 'analytics_class'
          and stored.analytics_class is distinct from public.expense_class_for_direction_v1(
            old.user_overrides ->> 'analytics_class', stored.analytics_direction
          ) then 'has lost an answer of the user'
        when stored.type <> old.type
          and stored.type::text <> case stored.analytics_direction when 'in' then 'income' else 'expense' end
          then 'has another direction'
        when (stored.household_id, stored.split_group_id, stored.receipt_image_url, stored.payer_user_id,
            stored.contact_id, stored.is_recurring)
          is distinct from (old.household_id, old.split_group_id, old.receipt_image_url, old.payer_user_id,
            old.contact_id, old.is_recurring) then 'belongs elsewhere'
        when stored.provider is not distinct from old.provider then case
          when (stored.account_id, stored.amount_cents, stored.currency, stored.date,
              stored.merchant, stored.raw_text, stored.parent_recurring_id, stored.provider_transaction_id)
            is distinct from (old.account_id, old.amount_cents, old.currency, old.date,
              old.merchant, old.raw_text, old.parent_recurring_id, old.provider_transaction_id)
            or (stored.category is distinct from old.category and (old.user_overrides ? 'category' or not (
              (stored.type <> old.type and stored.category = 'uncategorized')
              or (lower(trim(coalesce(old.category, ''))) in ('', 'uncategorized', 'other')
                and stored.provider_fields ->> 'category_source' = 'payee')
            ))) then 'looks different'
        end
        -- An entry that took in a bank payment. What it did not say comes from
        -- there, and so does what the user had changed there.
        when bank.id is null then 'has a payment from nowhere'
        when (stored.amount_cents, stored.currency) is distinct from (bank.amount_cents, bank.currency)
          or (old.currency = bank.currency and old.amount_cents <> bank.amount_cents) then 'has another amount'
        when stored.account_id <> old.account_id
          or stored.parent_recurring_id <> old.parent_recurring_id
          or (stored.date <> old.date and not bank.user_overrides ? 'date')
          or (stored.category <> old.category and not bank.user_overrides ? 'category'
            and lower(trim(old.category)) not in ('', 'uncategorized'))
          or (stored.merchant <> old.merchant and not bank.user_overrides ? 'merchant' and trim(old.merchant) <> '')
          or (stored.raw_text <> old.raw_text and not bank.user_overrides ? 'raw_text' and trim(old.raw_text) <> '')
          then 'does not say what the user wrote'
      end as problem
    from unnest(v_old) old
    left join public.expenses stored on stored.id = old.id
    -- The entry that holds a hidden bank payment, and the payment an entry holds
    left join public.bank_payment_matches held on held.bank_expense_id = old.id and held.separated_at is null
    left join public.expenses entry on entry.id = held.expense_id
    left join public.bank_payment_matches taken on taken.expense_id = old.id and taken.separated_at is null
    left join public.expenses bank on bank.id = taken.bank_expense_id
  ) checked
  where checked.problem is not null
  limit 1;
  if found then
    raise exception 'payment % %', v_broken.id, v_broken.problem;
  end if;

  select wallet.id into v_broken
  from public.accounts wallet
  where wallet.linked_bank_account_id is null
    and wallet.id in (select old.account_id from unnest(v_old) old)
    and (
      select sum(case old.type when 'income' then old.amount_cents else -old.amount_cents end)
      from unnest(v_old) old
      where old.account_id = wallet.id and old.deleted_at is null and old.is_recurring is not true and old.analytics_is_final
    ) is distinct from (
      select sum(case e.type when 'income' then e.amount_cents else -e.amount_cents end)
      from public.expenses e
      where e.user_id = p_user_id
        and e.account_id = wallet.id and e.deleted_at is null and e.is_recurring is not true and e.analytics_is_final
    )
  limit 1;
  if found then
    raise exception 'wallet % has another balance', v_broken.id;
  end if;

  return (
    with states as (
      select false as is_after, old.provider, upper(old.currency) as currency, old.amount_cents,
        old.analytics_spending_multiplier as spending, old.analytics_counts_toward_income as is_income,
        old.classification_review_state
      from unnest(v_old) old
      where old.deleted_at is null and old.is_recurring is not true
      union all
      select true, e.provider, upper(e.currency), e.amount_cents,
        e.analytics_spending_multiplier, e.analytics_counts_toward_income,
        e.classification_review_state
      from public.expenses e
      where e.user_id = p_user_id and e.deleted_at is null and e.is_recurring is not true
    ), totals as (
      select currency,
        coalesce(sum(amount_cents * spending) filter (where not is_after), 0) as spending_before,
        coalesce(sum(amount_cents * spending) filter (where is_after), 0) as spending_after,
        coalesce(sum(amount_cents) filter (where is_income and not is_after), 0) as income_before,
        coalesce(sum(amount_cents) filter (where is_income and is_after), 0) as income_after
      from states
      group by currency
    )
    select jsonb_build_object(
      'payments_before', count(*) filter (where provider is not null and not is_after),
      'payments_after', count(*) filter (where provider is not null and is_after),
      'open_before', count(*) filter (where classification_review_state = 'needs_review' and not is_after),
      'open_after', count(*) filter (where classification_review_state = 'needs_review' and is_after),
      'matched', cardinality(v_matched),
      'turned', v_turned,
      -- Somebody who has deleted all of their payments has no total.
      'totals', coalesce((select jsonb_agg(to_jsonb(totals)) from totals), '[]'::jsonb)
    )
    from states
  );
end;
$$;

revoke all on function public.repair_bank_payments_v1(uuid) from public, anon, authenticated;
grant execute on function public.repair_bank_payments_v1(uuid) to service_role;

-- Both are gone when the connection is closed.
create temporary table bank_payment_repairs as
  select distinct e.user_id, null::jsonb as report
  from public.expenses e
  where e.provider is not null and e.user_id is not null;

create function pg_temp.repair_users(p_first_digit text)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_user_id uuid;
  v_report jsonb;
begin
  for v_user_id in
    select repair.user_id
    from pg_temp.bank_payment_repairs repair
    where left(repair.user_id::text, 1) = p_first_digit
    order by repair.user_id
  loop
    for v_attempt in 1..3 loop
      begin
        v_report := public.repair_bank_payments_v1(v_user_id);
        update pg_temp.bank_payment_repairs set report = v_report where user_id = v_user_id;
        exit;
      exception when query_canceled or others then
        if sqlstate = '57014' then
          -- Before the time is up it was the operator who stopped it.
          if clock_timestamp() - statement_timestamp() < current_setting('statement_timeout')::interval * 0.9 then
            raise;
          end if;
          -- Once it was caught, the limit no longer holds. The others of this
          -- part are left as well.
          raise warning 'Time ran out at the bank payments of user %', v_user_id;
          return;
        end if;
        -- A lock or a deadlock passes.
        if v_attempt = 3 then
          raise warning 'Bank payments of user % stay as they were: %', v_user_id, sqlerrm;
          exit;
        end if;
      end;
    end loop;
  end loop;
end;
$$;

commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('0');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('1');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('2');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('3');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('4');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('5');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('6');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('7');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('8');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('9');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('a');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('b');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('c');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('d');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('e');
commit;

begin;
set local lock_timeout = '10s';
set local statement_timeout = '10min';
select pg_temp.repair_users('f');
commit;

begin;

do $$
declare
  v_line record;
begin
  if not exists (select 1 from pg_temp.bank_payment_repairs where report is not null)
    and exists (select 1 from pg_temp.bank_payment_repairs) then
    raise exception 'No stored bank payment could be decided again';
  end if;

  select count(repair.report) as users, count(*) filter (where repair.report is null) as users_left,
    sum(report.payments_before) as payments_before, sum(report.payments_after) as payments_after,
    sum(report.matched) as matched, sum(report.turned) as turned,
    sum(report.open_before) as open_before, sum(report.open_after) as open_after
  into v_line
  from pg_temp.bank_payment_repairs repair
  cross join lateral jsonb_to_record(repair.report) report(
    payments_before bigint, payments_after bigint, matched bigint, turned bigint, open_before bigint, open_after bigint
  );
  raise notice 'Users: % done, % left as they were', v_line.users, v_line.users_left;
  if v_line.users_left > 0 then
    raise warning E'For the others run:\n%', (
      select string_agg(format('select public.repair_bank_payments_v1(%L);', repair.user_id), E'\n' order by repair.user_id)
      from pg_temp.bank_payment_repairs repair
      where repair.report is null
    );
  end if;
  raise notice 'Bank payments: % before, % after; % one with an entry of the user, % with another direction',
    v_line.payments_before, v_line.payments_after, v_line.matched, v_line.turned;
  raise notice 'Waiting for an answer: % before, % after', v_line.open_before, v_line.open_after;
  for v_line in
    select total.currency, sum(total.spending_before) as spending_before, sum(total.spending_after) as spending_after,
      sum(total.income_before) as income_before, sum(total.income_after) as income_after
    from pg_temp.bank_payment_repairs repair
    cross join lateral jsonb_to_recordset(repair.report -> 'totals') total(
      currency text, spending_before numeric, spending_after numeric, income_before numeric, income_after numeric
    )
    group by total.currency
    order by total.currency
  loop
    raise notice '% in hundredths: spending % before, % after; income % before, % after', v_line.currency,
      v_line.spending_before, v_line.spending_after, v_line.income_before, v_line.income_after;
  end loop;
end;
$$;

commit;
