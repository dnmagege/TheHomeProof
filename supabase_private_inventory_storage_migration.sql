-- Store new AI inventory photos in a private bucket scoped to their uploader.
-- Apply only after reviewing the live storage configuration.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'property-evidence',
  'property-evidence',
  false,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists property_evidence_owner_read on storage.objects;
create policy property_evidence_owner_read
on storage.objects
for select
to authenticated
using (
  bucket_id = 'property-evidence'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists property_evidence_owner_upload on storage.objects;
create policy property_evidence_owner_upload
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'property-evidence'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);
