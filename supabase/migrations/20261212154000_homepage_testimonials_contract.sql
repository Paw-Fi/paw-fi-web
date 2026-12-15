-- PROPOSAL ONLY. Restore the catalog read by the public marketing pages.
-- Existing databases that already have a compatible table reconcile the ledger
-- after verifying the schema and published-read permissions.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.homepage_testimonials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  quote text NOT NULL,
  avatar_url text,
  rating integer,
  display_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_homepage_testimonials_display_order
  ON public.homepage_testimonials (display_order);

CREATE TRIGGER update_homepage_testimonials_updated_at
  BEFORE UPDATE ON public.homepage_testimonials
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE public.homepage_testimonials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.homepage_testimonials FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.homepage_testimonials TO anon, authenticated;
GRANT ALL ON TABLE public.homepage_testimonials TO service_role;

CREATE POLICY "Allow public read access to homepage testimonials"
  ON public.homepage_testimonials FOR SELECT TO anon, authenticated USING (is_active);
CREATE POLICY "Allow service role full access to homepage testimonials"
  ON public.homepage_testimonials TO service_role USING (true);
COMMIT;
