-- Sprint 6: persistent rent review history and separate deposit transactions.
-- Existing payment and receipt rows are retained; client writes are restricted
-- to the authenticated API and service-role workflows.

alter table public.payments
  add column if not exists rent_period date,
  add column if not exists idempotency_key uuid,
  add column if not exists rejection_reason text,
  add column if not exists proof_path text,
  add column if not exists reviewed_by uuid references public.profiles(id) on delete set null,
  add column if not exists reviewed_at timestamptz,
  add column if not exists supersedes_payment_id uuid references public.payments(id) on delete restrict,
  add column if not exists evidence_version integer not null default 1;

update public.payments
set rent_period = date_trunc('month', coalesce(payment_date, created_at::date))::date
where rent_period is null;

alter table public.payments
  drop constraint if exists payments_status_check;
alter table public.payments
  add constraint payments_status_check
  check (status in ('pending', 'approved', 'rejected', 'cancelled'));

create unique index if not exists uq_payments_payer_idempotency_key
  on public.payments(payer_id, idempotency_key)
  where idempotency_key is not null;
create unique index if not exists uq_payments_superseded_evidence
  on public.payments(supersedes_payment_id)
  where supersedes_payment_id is not null;
create index if not exists idx_payments_tenancy_period_status
  on public.payments(tenancy_id, rent_period, status);
create unique index if not exists uq_receipts_payment_id
  on public.receipts(payment_id)
  where payment_id is not null;

create table if not exists public.payment_review_history (
  id uuid primary key default uuid_generate_v4(),
  payment_id uuid not null references public.payments(id) on delete restrict,
  tenancy_id uuid not null references public.tenancies(id) on delete restrict,
  actor_id uuid not null references public.profiles(id) on delete restrict,
  previous_status text not null,
  new_status text not null check (new_status in ('approved', 'rejected')),
  reason text,
  created_at timestamptz not null default now()
);

create index if not exists idx_payment_review_history_payment
  on public.payment_review_history(payment_id, created_at desc);

create table if not exists public.deposit_transactions (
  id uuid primary key default uuid_generate_v4(),
  tenancy_id uuid not null references public.tenancies(id) on delete restrict,
  transaction_type text not null check (transaction_type in ('received', 'refund', 'deduction')),
  amount numeric(12,2) not null check (amount > 0),
  transaction_date date not null default current_date,
  description text,
  evidence_path text,
  created_by uuid not null references public.profiles(id) on delete restrict,
  created_at timestamptz not null default now(),
  constraint deposit_transaction_evidence_owner
    check (evidence_path is null or split_part(evidence_path, '/', 1) = created_by::text)
);

create index if not exists idx_deposit_transactions_tenancy_date
  on public.deposit_transactions(tenancy_id, transaction_date, created_at);

alter table public.payment_review_history enable row level security;
alter table public.deposit_transactions enable row level security;

drop policy if exists payment_review_history_select on public.payment_review_history;
create policy payment_review_history_select on public.payment_review_history
for select to authenticated
using (
  exists (
    select 1
    from public.payments p
    join public.tenancies t on t.id = p.tenancy_id
    where p.id = payment_review_history.payment_id
      and (
        p.payer_id = (select auth.uid())
        or t.landlord_id = (select auth.uid())
        or exists (
          select 1 from public.tenancy_occupants o
          where o.tenancy_id = t.id and o.user_id = (select auth.uid())
        )
      )
  )
);

drop policy if exists deposit_transactions_select on public.deposit_transactions;
create policy deposit_transactions_select on public.deposit_transactions
for select to authenticated
using (
  exists (
    select 1 from public.tenancies t
    where t.id = deposit_transactions.tenancy_id
      and (
        t.landlord_id = (select auth.uid())
        or t.tenant_id = (select auth.uid())
        or exists (
          select 1 from public.tenancy_occupants o
          where o.tenancy_id = t.id and o.user_id = (select auth.uid())
        )
      )
  )
);

drop policy if exists payments_select on public.payments;
create policy payments_select on public.payments
for select to authenticated
using (
  payer_id = (select auth.uid())
  or exists (
    select 1 from public.tenancies t
    where t.id = payments.tenancy_id
      and t.landlord_id = (select auth.uid())
      and t.landlord_id = payments.landlord_id
  )
);

drop policy if exists receipts_select on public.receipts;
create policy receipts_select on public.receipts
for select to authenticated
using (
  recipient_id = (select auth.uid())
  or issuer_id = (select auth.uid())
  or exists (
    select 1 from public.tenancies t
    where t.id = receipts.tenancy_id and t.landlord_id = (select auth.uid())
  )
);

revoke all on public.payments, public.receipts,
  public.payment_review_history, public.deposit_transactions
  from anon, authenticated;
grant select on public.payments, public.receipts,
  public.payment_review_history, public.deposit_transactions
  to authenticated;
grant all on public.payments, public.receipts,
  public.payment_review_history, public.deposit_transactions
  to service_role;

create or replace function public.review_rent_payment(
  p_payment_id uuid,
  p_actor_id uuid,
  p_status text,
  p_rejection_reason text default null
)
returns public.payments
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_payment public.payments;
  v_landlord_id uuid;
begin
  if p_status not in ('approved', 'rejected') then
    raise exception using errcode = '22023', message = 'Invalid payment review status';
  end if;
  if p_status = 'rejected' and nullif(btrim(p_rejection_reason), '') is null then
    raise exception using errcode = '22023', message = 'A rejection reason is required';
  end if;

  select landlord_id into v_landlord_id
  from public.tenancies
  where id = (select tenancy_id from public.payments where id = p_payment_id);
  if v_landlord_id is null or v_landlord_id <> p_actor_id then
    raise exception using errcode = '42501', message = 'Only the linked landlord may review this payment';
  end if;

  update public.payments
  set status = p_status,
      rejection_reason = case when p_status = 'rejected' then btrim(p_rejection_reason) else null end,
      approved_at = case when p_status = 'approved' then now() else null end,
      approved_by = case when p_status = 'approved' then p_actor_id else null end,
      reviewed_at = now(),
      reviewed_by = p_actor_id,
      updated_at = now()
  where id = p_payment_id
    and landlord_id = p_actor_id
    and status = 'pending'
  returning * into v_payment;

  if not found then
    raise exception using errcode = '40001', message = 'Payment is no longer pending';
  end if;

  insert into public.payment_review_history (
    payment_id, tenancy_id, actor_id, previous_status, new_status, reason
  ) values (
    v_payment.id, v_payment.tenancy_id, p_actor_id, 'pending', p_status,
    case when p_status = 'rejected' then btrim(p_rejection_reason) else null end
  );

  if p_status = 'approved' then
    insert into public.receipts (
      payment_id, tenancy_id, issuer_id, recipient_id, amount, date, metadata
    ) values (
      v_payment.id, v_payment.tenancy_id, v_payment.landlord_id, v_payment.payer_id,
      v_payment.amount, coalesce(v_payment.payment_date, current_date),
      jsonb_build_object('reference', v_payment.reference)
    )
    on conflict (payment_id) where payment_id is not null do nothing;
  end if;

  return v_payment;
end;
$$;

revoke all on function public.review_rent_payment(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.review_rent_payment(uuid, uuid, text, text) to service_role;

create or replace function public.record_deposit_transaction(
  p_tenancy_id uuid,
  p_actor_id uuid,
  p_transaction_type text,
  p_amount numeric,
  p_transaction_date date,
  p_description text,
  p_evidence_path text default null
)
returns public.deposit_transactions
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_tenancy public.tenancies;
  v_received numeric(12,2);
  v_adjusted numeric(12,2);
  v_transaction public.deposit_transactions;
begin
  if p_transaction_type not in ('received', 'refund', 'deduction')
    or p_amount is null or p_amount <= 0 then
    raise exception using errcode = '22023', message = 'A valid deposit transaction type and positive amount are required';
  end if;

  select * into v_tenancy
  from public.tenancies
  where id = p_tenancy_id
  for update;
  if not found or v_tenancy.landlord_id <> p_actor_id then
    raise exception using errcode = '42501', message = 'Only the linked landlord may manage this deposit';
  end if;
  if v_tenancy.deposit_amount is null then
    raise exception using errcode = '22023', message = 'This tenancy has no agreed deposit amount';
  end if;
  if p_evidence_path is not null and split_part(p_evidence_path, '/', 1) <> p_actor_id::text then
    raise exception using errcode = '22023', message = 'Deposit evidence must belong to the authenticated landlord';
  end if;

  select coalesce(sum(case when transaction_type = 'received' then amount else 0 end), 0),
         coalesce(sum(case when transaction_type in ('refund', 'deduction') then amount else 0 end), 0)
  into v_received, v_adjusted
  from public.deposit_transactions
  where tenancy_id = p_tenancy_id;

  if p_transaction_type = 'received' and v_received + p_amount > v_tenancy.deposit_amount then
    raise exception using errcode = '22023', message = 'Recorded deposit receipts cannot exceed the agreed deposit';
  end if;
  if p_transaction_type in ('refund', 'deduction') and v_adjusted + p_amount > v_received then
    raise exception using errcode = '22023', message = 'Refunds and deductions cannot exceed the amount received';
  end if;

  insert into public.deposit_transactions (
    tenancy_id, transaction_type, amount, transaction_date, description, evidence_path, created_by
  ) values (
    p_tenancy_id, p_transaction_type, p_amount, coalesce(p_transaction_date, current_date),
    nullif(btrim(p_description), ''), p_evidence_path, p_actor_id
  )
  returning * into v_transaction;
  return v_transaction;
end;
$$;

revoke all on function public.record_deposit_transaction(uuid, uuid, text, numeric, date, text, text) from public, anon, authenticated;
grant execute on function public.record_deposit_transaction(uuid, uuid, text, numeric, date, text, text) to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'payment-evidence',
  'payment-evidence',
  false,
  20971520,
  array['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'text/plain']
)
on conflict (id) do update
set public = false,
    file_size_limit = 20971520,
    allowed_mime_types = array['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'text/plain'];

drop policy if exists payment_evidence_owner_upload on storage.objects;
create policy payment_evidence_owner_upload on storage.objects
for insert to authenticated
with check (
  bucket_id = 'payment-evidence'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);

drop policy if exists payment_evidence_owner_read on storage.objects;
create policy payment_evidence_owner_read on storage.objects
for select to authenticated
using (
  bucket_id = 'payment-evidence'
  and (storage.foldername(name))[1] = (select auth.uid())::text
);
