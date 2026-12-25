// USD per million tokens at published standard API rates, checked 2026-12-25.
// Anthropic: https://platform.claude.com/docs/en/about-claude/pricing
// OpenAI: https://developers.openai.com/api/docs/pricing
// Luna: https://developers.openai.com/api/docs/models/gpt-6-luna
// Fast rates checked 2026-12-25: https://platform.claude.com/docs/en/build-with-claude/fast-mode
// OpenAI Fast (short and long context): https://openai.com/api-fast-mode/
// The estimates cover tokens only and exclude service-tier discounts and tool fees.
// Gemini: https://ai.google.dev/gemini-api/docs/pricing and https://cloud.google.com/vertex-ai/generative-ai/pricing
// Gemini 3.6, 3.7 and 3.8 Flash cost twice as much from 2027-01-01.
// "codex-auto-review" has no published price.
export const PRICING_AS_OF = "2026-12-25";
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
  /** Short cache-write multiplier relative to `input` (defaults to 1.25; Gemini charges 1.0). */
  cacheWriteMultiplier?: number;
}

const claude = (input: number, output: number, cacheRead: number, extra: Partial<ModelPrice> = {}): ModelPrice => ({
  input,
  output,
  cacheRead,
  ...extra,
});

const gemini = (input: number, output: number, cacheRead: number, extra: Partial<ModelPrice> = {}): ModelPrice => ({
  input,
  output,
  cacheRead,
  cacheWriteMultiplier: 1,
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
  "claude-opus-5-6": claude(4, 20, 0.2, { fastMultiplier: 2 }),
  "claude-opus-5-5": claude(4, 20, 0.2, { fastMultiplier: 2 }),
  "claude-opus-5": claude(5, 25, 0.5, { fastMultiplier: 2 }),
  "claude-opus-4-8": claude(5, 25, 0.5, { fastMultiplier: 2 }),
  "claude-opus-4-7": claude(5, 25, 0.5),
  "claude-opus-4-6": claude(5, 25, 0.5),
  "claude-opus-4-5": claude(5, 25, 0.5),
  "claude-sonnet-5-6": claude(2, 10, 0.1),
  "claude-sonnet-5-5": claude(2, 10, 0.1),
  "claude-sonnet-5": claude(2, 10, 0.2),
  "claude-sonnet-4-6": claude(3, 15, 0.3),
  "claude-sonnet-4-5": claude(3, 15, 0.3),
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
    longContext: { thresholdTokens: 272_000, input: 16, cacheRead: 0.8, output: 60, fastMultiplier: 2 },
  },
  "gpt-6-astra": {
    fastMultiplier: 2,
    input: 10,
    cacheRead: 1,
    output: 50,
    longContext: { thresholdTokens: 272_000, input: 20, cacheRead: 2, output: 75, fastMultiplier: 2 },
  },
  "gpt-6.2-sol": {
    fastMultiplier: 2,
    input: 2,
    cacheRead: 0.1,
    output: 10,
    longContext: { thresholdTokens: 272_000, input: 4, cacheRead: 0.2, output: 15, fastMultiplier: 2 },
  },
  "gpt-6.1-sol": {
    fastMultiplier: 2,
    input: 2,
    cacheRead: 0.1,
    output: 10,
    longContext: { thresholdTokens: 272_000, input: 4, cacheRead: 0.2, output: 15, fastMultiplier: 2 },
  },
  "gpt-6-sol": {
    fastMultiplier: 2,
    input: 2,
    cacheRead: 0.2,
    output: 10,
    longContext: { thresholdTokens: 272_000, input: 4, cacheRead: 0.4, output: 15, fastMultiplier: 2 },
  },
  "gpt-6.1-terra": {
    fastMultiplier: 2,
    input: 1,
    cacheRead: 0.05,
    output: 5,
    longContext: { thresholdTokens: 272_000, input: 2, cacheRead: 0.1, output: 7.5, fastMultiplier: 2 },
  },
  "gpt-6-luna": {
    fastMultiplier: 2,
    input: 0.1,
    cacheRead: 0.01,
    output: 0.5,
    longContext: { thresholdTokens: 272_000, input: 0.2, cacheRead: 0.02, output: 0.75, fastMultiplier: 2 },
  },
  "gpt-5.6-sol": {
    fastMultiplier: 2,
    input: 5,
    cacheRead: 0.5,
    output: 30,
    longContext: { thresholdTokens: 272_000, input: 10, cacheRead: 1, output: 45, fastMultiplier: 2 },
  },
  "gpt-5.6-terra": {
    fastMultiplier: 2,
    input: 2,
    cacheRead: 0.2,
    output: 12,
    longContext: { thresholdTokens: 272_000, input: 4, cacheRead: 0.4, output: 18, fastMultiplier: 2 },
  },
  "gpt-5.6-luna": {
    fastMultiplier: 2,
    input: 0.2,
    cacheRead: 0.02,
    output: 1.2,
    longContext: { thresholdTokens: 272_000, input: 0.4, cacheRead: 0.04, output: 1.8, fastMultiplier: 2 },
  },
  // Google Gemini (AI Studio Standard tier / Antigravity)
  "gemini-2.5-pro": gemini(1.25, 10, 0.125, {
    longContext: { thresholdTokens: 200_000, input: 2.5, output: 15, cacheRead: 0.25 },
  }),
  "gemini-2.5-flash": gemini(0.3, 2.5, 0.03),
  "gemini-2.5-flash-lite": gemini(0.1, 0.4, 0.01),
  "gemini-3-pro": gemini(2, 12, 0.2, {
    longContext: { thresholdTokens: 200_000, input: 4, output: 18, cacheRead: 0.4 },
  }),
  "gemini-3.1-pro": gemini(2, 12, 0.2, {
    longContext: { thresholdTokens: 200_000, input: 4, output: 18, cacheRead: 0.4 },
  }),
  "gemini-3-flash": gemini(0.5, 3, 0.05),
  "gemini-3.1-flash-lite": gemini(0.25, 1.5, 0.025),
  "gemini-3.5-flash": gemini(1.5, 9, 0.15),
  "gemini-3.5-flash-lite": gemini(0.3, 2.5, 0.03),
  "gemini-3.6-flash": gemini(0.75, 3.75, 0.075),
  "gemini-3.7-flash": gemini(0.75, 3.75, 0.075),
  "gemini-3.8-flash": gemini(0.75, 3.75, 0.075),
  "gemini-4-neon": gemini(3, 15, 0.15),
  "gemini-4-carbon": gemini(4, 20, 0.2),
  "gemini-4-argon": gemini(4, 20, 0.2),
  "gemini-4-hydrogen": gemini(1.5, 7.5, 0.075),
};

const GEMINI_PRICE_PREFIXES = Object.keys(PRICES)
  .filter(key => key.startsWith("gemini-"))
  .sort((a, b) => b.length - a.length);

export function priceFor(model: string): ModelPrice | undefined {
  if (typeof model !== "string" || !model) return undefined;
  if (Object.hasOwn(PRICES, model)) return PRICES[model];
  const lower = model.trim().toLowerCase();
  if (!lower) return undefined;
  if (Object.hasOwn(PRICES, lower)) return PRICES[lower];
  const stripped = lower
    .replace(/^(?:antigravity|google|anthropic|openai)\//, "")
    .replace(/\[[^\]]*\]$/, "")
    .replace(/-v\d+(?::\d+)?$/, "")
    .replace(/-\d{8}$/, "");
  if (Object.hasOwn(PRICES, stripped)) return PRICES[stripped];
  // Antigravity Claude variants: e.g. `claude-opus-5-5-thinking`, `claude-opus-5-5-high`, `claude-sonnet-4.6`.
  if (stripped.startsWith("claude-")) {
    const claudeKey = stripped
      .replace(/(?:-(?:thinking|low|medium|high|xhigh|max))+$/, "")
      .replace(/(\d+)\.(\d+)/g, "$1-$2");
    if (Object.hasOwn(PRICES, claudeKey)) return PRICES[claudeKey];
  }
  // Gemini family prefixes (longest match first, delimited by `-`): e.g. `gemini-2.5-pro-preview`,
  // `gemini-3.1-pro-preview`, `gemini-4-hydrogen-tiered-high`.
  if (stripped.startsWith("gemini-")) {
    for (const prefix of GEMINI_PRICE_PREFIXES) {
      if (stripped === prefix || stripped.startsWith(`${prefix}-`)) {
        return PRICES[prefix];
      }
    }
  }
  return undefined;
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
  const writeMultiplier = price.cacheWriteMultiplier ?? SHORT_CACHE_WRITE_MULTIPLIER;
  const perToken =
    tokens.input * tier.input +
    tokens.cacheRead * tier.cacheRead +
    tokens.cacheWrite5m * tier.input * writeMultiplier +
    tokens.cacheWrite1h * tier.input * 2 +
    tokens.output * tier.output;
  const multiplier = tokens.fast ? (tier.fastMultiplier ?? 1) : 1;
  return (perToken * multiplier) / 1_000_000;
}

/** Estimated USD for one request, or null when the model is not priced. */
export function requestCost(model: string, tokens: RequestTokens): number | null {
  return tierCost(model, isLongContext(model, tokens), tokens);
}

/** What each type of token cost, in USD. */
export interface CostByType {
  /** Uncached input. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** The parts of `estimateUsageBucketUsd` for inclusive input, or null when the model is not priced. */
export function estimateUsageBucketCosts(
  model: string, bucket: { input: number; output: number; cacheRead: number; cacheWrite: number },
): CostByType | null {
  const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const uncached = Math.max(0, bucket.input - bucket.cacheRead - bucket.cacheWrite);
  const input = estimateUsageBucketUsd(model, { ...none, input: uncached });
  const cacheRead = estimateUsageBucketUsd(model, { ...none, cacheRead: bucket.cacheRead });
  const cacheWrite = estimateUsageBucketUsd(model, { ...none, cacheWrite: bucket.cacheWrite });
  const output = estimateUsageBucketUsd(model, { ...none, output: bucket.output });
  if (input === null || cacheRead === null || cacheWrite === null || output === null) return null;
  return { input, cacheRead, cacheWrite, output };
}

/**
 * API-equivalent USD at standard short-context rates. Verified model buckets retain inclusive
 * input and the cache counts, but omit per-request prompt size, speed and cache TTL.
 * Use the published short cache-write rate (Claude 5m, OpenAI 30m; 1x for Gemini) for this estimate.
 */
export function estimateUsageBucketUsd(
  model: string, bucket: { input: number; output: number; cacheRead: number; cacheWrite: number },
  inputKind: "inclusive" | "uncached" = "inclusive",
): number | null {
  const input = Math.max(0, Number.isFinite(bucket.input) ? bucket.input : 0);
  const output = Math.max(0, Number.isFinite(bucket.output) ? bucket.output : 0);
  const cacheRead = Math.max(0, Number.isFinite(bucket.cacheRead) ? bucket.cacheRead : 0);
  const cacheWrite = Math.max(0, Number.isFinite(bucket.cacheWrite) ? bucket.cacheWrite : 0);
  // The verified wire format is inclusive. Only a caller with explicit knowledge
  // of disjoint counters can opt out of subtracting the cached tokens.
  const uncachedInput = inputKind === "uncached" ? input : Math.max(0, input - cacheRead - cacheWrite);
  return tierCost(model, false, {
    input: uncachedInput,
    output,
    cacheRead,
    cacheWrite5m: cacheWrite,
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
  const read = Math.max(0, Number.isFinite(cacheRead) ? cacheRead : 0);
  const write = Math.max(0, Number.isFinite(cacheWrite) ? cacheWrite : 0);
  const writeMultiplier = price.cacheWriteMultiplier ?? SHORT_CACHE_WRITE_MULTIPLIER;
  return (read * (price.input - price.cacheRead)
    - write * price.input * (writeMultiplier - 1)) / 1_000_000;
}
