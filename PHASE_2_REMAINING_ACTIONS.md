# Phase 2 - Remaining Actions

Date: 2026-12-29

## Critical

- Run authenticated tenant and landlord tests against separate accounts, including two tenancies in one property and joint occupants.
- Verify authenticated uploads and owner isolation against the applied `property-evidence` bucket migration; the bucket and owner policies exist, but no authenticated upload test has run.
- Verify Supabase document, receipt, inspection, maintenance, and property-photo bucket privacy; existing public URLs and broad policies remain unresolved.
- Exercise the new landlord Tenancies and Tenants panels, tenant tenancy selector, and Rent & Payments navigation. These UI/API changes are implemented locally but have not had authenticated workflow testing.

## High

- Finish landlord building, unit, room and communal-area management UI.
- Build distinct tenant tenancy details, joint-occupant privacy rules, rent statements and receipt access.
- Test inspection, maintenance, message and document sharing workflows end to end.
- Validate the dashboard's required financial, inspection, tenant and activity summaries.
- Add tenant inventory acknowledgement, comments/disputes, and authorized access to inventory evidence; the current AI inventory workflow only creates and edits landlord-reviewed drafts.
- Review inventory version history and verify edited drafts persist and print correctly using real test records.

## Medium

- Verify inspection reports, inventory exports and dispute bundles with real records.
- Confirm notification deduplication, email status and read/unread behavior.
- Validate profile/security settings and responsive behavior on mobile devices.

## Low

- Improve dashboard completeness and accessibility after security and workflow blockers are closed.

## Not done

The private inventory bucket and tenancy scope/expiry migrations were applied to the connected Supabase project after explicit approval. The inventory workflow records AI output as a reviewable draft, supports landlord edits and version snapshots, and uploads new inventory photos to the private bucket. Authenticated workflows and existing public storage policies remain unverified.
