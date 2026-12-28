-- Additive tenant messaging privacy and attachment support.
-- Existing messages and conversations are preserved.

alter table public.messages
  add column if not exists read_at timestamptz,
  add column if not exists attachment_urls jsonb not null default '[]'::jsonb,
  add column if not exists conversation_key text,
  add column if not exists inspection_id uuid references public.inspections(id) on delete set null,
  add column if not exists maintenance_request_id uuid references public.maintenance_requests(id) on delete set null,
  add column if not exists updated_at timestamptz not null default now();

create index if not exists idx_messages_tenancy
  on public.messages(tenancy_id, created_at);
create index if not exists idx_messages_conversation
  on public.messages(conversation_key, created_at);
create index if not exists idx_messages_recipient_read
  on public.messages(recipient_id, read_at);

update public.messages
set conversation_key = coalesce(tenancy_id::text, property_id::text)
where conversation_key is null;

drop policy if exists "messages_select" on public.messages;
create policy "messages_select" on public.messages
for select to authenticated
using (
  sender_id = auth.uid()
  or (
    recipient_id = auth.uid()
    and exists (
      select 1 from public.tenancy_occupants o
      where o.user_id = auth.uid()
        and o.tenancy_id = messages.tenancy_id
    )
  )
  or (
    tenancy_id in (
      select t.id from public.tenancies t
      where t.landlord_id = auth.uid()
    )
  )
);

drop policy if exists "messages_insert" on public.messages;
create policy "messages_insert" on public.messages
for insert to authenticated
with check (
  sender_id = auth.uid()
  and (
    tenancy_id in (
      select t.id from public.tenancies t
      where t.landlord_id = auth.uid()
         or t.id in (
           select o.tenancy_id from public.tenancy_occupants o
           where o.user_id = auth.uid()
         )
    )
  )
);

drop policy if exists "messages_update" on public.messages;
create policy "messages_update" on public.messages
for update to authenticated
using (
  recipient_id = auth.uid()
  or sender_id = auth.uid()
)
with check (
  recipient_id = auth.uid()
  or sender_id = auth.uid()
);
