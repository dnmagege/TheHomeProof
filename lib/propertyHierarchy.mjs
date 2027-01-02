export function normalizeUnitLabel(value) {
  return String(value || '').trim().toLocaleLowerCase('en-GB');
}

export function hasDuplicateUnitLabel(units, label, excludedId = null) {
  const normalizedLabel = normalizeUnitLabel(label);
  return Boolean(normalizedLabel) && units.some((unit) => (
    unit.id !== excludedId
    && normalizeUnitLabel(unit.unit_name || unit.name) === normalizedLabel
  ));
}

export function buildPropertyHierarchy(properties = [], buildings = []) {
  const buildingGroups = buildings.map((building) => ({
    ...building,
    units: properties.filter((property) => property.building_id === building.id),
  }));
  const buildingIds = new Set(buildings.map((building) => building.id));

  return {
    buildings: buildingGroups,
    standaloneProperties: properties.filter((property) => !property.building_id),
    orphanedUnits: properties.filter((property) => property.building_id && !buildingIds.has(property.building_id)),
  };
}
