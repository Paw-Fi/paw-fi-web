-- PROPOSAL ONLY. The delete RPC deletes the envelope and relies on cascading
-- cleanup for its allocations and category links. Preserve historical orphans.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.envelope_allocations
  ADD CONSTRAINT envelope_allocations_envelope_id_fkey
  FOREIGN KEY (envelope_id) REFERENCES public.budget_envelopes(id)
  ON DELETE CASCADE NOT VALID;

ALTER TABLE public.envelope_category_links
  ADD CONSTRAINT envelope_category_links_envelope_id_fkey
  FOREIGN KEY (envelope_id) REFERENCES public.budget_envelopes(id)
  ON DELETE CASCADE NOT VALID;
COMMIT;
