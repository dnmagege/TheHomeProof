# Phase 4 - Commercial Readiness Audit

Date: 2026-12-29

## Findings

| Area | Status | Evidence / limitation |
|---|---|---|
| Free/Pro/Business price display | IMPLEMENTED (static) | Central config sets Pro to GBP 15/month and Business to GBP 45/month; promotion display shows the standard price crossed out and promotional price when enabled. |
| 50% promotion switch | IMPLEMENTED (static) | `getPromotionConfig()` centralizes the switch and plan selection. Checkout server logic selects promotional or standard Stripe price. |
| Checkout price ID | FIXED | Homepage and upgrade buttons pass the central standard price ID; server chooses the promotional ID if enabled. This also uses configured fallback IDs when public standard ID variables are absent. Actual checkout was not run. |
| Property-limit configuration | PASS (configuration) / NOT ENFORCED | `propertyLimitsEnabled` remains `false` as instructed. The server helper exits without enforcing limits while disabled, although plan cards display property allowances. No change was made; enabling requires owner approval. |
| Stripe mode | PARTIAL | Local `.env` secret key prefix was checked without printing the key and is test-mode. Vercel/production key mode is NOT VERIFIED. |
| Stripe checkout/webhooks/portal | PARTIAL | Route implementations exist and webhook signature verification is present. Checkout, webhook events, cancellations, failed payments, portal and existing-subscription behavior were not exercised. |
| Email/Resend | NOT TESTED | No provider delivery or invitation/notification email was sent. |
| Mobile responsiveness | NOT TESTED | No device/browser viewport audit was run. |
| Build and smoke | PASS | Final `npm run build` exited 0 and smoke run on port 3005 exited 0. The combined `npm test` attempt failed only because port 3002 was occupied; see Phase 3 results. |
| Production deployment | PARTIAL | Public homepage responded and redirected to `www`; deployed source/commit and protected workflows were not verified. |
| Public marketing claims | FIXED (local code) | Removed unsupported homepage statistics, speed/automation claims, unverified AI privacy/export statements, unsupported tier features and the claim that tenants have the landlord AI tools. The public deployment was not changed or rechecked after these local edits. |
| Legal/contact pages | IMPLEMENTED (presence only) | Privacy, terms, cookie and contact routes exist. Content/legal adequacy was not reviewed by counsel. |
| Backups/recovery | NOT TESTED | No Supabase backup or restore evidence was available. |

## Launch assessment

The app is not yet launch-ready based on available evidence. Authenticated isolation, private storage, production configuration and real billing/email lifecycle checks remain outstanding.
