export interface UnitEconomicsInput {
  priceStars: number;
  /** What a customer pays per Star (USD). VERIFY against Telegram before launch. */
  starUserPriceUsd: number;
  /** What the developer receives per Star on withdrawal (USD). VERIFY before launch. */
  starPayoutUsd: number;
  /** Extra platform markup, e.g. app-store purchases do not change your payout; kept for what-if. */
  ttsCharacters: number;
  ttsCostPer1kCharsUsd: number;
  renderCostUsd: number;
  storageCostUsd: number;
  amdPerUsd: number;
}

export interface UnitEconomics {
  customerPaysUsd: number;
  customerPaysAmd: number;
  revenueUsd: number;
  revenueAmd: number;
  costUsd: number;
  marginUsd: number;
  marginPct: number;
  payoutRatio: number;
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function computeUnitEconomics(i: UnitEconomicsInput): UnitEconomics {
  const customerPaysUsd = i.priceStars * i.starUserPriceUsd;
  const revenueUsd = i.priceStars * i.starPayoutUsd;
  const costUsd = (i.ttsCharacters / 1000) * i.ttsCostPer1kCharsUsd + i.renderCostUsd + i.storageCostUsd;
  const marginUsd = revenueUsd - costUsd;
  return {
    customerPaysUsd: round(customerPaysUsd),
    customerPaysAmd: Math.round(customerPaysUsd * i.amdPerUsd),
    revenueUsd: round(revenueUsd),
    revenueAmd: Math.round(revenueUsd * i.amdPerUsd),
    costUsd: round(costUsd, 3),
    marginUsd: round(marginUsd),
    marginPct: revenueUsd > 0 ? round((marginUsd / revenueUsd) * 100, 1) : 0,
    payoutRatio: customerPaysUsd > 0 ? round(revenueUsd / customerPaysUsd, 3) : 0,
  };
}

/** Smallest Star price whose customer-side price reaches targetAmd. */
export function starsForTargetAmd(targetAmd: number, amdPerUsd: number, starUserPriceUsd: number): number {
  return Math.ceil(targetAmd / amdPerUsd / starUserPriceUsd);
}
