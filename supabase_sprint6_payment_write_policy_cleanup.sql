-- Remove legacy write policies as well as relying on revoked table grants.
drop policy if exists payments_insert on public.payments;
drop policy if exists payments_update on public.payments;
drop policy if exists receipts_insert on public.receipts;
