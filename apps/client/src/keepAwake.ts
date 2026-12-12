import { cleanup, effect, platform, signal } from "nsh";
import { power } from "bosun/power";

export { KEEP_AWAKE_KEY } from "./data/keep-awake-key";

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
