import { setColorScheme, signal, Storage } from "nsh";

export type AppearanceMode = "system" | "light" | "dark";
export const APPEARANCE_KEY = "bosun.appearance";

const valid = (value: unknown): value is AppearanceMode => value === "system" || value === "light" || value === "dark";

/** The colour scheme preference, kept on this device. It applies as soon as it is read, so call it at startup. */
export function createAppearance() {
  const mode = signal<AppearanceMode>("system");
  let changed = false;
  void Storage.getItem(APPEARANCE_KEY).then((value) => {
    if (changed || !valid(value)) return;
    mode.set(value);
    setColorScheme(value);
  }).catch(() => {});
  const set = (next: AppearanceMode) => {
    changed = true;
    mode.set(next);
    setColorScheme(next);
    void Storage.setItem(APPEARANCE_KEY, next).catch(() => {});
  };
  return { mode, set };
}

export type Appearance = ReturnType<typeof createAppearance>;
