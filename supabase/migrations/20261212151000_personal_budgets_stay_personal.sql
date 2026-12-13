-- A member's personal budget is theirs alone.
--
-- 20250122_add_personal_budgets made shared_budgets type-aware: household
-- budgets for the Space's members (managed by owners and admins), personal
-- budgets for their owner. 20251021_households_joint_accounts then added four
-- permissive policies keyed only on the Space. Personal budgets carry their
-- Space (20261004120000_scope_shared_budget_uniqueness), so every member could
-- read the other members' personal budgets, and owners and admins could
-- change or delete them. Those four are dropped. The type-aware rules are
-- recreated here exactly as 20250122 wrote them, so the result does not depend
-- on whether that older file ran in full on this database; they allow every
-- write the apps make.
--
-- Applying the migration again changes nothing.
begin;

drop policy if exists "Members can view shared budgets" on public.shared_budgets;
drop policy if exists "Owners and admins can create budgets" on public.shared_budgets;
drop policy if exists "Owners and admins can update budgets" on public.shared_budgets;
drop policy if exists "Owners and admins can delete budgets" on public.shared_budgets;

-- The type-aware rules (20250122_add_personal_budgets), recreated.
DROP POLICY IF EXISTS "Users can view budgets for their households and personal budgets" ON public.shared_budgets;
DROP POLICY IF EXISTS "Owners/admins can create household budgets and users can create personal budgets" ON public.shared_budgets;
DROP POLICY IF EXISTS "Owners/admins can update household budgets and users can update their personal budgets" ON public.shared_budgets;
DROP POLICY IF EXISTS "Owners/admins can delete household budgets and users can delete their personal budgets" ON public.shared_budgets;

DROP POLICY IF EXISTS "Users can view budgets for their households" ON public.shared_budgets;

-- New policy: Users can view household budgets OR their own personal budgets
CREATE POLICY "Users can view budgets for their households and personal budgets"
  ON public.shared_budgets
  FOR SELECT
  USING (
    -- Household budgets: user must be a member
    (budget_type = 'household' AND EXISTS (
      SELECT 1 FROM public.household_members
      WHERE household_members.household_id = shared_budgets.household_id
        AND household_members.user_id = auth.uid()
    ))
    OR
    -- Personal budgets: user must be the owner
    (budget_type = 'personal' AND user_id = auth.uid())
  );

-- Update INSERT policy
DROP POLICY IF EXISTS "Owners/admins can create budgets" ON public.shared_budgets;

CREATE POLICY "Owners/admins can create household budgets and users can create personal budgets"
  ON public.shared_budgets
  FOR INSERT
  WITH CHECK (
    -- Household budgets: user must be owner/admin
    (budget_type = 'household' AND EXISTS (
      SELECT 1 FROM public.household_members
      WHERE household_members.household_id = shared_budgets.household_id
        AND household_members.user_id = auth.uid()
        AND household_members.role IN ('owner', 'admin')
    ))
    OR
    -- Personal budgets: user must be creating for themselves
    (budget_type = 'personal' AND user_id = auth.uid())
  );

-- Update UPDATE policy
DROP POLICY IF EXISTS "Owners/admins can update budgets" ON public.shared_budgets;

CREATE POLICY "Owners/admins can update household budgets and users can update their personal budgets"
  ON public.shared_budgets
  FOR UPDATE
  USING (
    (budget_type = 'household' AND EXISTS (
      SELECT 1 FROM public.household_members
      WHERE household_members.household_id = shared_budgets.household_id
        AND household_members.user_id = auth.uid()
        AND household_members.role IN ('owner', 'admin')
    ))
    OR
    (budget_type = 'personal' AND user_id = auth.uid())
  );

-- Update DELETE policy
DROP POLICY IF EXISTS "Owners/admins can delete budgets" ON public.shared_budgets;

CREATE POLICY "Owners/admins can delete household budgets and users can delete their personal budgets"
  ON public.shared_budgets
  FOR DELETE
  USING (
    (budget_type = 'household' AND EXISTS (
      SELECT 1 FROM public.household_members
      WHERE household_members.household_id = shared_budgets.household_id
        AND household_members.user_id = auth.uid()
        AND household_members.role IN ('owner', 'admin')
    ))
    OR
    (budget_type = 'personal' AND user_id = auth.uid())
  );

commit;
