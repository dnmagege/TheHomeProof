-- Sprint 2 corrective permissions: keep role membership and profile identity
-- changes server-controlled while retaining authenticated self-read/profile edits.

begin;

revoke all on table public.profile_roles from public, anon, authenticated;
grant select on table public.profile_roles to authenticated;
grant all on table public.profile_roles to service_role;

revoke all on table public.profiles from public, anon, authenticated;
grant select on table public.profiles to authenticated;
grant update (name, phone, country, avatar_url, job_title, income_range)
  on table public.profiles to authenticated;
grant all on table public.profiles to service_role;

revoke truncate, references, trigger on table
  public.profiles,
  public.profile_roles,
  public.tenancies,
  public.tenancy_occupants,
  public.tenancy_invitations,
  public.tenancy_room_assignments,
  public.properties,
  public.buildings,
  public.rooms,
  public.communal_areas
from public, anon, authenticated;

commit;
