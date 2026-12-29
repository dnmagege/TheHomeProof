# Phase 3 - Security Audit

Date: 2026-12-29

## Status

PARTIAL. This combines static application-code review with user-run RLS and bucket catalog results; it is not an authenticated behavior test or penetration test.

## Verified from code

- Protected API paths call Supabase token validation; tenant dashboard and property mutation routes apply role checks.
- Tenant property listing/detail access is tied to tenancy occupant records.
- Tenant document listing now requires a landlord-shared flag and a property-wide or own-tenancy link.
- Tenant inspection listing now limits tenancy-specific records to the current user's tenancy IDs.
- Message, payment, receipt, notification and maintenance paths contain participant/owner checks.
- Stripe webhook code validates signatures before processing.

## Findings still open

| Finding | Status | Why it remains open |
|---|---|---|
| Document RLS scope | FAIL (policy definition) | Returned policies do not require `shared_with_tenant` and one matches any tenancy on the same property. Direct authenticated Supabase reads may expose unshared or other room-tenancy documents. |
| Payment RLS updates | FAIL (policy definition) | Payer or landlord can update payment rows without column restrictions; direct updates can bypass server-side approval rules. |
| Message RLS updates | FAIL (policy definition) | Sender or recipient can update any message columns, not only read state. |
| Other write policies | PARTIAL | Maintenance update, invitation management and receipt insertion predicates are not sufficiently tied to allowed columns/related ownership in the returned catalog. |
| Tenancy scope conflict validation | FAIL (trigger definition) | The live conflict function checks legacy `whole_property`, while the current scope expansion uses `standalone`; conflicts involving standalone tenancies are not blocked by this trigger. Aggregate current-data check found no active overlap or duplicate standalone tenancy. |
| Room status synchronization | FAIL (trigger/helper definitions and live integrity result) | `sync_room_status()` and `validate_tenancy_scope_conflicts()` use legacy `whole_property`; the manual room guard and tenancy-status handler only account for room assignments. The integrity audit also found one room still marked occupied after its only assignment's tenancy end date passed. |
| Expired room assignment | RESOLVED for the identified record; systemic gap remains | One assignment remained open after the tenancy's 2026-12-28 end date, leaving its room marked occupied. After approval, the assignment was closed and its room became available. A follow-up aggregate returned zero assignment/status mismatches. Existing cleanup reacts to tenancy writes; date passage alone still does not trigger it. |
| Duplicate data | PASS (count-only live audit) | All nine duplicate categories returned zero duplicate groups/extra records. |
| RLS runtime behavior | NOT TESTED | The catalog query shows policy definitions, not authenticated cross-account request results. |
| Public storage bucket privacy | FAIL (configuration) | Six of eight buckets are public, including `documents`, `inspections`, `issues`, `maintenance` and both property-photo buckets. Anyone with an object's URL can retrieve content from a public bucket. The object inventory and intended visibility are not confirmed. |
| Private storage bucket isolation | FAIL (policy definition) | Authenticated SELECT policies for private `contracts` and `receipts` check only the bucket ID, so any authenticated user can read objects if they know the path. Read policies on other listed buckets are similarly not owner/property/tenancy-scoped. |
| Storage upload authorization | FAIL (policy definition) | Authenticated INSERT policies check only the bucket ID, not user, property or tenancy ownership. No UPDATE or DELETE policies appeared in the returned catalog. |
| Storage object inventory | PARTIAL | The aggregate count shows 12 objects in public `property-photos` and none in other buckets. Their contents and sensitivity were not inspected; these objects are accessible to anyone who knows or obtains a URL. |
| Cross-landlord / cross-tenant API access | NOT TESTED | No separate authenticated test accounts were used. |
| Joint-tenancy privacy | NOT TESTED | No joint occupants or same-property room-tenancy scenario was exercised. |
| Invitation token lifecycle | NOT TESTED | No real email, acceptance, expiry or revocation flow was run. |
| Production configuration | NOT TESTED | Local configuration is not evidence of Vercel settings or deployed commit. |
| Framing/CORS policy | PARTIAL | The configured frame policy permits framing from any origin and API CORS is permissive. Review intended integrations and tighten before launch if embedding is not required. |

## Work performed

The tenant document and inspection scoping gaps identified by static review were fixed in application code. This does not substitute for database RLS or storage policy verification. A live integrity follow-up traced the expired-assignment and room-status findings to the same relationship. After explicit approval, that single assignment was closed and the resulting room status was verified.
