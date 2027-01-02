import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgreementTemplate } from '../lib/agreementWorkflow.mjs';

test('agreement draft template uses verified tenancy, unit, occupant, rent, and deposit details', () => {
  const draft = buildAgreementTemplate({
    tenancy: {
      start_date: '2027-02-01',
      end_date: '2028-01-31',
      tenancy_type: 'room',
      rent_amount: 850,
      rent_frequency: 'monthly',
      rent_due_day: 1,
      deposit_amount: 980,
    },
    landlord: { name: 'Taylor Landlord', email: 'landlord@example.test' },
    occupants: [{ first_name: 'Avery', last_name: 'Tenant' }, { name: 'Casey Occupant' }],
    property: { unit_name: 'Flat 3', address_line1: '10 Example Street', city: 'Leeds', postcode: 'LS1 1AA' },
    building: { name: 'Example House' },
    rooms: [{ name: 'Room 2' }],
  });

  assert.match(draft, /Taylor Landlord/);
  assert.match(draft, /Avery Tenant; Casey Occupant/);
  assert.match(draft, /Flat 3, 10 Example Street, Leeds, LS1 1AA/);
  assert.match(draft, /Room\(s\) \/ unit\(s\): Room 2/);
  assert.match(draft, /£850\.00 per monthly/);
  assert.match(draft, /£980\.00/);
  assert.match(draft, /not legal advice or a legally certified agreement/i);
});

test('agreement draft template uses safe editable placeholders when tenancy details are absent', () => {
  const draft = buildAgreementTemplate({});

  assert.match(draft, /Property: Not provided/);
  assert.match(draft, /Rent: To be confirmed per To be agreed/);
  assert.match(draft, /\[Add any further terms agreed by the parties\.\]/);
  assert.match(draft, /responsible for checking that the agreement is suitable/);
});
