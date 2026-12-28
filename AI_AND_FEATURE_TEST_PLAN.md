# AI and Feature Test Plan

## Provider Configuration
- Set `OPENAI_API_KEY` to a working provider key.
- The app uses `gpt-4o`.
- Confirm image inputs are publicly reachable URLs for inventory and damage generation.
- Provider testing must be performed in a non-production account or with test records.

## AI Inventory
Required input: property ID, tenancy ID optional, one or more photo URLs.
Expected output: room-by-room observations and items; JSON saved to `inventories.ai_inventory_json`.
Database record: `inventories` row.
Failure checks: missing photos/property, provider failure, JSON parse failure, AI limit exhaustion.
Security: landlord or tenant may only use a property linked to their permitted tenancy.
Label all output as generated observations, not verified facts.

## AI Contract
Required input: tenancy ID and PDF or raw text.
Expected output: extracted summary, rights, obligations, red flags and caveat; JSON saved to `contracts.ai_summary_json` or generated raw text.
Database record: `contracts` row and uploaded contract file.
Failure checks: unreadable PDF, no extracted text, provider failure, storage upload failure.
Security: only landlord/tenant linked to the tenancy may upload or generate a contract.
Do not present extracted clauses as verified legal facts.

## AI Damage
Required input: property ID, tenancy ID optional, before photo URLs and after photo URLs.
Expected output: inspection observations, estimated deduction and confidence caveat.
Database record: `inspections` row.
Failure checks: missing before/after sets, provider failure, invalid JSON.
Security: landlord or assigned tenant only.
Label estimates and image observations as generated; do not fabricate evidence.

## AI Rent
Required input: city, bedrooms, optional bathrooms/postcode/type/condition/furnishing/currency.
Expected output: conservative/expected/optimistic monthly rent and factors/basis.
Database record: no ledger or tenancy record is created; this is an estimation response.
Failure checks: missing city/bedrooms, provider failure, invalid JSON.
Security: authenticated landlord/tenant; no automatic rent mutation.
State that output is an estimate, not a valuation or bank-supported rent amount.

## AI Co-Pilot
Required input: authenticated role and chat message list.
Expected output: contextual tenancy/property guidance with source limitations.
Database record: chat does not create a dedicated persisted conversation record in the inspected implementation.
Failure checks: empty messages, provider failure, AI limit exhaustion.
Security: context must be scoped to the user's properties or occupied tenancies.

## Dispute Evidence Builder
Required input: property ID, tenancy ID optional, dispute type, tenant position and landlord position.
Expected output: evidence summary, strongest evidence, weaknesses, missing evidence, settlement and legal-scheme guidance.
Database record: `disputes` row plus `ai_evidence_bundle`.
Failure checks: provider failure, invalid JSON, missing evidence, unrelated property/tenancy access.
Security: landlord or linked tenant only.
The UI/API must identify every source as generated and require human/legal review.

# Authenticated Feature Test Cases

## Inspections
Create before/after photos for one property and tenancy. Verify the inspection row is visible only to the owner or assigned tenant and AI output is saved.

## Maintenance
Submit as a tenant, confirm landlord notification and only landlord/linked tenant visibility. Update status as landlord and confirm tenant notification.

## Documents
Upload as landlord and tenant. Verify only linked property/tenancy users receive access. Revoke/delete test document and confirm no unrelated user sees it.

## Compliance
Create an item with near-term and overdue expiry dates. Verify landlord-only management and tenant read-only visibility for linked properties.

## Activity History
Perform property, tenancy, invitation and maintenance actions. Verify only the owning landlord and permitted tenant see appropriate entries, and no private cross-landlord records appear.
