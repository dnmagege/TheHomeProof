create table if not exists public.inventory_shares (
  id uuid primary key default gen_random_uuid(),
  inventory_id uuid not null references public.inventories(id) on delete cascade,
  tenancy_id uuid not null references public.tenancies(id) on delete cascade,
  shared_by uuid not null references public.profiles(id),
  shared_at timestamptz not null default now(),
  receipt_acknowledged_at timestamptz,
  receipt_acknowledged_version integer,
  tenant_position text not null default 'not_recorded'
    check (tenant_position in ('not_recorded', 'agrees', 'disagrees')),
  tenant_position_at timestamptz,
  tenant_position_version integer,
  unique (inventory_id, tenancy_id)
);

create index if not exists inventory_shares_tenancy_idx
  on public.inventory_shares (tenancy_id, shared_at desc);

create table if not exists public.inventory_comments (
  id uuid primary key default gen_random_uuid(),
  inventory_id uuid not null references public.inventories(id) on delete cascade,
  tenancy_id uuid not null references public.tenancies(id) on delete cascade,
  author_id uuid not null references public.profiles(id),
  finding_ref text not null,
  inventory_version integer not null,
  finding_snapshot jsonb not null,
  comment_type text not null
    check (comment_type in ('comment', 'existing_defect', 'inaccuracy')),
  body text not null check (length(btrim(body)) between 1 and 5000),
  created_at timestamptz not null default now(),
  foreign key (inventory_id, tenancy_id)
    references public.inventory_shares (inventory_id, tenancy_id) on delete cascade
);

create index if not exists inventory_comments_share_idx
  on public.inventory_comments (inventory_id, tenancy_id, created_at);

create table if not exists public.inventory_audit_events (
  id uuid primary key default gen_random_uuid(),
  inventory_id uuid not null references public.inventories(id) on delete cascade,
  tenancy_id uuid references public.tenancies(id) on delete cascade,
  actor_id uuid not null references public.profiles(id),
  event_type text not null check (event_type in (
    'shared', 'reviewed', 'commented', 'receipt_acknowledged',
    'position_recorded', 'position_changed'
  )),
  event_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists inventory_audit_events_inventory_idx
  on public.inventory_audit_events (inventory_id, created_at);

alter table public.inventory_shares enable row level security;
alter table public.inventory_comments enable row level security;
alter table public.inventory_audit_events enable row level security;

drop policy if exists inventory_shares_landlord_read on public.inventory_shares;
create policy inventory_shares_landlord_read on public.inventory_shares
for select to authenticated
using (exists (
  select 1
  from public.inventories i
  join public.properties p on p.id = i.property_id
  where i.id = inventory_shares.inventory_id
    and p.landlord_id = (select auth.uid())
));

drop policy if exists inventory_shares_tenant_read on public.inventory_shares;
create policy inventory_shares_tenant_read on public.inventory_shares
for select to authenticated
using (exists (
  select 1
  from public.tenancy_occupants o
  where o.tenancy_id = inventory_shares.tenancy_id
    and o.user_id = (select auth.uid())
));

drop policy if exists inventory_comments_landlord_read on public.inventory_comments;
create policy inventory_comments_landlord_read on public.inventory_comments
for select to authenticated
using (exists (
  select 1
  from public.inventories i
  join public.properties p on p.id = i.property_id
  where i.id = inventory_comments.inventory_id
    and p.landlord_id = (select auth.uid())
));

drop policy if exists inventory_comments_tenant_read on public.inventory_comments;
create policy inventory_comments_tenant_read on public.inventory_comments
for select to authenticated
using (exists (
  select 1
  from public.tenancy_occupants o
  where o.tenancy_id = inventory_comments.tenancy_id
    and o.user_id = (select auth.uid())
));

drop policy if exists inventory_comments_tenant_insert on public.inventory_comments;
create policy inventory_comments_tenant_insert on public.inventory_comments
for insert to authenticated
with check (
  author_id = (select auth.uid())
  and exists (
    select 1
    from public.tenancy_occupants o
    where o.tenancy_id = inventory_comments.tenancy_id
      and o.user_id = (select auth.uid())
  )
  and exists (
    select 1
    from public.inventory_shares s
    where s.inventory_id = inventory_comments.inventory_id
      and s.tenancy_id = inventory_comments.tenancy_id
  )
);

drop policy if exists inventory_audit_events_landlord_read on public.inventory_audit_events;
create policy inventory_audit_events_landlord_read on public.inventory_audit_events
for select to authenticated
using (exists (
  select 1
  from public.inventories i
  join public.properties p on p.id = i.property_id
  where i.id = inventory_audit_events.inventory_id
    and p.landlord_id = (select auth.uid())
));

drop policy if exists inventory_audit_events_tenant_read on public.inventory_audit_events;
create policy inventory_audit_events_tenant_read on public.inventory_audit_events
for select to authenticated
using (
  inventory_audit_events.tenancy_id is not null
  and exists (
    select 1
    from public.tenancy_occupants o
    join public.inventory_shares s on s.tenancy_id = o.tenancy_id
    where o.user_id = (select auth.uid())
      and s.inventory_id = inventory_audit_events.inventory_id
      and s.tenancy_id = inventory_audit_events.tenancy_id
  )
);

revoke all on public.inventory_shares, public.inventory_comments, public.inventory_audit_events
  from anon, authenticated;
grant select on public.inventory_shares, public.inventory_comments, public.inventory_audit_events
  to authenticated;
grant all on public.inventory_shares, public.inventory_comments, public.inventory_audit_events
  to service_role;

create or replace function public.expire_overdue_room_assignments(p_dry_run boolean default false)
returns jsonb
language plpgsql
security definer set search_path = ''
as $$
declare
  assignment_count integer;
  invitation_count integer;
begin
  if p_dry_run then
    select count(*) into assignment_count
    from public.tenancy_room_assignments tra
    join public.tenancies t on t.id = tra.tenancy_id
    where tra.ended_at is null
      and t.status in ('ended', 'cancelled', 'draft');

    select count(*) into invitation_count
    from public.tenancy_invitations ti
    where ti.status = 'pending'
      and ti.expires_at <= now();

    return jsonb_build_object(
      'closed_assignments', assignment_count,
      'expired_invitations', invitation_count,
      'dry_run', true
    );
  end if;

  update public.tenancy_invitations ti
  set status = 'expired',
      updated_at = now()
  where ti.status = 'pending'
    and ti.expires_at <= now();
  get diagnostics invitation_count = row_count;

  update public.tenancy_room_assignments tra
  set ended_at = coalesce(tra.ended_at, now()),
      updated_at = now()
  from public.tenancies t
  where t.id = tra.tenancy_id
    and tra.ended_at is null
    and t.status in ('ended', 'cancelled', 'draft');
  get diagnostics assignment_count = row_count;

  return jsonb_build_object(
    'closed_assignments', assignment_count,
    'expired_invitations', invitation_count,
    'dry_run', false
  );
end;
$$;

drop function if exists public.expire_overdue_room_assignments();
revoke all on function public.expire_overdue_room_assignments(boolean) from public, anon, authenticated;
grant execute on function public.expire_overdue_room_assignments(boolean) to service_role;
