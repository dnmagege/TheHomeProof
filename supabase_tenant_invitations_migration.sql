-- HomeProof tenant invitation and occupant migration
-- Run once in Supabase SQL Editor. It preserves existing tenancy rows.

create table if not exists public.tenancy_occupants (
  id uuid primary key default uuid_generate_v4(),
  tenancy_id uuid not null references public.tenancies(id) on delete cascade,
  user_id uuid references public.profiles(id) on delete set null,
  first_name text not null,
  last_name text not null,
  email text not null,
  is_lead boolean not null default false,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  unique (tenancy_id, email)
);

create index if not exists idx_tenancy_occupants_tenancy on public.tenancy_occupants(tenancy_id);
create index if not exists idx_tenancy_occupants_user on public.tenancy_occupants(user_id);
create index if not exists idx_tenancy_occupants_email on public.tenancy_occupants(lower(email));

create table if not exists public.tenancy_invitations (
  id uuid primary key default uuid_generate_v4(),
  tenancy_id uuid not null references public.tenancies(id) on delete cascade,
  occupant_id uuid not null references public.tenancy_occupants(id) on delete cascade,
  email text not null,
  token_hash text not null unique,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'expired', 'revoked')),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  revoked_at timestamptz,
  sent_at timestamptz,
  created_by uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create index if not exists idx_tenancy_invitations_tenancy on public.tenancy_invitations(tenancy_id);
create index if not exists idx_tenancy_invitations_email on public.tenancy_invitations(lower(email));
create index if not exists idx_tenancy_invitations_status on public.tenancy_invitations(status, expires_at);

-- Backfill occupants from existing single-tenant rows.
insert into public.tenancy_occupants (tenancy_id, user_id, first_name, last_name, email, is_lead)
select
  t.id,
  t.tenant_id,
  coalesce(p.name, split_part(coalesce(t.tenant_email, ''), '@', 1), 'Tenant'),
  '',
  lower(t.tenant_email),
  true
from public.tenancies t
left join public.profiles p on p.id = t.tenant_id
where t.tenant_email is not null
  and lower(t.tenant_email) <> ''
  and not exists (
    select 1 from public.tenancy_occupants o
    where o.tenancy_id = t.id and lower(o.email) = lower(t.tenant_email)
  );

alter table public.tenancy_occupants enable row level security;
alter table public.tenancy_invitations enable row level security;

-- Landlords manage occupants and invitations for their properties.
drop policy if exists "landlords_manage_occupants" on public.tenancy_occupants;
create policy "landlords_manage_occupants" on public.tenancy_occupants
for all to authenticated
using (exists (
  select 1 from public.tenancies t
  where t.id = tenancy_id and t.landlord_id = auth.uid()
))
with check (exists (
  select 1 from public.tenancies t
  where t.id = tenancy_id and t.landlord_id = auth.uid()
));

drop policy if exists "tenants_read_own_occupant" on public.tenancy_occupants;
create policy "tenants_read_own_occupant" on public.tenancy_occupants
for select to authenticated
using (user_id = auth.uid());

-- Invitations are not visible directly to authenticated users. The API validates and accepts them.
drop policy if exists "landlords_manage_invitations" on public.tenancy_invitations;
create policy "landlords_manage_invitations" on public.tenancy_invitations
for all to authenticated
using (created_by = auth.uid())
with check (created_by = auth.uid());

-- Prevent direct role mutation. Server signup uses the service role and explicit profile creation.
drop policy if exists "users_update_own_profile" on public.profiles;
create policy "users_update_own_profile" on public.profiles
for update to authenticated
using (id = auth.uid())
with check (
  id = auth.uid()
  and role = (select p.role from public.profiles p where p.id = auth.uid())
);

-- Core property and tenancy policies.
drop policy if exists "landlords_manage_properties" on public.properties;
create policy "landlords_manage_properties" on public.properties
for all to authenticated
using (landlord_id = auth.uid())
with check (landlord_id = auth.uid());

drop policy if exists "tenants_read_linked_properties" on public.properties;
create policy "tenants_read_linked_properties" on public.properties
for select to authenticated
using (exists (
  select 1 from public.tenancy_occupants o
  where o.user_id = auth.uid()
  and o.tenancy_id in (select id from public.tenancies where property_id = properties.id)
));

drop policy if exists "landlords_manage_tenancies" on public.tenancies;
create policy "landlords_manage_tenancies" on public.tenancies
for all to authenticated
using (landlord_id = auth.uid())
with check (landlord_id = auth.uid());

drop policy if exists "tenants_read_linked_tenancies" on public.tenancies;
create policy "tenants_read_linked_tenancies" on public.tenancies
for select to authenticated
using (exists (
  select 1 from public.tenancy_occupants o
  where o.tenancy_id = tenancies.id and o.user_id = auth.uid()
));

-- Restrict document and core evidence access to owners or linked tenants.
drop policy if exists "landlords_manage_documents" on public.documents;
create policy "landlords_manage_documents" on public.documents
for all to authenticated
using (user_id = auth.uid() or exists (
  select 1 from public.properties p where p.id = property_id and p.landlord_id = auth.uid()
))
with check (user_id = auth.uid() or exists (
  select 1 from public.properties p where p.id = property_id and p.landlord_id = auth.uid()
));

drop policy if exists "tenants_read_linked_documents" on public.documents;
create policy "tenants_read_linked_documents" on public.documents
for select to authenticated
using (exists (
  select 1 from public.tenancy_occupants o
  join public.tenancies t on t.id = o.tenancy_id
  where o.user_id = auth.uid() and t.property_id = documents.property_id
));
