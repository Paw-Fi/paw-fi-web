-- Maintained schema only: exclude extension internals and managed Auth objects
-- except when they have application triggers. Storage policies and buckets are
-- included because the migration baseline represents their application contract.
with relations as (
  select c.oid, n.nspname as schema, c.relname as name, c.relkind as kind,
    c.relrowsecurity as rls, c.relforcerowsecurity as force_rls
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
    and not exists (select from pg_depend d
      where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
), routines as (
  select p.oid, p.proname as name, pg_get_function_identity_arguments(p.oid) as arguments,
    pg_get_function_result(p.oid) as result, p.prokind as kind, p.prosecdef as security_definer,
    has_function_privilege('anon', p.oid, 'execute') as anon_execute,
    has_function_privilege('authenticated', p.oid, 'execute') as authenticated_execute,
    has_function_privilege('service_role', p.oid, 'execute') as service_role_execute
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind in ('f', 'p')
    and not exists (select from pg_depend d
      where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
), constraints as (
  select r.name as relation, c.conname as name, c.contype as kind,
    c.convalidated as validated, pg_get_constraintdef(c.oid) as definition
  from pg_constraint c join relations r on r.oid = c.conrelid
), columns as (
  select r.name as relation, a.attname as name, format_type(a.atttypid, a.atttypmod) as type,
    a.attnotnull as not_null, pg_get_expr(d.adbin, d.adrelid) as default_expression
  from relations r join pg_attribute a on a.attrelid = r.oid
  left join pg_attrdef d on d.adrelid = r.oid and d.adnum = a.attnum
  where a.attnum > 0 and not a.attisdropped
), triggers as (
  select n.nspname as schema, c.relname as relation, t.tgname as name,
    t.tgenabled as enabled, r.name as routine
  from pg_trigger t join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
  join routines r on r.oid = t.tgfoid
  where not t.tgisinternal
), policies as (
  select schemaname as schema, tablename as relation, policyname as name,
    permissive, roles, cmd, qual, with_check
  from pg_policies where schemaname = 'public' or (schemaname = 'storage' and tablename = 'objects')
), unique_indexes as (
  select r.name as relation, c.relname as name, pg_get_indexdef(c.oid) as definition
  from pg_index i join relations r on r.oid = i.indrelid
  join pg_class c on c.oid = i.indexrelid where i.indisunique
)
select jsonb_build_object(
  'relations', coalesce((select jsonb_agg(to_jsonb(r) - 'oid' order by r.name) from relations r), '[]'::jsonb),
  'columns', coalesce((select jsonb_agg(c order by c.relation, c.name) from columns c), '[]'::jsonb),
  'routines', coalesce((select jsonb_agg(to_jsonb(r) - 'oid' order by r.name, r.arguments) from routines r), '[]'::jsonb),
  'constraints', coalesce((select jsonb_agg(c order by c.relation, c.name) from constraints c), '[]'::jsonb),
  'triggers', coalesce((select jsonb_agg(t order by t.schema, t.relation, t.name) from triggers t), '[]'::jsonb),
  'rlsPolicies', coalesce((select jsonb_agg(p order by p.schema, p.relation, p.name) from policies p), '[]'::jsonb),
  'uniqueIndexes', coalesce((select jsonb_agg(i order by i.relation, i.name) from unique_indexes i), '[]'::jsonb),
  'storageBuckets', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'public', public) order by id) from storage.buckets), '[]'::jsonb),
  'realtimePublications', coalesce((select jsonb_agg(t order by pubname, schemaname, tablename)
    from pg_publication_tables t where pubname = 'supabase_realtime'), '[]'::jsonb)
);
