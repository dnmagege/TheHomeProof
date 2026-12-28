export const PROPERTY_LIMITS_CONFIG = {
  propertyLimitsEnabled: false,
  plans: {
    free: { allowance: 1, label: 'Free' },
    pro: { allowance: 10, label: 'Pro' },
    business: { allowance: null, label: 'Business' },
  },
};

export function getPropertyEntitlement(plan) {
  const normalizedPlan = String(plan || 'free').toLowerCase();
  const planConfig = PROPERTY_LIMITS_CONFIG.plans[normalizedPlan] || PROPERTY_LIMITS_CONFIG.plans.free;
  return {
    enabled: PROPERTY_LIMITS_CONFIG.propertyLimitsEnabled,
    allowance: planConfig.allowance,
    unlimited: planConfig.allowance == null,
    label: planConfig.label,
  };
}
