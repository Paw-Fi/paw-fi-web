-- Bank connection logos never showed on mobile: plaid-exchange-public-token and
-- plaid-item-control store the institution logo as metadata.institution_logo_url
-- (a public storage URL), mobile reads institution_logo_url, but
-- sanitize_bank_connection_metadata, which list_mobile_bank_connections uses to
-- strip everything else from the metadata, did not pass that key through.
--
-- The definition below is the one from
-- 20260517120000_bank_table_safe_mobile_access.sql (the latest) with
-- institution_logo_url added. It passes only a string that starts with
-- https://, so nothing else stored under that key reaches the app. The revoke
-- is restated unchanged.
--
-- Rollback: re-run the sanitize_bank_connection_metadata definition and its
-- revoke from 20260517120000_bank_table_safe_mobile_access.sql.

create or replace function public.sanitize_bank_connection_metadata(
  p_metadata jsonb
)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_catalog
as $$
  select jsonb_strip_nulls(
    jsonb_build_object(
      'institution_id', p_metadata -> 'institution_id',
      'institution_name', p_metadata -> 'institution_name',
      'institution_logo', p_metadata -> 'institution_logo',
      'institution_logo_url', case
        when jsonb_typeof(p_metadata -> 'institution_logo_url') = 'string'
          and starts_with(p_metadata ->> 'institution_logo_url', 'https://')
        then p_metadata -> 'institution_logo_url'
      end,
      'plaid_sync_status', p_metadata -> 'plaid_sync_status'
    )
  );
$$;

revoke all on function public.sanitize_bank_connection_metadata(jsonb) from public, anon, authenticated;
