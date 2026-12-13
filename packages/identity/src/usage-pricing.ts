// USD per million tokens at published standard API rates, checked 2026-11-28.
// Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
// OpenAI: https://developers.openai.com/api/docs/pricing
// Luna: https://developers.openai.com/api/docs/models/gpt-6-luna
// Fast rates checked 2026-11-28: https://platform.claude.com/docs/en/build-with-claude/fast-mode
// OpenAI Fast (short context): https://developers.openai.com/api/docs/pricing?latest-pricing=fast
// The estimates cover tokens only and exclude service-tier discounts and tool fees.
// GPT-6.3 Astra, including long-context Fast rates, checked 2026-12-13:
// https://developers.openai.com/api/docs/models/gpt-6.3-astra
export const PRICING_AS_OF = "2026-12-13";
const SHORT_CACHE_WRITE_MULTIPLIER = 1.25;

export interface PriceTier {
  input: number;
  /** Cache read (Claude) / cached input (OpenAI). */
  cacheRead: number;
  output: number;
  /** A Fast rate must be verified separately for each context tier. */
  fastMultiplier?: number;
}

export interface ModelPrice extends PriceTier {
  /** Prompts with more input tokens than this use `long`. */
  longContext?: { thresholdTokens: number } & PriceTier;
}

const claude = (input: number, output: number, cacheRead: number, extra: Partial<ModelPrice> = {}): ModelPrice => ({
  input,
  output,
  cacheRead,
  ...extra,
});

/** Keys are normalized model ids (see `normalizeModel`). */
export const PRICES: Readonly<Record<string, ModelPrice>> = {
  // Anthropic
  "claude-fable-5-2": claude(8, 40, 0.2, { fastMultiplier: 2 }),
  "claude-mythos-5-2": claude(8, 40, 0.2, { fastMultiplier: 2 }),
  "claude-fable-5-1": claude(10, 50, 0.25),
  "claude-mythos-5-1": claude(10, 50, 0.25),
  "claude-fable-5": claude(10, 50, 1),
  "claude-mythos-5": claude(10, 50, 1),
  "claude-opus-5-5": claude(4, 20, 0.2, { fastMultiplier: 2 }),
  "claude-opus-5": claude(5, 25, 0.5, { fastMultiplier: 2 }),
  "claude-opus-4-8": claude(5, 25, 0.5, { fastMultiplier: 2 }),
  "claude-opus-4-7": claude(5, 25, 0.5),
  "claude-opus-4-6": claude(5, 25, 0.5),
  "claude-sonnet-5-5": claude(2, 10, 0.1),
  "claude-sonnet-5": claude(2, 10, 0.2),
  "claude-sonnet-4-6": claude(3, 15, 0.3),
  "claude-haiku-5-5": claude(0.1, 0.5, 0.01, {
    longContext: { thresholdTokens: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 },
  }),
  "claude-haiku-4-5": claude(1, 5, 0.1),
  // OpenAI (Codex)
  "gpt-6.3-astra": {
    fastMultiplier: 2,
    input: 8,
    cacheRead: 0.4,
    output: 40,
    longContext: { thresholdTokens: 272_000, input: 16, cacheRead: 0.8, output: 60, fastMultiplier: 2 },
  },
  "gpt-6.2-astra": {
    fastMultiplier: 2,
    input: 8,
    cacheRead: 0.4,
    output: 40,
    longContext: { thresholdTokens: 272_000, input: 16, cacheRead: 0.8, output: 60 },
  },
  "gpt-6-astra": {
    fastMultiplier: 2,
    input: 10,
    cacheRead: 1,
    output: 50,
    longContext: { thresholdTokens: 272_000, input: 20, cacheRead: 2, output: 75 },
  },
  "gpt-6.2-sol": {
    fastMultiplier: 2,
    input: 2,
    cacheRead: 0.1,
    output: 10,
    longContext: { thresholdTokens: 272_000, input: 4, cacheRead: 0.2, output: 15 },
  },
  "gpt-6.1-sol": {
    fastMultiplier: 2,
    input: 2,
    cacheRead: 0.1,
    output: 10,
    longContext: { thresholdTokens: 272_000, input: 4, cacheRead: 0.2, output: 15 },
  },
  "gpt-6-sol": {
    input: 2,
    cacheRead: 0.2,
    output: 10,
    longContext: { thresholdTokens: 272_000, input: 4, cacheRead: 0.4, output: 15 },
  },
  "gpt-6.1-terra": {
    input: 1,
    cacheRead: 0.05,
    output: 5,
    longContext: { thresholdTokens: 272_000, input: 2, cacheRead: 0.1, output: 7.5 },
  },
  "gpt-6-luna": {
    input: 0.1,
    cacheRead: 0.01,
    output: 0.5,
    longContext: { thresholdTokens: 272_000, input: 0.2, cacheRead: 0.02, output: 0.75 },
  },
};

export function priceFor(model: string): ModelPrice | undefined {
  return Object.hasOwn(PRICES, model) ? PRICES[model] : undefined;
}

/** One model request's token counts, as the cost function sees them. */
export interface RequestTokens {
  /** Uncached input. */
  input: number;
  cacheRead: number;
  /** Claude 5-minute cache writes. */
  cacheWrite5m: number;
  /** Claude 1-hour cache writes. */
  cacheWrite1h: number;
  /** Output including reasoning. */
  output: number;
  fast?: boolean;
}

/** True when this request's prompt is billed at the model's long-context rate. */
export function isLongContext(model: string, tokens: RequestTokens): boolean {
  const long = priceFor(model)?.longContext;
  if (!long) return false;
  return tokens.input + tokens.cacheRead + tokens.cacheWrite5m + tokens.cacheWrite1h > long.thresholdTokens;
}

/**
 * Estimated USD for token counts billed in one tier, or null when the model is not priced. Linear, so it
 * also prices sums of requests that share model, tier and speed.
 */
export function tierCost(model: string, long: boolean, tokens: RequestTokens): number | null {
  const price = priceFor(model);
  if (!price) return null;
  const tier: PriceTier = long && price.longContext ? price.longContext : price;
  const perToken =
    tokens.input * tier.input +
    tokens.cacheRead * tier.cacheRead +
    tokens.cacheWrite5m * tier.input * SHORT_CACHE_WRITE_MULTIPLIER +
    tokens.cacheWrite1h * tier.input * 2 +
    tokens.output * tier.output;
  const multiplier = tokens.fast ? (tier.fastMultiplier ?? 1) : 1;
  return (perToken * multiplier) / 1_000_000;
}

/** Estimated USD for one request, or null when the model is not priced. */
export function requestCost(model: string, tokens: RequestTokens): number | null {
  return tierCost(model, isLongContext(model, tokens), tokens);
}

/**
 * API-equivalent USD at standard short-context rates. Verified model buckets retain inclusive
 * input and the cache counts, but omit per-request prompt size, speed and cache TTL.
 * Use the published short cache-write rate (Claude 5m, OpenAI 30m) for this estimate.
 */
export function estimateUsageBucketUsd(
  model: string, bucket: { input: number; output: number; cacheRead: number; cacheWrite: number },
): number | null {
  return tierCost(model, false, {
    input: Math.max(0, bucket.input - bucket.cacheRead - bucket.cacheWrite),
    output: bucket.output,
    cacheRead: bucket.cacheRead,
    cacheWrite5m: bucket.cacheWrite,
    cacheWrite1h: 0,
  });
}

/** Standard-rate savings against uncached input, net of cache-write premiums.
 * Uses the same short context and cache retention as the model cost estimate.
 */
export function estimateCacheSavingsUsd(
  model: string, { cacheRead, cacheWrite }: { cacheRead: number; cacheWrite: number },
): number | null {
  const price = priceFor(model);
  if (!price) return null;
  return (cacheRead * (price.input - price.cacheRead)
    - cacheWrite * price.input * (SHORT_CACHE_WRITE_MULTIPLIER - 1)) / 1_000_000;
}
