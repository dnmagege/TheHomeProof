-- Sprint 9 corrective migration for direct-RPC actor impersonation.
-- Additive only; does not modify or replay prior migrations.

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
  session_actor uuid;
  is_landlord boolean;
  is_applicant boolean;
begin
  session_actor := auth.uid();
  if session_actor is null then
    raise exception 'Authenticated actor is required';
  end if;
  if p_actor_id is not null and p_actor_id <> session_actor then
    raise exception 'Actor identity does not match authenticated session';
  end if;

  select * into existing
  from public.applications
  where id = p_application_id
  for update;

  if existing.id is null then
    raise exception 'Application not found';
  end if;

  is_landlord := existing.landlord_id = session_actor
    or exists (
      select 1
      from public.properties p
      where p.id = existing.property_id
        and p.landlord_id = session_actor
    );
  is_applicant := existing.applicant_id = session_actor;

  if not is_landlord and not is_applicant then
    raise exception 'Not authorized to update this application';
  end if;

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
    if p_status = 'withdrawn' and not is_applicant then
      raise exception 'Only the applicant can withdraw an application';
    end if;
  end if;

  update public.applications
  set
    status = case
      when p_status is not null then p_status
      when p_respond_to_request and existing.status = 'additional_info_requested' then 'submitted'
      else status
    end,
    withdrawn_at = case when p_status = 'withdrawn' then now() else withdrawn_at end,
    approved_at = case when p_status = 'approved' then now() else approved_at end,
    rejected_at = case when p_status = 'rejected' then now() else rejected_at end,
    reviewed_by = case when p_status is not null and is_landlord then session_actor else reviewed_by end,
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
    session_actor,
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

revoke all on function public.sprint9_update_application(uuid, uuid, text, text, text, jsonb, text, boolean)
from public, anon, authenticated;
grant execute on function public.sprint9_update_application(uuid, uuid, text, text, text, jsonb, text, boolean)
to service_role;
