function text(value, fallback = 'Not provided') {
  const normalized = String(value ?? '').replace(/\r/g, '').trim();
  return normalized || fallback;
}

function formatAmount(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? `£${amount.toFixed(2)}` : 'To be confirmed';
}

export function buildAgreementTemplate({
  tenancy = {},
  landlord = {},
  occupants = [],
  property = {},
  building = {},
  rooms = [],
  additionalClauses = '',
}) {
  const address = [
    property.unit_name || property.name,
    property.address_line1 || building.address_line1,
    property.address_line2 || building.address_line2,
    property.city || building.city,
    property.postcode || building.postcode,
    property.country || building.country,
  ].filter(Boolean).join(', ');
  const names = occupants.map((occupant) => (
    text(occupant.name || [occupant.first_name, occupant.last_name].filter(Boolean).join(' '), occupant.email || 'Occupant')
  ));
  const assignedRooms = rooms.map((room) => text(room.name, 'Room'));
  const rentFrequency = text(tenancy.rent_frequency, 'To be agreed');
  const rentDueDay = tenancy.rent_due_day ? `Rent is due on day ${tenancy.rent_due_day} of each ${rentFrequency} period.` : 'Rent due date: to be agreed and completed by the parties.';
  const clauses = String(additionalClauses || '').trim() || '[Add any further terms agreed by the parties.]';

  return [
    'RESIDENTIAL TENANCY AGREEMENT — DRAFT TEMPLATE',
    '',
    'This editable draft is provided as a starting point only. It is not legal advice or a legally certified agreement. The landlord is responsible for checking that the agreement is suitable for the property, tenancy and applicable law before issuing it.',
    '',
    '1. PARTIES',
    `Landlord: ${text(landlord.name || landlord.email)}`,
    `Landlord contact: ${text(landlord.email)}`,
    `Tenant(s) / occupant(s): ${names.length ? names.join('; ') : 'To be confirmed'}`,
    '',
    '2. PROPERTY AND LETTING',
    `Property: ${text(address)}`,
    `Building: ${text(building.name, 'Not applicable or not provided')}`,
    `Room(s) / unit(s): ${assignedRooms.length ? assignedRooms.join('; ') : text(property.unit_name, 'Whole property or details to be confirmed')}`,
    '',
    '3. TENANCY TERM',
    `Start date: ${text(tenancy.start_date)}`,
    `End date: ${text(tenancy.end_date, 'Not specified')}`,
    `Tenancy type: ${text(tenancy.tenancy_type || tenancy.scope)}`,
    '',
    '4. RENT AND PAYMENT ARRANGEMENTS',
    `Rent: ${formatAmount(tenancy.rent_amount)} per ${rentFrequency}`,
    rentDueDay,
    'Payment method / account reference: to be completed by the landlord before issue.',
    '',
    '5. DEPOSIT',
    `Agreed deposit: ${formatAmount(tenancy.deposit_amount)}`,
    'Deposit amount, payment timing and any applicable arrangements must be confirmed by the parties before issue. Do not treat this draft as confirmation of deposit protection or legal compliance.',
    '',
    '6. RESPONSIBILITIES AND AGREED CONDITIONS',
    'The parties should record their respective responsibilities, property condition, access arrangements, utilities and any other relevant conditions here, after checking that the terms are suitable and lawful.',
    '',
    '7. ADDITIONAL AGREED CLAUSES',
    clauses,
    '',
    '8. SIGNATURES',
    'Each required tenant/occupant should review the complete issued agreement and sign separately. The landlord countersigns after the required tenant signatures have been recorded.',
    '',
    'Tenant / occupant signature(s): recorded electronically in the agreement signing history.',
    'Landlord countersignature: recorded electronically in the agreement signing history.',
    '',
    'END OF DRAFT TEMPLATE',
  ].join('\n');
}
