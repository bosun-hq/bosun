// Asserts the 44pt minimum of the iPhone screens (Apple's touch target). A screen's app mounts `<TouchProbe />`;
// the test calls `touchTargets(app)` and checks the controls it names.
import type { App } from "nsh/test";

export type Targets = Record<string, { width: number; height: number }>;

/** The measured size of every registered control on screen right now. */
export async function touchTargets(app: App): Promise<Targets> {
  await app.press("id:probe-touch");
  await app.waitFor("text:/^touch:/");
  const out: Targets = {};
  for (const line of app.texts()) {
    const m = /^touch:(.+)=(\d+)x(\d+)$/.exec(line);
    if (m) out[m[1]!] = { width: +m[2]!, height: +m[3]! };
  }
  return out;
}

/** The controls smaller than 44pt in either direction (`min` defaults to 44). */
export const undersized = (targets: Targets, min = 44): string[] =>
  Object.entries(targets).filter(([, t]) => t.width < min || t.height < min).map(([id, t]) => `${id}=${t.width}x${t.height}`);
