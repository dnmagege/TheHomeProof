-- Sprint 9: tenant applications and tenancy notices
-- Additive migration: preserves existing applications, tenancies, documents and notices may be absent.

alter table public.applications
  add column if not exists landlord_id uuid references public.profiles(id) on delete set null,
  add column if not exists room_id uuid references public.properties(id) on delete set null,
  add column if not exists application_reference text,
  add column if not exists applicant_phone text,
  add column if not exists applicant_information jsonb not null default '{}'::jsonb,
  add column if not exists additional_information_requested text,
  add column if not exists withdrawn_at timestamptz,
  add column if not exists approved_at timestamptz,
  add column if not exists rejected_at timestamptz,
  add column if not exists reviewed_by uuid references public.profiles(id) on delete set null,
  add column if not exists reviewed_at timestamptz;

update public.applications a
set landlord_id = p.landlord_id
from public.properties p
where a.landlord_id is null and p.id = a.property_id;

update public.applications
set status = 'under_review'
where status = 'reviewing';

update public.applications
set status = 'rejected',
    rejected_at = coalesce(rejected_at, updated_at, created_at)
where status = 'declined';

alter table public.applications drop constraint if exists applications_status_check;
alter table public.applications
  add constraint applications_status_check
  check (status in ('draft','submitted','under_review','additional_info_requested','approved','rejected','withdrawn'));

create table if not exists public.application_history (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.applications(id) on delete cascade,
  actor_id uuid references public.profiles(id) on delete set null,
  from_status text,
  to_status text not null,
  reason text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists application_history_application_created_idx
  on public.application_history(application_id, created_at desc);

alter table public.documents
  add column if not exists application_id uuid references public.applications(id) on delete cascade,
  add column if not exists replacement_of uuid references public.documents(id) on delete set null,
  add column if not exists replacement_reason text;
create index if not exists documents_application_created_idx
  on public.documents(application_id, created_at desc);

create unique index if not exists applications_one_active_per_property_applicant
  on public.applications(applicant_id, property_id)
  where applicant_id is not null
    and status in ('draft','submitted','under_review','additional_info_requested');

alter table public.application_history enable row level security;

drop policy if exists "applications_select" on public.applications;
create policy "applications_select" on public.applications
for select to authenticated
using (
  applicant_id = (select auth.uid())
  or landlord_id = (select auth.uid())
  or property_id in (
    select p.id from public.properties p where p.landlord_id = (select auth.uid())
  )
);

drop policy if exists "applications_insert" on public.applications;
create policy "applications_insert" on public.applications
for insert to authenticated
with check (
  applicant_id = (select auth.uid())
  and landlord_id is not distinct from (
    select p.landlord_id from public.properties p where p.id = property_id
  )
);

drop policy if exists "applications_update" on public.applications;
create policy "applications_update" on public.applications
for update to authenticated
using (
  applicant_id = (select auth.uid())
  or landlord_id = (select auth.uid())
  or property_id in (
    select p.id from public.properties p where p.landlord_id = (select auth.uid())
  )
)
with check (
  applicant_id = (select auth.uid())
  or landlord_id = (select auth.uid())
  or property_id in (
    select p.id from public.properties p where p.landlord_id = (select auth.uid())
  )
);

drop policy if exists application_history_scoped on public.application_history;
create policy application_history_scoped on public.application_history
for select to authenticated
using (
  exists (
    select 1
    from public.applications a
    where a.id = application_id
      and (
        a.applicant_id = (select auth.uid())
        or a.landlord_id = (select auth.uid())
      )
  )
);

create table if not exists public.tenancy_notices (
  id uuid primary key default gen_random_uuid(),
  tenancy_id uuid not null references public.tenancies(id) on delete restrict,
  property_id uuid not null references public.properties(id) on delete restrict,
  landlord_id uuid not null references public.profiles(id) on delete restrict,
  category text not null,
  title text not null,
  message text not null,
  attachments jsonb not null default '[]'::jsonb,
  status text not null default 'draft'
    check (status in ('draft','issued','withdrawn','revised')),
  issued_at timestamptz,
  withdrawn_at timestamptz,
  withdrawal_reason text,
  replacement_of uuid references public.tenancy_notices(id) on delete set null,
  created_by uuid not null references public.profiles(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists tenancy_notices_tenancy_status_idx
  on public.tenancy_notices(tenancy_id, status, issued_at desc);
create index if not exists tenancy_notices_landlord_created_idx
  on public.tenancy_notices(landlord_id, created_at desc);

create table if not exists public.tenancy_notice_recipients (
  id uuid primary key default gen_random_uuid(),
  notice_id uuid not null references public.tenancy_notices(id) on delete cascade,
  recipient_id uuid not null references public.profiles(id) on delete restrict,
  occupant_id uuid references public.tenancy_occupants(id) on delete set null,
  delivery_status text not null default 'pending'
    check (delivery_status in ('pending','delivered','failed')),
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  unique(notice_id, recipient_id)
);
create index if not exists tenancy_notice_recipients_recipient_idx
  on public.tenancy_notice_recipients(recipient_id, notice_id);

create table if not exists public.tenancy_notice_acknowledgements (
  id uuid primary key default gen_random_uuid(),
  notice_id uuid not null references public.tenancy_notices(id) on delete cascade,
  recipient_id uuid not null references public.profiles(id) on delete restrict,
  acknowledged_at timestamptz not null default now(),
  unique(notice_id, recipient_id)
);
create index if not exists tenancy_notice_acknowledgements_notice_idx
  on public.tenancy_notice_acknowledgements(notice_id, acknowledged_at desc);

alter table public.tenancy_notices enable row level security;
alter table public.tenancy_notice_recipients enable row level security;
alter table public.tenancy_notice_acknowledgements enable row level security;

drop policy if exists tenancy_notices_scoped on public.tenancy_notices;
create policy tenancy_notices_scoped on public.tenancy_notices
for select to authenticated
using (
  landlord_id = (select auth.uid())
  or (
    status = 'issued'
    and exists (
      select 1
      from public.tenancy_notice_recipients r
      where r.notice_id = tenancy_notices.id
        and r.recipient_id = (select auth.uid())
    )
  )
);

drop policy if exists tenancy_notice_recipients_scoped on public.tenancy_notice_recipients;
create policy tenancy_notice_recipients_scoped on public.tenancy_notice_recipients
for select to authenticated
using (
  recipient_id = (select auth.uid())
  or exists (
    select 1
    from public.tenancy_notices n
    where n.id = notice_id
      and n.landlord_id = (select auth.uid())
  )
);

drop policy if exists tenancy_notice_acknowledgements_scoped on public.tenancy_notice_acknowledgements;
create policy tenancy_notice_acknowledgements_scoped on public.tenancy_notice_acknowledgements
for select to authenticated
using (
  recipient_id = (select auth.uid())
  or exists (
    select 1
    from public.tenancy_notices n
    where n.id = notice_id
      and n.landlord_id = (select auth.uid())
  )
);

revoke all on public.application_history from anon, authenticated;
revoke all on public.tenancy_notices from anon, authenticated;
revoke all on public.tenancy_notice_recipients from anon, authenticated;
revoke all on public.tenancy_notice_acknowledgements from anon, authenticated;
grant select on public.application_history to authenticated;
grant select on public.tenancy_notices to authenticated;
grant select on public.tenancy_notice_recipients to authenticated;
grant select on public.tenancy_notice_acknowledgements to authenticated;

create or replace function public.sprint9_update_application(
  p_application_id uuid,
  p_actor_id uuid,
  p_status text,
  p_reason text default null,
  p_additional_request text default null,
  p_applicant_information jsonb default null,
  p_message text default null,
  p_respond_to_request boolean default false
)
returns public.applications
language plpgsql
security definer
set search_path = public
as $$
declare
  existing public.applications%rowtype;
  updated public.applications%rowtype;
  is_landlord boolean;
  is_applicant boolean;
begin
  select * into existing
  from public.applications
  where id = p_application_id
  for update;

  if existing.id is null then
    raise exception 'Application not found';
  end if;

  is_landlord := existing.landlord_id = p_actor_id
    or exists (
      select 1
      from public.properties p
      where p.id = existing.property_id
        and p.landlord_id = p_actor_id
    );
  is_applicant := existing.applicant_id = p_actor_id;

  if not is_landlord and not is_applicant then
    raise exception 'Not authorized to update this application';
  end;

  if p_status is not null then
    if p_status not in ('submitted','under_review','additional_info_requested','approved','rejected','withdrawn') then
      raise exception 'Invalid application status';
    end if;
    if p_status = 'rejected' and coalesce(btrim(p_reason),'') = '' then
      raise exception 'A rejection reason is required';
    end if;
    if p_status = 'additional_info_requested' and coalesce(btrim(p_additional_request),'') = '' then
      raise exception 'A request for additional information is required';
    end if;
    if p_status in ('approved','rejected','under_review','additional_info_requested','submitted') and not is_landlord then
      raise exception 'Only the authorised landlord can set this application status';
    end if;
  end if;

  update public.applications
  set
    status = case
      when p_status is not null then p_status
      when p_respond_to_request and existing.status = 'additional_info_requested' then 'submitted'
      when p_status is null and p_applicant_information is null and p_message is null then status
      else status
    end,
    withdrawn_at = case when p_status = 'withdrawn' and is_applicant then now() else withdrawn_at end,
    approved_at = case when p_status = 'approved' then now() else approved_at end,
    rejected_at = case when p_status = 'rejected' then now() else rejected_at end,
    reviewed_by = case when p_status is not null and is_landlord then p_actor_id else reviewed_by end,
    reviewed_at = case when p_status is not null and is_landlord then now() else reviewed_at end,
    rejection_reason = case
      when p_status = 'rejected' then btrim(p_reason)
      else rejection_reason
    end,
    additional_information_requested = case
      when p_status = 'additional_info_requested' then btrim(p_additional_request)
      when p_respond_to_request then null
      else additional_information_requested
    end,
    applicant_information = coalesce(p_applicant_information, applicant_information),
    message = coalesce(p_message, message),
    updated_at = now()
  where id = p_application_id
  returning * into updated;

  insert into public.application_history(
    application_id, actor_id, from_status, to_status, reason, details
  )
  values (
    p_application_id,
    p_actor_id,
    existing.status,
    updated.status,
    coalesce(p_reason, p_additional_request),
    jsonb_build_object(
      'respond_to_request', coalesce(p_respond_to_request, false),
      'source', 'sprint9_rpc'
    )
  );

  return updated;
end;
$$;

revoke all on function public.sprint9_update_application(uuid, uuid, text, text, text, jsonb, text, boolean) from public, anon;
grant execute on function public.sprint9_update_application(uuid, uuid, text, text, text, jsonb, text, boolean) to authenticated, service_role;

-- Preserve direct applicant-write restrictions while allowing the server RPC to transition status.
create or replace function public.guard_application_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') = 'service_role'
    or coalesce(current_setting('request.jwt.claim.role', true), '') in ('service_role', 'postgres') then
    return new;
  end if;
  if new.applicant_id = auth.uid() then
    if new.applicant_id is distinct from old.applicant_id
      or new.property_id is distinct from old.property_id
      or new.status is distinct from old.status
      or new.document_requirements is distinct from old.document_requirements
      or new.submitted_documents is distinct from old.submitted_documents
      or new.rejection_reason is distinct from old.rejection_reason
      or new.tenancy_id is distinct from old.tenancy_id then
      raise exception 'Applicants cannot change application administration fields';
    end if;
  elsif exists (
    select 1
    from public.properties p
    where p.id = old.property_id
      and p.landlord_id = auth.uid()
  ) then
    return new;
  else
    raise exception 'Not authorized to update this application';
  end if;
  return new;
end;
$$;
