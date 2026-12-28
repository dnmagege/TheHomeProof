-- HomeProof room availability and tenancy assignment synchronisation
-- Additive/reversible migration. Run in Supabase SQL Editor.

-- Backfill existing active room assignments from the data already in the database.
update public.rooms r
set status = 'occupied', updated_at = now()
where exists (
  select 1
  from public.tenancy_room_assignments tra
  join public.tenancies t on t.id = tra.tenancy_id
  where tra.room_id = r.id
    and tra.ended_at is null
    and t.status = 'active'
)
and r.status = 'available';

-- Release rooms whose assignments are already ended.
update public.rooms r
set status = 'available', updated_at = now()
where r.status = 'occupied'
  and not exists (
    select 1
    from public.tenancy_room_assignments tra
    join public.tenancies t on t.id = tra.tenancy_id
    where tra.room_id = r.id
      and tra.ended_at is null
      and t.status = 'active'
  );

create or replace function public.sync_room_status(room_uuid uuid)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  current_status text;
begin
  if room_uuid is null then return; end if;

  select status into current_status
  from public.rooms
  where id = room_uuid
  for update;

  if current_status is null then return; end if;

  -- Manual unavailable/reserved states are preserved.
  if current_status in ('unavailable', 'reserved') then return; end if;

  if exists (
    select 1
    from public.tenancy_room_assignments tra
    join public.tenancies t on t.id = tra.tenancy_id
    where tra.room_id = room_uuid
      and tra.ended_at is null
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  ) then
    update public.rooms
    set status = 'occupied', updated_at = now()
    where id = room_uuid;
  else
    update public.rooms
    set status = 'available', updated_at = now()
    where id = room_uuid;
  end if;
end;
$$;

create or replace function public.validate_and_sync_room_assignment()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  tenancy_property_id uuid;
  room_property_id uuid;
  tenancy_status text;
  tenancy_scope text;
  tenancy_end_date date;
begin
  select property_id, status, scope, end_date
  into tenancy_property_id, tenancy_status, tenancy_scope, tenancy_end_date
  from public.tenancies
  where id = coalesce(new.tenancy_id, old.tenancy_id);

  select property_id into room_property_id
  from public.rooms
  where id = coalesce(new.room_id, old.room_id);

  if tenancy_property_id is null or room_property_id is null then
    raise exception 'Invalid tenancy or room';
  end if;

  if tenancy_property_id <> room_property_id then
    raise exception 'Room and tenancy must belong to the same property';
  end if;

  if tg_op = 'INSERT' then
    if coalesce(new.ended_at, null) is not null then
      raise exception 'New room assignments must be active';
    end if;
  end if;

  if tg_op = 'INSERT' or (tg_op = 'UPDATE' and coalesce(new.ended_at, null) is null) then
    if tenancy_scope <> 'room' then
      raise exception 'Only room-based tenancies may have room assignments';
    end if;
    if tenancy_status <> 'active' then
      raise exception 'Ended or cancelled tenancies cannot receive active room assignments';
    end if;
    if tenancy_end_date is not null and tenancy_end_date < current_date then
      raise exception 'Expired tenancies cannot receive active room assignments';
    end if;
  end if;

  if tg_op = 'DELETE' then
    perform public.sync_room_status(old.room_id);
  else
    perform public.sync_room_status(new.room_id);
    if tg_op = 'UPDATE' and old.room_id is distinct from new.room_id then
      perform public.sync_room_status(old.room_id);
    end if;
  end if;

  return coalesce(new, old);
end;
$$;

-- Replace the old trigger with a full insert/update/delete synchronisation trigger.
drop trigger if exists validate_tenancy_room_assignment on public.tenancy_room_assignments;
create trigger validate_tenancy_room_assignment
before insert or update of tenancy_id, room_id
on public.tenancy_room_assignments
for each row execute function public.validate_and_sync_room_assignment();

drop trigger if exists sync_room_status_after_assignment on public.tenancy_room_assignments;
create trigger sync_room_status_after_assignment
after insert or update or delete
on public.tenancy_room_assignments
for each row execute function public.validate_and_sync_room_assignment();

create or replace function public.sync_rooms_for_tenancy_status()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  assignment record;
begin
  for assignment in
    select room_id
    from public.tenancy_room_assignments
    where tenancy_id = coalesce(new.id, old.id)
  loop
    perform public.sync_room_status(assignment.room_id);
  end loop;
  return coalesce(new, old);
end;
$$;

drop trigger if exists sync_room_status_after_tenancy on public.tenancies;
create trigger sync_room_status_after_tenancy
after insert or update of status, end_date
on public.tenancies
for each row execute function public.sync_rooms_for_tenancy_status();

-- When a landlord manually edits a room, prevent available from overriding an active assignment.
create or replace function public.validate_tenancy_scope_conflicts()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  if coalesce(new.status, 'active') = 'active'
     and (new.end_date is null or new.end_date >= current_date) then
    if new.scope = 'whole_property' and exists (
      select 1
      from public.tenancies t
      join public.tenancy_room_assignments tra on tra.tenancy_id = t.id
      where t.property_id = new.property_id
        and t.id is distinct from new.id
        and t.scope = 'room'
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
        and tra.ended_at is null
    ) then
      raise exception 'An active room tenancy exists for this property';
    end if;

    if new.scope = 'whole_property' and exists (
      select 1
      from public.tenancies t
      where t.property_id = new.property_id
        and t.id is distinct from new.id
        and t.scope = 'whole_property'
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
    ) then
      raise exception 'An active whole-property tenancy already exists';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists validate_tenancy_scope_conflicts on public.tenancies;
create trigger validate_tenancy_scope_conflicts
before insert or update of scope, status, property_id, end_date
on public.tenancies
for each row execute function public.validate_tenancy_scope_conflicts();

create or replace function public.guard_room_status_update()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  if new.status = 'available' and exists (
    select 1
    from public.tenancy_room_assignments tra
    join public.tenancies t on t.id = tra.tenancy_id
    where tra.room_id = new.id
      and tra.ended_at is null
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  ) then
    new.status := 'occupied';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_room_status_update on public.rooms;
create trigger guard_room_status_update
before update of status
on public.rooms
for each row execute function public.guard_room_status_update();

-- RLS for rooms and room assignments.
alter table public.rooms enable row level security;
alter table public.tenancy_room_assignments enable row level security;

drop policy if exists "landlords_manage_rooms" on public.rooms;
create policy "landlords_manage_rooms" on public.rooms
for all to authenticated
using (exists (
  select 1 from public.properties p
  where p.id = property_id and p.landlord_id = auth.uid()
))
with check (exists (
  select 1 from public.properties p
  where p.id = property_id and p.landlord_id = auth.uid()
));

drop policy if exists "tenants_read_assigned_rooms" on public.rooms;
create policy "tenants_read_assigned_rooms" on public.rooms
for select to authenticated
using (exists (
  select 1 from public.tenancy_room_assignments tra
  join public.tenancies t on t.id = tra.tenancy_id
  join public.tenancy_occupants o on o.tenancy_id = t.id
  where tra.room_id = rooms.id
    and tra.ended_at is null
    and o.user_id = auth.uid()
));

drop policy if exists "landlords_manage_room_assignments" on public.tenancy_room_assignments;
create policy "landlords_manage_room_assignments" on public.tenancy_room_assignments
for all to authenticated
using (exists (
  select 1 from public.tenancies t
  where t.id = tenancy_id and t.landlord_id = auth.uid()
))
with check (exists (
  select 1 from public.tenancies t
  where t.id = tenancy_id and t.landlord_id = auth.uid()
));

drop policy if exists "tenants_read_own_room_assignments" on public.tenancy_room_assignments;
create policy "tenants_read_own_room_assignments" on public.tenancy_room_assignments
for select to authenticated
using (exists (
  select 1 from public.tenancy_occupants o
  where o.tenancy_id = tenancy_room_assignments.tenancy_id
    and o.user_id = auth.uid()
));
