-- Additive tenancy scope expansion.
-- Preserves existing tenancies and room assignments.

alter table public.tenancies
  add column if not exists building_id uuid references public.buildings(id) on delete set null;

alter table public.tenancies
  alter column property_id drop not null;

alter table public.tenancies
  drop constraint if exists tenancies_scope_check;

alter table public.tenancies
  add constraint tenancies_scope_check
  check (scope in ('whole_property', 'standalone', 'flat_unit', 'building', 'room'));

create index if not exists idx_tenancies_building_status
  on public.tenancies(building_id, status);

create or replace function public.validate_tenancy_scope_expansion()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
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
  if new.scope = 'flat_unit' and new.building_id is null then
    raise exception 'Flat/unit scopes require building_id';
  end if;
  return new;
end;
$$;

drop trigger if exists validate_tenancy_scope_expansion on public.tenancies;
create trigger validate_tenancy_scope_expansion
before insert or update of scope, property_id, building_id
on public.tenancies
for each row execute function public.validate_tenancy_scope_expansion();

update public.tenancies
set scope = 'standalone'
where scope = 'whole_property';
