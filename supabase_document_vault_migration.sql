-- Sprint 5: extend the existing documents system without removing historical rows.
alter table public.documents
  add column if not exists owner_id uuid references public.profiles(id) on delete set null,
  add column if not exists uploader_role text,
  add column if not exists original_filename text,
  add column if not exists mime_type text,
  add column if not exists file_size_bytes bigint,
  add column if not exists version integer not null default 1,
  add column if not exists request_id uuid,
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references public.profiles(id) on delete set null;

update public.documents
set owner_id = user_id
where owner_id is null and user_id is not null;

update public.documents d
set uploader_role = p.role
from public.profiles p
where d.user_id = p.id and d.uploader_role is null;

update public.documents d
set original_filename = nullif(regexp_replace(d.file_path, '^.*/', ''), '')
where d.original_filename is null and d.file_path is not null;

update public.documents d
set mime_type = nullif(o.metadata->>'mimetype', ''),
    file_size_bytes = nullif(o.metadata->>'size', '')::bigint
from storage.objects o
where o.bucket_id = 'documents'
  and o.name = d.file_path
  and (d.mime_type is null or d.file_size_bytes is null);

update public.documents d
set version = coalesce(v.max_version, 0) + 1
from (
  select document_id, max(version_number) as max_version
  from public.document_versions
  group by document_id
) v
where d.id = v.document_id;

create unique index if not exists documents_user_request_id_unique
  on public.documents(user_id, request_id)
  where request_id is not null;
create index if not exists documents_owner_created_idx
  on public.documents(owner_id, created_at desc);
create index if not exists documents_tenancy_created_idx
  on public.documents(tenancy_id, created_at desc);
create index if not exists document_versions_document_version_idx
  on public.document_versions(document_id, version_number desc);

create table if not exists public.document_shares (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete restrict,
  tenancy_id uuid not null references public.tenancies(id) on delete restrict,
  recipient_id uuid not null references public.profiles(id) on delete restrict,
  recipient_role text not null check (recipient_role in ('landlord', 'tenant')),
  shared_by uuid not null references public.profiles(id) on delete restrict,
  shared_at timestamptz not null default now(),
  revoked_by uuid references public.profiles(id) on delete set null,
  revoked_at timestamptz,
  revoke_reason text,
  created_at timestamptz not null default now()
);

create unique index if not exists document_shares_one_active_recipient
  on public.document_shares(document_id, tenancy_id, recipient_id)
  where revoked_at is null;
create index if not exists document_shares_recipient_active_idx
  on public.document_shares(recipient_id, tenancy_id)
  where revoked_at is null;
create index if not exists document_shares_document_idx
  on public.document_shares(document_id, created_at desc);

create table if not exists public.document_review_history (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete restrict,
  version_number integer not null check (version_number > 0),
  review_status text not null check (review_status in ('pending_review', 'approved', 'rejected', 'replacement_requested')),
  review_comment text,
  reviewer_id uuid references public.profiles(id) on delete set null,
  reviewed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists document_review_history_document_idx
  on public.document_review_history(document_id, reviewed_at desc);

create table if not exists public.document_audit_events (
  id uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents(id) on delete restrict,
  actor_id uuid references public.profiles(id) on delete set null,
  event_type text not null check (event_type in ('created', 'submitted', 'shared', 'unshared', 'reviewed', 'replaced', 'updated', 'archived')),
  event_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists document_audit_events_document_idx
  on public.document_audit_events(document_id, created_at desc);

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
  if new.recipient_role = 'landlord' then
    eligible := new.recipient_id = tenancy_row.landlord_id
      and exists (
        select 1 from public.tenancy_occupants o
        where o.tenancy_id = tenancy_row.id and o.user_id = document_row.user_id
      );
  else
    eligible := exists (
      select 1 from public.tenancy_occupants o
      where o.tenancy_id = tenancy_row.id and o.user_id = new.recipient_id
    ) and document_row.user_id = tenancy_row.landlord_id;
  end if;
  if not eligible then
    raise exception 'Recipient is not eligible for this document and tenancy';
  end if;
  return new;
end;
$$;

drop trigger if exists document_shares_validate_relationship on public.document_shares;
create trigger document_shares_validate_relationship
before insert or update of document_id, tenancy_id, recipient_id, recipient_role
on public.document_shares
for each row execute function public.validate_document_share_relationship();

insert into public.document_shares (
  document_id, tenancy_id, recipient_id, recipient_role, shared_by, shared_at
)
select d.id, t.id, o.user_id, 'tenant', coalesce(d.shared_by, d.user_id), coalesce(d.shared_at, d.created_at, now())
from public.documents d
join public.tenancies t on (
  (d.tenancy_id is not null and t.id = d.tenancy_id)
  or (
    d.tenancy_id is null
    and d.property_id is not null
    and (
      t.property_id = d.property_id
      or exists (
        select 1 from public.properties p
        where p.id = d.property_id and p.building_id is not null
          and p.building_id = t.building_id
      )
    )
  )
)
join public.tenancy_occupants o on o.tenancy_id = t.id and o.user_id is not null
where d.shared_with_tenant = true
  and d.review_status = 'approved'
  and d.user_id = t.landlord_id
  and not exists (
    select 1 from public.document_shares s
    where s.document_id = d.id and s.tenancy_id = t.id
      and s.recipient_id = o.user_id and s.revoked_at is null
  );

insert into public.document_review_history (
  document_id, version_number, review_status, review_comment, reviewer_id, reviewed_at
)
select d.id, d.version, d.review_status, d.review_comment, d.reviewed_by, d.reviewed_at
from public.documents d
where d.reviewed_at is not null
  and not exists (
    select 1 from public.document_review_history h
    where h.document_id = d.id and h.reviewed_at = d.reviewed_at
  );

insert into public.document_audit_events(document_id, actor_id, event_type, event_data, created_at)
select d.id, d.user_id, 'created', jsonb_build_object('legacy_record', true), coalesce(d.created_at, now())
from public.documents d
where not exists (
  select 1 from public.document_audit_events e
  where e.document_id = d.id and e.event_type = 'created'
);

create or replace function public.user_can_access_document(target_document_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.documents d
    where d.id = target_document_id
      and (
        coalesce(d.owner_id, d.user_id) = (select auth.uid())
        or exists (
          select 1 from public.document_shares s
          where s.document_id = d.id
            and s.recipient_id = (select auth.uid())
            and s.revoked_at is null
        )
      )
  );
$$;

revoke all on function public.user_can_access_document(uuid) from public, anon;
grant execute on function public.user_can_access_document(uuid) to authenticated, service_role;
revoke all on function public.validate_document_share_relationship() from public, anon, authenticated;

alter table public.documents enable row level security;
alter table public.document_versions enable row level security;
alter table public.document_shares enable row level security;
alter table public.document_review_history enable row level security;
alter table public.document_audit_events enable row level security;

drop policy if exists documents_select_scoped on public.documents;
drop policy if exists documents_insert_scoped on public.documents;
drop policy if exists documents_update_landlord on public.documents;
drop policy if exists documents_delete_owner_or_landlord on public.documents;
drop policy if exists documents_vault_select on public.documents;
create policy documents_vault_select on public.documents
for select to authenticated
using (public.user_can_access_document(id));

drop policy if exists document_versions_read_scoped on public.document_versions;
drop policy if exists document_versions_vault_select on public.document_versions;
create policy document_versions_vault_select on public.document_versions
for select to authenticated
using (public.user_can_access_document(document_id));

drop policy if exists document_shares_vault_select on public.document_shares;
create policy document_shares_vault_select on public.document_shares
for select to authenticated
using (
  shared_by = (select auth.uid())
  or recipient_id = (select auth.uid())
  or exists (
    select 1 from public.documents d
    where d.id = document_shares.document_id
      and coalesce(d.owner_id, d.user_id) = (select auth.uid())
  )
);

drop policy if exists document_review_history_vault_select on public.document_review_history;
create policy document_review_history_vault_select on public.document_review_history
for select to authenticated
using (public.user_can_access_document(document_id));

drop policy if exists document_audit_events_vault_select on public.document_audit_events;
create policy document_audit_events_vault_select on public.document_audit_events
for select to authenticated
using (public.user_can_access_document(document_id));

revoke all on public.documents, public.document_versions,
  public.document_shares, public.document_review_history, public.document_audit_events
  from anon, authenticated;
grant select on public.documents, public.document_versions,
  public.document_shares, public.document_review_history, public.document_audit_events
  to authenticated;
grant all on public.documents, public.document_versions,
  public.document_shares, public.document_review_history, public.document_audit_events
  to service_role;

update storage.buckets
set public = false,
    file_size_limit = 20971520,
    allowed_mime_types = array[
      'application/pdf',
      'image/jpeg',
      'image/png',
      'image/webp',
      'text/plain'
    ]
where id = 'documents';
