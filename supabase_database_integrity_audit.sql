-- Read-only database integrity audit. No data-changing statements.

-- 1. Tables and RLS state
select n.nspname as schema_name, c.relname as table_name, c.relrowsecurity, c.relforcerowsecurity
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relkind = 'r'
order by c.relname;

-- 2. Primary and foreign keys
select tc.table_name, tc.constraint_name, tc.constraint_type,
       kcu.column_name,
       ccu.table_name as referenced_table,
       ccu.column_name as referenced_column
from information_schema.table_constraints tc
left join information_schema.key_column_usage kcu
  on tc.constraint_name = kcu.constraint_name and tc.table_schema = kcu.table_schema
left join information_schema.constraint_column_usage ccu
  on tc.constraint_name = ccu.constraint_name and tc.table_schema = ccu.table_schema
where tc.table_schema = 'public'
order by tc.table_name, tc.constraint_type, tc.constraint_name;

-- 3. Unique and check constraints
select tc.table_name, tc.constraint_name, tc.constraint_type, pg_get_constraintdef(pc.oid) as definition
from pg_constraint pc
join information_schema.table_constraints tc
  on tc.constraint_name = pc.conname and tc.table_schema = 'public'
join pg_namespace pn on pn.oid = pc.connamespace
where pn.nspname = 'public'
order by tc.table_name, tc.constraint_type, tc.constraint_name;

-- 4. Indexes
select schemaname, tablename, indexname, indexdef
from pg_indexes
where schemaname = 'public'
order by tablename, indexname;

-- 5. Triggers
select event_object_table, trigger_name, event_manipulation, action_timing, action_statement
from information_schema.triggers
where event_object_schema = 'public'
order by event_object_table, trigger_name, event_manipulation;

-- 6. RLS policies
select schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
from pg_policies
where schemaname = 'public'
order by tablename, policyname;

-- 7. Storage buckets and object policies
select id, name, public, file_size_limit, allowed_mime_types
from storage.buckets
order by name;

select schemaname, tablename, policyname, permissive, roles, cmd, qual, with_check
from pg_policies
where schemaname = 'storage' and tablename = 'objects'
order by policyname;

-- 8. Orphaned properties/tenancies/occupants/invitations/assignments
select 'tenancies_without_property' as issue, count(*) as record_count
from public.tenancies t
left join public.properties p on p.id = t.property_id
where t.property_id is not null and p.id is null;

select 'tenancies_without_landlord' as issue, count(*) as record_count
from public.tenancies t
left join public.profiles p on p.id = t.landlord_id
where p.id is null;

select 'occupants_without_tenancy' as issue, count(*) as record_count
from public.tenancy_occupants o
left join public.tenancies t on t.id = o.tenancy_id
where t.id is null;

select 'invitations_without_tenancy' as issue, count(*) as record_count
from public.tenancy_invitations i
left join public.tenancies t on t.id = i.tenancy_id
where t.id is null;

select 'room_assignments_without_tenancy' as issue, count(*) as record_count
from public.tenancy_room_assignments a
left join public.tenancies t on t.id = a.tenancy_id
where t.id is null;

select 'room_assignments_without_room' as issue, count(*) as record_count
from public.tenancy_room_assignments a
left join public.rooms r on r.id = a.room_id
where r.id is null;

-- 9. Invalid room relationships and active conflicts
select a.id, a.tenancy_id, a.room_id,
       t.property_id as tenancy_property_id,
       r.property_id as room_property_id
from public.tenancy_room_assignments a
join public.tenancies t on t.id = a.tenancy_id
join public.rooms r on r.id = a.room_id
where t.property_id is distinct from r.property_id
   or (a.ended_at is null and t.status <> 'active')
   or (a.ended_at is null and t.end_date is not null and t.end_date < current_date);

-- 10. Scope integrity for building, property and room tenancies
select t.id, t.scope, t.property_id, t.building_id, t.status,
       p.building_id as property_building_id
from public.tenancies t
left join public.properties p on p.id = t.property_id
where (t.scope in ('standalone','flat_unit','room') and t.property_id is null)
   or (t.scope = 'building' and t.building_id is null)
   or (t.scope = 'building' and t.property_id is not null)
   or (t.scope = 'standalone' and t.building_id is not null)
   or (t.scope = 'flat_unit' and (t.building_id is null or p.building_id is distinct from t.building_id));

-- 11. Duplicate active room assignments
select room_id, count(*) as active_count, array_agg(id order by assigned_at) as ids
from public.tenancy_room_assignments
where ended_at is null
group by room_id
having count(*) > 1;

-- 12. Room status mismatch with active assignments
select r.id as room_id, r.name, r.status,
       exists (
         select 1
         from public.tenancy_room_assignments a
         join public.tenancies t on t.id = a.tenancy_id
         where a.room_id = r.id
           and a.ended_at is null
           and t.status = 'active'
           and (t.end_date is null or t.end_date >= current_date)
       ) as should_be_occupied
from public.rooms r
where r.status not in ('reserved','unavailable')
  and (
    (r.status = 'occupied') <> exists (
      select 1
      from public.tenancy_room_assignments a
      join public.tenancies t on t.id = a.tenancy_id
      where a.room_id = r.id
        and a.ended_at is null
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
    )
  );

-- 13. Cross-building/flat relationship mismatches
select p.id property_id, p.building_id, p.landlord_id,
       b.landlord_id as building_landlord_id
from public.properties p
left join public.buildings b on b.id = p.building_id
where p.building_id is not null
  and (b.id is null or b.landlord_id is distinct from p.landlord_id);
