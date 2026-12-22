-- save-wallet created a new wallet for every request it received. Mobile
-- sends a new wallet once directly and keeps it queued in its outbox until the
-- reply arrives, so a lost reply or an overlapping replay created the wallet
-- twice; Desktop held its queued create for review instead of retrying.
--
-- A create may now carry the client's mutation id (`clientMutationId`, as
-- save-expense accepts). save-wallet stores it on the wallet and answers a
-- repeat of the same id with the wallet it already created, instead of a
-- second one. The id is the creating user's: unique per user, like
-- expenses.idempotency_key. Requests without it (every installed client
-- today) behave exactly as before, and existing wallets keep null.

alter table public.accounts add column if not exists client_mutation_id text;

create unique index if not exists accounts_user_client_mutation_id_key
  on public.accounts (user_id, client_mutation_id)
  where client_mutation_id is not null;
