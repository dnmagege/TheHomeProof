# Phase 2 - Landlord Functionality Audit

Date: 2026-12-29

## Scope and evidence

This is a repository-level review plus `npm test`. It does not claim that authenticated workflows or production integrations were exercised.

## Findings

| Area | Status | Evidence / limitation |
|---|---|---|
| Portfolio dashboard | PARTIAL | The dashboard has property, tenancy, issue and expiring-compliance summaries. Buildings, tenant totals, rent income, arrears, inspections, activity and outstanding tasks are not represented in those summary cards. |
| Properties | IMPLEMENTED | Add/edit/detail controls and a removal flow exist. The DELETE API archives records and blocks active tenancies, occupants and room assignments; it does not delete the property row. |
| Buildings, flats, rooms, communal areas | PARTIAL | API/schema support exists. A complete landlord UI workflow for creating and managing all these entities was not verified. |
| Tenancies and occupants | PARTIAL | Tenancy creation and assignment APIs exist. The visible Tenancies tab has no matching content panel in the dashboard, and a complete edit/history workflow was not verified. |
| Tenants and invitations | PARTIAL | Invitation create/list/resend/revoke paths and property-card display exist. The Tenants navigation item points to the same `profile` value as Settings rather than a tenant-management panel. |
| Inventory and inspections | PARTIAL | Inventory, scheduling, comparison and report APIs/components exist. Inspection check-in, export and end-to-end notification behavior were not tested. |
| Maintenance | PARTIAL | Tenant request creation and landlord status updates are implemented in code. Contractor assignment, costs, and full history were not verified. |
| Documents | PARTIAL | Upload/list/share code exists. Real storage privacy and download permissions require live bucket and account testing. |
| Rent and finances | PARTIAL | Ledger, payment and receipt APIs exist. The Payments panel had no navigation trigger; it remains a separate untriggered panel. Real reconciliation, deposits, statements and receipt delivery were not tested. |
| Compliance | PARTIAL | Compliance item CRUD and expiry notification logic exist. Certificate workflows and actual email delivery were not tested. |
| Messages and notifications | PARTIAL | Tenancy-linked message and notification routes exist. Cross-account delivery and read-state behavior were not tested. |
| AI and dispute assistance | PARTIAL | Route/component implementations exist. Provider output, evidence completeness and export quality were not tested. |
| Subscription/settings | PARTIAL | Upgrade and customer-portal code exists. Subscription lifecycle and customer portal were not exercised. |

## Changes made in this session

- Restored the missing properties-tab body and repaired malformed dashboard JSX.
- Made Dashboard and Properties separate landlord tabs.
- Added landlord-only AI navigation entries for implemented tools.
- Moved the dashboard summary cards into the landlord Dashboard tab.
- Kept the tenant dashboard from requesting landlord issue, compliance and plan summaries.
- Put the single Receipts panel under the Rent tab so both roles can reach their permitted receipts.
- Corrected checkout price selection to use the central promotion configuration.

## Next landlord work

1. Make the Tenancies and Tenants navigation items lead to real management panels.
2. Expose payments in the Rent panel and give tenant payment submission a tenancy selector rather than free-text ID.
3. Complete building/unit/room/communal-area UI coverage.
4. Verify each workflow with a test landlord and representative data.
