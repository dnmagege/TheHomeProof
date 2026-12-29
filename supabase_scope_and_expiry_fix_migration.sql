-- Correct legacy whole-property predicates and add a service-only expiry RPC.
-- Apply only after reviewing the live schema and testing on a staging database.

create or replace function public.validate_tenancy_scope_expansion()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  property_building_id uuid;
begin
  if new.scope in ('standalone', 'flat_unit', 'room') and new.property_id is null then
    raise exception 'Property scope requires property_id';
  end if;
  if new.scope = 'building' and new.building_id is null then
    raise exception 'Building scope requires building_id';
  end if;
  if new.scope = 'building' and new.property_id is not null then
    raise exception 'Whole-building tenancies must not reference an individual flat/property';
  end if;
  if new.scope = 'standalone' and new.building_id is not null then
    raise exception 'Standalone scopes must not reference a building';
  end if;
  if new.scope = 'flat_unit' then
    if new.building_id is null then
      raise exception 'Flat/unit scopes require building_id';
    end if;
    select p.building_id into property_building_id
    from public.properties p
    where p.id = new.property_id;
    if property_building_id is distinct from new.building_id then
      raise exception 'Flat/unit tenancy building must match the property building';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists validate_tenancy_scope_expansion on public.tenancies;
create trigger validate_tenancy_scope_expansion
before insert or update of scope, property_id, building_id
on public.tenancies
for each row execute function public.validate_tenancy_scope_expansion();

create or replace function public.sync_room_status(room_uuid uuid)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  room_property uuid;
  room_building uuid;
  current_status text;
begin
  if room_uuid is null then return; end if;

  select r.property_id, p.building_id, r.status
  into room_property, room_building, current_status
  from public.rooms r
  left join public.properties p on p.id = r.property_id
  where r.id = room_uuid
  for update of r;

  if not found then return; end if;

  if exists (
    select 1
    from public.tenancy_room_assignments tra
    join public.tenancies t on t.id = tra.tenancy_id
    where tra.room_id = room_uuid
      and tra.ended_at is null
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  ) or exists (
    select 1
    from public.tenancies t
    where t.property_id = room_property
      and t.scope in ('whole_property', 'standalone', 'flat_unit')
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  ) or exists (
    select 1
    from public.tenancies t
    where room_building is not null
      and t.building_id = room_building
      and t.scope = 'building'
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  ) then
    update public.rooms
    set status = 'occupied', updated_at = now()
    where id = room_uuid;
  elsif current_status not in ('reserved', 'unavailable') then
    update public.rooms
    set status = 'available', updated_at = now()
    where id = room_uuid;
  end if;
end;
$$;

create or replace function public.validate_tenancy_scope_conflicts()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  new_property_building_id uuid;
  old_property_building_id uuid;
  old_property_id uuid;
  old_building_id uuid;
  lock_building_id uuid;
  lock_property_id uuid;
begin
  if tg_op = 'UPDATE' then
    old_property_id := old.property_id;
    old_building_id := old.building_id;
    if old_property_id is not null then
      select p.building_id into old_property_building_id
      from public.properties p
      where p.id = old_property_id;
    end if;
  end if;

  if new.property_id is not null then
    select p.building_id into new_property_building_id
    from public.properties p
    where p.id = new.property_id;
    if not found then
      raise exception 'Property not found for tenancy';
    end if;
  end if;

  for lock_building_id in
    select distinct ids.building_id
    from unnest(array[
      new.building_id,
      old_building_id,
      new_property_building_id,
      old_property_building_id
    ]) as ids(building_id)
    where ids.building_id is not null
    order by ids.building_id
  loop
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('tenancy-building:' || lock_building_id::text, 0)
    );
  end loop;

  for lock_property_id in
    select distinct ids.property_id
    from unnest(array[new.property_id, old_property_id]) as ids(property_id)
    where ids.property_id is not null
    order by ids.property_id
  loop
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('tenancy-property:' || lock_property_id::text, 0)
    );
  end loop;

  if new.scope = 'building' then
    for lock_property_id in
      select p.id
      from public.properties p
      where p.building_id = new.building_id
      order by p.id
    loop
      perform pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('tenancy-property:' || lock_property_id::text, 0)
      );
    end loop;
  end if;

  if coalesce(new.status, 'active') = 'active'
     and (new.end_date is null or new.end_date >= current_date) then
    if new.scope in ('whole_property', 'standalone', 'flat_unit') and exists (
      select 1
      from public.tenancies t
      where t.id is distinct from new.id
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
        and (
          t.property_id = new.property_id
          or (
            new_property_building_id is not null
            and t.scope = 'building'
            and t.building_id = new_property_building_id
          )
        )
    ) then
      raise exception 'An active tenancy already exists for this property or building';
    end if;

    if new.scope = 'room' and exists (
      select 1
      from public.tenancies t
      where t.id is distinct from new.id
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
        and (
          (
            t.property_id = new.property_id
            and t.scope in ('whole_property', 'standalone', 'flat_unit')
          )
          or (
            new_property_building_id is not null
            and t.scope = 'building'
            and t.building_id = new_property_building_id
          )
        )
    ) then
      raise exception 'An active property or building tenancy exists for this room';
    end if;

    if new.scope = 'building' and exists (
      select 1
      from public.tenancies t
      where t.id is distinct from new.id
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
        and (
          t.building_id = new.building_id
          or t.property_id in (
            select p.id
            from public.properties p
            where p.building_id = new.building_id
          )
        )
    ) then
      raise exception 'An active tenancy already exists within this building';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists validate_tenancy_scope_conflicts on public.tenancies;
create trigger validate_tenancy_scope_conflicts
before insert or update of scope, status, property_id, building_id, end_date
on public.tenancies
for each row execute function public.validate_tenancy_scope_conflicts();

create or replace function public.guard_room_status_update()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  room_building uuid;
begin
  if new.status <> 'available' then return new; end if;

  select p.building_id into room_building
  from public.properties p
  where p.id = new.property_id;

  if exists (
    select 1
    from public.tenancy_room_assignments tra
    join public.tenancies t on t.id = tra.tenancy_id
    where tra.room_id = new.id
      and tra.ended_at is null
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  ) or exists (
    select 1
    from public.tenancies t
    where t.property_id = new.property_id
      and t.scope in ('whole_property', 'standalone', 'flat_unit')
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  ) or exists (
    select 1
    from public.tenancies t
    where room_building is not null
      and t.building_id = room_building
      and t.scope = 'building'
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

create or replace function public.sync_rooms_for_tenancy_status()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
declare
  old_property_id uuid;
  old_building_id uuid;
  room_row record;
begin
  if tg_op = 'UPDATE' then
    old_property_id := old.property_id;
    old_building_id := old.building_id;
  end if;

  for room_row in
    select distinct r.id
    from public.rooms r
    left join public.properties p on p.id = r.property_id
    where r.property_id in (new.property_id, old_property_id)
       or p.building_id in (new.building_id, old_building_id)
       or exists (
         select 1
         from public.tenancy_room_assignments tra
         where tra.tenancy_id = new.id
           and tra.room_id = r.id
       )
  loop
    perform public.sync_room_status(room_row.id);
  end loop;

  return new;
end;
$$;

drop trigger if exists sync_room_status_after_tenancy on public.tenancies;
create trigger sync_room_status_after_tenancy
after insert or update of status, end_date, scope, property_id, building_id
on public.tenancies
for each row execute function public.sync_rooms_for_tenancy_status();

create or replace function public.expire_overdue_room_assignments()
returns integer
language plpgsql
security definer set search_path = ''
as $$
declare
  updated_count integer;
begin
  update public.tenancy_room_assignments tra
  set ended_at = coalesce(tra.ended_at, now()),
      updated_at = now()
  from public.tenancies t
  where t.id = tra.tenancy_id
    and tra.ended_at is null
    and (
      t.status in ('ended', 'cancelled', 'draft')
      or (t.end_date is not null and t.end_date < current_date)
    );

  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

revoke all on function public.expire_overdue_room_assignments() from public, anon, authenticated;
grant execute on function public.expire_overdue_room_assignments() to service_role;

-- Reconcile derived room statuses while preserving reserved and unavailable states.
do $$
declare
  room_id uuid;
begin
  for room_id in select r.id from public.rooms r order by r.id loop
    perform public.sync_room_status(room_id);
  end loop;
end;
$$;
