-- Additive Stage 2 agreement and application requirements support.
-- Apply only in an isolated test project after Stage 1 migrations validate.

alter table public.contracts
  add column if not exists status text not null default 'draft',
  add column if not exists version integer not null default 1,
  add column if not exists draft_text text,
  add column if not exists issued_at timestamptz,
  add column if not exists issued_by uuid references public.profiles(id) on delete set null,
  add column if not exists tenant_reviewed_at timestamptz,
  add column if not exists tenant_signed_at timestamptz,
  add column if not exists tenant_signature_name text,
  add column if not exists tenant_signature_consent boolean not null default false,
  add column if not exists landlord_countersigned_at timestamptz,
  add column if not exists landlord_signature_name text,
  add column if not exists landlord_signature_consent boolean not null default false,
  add column if not exists signed_file_path text,
  add column if not exists updated_at timestamptz not null default now();

alter table public.contracts
  drop constraint if exists contracts_status_check;

alter table public.contracts
  add constraint contracts_status_check
  check (status in ('draft', 'landlord_review', 'issued', 'tenant_signed', 'countersigned', 'superseded', 'cancelled'));

create table if not exists public.contract_versions (
  id uuid primary key default uuid_generate_v4(),
  contract_id uuid not null references public.contracts(id) on delete restrict,
  version integer not null check (version > 0),
  draft_text text,
  raw_text text,
  ai_summary_json jsonb,
  file_path text,
  changed_by uuid references public.profiles(id) on delete set null,
  change_reason text,
  created_at timestamptz not null default now(),
  unique (contract_id, version)
);

create table if not exists public.contract_audit_events (
  id uuid primary key default uuid_generate_v4(),
  contract_id uuid not null references public.contracts(id) on delete restrict,
  actor_id uuid references public.profiles(id) on delete set null,
  event_type text not null,
  event_data jsonb not null default '{}'::jsonb,
  ip_address text,
  user_agent text,
  created_at timestamptz not null default now()
);

alter table public.applications
  add column if not exists document_requirements jsonb not null default '[]'::jsonb,
  add column if not exists submitted_documents jsonb not null default '[]'::jsonb,
  add column if not exists rejection_reason text;

create index if not exists idx_contract_versions_contract
  on public.contract_versions(contract_id, version desc);

create index if not exists idx_contract_audit_contract
  on public.contract_audit_events(contract_id, created_at);

alter table public.contract_versions enable row level security;
alter table public.contract_audit_events enable row level security;

drop policy if exists contract_versions_read_scoped on public.contract_versions;
create policy contract_versions_read_scoped on public.contract_versions
for select to authenticated
using (
  exists (
    select 1
    from public.contracts c
    join public.tenancies t on t.id = c.tenancy_id
    where c.id = contract_versions.contract_id
      and (
        t.landlord_id = (select auth.uid())
        or (
          t.status = 'active'
          and (t.end_date is null or t.end_date >= current_date)
          and exists (
            select 1 from public.tenancy_occupants o
            where o.tenancy_id = t.id
              and o.user_id = (select auth.uid())
          )
        )
      )
  )
);

drop policy if exists contract_audit_read_scoped on public.contract_audit_events;
create policy contract_audit_read_scoped on public.contract_audit_events
for select to authenticated
using (
  exists (
    select 1
    from public.contracts c
    join public.tenancies t on t.id = c.tenancy_id
    where c.id = contract_audit_events.contract_id
      and (
        t.landlord_id = (select auth.uid())
        or (
          t.status = 'active'
          and (t.end_date is null or t.end_date >= current_date)
          and exists (
            select 1 from public.tenancy_occupants o
            where o.tenancy_id = t.id
              and o.user_id = (select auth.uid())
          )
        )
      )
  )
);

revoke insert, update, delete on public.contract_versions, public.contract_audit_events
  from authenticated;

grant select, insert, update, delete on public.contract_versions, public.contract_audit_events
  to service_role;
