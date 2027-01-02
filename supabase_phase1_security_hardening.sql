-- Phase 1 security hardening
-- Requires the core schema plus tenancy, messaging, document-sharing, inventory-review,
-- and Storage privacy migrations. Validate this order in an isolated test project first.
-- This migration removes broad direct authenticated writes and preserves service-role API access.

update storage.buckets
set public = false
where id in (
  'contracts', 'documents', 'inspections', 'issues', 'maintenance',
  'property_photos', 'property-evidence', 'property-photos', 'receipts'
);

drop policy if exists auth_read_contracts on storage.objects;
drop policy if exists auth_read_documents on storage.objects;
drop policy if exists auth_read_inspections on storage.objects;
drop policy if exists auth_read_maintenance on storage.objects;
drop policy if exists auth_read_property_photos on storage.objects;
drop policy if exists auth_read_receipts on storage.objects;
drop policy if exists auth_upload_contracts on storage.objects;
drop policy if exists auth_upload_documents on storage.objects;
drop policy if exists auth_upload_inspections on storage.objects;
drop policy if exists auth_upload_maintenance on storage.objects;
drop policy if exists auth_upload_property_photos on storage.objects;
drop policy if exists auth_upload_receipts on storage.objects;
drop policy if exists public_read_property_photos on storage.objects;

drop policy if exists private_contracts_owner_upload on storage.objects;
create policy private_contracts_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'contracts'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists private_receipts_owner_upload on storage.objects;
create policy private_receipts_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'receipts'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists private_documents_owner_upload on storage.objects;
create policy private_documents_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'documents'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists private_inspections_owner_upload on storage.objects;
create policy private_inspections_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'inspections'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists private_issues_owner_upload on storage.objects;
create policy private_issues_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'issues'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists private_maintenance_owner_upload on storage.objects;
create policy private_maintenance_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'maintenance'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists private_property_photos_owner_upload on storage.objects;
create policy private_property_photos_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'property-photos'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists private_property_evidence_owner_upload on storage.objects;
create policy private_property_evidence_owner_upload
on storage.objects for insert to authenticated
with check (
  bucket_id = 'property-evidence'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists "payments_insert" on public.payments;
drop policy if exists "payments_update" on public.payments;

drop policy if exists "receipts_insert" on public.receipts;

drop policy if exists "maintenance_insert" on public.maintenance_requests;
drop policy if exists "maintenance_update" on public.maintenance_requests;

revoke insert, update, delete on public.payments from authenticated;
revoke insert, update, delete on public.receipts from authenticated;
revoke insert, update, delete on public.maintenance_requests from authenticated;
revoke all on public.contracts from authenticated;
revoke insert on public.documents from authenticated;

grant select, insert, update, delete on public.payments, public.receipts,
  public.maintenance_requests, public.contracts, public.documents, public.messages
  to service_role;

drop policy if exists "payments_select" on public.payments;
create policy "payments_select" on public.payments
for select to authenticated
using (
  payer_id = (select auth.uid())
  or landlord_id = (select auth.uid())
  or tenancy_id in (
    select id from public.tenancies
    where landlord_id = (select auth.uid())
  )
);

drop policy if exists "receipts_select" on public.receipts;
create policy "receipts_select" on public.receipts
for select to authenticated
using (
  issuer_id = (select auth.uid())
  or recipient_id = (select auth.uid())
  or tenancy_id in (
    select id from public.tenancies
    where landlord_id = (select auth.uid())
  )
);

drop policy if exists "tenants_read_linked_properties" on public.properties;
create policy "tenants_read_linked_properties" on public.properties
for select to authenticated
using (exists (
  select 1
  from public.tenancy_occupants o
  join public.tenancies t on t.id = o.tenancy_id
  where o.user_id = (select auth.uid())
    and t.property_id = properties.id
    and t.status = 'active'
    and (t.end_date is null or t.end_date >= current_date)
));

drop policy if exists "tenants_read_linked_tenancies" on public.tenancies;
create policy "tenants_read_linked_tenancies" on public.tenancies
for select to authenticated
using (
  tenancies.status = 'active'
  and (tenancies.end_date is null or tenancies.end_date >= current_date)
  and exists (
    select 1 from public.tenancy_occupants o
    where o.tenancy_id = tenancies.id
      and o.user_id = (select auth.uid())
  )
);

drop policy if exists "maintenance_select" on public.maintenance_requests;
create policy "maintenance_select" on public.maintenance_requests
for select to authenticated
using (
  property_id in (
    select id from public.properties
    where landlord_id = (select auth.uid())
  )
  or exists (
    select t.id
    from public.tenancies t
    join public.tenancy_occupants o on o.tenancy_id = t.id
    where t.id = maintenance_requests.tenancy_id
      and t.property_id = maintenance_requests.property_id
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
      and o.user_id = (select auth.uid())
  )
);

drop policy if exists "messages_select" on public.messages;
create policy "messages_select" on public.messages
for select to authenticated
using (
  exists (
    select 1
    from public.tenancies t
    where t.id = messages.tenancy_id
      and (
        t.landlord_id = (select auth.uid())
        or (
          t.status = 'active'
          and (t.end_date is null or t.end_date >= current_date)
          and exists (
            select 1 from public.tenancy_occupants o
            where o.tenancy_id = t.id
              and o.user_id = (select auth.uid())
          )
        )
      )
  )
);

drop policy if exists "messages_insert" on public.messages;
create policy "messages_insert" on public.messages
for insert to authenticated
with check (
  sender_id = (select auth.uid())
  and exists (
    select 1
    from public.tenancies t
    where t.id = messages.tenancy_id
      and (
        t.landlord_id = (select auth.uid())
        or (
          t.status = 'active'
          and (t.end_date is null or t.end_date >= current_date)
          and exists (
            select 1 from public.tenancy_occupants o
            where o.tenancy_id = t.id
              and o.user_id = (select auth.uid())
          )
        )
      )
      and (
        messages.recipient_id = t.landlord_id
        or exists (
          select 1 from public.tenancy_occupants o
          where o.tenancy_id = t.id
            and o.user_id = messages.recipient_id
        )
      )
  )
);

drop policy if exists "messages_update" on public.messages;
create policy "messages_update" on public.messages
for update to authenticated
using (exists (
  select 1
  from public.tenancies t
  where t.id = messages.tenancy_id
    and (
      t.landlord_id = (select auth.uid())
      or (
        t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
        and exists (
          select 1 from public.tenancy_occupants o
          where o.tenancy_id = t.id
            and o.user_id = (select auth.uid())
        )
      )
    )
    and (messages.recipient_id = (select auth.uid()) or messages.sender_id = (select auth.uid()))
))
with check (exists (
  select 1
  from public.tenancies t
  where t.id = messages.tenancy_id
    and (
      t.landlord_id = (select auth.uid())
      or (
        t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
        and exists (
          select 1 from public.tenancy_occupants o
          where o.tenancy_id = t.id
            and o.user_id = (select auth.uid())
        )
      )
    )
    and (messages.recipient_id = (select auth.uid()) or messages.sender_id = (select auth.uid()))
));

create or replace function public.guard_message_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(current_setting('request.jwt.claim.role', true), '') in ('service_role', 'postgres') then
    return new;
  end if;
  if new.property_id is distinct from old.property_id
    or new.tenancy_id is distinct from old.tenancy_id
    or new.sender_id is distinct from old.sender_id
    or new.recipient_id is distinct from old.recipient_id
    or new.id is distinct from old.id
    or new.created_at is distinct from old.created_at
    or new.content is distinct from old.content
    or new.message_type is distinct from old.message_type
    or new.metadata is distinct from old.metadata
    or new.attachment_urls is distinct from old.attachment_urls
    or new.maintenance_request_id is distinct from old.maintenance_request_id
    or new.inspection_id is distinct from old.inspection_id
    or new.conversation_key is distinct from old.conversation_key
  then
    raise exception 'Only read state may be changed directly';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_message_mutation on public.messages;
create trigger guard_message_mutation
before update on public.messages
for each row execute function public.guard_message_mutation();

create or replace function public.guard_maintenance_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(current_setting('request.jwt.claim.role', true), '') in ('service_role', 'postgres') then
    return new;
  end if;
  raise exception 'Maintenance requests may only be updated through the authorized API';
end;
$$;

drop trigger if exists guard_maintenance_mutation on public.maintenance_requests;
create trigger guard_maintenance_mutation
before update on public.maintenance_requests
for each row execute function public.guard_maintenance_mutation();

drop policy if exists "documents_select" on public.documents;
drop policy if exists "tenants_read_linked_documents" on public.documents;
drop policy if exists "landlords_manage_documents" on public.documents;
drop policy if exists "documents_insert" on public.documents;
drop policy if exists documents_insert_scoped on public.documents;
drop policy if exists documents_select_scoped on public.documents;
create policy documents_select_scoped
on public.documents for select to authenticated
using (
  user_id = (select auth.uid())
  or exists (
    select 1
    from public.properties p
    where p.id = documents.property_id
      and p.landlord_id = (select auth.uid())
  )
  or exists (
    select 1
    from public.tenancies t
    where t.id = documents.tenancy_id
      and t.landlord_id = (select auth.uid())
  )
  or (
    documents.shared_with_tenant = true
    and exists (
      select 1
      from public.tenancy_occupants o
      join public.tenancies t on t.id = o.tenancy_id
      where o.user_id = (select auth.uid())
        and t.status = 'active'
        and (t.end_date is null or t.end_date >= current_date)
        and (
          (documents.tenancy_id is not null and t.id = documents.tenancy_id)
          or (
            documents.tenancy_id is null
            and documents.property_id is not null
            and t.property_id = documents.property_id
          )
        )
    )
  )
);

create or replace function public.guard_document_storage_path()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  service_request boolean;
begin
  service_request := coalesce(current_setting('request.jwt.claim.role', true), '') in ('service_role', 'postgres');
  if service_request then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.user_id is distinct from (select auth.uid()) then
      raise exception 'Document owner must match the authenticated user';
    end if;
    if new.file_path is not null
      and (storage.foldername(new.file_path))[1] is distinct from (select auth.uid())::text
    then
      raise exception 'Document path must belong to the authenticated user';
    end if;
    if new.file_url is not null then
      raise exception 'Use an owned private storage path for document files';
    end if;
  else
    if new.user_id is distinct from old.user_id then
      raise exception 'Document owner cannot be changed';
    end if;
    if new.file_path is distinct from old.file_path
      and new.file_path is not null
      and (
        new.user_id is distinct from (select auth.uid())
        or (storage.foldername(new.file_path))[1] is distinct from (select auth.uid())::text
      )
    then
      raise exception 'Replacement document path must belong to the authenticated owner';
    end if;
    if new.file_url is distinct from old.file_url and new.file_url is not null then
      raise exception 'Use an owned private storage path for document files';
    end if;
  end if;
  if new.tenancy_id is not null and not exists (
    select 1
    from public.tenancies t
    where t.id = new.tenancy_id
      and (
        t.landlord_id = (select auth.uid())
        or (
          t.status = 'active'
          and (t.end_date is null or t.end_date >= current_date)
          and exists (
            select 1 from public.tenancy_occupants o
            where o.tenancy_id = t.id
              and o.user_id = (select auth.uid())
          )
        )
      )
  ) then
    raise exception 'Document access requires an owned or active linked tenancy';
  end if;
  return new;
end;
$$;

drop policy if exists documents_update_landlord on public.documents;
create policy documents_update_landlord
on public.documents for update to authenticated
using (
  exists (
    select 1 from public.properties p
    where p.id = documents.property_id
      and p.landlord_id = (select auth.uid())
  )
  or exists (
    select 1 from public.tenancies t
    where t.id = documents.tenancy_id
      and t.landlord_id = (select auth.uid())
  )
)
with check (
  exists (
    select 1 from public.properties p
    where p.id = documents.property_id
      and p.landlord_id = (select auth.uid())
  )
  or exists (
    select 1 from public.tenancies t
    where t.id = documents.tenancy_id
      and t.landlord_id = (select auth.uid())
  )
);

drop policy if exists documents_delete_owner_or_landlord on public.documents;
create policy documents_delete_owner_or_landlord
on public.documents for delete to authenticated
using (
  user_id = (select auth.uid())
  or exists (
    select 1 from public.properties p
    where p.id = documents.property_id
      and p.landlord_id = (select auth.uid())
  )
  or exists (
    select 1 from public.tenancies t
    where t.id = documents.tenancy_id
      and t.landlord_id = (select auth.uid())
  )
);

drop trigger if exists guard_document_storage_path on public.documents;
create trigger guard_document_storage_path
before insert or update on public.documents
for each row execute function public.guard_document_storage_path();

create or replace function public.guard_contract_storage_path()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(current_setting('request.jwt.claim.role', true), '') in ('service_role', 'postgres') then
    return new;
  end if;
  if new.file_path is not null
    and (storage.foldername(new.file_path))[1] is distinct from (select auth.uid())::text
  then
    raise exception 'Contract path must belong to the authenticated user';
  end if;
  if (tg_op = 'INSERT' and new.file_url is not null)
    or (tg_op = 'UPDATE' and new.file_url is distinct from old.file_url and new.file_url is not null)
  then
    raise exception 'Use an owned private storage path for contract files';
  end if;
  if not exists (
    select 1 from public.tenancies t
    where t.id = new.tenancy_id
      and (
        t.landlord_id = (select auth.uid())
        or (
          t.status = 'active'
          and (t.end_date is null or t.end_date >= current_date)
          and exists (
            select 1 from public.tenancy_occupants o
            where o.tenancy_id = t.id
              and o.user_id = (select auth.uid())
          )
        )
      )
  ) then
    raise exception 'Contract access requires an owned or active linked tenancy';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_contract_storage_path on public.contracts;
create trigger guard_contract_storage_path
before insert or update on public.contracts
for each row execute function public.guard_contract_storage_path();

drop policy if exists inventory_audit_events_tenant_read on public.inventory_audit_events;
create policy inventory_audit_events_tenant_read on public.inventory_audit_events
for select to authenticated
using (
  inventory_audit_events.tenancy_id is not null
  and exists (
    select 1
    from public.tenancy_occupants o
    join public.tenancies t on t.id = o.tenancy_id
    join public.inventory_shares s on s.tenancy_id = o.tenancy_id
    where o.user_id = (select auth.uid())
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
      and s.inventory_id = inventory_audit_events.inventory_id
      and s.tenancy_id = inventory_audit_events.tenancy_id
  )
);

drop policy if exists inventory_comments_tenant_insert on public.inventory_comments;
create policy inventory_comments_tenant_insert on public.inventory_comments
for insert to authenticated
with check (
  author_id = (select auth.uid())
  and exists (
    select 1
    from public.tenancy_occupants o
    join public.tenancies t on t.id = o.tenancy_id
    where o.tenancy_id = inventory_comments.tenancy_id
      and o.user_id = (select auth.uid())
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  )
  and exists (
    select 1
    from public.inventory_shares s
    where s.inventory_id = inventory_comments.inventory_id
      and s.tenancy_id = inventory_comments.tenancy_id
  )
);

drop policy if exists inventory_shares_tenant_read on public.inventory_shares;
create policy inventory_shares_tenant_read on public.inventory_shares
for select to authenticated
using (
  exists (
    select 1
    from public.tenancy_occupants o
    join public.tenancies t on t.id = o.tenancy_id
    where o.tenancy_id = inventory_shares.tenancy_id
      and o.user_id = (select auth.uid())
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  )
);

drop policy if exists inventory_comments_tenant_read on public.inventory_comments;
create policy inventory_comments_tenant_read on public.inventory_comments
for select to authenticated
using (
  exists (
    select 1
    from public.tenancy_occupants o
    join public.tenancies t on t.id = o.tenancy_id
    where o.tenancy_id = inventory_comments.tenancy_id
      and o.user_id = (select auth.uid())
      and t.status = 'active'
      and (t.end_date is null or t.end_date >= current_date)
  )
);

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
  v_profile_id uuid;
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

  select id into v_profile_id
  from public.profiles
  where id = p_user_id
  for update;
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

  update public.profiles
  set role = 'tenant'
  where id = p_user_id;

  return pg_catalog.jsonb_build_object(
    'success', true,
    'invitation_id', v_invitation.id,
    'tenancy_id', v_tenancy.id,
    'landlord_id', v_invitation.created_by
  );
end;
$$;

revoke all on function public.accept_tenancy_invitation(text, uuid, text) from public;
revoke all on function public.accept_tenancy_invitation(text, uuid, text) from anon, authenticated;
grant execute on function public.accept_tenancy_invitation(text, uuid, text) to service_role;

do $$
begin
  if exists (
    select payment_id
    from public.receipts
    where payment_id is not null
    group by payment_id
    having count(*) > 1
  ) then
    raise exception 'Duplicate payment receipts exist; review them before adding payment receipt uniqueness';
  end if;
end;
$$;

create unique index if not exists uq_receipts_payment_id
  on public.receipts(payment_id)
  where payment_id is not null;
