-- Read-only duplicate audit. No INSERT, UPDATE, DELETE, TRUNCATE or merge statements.

-- Properties: landlord + normalised address + unit identifier
select landlord_id,
       regexp_replace(lower(trim(address_line1)), '\\s+', ' ', 'g') as address_key,
       regexp_replace(lower(coalesce(postcode,'')), '\\s+', '', 'g') as postcode_key,
       lower(coalesce(unit_name,'')) as unit_key,
       count(*) as record_count,
       array_agg(id order by created_at, id) as ids
from public.properties
where archived_at is null
group by landlord_id,
         regexp_replace(lower(trim(address_line1)), '\\s+', ' ', 'g'),
         regexp_replace(lower(coalesce(postcode,'')), '\\s+', '', 'g'),
         lower(coalesce(unit_name,''))
having count(*) > 1;

-- Buildings: landlord + normalised name/address
select landlord_id,
       regexp_replace(lower(trim(name)), '\\s+', ' ', 'g') as name_key,
       regexp_replace(lower(trim(address_line1)), '\\s+', ' ', 'g') as address_key,
       regexp_replace(lower(coalesce(postcode,'')), '\\s+', '', 'g') as postcode_key,
       count(*) as record_count,
       array_agg(id order by created_at, id) as ids
from public.buildings
group by landlord_id,
         regexp_replace(lower(trim(name)), '\\s+', ' ', 'g'),
         regexp_replace(lower(trim(address_line1)), '\\s+', ' ', 'g'),
         regexp_replace(lower(coalesce(postcode,'')), '\\s+', '', 'g')
having count(*) > 1;

-- Rooms: property + normalised room name/type
select property_id,
       regexp_replace(lower(trim(name)), '\\s+', ' ', 'g') as name_key,
       lower(coalesce(room_type,'')) as room_type_key,
       count(*) as record_count,
       array_agg(id order by created_at, id) as ids
from public.rooms
group by property_id,
         regexp_replace(lower(trim(name)), '\\s+', ' ', 'g'),
         lower(coalesce(room_type,''))
having count(*) > 1;

-- Occupants: tenancy + normalised email, with name fallback
select tenancy_id,
       lower(trim(email)) as email_key,
       count(*) as record_count,
       array_agg(id order by created_at, id) as ids,
       array_agg(user_id order by created_at, id) as user_ids
from public.tenancy_occupants
group by tenancy_id, lower(trim(email))
having count(*) > 1;

-- Invitation history: duplicate pending invitations by tenancy/email
select tenancy_id,
       lower(trim(email)) as email_key,
       status,
       count(*) as record_count,
       array_agg(id order by created_at, id) as ids
from public.tenancy_invitations
group by tenancy_id, lower(trim(email)), status
having count(*) > 1;

-- Active room assignments: one active assignment per room
select room_id,
       count(*) as active_assignment_count,
       array_agg(id order by assigned_at, id) as ids,
       array_agg(tenancy_id order by assigned_at, id) as tenancy_ids
from public.tenancy_room_assignments
where ended_at is null
group by room_id
having count(*) > 1;

-- Active tenancies sharing one property scope
select property_id,
       tenant_id,
       scope,
       count(*) as active_record_count,
       array_agg(id order by created_at, id) as ids
from public.tenancies
where status = 'active'
  and (end_date is null or end_date >= current_date)
  and property_id is not null
group by property_id, tenant_id, scope
having count(*) > 1;

-- Payments: provider-independent reliable reference when present
select tenancy_id,
       lower(trim(coalesce(reference,''))) as reference_key,
       amount,
       payment_date,
       count(*) as record_count,
       array_agg(id order by created_at, id) as ids
from public.payments
where coalesce(trim(reference),'') <> ''
group by tenancy_id, lower(trim(coalesce(reference,''))), amount, payment_date
having count(*) > 1;

-- Notifications: deduplicated event key
select user_id,
       event_key,
       count(*) as record_count,
       array_agg(id order by created_at, id) as ids
from public.notifications
where event_key is not null
group by user_id, event_key
having count(*) > 1;
