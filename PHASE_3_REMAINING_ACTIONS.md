# Phase 3 - Remaining Actions

Date: 2026-12-29

## Blocked on user/environment

1. Provide or create separate non-production landlord and tenant test accounts.
2. The public RLS catalog has now been returned. Review and approve exact access rules before any RLS policy migration is prepared or applied; do not apply a migration automatically.
3. The count-only duplicate and relationship-integrity audits have been run. All nine duplicate categories and the orphan/scope/building checks returned zero. The one expired assignment was closed with approval; the room now has the expected status and repeat integrity counts are zero.
4. Confirm which deployed environment and test data are safe to use.

## Claude follow-up after results

- Test same-property room-tenancy isolation and joint-occupant visibility.
- Attempt direct URL/API access to another landlord's property and another tenant's tenancy/document/message/payment/receipt.
- Correct the overly broad document, payment and message policies after the intended authorization rules are confirmed.
- `tenancy_scope_room_expiry_fix` is applied to the connected Supabase project. Catalog checks confirm the intended triggers and service-role-only expiry RPC; room-status mismatch counts remain zero. No staging or authenticated behavior test was available.
- Configure and verify the daily Vercel Cron call with `CRON_SECRET`; no Vercel settings or scheduled invocation have been verified.
- `private_inventory_evidence_bucket` is applied and verified private with owner-folder policies. This covers new inventory evidence only; existing public property photos and other public buckets still need an access plan.
- Run invitation, notification, maintenance, document sharing, rent approval/receipt, and inspection workflows.
- Fix only gaps confirmed by results; do not apply migrations or alter data without approval.

## Current limitation

No authenticated workflow tests were run. One approved targeted assignment update and the two explicitly approved additive migrations were applied to the connected Supabase project. No Vercel deployment or production setting was changed.
