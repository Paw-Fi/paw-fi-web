-- Eight public tables had row-level security disabled while anon and
-- authenticated held full table privileges, so anyone with the public anon key
-- could read every user's email and edit or delete these rows through the API.
-- On public.users that included setting is_creator for any account (the
-- creator trigger returns early without a signed-in user), creator_profile,
-- trial dates and financial_data_reset_at. This migration turns RLS on and
-- leaves each table only the access its live clients use.
--
-- public.users client access after this migration (authenticated only):
--   read   own row; any row for creators (creator pages); current co-members
--          of a Space; authors of expenses in a Space the caller belongs to
--          (keeps former members' names on historical rows);
--   write  own row only, and only profile columns. email may change only to
--          the address in the caller's own Auth token (Web/Desktop copy it).
-- The author rule relies on expenses.user_id, which clients can no longer
-- change (guard_client_expense_author_change_v1 below).
-- Edge Functions use the service role and are unaffected. SECURITY DEFINER
-- functions (signup trigger, financial reset, creator analytics) run as the
-- table owner and are unaffected.
-- Guard: tests/local/public-table-access.local.mjs.

-- ---------------------------------------------------------------------------
-- public.users
-- ---------------------------------------------------------------------------

-- expenses.user_id (the author) was client-writable: the Space owner/admin
-- update policy limits household_id but not user_id, so an owner could pin an
-- expense on any account (and, with the author rule below, read that account's
-- profile). Clients never change the author; Edge Functions (service role) and
-- SECURITY DEFINER functions are unaffected. Same pattern as
-- households_guard_member_client_update_v1 (20261216130000).
create or replace function public.guard_client_expense_author_change_v1()
returns trigger
language plpgsql
set search_path to ''
as $$
begin
  -- Not SECURITY DEFINER: current_user is the role that issued the UPDATE.
  if current_user in ('anon', 'authenticated')
     and new.user_id is distinct from old.user_id then
    raise exception 'expense_author_is_immutable'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_client_expense_author_change_v1() from public, anon, authenticated;

drop trigger if exists guard_client_expense_author_change_v1 on public.expenses;
create trigger guard_client_expense_author_change_v1
  before update of user_id on public.expenses
  for each row execute function public.guard_client_expense_author_change_v1();

-- Decides whether the caller may read a user's profile row. SECURITY DEFINER
-- so the policy on public.users can consult public.users (creator flag) and
-- Space membership without recursing into its own policy.
create or replace function public.can_read_user_profile_v1(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path to ''
as $$
  select (select auth.uid()) is not null
    and (
      p_user_id = (select auth.uid())
      or exists (
        select 1 from public.users me
        where me.id = (select auth.uid()) and coalesce(me.is_creator, false)
      )
      or exists (
        select 1
        from public.household_members mine
        join public.household_members theirs on theirs.household_id = mine.household_id
        where mine.user_id = (select auth.uid()) and theirs.user_id = p_user_id
      )
      or exists (
        select 1
        from public.household_members mine
        join public.expenses authored on authored.household_id = mine.household_id
        where mine.user_id = (select auth.uid()) and authored.user_id = p_user_id
      )
    );
$$;

revoke all on function public.can_read_user_profile_v1(uuid) from public, anon;
grant execute on function public.can_read_user_profile_v1(uuid) to authenticated, service_role;

-- Clients copy the Auth email into public.users (Web/Desktop auth contexts).
-- users.email authorizes email-import senders and is unique, so a client may
-- only set it to the address of its own Auth session.
create or replace function public.guard_client_user_email_change()
returns trigger
language plpgsql
set search_path to ''
as $$
begin
  if current_user in ('anon', 'authenticated')
     and new.email is distinct from old.email
     and lower(coalesce(new.email, '')) is distinct from lower(coalesce((select auth.jwt()) ->> 'email', '')) then
    raise exception 'Email can only match the signed-in account'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_client_user_email_change() from public, anon, authenticated;

drop trigger if exists guard_client_user_email_change on public.users;
create trigger guard_client_user_email_change
  before update of email on public.users
  for each row execute function public.guard_client_user_email_change();

alter table public.users enable row level security;

revoke all on table public.users from public, anon, authenticated;
grant select on table public.users to authenticated;
-- Mobile sign-in upserts (onConflict id) and profile edits on every client.
grant insert (id, full_name, avatar_url, avatar_elements, avatar_colors, wallet_address, chain, last_login, updated_at)
  on table public.users to authenticated;
grant update (id, email, full_name, avatar_url, avatar_elements, avatar_colors, wallet_address, chain, last_login, updated_at)
  on table public.users to authenticated;
grant all on table public.users to service_role;

drop policy if exists users_select_visible on public.users;
create policy users_select_visible on public.users
  for select to authenticated
  using (public.can_read_user_profile_v1(id));

drop policy if exists users_insert_own on public.users;
create policy users_insert_own on public.users
  for insert to authenticated
  with check (id = (select auth.uid()));

drop policy if exists users_update_own on public.users;
create policy users_update_own on public.users
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- Mobile, Desktop and analyze-expense read Space members' names through this
-- function with the caller's token. It checks membership itself (42501 for
-- non-members), so it runs as definer to keep returning every member's name.
alter function public.get_household_home_members_v1(uuid) security definer;

-- The unsubscribe link in every email (/unsubscribe?email=...) used to update
-- public.users as anon. It returns nothing, so it cannot reveal whether an
-- address has an account.
create or replace function public.unsubscribe_newsletter_v1(p_email text)
returns void
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
begin
  if v_email = '' or length(v_email) > 320 then
    return;
  end if;
  update public.users
  set unsubscribed_from_newsletter = true
  where lower(email) = v_email
    and unsubscribed_from_newsletter is distinct from true;
end;
$$;

revoke all on function public.unsubscribe_newsletter_v1(text) from public;
grant execute on function public.unsubscribe_newsletter_v1(text) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Legacy learning tables (Web /dashboard/learning reads only; no client writes)
-- ---------------------------------------------------------------------------

alter table public.user_courses enable row level security;
alter table public.user_lessons enable row level security;
alter table public.user_questions enable row level security;
alter table public.user_tutorials enable row level security;

revoke all on table public.user_courses, public.user_lessons, public.user_questions, public.user_tutorials
  from public, anon, authenticated;
grant select on table public.user_courses, public.user_lessons, public.user_questions, public.user_tutorials
  to authenticated;
grant all on table public.user_courses, public.user_lessons, public.user_questions, public.user_tutorials
  to service_role;

drop policy if exists user_courses_select_own on public.user_courses;
create policy user_courses_select_own on public.user_courses
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists user_lessons_select_own on public.user_lessons;
create policy user_lessons_select_own on public.user_lessons
  for select to authenticated
  using (exists (
    select 1 from public.user_courses course
    where course.id = user_lessons.course_id and course.user_id = (select auth.uid())
  ));

drop policy if exists user_questions_select_own on public.user_questions;
create policy user_questions_select_own on public.user_questions
  for select to authenticated
  using (exists (
    select 1
    from public.user_lessons lesson
    join public.user_courses course on course.id = lesson.course_id
    where lesson.id = user_questions.lesson_id and course.user_id = (select auth.uid())
  ));

drop policy if exists user_tutorials_select_own on public.user_tutorials;
create policy user_tutorials_select_own on public.user_tutorials
  for select to authenticated
  using (exists (
    select 1
    from public.user_lessons lesson
    join public.user_courses course on course.id = lesson.course_id
    where lesson.id = user_tutorials.lesson_id and course.user_id = (select auth.uid())
  ));

-- ---------------------------------------------------------------------------
-- Tables with no client access (service role only)
-- ---------------------------------------------------------------------------

alter table public.dashboard_widgets enable row level security;
alter table public.newsletter_subscribers enable row level security;

revoke all on table public.dashboard_widgets, public.newsletter_subscribers
  from public, anon, authenticated;
grant all on table public.dashboard_widgets, public.newsletter_subscribers
  to service_role;

-- Production and the baseline have "waiting-list"; the Dev project does not.
do $$
begin
  if to_regclass('public."waiting-list"') is not null then
    alter table public."waiting-list" enable row level security;
    revoke all on table public."waiting-list" from public, anon, authenticated;
    grant all on table public."waiting-list" to service_role;
  end if;
end;
$$;
