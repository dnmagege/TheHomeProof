# Phase 2 - Tenant Functionality Audit

Date: 2026-12-29

## Findings

| Requirement | Status | Evidence / limitation |
|---|---|---|
| Separate tenant navigation | PASS (static) | Navigation is role-conditioned and uses personal labels including My Property, My Tenancy and My Rent. It does not present a landlord Properties or Active Tenancies navigation item. |
| No landlord portfolio summary | PASS (static) | Portfolio cards are rendered only for landlords. The tenant dashboard no longer requests landlord issue/compliance summary data or the landlord plan endpoint. |
| Direct tenant dashboard access | PASS (static) | `GET /api/tenant/dashboard` requires the tenant role. The property list is scoped through tenancy occupants; property detail access checks an occupant tenancy. |
| Landlord property write controls | PASS (static) | Property creation, editing and removal routes require the landlord role. Property cards conditionally render management actions only for landlords. |
| My Property | PARTIAL | The tenant sees properties linked through their occupant records. The property card includes related-record counts and photos; private storage behavior is not established by code inspection alone. |
| My Tenancy | PARTIAL | The tab currently renders the same summary component as the tenant dashboard rather than a distinct tenancy detail/history view. |
| My Rent and receipts | PARTIAL | Tenant ledger and receipt list are available in the Rent panel. Payment history is application-recorded and not bank reconciled. |
| Maintenance | PARTIAL | Tenant list is filtered by the current user's created requests; direct account-level testing was not possible. |
| Inspections | PARTIAL | Tenant inspection query is now filtered to property-wide inspections or the user's own tenancy IDs. This is code-reviewed, not live-tested. |
| Documents | FAIL (database/storage policy) | Application API query requires `shared_with_tenant = true` and a property-wide or own-tenancy link, but returned RLS policies omit that flag and one matches any tenant tenancy on the property. The `documents` bucket is public, and its object SELECT policy lets any authenticated user read any object in the bucket. Actual files and intended visibility are not confirmed. |
| Messages and notifications | PARTIAL | Participant and recipient scoping exists in the API. Real cross-tenant and joint-tenancy privacy tests remain outstanding. |
| Profile and preferences | PARTIAL | Profile/settings components and APIs exist; permitted profile changes and account-security behavior were not exercised. |

## Changes made in this session

- Removed duplicate receipt-panel mounting and made receipts reachable under My Rent.
- Restricted tenant document results to landlord-shared documents that are property-wide or linked to one of the tenant's own tenancies.
- Restricted tenant inspection results to property-wide or own-tenancy inspections.
- Avoided fetching landlord-only portfolio summaries for tenant sessions.

## Limitations

No separate authenticated landlord and tenant accounts were available for direct URL, API, joint-occupant or browser testing. These PASS labels above are static code findings only and do not certify database RLS or storage behavior.
