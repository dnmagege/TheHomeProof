-- Guard rent-period approvals against over-counting and make deposit submissions
-- safe to retry without creating duplicate transaction history.

alter table public.deposit_transactions
  add column if not exists idempotency_key uuid;

create unique index if not exists uq_deposit_transactions_actor_idempotency
  on public.deposit_transactions(created_by, idempotency_key)
  where idempotency_key is not null;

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
  v_rent_amount numeric;
  v_period_paid numeric;
begin
  if p_status not in ('approved', 'rejected') then
    raise exception using errcode = '22023', message = 'Invalid payment review status';
  end if;
  if p_status = 'rejected' and nullif(btrim(p_rejection_reason), '') is null then
    raise exception using errcode = '22023', message = 'A rejection reason is required';
  end if;

  select landlord_id, rent_amount into v_landlord_id, v_rent_amount
  from public.tenancies
  where id = (select tenancy_id from public.payments where id = p_payment_id)
  for update;
  if v_landlord_id is null or v_landlord_id <> p_actor_id then
    raise exception using errcode = '42501', message = 'Only the linked landlord may review this payment';
  end if;

  select * into v_payment
  from public.payments
  where id = p_payment_id
  for update;
  if not found or v_payment.landlord_id <> p_actor_id or v_payment.status <> 'pending' then
    raise exception using errcode = '40001', message = 'Payment is no longer pending';
  end if;

  if p_status = 'approved' and v_payment.rent_period is not null and v_rent_amount is not null then
    select coalesce(sum(amount), 0) into v_period_paid
    from public.payments
    where tenancy_id = v_payment.tenancy_id
      and rent_period = v_payment.rent_period
      and status = 'approved'
      and id <> v_payment.id;
    if v_period_paid + v_payment.amount > v_rent_amount then
      raise exception using errcode = '22023', message = 'Approved evidence would exceed the scheduled rent for this period';
    end if;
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
  returning * into v_payment;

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

create or replace function public.record_deposit_transaction(
  p_tenancy_id uuid,
  p_actor_id uuid,
  p_transaction_type text,
  p_amount numeric,
  p_transaction_date date,
  p_description text,
  p_evidence_path text,
  p_idempotency_key uuid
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
  v_existing public.deposit_transactions;
  v_transaction public.deposit_transactions;
  v_description text := nullif(btrim(p_description), '');
  v_date date := coalesce(p_transaction_date, current_date);
begin
  if p_transaction_type not in ('received', 'refund', 'deduction')
    or p_amount is null or p_amount <= 0 or p_idempotency_key is null then
    raise exception using errcode = '22023', message = 'A valid transaction type, positive amount, and idempotency key are required';
  end if;

  select * into v_existing
  from public.deposit_transactions
  where created_by = p_actor_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.tenancy_id = p_tenancy_id
      and v_existing.transaction_type = p_transaction_type
      and v_existing.amount = p_amount
      and v_existing.transaction_date = v_date
      and v_existing.description is not distinct from v_description
      and v_existing.evidence_path is not distinct from p_evidence_path then
      return v_existing;
    end if;
    raise exception using errcode = '23505', message = 'Idempotency key was already used for a different deposit transaction';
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

  select * into v_existing
  from public.deposit_transactions
  where created_by = p_actor_id and idempotency_key = p_idempotency_key;
  if found then
    if v_existing.tenancy_id = p_tenancy_id
      and v_existing.transaction_type = p_transaction_type
      and v_existing.amount = p_amount
      and v_existing.transaction_date = v_date
      and v_existing.description is not distinct from v_description
      and v_existing.evidence_path is not distinct from p_evidence_path then
      return v_existing;
    end if;
    raise exception using errcode = '23505', message = 'Idempotency key was already used for a different deposit transaction';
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
    tenancy_id, transaction_type, amount, transaction_date, description, evidence_path, created_by, idempotency_key
  ) values (
    p_tenancy_id, p_transaction_type, p_amount, v_date, v_description, p_evidence_path, p_actor_id, p_idempotency_key
  )
  on conflict (created_by, idempotency_key) where idempotency_key is not null do nothing
  returning * into v_transaction;

  if not found then
    select * into v_existing
    from public.deposit_transactions
    where created_by = p_actor_id and idempotency_key = p_idempotency_key;
    if v_existing.tenancy_id = p_tenancy_id
      and v_existing.transaction_type = p_transaction_type
      and v_existing.amount = p_amount
      and v_existing.transaction_date = v_date
      and v_existing.description is not distinct from v_description
      and v_existing.evidence_path is not distinct from p_evidence_path then
      return v_existing;
    end if;
    raise exception using errcode = '23505', message = 'Idempotency key was already used for a different deposit transaction';
  end if;

  return v_transaction;
end;
$$;

revoke all on function public.record_deposit_transaction(uuid, uuid, text, numeric, date, text, text) from public, anon, authenticated, service_role;
revoke all on function public.record_deposit_transaction(uuid, uuid, text, numeric, date, text, text, uuid) from public, anon, authenticated;
grant execute on function public.record_deposit_transaction(uuid, uuid, text, numeric, date, text, text, uuid) to service_role;
