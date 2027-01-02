-- Sprint 2 corrective access controls.
-- Relationship writes are performed through authenticated API handlers using
-- the service role; direct client access is read-only and constrained by RLS.

begin;

create unique index if not exists uq_tenancy_invitations_occupant_id
  on public.tenancy_invitations (occupant_id);

alter table public.tenancies enable row level security;
alter table public.tenancy_occupants enable row level security;
alter table public.tenancy_invitations enable row level security;
alter table public.tenancy_room_assignments enable row level security;

revoke all on table
  public.tenancies,
  public.tenancy_occupants,
  public.tenancy_invitations,
  public.tenancy_room_assignments
from public, anon, authenticated;

grant select on table
  public.tenancies,
  public.tenancy_occupants,
  public.tenancy_invitations,
  public.tenancy_room_assignments
to authenticated;

grant all on table
  public.tenancies,
  public.tenancy_occupants,
  public.tenancy_invitations,
  public.tenancy_room_assignments
to service_role;

drop policy if exists "landlords_manage_tenancies" on public.tenancies;
drop policy if exists "landlords_read_own_tenancies" on public.tenancies;
create policy "landlords_read_own_tenancies" on public.tenancies
  for select to authenticated
  using (landlord_id = auth.uid());

drop policy if exists "landlords_manage_occupants" on public.tenancy_occupants;
drop policy if exists "landlords_read_own_occupants" on public.tenancy_occupants;
create policy "landlords_read_own_occupants" on public.tenancy_occupants
  for select to authenticated
  using (exists (
    select 1
    from public.tenancies t
    where t.id = tenancy_occupants.tenancy_id
      and t.landlord_id = auth.uid()
  ));

drop policy if exists "landlords_manage_invitations" on public.tenancy_invitations;
drop policy if exists "landlords_read_own_invitations" on public.tenancy_invitations;
create policy "landlords_read_own_invitations" on public.tenancy_invitations
  for select to authenticated
  using (
    created_by = auth.uid()
    and exists (
      select 1
      from public.tenancies t
      where t.id = tenancy_invitations.tenancy_id
        and t.landlord_id = auth.uid()
    )
    and exists (
      select 1
      from public.tenancy_occupants o
      where o.id = tenancy_invitations.occupant_id
        and o.tenancy_id = tenancy_invitations.tenancy_id
    )
  );

drop policy if exists "landlords_manage_room_assignments" on public.tenancy_room_assignments;
drop policy if exists "landlords_read_own_room_assignments" on public.tenancy_room_assignments;
create policy "landlords_read_own_room_assignments" on public.tenancy_room_assignments
  for select to authenticated
  using (exists (
    select 1
    from public.tenancies t
    where t.id = tenancy_room_assignments.tenancy_id
      and t.landlord_id = auth.uid()
  ));

commit;
