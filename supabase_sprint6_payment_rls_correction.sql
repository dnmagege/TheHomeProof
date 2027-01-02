-- Tie direct row visibility to the verified tenancy relationship, not only
-- caller-controlled payer/recipient identifiers stored on historical rows.

drop policy if exists payments_select on public.payments;
create policy payments_select on public.payments
for select to authenticated
using (
  (
    payer_id = (select auth.uid())
    and exists (
      select 1
      from public.tenancies t
      where t.id = payments.tenancy_id
        and (
          t.tenant_id = (select auth.uid())
          or exists (
            select 1 from public.tenancy_occupants o
            where o.tenancy_id = t.id and o.user_id = (select auth.uid())
          )
        )
    )
  )
  or exists (
    select 1
    from public.tenancies t
    where t.id = payments.tenancy_id
      and t.landlord_id = (select auth.uid())
      and t.landlord_id = payments.landlord_id
  )
);

drop policy if exists receipts_select on public.receipts;
create policy receipts_select on public.receipts
for select to authenticated
using (
  exists (
    select 1
    from public.payments p
    join public.tenancies t on t.id = p.tenancy_id
    where p.id = receipts.payment_id
      and receipts.tenancy_id = t.id
      and (
        (
          p.payer_id = (select auth.uid())
          and receipts.recipient_id = (select auth.uid())
          and (
            t.tenant_id = (select auth.uid())
            or exists (
              select 1 from public.tenancy_occupants o
              where o.tenancy_id = t.id and o.user_id = (select auth.uid())
            )
          )
        )
        or (
          t.landlord_id = (select auth.uid())
          and receipts.issuer_id = (select auth.uid())
        )
      )
  )
);
