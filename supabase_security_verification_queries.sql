-- Read-only Supabase RLS, trigger, and storage verification queries.
-- Run while authenticated as each test role where the Supabase SQL editor/session supports auth.uid().

-- 1. RLS enabled for the audit tables
select c.relname as table_name, c.relrowsecurity
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relname in ('buildings','properties','rooms','communal_areas','tenancies','tenancy_occupants','tenancy_invitations','tenancy_room_assignments','payments','maintenance_requests','inspections','documents','notifications')
order by c.relname;

-- 2. Complete policy catalogue
select schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
from pg_policies
where schemaname = 'public'
  and tablename in ('buildings','properties','rooms','communal_areas','tenancies','tenancy_occupants','tenancy_invitations','tenancy_room_assignments','payments','maintenance_requests','inspections','documents','notifications')
order by tablename, policyname;

-- 3. Storage buckets
select id, name, public, file_size_limit, allowed_mime_types
from storage.buckets
order by name;

-- 4. Storage object policies
select policyname, permissive, roles, cmd, qual, with_check
from pg_policies
where schemaname = 'storage'
  and tablename = 'objects'
order by policyname;

-- 5. Triggers affecting tenancy and room synchronization
select event_object_table, trigger_name, event_manipulation, action_timing
from information_schema.triggers
where event_object_schema = 'public'
  and event_object_table in ('tenancies','tenancy_room_assignments','rooms')
order by event_object_table, trigger_name, event_manipulation;

-- 6. Cross-landlord sample: properties and children
select p.id property_id, p.landlord_id,
       (select count(*) from public.buildings b where b.landlord_id <> p.landlord_id and b.id = p.building_id) foreign_building_count,
       (select count(*) from public.rooms r where r.property_id = p.id) rooms_count,
       (select count(*) from public.tenancies t where t.property_id = p.id and t.landlord_id <> p.landlord_id) foreign_tenancy_count
from public.properties p
order by p.landlord_id, p.id;

-- 7. Tenant occupant relationship integrity
select o.id occupant_id, o.tenancy_id, o.user_id, o.email,
       t.property_id, t.landlord_id, t.tenant_id
from public.tenancy_occupants o
join public.tenancies t on t.id = o.tenancy_id
where o.user_id is not null
order by o.user_id, o.tenancy_id;

-- 8. Invitation relationship integrity
select i.id, i.email, i.status, i.expires_at, i.created_by,
       i.tenancy_id, i.occupant_id,
       o.tenancy_id as occupant_tenancy_id,
       t.property_id,
       t.landlord_id
from public.tenancy_invitations i
join public.tenancy_occupants o on o.id = i.occupant_id
join public.tenancies t on t.id = i.tenancy_id
where i.occupant_id <> o.id
   or i.tenancy_id <> o.tenancy_id
   or t.landlord_id <> i.created_by;
