-- Additive inspection scheduling and notification support.
-- Existing inspection records remain unchanged.

alter table public.inspections
  add column if not exists scheduled_at timestamptz,
  add column if not exists reminder_at timestamptz,
  add column if not exists status text not null default 'completed',
  add column if not exists title text,
  add column if not exists updated_at timestamptz not null default now();

alter table public.inspections
  drop constraint if exists inspections_status_check;

alter table public.inspections
  add constraint inspections_status_check
  check (status in ('scheduled','completed','cancelled','rescheduled'));

create index if not exists idx_inspections_scheduled
  on public.inspections(scheduled_at, status);
