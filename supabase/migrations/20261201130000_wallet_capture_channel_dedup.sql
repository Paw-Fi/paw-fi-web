-- One payment reported by several capture channels must be saved once.
-- Apps name the same payee differently ("Holland & Barrett Limited" in a
-- wallet, "HOLLAND BARRETT LIMI" in a bank descriptor), so the claim no longer
-- compares merchant text: actor, Space, wallet, direction, amount, currency
-- and original capture time identify the payment. Channels on one capture
-- source (two iOS notification automations, two Android apps) are compared
-- too. Replaces only the matching rule; the lock, exact-key replay, legacy
-- Android fallback and insert guard are unchanged.
create or replace function public.claim_wallet_capture_event_v3(
  p_user_id uuid, p_scope_key text, p_household_id uuid, p_is_portfolio boolean,
  p_account_id uuid, p_capture_source text, p_source_package text,
  p_source_app_label text, p_exact_event_key text, p_logical_fingerprint text,
  p_merchant_key text, p_transaction_type text, p_amount_cents integer,
  p_currency text, p_transaction_date date, p_notification_posted_at timestamptz,
  p_currency_evidence_raw text default null,
  p_currency_evidence_type text default null,
  p_currency_is_ambiguous boolean default false,
  p_cross_source_match_eligible boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_existing public.wallet_capture_events%rowtype;
  v_match record;
  v_expense record;
  v_claim_id uuid;
  v_merchant text := nullif(btrim(p_merchant_key), '');
  v_package text := nullif(lower(btrim(p_source_package)), '');
  v_label text := nullif(btrim(p_source_app_label), '');
  v_currency text := upper(btrim(p_currency));
  v_eligible boolean;
  v_result jsonb;
begin
  if p_capture_source is null or p_capture_source not in (
    'ios_wallet_shortcut', 'ios_notification_shortcut', 'android_notification_listener'
  ) then raise exception 'Invalid wallet capture source'; end if;
  if p_user_id is null or nullif(btrim(p_scope_key), '') is null
    or nullif(btrim(p_exact_event_key), '') is null
    or nullif(btrim(p_logical_fingerprint), '') is null
    or p_transaction_type is null or p_transaction_type not in ('expense', 'income')
    or p_amount_cents is null or p_amount_cents <= 0
    or v_currency is null or v_currency !~ '^[A-Z]{3}$'
    or p_transaction_date is null then
    raise exception 'Invalid wallet capture identity';
  end if;
  v_eligible := coalesce(p_cross_source_match_eligible, false)
    and p_notification_posted_at is not null;

  -- Must match both legacy RPC lock keys; no day bucket at midnight.
  perform pg_advisory_xact_lock(hashtext(concat_ws('|', p_user_id::text,
    p_scope_key, p_transaction_type, p_amount_cents::text))::bigint);

  select * into v_existing from public.wallet_capture_events
  where user_id = p_user_id and exact_event_key = p_exact_event_key
    and status in ('processing', 'saved', 'duplicate')
  limit 1 for update;
  if found then
    select e.id, e.category, e.amount_cents, e.currency into v_expense
    from public.expenses e
    where e.user_id = p_user_id and (
      e.id = coalesce(v_existing.expense_id, v_existing.duplicate_of_expense_id)
      or e.wallet_capture_idempotency_key = v_existing.exact_event_key
    ) limit 1;
    if found then
      if v_existing.status = 'processing' then
        update public.wallet_capture_events set status = 'saved',
          expense_id = v_expense.id, updated_at = v_now where id = v_existing.id;
      end if;
      return jsonb_build_object('status', 'duplicate', 'reason', 'exact_event_key',
        'expenseId', v_expense.id, 'category', v_expense.category,
        'amountCents', v_expense.amount_cents, 'currency', v_expense.currency);
    end if;
    if v_existing.status = 'processing' and v_existing.created_at >= v_now - interval '10 minutes' then
      return jsonb_build_object('status', 'processing', 'claimId', v_existing.id);
    end if;
    update public.wallet_capture_events set status = 'failed',
      error_text = 'stale_or_missing_expense', updated_at = v_now
    where id = v_existing.id;
  end if;

  if v_eligible then
    select w.id, w.status, e.id as expense_id, e.category, e.amount_cents, e.currency
    into v_match
    from public.wallet_capture_events w
    left join public.expenses e on e.user_id = w.user_id
      and (e.id = w.expense_id or e.wallet_capture_idempotency_key = w.exact_event_key)
    where w.cross_source_match_eligible
      and w.status in ('processing', 'saved')
      and (e.id is not null or (w.status = 'processing' and w.created_at >= v_now - interval '10 minutes'))
      and w.user_id = p_user_id and w.scope_key = p_scope_key
      and w.account_id is not distinct from p_account_id
      and w.transaction_type = p_transaction_type
      and w.amount_cents = p_amount_cents and w.currency = v_currency
      -- A repeat through one identified channel is a new purchase. Every iOS
      -- notification shares one package, so its app label identifies the
      -- channel; an unidentified app may still match once per expense.
      and not (
        w.capture_source = p_capture_source
        and w.source_package is not distinct from v_package
        and (p_capture_source <> 'ios_notification_shortcut'
          or coalesce(nullif(btrim(w.source_app_label), '') = v_label, false))
      )
      and w.notification_posted_at between p_notification_posted_at - interval '2 minutes'
                                       and p_notification_posted_at + interval '2 minutes'
      and abs(w.transaction_date - p_transaction_date) <= 1
      -- One observation per source/app channel for each expense. Android bank
      -- and wallet apps may each report it, but repeated purchases from the
      -- same channel must not be absorbed by an already matched purchase.
      and not exists (
        select 1 from public.wallet_capture_events alias
        where alias.duplicate_of_expense_id = e.id and alias.status = 'duplicate'
          and alias.capture_source = p_capture_source
          and alias.source_package is not distinct from v_package
          and (p_capture_source <> 'ios_notification_shortcut'
            or nullif(btrim(alias.source_app_label), '') is not distinct from v_label)
      )
    order by abs(extract(epoch from (w.notification_posted_at - p_notification_posted_at))), w.created_at, w.id
    limit 1;
    if found then
      if v_match.expense_id is null then
        return jsonb_build_object('status', 'processing', 'claimId', v_match.id);
      end if;
      v_result := jsonb_build_object('status', 'duplicate',
        'reason', 'cross_source_wallet_capture', 'expenseId', v_match.expense_id,
        'category', v_match.category, 'amountCents', v_match.amount_cents, 'currency', v_match.currency);
      insert into public.wallet_capture_events (
        user_id, scope_key, household_id, is_portfolio, account_id, capture_source,
        source_package, source_app_label, exact_event_key, logical_fingerprint,
        merchant_key, transaction_type, amount_cents, currency, transaction_date,
        notification_posted_at, status, duplicate_of_expense_id, result,
        cross_source_match_eligible, requires_active_claim
      ) values (
        p_user_id, p_scope_key, p_household_id, p_is_portfolio, p_account_id, p_capture_source,
        v_package, p_source_app_label, p_exact_event_key, p_logical_fingerprint,
        v_merchant, p_transaction_type, p_amount_cents, v_currency, p_transaction_date,
        p_notification_posted_at, 'duplicate', v_match.expense_id, v_result, true, true
      ) returning id into v_claim_id;
      return v_result || jsonb_build_object('claimId', v_claim_id);
    end if;
  end if;

  if p_capture_source = 'android_notification_listener' then
    v_result := public.claim_android_wallet_capture_event_v2(
      p_user_id, p_scope_key, p_household_id, p_is_portfolio, p_account_id,
      p_capture_source, v_package, p_source_app_label, p_exact_event_key,
      p_logical_fingerprint, v_merchant, p_transaction_type, p_amount_cents,
      v_currency, p_transaction_date, coalesce(p_notification_posted_at, v_now),
      p_currency_evidence_raw, p_currency_evidence_type, p_currency_is_ambiguous
    );
    if v_result ->> 'status' in ('claimed', 'duplicate') then
      update public.wallet_capture_events
      set requires_active_claim = true,
          cross_source_match_eligible = case when v_result ->> 'status' = 'claimed'
            then v_eligible else cross_source_match_eligible end
      where id = (v_result ->> 'claimId')::uuid;
    end if;
    return v_result;
  end if;

  insert into public.wallet_capture_events (
    user_id, scope_key, household_id, is_portfolio, account_id, capture_source,
    source_package, source_app_label, exact_event_key, logical_fingerprint,
    merchant_key, transaction_type, amount_cents, currency, transaction_date,
    notification_posted_at, currency_evidence_raw, currency_evidence_type,
    currency_is_ambiguous, cross_source_match_eligible, requires_active_claim, status
  ) values (
    p_user_id, p_scope_key, p_household_id, p_is_portfolio, p_account_id, p_capture_source,
    v_package, p_source_app_label, p_exact_event_key, p_logical_fingerprint,
    v_merchant, p_transaction_type, p_amount_cents, v_currency, p_transaction_date,
    coalesce(p_notification_posted_at, v_now), p_currency_evidence_raw, p_currency_evidence_type,
    coalesce(p_currency_is_ambiguous, false), v_eligible, true, 'processing'
  ) returning id into v_claim_id;
  return jsonb_build_object('status', 'claimed', 'claimId', v_claim_id);
end;
$$;

revoke all on function public.claim_wallet_capture_event_v3(uuid,text,uuid,boolean,uuid,text,text,text,text,text,text,text,integer,text,date,timestamptz,text,text,boolean,boolean) from public, anon, authenticated;
grant execute on function public.claim_wallet_capture_event_v3(uuid,text,uuid,boolean,uuid,text,text,text,text,text,text,text,integer,text,date,timestamptz,text,text,boolean,boolean) to service_role;
