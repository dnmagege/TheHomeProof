import test from 'node:test';
import assert from 'node:assert/strict';
import { monthlyRentEquivalent, selectTenantTenancy, summarizeLandlordPortfolio } from '../lib/dashboardData.mjs';

test('portfolio counts keep buildings, their units, and standalone properties distinct', () => {
  const summary = summarizeLandlordPortfolio({
    properties: [
      { id: 'house' },
      { id: 'flat-a', building_id: 'block' },
      { id: 'flat-b', building_id: 'block' },
    ],
    buildings: [{ id: 'block' }],
  });

  assert.equal(summary.standaloneProperties, 1);
  assert.equal(summary.buildings, 1);
  assert.equal(summary.units, 2);
});

test('monthly rent estimates include only recognized frequencies on active tenancies', () => {
  assert.equal(monthlyRentEquivalent({ rent_amount: 1200, rent_frequency: 'monthly' }), 1200);
  assert.equal(monthlyRentEquivalent({ rent_amount: 300, rent_frequency: 'weekly' }), 1300);
  assert.equal(monthlyRentEquivalent({ rent_amount: 900, rent_frequency: 'unsupported' }), null);

  const summary = summarizeLandlordPortfolio({
    tenancies: [
      { status: 'active', rent_amount: 1200, rent_frequency: 'monthly', occupants: [{ id: 'a', user_id: 'user-a' }, { id: 'b', user_id: null }] },
      { status: 'ended', rent_amount: 700, rent_frequency: 'monthly', occupants: [{ id: 'c' }] },
      { status: 'draft', occupants: [] },
    ],
    today: new Date('2026-01-15T12:00:00.000Z'),
  });

  assert.equal(summary.activeTenancies, 1);
  assert.equal(summary.activeOccupants, 1);
  assert.equal(summary.monthlyRent, 1200);
  assert.equal(summary.draftTenancies.length, 1);
  assert.equal(summary.outstandingRentAvailable, false);
});

test('tenant tenancy selection respects the requested relationship and defaults to active', () => {
  const tenancies = [
    { id: 'ended', status: 'ended' },
    { id: 'active-a', status: 'active', end_date: '2027-01-01' },
    { id: 'active-b', status: 'active' },
  ];

  assert.equal(selectTenantTenancy(tenancies, null, new Date('2026-01-01T00:00:00.000Z')).id, 'active-a');
  assert.equal(selectTenantTenancy(tenancies, 'active-b').id, 'active-b');
  assert.equal(selectTenantTenancy(tenancies, 'not-linked'), null);
});
