export function normalizeTenantRoster(tenants) {
  if (!Array.isArray(tenants) || tenants.length === 0) {
    throw new Error('At least one tenant is required');
  }

  const seenEmails = new Set();
  const roster = tenants.map((tenant) => {
    const email = String(tenant?.email || '').trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new Error('A valid tenant email is required');
    }
    if (seenEmails.has(email)) {
      throw new Error(`Duplicate tenant email: ${email}`);
    }
    seenEmails.add(email);
    return {
      first_name: String(tenant?.first_name || '').trim(),
      last_name: String(tenant?.last_name || '').trim(),
      email,
      is_lead: tenants.length === 1 || Boolean(tenant?.is_lead),
    };
  });

  if (roster.filter((tenant) => tenant.is_lead).length !== 1) {
    throw new Error('Exactly one lead tenant is required');
  }
  return roster;
}

export function normalizeDraftTenantRoster(tenants) {
  if (tenants == null) return [];
  if (!Array.isArray(tenants)) throw new Error('Tenants must be a list');

  return tenants
    .map((tenant) => {
      if (!tenant || typeof tenant !== 'object' || Array.isArray(tenant)) {
        throw new Error('Each tenant must be an object');
      }

      return {
        first_name: String(tenant.first_name || '').trim(),
        last_name: String(tenant.last_name || '').trim(),
        email: String(tenant.email || '').trim().toLowerCase(),
        is_lead: Boolean(tenant.is_lead),
      };
    })
    .filter((tenant) => tenant.first_name || tenant.last_name || tenant.email);
}

export function attachTenantRelationships(tenancies, occupants, properties, buildings, landlords) {
  const byId = (rows) => new Map((rows || []).map((row) => [row.id, row]));
  const propertyById = byId(properties);
  const buildingById = byId(buildings);
  const landlordById = byId(landlords);
  const occupantsByTenancy = new Map();

  for (const occupant of occupants || []) {
    if (!occupantsByTenancy.has(occupant.tenancy_id)) {
      occupantsByTenancy.set(occupant.tenancy_id, occupant);
    }
  }

  return (tenancies || []).map((tenancy) => ({
    ...tenancy,
    property: propertyById.get(tenancy.property_id) || null,
    building: buildingById.get(tenancy.building_id) || null,
    landlord: landlordById.get(tenancy.landlord_id) || null,
    occupant: occupantsByTenancy.get(tenancy.id) || null,
  }));
}
