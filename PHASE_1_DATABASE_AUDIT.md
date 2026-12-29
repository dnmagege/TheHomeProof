# PHASE 1 - Database and Infrastructure Audit

## Audit scope
The Phase 1 catalog and integrity audits were read-only. After explicit user approval, one guarded update closed the expired room assignment identified by the integrity audit. RLS state, public policies, storage settings/object counts, trigger catalogue and function definitions were verified. The duplicate and integrity audits were run through the project-scoped Supabase MCP; runtime trigger behavior is only partially verified.

## Status legend
- IMPLEMENTED - Code or schema exists.
- PASS - Executed and verified.
- PARTIAL - Exists but verification is incomplete.
- NOT VERIFIED - Application status or policy result could not be established.
- NOT TESTED - No authenticated or catalog test was performed.
- BLOCKED - External/manual SQL result is required.

## Executive Phase 1 status
Database architecture is substantial and core hierarchy tables are live. The tenancy scope expansion has been verified live. Invitation delivery, notification, archival/rent, inspection, messaging and document-sharing enhanced columns also exist live.

The live RLS/storage policy catalogs and bucket settings were returned. Trigger names, events, bindings and function definitions were verified. All duplicate categories returned zero; the integrity audit found one expired open room assignment and one room-status mismatch caused by that same assignment. The approved cleanup closed the assignment and the existing trigger changed the room to available; a follow-up aggregate returned zero for both integrity checks. Other trigger behavior and cross-account isolation are NOT fully verified.

## Live table verification
The following tables returned successfully with the Supabase service role:

- buildings
- properties
- rooms
- communal_areas
- tenancies
- tenancy_occupants
- tenancy_room_assignments
- tenancy_invitations
- payments
- receipts
- maintenance_requests
- inspections
- documents
- messages
- notifications
- profiles
- subscription_plans
- user_subscriptions
- compliance_items
- inventories
- contracts
- issues
- disputes
- activity_logs

## RLS enabled-state verification (user-run query, 2026-12-29)

PASS: all 18 requested tables returned `relrowsecurity = true`. `relforcerowsecurity = false` for each. This confirms RLS is enabled, but does not prove that policies are correct or that authenticated requests behave as intended.

## Public RLS policy catalogue (user-run query, 2026-12-29)

The returned catalog contained policies for documents, maintenance requests, messages, notifications, payments, profiles, properties, receipts, rooms, tenancies, invitations, occupants, room assignments, settings and subscriptions. It showed no public policies for buildings, communal areas, inspections or subscription plans; with RLS enabled, direct authenticated access to those tables is denied unless another applicable grant/policy path exists. The query did not include the `permissive` column.

**FAIL - document sharing policy predicates are broader than the product rule.** `documents_select` grants access based on ownership, property ownership, or a tenancy's legacy `tenant_id`/landlord fields without checking `shared_with_tenant`. `tenants_read_linked_documents` matches any occupant tenancy on the same property, not the document's exact tenancy, and also does not check the share flag. This can expose unshared documents across room tenancies through direct authenticated Supabase access, even though the application API filter was narrowed.

**FAIL - payment update policy is broader than approval workflow.** `payments_update` permits either `payer_id` or `landlord_id` to update the row, with the same identity predicate as its check. It does not restrict which columns can change; for example, the payer can directly update `status` or `amount`, bypassing the server's landlord approval transition.

**FAIL - message update policy is broader than read/unread behavior.** `messages_update` allows the sender or recipient to update any row columns, not only read state. Direct authenticated updates could change message content or tenancy/recipient metadata while satisfying the row predicate.

**PARTIAL - other write policies need review.** `maintenance_update` permits broad updates to a creator's row; `tenancy_invitations` uses `created_by = auth.uid()` without asserting landlord ownership of the referenced tenancy; `receipts_insert` checks only `issuer_id = auth.uid()` and does not bind the receipt to an authorized payment/tenancy. The server API has additional checks, but direct table access does not pass through those handlers.

These are policy-definition findings, not proof that a cross-account request was executed. Do not apply a policy migration until the storage review and exact desired access rules are confirmed.

## Storage bucket settings (user-run query, 2026-12-29)

The user returned eight buckets. `contracts` and `receipts` are private. `documents`, `inspections`, `issues`, `maintenance`, `property_photos` and `property-photos` are public. File-size and MIME-type limits are unset for all eight.

**FAIL - privacy risk for public buckets.** Public bucket objects can be retrieved by anyone who knows or obtains the object URL; storage object SELECT policies do not make reads private for a public bucket. The public `documents`, `inspections`, `issues` and `maintenance` buckets may contain sensitive tenant/property data. `property_photos` buckets may also disclose images intended to be private. The object-count result confirms 12 objects in the public `property-photos` bucket, but their names, contents and sensitivity were not reviewed. The app uses `getPublicUrl` for uploaded files, making URL-based access relevant.

`receipts` and `contracts` being private is a positive configuration signal, but their object policies and URL issuance still need verification. No bucket setting or object was changed.

## Storage object policy catalogue (user-run query, 2026-12-29)

The returned catalog contained 13 permissive policies. The read policies for `contracts`, `documents`, `inspections`, `maintenance`, `property_photos` and `receipts` check only the bucket ID. Therefore any authenticated user can read any object in those buckets; notably, the private `contracts` and `receipts` settings do not isolate their objects from other authenticated users. The `public_read_property_photos` policy additionally grants public SELECT for `property-photos`, `inspections` and `issues`.

**FAIL - object read authorization is not scoped to the owning user, property or tenancy.** Combined with the six public bucket settings above, sensitive content in public buckets can be retrieved by anyone with an object URL; in private buckets such as `contracts` and `receipts`, any authenticated user can read objects if they know the object path. This is a policy-definition finding; object contents and cross-account behavior have not been tested.

**FAIL - upload authorization is bucket-wide.** Authenticated INSERT policies check only `bucket_id`, with no user-folder, property, tenancy or ownership predicate. Any authenticated user can insert objects into buckets covered by those policies, subject to storage constraints. No UPDATE or DELETE policies appeared in the returned catalog.

The returned policy set does not include `issues` in an authenticated read policy, but `issues` is configured as a public bucket and has the public SELECT policy. Both `property_photos` and `property-photos` buckets are public; the public SELECT policy names only the hyphenated bucket. The separate underscore/hyphen names and mismatched policy coverage should be reconciled.

No storage policies or objects were changed.

## Storage object counts (user-run query, 2026-12-29)

The aggregate query returned 12 objects in `property-photos` and no rows for any other bucket. Because `property-photos` is public and the returned policy grants public SELECT for that bucket, those 12 objects are accessible to anyone who knows or obtains an object URL. Filenames, contents and sensitivity were not retrieved, so the content itself has not been reviewed.

Live record counts:

- properties: 9
- buildings: 1
- rooms: 2
- tenancies: 3
- tenancy occupants: 3
- active room assignments: 2
- tenancy invitations: 2
- payments: 0
- receipts: 0
- maintenance requests: 0
- inspections: 1
- documents: 0
- messages: 1
- notifications: 0
- profiles: 29
- inventories: 2
- contracts: 1
- issues: 3
- compliance items: 0

## Schema findings

### Core hierarchy
IMPLEMENTED: buildings, properties, rooms and communal areas exist. Properties support building_id and management_mode. Standalone and building-unit relationships are represented in the live schema.

### Tenancy scopes
PARTIAL: Tenancy scope expansion is live. The following columns exist: scope, property_id, building_id, tenancy_type and status. Live scopes are:

- 2 room tenancies
- 1 standalone tenancy
- 0 flat/unit or building tenancies currently in the sample

Existing whole-property rows are consistent with the migration design: the migration updates them to standalone, preserving property_id.

**FAIL - live conflict trigger uses the legacy scope value.** The returned `validate_tenancy_scope_conflicts()` function checks `scope = 'whole_property'`, while the scope-expansion migration converts those rows to `standalone`. As written, this trigger does not reject conflicts involving a `standalone` tenancy (such as a standalone tenancy alongside room tenancies). A read-only aggregate check found zero active room/standalone overlaps and zero properties with multiple active standalone tenancies; this confirms no current overlap in that query's scope, not that the trigger will enforce the rule going forward.

### Occupants and invitations
IMPLEMENTED: tenant occupants and invitations exist. Live invitation delivery columns exist: email_status, email_error and email_sent_at. Hashes are stored as token_hash rather than plaintext tokens.

### Room assignments
PARTIAL: The integrity audit found one assignment left open after its tenancy end date passed on 2026-12-28; its room was still `occupied` despite having no current assignment or active property-wide tenancy. After approval, the assignment was closed at 2026-12-29 21:21:50 UTC. Its room is now `available`, and the follow-up integrity aggregate returned zero assignment and room-status mismatches.

The trigger catalogue returned the expected trigger names and events for rooms, tenancies and tenancy_room_assignments. Seven trigger-to-function mappings and their direct function definitions plus the `sync_room_status()` helper were returned. The functions use `SECURITY DEFINER` with an empty search path and schema-qualified table/function references.

**FAIL - room synchronization still uses the legacy scope.** `validate_tenancy_scope_conflicts()` and `sync_room_status()` check `scope = 'whole_property'`, not current `standalone`. The `guard_room_status_update()` trigger only considers active room assignments, and `sync_rooms_for_tenancy_status()` only iterates room assignments. Consequently, standalone tenancies are not consistently included in conflict prevention or room status synchronization; a room can be marked available while covered by an active standalone tenancy. The aggregate query found zero rooms not occupied under an active standalone tenancy, so no standalone-related current mismatch was found by that check.

**FAIL - expiry by passage of time does not close room assignments.** The assignment-ending function runs on tenancy INSERT/UPDATE events; the app also ends assignments when an update submits an already-past end date. Neither mechanism runs merely because the calendar date advances. The live integrity audit found one assignment left open after its tenancy end date, with the corresponding room still marked occupied. No repository-level scheduled expiry job was found. The exact record-level repair and a reliable time-based expiry mechanism remain pending; do not mutate production data without approval.

### Rent and receipts
PARTIAL: payments and receipts tables exist and are reachable, but the live counts are zero. Rent change history and rent_due_day columns exist on tenancies.

Confirmed bank/payment provider reconciliation is not established; the application currently distinguishes pending/approved record states but provider transaction evidence is not confirmed.

### Documents and storage
FAIL / PRIVACY RISK: document sharing columns exist, but the documents bucket is public and the authenticated read policy is bucket-wide. Six of eight buckets are public; 12 objects were counted in public `property-photos`. Contents, intended visibility and authenticated cross-account behavior remain unverified.

### Messages
IMPLEMENTED: tenancy, sender, recipient, read_at, attachments, conversation key, maintenance and inspection links exist live.

### Notifications
IMPLEMENTED: notification enhanced columns exist live. Existing live notification count is zero.

### Inspections
IMPLEMENTED: scheduled_at, reminder_at, status and title columns exist live.

## Migration audit

| Migration | Purpose | Data-changing risk | Idempotency | Application status |
|---|---|---|---|---|
| supabase_schema.sql | Base tables, profile trigger and RLS | CREATE/ALTER/INSERT baseline | Mostly idempotent; INSERT subscription plans may use conflict? inspect live | Existing baseline; NOT VERIFIED as full history |
| supabase_schema_addendum.sql | Billing, applications, messages, payments, receipts and policies | Seed subscription plans and creates policies | CREATE IF NOT EXISTS / drop-create policies | Applied sufficiently for live tables |
| supabase_hierarchy_migration.sql | Buildings, flats, rooms, scopes and evidence hierarchy | Backfills tenancy scope and property management mode | Additive and reversible where applied | Core hierarchy verified live |
| supabase_tenant_invitations_migration.sql | Occupants, invitations, invitation RLS and backfill | Backfills occupants | Additive; backfill guarded by NOT EXISTS | Previously confirmed applied |
| supabase_room_assignment_sync_migration.sql | Room sync triggers and conflict guards | Backfills room status | Replaces triggers/functions | PARTIAL - live trigger functions confirmed; helper body/runtime behavior unverified; do not rerun blindly |
| supabase_room_assignment_sync_fix_migration.sql | Additional room and tenancy conflict fix | Reconciles existing room statuses | Recreates functions/triggers; reconciliation updates statuses | PARTIAL - live conflict validator still checks legacy `whole_property`, not current `standalone` scope |
| supabase_invitation_delivery_migration.sql | Email delivery fields and pending index | Adds columns/index only | Additive | PASS - live columns verified |
| supabase_notifications_rent_archival_migration.sql | Notification, archival and rent history fields | Adds columns/indexes/policies | Additive | PASS - live columns verified |
| supabase_inspection_notifications_migration.sql | Inspection scheduling fields | Adds columns/index/check | Additive | PASS - live columns verified |
| supabase_tenant_messaging_migration.sql | Messaging privacy fields and policies | Replaces message RLS policies | Recreates policies; no record DELETE | PARTIAL - live columns and policy catalog reviewed; message update policy is broader than read-state changes |
| supabase_document_sharing_migration.sql | Tenant document sharing fields | Adds columns/index only | Additive | PARTIAL - live columns and policy catalog reviewed; RLS predicates omit share checks, and documents bucket is public |
| supabase_tenancy_scope_expansion_migration.sql | Standalone, flat, building and room scopes | Converts whole_property rows to standalone | Additive; migration has update statement | FAIL (conflict-validation gap) - scope conversion is live, but the live conflict trigger still checks legacy `whole_property` |

Migrations that seed or update data:

- tenant invitation migration backfills occupants.
- hierarchy migration backfills tenancy scope and property management mode.
- room sync migrations backfill/reconcile room status.
- tenancy scope migration updates whole_property to standalone.

No migration should be treated as rerunnable without reviewing triggers, constraints and existing data. The duplicate audit and integrity SQL are read-only.

## Duplicate and integrity status
PASS - the count-only duplicate audit ran through the read-only Supabase MCP. All nine categories returned zero duplicate groups/extra records: properties, buildings, rooms, occupants, pending invitations, active room assignments, active tenancies, payments and notifications.

PASS after targeted cleanup - the integrity audit initially found one open assignment whose tenancy end date was in the past, and one occupied room with no current assignment or active property-wide tenancy. Row-level reads confirmed both results refer to the same assignment/room. After the approved update, `ended_at` is set and the room is `available`; a follow-up aggregate returned zero for both checks. Other reported orphan, scope, and building/property checks also returned zero. No records were deleted.

## Property hierarchy validation
Standalone and building-unit property representations exist. Flat/unit and building tenancies have database support after the scope migration, but live data currently contains only standalone and room scopes.

Property counting remains application configuration and requires server-side entitlement logic. Building records do not count as properties in the hierarchy design. Rooms and occupants do not count as rentable properties.

## Phase 1 overall status
PARTIAL, with policy-level launch blockers. Core schema and live migration columns are substantial, and RLS is enabled on all 18 tables checked. The public policy catalog reveals broad document, payment and message predicates; six storage buckets are public, and storage object policies do not scope reads/uploads to owners or tenancies. The live scope-conflict trigger still uses a legacy scope value. The duplicate audit passed, and the one expired assignment/room-status mismatch was corrected and verified. Time-based expiry behavior still needs a durable fix. Object contents/classification, authenticated behavior and other runtime trigger paths remain unverified.
