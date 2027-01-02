-- Sprint 7: tenancy-scoped private messages and Realtime publication.
-- Existing messages are retained and their conversation keys are normalized
-- to the tenancy and tenant participant where that relationship is known.

alter table public.messages
  add column if not exists read_at timestamptz,
  add column if not exists conversation_key text,
  add column if not exists updated_at timestamptz not null default now();

update public.messages m
set conversation_key = m.tenancy_id::text || ':' ||
  case when m.sender_id = t.landlord_id then m.recipient_id::text else m.sender_id::text end
from public.tenancies t
where m.tenancy_id = t.id
  and m.sender_id is not null
  and m.recipient_id is not null
  and (m.conversation_key is null or m.conversation_key = m.tenancy_id::text);

create index if not exists idx_messages_thread_participants_recent
  on public.messages(tenancy_id, sender_id, recipient_id, created_at desc);
create index if not exists idx_messages_unread_recipient_tenancy
  on public.messages(recipient_id, tenancy_id)
  where read_at is null;

alter table public.messages enable row level security;

drop policy if exists "messages_select" on public.messages;
create policy "messages_select" on public.messages
for select to authenticated
using (
  exists (
    select 1
    from public.tenancies t
    where t.id = messages.tenancy_id
      and t.status <> 'draft'
      and (
        (
          t.landlord_id = (select auth.uid())
          and (
            (
              messages.sender_id = t.landlord_id
              and (
                messages.recipient_id = t.tenant_id
                or exists (
                  select 1 from public.tenancy_occupants o
                  where o.tenancy_id = t.id and o.user_id = messages.recipient_id
                )
              )
            )
            or (
              messages.recipient_id = t.landlord_id
              and (
                messages.sender_id = t.tenant_id
                or exists (
                  select 1 from public.tenancy_occupants o
                  where o.tenancy_id = t.id and o.user_id = messages.sender_id
                )
              )
            )
          )
        )
        or (
          (
            t.tenant_id = (select auth.uid())
            or exists (
              select 1 from public.tenancy_occupants o
              where o.tenancy_id = t.id and o.user_id = (select auth.uid())
            )
          )
          and (
            (
              messages.sender_id = (select auth.uid())
              and messages.recipient_id = t.landlord_id
            )
            or (
              messages.recipient_id = (select auth.uid())
              and messages.sender_id = t.landlord_id
            )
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
      and t.status <> 'draft'
      and (messages.property_id is null or messages.property_id = t.property_id)
      and (
        (
          t.landlord_id = (select auth.uid())
          and (
            messages.recipient_id = t.tenant_id
            or exists (
              select 1 from public.tenancy_occupants o
              where o.tenancy_id = t.id and o.user_id = messages.recipient_id
            )
          )
        )
        or (
          (
            t.tenant_id = (select auth.uid())
            or exists (
              select 1 from public.tenancy_occupants o
              where o.tenancy_id = t.id and o.user_id = (select auth.uid())
            )
          )
          and messages.recipient_id = t.landlord_id
        )
      )
  )
);

drop policy if exists "messages_update" on public.messages;
create policy "messages_update" on public.messages
for update to authenticated
using (
  recipient_id = (select auth.uid())
  and exists (
    select 1 from public.tenancies t
    where t.id = messages.tenancy_id
      and t.status <> 'draft'
      and (
        (t.landlord_id = (select auth.uid()) and (
          messages.sender_id = t.tenant_id
          or exists (
            select 1 from public.tenancy_occupants o
            where o.tenancy_id = t.id and o.user_id = messages.sender_id
          )
        ))
        or (
          (t.tenant_id = (select auth.uid()) or exists (
            select 1 from public.tenancy_occupants o
            where o.tenancy_id = t.id and o.user_id = (select auth.uid())
          ))
          and messages.sender_id = t.landlord_id
        )
      )
  )
)
with check (
  recipient_id = (select auth.uid())
  and exists (
    select 1 from public.tenancies t
    where t.id = messages.tenancy_id and t.status <> 'draft'
  )
);

revoke all on public.messages from anon, authenticated;
grant select on public.messages to authenticated;
grant all on public.messages to service_role;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'messages'
  ) then
    execute 'alter publication supabase_realtime add table public.messages';
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'notifications'
  ) then
    execute 'alter publication supabase_realtime add table public.notifications';
  end if;
end
$$;
