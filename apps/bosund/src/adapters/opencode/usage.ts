// `opencode stats --days 0 --json`, OpenCode's documented local summary: today's input, output and cache tokens.
import type { RuntimeSummary } from "@bosun/identity";

type Reading = NonNullable<RuntimeSummary["nativeUsage"]>[number];
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const amount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export function opencodeUsageReadings(raw: unknown, at: number): Reading[] {
  const tokens = object(object(raw).tokens);
  const cache = object(tokens.cache);
  return [["今日输入", tokens.input], ["今日输出", tokens.output], ["今日缓存读取", cache.read], ["今日缓存写入", cache.write]]
    .flatMap(([label, value]) => typeof label === "string" && amount(value) ? [{label, value, unit: "tokens" as const, at}] : []);
}
