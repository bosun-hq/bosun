import { object } from "./peer.ts";

export function promptTokens(raw: unknown) {
  const usage = object(raw);
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const input = count(usage.inputTokens);
  const output = count(usage.outputTokens);
  if (input === undefined || output === undefined) return;
  return { input, cachedInput: count(usage.cachedReadTokens) ?? 0, output, reasoning: count(usage.thoughtTokens) ?? 0 };
}
