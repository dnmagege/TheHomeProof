import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPropertyHierarchy, hasDuplicateUnitLabel, normalizeUnitLabel } from '../lib/propertyHierarchy.mjs';

test('groups flats under their building and keeps standalone properties separate', () => {
  const hierarchy = buildPropertyHierarchy([
    { id: 'house', name: 'Standalone house', building_id: null },
    { id: 'flat-1', unit_name: 'Flat 1', building_id: 'building' },
    { id: 'flat-2', unit_name: 'Flat 2', building_id: 'building' },
    { id: 'flat-3', unit_name: 'Flat 3', building_id: 'building' },
  ], [{ id: 'building', name: 'Riverside Apartments' }]);

  assert.deepEqual(hierarchy.standaloneProperties.map(({ id }) => id), ['house']);
  assert.deepEqual(hierarchy.buildings[0].units.map(({ id }) => id), ['flat-1', 'flat-2', 'flat-3']);
  assert.deepEqual(hierarchy.orphanedUnits, []);
});

test('does not present a unit with an unavailable parent as a standalone property', () => {
  const hierarchy = buildPropertyHierarchy([
    { id: 'flat', name: 'Flat', building_id: 'missing-building' },
  ]);

  assert.deepEqual(hierarchy.standaloneProperties, []);
  assert.deepEqual(hierarchy.orphanedUnits.map(({ id }) => id), ['flat']);
});

test('normalizes unit labels for case- and whitespace-insensitive duplicate checks', () => {
  assert.equal(normalizeUnitLabel('  FLAT 2 '), 'flat 2');
  const units = [{ id: 'existing', unit_name: 'Flat 2' }];
  assert.equal(hasDuplicateUnitLabel(units, ' FLAT 2 '), true);
  assert.equal(hasDuplicateUnitLabel(units, 'Flat 3'), false);
  assert.equal(hasDuplicateUnitLabel(units, 'Flat 2', 'existing'), false);
});
