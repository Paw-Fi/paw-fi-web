-- Callers of the API no longer write SEO pages through the two SEO report
-- views (release audit L-3).
--
-- high_performing_seo_pages and seo_optimization_opportunities are plain
-- views over seo_pages_data. PostgreSQL lets such views be written, they run
-- with their owner's rights, and anon and authenticated held INSERT, UPDATE,
-- DELETE and TRUNCATE on them. So anyone, also without signing in, could
-- change and delete SEO pages through the views, past the row security of
-- seo_pages_data, which lets them only read.
--
-- anon and authenticated keep SELECT and lose every other right on the two
-- views. Reading them is unchanged; seo_pages_data is public to read anyway.
-- The website reads seo_pages_data itself (sitemap-generator, pseo-manager),
-- not these views. service_role and the owner keep their rights.
--
-- No data is changed. A view that does not exist is skipped. Applying the
-- migration again changes nothing.
-- Rollback: grant insert, update, delete, truncate, references, trigger on
-- both views to anon, authenticated.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

do $$
declare
  v_view text;
begin
  foreach v_view in array array[
    'public.high_performing_seo_pages',
    'public.seo_optimization_opportunities'
  ] loop
    if to_regclass(v_view) is not null then
      execute format(
        'revoke insert, update, delete, truncate, references, trigger on %s from anon, authenticated',
        v_view
      );
    end if;
  end loop;
end
$$;

commit;
