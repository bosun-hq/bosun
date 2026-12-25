import { useState } from "react";

/** State that this device keeps between visits. Private windows and full storage only lose the memory, not the state. */
export function useStoredState<T>(key: string, initial: T, isValid: (value: unknown) => value is T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const stored: unknown = JSON.parse(window.localStorage.getItem(key) ?? "null");
      return isValid(stored) ? stored : initial;
    } catch {
      return initial;
    }
  });
  return [
    value,
    next => {
      setValue(next);
      try {
        window.localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Only the memory is lost.
      }
    },
  ];
}
