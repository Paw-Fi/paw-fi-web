-- Reading wallets as a user looks up the user's Spaces once.
--
-- The rule asked for the Spaces' wallets of all people whether the reader is a
-- member. To answer it, the database went through every membership there is and
-- checked for each one whether the reader may see it: 6,900 blocks and 48 ms, and
-- twice where the wallets are counted as well (240 ms on average for the
-- wallets at every AI entry). Now the reader's own memberships are read first,
-- by index, and compared as a list: 440 blocks, 2.4 ms.
--
-- An array and not "in (select ...)": with "in", the order by id made the
-- database walk all 11,000 wallets through their key (11,000 blocks).
--
-- The same wallets are visible: own ones outside of Spaces, and those of every
-- Space the reader is a member of. tests/wallet-read-rule-postgres.test.mjs
-- compares both rules for everybody. The rules for writing stay as they are.
--
-- Rollback: alter the policy back to its definition in 20261205000000.

begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter policy "Accounts readable by scope" on public.accounts
  using (
    (household_id is null and user_id = (select auth.uid()))
    or (
      household_id is not null
      and household_id = any (array(
        select member.household_id
        from public.household_members member
        where member.user_id = (select auth.uid())
      ))
    )
  );

commit;
