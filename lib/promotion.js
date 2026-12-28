const PLAN_STANDARD_PRICES = {
  pro: { standardPriceIdEnv: 'STRIPE_PRICE_PRO_MONTHLY', publicStandardPriceIdEnv: 'NEXT_PUBLIC_STRIPE_PRICE_PRO', promotionalPriceIdEnv: 'STRIPE_PRICE_PRO_PROMO_MONTHLY', publicPromotionalPriceIdEnv: 'NEXT_PUBLIC_STRIPE_PRICE_PRO_PROMO', displayName: 'Pro', standardMonthlyPence: 1500, standardPriceFallback: 'price_1UripQR0919ugxFaBcagX9wy', promotionalPriceFallback: 'price_1UripRR0919ugxFaYcD4oeZQ' },
  business: { standardPriceIdEnv: 'STRIPE_PRICE_BUSINESS_MONTHLY', publicStandardPriceIdEnv: 'NEXT_PUBLIC_STRIPE_PRICE_BUSINESS', promotionalPriceIdEnv: 'STRIPE_PRICE_BUSINESS_PROMO_MONTHLY', publicPromotionalPriceIdEnv: 'NEXT_PUBLIC_STRIPE_PRICE_BUSINESS_PROMO', displayName: 'Business', standardMonthlyPence: 4500, standardPriceFallback: 'price_1UripRR0919ugxFaa5bmeQtJ', promotionalPriceFallback: 'price_1UripRR0919ugxFa7a58S2pV' },
};

function parseBoolean(value, fallback = false) {
  if (value == null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

export function getPromotionConfig() {
  const enabled = parseBoolean(process.env.PROMOTION_ENABLED ?? process.env.NEXT_PUBLIC_PROMOTION_ENABLED, true);
  const discountPercent = Math.min(100, Math.max(0, Number(process.env.PROMOTION_DISCOUNT_PERCENT ?? process.env.NEXT_PUBLIC_PROMOTION_DISCOUNT_PERCENT ?? 50)));
  const configuredPlans = String(process.env.PROMOTION_PLANS ?? process.env.NEXT_PUBLIC_PROMOTION_PLANS ?? 'pro,business')
    .split(',')
    .map((plan) => plan.trim().toLowerCase())
    .filter((plan) => PLAN_STANDARD_PRICES[plan]);

  const plans = Object.fromEntries(Object.entries(PLAN_STANDARD_PRICES).map(([plan, config]) => {
    const standardMonthlyPence = config.standardMonthlyPence;
    const promotionalMonthlyPence = enabled && configuredPlans.includes(plan)
      ? Math.round(standardMonthlyPence * (100 - discountPercent) / 100)
      : standardMonthlyPence;
    return [plan, {
      plan,
      name: config.displayName,
      enabled: enabled && configuredPlans.includes(plan),
      discountPercent,
      standardMonthlyPence,
      promotionalMonthlyPence,
      standardMonthlyAmount: `£${(standardMonthlyPence / 100).toFixed(2).replace('.00', '')}`,
      promotionalMonthlyAmount: `£${(promotionalMonthlyPence / 100).toFixed(2).replace('.00', '')}`,
      standardPriceId: process.env[config.standardPriceIdEnv] || process.env[config.publicStandardPriceIdEnv] || config.standardPriceFallback,
      promotionalPriceId: process.env[config.promotionalPriceIdEnv] || process.env[config.publicPromotionalPriceIdEnv] || config.promotionalPriceFallback,
    }];
  }));

  return { enabled, discountPercent, configuredPlans, plans };
}

export function getPromotionalCheckoutPriceId(plan) {
  const config = getPromotionConfig();
  const planConfig = config.plans[plan];
  if (!planConfig?.enabled) return planConfig?.standardPriceId || null;
  return planConfig.promotionalPriceId || planConfig.standardPriceId;
}
