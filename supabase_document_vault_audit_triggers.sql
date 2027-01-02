create or replace function public.audit_document_creation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.document_audit_events(document_id, actor_id, event_type, event_data, created_at)
  values (
    new.id,
    new.user_id,
    'created',
    jsonb_build_object('version', coalesce(new.version, 1), 'category', new.document_type),
    coalesce(new.created_at, now())
  );
  return new;
end;
$$;

create or replace function public.audit_document_share_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.document_audit_events(document_id, actor_id, event_type, event_data, created_at)
    values (
      new.document_id,
      new.shared_by,
      case when new.recipient_role = 'landlord' then 'submitted' else 'shared' end,
      jsonb_build_object(
        'share_id', new.id,
        'tenancy_id', new.tenancy_id,
        'recipient_id', new.recipient_id
      ),
      new.shared_at
    );
    return new;
  end if;

  if old.revoked_at is null and new.revoked_at is not null then
    insert into public.document_audit_events(document_id, actor_id, event_type, event_data, created_at)
    values (
      new.document_id,
      new.revoked_by,
      'unshared',
      jsonb_build_object(
        'share_id', new.id,
        'tenancy_id', new.tenancy_id,
        'recipient_id', new.recipient_id
      ),
      new.revoked_at
    );
  end if;
  return new;
end;
$$;

drop trigger if exists documents_audit_creation on public.documents;
create trigger documents_audit_creation
after insert on public.documents
for each row execute function public.audit_document_creation();

drop trigger if exists document_shares_audit_changes on public.document_shares;
create trigger document_shares_audit_changes
after insert or update of revoked_at on public.document_shares
for each row execute function public.audit_document_share_change();

revoke all on function public.audit_document_creation() from public, anon, authenticated;
revoke all on function public.audit_document_share_change() from public, anon, authenticated;
