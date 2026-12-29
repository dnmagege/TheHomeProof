# Phase 4 - Launch Checklist

Date: 2026-12-29

## Before any public launch

- [ ] Confirm Vercel deployment commit matches the reviewed branch.
- [ ] Confirm production Stripe key and webhook are explicitly configured for the intended mode; keep live payments disabled until approved.
- [ ] Confirm production promotion switch and Stripe price IDs match displayed prices.
- [ ] Verify property limits remain disabled unless the owner approves enabling them.
- [ ] Resolve the confirmed broad database/storage access policies, then complete authenticated landlord/tenant isolation and storage-policy tests.
- [ ] Review and test both local SQL migrations on staging before applying them anywhere; do not deploy the cron endpoint until its RPC exists and `CRON_SECRET` is configured.
- [ ] Define how tenants can review inventory records and evidence before enabling inventory sharing; generated inventories are AI drafts and require landlord review.
- [ ] Complete test-mode checkout, webhook, cancellation, failed-payment and customer-portal tests.
- [ ] Verify Resend invitation and notification delivery.
- [ ] Confirm Supabase backups and a restore procedure.
- [ ] Test responsive layout and print/download outputs.
- [ ] Review privacy, terms, cookies, contact details and AI disclaimers.
- [ ] Verify the new tenancy/payment navigation and receipt/payment workflows with authenticated test accounts.

## Release controls

- Do not apply database migrations automatically.
- Do not change Stripe to live mode without explicit approval.
- Do not enable property limits without explicit approval.
- Do not delete, merge or rewrite payment/property/tenancy records during testing.
- Deploy first to a preview/staging environment and repeat the authenticated workflow there.
