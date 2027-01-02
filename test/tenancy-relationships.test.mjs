import test from 'node:test';
import assert from 'node:assert/strict';
import { attachTenantRelationships, normalizeDraftTenantRoster, normalizeTenantRoster } from '../lib/tenancyRelationships.mjs';

test('normalizes multiple tenancy occupants and requires one lead', () => {
  assert.deepEqual(normalizeTenantRoster([
    { first_name: ' Ada ', email: 'ADA@example.com', is_lead: true },
    { first_name: 'Lin', email: 'lin@example.com' },
  ]), [
    { first_name: 'Ada', last_name: '', email: 'ada@example.com', is_lead: true },
    { first_name: 'Lin', last_name: '', email: 'lin@example.com', is_lead: false },
  ]);
});

test('rejects duplicate emails regardless of case and multiple lead occupants', () => {
  assert.throws(() => normalizeTenantRoster([
    { email: 'tenant@example.com', is_lead: true },
    { email: ' TENANT@example.com ', is_lead: false },
  ]), /Duplicate tenant email/);

  assert.throws(() => normalizeTenantRoster([
    { email: 'one@example.com', is_lead: true },
    { email: 'two@example.com', is_lead: true },
  ]), /Exactly one lead tenant/);
});

test('preserves partial draft occupants without treating them as active tenant relationships', () => {
  assert.deepEqual(normalizeDraftTenantRoster([
    { first_name: ' Ada ', last_name: '', email: ' ADA@example.com ', is_lead: true },
    { first_name: '', last_name: '', email: '', is_lead: false },
    { first_name: 'Lin', last_name: 'Park', email: '', is_lead: false },
  ]), [
    { first_name: 'Ada', last_name: '', email: 'ada@example.com', is_lead: true },
    { first_name: 'Lin', last_name: 'Park', email: '', is_lead: false },
  ]);
});

test('keeps overlapping and historical tenant relationships attached to their own landlords', () => {
  const rows = attachTenantRelationships([
    { id: 'active-a', landlord_id: 'landlord-a', property_id: 'property-a', status: 'active' },
    { id: 'active-b', landlord_id: 'landlord-b', property_id: 'property-b', status: 'active' },
    { id: 'ended-c', landlord_id: 'landlord-c', property_id: 'property-c', status: 'ended' },
  ], [
    { tenancy_id: 'active-a', user_id: 'same-person', email: 'person@example.com' },
    { tenancy_id: 'active-b', user_id: 'same-person', email: 'person@example.com' },
    { tenancy_id: 'ended-c', user_id: 'same-person', email: 'person@example.com' },
  ], [
    { id: 'property-a', name: 'Flat A' },
    { id: 'property-b', name: 'House B' },
    { id: 'property-c', name: 'Flat C' },
  ], [], [
    { id: 'landlord-a', name: 'Landlord A' },
    { id: 'landlord-b', name: 'Landlord B' },
    { id: 'landlord-c', name: 'Landlord C' },
  ]);

  assert.equal(rows.length, 3);
  assert.equal(rows[0].landlord.name, 'Landlord A');
  assert.equal(rows[1].landlord.name, 'Landlord B');
  assert.equal(rows[1].property.name, 'House B');
  assert.equal(rows[1].status, 'active');
  assert.equal(rows[2].landlord.name, 'Landlord C');
  assert.equal(rows[2].property.name, 'Flat C');
  assert.equal(rows[2].status, 'ended');
});
