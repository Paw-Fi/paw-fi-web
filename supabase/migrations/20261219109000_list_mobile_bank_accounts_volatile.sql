-- list_mobile_bank_accounts() was declared STABLE in the production baseline,
-- but its first statement calls mark_mobile_plaid_financial_feature_used(),
-- which UPDATEs bank_connections. PostgREST runs STABLE functions in a
-- read-only transaction, so every signed-in call failed with
-- 25006 "cannot execute UPDATE in a read-only transaction" (HTTP 405). Mobile
-- (bank_accounts_provider.dart) and Desktop (wallets-api.ts) both call it.
-- Its sibling list_mobile_bank_connections() is already VOLATILE.
--
-- Volatility only: body, signature, owner, grants and data are unchanged.
-- Rollback: alter function public.list_mobile_bank_accounts() stable;

alter function public.list_mobile_bank_accounts() volatile;
