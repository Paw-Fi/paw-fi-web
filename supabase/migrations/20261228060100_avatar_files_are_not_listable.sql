-- Nobody lists other people's files in the avatar bucket (release audit L-2;
-- owner decision 2026-12-24).
--
-- "Users can view all avatars" let anyone, also without signing in, list
-- every object of the avatars bucket through the storage API. The object
-- names are {user id}/avatar.jpg, so the list showed the id of every user
-- with a picture. The policy is replaced by one for the caller's own folder,
-- like the upload, update and delete policies beside it.
--
-- What stays as it is:
-- - A picture is shown through the public link stored on its profile (the
--   bucket is public), which needs no policy. Other members' pictures in a
--   Space and the links in emails keep working. Every stored avatar link is
--   such a public link (checked on Production and Dev).
-- - Replacing one's own picture (the apps upload with upsert, which reads the
--   object first) and deleting it: the new policy covers the own folder.
-- - Receipts: the expense-receipts bucket has been listed and read only by
--   its owner since 20261212150000, and shown through the public link.
--
-- No file, link or bucket setting is changed. Applying the migration again
-- changes nothing. Rollback: drop the new policy and re-create
-- "Users can view all avatars" for select using (bucket_id = 'avatars').
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

drop policy if exists "Users can view all avatars" on storage.objects;
drop policy if exists "Users can view their own avatar" on storage.objects;
create policy "Users can view their own avatar"
on storage.objects for select
using (
  bucket_id = 'avatars' and
  (auth.uid())::text = (storage.foldername(name))[1]
);

commit;
