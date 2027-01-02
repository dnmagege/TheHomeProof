function parseDate(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

function toDateString(date) {
  return date.toISOString().slice(0, 10);
}

function addDays(date, days) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

function addMonths(date, months, dueDay = date.getUTCDate()) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const targetMonth = new Date(Date.UTC(year, month, 1));
  const lastDay = new Date(Date.UTC(targetMonth.getUTCFullYear(), targetMonth.getUTCMonth() + 1, 0)).getUTCDate();
  targetMonth.setUTCDate(Math.min(dueDay, lastDay));
  return targetMonth;
}

function periodStep(frequency) {
  const normalized = String(frequency || 'monthly').toLowerCase();
  if (normalized === 'weekly') return { days: 7 };
  if (normalized === 'fortnightly' || normalized === 'biweekly') return { days: 14 };
  if (normalized === 'quarterly') return { months: 3 };
  if (normalized === 'yearly' || normalized === 'annually') return { months: 12 };
  return { months: 1 };
}

function rentFrequencyChanges(tenancy) {
  return (Array.isArray(tenancy?.rent_change_history) ? tenancy.rent_change_history : [])
    .map((change, index) => ({
      previousFrequency: change.previous_frequency,
      newFrequency: change.new_frequency,
      effectiveDate: String(change.effective_date || change.changed_at || '').slice(0, 10),
      index,
    }))
    .filter((change) => change.previousFrequency && change.newFrequency
      && parseDate(change.effectiveDate))
    .sort((left, right) => left.effectiveDate.localeCompare(right.effectiveDate) || left.index - right.index);
}

function initialRentFrequency(tenancy, changes) {
  return changes[0]?.previousFrequency || tenancy?.rent_frequency || 'monthly';
}

function frequencyForDate(date, initialFrequency, changes) {
  let frequency = initialFrequency;
  for (const change of changes) {
    if (change.effectiveDate > date) break;
    frequency = change.newFrequency;
  }
  return frequency;
}

function nextPeriodStart(periodStart, frequency, changes) {
  const step = periodStep(frequency);
  let nextStart = step.days
    ? addDays(periodStart, step.days)
    : addMonths(periodStart, step.months, 1);
  const changesBeforeNext = changes.filter((change) =>
    change.effectiveDate > toDateString(periodStart)
    && change.effectiveDate <= toDateString(nextStart));
  const transition = changesBeforeNext[changesBeforeNext.length - 1];
  if (transition && periodStep(transition.newFrequency).months && nextStart.getUTCDate() !== 1) {
    nextStart = addMonths(nextStart, 1, 1);
  }
  return nextStart;
}

function rentAmountForDate(tenancy, date) {
  const history = (Array.isArray(tenancy?.rent_change_history) ? tenancy.rent_change_history : [])
    .map((change) => ({
      amount: Number(change.new_amount),
      effectiveDate: String(change.changed_at || '').slice(0, 10),
      previousAmount: change.previous_amount == null ? Number.NaN : Number(change.previous_amount),
    }))
    .filter((change) => Number.isFinite(change.amount) && /^\d{4}-\d{2}-\d{2}$/.test(change.effectiveDate))
    .sort((left, right) => left.effectiveDate.localeCompare(right.effectiveDate));
  if (!history.length) return Number(tenancy?.rent_amount || 0);

  let amount = Number.isFinite(history[0].previousAmount)
    ? history[0].previousAmount
    : Number(tenancy?.rent_amount || 0);
  for (const change of history) {
    if (change.effectiveDate > date) break;
    amount = change.amount;
  }
  return amount;
}

export function normalizeRentPeriod(value) {
  const normalized = String(value || '').trim();
  const dateValue = /^\d{4}-\d{2}$/.test(normalized) ? `${normalized}-01` : normalized;
  return parseDate(dateValue) ? dateValue : null;
}

export function isRentPeriodForTenancy(tenancy, periodValue) {
  const period = parseDate(periodValue);
  const start = parseDate(tenancy?.start_date);
  const end = parseDate(tenancy?.end_date);
  if (!period || !start) return false;

  const changes = rentFrequencyChanges(tenancy);
  const initialFrequency = initialRentFrequency(tenancy, changes);
  const initialStep = periodStep(initialFrequency);
  let periodStart = initialStep.months
    ? new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1))
    : new Date(start);
  if (period < periodStart) return false;
  for (let count = 0; count < 600 && (!end || periodStart <= end); count += 1) {
    if (periodStart.getTime() === period.getTime()) return true;
    const frequency = frequencyForDate(toDateString(periodStart), initialFrequency, changes);
    periodStart = nextPeriodStart(periodStart, frequency, changes);
    if (periodStart > period) return false;
  }
  return false;
}

export function buildRentPeriods({
  tenancy,
  payments = [],
  today = new Date().toISOString().slice(0, 10),
  futurePeriods = 12,
  maxPeriods = 600,
}) {
  const start = parseDate(tenancy?.start_date);
  const end = parseDate(tenancy?.end_date);
  const currentDate = parseDate(today);
  if (!start || !currentDate) return [];

  const changes = rentFrequencyChanges(tenancy);
  const initialFrequency = initialRentFrequency(tenancy, changes);
  const initialStep = periodStep(initialFrequency);
  const dueDay = Math.min(31, Math.max(1, Number(tenancy.rent_due_day) || start.getUTCDate()));
  const startMonth = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  let periodStart = initialStep.months
    ? startMonth
    : new Date(start);
  const periodRows = [];

  for (let count = 0; count < maxPeriods; count += 1) {
    if (end && periodStart > end) break;
    const frequency = frequencyForDate(toDateString(periodStart), initialFrequency, changes);
    const step = periodStep(frequency);
    const periodKey = toDateString(periodStart);
    let dueDate = step.months
      ? addMonths(periodStart, 0, dueDay)
      : new Date(periodStart);
    if (dueDate < periodStart) dueDate = addMonths(periodStart, 1, dueDay);
    if (count === 0 && dueDate < start) dueDate = new Date(start);
    const expected = rentAmountForDate(tenancy, toDateString(dueDate));

    const nextStart = nextPeriodStart(periodStart, frequency, changes);
    const periodPayments = payments.filter((payment) => {
      if (payment.rent_period) return String(payment.rent_period).slice(0, 10) === periodKey;
      const paymentDate = parseDate(payment.payment_date);
      return paymentDate && paymentDate >= periodStart && paymentDate < nextStart;
    });
    const approved = periodPayments
      .filter((payment) => payment.status === 'approved')
      .reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
    const pending = periodPayments
      .filter((payment) => payment.status === 'pending')
      .reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
    const balance = Math.max(0, expected - approved);
    const dueDateString = toDateString(dueDate);

    periodRows.push({
      period: periodKey,
      rent_frequency: frequency,
      due_date: dueDateString,
      due: expected,
      paid: approved,
      pending,
      balance,
      overdue: dueDateString < today && balance > 0,
      status: balance <= 0
        ? 'paid'
        : pending > 0
          ? 'pending'
          : dueDateString < today
            ? 'overdue'
            : 'outstanding',
      payments: periodPayments.map((payment) => payment.id),
    });
    if (toDateString(periodStart) > today && periodRows.filter((row) => row.due_date >= today).length >= futurePeriods) break;
    periodStart = nextStart;
  }

  return periodRows;
}

export function summarizeRentPeriods(periodRows) {
  const today = new Date().toISOString().slice(0, 10);
  const outstanding = periodRows
    .filter((period) => period.due_date <= today)
    .reduce((sum, period) => sum + period.balance, 0);
  const overdue = periodRows
    .filter((period) => period.overdue)
    .reduce((sum, period) => sum + period.balance, 0);
  const nextPayment = periodRows.find((period) => period.due_date >= today && period.balance > 0);
  return {
    outstanding_balance: outstanding,
    overdue_balance: overdue,
    next_payment_due: nextPayment?.due_date || null,
  };
}
