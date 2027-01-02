import test from 'node:test';
import assert from 'node:assert/strict';
import { publicInventoryDocument, validateInventoryDocument } from '../lib/inventoryData.mjs';

test('accepts a manually created inventory with multiple room items', () => {
  const document = {
    summary: 'Move-in observations',
    rooms: [{
      name: 'Living room',
      walls_condition: 'good',
      floor_condition: 'fair',
      overall_notes: 'Small mark near the window',
      items: [
        { item: 'Sofa', description: 'Two-seat fabric sofa', quantity: 1, condition: 'good', notes: 'Blue' },
        { item: 'Lamp', quantity: 2, condition: 'unknown' },
      ],
    }],
  };
  assert.equal(validateInventoryDocument(document), null);
});

test('rejects invalid item conditions, negative quantities, and excessive item counts', () => {
  const base = { summary: '', rooms: [{ name: 'Kitchen', items: [{ item: 'Oven', condition: 'good' }] }] };
  assert.match(validateInventoryDocument({
    ...base,
    rooms: [{ ...base.rooms[0], items: [{ item: 'Oven', condition: 'new' }] }],
  }), /supported condition/);
  assert.match(validateInventoryDocument({
    ...base,
    rooms: [{ ...base.rooms[0], items: [{ item: 'Oven', condition: 'good', quantity: -1 }] }],
  }), /non-negative/);
  assert.match(validateInventoryDocument({
    summary: '',
    rooms: Array.from({ length: 101 }, (_, index) => ({ name: `Room ${index}`, items: [] })),
  }), /100 rooms/);
});

test('removes private notes and draft review history from tenant-facing inventory data', () => {
  const document = publicInventoryDocument({
    summary: 'Shared summary',
    review_history: [{ snapshot: { summary: 'Unshared draft' } }],
    private_notes: 'Landlord only',
    rooms: [{
      name: 'Bedroom',
      items: [{
        item: 'Bed',
        notes: 'Shared item observation',
        landlord_notes: 'Do not share',
      }],
    }],
  });
  assert.equal(document.summary, 'Shared summary');
  assert.equal('review_history' in document, false);
  assert.equal('private_notes' in document, false);
  assert.equal('landlord_notes' in document.rooms[0].items[0], false);
  assert.equal(document.rooms[0].items[0].notes, 'Shared item observation');
});
