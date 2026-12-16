-- Pockets keep counting spending that the category catalogue now files under
-- other keys.
--
-- The catalogue of 7b8117d2 (supabase/functions/shared/default-categories.ts,
-- ai-category-policy.ts, category-colors.ts) files new spending under keys a
-- Pocket may not link: narrower successors of a former broad key, and the
-- projected key of a former detailed key. A Pocket that links only the former
-- key keeps counting its earlier rows but would silently stop counting new
-- spending. Owner decision: add the new key to every Pocket that links the
-- former key, except a new key that a Pocket of the same Pocket month already
-- links. Nothing is removed. Expenses, explicit Pocket selections, membership
-- policies and decisions are never written.
--
-- Mapping 1, former broad key -> narrower successors (evidence: the former
-- AI_CATEGORY_CONSOLIDATION_GUIDANCE in b6147aa1 ai-category-policy.ts and the
-- retired labels in default-categories.ts):
--   taxes and fees      -> taxes, fees & charges
--   gifts and donations -> gifts, charity
--   dining out          -> coffee & snacks
--   travel              -> flights, hotels
--   utilities           -> internet & phone
--   shopping            -> clothing & shoes, electronics & tech
--   healthcare          -> pharmacy
--   entertainment       -> hobbies
--   transportation      -> parking & tolls
-- (furniture & appliances has no single former broad parent, household or
-- shopping; it is added only from the detailed key furniture, Mapping 2.)
--
-- Mapping 2, former detailed key -> its key in PLAID_CATEGORY_PROJECTION
-- (category-colors.ts), only where the new key is a rename of the detailed
-- key or the merge of a pair of detailed keys:
--   fuel / gas -> fuel gas                    car repairs -> car maintenance
--   parking, tolls -> parking & tolls         fitness & gym -> fitness
--   internet, phone bill -> internet & phone  loan payments -> debt payments
--   coffee & tea, snacks -> coffee & snacks   interest income -> investment income
--   furniture -> furniture & appliances
-- Every other projection entry maps a detailed key onto a broader key. Added
-- to a narrow Pocket, the broad key would make it count all spending of that
-- kind (a Dentist Pocket would count all healthcare), so these are excluded:
--   bank fees, post & delivery, government services -> fees & charges
--   games & apps, music & streaming, concerts & events, movies & shows
--     -> entertainment
--   bars & drinks, takeout & delivery, restaurants, food & drinks -> dining out
--   books & study materials, miscellaneous -> shopping
--   appliances -> electronics & tech
--   work supplies, professional services -> business expenses
--   pet supplies, vet visits -> pets          sports & exercise -> fitness
--   home repairs, home security, home services -> home maintenance
--   dental care, eye care, medical care -> healthcare
--   beauty & cosmetics, laundry / dry cleaning -> personal care
--   childcare -> kids                         courses & classes -> education
--   storage -> household                      car rental -> travel
--   bike / scooter, public transport, taxi & ride apps -> transportation
--   heating & gas, trash & recycling, water, electricity -> utilities
--
-- Every new key is derived from the links as they were before this
-- migration, in one step; a key added here is never itself read as a former
-- key, on a first run or on any rerun.
--
-- One new key never starts counting the same new spending in two Pockets
-- that did not already share it. Per Pocket month and new key K:
--   * K is never added when any Pocket of that month already links it;
--   * a detailed projection beats a broad split: if a Pocket would receive K
--     from a Mapping 2 key, no Pocket receives K from a Mapping 1 key
--     (coffee & tea -> coffee & snacks wins over dining out -> coffee &
--     snacks; the detailed key is the user's narrower choice);
--   * K is then added only when one former key is shared by every Pocket
--     that would receive it: a single Pocket, or Pockets that already share
--     that key and so already count the same spending (two Pockets that both
--     link dining out both receive coffee & snacks). Pockets that would
--     receive K from different former keys (parking in one, tolls in
--     another) receive nothing; that spending stays unassigned and visible
--     to the user, as when no Pocket links a key.
--
-- Scope. Category links belong to monthly Pocket rows (budget_envelopes of one
-- budgets row), and a missing month is continued from the latest saved month.
-- Per Pocket month chain (personal user or shared Space, currency) this
-- changes only the rows that configure the present and the future:
--   * every month after the current UTC calendar month (saved ahead or
--     continued);
--   * the latest month at or before the current UTC calendar month: the
--     current month when it exists, otherwise the month that continuation
--     copies into it (for most such chains an already closed month);
--   * when the chain has a current-month row, also the previous month's row
--     if that is still the current financial cycle of the user or of a Space
--     member (start day after today; one day of margin for time zones).
-- All earlier months, and Pockets deleted from these months, stay unchanged.
-- Keys are compared after lower(trim()), as the Pocket calculation does; a
-- custom category with a new key's name is the same key. Every rule above is
-- decided on the state before this migration.
--
-- Revisions. Each changed Pocket month gets one revision increment (clients
-- refetch on a newer revision; an older queued save gets REVISION_CONFLICT and
-- rebases, as after any other device's edit). The per-row trigger bump for
-- that month is suppressed and replaced by the single bump, as in
-- pocket_copy_period_v1. A continued month that was untouched
-- (continued_revision = revision) stays untouched, so a later edit of the
-- current month still propagates into it.
--
-- Locks. Run in the deploy quiet window. RowExclusiveLock on
-- envelope_category_links, pocket_month_revisions and budgets (no reader or
-- writer is blocked); held until commit: the revision row of each month with
-- candidates, the inserted link rows, a continued budgets row and KEY SHARE
-- on the Pockets that receive a link. Months are changed in (scope, currency,
-- month) order. Per month the revision row is locked first, so a concurrent
-- Pocket save (which locks its Pocket rows, then the revision row) waits for
-- this commit instead of deadlocking with it. There is no per-month advisory
-- lock (thousands in one transaction could exhaust the lock table). A Pocket
-- that a concurrent writer is deleting is locked against key share and is
-- skipped (SKIP LOCKED), and one deleted before the insert no longer joins,
-- so a concurrent deletion never aborts the migration. At Production size
-- (budgets ~16k, budget_envelopes ~36k, envelope_category_links ~164k,
-- household_members ~2k, one scan of each) this is expected to take a few
-- seconds; a Pocket save for a changed month waits until the commit.
--
-- Rollback (removes exactly the links inserted here; a link the user has since
-- saved again, and links later copied into newly continued months, carry
-- other ids and stay; the revision triggers bump the affected months):
--   begin;
--   delete from public.envelope_category_links l
--   where l.id = md5('pocket-successor-category-link:' || l.envelope_id::text
--     || ':' || l.category)::uuid;
--   commit;
begin;
set local lock_timeout = '5s';
set local statement_timeout = '120s';

do $$
declare
  v_as_of date := date_trunc('month', timezone('UTC', now()))::date;
  v_today date := timezone('UTC', now())::date;
  v_previous_write_scope text := current_setting('moneko.pocket_write_scope', true);
  v_month record;
  v_inserted integer;
  v_previous_revision bigint;
  v_revision bigint;
  v_links integer := 0;
  v_months integer := 0;
begin
  create temporary table pocket_successor_link_candidates on commit drop as
  with broad(old_key, new_key) as (
    values
      -- Mapping 1: former broad keys.
      ('taxes and fees', 'taxes'),
      ('taxes and fees', 'fees & charges'),
      ('gifts and donations', 'gifts'),
      ('gifts and donations', 'charity'),
      ('dining out', 'coffee & snacks'),
      ('travel', 'flights'),
      ('travel', 'hotels'),
      ('utilities', 'internet & phone'),
      ('shopping', 'clothing & shoes'),
      ('shopping', 'electronics & tech'),
      ('healthcare', 'pharmacy'),
      ('entertainment', 'hobbies'),
      ('transportation', 'parking & tolls')
  ),
  projection(old_key, new_key) as (
    values
      -- Mapping 2: renames and pair merges from PLAID_CATEGORY_PROJECTION.
      ('fuel / gas', 'fuel gas'),
      ('parking', 'parking & tolls'),
      ('tolls', 'parking & tolls'),
      ('internet', 'internet & phone'),
      ('phone bill', 'internet & phone'),
      ('coffee & tea', 'coffee & snacks'),
      ('snacks', 'coffee & snacks'),
      ('furniture', 'furniture & appliances'),
      ('car repairs', 'car maintenance'),
      ('fitness & gym', 'fitness'),
      ('loan payments', 'debt payments'),
      ('interest income', 'investment income')
  ),
  successor as (
    select 1 as part, b.old_key, b.new_key from broad b
    union all
    select 2, p.old_key, p.new_key from projection p
  ),
  chain as (
    select b.id as budget_id,
      case when b.household_id is null then 'personal' else 'household' end as scope_kind,
      coalesce(b.household_id, b.user_id) as scope_id,
      upper(b.currency) as currency,
      date_trunc('month', b.period_month)::date as anchor
    from public.budgets b
  ),
  configuring as (
    select c.scope_kind, c.scope_id, c.currency,
      max(c.anchor) filter (where c.anchor <= v_as_of) as anchor
    from chain c
    group by c.scope_kind, c.scope_id, c.currency
  ),
  target as (
    select c.*
    from chain c
    join configuring g
      on g.scope_kind = c.scope_kind and g.scope_id = c.scope_id
      and g.currency = c.currency
    where c.anchor > v_as_of
      or c.anchor = g.anchor
      or (
        g.anchor = v_as_of
        and c.anchor = (v_as_of - interval '1 month')::date
        and exists (
          select 1
          from (
            select c.scope_id as user_id where c.scope_kind = 'personal'
            union all
            select m.user_id from public.household_members m
            where c.scope_kind = 'household' and m.household_id = c.scope_id
          ) reader
          where v_today - 1 < public.financial_cycle_start_for_month(
            v_as_of, public.user_financial_month_start_day(reader.user_id)
          )
        )
      )
  ),
  linked as (
    select t.scope_kind, t.scope_id, t.currency, t.anchor,
      e.id as envelope_id, lower(trim(l.category)) as category,
      l.id = md5('pocket-successor-category-link:' || l.envelope_id::text
        || ':' || l.category)::uuid as added_here
    from target t
    join public.budget_envelopes e on e.budget_id = t.budget_id
    join public.envelope_category_links l on l.envelope_id = e.id
  ),
  offered as (
    select k.scope_kind, k.scope_id, k.currency, k.anchor, k.envelope_id,
      k.category as source_key, s.part, s.new_key
    from linked k
    join successor s on s.old_key = k.category
    -- A link added by this migration counts as linked but is never a former
    -- key itself, so a second run adds nothing and keys never chain.
    where not k.added_here
      and not exists (
        select 1 from linked o
        where o.scope_kind = k.scope_kind and o.scope_id = k.scope_id
          and o.currency = k.currency and o.anchor = k.anchor
          and o.category = s.new_key
      )
  ),
  -- (a) A detailed projection beats a broad split of the same new key.
  preferred as (
    select f.*
    from offered f
    where f.part = 2 or not exists (
      select 1 from offered p
      where p.scope_kind = f.scope_kind and p.scope_id = f.scope_id
        and p.currency = f.currency and p.anchor = f.anchor
        and p.new_key = f.new_key and p.part = 2
    )
  ),
  receivers as (
    select f.scope_kind, f.scope_id, f.currency, f.anchor, f.new_key,
      count(distinct f.envelope_id) as pockets
    from preferred f
    group by f.scope_kind, f.scope_id, f.currency, f.anchor, f.new_key
  ),
  -- (b, c) The new key is added only when one former key is shared by every
  -- receiving Pocket (one Pocket, or Pockets that already share that key).
  agreed as (
    select distinct f.scope_kind, f.scope_id, f.currency, f.anchor, f.new_key
    from preferred f
    join receivers r
      on r.scope_kind = f.scope_kind and r.scope_id = f.scope_id
      and r.currency = f.currency and r.anchor = f.anchor
      and r.new_key = f.new_key
    group by f.scope_kind, f.scope_id, f.currency, f.anchor, f.new_key,
      f.source_key, r.pockets
    having count(distinct f.envelope_id) = r.pockets
  )
  select distinct f.scope_kind, f.scope_id, f.currency, f.anchor,
    f.envelope_id, f.new_key as category
  from preferred f
  join agreed a
    on a.scope_kind = f.scope_kind and a.scope_id = f.scope_id
    and a.currency = f.currency and a.anchor = f.anchor
    and a.new_key = f.new_key;
  create index on pocket_successor_link_candidates (scope_kind, scope_id, currency, anchor);

  for v_month in
    select distinct c.scope_kind, c.scope_id, c.currency, c.anchor
    from pocket_successor_link_candidates c
    order by c.scope_kind, c.scope_id, c.currency, c.anchor
  loop
    perform set_config('moneko.pocket_write_scope',
      v_month.scope_kind || ':' || v_month.scope_id::text || ':' ||
        v_month.currency || ':' || v_month.anchor::text,
      true);

    -- The revision row first: a concurrent Pocket save waits for this commit.
    v_previous_revision := null;
    select r.revision into v_previous_revision
    from public.pocket_month_revisions r
    where r.scope_kind = v_month.scope_kind and r.scope_id = v_month.scope_id
      and r.currency = v_month.currency and r.period_month = v_month.anchor
    for update;

    -- Only Pockets that still exist and that nobody is deleting: KEY SHARE
    -- keeps them until the commit, so the foreign key check cannot fail.
    with live as (
      select e.id
      from public.budget_envelopes e
      where e.id in (
        select c.envelope_id from pocket_successor_link_candidates c
        where c.scope_kind = v_month.scope_kind and c.scope_id = v_month.scope_id
          and c.currency = v_month.currency and c.anchor = v_month.anchor
      )
      for key share skip locked
    )
    insert into public.envelope_category_links (id, envelope_id, category, created_at, updated_at)
    select md5('pocket-successor-category-link:' || c.envelope_id::text || ':' || c.category)::uuid,
      c.envelope_id, c.category, now(), now()
    from pocket_successor_link_candidates c
    join live on live.id = c.envelope_id
    where c.scope_kind = v_month.scope_kind and c.scope_id = v_month.scope_id
      and c.currency = v_month.currency and c.anchor = v_month.anchor
    order by c.envelope_id, c.category
    on conflict do nothing;
    get diagnostics v_inserted = row_count;
    continue when v_inserted = 0;

    insert into public.pocket_month_revisions as r (
      scope_kind, scope_id, currency, period_month, revision, updated_at
    ) values (v_month.scope_kind, v_month.scope_id, v_month.currency, v_month.anchor, 1, now())
    on conflict (scope_kind, scope_id, currency, period_month)
    do update set revision = r.revision + 1, updated_at = excluded.updated_at
    returning r.revision into v_revision;

    update public.budgets b
    set continued_revision = v_revision
    where b.continued_from_budget_id is not null
      and b.continued_revision = v_previous_revision
      and case when b.household_id is null then 'personal' else 'household' end = v_month.scope_kind
      and coalesce(b.household_id, b.user_id) = v_month.scope_id
      and upper(b.currency) = v_month.currency
      and date_trunc('month', b.period_month)::date = v_month.anchor;

    v_links := v_links + v_inserted;
    v_months := v_months + 1;
  end loop;

  perform set_config('moneko.pocket_write_scope', coalesce(v_previous_write_scope, ''), true);
  raise notice 'pocket successor category links: % links added in % Pocket months', v_links, v_months;
end;
$$;

commit;
