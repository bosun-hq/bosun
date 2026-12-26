import { useCallback, useState, type SetStateAction } from "react";

/** State that this device keeps between visits. Private windows and full storage only lose the memory, not the state. */
export function useStoredState<T>(key: string, initial: T, isValid: (value: unknown) => value is T): [T, (next: SetStateAction<T>) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
      return isValid(stored) ? stored : initial;
    } catch {
      return initial;
    }
  });
  const store = useCallback((next: SetStateAction<T>) => setValue(prev => {
    const value = typeof next === "function" ? (next as (prev: T) => T)(prev) : next;
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Only the memory is lost.
    }
    return value;
  }), [key]);
  return [value, store];
}
