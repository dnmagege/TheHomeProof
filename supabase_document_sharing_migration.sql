-- Additive tenant document sharing controls.
-- Existing documents remain private unless explicitly shared.

alter table public.documents
  add column if not exists shared_with_tenant boolean not null default false,
  add column if not exists shared_at timestamptz,
  add column if not exists shared_by uuid references public.profiles(id) on delete set null;

create index if not exists idx_documents_tenant_share
  on public.documents(property_id, tenancy_id, shared_with_tenant);
