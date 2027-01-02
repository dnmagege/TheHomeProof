export const APPLICATION_STATUSES = Object.freeze([
  'draft',
  'submitted',
  'under_review',
  'additional_info_requested',
  'approved',
  'rejected',
  'withdrawn',
]);

export const NOTICE_CATEGORIES = Object.freeze([
  'General tenancy communication',
  'Property access arrangements',
  'Inspection notifications',
  'Maintenance-related notices',
  'Rent-related notices',
  'Tenancy correspondence',
  'Other landlord-defined notice',
]);

export function isApplicationStatusAllowed(status) {
  return APPLICATION_STATUSES.includes(status);
}

export function isNoticeCategoryAllowed(category) {
  return NOTICE_CATEGORIES.includes(category);
}

export function canLandlordEditNotice(status) {
  return status === 'draft';
}
