-- Sprint 8 additive agreement signing workflow.
alter table public.contracts
  add column if not exists issued_content jsonb,
  add column if not exists parent_contract_id uuid references public.contracts(id) on delete restrict,
  add column if not exists decline_reason text;

alter table public.contract_versions
  add column if not exists issued_text text,
  add column if not exists issued_at timestamptz,
  add column if not exists issued_by uuid references public.profiles(id) on delete set null;

alter table public.contracts drop constraint if exists contracts_status_check;
alter table public.contracts add constraint contracts_status_check
  check (status in ('draft','landlord_review','issued','partially_signed','tenant_signed','countersigned','declined','superseded','cancelled'));

create table if not exists public.contract_signatures (
  id uuid primary key default uuid_generate_v4(),
  contract_id uuid not null references public.contracts(id) on delete restrict,
  version integer not null check (version > 0),
  signer_id uuid references public.profiles(id) on delete set null,
  signer_role text not null check (signer_role in ('tenant','landlord')),
  signature_name text,
  signature_consent boolean not null default false,
  status text not null default 'pending' check (status in ('pending','signed','declined')),
  signed_at timestamptz,
  declined_at timestamptz,
  decline_reason text,
  created_at timestamptz not null default now(),
  unique (contract_id,version,signer_role,signer_id),
  check (
    (status='pending' and signed_at is null and declined_at is null)
    or (status='signed' and signature_name is not null and signature_consent and signed_at is not null and declined_at is null)
    or (status='declined' and declined_at is not null and decline_reason is not null and signed_at is null)
  )
);
create index if not exists idx_contract_signatures_contract_version
  on public.contract_signatures(contract_id,version,signer_role,status);
create index if not exists idx_contracts_parent on public.contracts(parent_contract_id);

update public.contracts
set issued_content=jsonb_build_object('text',coalesce(draft_text,raw_text,''),'version',version,'issued_at',issued_at,'issued_by',issued_by)
where issued_content is null and status not in ('draft','landlord_review') and coalesce(draft_text,raw_text) is not null;

insert into public.contract_versions(contract_id,version,draft_text,raw_text,ai_summary_json,file_path,changed_by,change_reason,issued_text,issued_at,issued_by)
select c.id,c.version,c.draft_text,c.raw_text,c.ai_summary_json,c.file_path,c.issued_by,
       'Existing issued agreement snapshot',c.issued_content->>'text',c.issued_at,c.issued_by
from public.contracts c where c.issued_content is not null and c.issued_at is not null
on conflict(contract_id,version) do update
set issued_text=excluded.issued_text,issued_at=excluded.issued_at,issued_by=excluded.issued_by;

insert into public.contract_signatures(contract_id,version,signer_id,signer_role,signature_name,signature_consent,status,signed_at)
select c.id,c.version,o.user_id,'tenant',
       case when o.user_id=coalesce(t.tenant_id,lead.user_id) and c.tenant_signature_name is not null and c.tenant_signature_consent and c.tenant_signed_at is not null then c.tenant_signature_name end,
       case when o.user_id=coalesce(t.tenant_id,lead.user_id) and c.tenant_signature_name is not null and c.tenant_signature_consent and c.tenant_signed_at is not null then true else false end,
       case when o.user_id=coalesce(t.tenant_id,lead.user_id) and c.tenant_signature_name is not null and c.tenant_signature_consent and c.tenant_signed_at is not null then 'signed' else 'pending' end,
       case when o.user_id=coalesce(t.tenant_id,lead.user_id) and c.tenant_signature_name is not null and c.tenant_signature_consent and c.tenant_signed_at is not null then c.tenant_signed_at end
from public.contracts c
join public.tenancies t on t.id=c.tenancy_id
join public.tenancy_occupants o on o.tenancy_id=t.id and o.user_id is not null
left join lateral (
  select lo.user_id from public.tenancy_occupants lo
  where lo.tenancy_id=t.id and lo.is_lead and lo.user_id is not null
  order by lo.created_at,lo.id limit 1
) lead on true
join public.profiles p on p.id=o.user_id and p.role='tenant'
where c.issued_content is not null and c.status not in ('draft','landlord_review','cancelled')
on conflict(contract_id,version,signer_role,signer_id) do nothing;
insert into public.contract_signatures(contract_id,version,signer_id,signer_role,signature_name,signature_consent,status,signed_at)
select c.id,c.version,t.tenant_id,'tenant',c.tenant_signature_name,
       coalesce(c.tenant_signature_consent,false),
       case when c.tenant_signature_name is not null and c.tenant_signature_consent and c.tenant_signed_at is not null then 'signed' else 'pending' end,
       case when c.tenant_signature_name is not null and c.tenant_signature_consent and c.tenant_signed_at is not null then c.tenant_signed_at end
from public.contracts c join public.tenancies t on t.id=c.tenancy_id
join public.profiles p on p.id=t.tenant_id and p.role='tenant'
where c.issued_content is not null and c.status not in ('draft','landlord_review','cancelled')
  and not exists(select 1 from public.tenancy_occupants o where o.tenancy_id=t.id and o.user_id=t.tenant_id)
on conflict(contract_id,version,signer_role,signer_id) do nothing;

insert into public.contract_signatures(contract_id,version,signer_id,signer_role,signature_name,signature_consent,status,signed_at)
select c.id,c.version,t.landlord_id,'landlord',c.landlord_signature_name,true,'signed',c.landlord_countersigned_at
from public.contracts c join public.tenancies t on t.id=c.tenancy_id
where c.landlord_countersigned_at is not null and c.landlord_signature_name is not null and c.landlord_signature_consent
on conflict(contract_id,version,signer_role,signer_id) do nothing;

alter table public.contract_signatures enable row level security;

drop policy if exists contract_landlord_tenant_select on public.contracts;
create policy contract_landlord_tenant_select on public.contracts for select to authenticated using (
  exists(select 1 from public.tenancies t where t.id=contracts.tenancy_id and (
    t.landlord_id=(select auth.uid())
    or (contracts.status not in ('draft','landlord_review') and (
      t.tenant_id=(select auth.uid())
      or exists(select 1 from public.tenancy_occupants o where o.tenancy_id=t.id and o.user_id=(select auth.uid()))
    ))
  ))
);
drop policy if exists contract_versions_read_scoped on public.contract_versions;
create policy contract_versions_read_scoped on public.contract_versions for select to authenticated using (
  exists(select 1 from public.contracts c join public.tenancies t on t.id=c.tenancy_id
    where c.id=contract_versions.contract_id and (
      t.landlord_id=(select auth.uid())
      or (contract_versions.issued_text is not null and (
        t.tenant_id=(select auth.uid())
        or exists(select 1 from public.tenancy_occupants o where o.tenancy_id=t.id and o.user_id=(select auth.uid()))
      ))
    ))
);
drop policy if exists contract_audit_read_scoped on public.contract_audit_events;
create policy contract_audit_read_scoped on public.contract_audit_events for select to authenticated using (
  exists(select 1 from public.contracts c join public.tenancies t on t.id=c.tenancy_id
    where c.id=contract_audit_events.contract_id and (
      t.landlord_id=(select auth.uid())
      or (c.status not in ('draft','landlord_review') and contract_audit_events.event_type<>'draft_edited' and (
        t.tenant_id=(select auth.uid())
        or exists(select 1 from public.tenancy_occupants o where o.tenancy_id=t.id and o.user_id=(select auth.uid()))
      ))
    ))
);
drop policy if exists contract_signatures_read_scoped on public.contract_signatures;
create policy contract_signatures_read_scoped on public.contract_signatures for select to authenticated using (
  exists(select 1 from public.contracts c join public.tenancies t on t.id=c.tenancy_id
    where c.id=contract_signatures.contract_id and (
      t.landlord_id=(select auth.uid())
      or (c.status not in ('draft','landlord_review') and (
        t.tenant_id=(select auth.uid())
        or exists(select 1 from public.tenancy_occupants o where o.tenancy_id=t.id and o.user_id=(select auth.uid()))
      ))
    ))
);
revoke insert,update,delete on public.contracts,public.contract_versions,public.contract_audit_events,public.contract_signatures from authenticated;
grant select on public.contracts,public.contract_versions,public.contract_audit_events,public.contract_signatures to authenticated;
grant all on public.contracts,public.contract_versions,public.contract_audit_events,public.contract_signatures to service_role;

create or replace function public.save_agreement_draft(p_contract_id uuid,p_actor_id uuid,p_draft_text text,p_change_reason text default 'Landlord draft revision')
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare c public.contracts%rowtype; t public.tenancies%rowtype; v_text text:=btrim(coalesce(p_draft_text,'')); v_now timestamptz:=now();
begin
  if v_text='' or length(v_text)>50000 then raise exception 'Agreement text must contain between 1 and 50000 characters' using errcode='22023'; end if;
  select * into c from public.contracts where id=p_contract_id for update;
  if not found then raise exception 'Agreement not found' using errcode='P0002'; end if;
  select * into t from public.tenancies where id=c.tenancy_id;
  if not found or t.landlord_id<>p_actor_id then raise exception 'Not authorized for this agreement' using errcode='42501'; end if;
  if c.status not in ('draft','landlord_review') or c.issued_content is not null then raise exception 'Issued agreements cannot be edited; create a revised version' using errcode='P0001'; end if;
  if coalesce(c.draft_text,c.raw_text,'')=v_text then return to_jsonb(c); end if;
  insert into public.contract_versions(contract_id,version,draft_text,raw_text,ai_summary_json,file_path,changed_by,change_reason)
  values(c.id,c.version,c.draft_text,c.raw_text,c.ai_summary_json,c.file_path,p_actor_id,coalesce(nullif(btrim(p_change_reason),''),'Landlord draft revision'))
  on conflict(contract_id,version) do nothing;
  update public.contracts set draft_text=v_text,raw_text=v_text,version=version+1,status='draft',updated_at=v_now
  where id=c.id returning * into c;
  insert into public.contract_audit_events(contract_id,actor_id,event_type,event_data)
  values(c.id,p_actor_id,'draft_edited',jsonb_build_object('version',c.version,'change_reason',coalesce(p_change_reason,'Landlord draft revision')));
  return to_jsonb(c);
end $$;

create or replace function public.issue_agreement(p_contract_id uuid,p_actor_id uuid)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare c public.contracts%rowtype; t public.tenancies%rowtype; v_text text; v_now timestamptz:=now(); v_count integer;
begin
  select * into c from public.contracts where id=p_contract_id for update;
  if not found then raise exception 'Agreement not found' using errcode='P0002'; end if;
  select * into t from public.tenancies where id=c.tenancy_id;
  if not found or t.landlord_id<>p_actor_id then raise exception 'Not authorized for this agreement' using errcode='42501'; end if;
  if t.status<>'active' or (t.end_date is not null and t.end_date<current_date) then raise exception 'Only an eligible active tenancy can receive a new agreement' using errcode='P0001'; end if;
  if c.status not in ('draft','landlord_review') or c.issued_content is not null then raise exception 'Only a private draft can be issued' using errcode='P0001'; end if;
  v_text:=btrim(coalesce(c.draft_text,c.raw_text,''));
  if v_text='' then raise exception 'Agreement draft is empty' using errcode='22023'; end if;
  insert into public.contract_signatures(contract_id,version,signer_id,signer_role)
  select distinct c.id,c.version,e.user_id,'tenant' from (
    select o.user_id from public.tenancy_occupants o join public.profiles p on p.id=o.user_id and p.role='tenant'
      where o.tenancy_id=t.id and o.user_id is not null
    union select t.tenant_id from public.profiles p where p.id=t.tenant_id and p.role='tenant'
  ) e on conflict(contract_id,version,signer_role,signer_id) do nothing;
  select count(*) into v_count from public.contract_signatures where contract_id=c.id and version=c.version and signer_role='tenant';
  if v_count=0 then raise exception 'This tenancy has no linked tenant accounts eligible to sign' using errcode='P0001'; end if;
  update public.contracts set status='issued',issued_at=v_now,issued_by=p_actor_id,
    issued_content=jsonb_build_object('text',v_text,'version',c.version,'issued_at',v_now,'issued_by',p_actor_id,'tenancy_id',t.id),
    draft_text=v_text,raw_text=v_text,updated_at=v_now where id=c.id returning * into c;
  insert into public.contract_versions(contract_id,version,draft_text,raw_text,ai_summary_json,file_path,changed_by,change_reason,issued_text,issued_at,issued_by)
  values(c.id,c.version,v_text,v_text,c.ai_summary_json,c.file_path,p_actor_id,'Issued agreement snapshot',v_text,v_now,p_actor_id)
  on conflict(contract_id,version) do update set issued_text=excluded.issued_text,issued_at=excluded.issued_at,issued_by=excluded.issued_by;
  insert into public.contract_audit_events(contract_id,actor_id,event_type,event_data)
  values(c.id,p_actor_id,'issued',jsonb_build_object('version',c.version,'issued_at',v_now,'signer_count',v_count));
  return to_jsonb(c);
end $$;

create or replace function public.respond_to_agreement(p_contract_id uuid,p_actor_id uuid,p_action text,p_signature_name text default null,p_signature_consent boolean default false,p_decline_reason text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare c public.contracts%rowtype; t public.tenancies%rowtype; s public.contract_signatures%rowtype; v_name text:=btrim(coalesce(p_signature_name,'')); v_reason text:=btrim(coalesce(p_decline_reason,'')); v_now timestamptz:=now(); v_pending integer;
begin
  select * into c from public.contracts where id=p_contract_id for update;
  if not found then raise exception 'Agreement not found' using errcode='P0002'; end if;
  select * into t from public.tenancies where id=c.tenancy_id;
  if not found or not (t.tenant_id=p_actor_id or exists(select 1 from public.tenancy_occupants o where o.tenancy_id=t.id and o.user_id=p_actor_id)) then
    raise exception 'Not authorized for this agreement' using errcode='42501';
  end if;
  if c.status not in ('issued','partially_signed') or c.issued_content is null then raise exception 'Agreement is not accepting tenant responses' using errcode='P0001'; end if;
  select * into s from public.contract_signatures where contract_id=c.id and version=c.version and signer_id=p_actor_id and signer_role='tenant' for update;
  if not found or s.status<>'pending' then raise exception 'This account has no pending signature for the agreement' using errcode='P0001'; end if;
  if p_action='sign' then
    if v_name='' or length(v_name)>200 or p_signature_consent is distinct from true then raise exception 'A typed signature name and explicit consent are required' using errcode='22023'; end if;
    update public.contract_signatures set signature_name=v_name,signature_consent=true,status='signed',signed_at=v_now where id=s.id;
    select count(*) into v_pending from public.contract_signatures where contract_id=c.id and version=c.version and signer_role='tenant' and status='pending';
    update public.contracts set status=case when v_pending=0 then 'tenant_signed' else 'partially_signed' end,
      tenant_reviewed_at=coalesce(tenant_reviewed_at,v_now),tenant_signed_at=case when v_pending=0 then v_now else tenant_signed_at end,
      tenant_signature_name=coalesce(tenant_signature_name,v_name),tenant_signature_consent=true,updated_at=v_now
      where id=c.id returning * into c;
    insert into public.contract_audit_events(contract_id,actor_id,event_type,event_data)
    values(c.id,p_actor_id,'tenant_signed',jsonb_build_object('signature_name',v_name,'version',c.version,'consent',true,'remaining_signers',v_pending));
  elsif p_action='decline' then
    if v_reason='' or length(v_reason)>2000 then raise exception 'A decline reason of at most 2000 characters is required' using errcode='22023'; end if;
    update public.contract_signatures set status='declined',declined_at=v_now,decline_reason=v_reason where id=s.id;
    update public.contracts set status='declined',decline_reason=v_reason,tenant_reviewed_at=coalesce(tenant_reviewed_at,v_now),updated_at=v_now
      where id=c.id returning * into c;
    insert into public.contract_audit_events(contract_id,actor_id,event_type,event_data)
    values(c.id,p_actor_id,'tenant_declined',jsonb_build_object('reason',v_reason,'version',c.version));
  else raise exception 'Unsupported agreement response' using errcode='22023'; end if;
  return to_jsonb(c);
end $$;

create or replace function public.countersign_agreement(p_contract_id uuid,p_actor_id uuid,p_signature_name text,p_signature_consent boolean,p_signed_file_path text)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare c public.contracts%rowtype; t public.tenancies%rowtype; v_name text:=btrim(coalesce(p_signature_name,'')); v_now timestamptz:=now();
begin
  select * into c from public.contracts where id=p_contract_id for update;
  if not found then raise exception 'Agreement not found' using errcode='P0002'; end if;
  select * into t from public.tenancies where id=c.tenancy_id;
  if not found or t.landlord_id<>p_actor_id then raise exception 'Not authorized for this agreement' using errcode='42501'; end if;
  if c.status<>'tenant_signed' or c.issued_content is null
    or not exists(select 1 from public.contract_signatures where contract_id=c.id and version=c.version and signer_role='tenant')
    or exists(select 1 from public.contract_signatures where contract_id=c.id and version=c.version and signer_role='tenant' and status<>'signed') then
    raise exception 'All eligible tenants must sign before landlord countersigning' using errcode='P0001';
  end if;
  if v_name='' or length(v_name)>200 or p_signature_consent is distinct from true then raise exception 'A typed landlord signature name and explicit consent are required' using errcode='22023'; end if;
  if split_part(coalesce(p_signed_file_path,''),'/',1)<>p_actor_id::text or split_part(p_signed_file_path,'/',2)<>c.id::text or p_signed_file_path like '%..%' then
    raise exception 'Signed agreement file path is invalid' using errcode='22023'; end if;
  insert into public.contract_signatures(contract_id,version,signer_id,signer_role,signature_name,signature_consent,status,signed_at)
  values(c.id,c.version,p_actor_id,'landlord',v_name,true,'signed',v_now);
  update public.contracts set status='countersigned',landlord_countersigned_at=v_now,landlord_signature_name=v_name,
    landlord_signature_consent=true,signed_file_path=p_signed_file_path,updated_at=v_now where id=c.id returning * into c;
  insert into public.contract_audit_events(contract_id,actor_id,event_type,event_data)
  values(c.id,p_actor_id,'landlord_countersigned',jsonb_build_object('signature_name',v_name,'version',c.version,'consent',true,'signed_file_path',p_signed_file_path));
  return to_jsonb(c);
end $$;

create or replace function public.revise_agreement(p_contract_id uuid,p_actor_id uuid,p_draft_text text default null)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare c public.contracts%rowtype; t public.tenancies%rowtype; n public.contracts%rowtype; v_text text; v_now timestamptz:=now();
begin
  select * into c from public.contracts where id=p_contract_id for update;
  if not found then raise exception 'Agreement not found' using errcode='P0002'; end if;
  select * into t from public.tenancies where id=c.tenancy_id;
  if not found or t.landlord_id<>p_actor_id then raise exception 'Not authorized for this agreement' using errcode='42501'; end if;
  if c.status in ('draft','landlord_review','cancelled','superseded') then raise exception 'This agreement cannot be revised from its current status' using errcode='P0001'; end if;
  v_text:=btrim(coalesce(p_draft_text,c.issued_content->>'text',c.draft_text,c.raw_text,''));
  if v_text='' or length(v_text)>50000 then raise exception 'Agreement text must contain between 1 and 50000 characters' using errcode='22023'; end if;
  update public.contracts set status='superseded',updated_at=v_now where id=c.id returning * into c;
  insert into public.contract_audit_events(contract_id,actor_id,event_type,event_data)
  values(c.id,p_actor_id,'superseded',jsonb_build_object('version',c.version,'superseded_at',v_now));
  insert into public.contracts(tenancy_id,raw_text,ai_summary_json,status,version,draft_text,updated_at,parent_contract_id)
  values(c.tenancy_id,v_text,c.ai_summary_json,'draft',c.version+1,v_text,v_now,c.id) returning * into n;
  insert into public.contract_audit_events(contract_id,actor_id,event_type,event_data)
  values(n.id,p_actor_id,'revised',jsonb_build_object('parent_contract_id',c.id,'version',n.version));
  return to_jsonb(n);
end $$;

create or replace function public.prevent_agreement_history_mutation()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if coalesce(current_setting('request.jwt.claim.role',true),'') in ('service_role','postgres') then
    if tg_op='DELETE' then return old; else return new; end if;
  end if;
  raise exception 'Agreement history is append-only' using errcode='55000';
end $$;
drop trigger if exists contract_versions_immutable on public.contract_versions;
create trigger contract_versions_immutable before update or delete on public.contract_versions for each row execute function public.prevent_agreement_history_mutation();
drop trigger if exists contract_audit_events_immutable on public.contract_audit_events;
create trigger contract_audit_events_immutable before update or delete on public.contract_audit_events for each row execute function public.prevent_agreement_history_mutation();

create or replace function public.guard_issued_agreement_content()
returns trigger language plpgsql security definer set search_path=public,pg_temp as $$
begin
  if old.issued_content is not null and (
    new.issued_content is distinct from old.issued_content
    or new.draft_text is distinct from old.draft_text
    or new.raw_text is distinct from old.raw_text
  ) then raise exception 'Issued agreement content is immutable; create a revised version' using errcode='55000'; end if;
  return new;
end $$;
drop trigger if exists contracts_issued_content_immutable on public.contracts;
create trigger contracts_issued_content_immutable before update on public.contracts for each row execute function public.guard_issued_agreement_content();

revoke all on function public.save_agreement_draft(uuid,uuid,text,text) from public,anon,authenticated;
revoke all on function public.issue_agreement(uuid,uuid) from public,anon,authenticated;
revoke all on function public.respond_to_agreement(uuid,uuid,text,text,boolean,text) from public,anon,authenticated;
revoke all on function public.countersign_agreement(uuid,uuid,text,boolean,text) from public,anon,authenticated;
revoke all on function public.revise_agreement(uuid,uuid,text) from public,anon,authenticated;
revoke all on function public.prevent_agreement_history_mutation() from public,anon,authenticated;
revoke all on function public.guard_issued_agreement_content() from public,anon,authenticated;
grant execute on function public.save_agreement_draft(uuid,uuid,text,text) to service_role;
grant execute on function public.issue_agreement(uuid,uuid) to service_role;
grant execute on function public.respond_to_agreement(uuid,uuid,text,text,boolean,text) to service_role;
grant execute on function public.countersign_agreement(uuid,uuid,text,boolean,text) to service_role;
grant execute on function public.revise_agreement(uuid,uuid,text) to service_role;
