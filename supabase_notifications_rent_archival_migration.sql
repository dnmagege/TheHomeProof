-- Additive notification, rent ledger support, and property archival migration.
-- Preserves existing records and does not permanently delete properties.

alter table public.notifications
  add column if not exists read_at timestamptz,
  add column if not exists data jsonb not null default '{}'::jsonb,
  add column if not exists email_status text,
  add column if not exists email_error text,
  add column if not exists event_key text,
  add column if not exists updated_at timestamptz not null default now();

create unique index if not exists uq_notification_event_user
  on public.notifications(user_id, event_key)
  where event_key is not null;

alter table public.properties
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references public.profiles(id) on delete set null,
  add column if not exists archive_reason text;

create index if not exists idx_properties_archived on public.properties(landlord_id, archived_at);

alter table public.tenancies
  add column if not exists rent_change_history jsonb not null default '[]'::jsonb,
  add column if not exists rent_due_day integer check (rent_due_day is null or rent_due_day between 1 and 31);

alter table public.notifications enable row level security;
drop policy if exists "users_manage_own_notifications" on public.notifications;
create policy "users_manage_own_notifications" on public.notifications
for all to authenticated
using (user_id = auth.uid())
with check (user_id = auth.uid());
