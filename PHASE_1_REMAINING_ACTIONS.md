# Phase 1 - Remaining Actions

## Status
Database structure is substantially implemented. The RLS-enabled state query returned all 18 requested public tables with `relrowsecurity = true` and `relforcerowsecurity = false`. Policy definitions, bucket settings and trigger/function definitions were reviewed. The duplicate audit passed. One expired assignment was closed after approval; its room synchronized to `available`, and a follow-up integrity aggregate returned zero assignment and room-status mismatches. No policies or schema were changed.

## Completed - RLS enabled state

The user ran the query below in Supabase SQL Editor on 2026-12-29. All 18 returned tables had RLS enabled. `FORCE ROW LEVEL SECURITY` was false for all 18; this does not establish whether the policies themselves are correct.

```sql
select c.relname as table_name, c.relrowsecurity, c.relforcerowsecurity
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relkind = 'r'
  and c.relname in (
    'buildings','properties','rooms','communal_areas','tenancies',
    'tenancy_occupants','tenancy_invitations','tenancy_room_assignments',
    'payments','receipts','maintenance_requests','inspections','documents',
    'messages','notifications','profiles','subscription_plans','user_subscriptions'
  )
order by c.relname;
```

## Completed - public policy catalogue

The user returned the public policy catalogue on 2026-12-29. Policy predicates are recorded in `PHASE_1_DATABASE_AUDIT.md`. Static review found broad document, payment and message policies that need correction before relying on RLS for private tenant data. This catalogue is not an authenticated behavior test.

## Completed - storage bucket settings

The user returned eight buckets: `contracts` and `receipts` are private; `documents`, `inspections`, `issues`, `maintenance`, `property_photos` and `property-photos` are public. Limits and MIME-type restrictions are unset. Treat public buckets as accessible to anyone with an object URL; actual object contents and intended visibility have not been verified. See `PHASE_1_DATABASE_AUDIT.md`.

## Completed - storage object policy catalogue

The user returned 13 permissive policies. Authenticated read policies are bucket-wide rather than owner/property/tenancy-scoped, including for the private `contracts` and `receipts` buckets. Authenticated insert policies are also bucket-wide. A public SELECT policy covers `property-photos`, `inspections` and `issues`. See the audit for details. These are policy-definition findings; no cross-account request was executed.

## Completed - aggregate storage object count

The user returned 12 objects in the public `property-photos` bucket and no rows for other buckets. Names and contents were not retrieved. The 12 objects are publicly accessible to anyone with an object URL; sensitivity has not been reviewed.

## Completed - trigger catalogue

The user returned 13 trigger-event rows covering the expected trigger names on `rooms`, `tenancies` and `tenancy_room_assignments`. Presence and event timing are catalog-verified; direct function definitions were checked separately below.

## Completed - direct trigger function definitions

The user returned seven trigger-to-function mappings, the six distinct trigger functions attached to rooms, tenancies and tenancy_room_assignments, and the `sync_room_status()` helper definition. The functions use `SECURITY DEFINER` and an empty search path. Both the conflict validator and room-status helper still check legacy `whole_property`, while the current scope expansion uses `standalone`. The manual room-status guard only checks room assignments, and the tenancy status trigger only iterates room assignments. Standalone tenancies therefore are not consistently included in conflict prevention or room status synchronization. The aggregate check found no current standalone conflicts; runtime behavior beyond the verified assignment-close path and other constraints remain unverified.

## Completed - aggregate scope check

The read-only query through the project-scoped Supabase MCP returned zero for active room/standalone overlap, multiple active standalone tenancies per property, and rooms not occupied under active standalone tenancies.

## Completed - duplicate and integrity audits

The count-only duplicate audit returned zero in all nine categories: properties, buildings, rooms, occupants, pending invitations, active room assignments, active tenancies, payments and notifications. The integrity audit returned zero for orphan, scope and building/property checks, but initially found one open assignment whose tenancy end date had passed and one occupied room without a current assignment. Row-level follow-up confirmed these were the same issue. After approval, the assignment was closed, its room became available, and a repeat aggregate returned zero for both checks.

## Remaining data-integrity work
1. Add a reliable time-based expiry mechanism. Existing database/app logic reacts when a tenancy row is inserted or updated, but date passage alone does not fire it.
2. Correct and validate the stale `whole_property` predicates in the live conflict/status functions after reviewing the additive migration.

## Migration application verification still needed
- Room sync original migration: trigger mappings and direct function bodies catalogued; helper body and runtime behavior NOT VERIFIED.
- Room sync fix migration: live conflict validator still checks legacy `whole_property`, not current `standalone` scope.
- Notification migration: live columns and policy definitions catalogued; runtime behavior NOT TESTED.
- Messaging migration: live columns and policy catalog reviewed; update policy is broader than read-state changes.
- Document-sharing migration: live columns and policy catalog reviewed; share checks are missing, and the documents bucket is public.
- Scope migration: live, but its conflict validator uses a legacy scope value.
- Invitation delivery migration: PASS live.

## Launch blockers at Phase 1
- RLS is enabled, but public policy definitions include broad predicates that need correction and authenticated verification.
- Six buckets are public; 12 objects were counted in public `property-photos`, but their contents and intended visibility are not verified.
- Storage object policies are catalog-verified and allow broad bucket-level reads/uploads; access rules need correction.
- The live conflict validator does not cover `standalone`; aggregate data check found no current overlap, but future enforcement is not correct.
- The expired assignment found during the integrity audit was closed after approval; the room synchronized to `available`, and a repeat aggregate returned zero assignment/status mismatches. Other trigger paths remain untested.
- Date passage alone still does not close expired assignments; a reliable scheduled expiry mechanism is needed.
- No authenticated cross-account test has occurred.

## Claude remaining work
- Add or adjust migrations only after SQL catalog results identify a gap.
- Do not apply any migration automatically.
- Do not delete or merge duplicate records without a result-based approval.
