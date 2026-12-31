import { useCallback, useRef, useSyncExternalStore } from "react";

/**
 * What a person wrote or picked and has not sent, kept while the app is open: a card can close, move to the panel, or stand
 * in both places. Never for a secret.
 */
const values = new Map<string, unknown>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function keep(key: string, value: unknown): void {
  if (value === undefined) values.delete(key);
  else values.set(key, value);
  for (const listener of [...listeners]) listener();
}

/** The value right now, also before the next render. */
export const keptValue = (key: string): unknown => values.get(key);

export function useKept<T>(key: string, initial: T): [T, (next: T) => void] {
  const start = useRef(initial).current;
  const value = useSyncExternalStore(subscribe, () => (values.has(key) ? values.get(key) as T : start));
  return [value, useCallback((next: T) => keep(key, next), [key])];
}

/** The account signed out. */
export function clearKept(): void {
  values.clear();
  for (const listener of [...listeners]) listener();
}
