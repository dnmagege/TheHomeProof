export const INVENTORY_CONDITIONS = Object.freeze([
  'excellent',
  'good',
  'fair',
  'poor',
  'damaged',
  'unknown',
]);

const PRIVATE_INVENTORY_KEYS = new Set([
  'private_notes',
  'landlord_notes',
  'internal_notes',
  'review_history',
]);

export function validateInventoryDocument(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return 'Inventory details are required';
  }
  if (typeof document.summary !== 'string' || document.summary.length > 10000) {
    return 'Inventory summary must be 10,000 characters or fewer';
  }
  if (!Array.isArray(document.rooms) || document.rooms.length > 100) {
    return 'Inventory must contain no more than 100 rooms or areas';
  }

  let totalItems = 0;
  for (const room of document.rooms) {
    if (!room || typeof room.name !== 'string' || !room.name.trim() || room.name.length > 200) {
      return 'Each room or area needs a name of 1-200 characters';
    }
    if (!Array.isArray(room.items) || room.items.length > 250) {
      return 'Each room or area must contain no more than 250 items';
    }
    if (
      !INVENTORY_CONDITIONS.includes(room.walls_condition || 'unknown')
      || !INVENTORY_CONDITIONS.includes(room.floor_condition || 'unknown')
    ) {
      return 'Room conditions must use a supported condition';
    }
    if (typeof (room.overall_notes || '') !== 'string' || (room.overall_notes || '').length > 5000) {
      return 'Room notes must be 5,000 characters or fewer';
    }

    totalItems += room.items.length;
    for (const item of room.items) {
      if (!item || typeof item.item !== 'string' || !item.item.trim() || item.item.length > 200) {
        return 'Each item needs a name of 1-200 characters';
      }
      if (!INVENTORY_CONDITIONS.includes(item.condition || 'unknown')) {
        return 'Each item must use a supported condition';
      }
      if (
        item.quantity !== '' && item.quantity != null
        && (!Number.isFinite(Number(item.quantity)) || Number(item.quantity) < 0)
      ) {
        return 'Item quantities must be non-negative numbers';
      }
      for (const key of ['description', 'notes']) {
        if (item[key] != null && (typeof item[key] !== 'string' || item[key].length > 5000)) {
          return `Item ${key} must be 5,000 characters or fewer`;
        }
      }
    }
  }
  if (totalItems > 1000) return 'Inventory must contain no more than 1,000 items';
  return null;
}

export function publicInventoryDocument(document) {
  if (Array.isArray(document)) return document.map(publicInventoryDocument);
  if (!document || typeof document !== 'object') return document;

  return Object.fromEntries(
    Object.entries(document)
      .filter(([key]) => !PRIVATE_INVENTORY_KEYS.has(key.toLowerCase()))
      .map(([key, value]) => [key, publicInventoryDocument(value)]),
  );
}
