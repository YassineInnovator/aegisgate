// Cost estimate tests (SPEC Phase 2, R3). Pure functions: no network.
import { describe, expect, it } from "vitest";
import { GEMINI_DEFAULT_MODEL } from "../providers/gemini.js";
import { GROQ_DEFAULT_MODEL } from "../providers/groq.js";
import { DEFAULT_PRICES, USD_PER_EUR, estimateCostEur, findPrice, type PriceTable } from "./prices.js";

const usage = { inputTokens: 1_000, cachedTokens: 500, outputTokens: 2_000 };

describe("R3: estimated cost", () => {
  it("input, cached and output tokens times the paid list prices, converted to EUR", () => {
    // (1000 x 0.33 + 500 x 0.17 + 2000 x 0.71) / 1M = 0.001835 USD
    const cost = estimateCostEur({ location: "cloud", provider: "groq", model: GROQ_DEFAULT_MODEL, usage });
    expect(cost).toBeCloseTo(0.001835 / USD_PER_EUR, 12);
  });

  it("uses the Gemini line for Gemini", () => {
    // (1000 x 0.30 + 500 x 0.03 + 2000 x 2.50) / 1M = 0.005315 USD
    const cost = estimateCostEur({ location: "cloud", provider: "gemini", model: GEMINI_DEFAULT_MODEL, usage });
    expect(cost).toBeCloseTo(0.005315 / USD_PER_EUR, 12);
  });

  it("local costs 0, whatever its usage", () => {
    expect(estimateCostEur({ location: "local", provider: "ollama", model: "qwen2.5:3b", usage })).toBe(0);
  });

  it("a cloud model missing from the table is unknown (null), not free", () => {
    expect(estimateCostEur({ location: "cloud", provider: "groq", model: "some-new-model", usage })).toBeNull();
    expect(estimateCostEur({ location: "cloud", provider: "other", model: "x", usage })).toBeNull();
  });

  it("takes a price table and a rate from config", () => {
    const prices: PriceTable = {
      acme: { m1: { inputUsdPerMTok: 1, cachedInputUsdPerMTok: 0.5, outputUsdPerMTok: 2, freeTier: false } },
    };
    // (1000 x 1 + 500 x 0.5 + 2000 x 2) / 1M = 0.00525 USD, at 1.25 USD per EUR = 0.0042 EUR
    expect(estimateCostEur({ location: "cloud", provider: "acme", model: "m1", usage }, prices, 1.25)).toBeCloseTo(0.0042, 12);
  });
});

describe("R3: the default price table", () => {
  it("has the two default cloud models at their list prices (checked 2026-12-10), both on a free tier", () => {
    expect(findPrice(DEFAULT_PRICES, "groq", GROQ_DEFAULT_MODEL)).toEqual({
      inputUsdPerMTok: 0.33,
      cachedInputUsdPerMTok: 0.17,
      outputUsdPerMTok: 0.71,
      freeTier: true,
    });
    expect(findPrice(DEFAULT_PRICES, "gemini", GEMINI_DEFAULT_MODEL)).toEqual({
      inputUsdPerMTok: 0.3,
      cachedInputUsdPerMTok: 0.03,
      outputUsdPerMTok: 2.5,
      freeTier: true,
    });
  });

  it("converts at the ECB rate of 2026-12-09", () => {
    expect(USD_PER_EUR).toBe(1.088);
  });
});
