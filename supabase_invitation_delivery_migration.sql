-- Additive invitation delivery metadata migration.
-- Preserves existing invitations and occupants.

alter table public.tenancy_invitations
  add column if not exists email_status text not null default 'not_sent'
  check (email_status in ('not_sent', 'sent', 'failed'));

alter table public.tenancy_invitations
  add column if not exists email_error text;

alter table public.tenancy_invitations
  add column if not exists email_sent_at timestamptz;

create unique index if not exists uq_pending_invitation_per_occupant
  on public.tenancy_invitations(occupant_id)
  where status = 'pending';
