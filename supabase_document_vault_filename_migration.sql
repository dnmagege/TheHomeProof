alter table public.documents
  add column if not exists stored_filename text;

alter table public.document_versions
  add column if not exists stored_filename text;

update public.documents
set stored_filename = nullif(regexp_replace(file_path, '^.*/', ''), '')
where stored_filename is null and file_path is not null;

create or replace function public.replace_document_version(
  target_document_id uuid,
  actor_user_id uuid,
  replacement_path text,
  replacement_filename text,
  replacement_mime_type text,
  replacement_size bigint
)
returns public.documents
language plpgsql
security definer
set search_path = public
as $$
declare
  document_row public.documents%rowtype;
  old_version integer;
  timestamp_now timestamptz := now();
  replacement_stored_filename text := nullif(regexp_replace(replacement_path, '^.*/', ''), '');
begin
  if replacement_path is null
     or split_part(replacement_path, '/', 1) <> actor_user_id::text
     or position('..' in replacement_path) > 0 then
    raise exception 'Replacement file path is invalid';
  end if;
  if replacement_size <= 0 or replacement_size > 20971520 then
    raise exception 'Replacement file size is invalid';
  end if;

  select * into document_row
  from public.documents
  where id = target_document_id
  for update;
  if document_row.id is null or document_row.archived_at is not null
     or coalesce(document_row.owner_id, document_row.user_id) <> actor_user_id then
    raise exception 'Document owner is not authorized to replace this document';
  end if;

  old_version := greatest(coalesce(document_row.version, 1), 1);
  insert into public.document_versions (
    document_id, version_number, file_path, replaced_by, replaced_at,
    original_filename, stored_filename, mime_type, file_size_bytes, name, description,
    document_type, review_status, review_comment
  ) values (
    document_row.id, old_version, document_row.file_path, actor_user_id, timestamp_now,
    document_row.original_filename, document_row.stored_filename, document_row.mime_type,
    document_row.file_size_bytes, document_row.name, document_row.description,
    document_row.document_type, document_row.review_status, document_row.review_comment
  );

  update public.documents
  set file_path = replacement_path,
      file_url = null,
      original_filename = replacement_filename,
      stored_filename = replacement_stored_filename,
      mime_type = replacement_mime_type,
      file_size_bytes = replacement_size,
      version = old_version + 1,
      review_status = case
        when uploader_role = 'tenant' then 'pending_review'
        else review_status
      end,
      review_comment = case
        when uploader_role = 'tenant' then null
        else review_comment
      end,
      reviewed_by = case when uploader_role = 'tenant' then null else reviewed_by end,
      reviewed_at = case when uploader_role = 'tenant' then null else reviewed_at end,
      replacement_requested_at = null,
      updated_at = timestamp_now
  where id = document_row.id
  returning * into document_row;

  insert into public.document_audit_events(document_id, actor_id, event_type, event_data, created_at)
  values (
    document_row.id, actor_user_id, 'replaced',
    jsonb_build_object('previous_version', old_version, 'current_version', document_row.version),
    timestamp_now
  );
  return document_row;
end;
$$;

revoke all on function public.replace_document_version(uuid, uuid, text, text, text, bigint) from public, anon, authenticated;
grant execute on function public.replace_document_version(uuid, uuid, text, text, text, bigint) to service_role;
