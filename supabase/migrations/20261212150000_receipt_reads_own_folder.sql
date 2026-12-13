-- Receipt images: the storage API lists and reads only the caller's own
-- receipts.
--
-- "Authenticated users can view all receipts" (20251107) let any signed-in
-- user list every user's receipt paths in the expense-receipts bucket, and
-- read the files. The apps show a receipt through the public URL stored on its
-- transaction (the bucket is public), so a Space member still sees the
-- receipt of every transaction they may see; only listing and API reads of
-- other users' folders end. Desktop's export reads receipts through the same
-- public URLs from its next release; until then its export of another
-- member's receipt fails, as a whole export with a "could not be downloaded"
-- message.
--
-- Uploads (receipts/{user id}/...) and deletes of one's own receipts are
-- unchanged. Applying the migration again changes nothing.
begin;

drop policy if exists "Authenticated users can view all receipts" on storage.objects;
drop policy if exists "Users can view their own receipts" on storage.objects;
create policy "Users can view their own receipts"
on storage.objects for select
to authenticated
using (
  bucket_id = 'expense-receipts' and
  (storage.foldername(name))[1] = 'receipts' and
  (storage.foldername(name))[2] = (select auth.uid())::text
);

commit;
