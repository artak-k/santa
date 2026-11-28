import { computeUnitEconomics, starsForTargetAmd } from './unit-economics';

const base = { priceStars: 330, starUserPriceUsd: 0.02, starPayoutUsd: 0.013, ttsCharacters: 400, ttsCostPer1kCharsUsd: 0.1, renderCostUsd: 0.01, storageCostUsd: 0.001, amdPerUsd: 378 };

describe('unit economics', () => {
  it('computes revenue, cost and margin', () => {
    const e = computeUnitEconomics(base);
    expect(e.customerPaysUsd).toBe(6.6);
    expect(e.revenueUsd).toBe(4.29);
    expect(e.costUsd).toBe(0.051);
    expect(e.marginUsd).toBe(4.24);
    expect(e.payoutRatio).toBe(0.65);
    expect(e.customerPaysAmd).toBe(2495);
  });
  it('handles zero price', () => {
    expect(computeUnitEconomics({ ...base, priceStars: 0 }).marginPct).toBe(0);
  });
  it('finds the Star price for a target AMD amount', () => {
    expect(starsForTargetAmd(2500, 378, 0.02)).toBe(331);
  });
});
