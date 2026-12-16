-- An import request key identifies one row of one user's import request
-- (the client sends its own trace id; save-transactions-batch looks keys up
-- per user: .eq("user_id", ...).in("import_request_key", ...)).
-- idx_expenses_import_request_key made the key unique across ALL users, so a
-- second user who sent the same trace id and row index lost the row with a raw
-- "duplicate key value violates unique constraint" error, and a user who could
-- guess another user's trace id could make that user's import fail.
-- Uniqueness is only meaningful per user.
--
-- Previous: create unique index idx_expenses_import_request_key
--             on public.expenses (import_request_key) where import_request_key is not null;
-- New:      create unique index idx_expenses_user_import_request_key
--             on public.expenses (user_id, import_request_key) where import_request_key is not null;
--
-- No row is changed and this cannot fail on existing data: every set of rows
-- that is unique on import_request_key is also unique on
-- (user_id, import_request_key), and rows without a user are never equal in a
-- unique index. No reader needs a lookup by key alone (every query also filters
-- user_id; the file-import worker reads its row receipts by job), and nothing
-- uses ON CONFLICT on this key, so the old index is simply replaced.
--
-- Locking: CREATE UNIQUE INDEX (not CONCURRENTLY, which a migration
-- transaction cannot run) takes a SHARE lock on public.expenses while it scans
-- the table, so writes wait for that scan; DROP INDEX is instant.

create unique index if not exists idx_expenses_user_import_request_key
  on public.expenses (user_id, import_request_key)
  where import_request_key is not null;

drop index if exists public.idx_expenses_import_request_key;
