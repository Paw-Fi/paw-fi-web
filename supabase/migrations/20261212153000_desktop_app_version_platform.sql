-- PROPOSAL ONLY. Extend the mobile version-config contract to Desktop.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.app_version_config
    WHERE platform NOT IN ('ios', 'android', 'desktop')
  ) THEN
    RAISE EXCEPTION 'Existing non-client version configuration needs separate review';
  END IF;
END;
$preflight$;

ALTER TABLE public.app_version_config
  DROP CONSTRAINT app_version_config_platform_check,
  ADD CONSTRAINT app_version_config_platform_check
    CHECK (platform IN ('ios', 'android', 'desktop'));
COMMIT;
