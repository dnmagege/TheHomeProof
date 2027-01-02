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
        (p.payer_id = (select auth.uid()) and p.tenancy_id = payment_review_history.tenancy_id)
        or (t.landlord_id = (select auth.uid()) and t.id = payment_review_history.tenancy_id)
      )
  )
);
