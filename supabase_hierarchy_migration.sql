-- TheHomeProof hierarchical property architecture
-- Additive migration only. Review and execute manually in Supabase SQL Editor.
-- Preserves existing profiles, properties, tenancies, evidence, and accounts.

create extension if not exists "pgcrypto";

create table if not exists public.buildings (
  id uuid primary key default gen_random_uuid(),
  landlord_id uuid not null references public.profiles(id) on delete cascade,
  name text not null,
  building_type text,
  address_line1 text not null,
  address_line2 text,
  city text,
  postcode text,
  country text default 'GB',
  description text,
  photo_urls jsonb not null default '[]'::jsonb,
  shared_facilities jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_buildings_landlord on public.buildings(landlord_id);

create table if not exists public.building_managers (
  building_id uuid not null references public.buildings(id) on delete cascade,
  profile_id uuid not null references public.profiles(id) on delete cascade,
  role text not null default 'manager' check (role in ('manager', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (building_id, profile_id)
);

alter table public.properties add column if not exists building_id uuid references public.buildings(id) on delete set null;
alter table public.properties add column if not exists unit_name text;
alter table public.properties add column if not exists property_type text;
alter table public.properties add column if not exists bedrooms integer check (bedrooms is null or bedrooms >= 0);
alter table public.properties add column if not exists bathrooms integer check (bathrooms is null or bathrooms >= 0);
alter table public.properties add column if not exists description text;
alter table public.properties add column if not exists area_sqm numeric check (area_sqm is null or area_sqm >= 0);
alter table public.properties add column if not exists management_mode text not null default 'standalone' check (management_mode in ('standalone', 'building_unit'));
alter table public.properties add column if not exists updated_at timestamptz not null default now();
create index if not exists idx_properties_building on public.properties(building_id);

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references public.properties(id) on delete cascade,
  name text not null,
  room_type text,
  description text,
  dimensions text,
  furnishing text,
  rent_amount numeric check (rent_amount is null or rent_amount >= 0),
  status text not null default 'available' check (status in ('available', 'occupied', 'reserved', 'unavailable')),
  photo_urls jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_rooms_property on public.rooms(property_id);
create index if not exists idx_rooms_status on public.rooms(property_id, status);

create table if not exists public.communal_areas (
  id uuid primary key default gen_random_uuid(),
  building_id uuid references public.buildings(id) on delete cascade,
  property_id uuid references public.properties(id) on delete cascade,
  name text not null,
  area_type text,
  description text,
  photo_urls jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint communal_area_exact_scope check (
    (building_id is not null and property_id is null)
    or (building_id is null and property_id is not null)
  )
);
create index if not exists idx_communal_building on public.communal_areas(building_id);
create index if not exists idx_communal_property on public.communal_areas(property_id);

alter table public.tenancies add column if not exists scope text not null default 'whole_property' check (scope in ('whole_property', 'room'));
alter table public.tenancies add column if not exists tenancy_type text not null default 'fixed' check (tenancy_type in ('fixed', 'periodic', 'short_hold', 'other'));
alter table public.tenancies add column if not exists status text not null default 'active' check (status in ('draft', 'active', 'ended', 'cancelled'));
alter table public.tenancies add column if not exists updated_at timestamptz not null default now();
create index if not exists idx_tenancies_property_status on public.tenancies(property_id, status);

create table if not exists public.tenancy_room_assignments (
  id uuid primary key default gen_random_uuid(),
  tenancy_id uuid not null references public.tenancies(id) on delete cascade,
  room_id uuid not null references public.rooms(id) on delete cascade,
  assigned_at timestamptz not null default now(),
  ended_at timestamptz,
  rent_amount numeric check (rent_amount is null or rent_amount >= 0),
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint assignment_dates_valid check (ended_at is null or ended_at >= assigned_at)
);
create index if not exists idx_room_assignments_room on public.tenancy_room_assignments(room_id);
create index if not exists idx_room_assignments_tenancy on public.tenancy_room_assignments(tenancy_id);
create unique index if not exists uq_active_room_assignment
  on public.tenancy_room_assignments(room_id)
  where ended_at is null;

-- Ensure every room assignment belongs to the tenancy property.
create or replace function public.validate_tenancy_room_assignment()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  tenancy_property_id uuid;
  room_property_id uuid;
begin
  select property_id into tenancy_property_id from public.tenancies where id = new.tenancy_id;
  select property_id into room_property_id from public.rooms where id = new.room_id;
  if tenancy_property_id is null or room_property_id is null then
    raise exception 'Invalid tenancy or room';
  end if;
  if tenancy_property_id <> room_property_id then
    raise exception 'Room and tenancy must belong to the same property';
  end if;
  return new;
end;
$$;

drop trigger if exists validate_tenancy_room_assignment on public.tenancy_room_assignments;
create trigger validate_tenancy_room_assignment
before insert or update of tenancy_id, room_id
on public.tenancy_room_assignments
for each row execute function public.validate_tenancy_room_assignment();

alter table public.tenancy_occupants add column if not exists permissions jsonb not null default '{}'::jsonb;
alter table public.tenancy_occupants add column if not exists updated_at timestamptz not null default now();

-- Add nullable evidence scopes. Existing records remain unchanged.
alter table public.inventories add column if not exists building_id uuid references public.buildings(id) on delete set null;
alter table public.inventories add column if not exists room_id uuid references public.rooms(id) on delete set null;
alter table public.inventories add column if not exists communal_area_id uuid references public.communal_areas(id) on delete set null;

alter table public.inspections add column if not exists building_id uuid references public.buildings(id) on delete set null;
alter table public.inspections add column if not exists room_id uuid references public.rooms(id) on delete set null;
alter table public.inspections add column if not exists communal_area_id uuid references public.communal_areas(id) on delete set null;

alter table public.documents add column if not exists building_id uuid references public.buildings(id) on delete set null;
alter table public.documents add column if not exists room_id uuid references public.rooms(id) on delete set null;
alter table public.documents add column if not exists communal_area_id uuid references public.communal_areas(id) on delete set null;

alter table public.maintenance_requests add column if not exists building_id uuid references public.buildings(id) on delete set null;
alter table public.maintenance_requests add column if not exists room_id uuid references public.rooms(id) on delete set null;
alter table public.maintenance_requests add column if not exists communal_area_id uuid references public.communal_areas(id) on delete set null;

alter table public.issues add column if not exists building_id uuid references public.buildings(id) on delete set null;
alter table public.issues add column if not exists room_id uuid references public.rooms(id) on delete set null;
alter table public.issues add column if not exists communal_area_id uuid references public.communal_areas(id) on delete set null;

alter table public.messages add column if not exists maintenance_request_id uuid references public.maintenance_requests(id) on delete set null;

-- Preserve existing property links. Existing room-free tenancies remain whole-property tenancies.
update public.tenancies
set scope = 'whole_property'
where scope is distinct from 'room';

update public.properties
set management_mode = 'building_unit'
where building_id is not null and management_mode = 'standalone';

create index if not exists idx_inventories_scope on public.inventories(property_id, room_id, communal_area_id);
create index if not exists idx_inspections_scope on public.inspections(property_id, room_id, communal_area_id);
create index if not exists idx_documents_scope on public.documents(property_id, room_id, communal_area_id);
create index if not exists idx_maintenance_scope on public.maintenance_requests(property_id, room_id, communal_area_id);
create index if not exists idx_issues_scope on public.issues(property_id, room_id, communal_area_id);
