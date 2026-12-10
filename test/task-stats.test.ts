import { describe, expect, it } from "vitest";
import {
  calculateCacheHitRatio,
  calculateOutputTokenRate,
  calculateTotalTokens,
  formatCacheHitRatio,
  formatCompactCacheHitRatio,
  formatCompactOutputTokenRate,
  formatCompactTotalTokens,
  formatCostUsd,
  formatOutputTokenRate,
  formatTokenCount,
  formatTotalTokens,
} from "../src/task-stats.js";

describe("cost formatting", () => {
  it("rounds USD costs to cents with exactly two decimal places", () => {
    expect(formatCostUsd(0.661)).toBe("$0.66");
    expect(formatCostUsd(0.0063)).toBe("$0.01");
    expect(formatCostUsd(0)).toBe("$0.00");
    expect(formatCostUsd(Number.NaN)).toBe("$0.00");
  });
});

describe("token count formatting", () => {
  it("uses at most one decimal place for every compact token count", () => {
    expect(formatTokenCount(392_240)).toBe("392.2k");
    expect(formatTokenCount(120_000)).toBe("120k");
    expect(formatTokenCount(850)).toBe("850");
  });
});

describe("total token count", () => {
  it("uses Pi's provider-reported total, including cache traffic", () => {
    const stats = { inputTokens: 1200, outputTokens: 400, totalTokens: 81_600 };

    expect(calculateTotalTokens(stats)).toBe(81_600);
    expect(formatTotalTokens(stats)).toBe("81.6k tok");
  });

  it("falls back to all reported token components", () => {
    const stats = {
      inputTokens: 1200,
      outputTokens: 400,
      cacheReadTokens: 78_000,
      cacheWriteTokens: 2000,
    };

    expect(calculateTotalTokens(stats)).toBe(81_600);
    expect(formatTotalTokens(stats)).toBe("81.6k tok");
  });

  it("falls back to input plus output for legacy execution stats", () => {
    const stats = { inputTokens: 1200, outputTokens: 400 };

    expect(calculateTotalTokens(stats)).toBe(1600);
    expect(formatTotalTokens(stats)).toBe("1.6k tok");
  });

  it("formats compact widget totals with sigma and one decimal of million precision", () => {
    expect(formatCompactTotalTokens({ totalTokens: 143_984_000 })).toBe("Σ144.0M");
    expect(formatCompactTotalTokens({ totalTokens: 3_347_800 })).toBe("Σ3.3M");
    expect(formatCompactTotalTokens({ totalTokens: 87_600 })).toBe("Σ87.6k");
    expect(formatCompactTotalTokens({ inputTokens: 500, outputTokens: 200 })).toBe("Σ700");
  });

  it.each([
    {},
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    { inputTokens: Number.NaN, outputTokens: 100 },
    { inputTokens: -1, outputTokens: 100 },
    { inputTokens: Number.MAX_VALUE, outputTokens: Number.MAX_VALUE },
  ])("omits unavailable or invalid totals for %j", (stats) => {
    expect(calculateTotalTokens(stats)).toBeUndefined();
    expect(formatTotalTokens(stats)).toBeUndefined();
  });
});

describe("cache hit ratio", () => {
  it("uses cache reads divided by all prompt tokens", () => {
    const stats = {
      inputTokens: 1000,
      cacheReadTokens: 7500,
      cacheWriteTokens: 1500,
    };

    expect(calculateCacheHitRatio(stats)).toBe(0.75);
    expect(formatCacheHitRatio(stats)).toBe("75.0% cache hit");
    expect(formatCompactCacheHitRatio(stats)).toBe("⨀75.0%");
  });

  it("reports zero hits when the provider only writes cache tokens", () => {
    const stats = {
      inputTokens: 9000,
      cacheReadTokens: 0,
      cacheWriteTokens: 1000,
    };

    expect(calculateCacheHitRatio(stats)).toBe(0);
    expect(formatCacheHitRatio(stats)).toBe("0.0% cache hit");
  });

  it.each([
    {},
    { inputTokens: 100 },
    { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
    { inputTokens: Number.NaN, cacheReadTokens: 100 },
    { inputTokens: -1, cacheReadTokens: 100 },
    { inputTokens: 100, cacheReadTokens: Number.NaN },
    { inputTokens: 100, cacheWriteTokens: -1 },
    { inputTokens: Number.MAX_VALUE, cacheReadTokens: Number.MAX_VALUE },
  ])("omits unavailable or invalid cache ratios for %j", (stats) => {
    expect(calculateCacheHitRatio(stats)).toBeUndefined();
    expect(formatCacheHitRatio(stats)).toBeUndefined();
    expect(formatCompactCacheHitRatio(stats)).toBeUndefined();
  });
});

describe("output token rate", () => {
  it("divides only timed output by its matching seconds", () => {
    const stats = {
      startedAt: 0, durationMs: 360_000, activeDurationMs: 200_000,
      outputTokens: 400, outputTiming: { tokens: 400, durationMs: 8000, source: "provider" as const },
    };
    expect(calculateOutputTokenRate(stats)).toBe(50);
    expect(formatOutputTokenRate(stats)).toBe("50.0 tok/s");
    expect(formatCompactOutputTokenRate(stats)).toBe("50.0 t/s");
  });

  it("labels estimates and partial coverage without mixing in untimed tokens", () => {
    const stats = { outputTokens: 500, outputTiming: { tokens: 100, durationMs: 3000, source: "mixed" as const } };
    expect(formatOutputTokenRate(stats)).toBe("≈33.3 tok/s (mixed, 100/500 output tokens timed)");
    expect(formatCompactOutputTokenRate(stats)).toBe("≈33.3 t/s*");
  });

  it.each([
    { startedAt: 1000, durationMs: 1000, activeDurationMs: 500, outputTokens: 250 },
    { outputTokens: 250, outputTiming: { tokens: 250, durationMs: 0, source: "request" as const } },
    { outputTokens: 250, outputTiming: { tokens: Number.NaN, durationMs: 500, source: "stream" as const } },
    { outputTokens: 2, outputTiming: { tokens: 250, durationMs: 500, source: "provider" as const } },
  ])("omits untimed or invalid rates for %j", stats => {
    expect(calculateOutputTokenRate(stats)).toBeUndefined();
    expect(formatOutputTokenRate(stats)).toBeUndefined();
    expect(formatCompactOutputTokenRate(stats)).toBeUndefined();
  });
});
