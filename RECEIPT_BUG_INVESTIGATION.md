# Receipt Duplication Investigation

Date: 2026-12-29

## Status

Code-level root cause identified and fixed. Existing receipt/payment records were not inspected or changed, and authenticated receipt behavior remains NOT TESTED.

## Root cause

The dashboard contained two `<TabsContent value="receipts">` instances, each rendering `ReceiptsTab`. When the receipt tab was selected, both panels could render the same receipt list. The PDF generator itself writes each receipt field once; the repeated UI panel was a confirmed frontend duplication source.

There was a separate backend duplication path: every PATCH that set a payment to `approved` inserted a new receipt, including repeated approval requests. The payment update was not conditional on the prior pending state.

## Fixes

- Replaced the duplicate panel placement with one Receipts panel inside the Rent view.
- Payment approval now only transitions a pending payment. The update is conditional on `status = pending`; repeated approval of an already-approved payment returns the existing payment without inserting another receipt. Concurrent approval attempts cannot both win that transition.
- Payment creation now derives `landlord_id` from the tenancy, so landlord listing and approval do not depend on a client-supplied landlord ID.
- Receipt list reads now generate a fresh 15-minute signed URL from `file_path` rather than relying on a stored 30-day URL. Legacy rows without `file_path` retain their existing URL behavior.

## Remaining receipt checks

- No live receipt records were available for comparison during this task; no claim is made about existing duplicates.
- No sequential `receipt_number` field exists in the inspected table definition; the PDF uses the receipt UUID as its identifier and the UI displays its first eight characters.
- Test one and multiple receipt records with landlord and tenant accounts, repeat approval, click once/repeatedly, print and download.
- Check receipts with missing files, legacy `pdf_url`-only rows and expired storage objects.
- Confirm storage policies enforce issuer/recipient access. Do not delete or merge existing receipts/payments without explicit approval.

## Validation evidence

- The final `npm run build` exited 0.
- The final smoke run (`$env:SMOKE_PORT='3005'; npm run smoke` in PowerShell) exited 0.
- These checks do not test receipt behavior or database idempotency against Supabase.
