import type { BosunDataSource } from "@bosun/client-core";

/**
 * What a screen keeps from one render to the next. Unlike `useMemo` it can stand after an early return.
 */
export class RenderCache {
  private readonly values = new Map<string, { on: readonly unknown[]; value: unknown }>();
  private readonly latest = new Map<string, unknown>();
  private readonly steadies = new Map<string, unknown>();

  /** The value of the last time, unless something in `on` changed. */
  value<T>(name: string, on: readonly unknown[], make: () => T): T {
    const before = this.values.get(name);
    if (before && before.on.length === on.length && before.on.every((part, i) => Object.is(part, on[i]))) return before.value as T;
    const value = make();
    this.values.set(name, { on, value });
    return value;
  }

  /** The same function on every render, which calls the one of the last render. Nothing stays nothing. */
  steady<A extends unknown[], R>(name: string, fn: (...args: A) => R): (...args: A) => R;
  steady<A extends unknown[], R>(name: string, fn: ((...args: A) => R) | undefined): ((...args: A) => R) | undefined;
  steady<A extends unknown[], R>(name: string, fn: ((...args: A) => R) | undefined): ((...args: A) => R) | undefined {
    this.latest.set(name, fn);
    if (!fn) return undefined;
    let steady = this.steadies.get(name) as ((...args: A) => R) | undefined;
    if (!steady) {
      steady = (...args) => (this.latest.get(name) as (...args: A) => R)(...args);
      this.steadies.set(name, steady);
    }
    return steady;
  }
}

const versions = new WeakMap<BosunDataSource, { count: number }>();

/**
 * Counts what a source said has changed. A live source changes its threads and their items in place, so they do not tell by
 * themselves. As long as this number is the same, nothing that was made from them is out of date.
 */
export function sourceVersion(source: BosunDataSource): number {
  let version = versions.get(source);
  if (!version) {
    const counted = { count: 0 };
    version = counted;
    versions.set(source, counted);
    source.subscribe(() => { counted.count++; });
  }
  return version.count;
}
