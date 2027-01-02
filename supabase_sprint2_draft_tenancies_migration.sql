-- First-class draft tenancy storage and atomic activation.
-- Draft occupants and room selections remain staged until activation; no
-- canonical occupants, invitations, or room assignments are created early.

begin;

alter table public.tenancies
  add column if not exists draft_occupants jsonb not null default '[]'::jsonb,
  add column if not exists draft_room_ids uuid[] not null default array[]::uuid[];

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.tenancies'::regclass
      and conname = 'tenancies_draft_occupants_array_check'
  ) then
    alter table public.tenancies
      add constraint tenancies_draft_occupants_array_check
      check (pg_catalog.jsonb_typeof(draft_occupants) = 'array');
  end if;
end;
$$;

create or replace function public.save_draft_tenancy(
  p_tenancy_id uuid,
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
  p_draft_occupants jsonb,
  p_room_ids uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenancy public.tenancies%rowtype;
  v_property_building_id uuid;
  v_lead_email text;
  v_room_ids uuid[] := coalesce(p_room_ids, array[]::uuid[]);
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
  if p_draft_occupants is null or pg_catalog.jsonb_typeof(p_draft_occupants) <> 'array' then
    raise exception using errcode = '22023', message = 'Draft occupants must be an array';
  end if;
  if p_rent_amount is not null and p_rent_amount < 0 then
    raise exception using errcode = '22023', message = 'Rent must be non-negative';
  end if;
  if p_deposit_amount is not null and p_deposit_amount < 0 then
    raise exception using errcode = '22023', message = 'Deposit must be non-negative';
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
    if p_scope = 'standalone' and p_building_id is not null then
      raise exception using errcode = '22023', message = 'Standalone tenancy cannot reference a building';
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

  if (select pg_catalog.count(distinct requested.room_id)
      from pg_catalog.unnest(v_room_ids) requested(room_id))
    <> pg_catalog.cardinality(v_room_ids) then
    raise exception using errcode = '22023', message = 'Duplicate room selection in draft';
  end if;
  if p_scope = 'room' and pg_catalog.cardinality(v_room_ids) > 0 then
    if exists (
      select 1
      from pg_catalog.unnest(v_room_ids) requested(room_id)
      left join public.rooms r on r.id = requested.room_id
      where r.id is null or r.property_id <> p_property_id
    ) then
      raise exception using errcode = '42501', message = 'Draft rooms must belong to the selected property';
    end if;
  elsif p_scope <> 'room' and pg_catalog.cardinality(v_room_ids) > 0 then
    raise exception using errcode = '22023', message = 'Room selections are only valid for room-based drafts';
  end if;

  select nullif(pg_catalog.btrim(item.value ->> 'email'), '')
  into v_lead_email
  from pg_catalog.jsonb_array_elements(p_draft_occupants) as item(value)
  where coalesce((item.value ->> 'is_lead')::boolean, false)
  limit 1;

  if p_tenancy_id is null then
    insert into public.tenancies (
      property_id, building_id, landlord_id, tenant_id, tenant_email,
      start_date, end_date, rent_amount, rent_frequency, deposit_amount,
      scope, tenancy_type, status, draft_occupants, draft_room_ids
    )
    values (
      p_property_id, p_building_id, p_landlord_id, null, v_lead_email,
      p_start_date, p_end_date, p_rent_amount, coalesce(nullif(p_rent_frequency, ''), 'monthly'),
      p_deposit_amount, p_scope, coalesce(nullif(p_tenancy_type, ''), 'fixed'),
      'draft', p_draft_occupants, v_room_ids
    )
    returning * into v_tenancy;
  else
    select * into v_tenancy
    from public.tenancies
    where id = p_tenancy_id
    for update;
    if not found or v_tenancy.landlord_id <> p_landlord_id then
      raise exception using errcode = '42501', message = 'Tenancy not found or not authorized';
    end if;
    if v_tenancy.status <> 'draft' then
      raise exception using errcode = '55000', message = 'Only draft tenancies can be edited';
    end if;

    update public.tenancies
    set property_id = p_property_id,
        building_id = p_building_id,
        tenant_id = null,
        tenant_email = v_lead_email,
        start_date = p_start_date,
        end_date = p_end_date,
        rent_amount = p_rent_amount,
        rent_frequency = coalesce(nullif(p_rent_frequency, ''), 'monthly'),
        deposit_amount = p_deposit_amount,
        scope = p_scope,
        tenancy_type = coalesce(nullif(p_tenancy_type, ''), 'fixed'),
        draft_occupants = p_draft_occupants,
        draft_room_ids = v_room_ids,
        updated_at = pg_catalog.now()
    where id = p_tenancy_id
    returning * into v_tenancy;
  end if;

  return pg_catalog.jsonb_build_object('tenancy', pg_catalog.to_jsonb(v_tenancy));
end;
$$;

alter function public.save_draft_tenancy(
  uuid, uuid, text, uuid, uuid, date, date, numeric, text, numeric, text, jsonb, uuid[]
) owner to postgres;
revoke all on function public.save_draft_tenancy(
  uuid, uuid, text, uuid, uuid, date, date, numeric, text, numeric, text, jsonb, uuid[]
) from public, anon, authenticated;
grant execute on function public.save_draft_tenancy(
  uuid, uuid, text, uuid, uuid, date, date, numeric, text, numeric, text, jsonb, uuid[]
) to service_role;

create or replace function public.activate_draft_tenancy(
  p_tenancy_id uuid,
  p_landlord_id uuid,
  p_invitation_plans jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tenancy public.tenancies%rowtype;
  v_tenant jsonb;
  v_plan jsonb;
  v_occupant public.tenancy_occupants%rowtype;
  v_invitation public.tenancy_invitations%rowtype;
  v_email text;
  v_lead_email text;
  v_seen_emails text[] := array[]::text[];
  v_tenant_count integer;
  v_plan_count integer;
  v_lead_count integer := 0;
  v_occupants jsonb := '[]'::jsonb;
  v_invitations jsonb := '[]'::jsonb;
  v_property_building_id uuid;
  v_room_id uuid;
begin
  if p_landlord_id is null or not exists (
    select 1 from public.profile_roles
    where user_id = p_landlord_id and role = 'landlord'
  ) then
    raise exception using errcode = '42501', message = 'Landlord account is not authorized';
  end if;

  select * into v_tenancy
  from public.tenancies
  where id = p_tenancy_id
  for update;
  if not found or v_tenancy.landlord_id <> p_landlord_id then
    raise exception using errcode = '42501', message = 'Tenancy not found or not authorized';
  end if;
  if v_tenancy.status <> 'draft' then
    raise exception using errcode = '55000', message = 'Only draft tenancies can be activated';
  end if;
  if v_tenancy.start_date is null
    or (v_tenancy.end_date is not null and v_tenancy.end_date < v_tenancy.start_date)
    or (v_tenancy.end_date is not null and v_tenancy.end_date < current_date)
    or (v_tenancy.rent_amount is not null and v_tenancy.rent_amount < 0)
    or (v_tenancy.deposit_amount is not null and v_tenancy.deposit_amount < 0)
    or coalesce(nullif(pg_catalog.btrim(v_tenancy.tenancy_type), ''), '') = '' then
    raise exception using errcode = '22023', message = 'Tenancy dates, rent, deposit, and type must be valid before activation';
  end if;

  if v_tenancy.scope = 'building' then
    perform 1 from public.buildings b
    where b.id = v_tenancy.building_id
      and b.landlord_id = p_landlord_id
      and b.archived_at is null
    for update;
    if not found or v_tenancy.property_id is not null then
      raise exception using errcode = '42501', message = 'Building not found, archived, or not authorized';
    end if;
  else
    perform 1 from public.properties p
    where p.id = v_tenancy.property_id
      and p.landlord_id = p_landlord_id
      and p.archived_at is null
    for update;
    if not found then
      raise exception using errcode = '42501', message = 'Property not found, archived, or not authorized';
    end if;
    select p.building_id into v_property_building_id
    from public.properties p
    where p.id = v_tenancy.property_id;
    if (v_tenancy.scope = 'standalone' and v_property_building_id is not null)
      or (v_tenancy.scope = 'standalone' and v_tenancy.building_id is not null)
      or (v_tenancy.scope = 'flat_unit' and (
        v_property_building_id is null or v_tenancy.building_id is distinct from v_property_building_id
      ))
      or (v_tenancy.scope = 'room' and v_tenancy.building_id is not null) then
      raise exception using errcode = '22023', message = 'Tenancy scope and property/building relationship are inconsistent';
    end if;
    if v_property_building_id is not null then
      perform 1 from public.buildings b
      where b.id = v_property_building_id
        and b.landlord_id = p_landlord_id
        and b.archived_at is null
      for update;
      if not found then
        raise exception using errcode = '42501', message = 'Property building not found, archived, or not authorized';
      end if;
    end if;
  end if;

  select pg_catalog.count(*) into v_tenant_count
  from pg_catalog.jsonb_array_elements(v_tenancy.draft_occupants) as item(value);
  if v_tenant_count = 0 then
    raise exception using errcode = '22023', message = 'At least one valid tenant occupant is required';
  end if;
  if p_invitation_plans is null or pg_catalog.jsonb_typeof(p_invitation_plans) <> 'array' then
    raise exception using errcode = '22023', message = 'Invitation plans are required for activation';
  end if;
  select pg_catalog.count(*) into v_plan_count
  from pg_catalog.jsonb_array_elements(p_invitation_plans) as item(value);
  if v_plan_count <> v_tenant_count then
    raise exception using errcode = '22023', message = 'Every occupant must receive exactly one invitation';
  end if;

  for v_tenant in select item.value from pg_catalog.jsonb_array_elements(v_tenancy.draft_occupants) as item(value)
  loop
    v_email := pg_catalog.lower(pg_catalog.btrim(coalesce(v_tenant ->> 'email', '')));
    if v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
      raise exception using errcode = '22023', message = 'Each tenant needs a valid email address before activation';
    end if;
    if v_email = any(v_seen_emails) then
      raise exception using errcode = '22023', message = 'Duplicate tenant email in draft';
    end if;
    v_seen_emails := pg_catalog.array_append(v_seen_emails, v_email);

    if coalesce((v_tenant ->> 'is_lead')::boolean, false) then
      v_lead_count := v_lead_count + 1;
      v_lead_email := v_email;
    end if;

    select item.value into v_plan
    from pg_catalog.jsonb_array_elements(p_invitation_plans) as item(value)
    where pg_catalog.lower(pg_catalog.btrim(coalesce(item.value ->> 'email', ''))) = v_email;
    if not found
      or coalesce(v_plan ->> 'token_hash', '') !~ '^[0-9a-f]{64}$'
      or coalesce(v_plan ->> 'expires_at', '') = ''
      or (v_plan ->> 'expires_at')::timestamptz <= pg_catalog.clock_timestamp() then
      raise exception using errcode = '22023', message = 'A valid, unexpired invitation is required for every occupant';
    end if;
  end loop;
  if v_lead_count <> 1 then
    raise exception using errcode = '22023', message = 'Exactly one lead tenant is required before activation';
  end if;
  if exists (
    select 1
    from pg_catalog.jsonb_array_elements(p_invitation_plans) as item(value)
    where pg_catalog.lower(pg_catalog.btrim(coalesce(item.value ->> 'email', ''))) <> all(v_seen_emails)
  ) then
    raise exception using errcode = '22023', message = 'Invitation recipients do not match draft occupants';
  end if;
  if exists (select 1 from public.tenancy_occupants o where o.tenancy_id = v_tenancy.id)
    or exists (select 1 from public.tenancy_invitations i where i.tenancy_id = v_tenancy.id) then
    raise exception using errcode = '55000', message = 'Draft already has activated occupant or invitation records';
  end if;

  if v_tenancy.scope = 'building' then
    if exists (
      select 1 from public.tenancies t
      where t.id <> v_tenancy.id
        and t.building_id = v_tenancy.building_id
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
    ) then
      raise exception using errcode = '23505', message = 'An active tenancy already exists for this building';
    end if;
  elsif v_tenancy.scope in ('standalone', 'flat_unit') then
    if exists (
      select 1 from public.tenancies t
      where t.id <> v_tenancy.id
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
        and (
          t.property_id = v_tenancy.property_id
          or (v_tenancy.scope = 'flat_unit' and t.scope = 'building' and t.building_id = v_tenancy.building_id)
        )
    ) then
      raise exception using errcode = '23505', message = 'An active tenancy already exists for this property or building';
    end if;
  elsif v_tenancy.scope = 'room' then
    if exists (
      select 1 from public.tenancies t
      where t.id <> v_tenancy.id
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
        and (
          t.property_id = v_tenancy.property_id
          or (t.scope = 'building' and t.building_id = v_property_building_id)
        )
        and t.scope in ('standalone', 'flat_unit', 'building', 'whole_property')
    ) then
      raise exception using errcode = '23505', message = 'An active property-level tenancy already exists';
    end if;
  else
    raise exception using errcode = '22023', message = 'Invalid tenancy scope';
  end if;

  if v_tenancy.scope = 'room' then
    if pg_catalog.cardinality(v_tenancy.draft_room_ids) = 0 then
      raise exception using errcode = '22023', message = 'At least one available room is required before activation';
    end if;
    if (select pg_catalog.count(distinct requested.room_id)
        from pg_catalog.unnest(v_tenancy.draft_room_ids) requested(room_id))
      <> pg_catalog.cardinality(v_tenancy.draft_room_ids) then
      raise exception using errcode = '22023', message = 'Duplicate room selection in draft';
    end if;
    perform r.id
    from public.rooms r
    where r.id = any(v_tenancy.draft_room_ids)
    order by r.id
    for update;
    if exists (
      select 1
      from pg_catalog.unnest(v_tenancy.draft_room_ids) requested(room_id)
      left join public.rooms r on r.id = requested.room_id
      where r.id is null
        or r.property_id <> v_tenancy.property_id
        or r.archived_at is not null
        or r.status = 'unavailable'
    ) then
      raise exception using errcode = '22023', message = 'Selected rooms must be available and belong to this property';
    end if;
    if exists (
      select 1
      from pg_catalog.unnest(v_tenancy.draft_room_ids) requested(room_id)
      join public.tenancy_room_assignments tra on tra.room_id = requested.room_id
      where tra.ended_at is null
    ) then
      raise exception using errcode = '23505', message = 'A selected room is already assigned to an active tenancy';
    end if;
  elsif pg_catalog.cardinality(v_tenancy.draft_room_ids) > 0 then
    raise exception using errcode = '22023', message = 'Only room tenancies can contain room selections';
  end if;

  update public.tenancies
  set status = 'active',
      tenant_email = v_lead_email,
      updated_at = pg_catalog.now()
  where id = v_tenancy.id
  returning * into v_tenancy;

  foreach v_room_id in array coalesce(v_tenancy.draft_room_ids, array[]::uuid[])
  loop
    insert into public.tenancy_room_assignments (
      tenancy_id, room_id, assigned_at, rent_amount, created_by
    )
    values (
      v_tenancy.id, v_room_id,
      coalesce(v_tenancy.start_date::timestamptz, pg_catalog.now()),
      v_tenancy.rent_amount, p_landlord_id
    );
  end loop;

  for v_tenant in select item.value from pg_catalog.jsonb_array_elements(v_tenancy.draft_occupants) as item(value)
  loop
    v_email := pg_catalog.lower(pg_catalog.btrim(v_tenant ->> 'email'));
    select item.value into v_plan
    from pg_catalog.jsonb_array_elements(p_invitation_plans) as item(value)
    where pg_catalog.lower(pg_catalog.btrim(item.value ->> 'email')) = v_email;

    insert into public.tenancy_occupants (
      tenancy_id, user_id, first_name, last_name, email, is_lead
    )
    values (
      v_tenancy.id, null,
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
      v_tenancy.id, v_occupant.id, v_email, v_plan ->> 'token_hash',
      'pending', (v_plan ->> 'expires_at')::timestamptz, p_landlord_id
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

  update public.tenancies
  set draft_occupants = '[]'::jsonb,
      draft_room_ids = array[]::uuid[],
      updated_at = pg_catalog.now()
  where id = v_tenancy.id
  returning * into v_tenancy;

  return pg_catalog.jsonb_build_object(
    'tenancy', pg_catalog.to_jsonb(v_tenancy),
    'occupants', v_occupants,
    'invitations', v_invitations
  );
end;
$$;

alter function public.activate_draft_tenancy(uuid, uuid, jsonb) owner to postgres;
revoke all on function public.activate_draft_tenancy(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.activate_draft_tenancy(uuid, uuid, jsonb) to service_role;

commit;
