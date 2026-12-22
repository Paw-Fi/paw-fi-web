-- A saved scenario could be moved into any Space. ai_history_insert lets an
-- author write only into their own scope (no Space, or a Space they belong
-- to), but ai_history_update checked only the author: an author could set
-- household_id of their own row to a Space they are not in, and that Space's
-- members then read it through ai_history_select. Nothing of the Space leaked
-- to the author; the author could plant text in a stranger's Space.
--
-- The update policy now checks the new row exactly as the insert policy
-- does. No app updates these rows (Mobile inserts and deletes; Desktop
-- inserts with ON CONFLICT DO NOTHING and deletes), so no app behaviour
-- changes. Select, insert and delete are unchanged: insert already checks
-- membership, delete removes only the author's own row, and select shows a
-- Space's rows only to its members.

drop policy if exists ai_history_update on public.ai_scenario_history;
create policy ai_history_update on public.ai_scenario_history
  for update
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and (household_id is null or public.is_member_of_household(household_id))
  );
