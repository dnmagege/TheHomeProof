-- Additive Stage 1 workflow fields and supporting records.
-- Apply only after the repository's base, hierarchy, invitation, document-sharing,
-- notification, and Storage migrations have been validated in an isolated project.

alter table public.properties
  add column if not exists floor_count integer check (floor_count is null or floor_count >= 0);

alter table public.buildings
  add column if not exists floor_count integer check (floor_count is null or floor_count >= 0),
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references public.profiles(id) on delete set null,
  add column if not exists archive_reason text;

alter table public.rooms
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references public.profiles(id) on delete set null;

create index if not exists idx_rooms_archived
  on public.rooms(property_id, archived_at);

alter table public.payments
  add column if not exists rent_period date,
  add column if not exists idempotency_key uuid,
  add column if not exists rejection_reason text,
  add column if not exists proof_path text;

update public.payments
set rent_period = date_trunc('month', coalesce(payment_date, created_at::date))::date
where rent_period is null;

create index if not exists idx_payments_tenancy_period
  on public.payments(tenancy_id, rent_period, status);

create unique index if not exists uq_payments_idempotency_key
  on public.payments(payer_id, idempotency_key)
  where idempotency_key is not null;

alter table public.payments
  drop constraint if exists payments_status_check;

alter table public.payments
  add constraint payments_status_check
  check (status in ('pending', 'approved', 'rejected', 'cancelled'));

alter table public.documents
  add column if not exists review_status text not null default 'approved',
  add column if not exists review_comment text,
  add column if not exists reviewed_by uuid references public.profiles(id) on delete set null,
  add column if not exists reviewed_at timestamptz,
  add column if not exists replacement_requested_at timestamptz;

alter table public.documents
  drop constraint if exists documents_review_status_check;

alter table public.documents
  add constraint documents_review_status_check
  check (review_status in ('pending_review', 'approved', 'rejected', 'replacement_requested'));

create table if not exists public.document_versions (
  id uuid primary key default uuid_generate_v4(),
  document_id uuid not null references public.documents(id) on delete restrict,
  version_number integer not null check (version_number > 0),
  file_path text not null,
  replaced_by uuid references public.profiles(id) on delete set null,
  replaced_at timestamptz not null default now(),
  unique (document_id, version_number)
);

alter table public.document_versions
  alter column file_path drop not null;

create index if not exists idx_document_versions_document
  on public.document_versions(document_id, version_number desc);

create table if not exists public.tenant_document_requirements (
  id uuid primary key default uuid_generate_v4(),
  landlord_id uuid not null references public.profiles(id) on delete restrict,
  tenancy_id uuid references public.tenancies(id) on delete restrict,
  document_type text not null,
  required boolean not null default true,
  instructions text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_tenant_document_requirements_scope
  on public.tenant_document_requirements(landlord_id, tenancy_id, required);

alter table public.compliance_items
  alter column property_id drop not null,
  add column if not exists building_id uuid references public.buildings(id) on delete set null,
  add column if not exists issue_date date,
  add column if not exists file_path text,
  add column if not exists document_status text not null default 'unverified',
  add column if not exists shared_with_tenant boolean not null default false,
  add column if not exists reviewed_by uuid references public.profiles(id) on delete set null,
  add column if not exists reviewed_at timestamptz;
alter table public.compliance_items
  add column if not exists uploaded_by uuid references public.profiles(id) on delete set null,
  add column if not exists tenancy_id uuid references public.tenancies(id) on delete set null;

alter table public.compliance_items
  drop constraint if exists compliance_items_exact_scope;

alter table public.compliance_items
  add constraint compliance_items_exact_scope
  check (property_id is not null or building_id is not null);

alter table public.compliance_items
  drop constraint if exists compliance_items_document_status_check;

alter table public.compliance_items
  add constraint compliance_items_document_status_check
  check (document_status in ('unverified', 'verified_by_landlord', 'replacement_requested'));

create table if not exists public.maintenance_updates (
  id uuid primary key default uuid_generate_v4(),
  maintenance_request_id uuid not null references public.maintenance_requests(id) on delete restrict,
  author_id uuid references public.profiles(id) on delete set null,
  message text not null,
  status text,
  created_at timestamptz not null default now()
);

create index if not exists idx_maintenance_updates_request
  on public.maintenance_updates(maintenance_request_id, created_at);

alter table public.document_versions enable row level security;
alter table public.tenant_document_requirements enable row level security;
alter table public.maintenance_updates enable row level security;

drop policy if exists document_versions_read_scoped on public.document_versions;
create policy document_versions_read_scoped on public.document_versions
for select to authenticated
using (
  exists (
    select 1
    from public.documents d
    where d.id = document_versions.document_id
      and (
        d.user_id = (select auth.uid())
        or exists (
          select 1 from public.properties p
          where p.id = d.property_id and p.landlord_id = (select auth.uid())
        )
        or exists (
          select 1 from public.tenancies t
          where t.id = d.tenancy_id and t.landlord_id = (select auth.uid())
        )
        or (
          d.shared_with_tenant
          and d.review_status = 'approved'
          and exists (
            select 1
            from public.tenancy_occupants o
            join public.tenancies t on t.id = o.tenancy_id
            where o.user_id = (select auth.uid())
              and t.status = 'active'
              and (t.end_date is null or t.end_date >= current_date)
              and (
                t.id = d.tenancy_id
                or (d.tenancy_id is null and t.property_id = d.property_id)
                or (d.tenancy_id is null and t.scope = 'building' and t.building_id = d.building_id)
              )
          )
        )
      )
  )
);

drop policy if exists tenant_document_requirements_read_scoped on public.tenant_document_requirements;
create policy tenant_document_requirements_read_scoped on public.tenant_document_requirements
for select to authenticated
using (
  landlord_id = (select auth.uid())
  or (
    tenancy_id is not null
    and exists (
      select 1
      from public.tenancy_occupants o
      join public.tenancies t on t.id = o.tenancy_id
      where o.tenancy_id = tenant_document_requirements.tenancy_id
        and o.user_id = (select auth.uid())
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
    )
  )
);

drop policy if exists maintenance_updates_read_scoped on public.maintenance_updates;
create policy maintenance_updates_read_scoped on public.maintenance_updates
for select to authenticated
using (
  exists (
    select 1
    from public.maintenance_requests r
    where r.id = maintenance_updates.maintenance_request_id
      and (
        exists (
          select 1 from public.properties p
          where p.id = r.property_id and p.landlord_id = (select auth.uid())
        )
        or exists (
          select 1
          from public.tenancy_occupants o
          join public.tenancies t on t.id = o.tenancy_id
          where t.id = r.tenancy_id
            and o.user_id = (select auth.uid())
            and t.status = 'active'
            and (t.end_date is null or t.end_date >= current_date)
        )
      )
  )
);

revoke insert, update, delete on public.document_versions,
  public.tenant_document_requirements, public.maintenance_updates
  from authenticated;

grant select, insert, update, delete on public.document_versions,
  public.tenant_document_requirements, public.maintenance_updates
  to service_role;
