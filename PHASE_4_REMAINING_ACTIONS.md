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

Vercel settings, Supabase policy/storage state, backup evidence, and provider dashboards are not accessible from the repository. User/operator verification is required; do not infer their status from local configuration.
