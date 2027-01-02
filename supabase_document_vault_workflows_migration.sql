alter table public.documents
  add column if not exists updated_at timestamptz not null default now();

alter table public.document_versions
  add column if not exists original_filename text,
  add column if not exists mime_type text,
  add column if not exists file_size_bytes bigint,
  add column if not exists name text,
  add column if not exists description text,
  add column if not exists document_type text,
  add column if not exists review_status text,
  add column if not exists review_comment text;

create or replace function public.validate_document_share_relationship()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  document_row public.documents%rowtype;
  tenancy_row public.tenancies%rowtype;
  eligible boolean;
begin
  select * into document_row from public.documents where id = new.document_id;
  select * into tenancy_row from public.tenancies where id = new.tenancy_id;
  if document_row.id is null or tenancy_row.id is null then
    raise exception 'Document and tenancy must exist';
  end if;
  if document_row.tenancy_id is not null and document_row.tenancy_id <> tenancy_row.id then
    raise exception 'Document is associated with a different tenancy';
  end if;
  if document_row.property_id is not null
     and tenancy_row.property_id is distinct from document_row.property_id
     and not exists (
       select 1 from public.properties p
       where p.id = document_row.property_id
         and p.building_id is not null
         and p.building_id = tenancy_row.building_id
     ) then
    raise exception 'Document property is not compatible with this tenancy';
  end if;
  if document_row.room_id is not null and not exists (
    select 1 from public.tenancy_room_assignments a
    where a.tenancy_id = tenancy_row.id and a.room_id = document_row.room_id
  ) then
    raise exception 'Document room is not associated with this tenancy';
  end if;
  if document_row.communal_area_id is not null and not exists (
    select 1 from public.communal_areas c
    where c.id = document_row.communal_area_id
      and (
        (c.property_id is not null and c.property_id = tenancy_row.property_id)
        or (c.building_id is not null and c.building_id = tenancy_row.building_id)
      )
  ) then
    raise exception 'Document communal area is not associated with this tenancy';
  end if;
  if new.recipient_role = 'landlord' then
    eligible := new.recipient_id = tenancy_row.landlord_id
      and new.shared_by = document_row.user_id
      and exists (
        select 1 from public.tenancy_occupants o
        where o.tenancy_id = tenancy_row.id and o.user_id = document_row.user_id
      );
  else
    eligible := new.shared_by = tenancy_row.landlord_id
      and exists (
        select 1 from public.tenancy_occupants o
        where o.tenancy_id = tenancy_row.id and o.user_id = new.recipient_id
      )
      and document_row.user_id = tenancy_row.landlord_id;
  end if;
  if not eligible then
    raise exception 'Recipient is not eligible for this document and tenancy';
  end if;
  return new;
end;
$$;

create or replace function public.record_document_review(
  target_document_id uuid,
  actor_user_id uuid,
  new_review_status text,
  new_review_comment text
)
returns public.documents
language plpgsql
security definer
set search_path = public
as $$
declare
  document_row public.documents%rowtype;
  timestamp_now timestamptz := now();
  cleaned_comment text := nullif(btrim(new_review_comment), '');
begin
  if new_review_status not in ('pending_review', 'approved', 'rejected', 'replacement_requested') then
    raise exception 'Invalid document review status';
  end if;
  if new_review_status in ('rejected', 'replacement_requested') and cleaned_comment is null then
    raise exception 'A review comment is required for this decision';
  end if;

  select * into document_row
  from public.documents
  where id = target_document_id
  for update;
  if document_row.id is null or document_row.archived_at is not null then
    raise exception 'Document not found';
  end if;
  if not exists (
    select 1
    from public.document_shares s
    join public.tenancies t on t.id = s.tenancy_id
    where s.document_id = target_document_id
      and s.recipient_id = actor_user_id
      and s.recipient_role = 'landlord'
      and s.revoked_at is null
      and t.landlord_id = actor_user_id
  ) then
    raise exception 'Reviewer is not an eligible recipient';
  end if;

  insert into public.document_review_history (
    document_id, version_number, review_status, review_comment, reviewer_id, reviewed_at
  ) values (
    document_row.id, greatest(coalesce(document_row.version, 1), 1),
    new_review_status, cleaned_comment, actor_user_id, timestamp_now
  );
  update public.documents
  set review_status = new_review_status,
      review_comment = cleaned_comment,
      reviewed_by = actor_user_id,
      reviewed_at = timestamp_now,
      replacement_requested_at = case
        when new_review_status = 'replacement_requested' then timestamp_now
        else null
      end
  where id = document_row.id
  returning * into document_row;

  insert into public.document_audit_events(document_id, actor_id, event_type, event_data, created_at)
  values (
    document_row.id, actor_user_id, 'reviewed',
    jsonb_build_object(
      'version', document_row.version,
      'status', new_review_status,
      'comment', cleaned_comment
    ),
    timestamp_now
  );
  return document_row;
end;
$$;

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
    original_filename, mime_type, file_size_bytes, name, description,
    document_type, review_status, review_comment
  ) values (
    document_row.id, old_version, document_row.file_path, actor_user_id, timestamp_now,
    document_row.original_filename, document_row.mime_type, document_row.file_size_bytes,
    document_row.name, document_row.description, document_row.document_type,
    document_row.review_status, document_row.review_comment
  );

  update public.documents
  set file_path = replacement_path,
      file_url = null,
      original_filename = replacement_filename,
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

revoke all on function public.record_document_review(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.replace_document_version(uuid, uuid, text, text, text, bigint) from public, anon, authenticated;
grant execute on function public.record_document_review(uuid, uuid, text, text) to service_role;
grant execute on function public.replace_document_version(uuid, uuid, text, text, text, bigint) to service_role;
