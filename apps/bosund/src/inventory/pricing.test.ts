import { expect, test } from "bun:test";
import { estimateUsageBucketUsd } from "@bosun/identity/usage-pricing";
import { PRICES, isLongContext, measuredRequestCost, normalizeModel, requestCost, tierCost } from "./pricing.ts";

const zero = { input: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, output: 0 };

test("normalizes logged model ids to price keys", () => {
  expect(normalizeModel("claude-opus-5-5")).toBe("claude-opus-5-5");
  expect(normalizeModel("claude-opus-5-5[1m]")).toBe("claude-opus-5-5");
  expect(normalizeModel("magpie-2213244526.anthropic.claude-opus-5-5")).toBe("claude-opus-5-5");
  expect(normalizeModel("us.anthropic.claude-sonnet-4-6-v1:0")).toBe("claude-sonnet-4-6");
  expect(normalizeModel("claude-opus-5-20260401")).toBe("claude-opus-5");
  expect(normalizeModel("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  expect(normalizeModel("openai/gpt-6.1-sol")).toBe("gpt-6.1-sol");
  expect(normalizeModel("GPT-6.2-Astra")).toBe("gpt-6.2-astra");
  expect(normalizeModel("")).toBe("unknown");
  expect(normalizeModel(undefined)).toBe("unknown");
});

test("every price key is already normalized", () => {
  for (const key of Object.keys(PRICES)) expect(normalizeModel(key)).toBe(key);
});

test("Claude: uncached input, cache reads, 5m and 1h cache writes, output", () => {
  // Opus 5.5: $4 in, $20 out, $0.20 cache read; writes 1.25x / 2x input.
  const cost = requestCost("claude-opus-5-5", { input: 1_000_000, cacheRead: 1_000_000, cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000, output: 1_000_000 });
  expect(cost).toBeCloseTo(4 + 0.2 + 5 + 8 + 20, 10);
  expect(requestCost("claude-sonnet-5-5", { ...zero, cacheRead: 1_000_000 })).toBeCloseTo(0.1, 10);
});

test("fast mode doubles Opus 5.5 and is ignored where the table has no multiplier", () => {
  const tokens = { ...zero, input: 1_000_000, output: 1_000_000 };
  expect(requestCost("claude-opus-5-5", { ...tokens, fast: true })).toBeCloseTo(48, 10);
  expect(requestCost("claude-sonnet-5-5", { ...tokens, fast: true })).toBeCloseTo(12, 10);
});

test("long-context tiers switch on the whole prompt size", () => {
  // gpt-6.1-sol: base $2/$0.10/$10, long (> 272K prompt) $4/$0.20/$15.
  const base = { ...zero, input: 200_000, cacheRead: 72_000, output: 1_000 };
  expect(isLongContext("gpt-6.1-sol", base)).toBe(false);
  expect(requestCost("gpt-6.1-sol", base)).toBeCloseTo((200_000 * 2 + 72_000 * 0.1 + 1_000 * 10) / 1e6, 12);
  const long = { ...base, cacheRead: 72_001 };
  expect(isLongContext("gpt-6.1-sol", long)).toBe(true);
  expect(requestCost("gpt-6.1-sol", long)).toBeCloseTo((200_000 * 4 + 72_001 * 0.2 + 1_000 * 15) / 1e6, 12);
  // Haiku 5.5 switches at 100K.
  expect(isLongContext("claude-haiku-5-5", { ...zero, input: 100_001 })).toBe(true);
});

test("GPT-6.3 Astra uses the whole prompt for its long-context threshold, including fast mode", () => {
  const model = "gpt-6.3-astra";
  const base = { ...zero, input: 200_000, cacheRead: 72_000, output: 1_000 };
  expect(measuredRequestCost(model, base, undefined)).toEqual({ cost: 1.6688, premium: null });
  expect(measuredRequestCost(model, base, "fast")).toEqual({ cost: 3.3376, premium: 1.6688 });
  const long = { ...base, input: 200_001 };
  expect(measuredRequestCost(model, long, "standard")).toEqual({ cost: 3.317616, premium: 0 });
  expect(measuredRequestCost(model, long, "fast")).toEqual({ cost: 6.635232, premium: 3.317616 });
  expect(measuredRequestCost("gpt-6.2-astra", long, "fast").cost).toBeCloseTo(6.635232, 9);
  expect(measuredRequestCost("claude-haiku-5-5", long, "fast").cost).toBeNull();
});

test("tier cost is linear, so summed requests price the same as each request", () => {
  const a = { ...zero, input: 1_234, cacheRead: 5_678, output: 90 };
  const b = { ...zero, input: 4_321, cacheRead: 8_765, output: 9 };
  const sum = { ...zero, input: a.input + b.input, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output };
  const each = (tierCost("gpt-6.2-astra", false, a) ?? 0) + (tierCost("gpt-6.2-astra", false, b) ?? 0);
  expect(tierCost("gpt-6.2-astra", false, sum)).toBeCloseTo(each, 15);
});

test("unknown models are not priced", () => {
  expect(requestCost("mythos-magpie-123", { ...zero, input: 10 })).toBeNull();
  expect(requestCost("unknown", { ...zero, input: 10 })).toBeNull();
  expect(requestCost("constructor", { ...zero, input: 10 })).toBeNull();
  expect(requestCost(normalizeModel("claude-sonnet-5-12"), { ...zero, input: 10 })).toBeNull();
});

test.each([
  ["claude-sonnet-5-5", 2, 10, 0.10, 2.5],
  ["claude-opus-5-5", 4, 20, 0.20, 5],
  ["claude-haiku-5-5", 0.10, 0.50, 0.01, 0.125],
  ["claude-fable-5", 10, 50, 1, 12.5],
  ["claude-fable-5-1", 10, 50, 0.25, 12.5],
  ["claude-fable-5-2", 8, 40, 0.20, 10],
  ["gpt-6.2-sol", 2, 10, 0.10, 2.5],
  ["gpt-6.2-astra", 8, 40, 0.40, 10],
  ["gpt-6.3-astra", 8, 40, 0.40, 10],
  ["gpt-6-luna", 0.10, 0.50, 0.01, 0.125],
] as const)("%s bucket estimate uses the published standard rates", (model, input, output, read, write) => {
  const million = 1_000_000;
  expect(estimateUsageBucketUsd(model, { input: million, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeCloseTo(input, 12);
  expect(estimateUsageBucketUsd(model, { input: 3 * million, output: million, cacheRead: million, cacheWrite: million }))
    .toBeCloseTo(input + output + read + write, 12);
});
