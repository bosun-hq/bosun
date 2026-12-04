/** A bounded, process-local sliding window. Callers supply monotonic milliseconds. */
export class RateWindow {
  private readonly entries = new Map<string, number[]>();

  constructor(private readonly limit: number, private readonly capacity = 4096) {}

  /** Earliest time a blocked key could be admitted to an unchanged window. */
  retryAt(key: string, now: number): number | undefined {
    const existing = this.entries.get(key);
    const cutoff = now - 60_000;
    if (existing) {
      const recent = existing.filter(time => time > cutoff);
      return recent.length >= this.limit ? recent[0]! + 60_000 : undefined;
    }
    if (this.entries.size >= this.capacity) {
      const first = this.entries.values().next().value?.at(-1);
      if (first !== undefined && first > cutoff) return first + 60_000;
    }
  }

  take(key: string, now: number): boolean {
    const cutoff = now - 60_000;
    for (const [entry, times] of this.entries) {
      if (times.at(-1)! > cutoff) break;
      this.entries.delete(entry);
    }
    const existing = this.entries.get(key);
    if (!existing && this.entries.size >= this.capacity) return false;
    const recent = existing?.filter(time => time > cutoff) ?? [];
    if (recent.length >= this.limit) return false;
    recent.push(now);
    this.entries.delete(key);
    this.entries.set(key, recent);
    return true;
  }
}
