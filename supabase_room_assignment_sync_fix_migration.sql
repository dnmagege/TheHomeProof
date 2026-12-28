-- Additive room-status synchronization and tenancy conflict fix.
-- Preserves existing assignments and only reconciles availability.

create or replace function public.sync_room_status(room_uuid uuid)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  room_property uuid;
  current_status text;
begin
  if room_uuid is null then return; end if;

  select property_id, status into room_property, current_status
  from public.rooms
  where id = room_uuid
  for update;

  if room_property is null then return; end if;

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
      and t.scope = 'whole_property'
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

create or replace function public.end_assignments_for_inactive_tenancy()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  if new.status in ('ended', 'cancelled', 'draft')
     or (new.end_date is not null and new.end_date < current_date) then
    update public.tenancy_room_assignments
    set ended_at = coalesce(ended_at, now()), updated_at = now()
    where tenancy_id = new.id
      and ended_at is null;
  end if;
  return new;
end;
$$;

drop trigger if exists end_room_assignments_for_inactive_tenancy on public.tenancies;
create trigger end_room_assignments_for_inactive_tenancy
after insert or update of status, end_date
on public.tenancies
for each row execute function public.end_assignments_for_inactive_tenancy();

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

    if new.scope = 'room' and exists (
      select 1
      from public.tenancies t
      where t.property_id = new.property_id
        and t.id is distinct from new.id
        and t.scope = 'whole_property'
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
    ) then
      raise exception 'An active whole-property tenancy exists for this property';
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

-- Reconcile existing room statuses without deleting or changing assignments.
update public.rooms r
set status = 'occupied', updated_at = now()
where exists (
  select 1
  from public.tenancy_room_assignments tra
  join public.tenancies t on t.id = tra.tenancy_id
  where tra.room_id = r.id
    and tra.ended_at is null
    and t.status = 'active'
    and (t.end_date is null or t.end_date >= current_date)
) or exists (
  select 1
  from public.tenancies t
  where t.property_id = r.property_id
    and t.scope = 'whole_property'
    and t.status = 'active'
    and (t.end_date is null or t.end_date >= current_date)
);

update public.rooms r
set status = 'available', updated_at = now()
where r.status not in ('reserved', 'unavailable')
  and not exists (
    select 1
    from public.tenancy_room_assignments tra
    join public.tenancies t on t.id = tra.tenancy_id
    where tra.room_id = r.id
      and tra.ended_at is null
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  ) and not exists (
    select 1
    from public.tenancies t
    where t.property_id = r.property_id
      and t.scope = 'whole_property'
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  );
