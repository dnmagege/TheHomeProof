-- Sprint 2 account roles, tenancy history access, and atomic tenancy invitations.
-- Adds relationship metadata without deleting or rewriting existing tenancy data.

create table if not exists public.profile_roles (
  user_id uuid not null references public.profiles(id) on delete cascade,
  role text not null check (role in ('landlord', 'tenant')),
  created_at timestamptz not null default now(),
  primary key (user_id, role)
);

insert into public.profile_roles (user_id, role)
select role_rows.user_id, role_rows.role
from (
  select p.id as user_id, p.role
  from public.profiles p
  where p.role in ('landlord', 'tenant')
  union
  select t.landlord_id, 'landlord'
  from public.tenancies t
  union
  select p.landlord_id, 'landlord'
  from public.properties p
  union
  select b.landlord_id, 'landlord'
  from public.buildings b
  union
  select t.tenant_id, 'tenant'
  from public.tenancies t
  where t.tenant_id is not null
  union
  select o.user_id, 'tenant'
  from public.tenancy_occupants o
  where o.user_id is not null
) role_rows
on conflict (user_id, role) do nothing;

alter table public.profile_roles enable row level security;
drop policy if exists "users_read_own_profile_roles" on public.profile_roles;
create policy "users_read_own_profile_roles" on public.profile_roles
  for select to authenticated
  using (user_id = auth.uid());
grant select on public.profile_roles to authenticated;
grant all on public.profile_roles to service_role;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email, name, role)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'name', ''),
    'tenant'
  );
  return new;
end;
$$;

alter function public.handle_new_user() owner to postgres;

create or replace function public.current_user_can_read_tenancy_history(tenancy_uuid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.tenancy_occupants o
    where o.tenancy_id = tenancy_uuid
      and o.user_id = auth.uid()
  );
$$;

alter function public.current_user_can_read_tenancy_history(uuid) owner to postgres;
revoke all on function public.current_user_can_read_tenancy_history(uuid) from public, anon;
grant execute on function public.current_user_can_read_tenancy_history(uuid) to authenticated;

drop policy if exists "tenants_read_linked_tenancies" on public.tenancies;
create policy "tenants_read_linked_tenancies" on public.tenancies
  for select to authenticated
  using (public.current_user_can_read_tenancy_history(id));

create unique index if not exists uq_tenancy_occupants_email_ci
  on public.tenancy_occupants (tenancy_id, lower(btrim(email)));

create or replace function public.accept_tenancy_invitation(
  p_token_hash text,
  p_user_id uuid,
  p_user_email text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation public.tenancy_invitations%rowtype;
  v_tenancy public.tenancies%rowtype;
  v_occupant public.tenancy_occupants%rowtype;
  v_rows integer;
begin
  if p_token_hash is null or p_user_id is null then
    return pg_catalog.jsonb_build_object('success', false, 'status', 400, 'error', 'Invitation and authenticated user are required');
  end if;

  select * into v_invitation
  from public.tenancy_invitations
  where token_hash = p_token_hash
  for update;
  if not found then
    return pg_catalog.jsonb_build_object('success', false, 'status', 404, 'error', 'Invitation is invalid');
  end if;
  if v_invitation.status <> 'pending' then
    return pg_catalog.jsonb_build_object('success', false, 'status', 410, 'error', 'Invitation is no longer pending');
  end if;
  if pg_catalog.lower(pg_catalog.btrim(v_invitation.email))
    <> pg_catalog.lower(pg_catalog.btrim(coalesce(p_user_email, ''))) then
    return pg_catalog.jsonb_build_object('success', false, 'status', 403, 'error', 'Invitation belongs to a different email address');
  end if;
  if v_invitation.expires_at <= pg_catalog.clock_timestamp() then
    update public.tenancy_invitations
    set status = 'expired', updated_at = pg_catalog.now()
    where id = v_invitation.id and status = 'pending';
    return pg_catalog.jsonb_build_object('success', false, 'status', 410, 'error', 'Invitation has expired');
  end if;

  select * into v_tenancy
  from public.tenancies
  where id = v_invitation.tenancy_id
  for update;
  if not found
    or v_tenancy.landlord_id <> v_invitation.created_by
    or v_tenancy.status <> 'active'
    or (v_tenancy.end_date is not null and v_tenancy.end_date < current_date) then
    return pg_catalog.jsonb_build_object('success', false, 'status', 410, 'error', 'This invitation is linked to an inactive or invalid tenancy');
  end if;

  select * into v_occupant
  from public.tenancy_occupants
  where id = v_invitation.occupant_id
  for update;
  if not found
    or v_occupant.tenancy_id <> v_tenancy.id
    or pg_catalog.lower(pg_catalog.btrim(v_occupant.email))
      <> pg_catalog.lower(pg_catalog.btrim(v_invitation.email))
    or (v_occupant.user_id is not null and v_occupant.user_id <> p_user_id)
    or (v_occupant.is_lead and v_tenancy.tenant_id is not null and v_tenancy.tenant_id <> p_user_id) then
    return pg_catalog.jsonb_build_object('success', false, 'status', 410, 'error', 'Invitation is no longer valid for this occupant');
  end if;

  perform 1 from public.profiles where id = p_user_id for update;
  if not found then
    return pg_catalog.jsonb_build_object('success', false, 'status', 403, 'error', 'Authenticated profile not found');
  end if;

  update public.tenancy_invitations
  set status = 'accepted', accepted_at = pg_catalog.now(), updated_at = pg_catalog.now()
  where id = v_invitation.id and status = 'pending';
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then
    raise exception 'Invitation status changed while accepting';
  end if;

  update public.tenancy_occupants
  set user_id = p_user_id, updated_at = pg_catalog.now()
  where id = v_occupant.id
    and tenancy_id = v_tenancy.id
    and (user_id is null or user_id = p_user_id);
  get diagnostics v_rows = row_count;
  if v_rows <> 1 then
    raise exception 'Occupant assignment changed while accepting';
  end if;

  if v_occupant.is_lead then
    update public.tenancies
    set tenant_id = p_user_id
    where id = v_tenancy.id
      and status = 'active'
      and (tenant_id is null or tenant_id = p_user_id);
    get diagnostics v_rows = row_count;
    if v_rows <> 1 then
      raise exception 'Lead tenant assignment changed while accepting';
    end if;
  end if;

  insert into public.profile_roles (user_id, role)
  values (p_user_id, 'tenant')
  on conflict (user_id, role) do nothing;

  update public.profiles
  set role = 'tenant'
  where id = p_user_id
    and not exists (
      select 1 from public.profile_roles
      where user_id = p_user_id and role = 'landlord'
    );

  return pg_catalog.jsonb_build_object(
    'success', true,
    'invitation_id', v_invitation.id,
    'tenancy_id', v_tenancy.id,
    'landlord_id', v_invitation.created_by
  );
end;
$$;

alter function public.accept_tenancy_invitation(text, uuid, text) owner to postgres;
revoke all on function public.accept_tenancy_invitation(text, uuid, text) from public, anon, authenticated;
grant execute on function public.accept_tenancy_invitation(text, uuid, text) to service_role;

create or replace function public.create_tenancy_with_invitations(
  p_landlord_id uuid,
  p_scope text,
  p_property_id uuid,
  p_building_id uuid,
  p_start_date date,
  p_end_date date,
  p_rent_amount numeric,
  p_rent_frequency text,
  p_deposit_amount numeric,
  p_tenancy_type text,
  p_tenants jsonb,
  p_room_ids uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_property_building_id uuid;
  v_tenancy public.tenancies%rowtype;
  v_occupant public.tenancy_occupants%rowtype;
  v_invitation public.tenancy_invitations%rowtype;
  v_tenant jsonb;
  v_room_id uuid;
  v_email text;
  v_seen_emails text[] := array[]::text[];
  v_tenant_count integer;
  v_lead_count integer := 0;
  v_occupants jsonb := '[]'::jsonb;
  v_invitations jsonb := '[]'::jsonb;
begin
  if p_landlord_id is null or not exists (
    select 1 from public.profile_roles
    where user_id = p_landlord_id and role = 'landlord'
  ) then
    raise exception using errcode = '42501', message = 'Landlord account is not authorized';
  end if;

  if p_scope is null or p_scope not in ('standalone', 'flat_unit', 'building', 'room') then
    raise exception using errcode = '22023', message = 'Invalid tenancy scope';
  end if;
  if p_tenants is null or pg_catalog.jsonb_typeof(p_tenants) <> 'array' then
    raise exception using errcode = '22023', message = 'At least one tenant is required';
  end if;

  select pg_catalog.count(*) into v_tenant_count
  from pg_catalog.jsonb_array_elements(p_tenants);
  if v_tenant_count = 0 then
    raise exception using errcode = '22023', message = 'At least one tenant is required';
  end if;

  for v_tenant in select value from pg_catalog.jsonb_array_elements(p_tenants)
  loop
    v_email := pg_catalog.lower(pg_catalog.btrim(coalesce(v_tenant ->> 'email', '')));
    if v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
      raise exception using errcode = '22023', message = 'A valid tenant email is required';
    end if;
    if v_email = any(v_seen_emails) then
      raise exception using errcode = '22023', message = 'Duplicate tenant email in tenancy';
    end if;
    v_seen_emails := pg_catalog.array_append(v_seen_emails, v_email);

    if coalesce((v_tenant ->> 'is_lead')::boolean, false) then
      v_lead_count := v_lead_count + 1;
    end if;
    if coalesce(v_tenant ->> 'token_hash', '') !~ '^[0-9a-f]{64}$'
      or coalesce(v_tenant ->> 'expires_at', '') = ''
      or (v_tenant ->> 'expires_at')::timestamptz <= pg_catalog.clock_timestamp() then
      raise exception using errcode = '22023', message = 'A valid, unexpired invitation token is required for every tenant';
    end if;
  end loop;
  if v_lead_count <> 1 then
    raise exception using errcode = '22023', message = 'Exactly one lead tenant is required';
  end if;

  if p_scope = 'building' then
    if p_building_id is null or p_property_id is not null then
      raise exception using errcode = '22023', message = 'Whole-building tenancy requires only a building';
    end if;
    if not exists (
      select 1 from public.buildings b
      where b.id = p_building_id and b.landlord_id = p_landlord_id and b.archived_at is null
    ) then
      raise exception using errcode = '42501', message = 'Building not found, archived, or not authorized';
    end if;
  else
    if p_property_id is null then
      raise exception using errcode = '22023', message = 'Property is required for this tenancy scope';
    end if;
    select p.building_id into v_property_building_id
    from public.properties p
    where p.id = p_property_id
      and p.landlord_id = p_landlord_id
      and p.archived_at is null;
    if not found then
      raise exception using errcode = '42501', message = 'Property not found, archived, or not authorized';
    end if;
    if p_scope = 'standalone' and v_property_building_id is not null then
      raise exception using errcode = '22023', message = 'A building unit cannot have a standalone tenancy';
    end if;
    if p_scope = 'flat_unit' and (
      v_property_building_id is null or p_building_id is distinct from v_property_building_id
    ) then
      raise exception using errcode = '22023', message = 'Flat/unit tenancy must use its parent building';
    end if;
    if p_scope = 'room' and p_building_id is not null then
      raise exception using errcode = '22023', message = 'Room tenancy must use its property relationship';
    end if;
  end if;

  if p_scope = 'room' then
    if coalesce(pg_catalog.cardinality(p_room_ids), 0) = 0 then
      raise exception using errcode = '22023', message = 'At least one room is required for a room-based tenancy';
    end if;
    if (select count(distinct requested.room_id) from pg_catalog.unnest(p_room_ids) requested(room_id))
      <> pg_catalog.cardinality(p_room_ids) then
      raise exception using errcode = '22023', message = 'Duplicate room assignment in tenancy';
    end if;
    if exists (
      select 1
      from pg_catalog.unnest(p_room_ids) requested(room_id)
      left join public.rooms r on r.id = requested.room_id
      where r.id is null or r.property_id <> p_property_id or r.status = 'unavailable'
    ) then
      raise exception using errcode = '22023', message = 'Rooms must belong to this property and be available';
    end if;
    if exists (
      select 1
      from pg_catalog.unnest(p_room_ids) requested(room_id)
      join public.tenancy_room_assignments tra on tra.room_id = requested.room_id
      where tra.ended_at is null
    ) then
      raise exception using errcode = '23505', message = 'A room is already assigned to an active tenancy';
    end if;
  elsif coalesce(pg_catalog.cardinality(p_room_ids), 0) <> 0 then
    raise exception using errcode = '22023', message = 'Room assignments are only valid for room-based tenancies';
  end if;

  insert into public.tenancies (
    property_id, building_id, landlord_id, tenant_id, tenant_email,
    start_date, end_date, rent_amount, rent_frequency, deposit_amount,
    scope, tenancy_type, status
  )
  values (
    case when p_scope = 'building' then null else p_property_id end,
    case when p_scope in ('building', 'flat_unit') then p_building_id else null end,
    p_landlord_id,
    null,
    (select v.value ->> 'email' from pg_catalog.jsonb_array_elements(p_tenants) v(value)
      where coalesce((v.value ->> 'is_lead')::boolean, false) limit 1),
    p_start_date,
    p_end_date,
    p_rent_amount,
    coalesce(nullif(p_rent_frequency, ''), 'monthly'),
    p_deposit_amount,
    p_scope,
    coalesce(nullif(p_tenancy_type, ''), 'fixed'),
    'active'
  )
  returning * into v_tenancy;

  foreach v_room_id in array coalesce(p_room_ids, array[]::uuid[])
  loop
    insert into public.tenancy_room_assignments (
      tenancy_id, room_id, assigned_at, rent_amount, created_by
    )
    values (
      v_tenancy.id,
      v_room_id,
      coalesce(p_start_date::timestamptz, pg_catalog.now()),
      p_rent_amount,
      p_landlord_id
    );
  end loop;

  for v_tenant in select value from pg_catalog.jsonb_array_elements(p_tenants)
  loop
    v_email := pg_catalog.lower(pg_catalog.btrim(v_tenant ->> 'email'));
    insert into public.tenancy_occupants (
      tenancy_id, user_id, first_name, last_name, email, is_lead
    )
    values (
      v_tenancy.id,
      null,
      coalesce(pg_catalog.btrim(v_tenant ->> 'first_name'), ''),
      coalesce(pg_catalog.btrim(v_tenant ->> 'last_name'), ''),
      v_email,
      coalesce((v_tenant ->> 'is_lead')::boolean, false)
    )
    returning * into v_occupant;

    insert into public.tenancy_invitations (
      tenancy_id, occupant_id, email, token_hash, status, expires_at, created_by
    )
    values (
      v_tenancy.id,
      v_occupant.id,
      v_email,
      v_tenant ->> 'token_hash',
      'pending',
      (v_tenant ->> 'expires_at')::timestamptz,
      p_landlord_id
    )
    returning * into v_invitation;

    v_occupants := v_occupants || pg_catalog.jsonb_build_array(pg_catalog.to_jsonb(v_occupant));
    v_invitations := v_invitations || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'id', v_invitation.id,
        'occupant_id', v_invitation.occupant_id,
        'email', v_invitation.email,
        'expires_at', v_invitation.expires_at,
        'status', v_invitation.status
      )
    );
  end loop;

  return pg_catalog.jsonb_build_object(
    'tenancy', pg_catalog.to_jsonb(v_tenancy),
    'occupants', v_occupants,
    'invitations', v_invitations
  );
end;
$$;

alter function public.create_tenancy_with_invitations(
  uuid, text, uuid, uuid, date, date, numeric, text, numeric, text, jsonb, uuid[]
) owner to postgres;
revoke all on function public.create_tenancy_with_invitations(
  uuid, text, uuid, uuid, date, date, numeric, text, numeric, text, jsonb, uuid[]
) from public, anon, authenticated;
grant execute on function public.create_tenancy_with_invitations(
  uuid, text, uuid, uuid, date, date, numeric, text, numeric, text, jsonb, uuid[]
) to service_role;
