import { cleanup, effect, platform, signal } from "nsh";
import { power } from "bosun/power";

export const KEEP_AWAKE_KEY = "bosun.connection.keepAwake";

/** Bind once at desktop scope. Count only running tasks on this Mac. */
export function bindKeepAwake(enabled: () => boolean, hasLocalRunningTasks: () => boolean) {
  const active = signal(false);
  const failed = signal(false);
  if (platform.os !== "macos") return { active, failed };

  const update = (requested: boolean) => {
    try {
      active.set(power.setKeepAwake(requested));
      failed.set(false);
    } catch {
      failed.set(true);
    }
  };
  effect(() => { update(enabled() && hasLocalRunningTasks()); });
  cleanup(() => update(false));
  return { active, failed };
}
