import { isLongContext, priceFor, PRICES, PRICING_AS_OF, tierCost, type RequestTokens } from "@bosun/identity/usage-pricing";

export {
  PRICES, PRICING_AS_OF, isLongContext, priceFor, requestCost, tierCost,
} from "@bosun/identity/usage-pricing";

/** Identifies the price table used to estimate a request's stored cost. */
export const PRICING_VERSION = `${PRICING_AS_OF}#${new Bun.CryptoHasher("sha256").update(JSON.stringify(PRICES)).digest("hex").slice(0, 12)}`;

/** Price an observed request. An unsupported observed fast rate is unpriced. */
export function measuredRequestCost(model: string, tokens: RequestTokens,
  speed: "standard" | "fast" | undefined, long = isLongContext(model, tokens),
): { cost: number | null; premium: number | null } {
  // Compare against exactly the same token classes and context tier.
  const standard = tierCost(model, long, { ...tokens, fast: false });
  if (standard === null) return { cost: null, premium: null };
  if (speed !== "fast") return { cost: standard, premium: speed === "standard" ? 0 : null };
  const price = priceFor(model);
  const multiplier = long ? price?.longContext?.fastMultiplier : price?.fastMultiplier;
  if (multiplier === undefined) return { cost: null, premium: null };
  const cost = standard * multiplier;
  return { cost, premium: Math.max(0, cost - standard) };
}

/**
 * Map a logged model string to a price key: strips provider prefixes (`…anthropic.claude-opus-5-5`,
 * `openai/gpt-6.1-sol`), date suffixes (`-20260401`), Bedrock versions (`-v1:0`) and context tags (`[1m]`).
 */
export function normalizeModel(raw: string | null | undefined): string {
  if (!raw) return "unknown";
  const model = raw.trim().toLowerCase().replace(/\[[^\]]*\]$/, "").trim()
    .replace(/^.*\//, "").replace(/-v\d+(?::\d+)?$/, "").replace(/-\d{8}$/, "");
  const claudeMatch = /(?:^|\.)(claude-[a-z]+-\d+(?:-\d+)?)$/.exec(model);
  return (claudeMatch?.[1] ?? model) || "unknown";
}
