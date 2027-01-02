-- Sprint 1 property hierarchy integrity safeguards.
-- The duplicate Flat 2 records were labelled with their immutable ID suffixes
-- without deleting or moving either row. Review this preflight before applying.
-- This migration does not rewrite or delete existing data.
-- Execute the complete file as one transaction through the migration runner.

do $$
begin
  if exists (
    select 1
    from public.properties
    where building_id is not null
      and archived_at is null
      and nullif(btrim(coalesce(nullif(btrim(unit_name), ''), name)), '') is not null
    group by building_id, lower(btrim(coalesce(nullif(btrim(unit_name), ''), name)))
    having count(*) > 1
  ) then
    raise exception 'Duplicate active unit labels exist within a building; resolve them before applying this migration';
  end if;

  if exists (
    select 1
    from public.properties p
    join public.buildings b on b.id = p.building_id
    where p.landlord_id <> b.landlord_id
  ) then
    raise exception 'Cross-landlord building units exist; establish the correct owner before applying this migration';
  end if;

  if exists (
    select 1
    from public.properties
    where (building_id is null and management_mode <> 'standalone')
       or (building_id is not null and management_mode <> 'building_unit')
  ) then
    raise exception 'Property management modes do not match their building relationships';
  end if;

  if exists (
    select 1 from public.communal_areas
    where (building_id is null) = (property_id is null)
  ) then
    raise exception 'Communal areas must have exactly one building or property parent';
  end if;
end;
$$;

-- The composite key below replaces the old parent-only key and enforces both
-- that the building exists and that its landlord matches the unit owner.
alter table public.properties
  drop constraint if exists properties_building_id_fkey;

create unique index if not exists buildings_id_landlord_uq
  on public.buildings(id, landlord_id);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'properties_building_landlord_fkey'
      and conrelid = 'public.properties'::regclass
  ) then
    alter table public.properties
      add constraint properties_building_landlord_fkey
      foreign key (building_id, landlord_id)
      references public.buildings(id, landlord_id)
      on delete restrict;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'properties_management_mode_parent_check'
      and conrelid = 'public.properties'::regclass
  ) then
    alter table public.properties
      add constraint properties_management_mode_parent_check
      check (
        (building_id is null and management_mode = 'standalone')
        or (building_id is not null and management_mode = 'building_unit')
      );
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'communal_area_exact_scope'
      and conrelid = 'public.communal_areas'::regclass
  ) then
    alter table public.communal_areas
      add constraint communal_area_exact_scope
      check (
        (building_id is not null and property_id is null)
        or (building_id is null and property_id is not null)
      );
  end if;
end;
$$;

create unique index if not exists properties_building_unit_label_uq
  on public.properties (
    building_id,
    lower(btrim(coalesce(nullif(btrim(unit_name), ''), name)))
  )
  where building_id is not null
    and archived_at is null
    and nullif(btrim(coalesce(nullif(btrim(unit_name), ''), name)), '') is not null;

-- Break existing tenant/property/tenancy RLS recursion while preserving the
-- same active-tenancy and room-assignment visibility rules.
create or replace function public.current_user_can_read_property(property_uuid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.tenancy_occupants o
    join public.tenancies t on t.id = o.tenancy_id
    join public.properties p on p.id = property_uuid
    where o.user_id = auth.uid()
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
      and (
        t.property_id = p.id
        or (t.scope = 'building' and t.building_id = p.building_id)
      )
  );
$$;

create or replace function public.current_user_can_read_tenancy(tenancy_uuid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.tenancy_occupants o
    join public.tenancies t on t.id = o.tenancy_id
    where t.id = tenancy_uuid
      and o.user_id = auth.uid()
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  );
$$;

create or replace function public.current_user_can_read_room(room_uuid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.tenancy_room_assignments tra
    join public.tenancies t on t.id = tra.tenancy_id
    join public.tenancy_occupants o on o.tenancy_id = t.id
    where tra.room_id = room_uuid
      and tra.ended_at is null
      and o.user_id = auth.uid()
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  );
$$;

alter function public.current_user_can_read_property(uuid) owner to postgres;
alter function public.current_user_can_read_tenancy(uuid) owner to postgres;
alter function public.current_user_can_read_room(uuid) owner to postgres;

revoke all on function public.current_user_can_read_property(uuid) from public;
revoke all on function public.current_user_can_read_property(uuid) from anon;
grant execute on function public.current_user_can_read_property(uuid) to authenticated;
revoke all on function public.current_user_can_read_tenancy(uuid) from public;
revoke all on function public.current_user_can_read_tenancy(uuid) from anon;
grant execute on function public.current_user_can_read_tenancy(uuid) to authenticated;
revoke all on function public.current_user_can_read_room(uuid) from public;
revoke all on function public.current_user_can_read_room(uuid) from anon;
grant execute on function public.current_user_can_read_room(uuid) to authenticated;

-- Prevent hard deletion from cascading into or detaching property/building,
-- room, communal-area, tenancy, assignment, or associated historical records.
do $$
declare
  fk record;
  rewritten_definition text;
begin
  for fk in
    select source_ns.nspname as source_schema,
           source_table.relname as source_table,
           constraint_row.conname as constraint_name,
           pg_get_constraintdef(constraint_row.oid) as definition
    from pg_constraint constraint_row
    join pg_class source_table on source_table.oid = constraint_row.conrelid
    join pg_namespace source_ns on source_ns.oid = source_table.relnamespace
    where constraint_row.contype = 'f'
      and source_ns.nspname = 'public'
      and constraint_row.confrelid in (
        'public.properties'::regclass,
        'public.buildings'::regclass,
        'public.rooms'::regclass,
        'public.communal_areas'::regclass
      )
      and constraint_row.confdeltype <> 'r'
  loop
    rewritten_definition := regexp_replace(
      fk.definition,
      '[[:space:]]+ON DELETE (CASCADE|SET NULL|SET DEFAULT|NO ACTION)([[:space:]]*\([^)]*\))?',
      ' ON DELETE RESTRICT',
      'i'
    );
    if rewritten_definition = fk.definition then
      raise exception 'Unsupported ON DELETE definition for %.% constraint %: %',
        fk.source_schema, fk.source_table, fk.constraint_name, fk.definition;
    end if;

    execute format(
      'alter table %I.%I drop constraint %I',
      fk.source_schema,
      fk.source_table,
      fk.constraint_name
    );
    execute format(
      'alter table %I.%I add constraint %I %s',
      fk.source_schema,
      fk.source_table,
      fk.constraint_name,
      rewritten_definition
    );
  end loop;
end;
$$;

alter table public.buildings enable row level security;
drop policy if exists "landlords_select_buildings" on public.buildings;
drop policy if exists "landlords_insert_buildings" on public.buildings;
drop policy if exists "landlords_update_buildings" on public.buildings;
create policy "landlords_select_buildings" on public.buildings
  for select to authenticated
  using (landlord_id = auth.uid());
create policy "landlords_insert_buildings" on public.buildings
  for insert to authenticated
  with check (landlord_id = auth.uid());
create policy "landlords_update_buildings" on public.buildings
  for update to authenticated
  using (landlord_id = auth.uid() and archived_at is null)
  with check (landlord_id = auth.uid());

alter table public.properties enable row level security;
drop policy if exists "landlords_manage_properties" on public.properties;
drop policy if exists "landlords_select_properties" on public.properties;
drop policy if exists "landlords_insert_properties" on public.properties;
drop policy if exists "landlords_update_properties" on public.properties;
create policy "landlords_select_properties" on public.properties
  for select to authenticated
  using (landlord_id = auth.uid());
drop policy if exists "tenants_read_linked_properties" on public.properties;
create policy "tenants_read_linked_properties" on public.properties
  for select to authenticated
  using (public.current_user_can_read_property(id));
create policy "landlords_insert_properties" on public.properties
  for insert to authenticated
  with check (
    landlord_id = auth.uid()
    and (
      building_id is null
      or exists (
        select 1 from public.buildings b
        where b.id = properties.building_id
          and b.landlord_id = auth.uid()
          and b.archived_at is null
      )
    )
  );
create policy "landlords_update_properties" on public.properties
  for update to authenticated
  using (landlord_id = auth.uid())
  with check (
    landlord_id = auth.uid()
    and (
      building_id is null
      or exists (
        select 1 from public.buildings b
        where b.id = properties.building_id
          and b.landlord_id = auth.uid()
          and b.archived_at is null
      )
    )
  );

alter table public.rooms enable row level security;
drop policy if exists "landlords_manage_rooms" on public.rooms;
drop policy if exists "landlords_select_rooms" on public.rooms;
drop policy if exists "landlords_insert_rooms" on public.rooms;
drop policy if exists "landlords_update_rooms" on public.rooms;
create policy "landlords_select_rooms" on public.rooms
  for select to authenticated
  using (exists (
    select 1 from public.properties p
    where p.id = rooms.property_id
      and p.landlord_id = auth.uid()
  ));
create policy "landlords_insert_rooms" on public.rooms
  for insert to authenticated
  with check (exists (
    select 1 from public.properties p
    where p.id = rooms.property_id
      and p.landlord_id = auth.uid()
      and p.archived_at is null
  ));
create policy "landlords_update_rooms" on public.rooms
  for update to authenticated
  using (exists (
    select 1 from public.properties p
    where p.id = rooms.property_id
      and p.landlord_id = auth.uid()
  ))
  with check (exists (
    select 1 from public.properties p
    where p.id = rooms.property_id
      and p.landlord_id = auth.uid()
      and p.archived_at is null
  ));
drop policy if exists "tenants_read_assigned_rooms" on public.rooms;
create policy "tenants_read_assigned_rooms" on public.rooms
  for select to authenticated
  using (public.current_user_can_read_room(id));

drop policy if exists "tenants_read_linked_tenancies" on public.tenancies;
create policy "tenants_read_linked_tenancies" on public.tenancies
  for select to authenticated
  using (public.current_user_can_read_tenancy(id));

drop policy if exists "tenants_read_own_room_assignments" on public.tenancy_room_assignments;
create policy "tenants_read_own_room_assignments" on public.tenancy_room_assignments
  for select to authenticated
  using (public.current_user_can_read_tenancy(tenancy_id));

alter table public.communal_areas enable row level security;
drop policy if exists "landlords_select_communal_areas" on public.communal_areas;
drop policy if exists "landlords_insert_communal_areas" on public.communal_areas;
drop policy if exists "landlords_update_communal_areas" on public.communal_areas;
create policy "landlords_select_communal_areas" on public.communal_areas
  for select to authenticated
  using (
    exists (
      select 1 from public.buildings b
      where b.id = communal_areas.building_id
        and b.landlord_id = auth.uid()
    )
    or exists (
      select 1 from public.properties p
      where p.id = communal_areas.property_id
        and p.landlord_id = auth.uid()
    )
  );
create policy "landlords_insert_communal_areas" on public.communal_areas
  for insert to authenticated
  with check (
    exists (
      select 1 from public.buildings b
      where b.id = communal_areas.building_id
        and b.landlord_id = auth.uid()
        and b.archived_at is null
    )
    or exists (
      select 1 from public.properties p
      where p.id = communal_areas.property_id
        and p.landlord_id = auth.uid()
        and p.archived_at is null
    )
  );
create policy "landlords_update_communal_areas" on public.communal_areas
  for update to authenticated
  using (
    exists (
      select 1 from public.buildings b
      where b.id = communal_areas.building_id
        and b.landlord_id = auth.uid()
    )
    or exists (
      select 1 from public.properties p
      where p.id = communal_areas.property_id
        and p.landlord_id = auth.uid()
    )
  )
  with check (
    exists (
      select 1 from public.buildings b
      where b.id = communal_areas.building_id
        and b.landlord_id = auth.uid()
        and b.archived_at is null
    )
    or exists (
      select 1 from public.properties p
      where p.id = communal_areas.property_id
        and p.landlord_id = auth.uid()
        and p.archived_at is null
    )
  );
