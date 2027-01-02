import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRentPeriods, isRentPeriodForTenancy, normalizeRentPeriod } from '../lib/rentLedger.mjs';

test('normalizes month inputs and rejects invalid rent periods', () => {
  assert.equal(normalizeRentPeriod('2027-03'), '2027-03-01');
  assert.equal(normalizeRentPeriod('2027-02-31'), null);
});

test('validates rent periods against the actual tenancy schedule', () => {
  assert.equal(isRentPeriodForTenancy({
    start_date: '2027-01-15',
    rent_frequency: 'monthly',
  }, '2027-01-01'), true);
  assert.equal(isRentPeriodForTenancy({
    start_date: '2027-01-03',
    rent_frequency: 'weekly',
  }, '2027-01-10'), true);
  assert.equal(isRentPeriodForTenancy({
    start_date: '2027-01-03',
    rent_frequency: 'weekly',
  }, '2027-01-11'), false);
});

test('aggregates approved and pending occupant payments without treating pending evidence as paid', () => {
  const periods = buildRentPeriods({
    tenancy: { start_date: '2027-01-01', rent_amount: 900, rent_frequency: 'monthly', rent_due_day: 1 },
    today: '2027-02-10',
    futurePeriods: 1,
    payments: [
      { id: 'one', rent_period: '2027-02-01', amount: 300, status: 'approved' },
      { id: 'two', rent_period: '2027-02-01', amount: 200, status: 'approved' },
      { id: 'three', rent_period: '2027-02-01', amount: 400, status: 'pending' },
    ],
  });
  const february = periods.find((period) => period.period === '2027-02-01');
  assert.equal(february.paid, 500);
  assert.equal(february.pending, 400);
  assert.equal(february.balance, 400);
  assert.equal(february.status, 'pending');
});

test('creates weekly periods from tenancy start and clamps monthly due days', () => {
  const weekly = buildRentPeriods({
    tenancy: { start_date: '2027-01-03', rent_amount: 200, rent_frequency: 'weekly' },
    today: '2027-01-10',
    futurePeriods: 1,
  });
  assert.deepEqual(weekly.slice(0, 2).map((period) => period.period), ['2027-01-03', '2027-01-10']);

  const monthly = buildRentPeriods({
    tenancy: { start_date: '2027-01-01', rent_amount: 1000, rent_frequency: 'monthly', rent_due_day: 31 },
    today: '2027-02-10',
    futurePeriods: 1,
  });
  assert.equal(monthly.find((period) => period.period === '2027-02-01').due_date, '2027-02-28');
});

test('uses rent change history for the amount due in each period', () => {
  const periods = buildRentPeriods({
    tenancy: {
      start_date: '2027-01-01',
      rent_amount: 1200,
      rent_frequency: 'monthly',
      rent_due_day: 1,
      rent_change_history: [{
        previous_amount: 1000,
        new_amount: 1200,
        changed_at: '2027-02-15T10:00:00.000Z',
      }],
    },
    today: '2027-02-20',
    futurePeriods: 1,
  });
  assert.equal(periods.find((period) => period.period === '2027-01-01').due, 1000);
  assert.equal(periods.find((period) => period.period === '2027-02-01').due, 1000);
  assert.equal(periods.find((period) => period.period === '2027-03-01').due, 1200);
});

test('preserves monthly periods and approved payments when frequency changes to weekly', () => {
  const tenancy = {
    start_date: '2027-01-01',
    rent_amount: 1000,
    rent_frequency: 'weekly',
    rent_due_day: 1,
    rent_change_history: [{
      previous_frequency: 'monthly',
      new_frequency: 'weekly',
      changed_at: '2027-02-15T10:00:00.000Z',
      effective_date: '2027-02-15',
    }],
  };
  const periods = buildRentPeriods({
    tenancy,
    today: '2027-03-10',
    futurePeriods: 2,
    payments: [{
      id: 'existing-approved',
      rent_period: '2027-02-01',
      amount: 1000,
      status: 'approved',
    }],
  });

  assert.deepEqual(periods.slice(0, 4).map(({ period, rent_frequency }) => [period, rent_frequency]), [
    ['2027-01-01', 'monthly'],
    ['2027-02-01', 'monthly'],
    ['2027-03-01', 'weekly'],
    ['2027-03-08', 'weekly'],
  ]);
  assert.equal(periods[1].paid, 1000);
  assert.equal(periods[1].balance, 0);
  assert.equal(isRentPeriodForTenancy(tenancy, '2027-02-01'), true);
  assert.equal(isRentPeriodForTenancy(tenancy, '2027-02-08'), false);
  assert.equal(isRentPeriodForTenancy(tenancy, '2027-03-08'), true);
});

test('starts a new monthly schedule at a calendar boundary after a weekly frequency change', () => {
  const periods = buildRentPeriods({
    tenancy: {
      start_date: '2027-01-03',
      end_date: '2027-02-28',
      rent_amount: 500,
      rent_frequency: 'monthly',
      rent_due_day: 3,
      rent_change_history: [{
        previous_frequency: 'weekly',
        new_frequency: 'monthly',
        changed_at: '2027-01-20T10:00:00.000Z',
        effective_date: '2027-01-20',
      }],
    },
    today: '2027-02-05',
    futurePeriods: 1,
  });

  assert.deepEqual(periods.map(({ period, rent_frequency }) => [period, rent_frequency]), [
    ['2027-01-03', 'weekly'],
    ['2027-01-10', 'weekly'],
    ['2027-01-17', 'weekly'],
    ['2027-02-01', 'monthly'],
  ]);
  assert.equal(periods[3].due_date, '2027-02-03');
});

test('does not reclassify the already scheduled period when frequency changes on its due date', () => {
  const periods = buildRentPeriods({
    tenancy: {
      start_date: '2027-01-01',
      rent_amount: 1000,
      rent_frequency: 'weekly',
      rent_due_day: 1,
      rent_change_history: [{
        previous_frequency: 'monthly',
        new_frequency: 'weekly',
        changed_at: '2027-01-01T10:00:00.000Z',
        effective_date: '2027-01-02',
      }],
    },
    today: '2027-02-10',
    futurePeriods: 2,
  });

  assert.deepEqual(periods.slice(0, 3).map(({ period, rent_frequency }) => [period, rent_frequency]), [
    ['2027-01-01', 'monthly'],
    ['2027-02-01', 'weekly'],
    ['2027-02-08', 'weekly'],
  ]);
});
