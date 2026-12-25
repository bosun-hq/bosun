import { describe, expect, test } from "bun:test";
import { estimateCacheSavingsUsd, estimateUsageBucketUsd, isLongContext, priceFor, requestCost } from "./usage-pricing.ts";

const zero = { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 };
const MILLION = 1_000_000;

describe("usage-pricing", () => {
  test("prices Gemini 2.5, 3.x, and 4.x families including family prefixes and long context", () => {
    expect(priceFor("gemini-2.5-pro")).toMatchObject({ input: 1.25, output: 10, cacheRead: 0.125 });
    expect(priceFor("gemini-2.5-pro-preview-06-05")).toEqual(priceFor("gemini-2.5-pro"));
    expect(priceFor("gemini-2.5-flash")).toMatchObject({ input: 0.3, output: 2.5, cacheRead: 0.03 });
    expect(priceFor("gemini-2.5-flash-preview")).toEqual(priceFor("gemini-2.5-flash"));
    // Longest prefix wins so flash-lite never collapses to flash.
    expect(priceFor("gemini-2.5-flash-lite-preview")).toEqual(priceFor("gemini-2.5-flash-lite"));
    expect(priceFor("gemini-3-pro-preview")).toEqual(priceFor("gemini-3-pro"));
    expect(priceFor("gemini-3.1-pro-preview")).toEqual(priceFor("gemini-3.1-pro"));
    expect(priceFor("gemini-3-flash-preview")).toEqual(priceFor("gemini-3-flash"));
    expect(priceFor("gemini-4-neon")).toMatchObject({ input: 3, output: 15, cacheRead: 0.15 });
    expect(priceFor("gemini-4-hydrogen-tiered-high")).toEqual(priceFor("gemini-4-hydrogen"));
    expect(priceFor("gemini-unknown-99")).toBeUndefined();

    // Long context (> 200k prompt) on gemini-2.5-pro and gemini-3-pro.
    expect(isLongContext("gemini-2.5-pro", { ...zero, input: 200_000 })).toBe(false);
    expect(isLongContext("gemini-2.5-pro", { ...zero, input: 200_001 })).toBe(true);
    expect(requestCost("gemini-3-pro", { ...zero, input: 200_000, output: 100_000 })).toBeCloseTo(0.4 + 1.2, 10);
    expect(requestCost("gemini-3-pro", { ...zero, input: 300_000, output: 100_000 })).toBeCloseTo(1.2 + 1.8, 10);
  });

  test.each([
    ["claude-opus-5-6", 4, 0.2, 20], ["claude-sonnet-5-6", 2, 0.1, 10], ["claude-haiku-5-5", 0.1, 0.01, 0.5],
    ["codex-auto-review", 0.2, 0.02, 1.2], ["gpt-5.6-luna", 0.2, 0.02, 1.2], ["gpt-5.6-terra", 2, 0.2, 12], ["gpt-5.6-sol", 5, 0.5, 30],
    ["gemini-3.7-flash", 0.75, 0.075, 3.75], ["gemini-3.5-flash", 1.5, 0.15, 9], ["gemini-3.5-flash-lite", 0.3, 0.03, 2.5],
    ["gemini-3.1-flash-lite", 0.25, 0.025, 1.5],
  ] as const)("%s has its published price", (model, input, cacheRead, output) => {
    expect(priceFor(model)).toMatchObject({ input, cacheRead, output });
  });

  test("Antigravity Claude variants hit Claude list prices", () => {
    expect(priceFor("antigravity/claude-opus-5-5")).toEqual(priceFor("claude-opus-5-5"));
    expect(priceFor("claude-opus-5-5-thinking")).toEqual(priceFor("claude-opus-5-5"));
    expect(priceFor("claude-opus-5-5-high")).toEqual(priceFor("claude-opus-5-5"));
    expect(priceFor("claude-sonnet-5-5-high")).toEqual(priceFor("claude-sonnet-5-5"));
    expect(priceFor("claude-sonnet-5-5-low")).toEqual(priceFor("claude-sonnet-5-5"));
    expect(priceFor("claude-sonnet-4.6")).toEqual(priceFor("claude-sonnet-4-6"));
    expect(priceFor("claude-sonnet-4.6-thinking")).toEqual(priceFor("claude-sonnet-4-6"));
    expect(priceFor("claude-sonnet-4-5")).toMatchObject({ input: 3, output: 15, cacheRead: 0.3 });
    expect(priceFor("claude-opus-4-5")).toMatchObject({ input: 5, output: 25, cacheRead: 0.5 });
    expect(priceFor("claude-sonnet-5-12")).toBeUndefined();
    expect(priceFor("constructor")).toBeUndefined();
  });

  test("estimateUsageBucketUsd never goes negative and avoids double-subtracting disjoint input", () => {
    // Inclusive input (`input >= cacheRead + cacheWrite`): uncached = 3M - 1M - 1M = 1M.
    // claude-opus-5-5: $4 in, $20 out, $0.20 read, $5 write (1.25x).
    expect(estimateUsageBucketUsd("claude-opus-5-5", {
      input: 3 * MILLION, output: MILLION, cacheRead: MILLION, cacheWrite: MILLION,
    })).toBeCloseTo(4 + 20 + 0.2 + 5, 10);

    // Disjoint counters are possible on both sides of the cache boundary.
    expect(estimateUsageBucketUsd("claude-opus-5-5", {
      input: MILLION, output: 0, cacheRead: 2 * MILLION, cacheWrite: MILLION,
    }, "uncached")).toBeCloseTo(4 + 0.4 + 5, 10);
    expect(estimateUsageBucketUsd("claude-opus-5-5", {
      input: 3 * MILLION, output: 0, cacheRead: MILLION, cacheWrite: MILLION,
    }, "uncached")).toBeCloseTo(12 + 0.2 + 5, 10);
    const overflow = { input: 1, output: 0, cacheRead: 2 * MILLION, cacheWrite: 0 };
    expect(estimateUsageBucketUsd("gpt-6-astra", overflow)).toBe(2);
    expect(estimateUsageBucketUsd("gpt-6-astra", overflow, "uncached")).toBeCloseTo(2.00001, 10);

    // Negative / NaN values clamp cleanly to 0 and never produce negative USD.
    expect(estimateUsageBucketUsd("claude-opus-5-5", {
      input: -500, output: Number.NaN, cacheRead: -100, cacheWrite: 0,
    })).toBe(0);

    // Gemini cache writes use 1x input (no 1.25x write surcharge).
    expect(estimateUsageBucketUsd("gemini-2.5-pro", {
      input: 2 * MILLION, output: MILLION, cacheRead: MILLION, cacheWrite: MILLION,
    })).toBeCloseTo(0.125 + 1.25 + 10, 10);
    expect(estimateCacheSavingsUsd("gemini-2.5-pro", { cacheRead: MILLION, cacheWrite: MILLION }))
      .toBeCloseTo(1.25 - 0.125, 10);
  });
});
