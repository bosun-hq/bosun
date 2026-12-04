export function relayRetryDelay(
  attempt: number,
  closeCode: number,
  random: number,
  minMs = 500,
  maxMs = 30_000,
): number {
  if (closeCode === 4401 || closeCode === 4403) return 60_000;
  const cap = Math.min(maxMs, minMs * 2 ** Math.min(attempt, 30));
  // Equal jitter with a floor, including when the relay asks us to retry later (1013).
  return Math.max(minMs, Math.round(cap * (0.5 + random / 2)));
}
