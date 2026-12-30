# Phase 4 - Remaining Actions

Date: 2026-12-29

## Critical

- Verify the deployed Vercel environment and source commit; confirm Stripe remains test-mode.
- Complete authenticated security and storage verification before loading real tenant documents or payments.
- Run the end-to-end rent/payment/receipt path and confirm Stripe is not represented as a bank reconciliation system.

## High

- Exercise checkout and webhook lifecycle in Stripe test mode, including cancellations and failed payments.
- Verify Resend invitation and in-app notification delivery and error reporting.
- Confirm production environment variables, Supabase backups and recovery.
- Perform mobile, keyboard/accessibility, print and download checks.

## Medium

- Review public/legal copy and verify contact and support channels.
- Confirm pricing claims and promotion expiration/communication with the owner.

## Blocked

The connected Supabase project (`bpqmnxbkgilinfgqehpo`) matches the local app configuration, but its Production/Preview designation could not be verified. Treat it as Production until the owner confirms otherwise. No test accounts, dummy data, migrations, or destructive checks were run against it during this work.

The connected project currently has nine Storage buckets; six are public (`documents`, `inspections`, `issues`, `maintenance`, `property_photos`, and `property-photos`). `property-photos` currently contains 17 objects. The broad Storage policies and document-table RLS gaps have been addressed in pending migrations, but the migrations have not been applied or tested. No Storage cross-account test has been run.

## Required before manual Preview testing

1. Create a separate Supabase test project. Do not use the connected project unless its environment is independently confirmed as non-Production.
2. Provision the app schema and its required migrations in that test project, including `supabase_document_sharing_migration.sql` before `supabase_document_access_privacy_migration.sql`. Apply `supabase_storage_privacy_migration.sql` and `supabase_inventory_tenant_review_migration.sql` only after their prerequisite tables and columns are present.
3. In Vercel, set Preview `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` to the test project’s values. Set a Preview-only `CRON_SECRET` if testing the expiry endpoint. Never copy Production values into Preview.
4. Create two landlord accounts and two tenant accounts in the test project. Verify property/tenancy isolation, private document sharing, photo signing, inventory feedback and separate receipt acknowledgement/agreement. Run cross-account tests before manual acceptance; they have not passed yet.
5. Test expiry only with `GET /api/cron/expire-room-assignments?dry_run=true` on Preview and a Preview-only bearer secret. Do not run a non-dry-run expiry against Production for demonstration.

Vercel environment configuration and the Supabase project designation still require owner/operator verification. A Git push may trigger a Preview build; do not begin manual testing until the Preview variables have been checked against the separate test project.
