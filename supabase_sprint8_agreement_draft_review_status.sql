-- Preserve the existing editable draft/review workflow in the transactional save RPC.
drop function if exists public.save_agreement_draft(uuid, uuid, text, text);

create function public.save_agreement_draft(
  p_contract_id uuid,
  p_actor_id uuid,
  p_draft_text text,
  p_change_reason text default 'Landlord draft revision',
  p_status text default 'draft'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c public.contracts%rowtype;
  t public.tenancies%rowtype;
  v_text text := btrim(coalesce(p_draft_text, ''));
  v_now timestamptz := now();
  v_status text := coalesce(p_status, 'draft');
begin
  if v_text = '' or length(v_text) > 50000 then
    raise exception 'Agreement text must contain between 1 and 50000 characters' using errcode = '22023';
  end if;
  if v_status not in ('draft', 'landlord_review') then
    raise exception 'Draft status must be draft or landlord_review' using errcode = '22023';
  end if;

  select * into c from public.contracts where id = p_contract_id for update;
  if not found then raise exception 'Agreement not found' using errcode = 'P0002'; end if;
  select * into t from public.tenancies where id = c.tenancy_id;
  if not found or t.landlord_id <> p_actor_id then
    raise exception 'Not authorized for this agreement' using errcode = '42501';
  end if;
  if c.status not in ('draft', 'landlord_review') or c.issued_content is not null then
    raise exception 'Issued agreements cannot be edited; create a revised version' using errcode = 'P0001';
  end if;

  if coalesce(c.draft_text, c.raw_text, '') = v_text then
    if c.status = v_status then return to_jsonb(c); end if;
    update public.contracts set status = v_status, updated_at = v_now where id = c.id returning * into c;
    insert into public.contract_audit_events(contract_id, actor_id, event_type, event_data)
    values(c.id, p_actor_id, 'draft_status_changed', jsonb_build_object('version', c.version, 'status', v_status));
    return to_jsonb(c);
  end if;

  insert into public.contract_versions(contract_id, version, draft_text, raw_text, ai_summary_json, file_path, changed_by, change_reason)
  values(c.id, c.version, c.draft_text, c.raw_text, c.ai_summary_json, c.file_path, p_actor_id,
         coalesce(nullif(btrim(p_change_reason), ''), 'Landlord draft revision'))
  on conflict(contract_id, version) do nothing;
  update public.contracts
  set draft_text = v_text, raw_text = v_text, version = version + 1, status = v_status, updated_at = v_now
  where id = c.id returning * into c;
  insert into public.contract_audit_events(contract_id, actor_id, event_type, event_data)
  values(c.id, p_actor_id, 'draft_edited', jsonb_build_object('version', c.version, 'status', v_status, 'change_reason', p_change_reason));
  return to_jsonb(c);
end;
$$;

revoke all on function public.save_agreement_draft(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.save_agreement_draft(uuid, uuid, text, text, text) to service_role;
