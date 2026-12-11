-- READ-ONLY. Where database time goes, for the functions the mobile app
-- reads transactions through. Needs the pg_stat_statements extension, which
-- Supabase enables by default; the first query reports whether it is there.
begin;
set transaction read only;

select exists (
  select 1 from pg_extension where extname = 'pg_stat_statements'
) as pg_stat_statements_installed;

select
  left(regexp_replace(statements.query, '\s+', ' ', 'g'), 110) as statement,
  statements.calls,
  round(statements.total_exec_time::numeric / 1000, 1) as total_seconds,
  round(statements.mean_exec_time::numeric, 1) as mean_ms,
  round(statements.max_exec_time::numeric, 1) as max_ms,
  statements.rows
from extensions.pg_stat_statements statements
where statements.query ~* '(get_mobile_delta_v|get_mobile_transfer_delta|get_user_analytics|get_user_transactions_(page|summary)|get_dashboard_|get_home_mom|get_pockets_month|list_recurring_occurrences|get_mobile_sync_)'
order by statements.total_exec_time desc
limit 40;

rollback;
