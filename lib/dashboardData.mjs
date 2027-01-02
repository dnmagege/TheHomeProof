import { buildPropertyHierarchy } from './propertyHierarchy.mjs';

export function monthlyRentEquivalent(tenancy) {
  if (tenancy?.rent_amount == null || tenancy.rent_amount === '') return null;
  const amount = Number(tenancy?.rent_amount);
  if (!Number.isFinite(amount) || amount < 0) return null;

  const frequency = String(tenancy.rent_frequency || 'monthly').toLowerCase();
  const multiplier = {
    weekly: 52 / 12,
    fortnightly: 26 / 12,
    monthly: 1,
    quarterly: 1 / 3,
    yearly: 1 / 12,
    annually: 1 / 12,
    annual: 1 / 12,
  }[frequency];

  return multiplier == null ? null : amount * multiplier;
}

export function summarizeLandlordPortfolio({
  properties = [],
  buildings = [],
  tenancies = [],
  maintenance = [],
  inspections = [],
  compliance = [],
  today = new Date(),
}) {
  const hierarchy = buildPropertyHierarchy(properties, buildings);
  const currentDate = today.toISOString().slice(0, 10);
  const activeTenancies = tenancies.filter((tenancy) => (
    tenancy.status === 'active' && (!tenancy.end_date || tenancy.end_date >= currentDate)
  ));
  const knownMonthlyRent = activeTenancies
    .map(monthlyRentEquivalent)
    .filter((amount) => amount != null);

  return {
    standaloneProperties: hierarchy.standaloneProperties.length,
    buildings: hierarchy.buildings.length,
    units: hierarchy.buildings.reduce((count, building) => count + building.units.length, 0)
      + hierarchy.orphanedUnits.length,
    activeTenancies: activeTenancies.length,
    activeOccupants: activeTenancies.reduce((count, tenancy) => (
      count + (tenancy.occupants || []).filter((occupant) => occupant.user_id).length
    ), 0),
    monthlyRent: knownMonthlyRent.reduce((sum, amount) => sum + amount, 0),
    monthlyRentCount: knownMonthlyRent.length,
    outstandingRentAvailable: false,
    openMaintenance: maintenance.filter((request) => !['closed', 'resolved'].includes(request.status)),
    upcomingInspections: inspections.filter((inspection) => (
      inspection.scheduled_at
      && new Date(inspection.scheduled_at) >= today
      && inspection.status !== 'cancelled'
    )),
    complianceAlerts: compliance.filter((item) => {
      if (!item.expiry_date) return false;
      const daysUntilExpiry = Math.ceil((new Date(`${item.expiry_date}T00:00:00`) - today) / 86400000);
      return daysUntilExpiry <= 60;
    }),
    draftTenancies: tenancies.filter((tenancy) => tenancy.status === 'draft'),
  };
}

export function selectTenantTenancy(tenancies, requestedId = null, today = new Date()) {
  if (!Array.isArray(tenancies) || tenancies.length === 0) return null;
  if (requestedId) return tenancies.find((tenancy) => tenancy.id === requestedId) || null;
  const currentDate = today.toISOString().slice(0, 10);
  return tenancies.find((tenancy) => (
    tenancy.status === 'active' && (!tenancy.end_date || tenancy.end_date >= currentDate)
  )) || tenancies[0];
}
