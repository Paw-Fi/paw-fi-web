-- A member's personal budget is theirs alone.
--
-- 20250122_add_personal_budgets made shared_budgets type-aware: household
-- budgets for the Space's members (managed by owners and admins), personal
-- budgets for their owner. 20251021_households_joint_accounts then added four
-- permissive policies keyed only on the Space. Personal budgets carry their
-- Space (20261004120000_scope_shared_budget_uniqueness), so every member could
-- read the other members' personal budgets, and owners and admins could
-- change or delete them. Dropping those four leaves the type-aware rules,
-- which allow every write the apps make.
--
-- Applying the migration again changes nothing.
begin;

drop policy if exists "Members can view shared budgets" on public.shared_budgets;
drop policy if exists "Owners and admins can create budgets" on public.shared_budgets;
drop policy if exists "Owners and admins can update budgets" on public.shared_budgets;
drop policy if exists "Owners and admins can delete budgets" on public.shared_budgets;

commit;
