begin;

alter table public.inventories
  add column if not exists title text,
  add column if not exists status text,
  add column if not exists updated_at timestamptz,
  add column if not exists updated_by uuid references public.profiles(id) on delete set null,
  add column if not exists request_id uuid;

update public.inventories i
set building_id = p.building_id
from public.properties p
where p.id = i.property_id
  and i.building_id is null
  and p.building_id is not null;

update public.inventories i
set title = coalesce(
      nullif(btrim(i.title), ''),
      nullif(btrim(p.name), ''),
      nullif(btrim(p.address_line1), ''),
      'Property inventory'
    ) || ' inventory',
    status = case
      when i.ai_inventory_json ->> 'review_status' = 'reviewed' then 'reviewed'
      else coalesce(i.status, 'draft')
    end,
    updated_at = coalesce(i.updated_at, i.created_at, now()),
    updated_by = coalesce(i.updated_by, i.created_by)
from public.properties p
where p.id = i.property_id;

alter table public.inventories
  alter column title set default 'Property inventory',
  alter column title set not null,
  alter column status set default 'draft',
  alter column status set not null,
  alter column updated_at set default now(),
  alter column updated_at set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.inventories'::regclass
      and conname = 'inventories_status_check'
  ) then
    alter table public.inventories
      add constraint inventories_status_check
      check (status in ('draft', 'reviewed', 'archived'));
  end if;
end $$;

create unique index if not exists inventories_created_by_request_uidx
  on public.inventories (created_by, request_id)
  where request_id is not null;

alter table public.inventories enable row level security;

alter table public.inventory_shares
  add column if not exists revoked_at timestamptz,
  add column if not exists revoked_by uuid references public.profiles(id) on delete set null,
  add column if not exists shared_version integer not null default 1;

create table if not exists public.inventory_versions (
  id uuid primary key default gen_random_uuid(),
  inventory_id uuid not null references public.inventories(id) on delete restrict,
  version integer not null check (version > 0),
  actor_id uuid references public.profiles(id) on delete set null,
  snapshot jsonb not null,
  created_at timestamptz not null default now(),
  unique (inventory_id, version)
);

create index if not exists inventory_versions_inventory_idx
  on public.inventory_versions (inventory_id, version desc);

create unique index if not exists inventory_shares_id_inventory_tenancy_uidx
  on public.inventory_shares (id, inventory_id, tenancy_id);

create table if not exists public.inventory_responses (
  id uuid primary key default gen_random_uuid(),
  share_id uuid not null,
  inventory_id uuid not null,
  tenancy_id uuid not null,
  author_id uuid not null references public.profiles(id) on delete restrict,
  response_type text not null check (response_type in ('receipt_acknowledged', 'position')),
  response_value text not null,
  inventory_version integer not null check (inventory_version > 0),
  created_at timestamptz not null default now(),
  foreign key (share_id, inventory_id, tenancy_id)
    references public.inventory_shares(id, inventory_id, tenancy_id) on delete restrict
);

create index if not exists inventory_responses_share_version_idx
  on public.inventory_responses (share_id, inventory_version, created_at);

alter table public.inventory_versions enable row level security;
alter table public.inventory_responses enable row level security;

insert into public.inventory_versions (inventory_id, version, actor_id, snapshot, created_at)
select
  i.id,
  (history_item ->> 'version')::integer,
  coalesce(i.created_by, p.landlord_id),
  jsonb_build_object(
    'title', i.title,
    'status', 'reviewed',
    'ai_inventory_json', coalesce(history_item -> 'snapshot', '{}'::jsonb)
      || jsonb_build_object('version', (history_item ->> 'version')::integer),
    'photos_json', coalesce(i.photos_json, '[]'::jsonb),
    'property_id', i.property_id,
    'building_id', i.building_id,
    'room_id', i.room_id,
    'communal_area_id', i.communal_area_id,
    'tenancy_id', i.tenancy_id
  ),
  coalesce(nullif(history_item ->> 'saved_at', '')::timestamptz, i.created_at, now())
from public.inventories i
join public.properties p on p.id = i.property_id
cross join lateral jsonb_array_elements(
  case
    when jsonb_typeof(i.ai_inventory_json -> 'review_history') = 'array'
      then i.ai_inventory_json -> 'review_history'
    else '[]'::jsonb
  end
) as history_item
where coalesce(history_item ->> 'version', '') ~ '^[1-9][0-9]*$'
on conflict (inventory_id, version) do nothing;

insert into public.inventory_versions (inventory_id, version, actor_id, snapshot, created_at)
select
  i.id,
  case
    when coalesce(i.ai_inventory_json ->> 'version', '') ~ '^[1-9][0-9]*$'
      then (i.ai_inventory_json ->> 'version')::integer
    else 1
  end,
  coalesce(i.updated_by, i.created_by, p.landlord_id),
  jsonb_build_object(
    'title', i.title,
    'status', i.status,
    'ai_inventory_json', coalesce(i.ai_inventory_json, '{}'::jsonb),
    'photos_json', coalesce(i.photos_json, '[]'::jsonb),
    'property_id', i.property_id,
    'building_id', i.building_id,
    'room_id', i.room_id,
    'communal_area_id', i.communal_area_id,
    'tenancy_id', i.tenancy_id
  ),
  coalesce(i.updated_at, i.created_at, now())
from public.inventories i
join public.properties p on p.id = i.property_id
on conflict (inventory_id, version) do nothing;

update public.inventory_shares s
set shared_version = coalesce((
  select v.version
  from public.inventory_versions v
  where v.inventory_id = s.inventory_id
    and v.created_at <= s.shared_at
  order by v.version desc
  limit 1
), 1);

insert into public.inventory_responses (
  share_id, inventory_id, tenancy_id, author_id, response_type, response_value, inventory_version, created_at
)
select
  s.id,
  s.inventory_id,
  s.tenancy_id,
  e.actor_id,
  case e.event_type
    when 'receipt_acknowledged' then 'receipt_acknowledged'
    else 'position'
  end,
  case e.event_type
    when 'receipt_acknowledged' then 'acknowledged'
    else coalesce(e.event_data ->> 'tenant_position', 'not_recorded')
  end,
  case e.event_type
    when 'receipt_acknowledged' then coalesce((e.event_data ->> 'receipt_acknowledged_version')::integer, 1)
    else coalesce((e.event_data ->> 'tenant_position_version')::integer, 1)
  end,
  e.created_at
from public.inventory_audit_events e
join public.inventory_shares s
  on s.inventory_id = e.inventory_id
  and s.tenancy_id = e.tenancy_id
where e.event_type in ('receipt_acknowledged', 'position_recorded', 'position_changed')
  and e.actor_id is not null
  and coalesce(e.event_data ->> case e.event_type
    when 'receipt_acknowledged' then 'receipt_acknowledged_version'
    else 'tenant_position_version'
  end, '') ~ '^[1-9][0-9]*$';

create or replace function public.validate_inventory_relationships()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_landlord_id uuid;
  v_property_building_id uuid;
  v_tenancy record;
  v_room_property_id uuid;
  v_communal_area record;
begin
  select p.landlord_id, p.building_id
    into v_landlord_id, v_property_building_id
  from public.properties p
  where p.id = new.property_id;

  if not found then
    raise exception 'Inventory property does not exist';
  end if;

  if new.building_id is null then
    new.building_id := v_property_building_id;
  elsif new.building_id is distinct from v_property_building_id then
    raise exception 'Inventory building must match the selected property';
  end if;

  if new.room_id is not null and new.communal_area_id is not null then
    raise exception 'An inventory cannot target both a room and a communal area';
  end if;

  if new.room_id is not null then
    select r.property_id into v_room_property_id
    from public.rooms r
    where r.id = new.room_id;
    if not found or v_room_property_id is distinct from new.property_id then
      raise exception 'Inventory room must belong to the selected property';
    end if;
  end if;

  if new.communal_area_id is not null then
    select ca.property_id, ca.building_id
      into v_communal_area
    from public.communal_areas ca
    where ca.id = new.communal_area_id;
    if not found or (
      v_communal_area.property_id is distinct from new.property_id
      and (v_property_building_id is null or v_communal_area.building_id is distinct from v_property_building_id)
    ) then
      raise exception 'Inventory communal area must belong to the selected property or its building';
    end if;
  end if;

  if tg_op = 'UPDATE' and (
    new.property_id is distinct from old.property_id
    or new.created_by is distinct from old.created_by
  ) then
    raise exception 'Inventory ownership cannot be changed';
  end if;

  if new.tenancy_id is not null then
    select t.property_id, t.building_id, t.landlord_id, t.scope
      into v_tenancy
    from public.tenancies t
    where t.id = new.tenancy_id;
    if not found
      or v_tenancy.landlord_id is distinct from v_landlord_id
      or not (
        v_tenancy.property_id = new.property_id
        or (
          v_tenancy.scope = 'building'
          and v_property_building_id is not null
          and v_tenancy.building_id = v_property_building_id
        )
      ) then
      raise exception 'Inventory tenancy must belong to the selected property and landlord';
    end if;

    if v_tenancy.scope = 'room' then
      if new.room_id is null and new.communal_area_id is null then
        raise exception 'A room tenancy inventory must target its assigned room or a communal area';
      end if;
      if new.room_id is not null and not exists (
        select 1
        from public.tenancy_room_assignments a
        where a.tenancy_id = new.tenancy_id
          and a.room_id = new.room_id
      ) then
        raise exception 'A room tenancy inventory must target an assigned room';
      end if;
    end if;
  end if;

  if tg_op = 'INSERT' then
    if new.created_by is distinct from v_landlord_id then
      raise exception 'Only the property landlord may create an inventory';
    end if;
    new.ai_inventory_json := coalesce(new.ai_inventory_json, '{}'::jsonb)
      || jsonb_build_object('version', 1);
    new.updated_at := coalesce(new.updated_at, now());
    new.updated_by := coalesce(new.updated_by, new.created_by);
    if new.updated_by is distinct from v_landlord_id then
      raise exception 'Only the property landlord may create an inventory';
    end if;
    return new;
  end if;

  if new.updated_by is distinct from v_landlord_id then
    raise exception 'Only the property landlord may update an inventory';
  end if;

  if row(
    new.title, new.status, new.ai_inventory_json, new.photos_json,
    new.building_id, new.room_id, new.communal_area_id, new.tenancy_id
  ) is distinct from row(
    old.title, old.status, old.ai_inventory_json, old.photos_json,
    old.building_id, old.room_id, old.communal_area_id, old.tenancy_id
  ) then
    if coalesce((new.ai_inventory_json ->> 'version')::integer, 0)
      <> coalesce((old.ai_inventory_json ->> 'version')::integer, 1) + 1 then
      raise exception 'Inventory revision must increment exactly once'
        using errcode = '40001';
    end if;
  end if;

  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists validate_inventory_relationships on public.inventories;
create trigger validate_inventory_relationships
before insert or update on public.inventories
for each row execute function public.validate_inventory_relationships();

create or replace function public.record_inventory_version()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_id uuid;
  v_version integer;
  v_snapshot jsonb;
  v_event_type text;
  v_landlord_id uuid;
begin
  if tg_op = 'UPDATE' and row(
    new.title, new.status, new.ai_inventory_json, new.photos_json,
    new.building_id, new.room_id, new.communal_area_id, new.tenancy_id
  ) is not distinct from row(
    old.title, old.status, old.ai_inventory_json, old.photos_json,
    old.building_id, old.room_id, old.communal_area_id, old.tenancy_id
  ) then
    return new;
  end if;

  select p.landlord_id into v_landlord_id
  from public.properties p
  where p.id = new.property_id;
  v_actor_id := coalesce(new.updated_by, new.created_by, v_landlord_id);
  v_version := coalesce((new.ai_inventory_json ->> 'version')::integer, 1);
  v_snapshot := jsonb_build_object(
    'title', new.title,
    'status', new.status,
    'ai_inventory_json', coalesce(new.ai_inventory_json, '{}'::jsonb),
    'photos_json', coalesce(new.photos_json, '[]'::jsonb),
    'property_id', new.property_id,
    'building_id', new.building_id,
    'room_id', new.room_id,
    'communal_area_id', new.communal_area_id,
    'tenancy_id', new.tenancy_id
  );
  insert into public.inventory_versions (inventory_id, version, actor_id, snapshot)
  values (new.id, v_version, v_actor_id, v_snapshot);

  v_event_type := case when tg_op = 'INSERT' then 'created' else 'updated' end;
  insert into public.inventory_audit_events (inventory_id, tenancy_id, actor_id, event_type, event_data)
  values (
    new.id,
    new.tenancy_id,
    v_actor_id,
    v_event_type,
    jsonb_build_object('version', v_version, 'status', new.status)
  );
  return new;
end;
$$;

drop trigger if exists record_inventory_version on public.inventories;
create trigger record_inventory_version
after insert or update on public.inventories
for each row execute function public.record_inventory_version();

create or replace function public.save_inventory_revision(
  p_inventory_id uuid,
  p_actor_id uuid,
  p_base_version integer,
  p_title text,
  p_status text,
  p_ai_inventory_json jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inventory public.inventories;
  v_landlord_id uuid;
  v_current_version integer;
  v_next_json jsonb;
begin
  if p_actor_id is null or p_base_version is null or p_title is null or p_status is null
    or length(btrim(p_title)) not between 1 and 200
    or p_status not in ('draft', 'reviewed', 'archived')
    or p_ai_inventory_json is null then
    raise exception 'Inventory revision details are invalid';
  end if;

  select p.landlord_id into v_landlord_id
  from public.inventories i
  join public.properties p on p.id = i.property_id
  where i.id = p_inventory_id
  for update of i;
  if not found or v_landlord_id is distinct from p_actor_id then
    raise exception 'Inventory not found or not authorized';
  end if;

  select * into v_inventory
  from public.inventories i
  where i.id = p_inventory_id
  for update;
  v_current_version := coalesce((v_inventory.ai_inventory_json ->> 'version')::integer, 1);
  if v_current_version <> p_base_version then
    raise exception 'Inventory changed since it was loaded'
      using errcode = '40001';
  end if;

  v_next_json := p_ai_inventory_json || jsonb_build_object('version', v_current_version + 1);
  if p_status = 'reviewed' then
    v_next_json := v_next_json || jsonb_build_object('review_status', 'reviewed');
  elsif p_status = 'draft' then
    v_next_json := v_next_json || jsonb_build_object('review_status', 'draft');
  end if;

  update public.inventories
  set title = btrim(p_title),
      status = p_status,
      ai_inventory_json = v_next_json,
      updated_by = p_actor_id
  where id = p_inventory_id
  returning * into v_inventory;
  return to_jsonb(v_inventory);
end;
$$;

create or replace function public.record_inventory_response(
  p_share_id uuid,
  p_actor_id uuid,
  p_acknowledged boolean default false,
  p_position text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_share public.inventory_shares;
  v_status text;
  v_end_date date;
  v_inventory_version integer;
  v_acknowledge boolean;
  v_position_changed boolean;
  v_previous_position text;
  v_timestamp timestamptz := clock_timestamp();
begin
  if p_actor_id is null
    or (p_position is not null and p_position not in ('not_recorded', 'agrees', 'disagrees'))
    or (coalesce(p_acknowledged, false) = false and p_position is null) then
    raise exception 'Inventory response details are invalid';
  end if;

  select s.*
    into v_share
  from public.inventory_shares s
  join public.tenancies t on t.id = s.tenancy_id
  where s.id = p_share_id
    and s.revoked_at is null
    and exists (
      select 1 from public.tenancy_occupants o
      where o.tenancy_id = s.tenancy_id
        and o.user_id = p_actor_id
    )
  for update of s;
  if not found then
    raise exception 'Inventory share is unavailable to this tenant';
  end if;

  select t.status, t.end_date
    into v_status, v_end_date
  from public.tenancies t
  where t.id = v_share.tenancy_id;
  if v_status <> 'active' or (v_end_date is not null and v_end_date < current_date) then
    raise exception 'Inventory share is unavailable to this tenant';
  end if;

  select coalesce((i.ai_inventory_json ->> 'version')::integer, 1)
    into v_inventory_version
  from public.inventories i
  where i.id = v_share.inventory_id
    and i.status <> 'archived';
  if not found then
    raise exception 'Inventory is unavailable';
  end if;

  v_acknowledge := coalesce(p_acknowledged, false)
    and v_share.receipt_acknowledged_version is distinct from v_inventory_version;
  v_previous_position := case
    when v_share.tenant_position_version = v_inventory_version then v_share.tenant_position
    else 'not_recorded'
  end;
  v_position_changed := p_position is not null and p_position is distinct from v_previous_position;

  if v_acknowledge or v_position_changed then
    update public.inventory_shares
    set receipt_acknowledged_at = case when v_acknowledge then v_timestamp else receipt_acknowledged_at end,
        receipt_acknowledged_version = case when v_acknowledge then v_inventory_version else receipt_acknowledged_version end,
        tenant_position = case when v_position_changed then p_position else tenant_position end,
        tenant_position_at = case when v_position_changed then v_timestamp else tenant_position_at end,
        tenant_position_version = case when v_position_changed then v_inventory_version else tenant_position_version end
    where id = v_share.id
    returning * into v_share;

    if v_acknowledge then
      insert into public.inventory_responses (
        share_id, inventory_id, tenancy_id, author_id, response_type,
        response_value, inventory_version, created_at
      ) values (
        v_share.id, v_share.inventory_id, v_share.tenancy_id, p_actor_id,
        'receipt_acknowledged', 'acknowledged', v_inventory_version, v_timestamp
      );
      insert into public.inventory_audit_events (
        inventory_id, tenancy_id, actor_id, event_type, event_data, created_at
      ) values (
        v_share.inventory_id, v_share.tenancy_id, p_actor_id, 'receipt_acknowledged',
        jsonb_build_object(
          'receipt_acknowledged_at', v_timestamp,
          'receipt_acknowledged_version', v_inventory_version
        ),
        v_timestamp
      );
    end if;

    if v_position_changed then
      insert into public.inventory_responses (
        share_id, inventory_id, tenancy_id, author_id, response_type,
        response_value, inventory_version, created_at
      ) values (
        v_share.id, v_share.inventory_id, v_share.tenancy_id, p_actor_id,
        'position', p_position, v_inventory_version, v_timestamp
      );
      insert into public.inventory_audit_events (
        inventory_id, tenancy_id, actor_id, event_type, event_data, created_at
      ) values (
        v_share.inventory_id, v_share.tenancy_id, p_actor_id,
        case when v_previous_position = 'not_recorded' then 'position_recorded' else 'position_changed' end,
        jsonb_build_object('tenant_position', p_position, 'tenant_position_at', v_timestamp, 'tenant_position_version', v_inventory_version),
        v_timestamp
      );
    end if;
  end if;

  return to_jsonb(v_share);
end;
$$;

create or replace function public.current_user_owns_inventory(p_inventory_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.inventories i
    join public.properties p on p.id = i.property_id
    where i.id = p_inventory_id
      and p.landlord_id = (select auth.uid())
  );
$$;

create or replace function public.current_user_can_read_inventory(p_inventory_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.inventories i
    join public.inventory_shares s on s.inventory_id = i.id
    join public.tenancy_occupants o on o.tenancy_id = s.tenancy_id
    join public.tenancies t on t.id = o.tenancy_id
    where i.id = p_inventory_id
      and s.revoked_at is null
      and o.user_id = (select auth.uid())
      and t.status = 'active'
      and i.status <> 'archived'
      and (t.end_date is null or t.end_date >= current_date)
      and (i.tenancy_id is null or i.tenancy_id = t.id)
      and (
        (t.scope = 'building' and t.building_id = i.building_id)
        or (t.scope <> 'building' and t.property_id = i.property_id)
      )
      and (
        t.scope <> 'room'
        or (
          i.room_id is not null
          and exists (
            select 1 from public.tenancy_room_assignments a
            where a.tenancy_id = t.id
              and a.room_id = i.room_id
              and a.ended_at is null
          )
        )
        or i.communal_area_id is not null
      )
  );
$$;

create or replace function public.current_user_can_read_inventory_for_tenancy(
  p_inventory_id uuid,
  p_tenancy_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.inventories i
    join public.inventory_shares s on s.inventory_id = i.id
    join public.tenancies t on t.id = s.tenancy_id
    join public.tenancy_occupants o on o.tenancy_id = t.id
    where i.id = p_inventory_id
      and t.id = p_tenancy_id
      and o.user_id = (select auth.uid())
      and s.revoked_at is null
      and t.status = 'active'
      and i.status <> 'archived'
      and (t.end_date is null or t.end_date >= current_date)
      and (i.tenancy_id is null or i.tenancy_id = t.id)
      and (
        (t.scope = 'building' and t.building_id = i.building_id)
        or (t.scope <> 'building' and t.property_id = i.property_id)
      )
      and (
        t.scope <> 'room'
        or (
          i.room_id is not null
          and exists (
            select 1 from public.tenancy_room_assignments a
            where a.tenancy_id = t.id
              and a.room_id = i.room_id
              and a.ended_at is null
          )
        )
        or i.communal_area_id is not null
      )
  );
$$;

revoke all on function public.validate_inventory_relationships() from public, anon, authenticated;
revoke all on function public.record_inventory_version() from public, anon, authenticated;
revoke all on function public.save_inventory_revision(uuid, uuid, integer, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.record_inventory_response(uuid, uuid, boolean, text) from public, anon, authenticated;
revoke all on function public.current_user_owns_inventory(uuid) from public, anon;
revoke all on function public.current_user_can_read_inventory(uuid) from public, anon;
revoke all on function public.current_user_can_read_inventory_for_tenancy(uuid, uuid) from public, anon;
grant execute on function public.save_inventory_revision(uuid, uuid, integer, text, text, jsonb) to service_role;
grant execute on function public.record_inventory_response(uuid, uuid, boolean, text) to service_role;
grant execute on function public.current_user_owns_inventory(uuid) to authenticated;
grant execute on function public.current_user_can_read_inventory(uuid) to authenticated;
grant execute on function public.current_user_can_read_inventory_for_tenancy(uuid, uuid) to authenticated;

alter table public.inventory_audit_events
  drop constraint if exists inventory_audit_events_event_type_check;
alter table public.inventory_audit_events
  add constraint inventory_audit_events_event_type_check
  check (event_type in (
    'created', 'updated', 'shared', 'unshared', 'reviewed', 'commented',
    'receipt_acknowledged', 'position_recorded', 'position_changed'
  ));

create or replace function public.prevent_inventory_delete()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user in ('service_role', 'postgres') then
    return old;
  end if;
  raise exception 'Inventories are archived, not hard deleted';
end;
$$;

drop trigger if exists prevent_inventory_delete on public.inventories;
create trigger prevent_inventory_delete
before delete on public.inventories
for each row execute function public.prevent_inventory_delete();

drop trigger if exists prevent_inventory_share_delete on public.inventory_shares;
create trigger prevent_inventory_share_delete
before delete on public.inventory_shares
for each row execute function public.prevent_inventory_delete();
revoke all on function public.prevent_inventory_delete() from public, anon, authenticated;

drop policy if exists inventories_landlord_read on public.inventories;
drop policy if exists inventories_tenant_read on public.inventories;
create policy inventories_landlord_read on public.inventories
for select to authenticated
using (public.current_user_owns_inventory(inventories.id));
create policy inventories_tenant_read on public.inventories
for select to authenticated
using (public.current_user_can_read_inventory(inventories.id));

drop policy if exists inventory_shares_landlord_read on public.inventory_shares;
create policy inventory_shares_landlord_read on public.inventory_shares
for select to authenticated
using (public.current_user_owns_inventory(inventory_shares.inventory_id));
drop policy if exists inventory_shares_tenant_read on public.inventory_shares;
create policy inventory_shares_tenant_read on public.inventory_shares
for select to authenticated
using (
  public.current_user_can_read_inventory_for_tenancy(
    inventory_shares.inventory_id,
    inventory_shares.tenancy_id
  )
);

drop policy if exists inventory_comments_landlord_read on public.inventory_comments;
create policy inventory_comments_landlord_read on public.inventory_comments
for select to authenticated
using (public.current_user_owns_inventory(inventory_comments.inventory_id));
drop policy if exists inventory_comments_tenant_read on public.inventory_comments;
create policy inventory_comments_tenant_read on public.inventory_comments
for select to authenticated
using (
  public.current_user_can_read_inventory_for_tenancy(
    inventory_comments.inventory_id,
    inventory_comments.tenancy_id
  )
);
drop policy if exists inventory_comments_tenant_insert on public.inventory_comments;
create policy inventory_comments_tenant_insert on public.inventory_comments
for insert to authenticated
with check (
  author_id = (select auth.uid())
  and public.current_user_can_read_inventory_for_tenancy(
    inventory_comments.inventory_id,
    inventory_comments.tenancy_id
  )
  and inventory_comments.inventory_version >= (
    select s.shared_version
    from public.inventory_shares s
    where s.inventory_id = inventory_comments.inventory_id
      and s.tenancy_id = inventory_comments.tenancy_id
      and s.revoked_at is null
  )
);

drop policy if exists inventory_audit_events_landlord_read on public.inventory_audit_events;
create policy inventory_audit_events_landlord_read on public.inventory_audit_events
for select to authenticated
using (public.current_user_owns_inventory(inventory_audit_events.inventory_id));
drop policy if exists inventory_audit_events_tenant_read on public.inventory_audit_events;
create policy inventory_audit_events_tenant_read on public.inventory_audit_events
for select to authenticated
using (
  inventory_audit_events.tenancy_id is not null
  and public.current_user_can_read_inventory_for_tenancy(
    inventory_audit_events.inventory_id,
    inventory_audit_events.tenancy_id
  )
);

drop policy if exists inventory_versions_landlord_read on public.inventory_versions;
create policy inventory_versions_landlord_read on public.inventory_versions
for select to authenticated
using (public.current_user_owns_inventory(inventory_versions.inventory_id));
drop policy if exists inventory_responses_landlord_read on public.inventory_responses;
create policy inventory_responses_landlord_read on public.inventory_responses
for select to authenticated
using (public.current_user_owns_inventory(inventory_responses.inventory_id));
drop policy if exists inventory_responses_author_read on public.inventory_responses;
create policy inventory_responses_author_read on public.inventory_responses
for select to authenticated
using (author_id = (select auth.uid()));

revoke all on public.inventories, public.inventory_shares, public.inventory_comments,
  public.inventory_audit_events, public.inventory_versions, public.inventory_responses
  from anon, authenticated;
grant select on public.inventory_shares, public.inventory_audit_events,
  public.inventory_responses to authenticated;
grant all on public.inventories, public.inventory_shares, public.inventory_comments,
  public.inventory_audit_events, public.inventory_versions, public.inventory_responses
  to service_role;

commit;
