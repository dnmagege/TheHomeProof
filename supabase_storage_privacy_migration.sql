update storage.buckets
set public = false
where id in (
  'contracts',
  'documents',
  'inspections',
  'issues',
  'maintenance',
  'property_photos',
  'property-evidence',
  'property-photos',
  'receipts'
);

drop policy if exists auth_read_contracts on storage.objects;
drop policy if exists auth_read_documents on storage.objects;
drop policy if exists auth_read_inspections on storage.objects;
drop policy if exists auth_read_maintenance on storage.objects;
drop policy if exists auth_read_property_photos on storage.objects;
drop policy if exists auth_read_receipts on storage.objects;
drop policy if exists auth_upload_contracts on storage.objects;
drop policy if exists auth_upload_documents on storage.objects;
drop policy if exists auth_upload_inspections on storage.objects;
drop policy if exists auth_upload_maintenance on storage.objects;
drop policy if exists auth_upload_property_photos on storage.objects;
drop policy if exists auth_upload_receipts on storage.objects;
drop policy if exists public_read_property_photos on storage.objects;

create policy private_documents_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'documents'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

create policy private_inspections_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'inspections'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

create policy private_issues_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'issues'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

create policy private_maintenance_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'maintenance'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

create policy private_property_photos_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'property-photos'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);
