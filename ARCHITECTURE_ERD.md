# TheHomeProof Hierarchical Relational Architecture

## Status

This is the audited, proposed entity model for the existing Supabase database. It is additive and preserves current user, property, tenancy, and evidence records.

## Existing Tables

- `profiles`
- `properties` (currently property units and standalone properties)
- `tenancies`
- `contracts`
- `inventories`
- `inspections`
- `issues`
- `compliance_items`
- `documents`
- `messages`
- `maintenance_requests`
- `payments`, `receipts`
- `subscription_plans`, `user_subscriptions`
- `tenancy_occupants`
- `tenancy_invitations`

## Proposed Hierarchy

```mermaid
erDiagram
    PROFILES ||--o{ BUILDINGS : manages
    PROFILES ||--o{ BUILDING_MANAGERS : assigned
    BUILDINGS ||--o{ PROPERTIES : contains
    PROFILES ||--o{ PROPERTIES : owns
    PROPERTIES ||--o{ ROOMS : contains
    PROPERTIES ||--o{ COMMUNAL_AREAS : contains
    BUILDINGS ||--o{ COMMUNAL_AREAS : contains
    PROPERTIES ||--o{ TENANCIES : has
    TENANCIES ||--o{ TENANCY_OCCUPANTS : includes
    PROFILES ||--o{ TENANCY_OCCUPANTS : is
    TENANCIES ||--o{ TENANCY_ROOM_ASSIGNMENTS : covers
    ROOMS ||--o{ TENANCY_ROOM_ASSIGNMENTS : is_assigned
    TENANCIES ||--o{ INVENTORIES : has
    TENANCIES ||--o{ INSPECTIONS : has
    TENANCIES ||--o{ DOCUMENTS : has
    TENANCIES ||--o{ MAINTENANCE_REQUESTS : has
    TENANCIES ||--o{ MESSAGES : has
    PROPERTIES ||--o{ INVENTORIES : has
    ROOMS ||--o{ INVENTORIES : has
    COMMUNAL_AREAS ||--o{ INVENTORIES : has
    BUILDINGS ||--o{ INVENTORIES : has
```

## Proposed Tables

### `buildings`

- `id`
- `landlord_id`
- `name`
- `building_type`
- `address_line1`
- `address_line2`
- `city`
- `postcode`
- `country`
- `description`
- `photo_urls`
- `shared_facilities`
- `created_at`, `updated_at`

### `building_managers`

Optional future delegation support. It permits more than one authorised manager without changing the property hierarchy.

- `building_id`
- `profile_id`
- `role`
- `created_at`

### `properties`

Existing table retained. Add:

- `building_id nullable`
- `unit_name`
- `property_type`
- `bedrooms`
- `bathrooms`
- `description`
- `area_sqm`
- `management_mode` (`standalone` or `building_unit`)
- `updated_at`

Standalone properties retain `building_id = NULL`. Apartment block units set `building_id` and remain independent properties.

### `rooms`

- `id`
- `property_id`
- `name`
- `room_type`
- `description`
- `dimensions`
- `furnishing`
- `rent_amount`
- `status` (`available`, `occupied`, `reserved`, `unavailable`)
- `photo_urls`
- `created_at`, `updated_at`

### `communal_areas`

- `id`
- `building_id nullable`
- `property_id nullable`
- Exactly one of `building_id` or `property_id` must be set.
- `name`
- `area_type`
- `description`
- `photo_urls`
- `created_at`, `updated_at`

### `tenancies`

Existing table retained. Add:

- `scope` (`whole_property`, `room`)
- `tenancy_type` (`fixed`, `periodic`, `short_hold`, `other`)
- `status` (`draft`, `active`, `ended`, `cancelled`)
- `updated_at`

A tenancy for a whole property is a property-level tenancy. A room tenancy records assigned rooms separately in `tenancy_room_assignments`.

### `tenancy_room_assignments`

- `tenancy_id`
- `room_id`
- `assigned_at`
- `ended_at nullable`
- `rent_amount nullable`
- `created_by`

One room may not have two active assignments. Historical assignments remain by setting `ended_at`.

### `tenancy_occupants`

Add if not already present:

- `tenancy_id`
- `user_id nullable`
- `first_name`
- `last_name`
- `email`
- `is_lead`
- `permissions` JSONB
- timestamps

## Existing Evidence Relationships

The following existing tables will gain nullable scope foreign keys:

- `inventories`: `building_id`, `property_id`, `room_id`, `communal_area_id`, `tenancy_id`
- `inspections`: same scope columns
- `documents`: same scope columns
- `maintenance_requests`: same scope columns
- `issues`: same scope columns
- `messages`: `tenancy_id`, `maintenance_request_id`, existing property references

Scope rules are validated as application constraints and RLS, not by assuming one relationship type.

## Migration Safety

- No existing tables are dropped.
- No existing rows are deleted.
- No existing columns are renamed or made NOT NULL.
- Existing properties remain standalone by default.
- Existing tenancies remain property-linked and become `whole_property` only if a new scope value is backfilled.
- A separate migration review runs before conflict constraints are enforced.
- Building data is optional and created only through new landlord workflows.
- Existing evidence remains associated with its existing property and tenancy.

## Occupancy Conflict Rules

1. A whole-property tenancy may not overlap an active room tenancy for the same property.
2. A room may not have overlapping active assignments.
3. A room may belong to only one property.
4. A tenancy must belong to a property and any assigned rooms must belong to that same property.
5. Historical assignments remain with `ended_at` set instead of deleting records.

## RLS Principles

- Building access does not imply private tenancy access.
- A landlord is authorised through `landlord_id`, `building_managers`, or a linked property.
- A tenant is authorised only through active `tenancy_occupants` plus the relevant room assignment.
- Documents require explicit sharing or relevance to an occupant's accepted tenancy.
- Private room records are inaccessible to other occupants unless explicitly permitted.
