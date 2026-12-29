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
- Review and staging-test `supabase_scope_and_expiry_fix_migration.sql`, which replaces legacy scope predicates and adds a service-only overdue-assignment RPC; it has not been applied.
- Configure and verify the daily Vercel Cron call with `CRON_SECRET` only after the migration is approved and available in staging.
- Review and stage-test `supabase_private_inventory_storage_migration.sql`; this covers new inventory evidence only. Define migration/access rules for existing public property photos and other public buckets before changing their visibility.
- Run invitation, notification, maintenance, document sharing, rent approval/receipt, and inspection workflows.
- Fix only gaps confirmed by results; do not apply migrations or alter data without approval.

## Current limitation

No authenticated or destructive tests were run. One approved targeted data update was applied; no migrations were applied.
