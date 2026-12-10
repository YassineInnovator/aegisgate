// Cost estimate (SPEC Phase 2, R3): tokens times each model's PAID list price, even on a
// free tier, so the dashboard can show what the free tiers save. Local models cost 0.
import type { ChatUsage, ProviderLocation } from "../types.js";

export interface ModelPrice {
  /** USD per 1M input tokens, cached tokens excluded (ChatUsage.inputTokens). */
  inputUsdPerMTok: number;
  /** USD per 1M input tokens served from the provider's prompt cache. */
  cachedInputUsdPerMTok: number;
  /** USD per 1M output tokens, reasoning and thinking included (C7). */
  outputUsdPerMTok: number;
  /** This model is used on the provider's free tier: nothing is actually charged (R1, R3). */
  freeTier: boolean;
}

/** Provider name -> model id -> price. */
export type PriceTable = Readonly<Record<string, Readonly<Record<string, ModelPrice>>>>;

/**
 * Paid list prices of the default cloud models, checked 2026-12-10 (see SPEC, decision 10).
 * - Groq openai/gpt-oss-120b: console.groq.com/docs/model/openai/gpt-oss-120b
 *   ($0.33 input, $0.17 cached input, $0.71 output). Used on Groq's free plan.
 * - Gemini gemini-3.5-flash-lite: aistudio.google.com/docs/pricing, Standard paid tier
 *   ($0.30 input, $0.03 context caching, $2.50 output). "Free of charge" on the free tier.
 *   Explicit-cache storage ($1.00 / 1M tokens / hour) is not counted: the gateway uses none.
 * A model missing from the table has no estimate (estimatedCostEur: null): add a line here.
 */
export const DEFAULT_PRICES: PriceTable = {
  groq: {
    "openai/gpt-oss-120b": { inputUsdPerMTok: 0.33, cachedInputUsdPerMTok: 0.17, outputUsdPerMTok: 0.71, freeTier: true },
  },
  gemini: {
    "gemini-3.5-flash-lite": { inputUsdPerMTok: 0.3, cachedInputUsdPerMTok: 0.03, outputUsdPerMTok: 2.5, freeTier: true },
  },
};

/** US dollars per euro: ECB euro reference rate of 2026-12-09. List prices are in USD. */
export const USD_PER_EUR = 1.088;

/** The price of one provider's model, or undefined when the table has none. */
export function findPrice(prices: PriceTable, provider: string, model: string): ModelPrice | undefined {
  return prices[provider]?.[model];
}

/**
 * R3: the estimated cost in EUR of one answer. Local is 0. A cloud model missing from the
 * table gives null (unknown), never 0, so the dashboard can't mistake it for free.
 */
export function estimateCostEur(
  answer: { location: ProviderLocation; provider: string; model: string; usage: ChatUsage },
  prices: PriceTable = DEFAULT_PRICES,
  usdPerEur: number = USD_PER_EUR,
): number | null {
  if (answer.location === "local") return 0;
  const price = findPrice(prices, answer.provider, answer.model);
  if (!price) return null;
  const { inputTokens, cachedTokens, outputTokens } = answer.usage;
  const usd =
    (inputTokens * price.inputUsdPerMTok +
      cachedTokens * price.cachedInputUsdPerMTok +
      outputTokens * price.outputUsdPerMTok) /
    1_000_000;
  return usd / usdPerEur;
}
