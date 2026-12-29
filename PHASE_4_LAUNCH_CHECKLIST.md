# Phase 4 - Launch Checklist

Date: 2026-12-29

Two additive migrations were applied to the connected Supabase project on 2026-12-29. They were not staging-tested because no staging target was available. Vercel configuration and deployment remain unverified.

## Before any public launch

- [ ] Confirm Vercel deployment commit matches the reviewed branch.
- [ ] Confirm production Stripe key and webhook are explicitly configured for the intended mode; keep live payments disabled until approved.
- [ ] Confirm production promotion switch and Stripe price IDs match displayed prices.
- [ ] Verify property limits remain disabled unless the owner approves enabling them.
- [ ] Resolve the confirmed broad database/storage access policies, then complete authenticated landlord/tenant isolation and storage-policy tests.
- [ ] Verify the applied migrations and application behavior in a preview/staging environment; configure `CRON_SECRET` before expecting scheduled expiry to work.
- [ ] Define how tenants can review inventory records and evidence before enabling inventory sharing; generated inventories are AI drafts and require landlord review.
- [ ] Complete test-mode checkout, webhook, cancellation, failed-payment and customer-portal tests.
- [ ] Verify Resend invitation and notification delivery.
- [ ] Confirm Supabase backups and a restore procedure.
- [ ] Test responsive layout and print/download outputs.
- [ ] Review privacy, terms, cookies, contact details and AI disclaimers.
- [ ] Verify the new tenancy/payment navigation and receipt/payment workflows with authenticated test accounts.

## Release controls

- Review and obtain explicit approval before applying further production migrations.
- Do not change Stripe to live mode without explicit approval.
- Do not enable property limits without explicit approval.
- Do not delete, merge or rewrite payment/property/tenancy records during testing.
- Deploy first to a preview/staging environment and repeat the authenticated workflow there.
