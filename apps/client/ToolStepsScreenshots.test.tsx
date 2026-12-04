// #578 captures of the agent-activity step lists (commands, browser and computer-use steps), light and dark, from synthetic
// records (testing/ToolCardsApp.tsx; shapes of real Codex and Claude records, every value invented). Run with --target macos
// under /tmp/bosun-ui-appkit.lock; headless it is a smoke test (a screenshot needs a real platform). The ticker's swap is a
// filmstrip: frames of the same row before the swap and while it slides in.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const DIR = "screenshots/578-steps";
type State = { name: string; scenario: string; height: number; width?: number; steps?: (app: App) => Promise<void>; params?: Record<string, string> };
const states: State[] = [
  { name: "shells-collapsed", scenario: "shells", height: 230 },
  { name: "shells-open", scenario: "shells", height: 440, steps: async app => { await app.press("id:worklog:c0"); } },
  { name: "steps-collapsed", scenario: "steps", height: 230 },
  { name: "steps-open", scenario: "steps", height: 420, steps: async app => { await app.press("id:worklog:s1"); } },
  { name: "step-detail", scenario: "steps", height: 560, steps: async app => { await app.press("id:worklog:s1"); await app.press("id:call:s1:s2"); } },
  { name: "steps-long", scenario: "stepslong", height: 480, steps: async app => { await app.press("id:worklog:s0"); } },
  { name: "steps-long-scrolled", scenario: "stepslong", height: 480, steps: async app => { await app.press("id:worklog:s0"); await app.press("id:run-gap:s0:s0"); await app.scroll("id:tools-scroll:s0", 90); } },
  { name: "steps-live-ticker", scenario: "stepslive", height: 230 },
  { name: "steps-live-open", scenario: "stepslive", height: 330, steps: async app => { await app.press("id:worklog:s1"); } },
  { name: "steps-failed", scenario: "stepsfailed", height: 420 },
  { name: "steps-claude", scenario: "claudesteps", height: 500, steps: async app => { await app.press("id:worklog:b1"); await app.press("id:call:b1:b2"); } },
];

for (const scheme of ["light", "dark"] as const) {
  for (const state of states) {
    test(`${state.name} (${scheme})`, async () => {
      const app = await open("./testing/ToolCardsApp.tsx", {
        platform: "macos", width: state.width ?? 900, height: state.height, colorScheme: scheme,
        host: { params: { scenario: state.scenario, ...state.params } },
      });
      await app.waitFor("id:tool-cards");
      await app.wait(400);
      await state.steps?.(app);
      await app.wait(400);
      const png = await app.screenshot().catch(() => new Uint8Array());
      if (png.length) await app.screenshot(`${DIR}/${state.name}-${scheme}.png`);
    });
  }

  // The swap: a step arrives, the row waits out the dwell, then the new step slides in. Frames at the swap and after it.
  test(`ticker-swap (${scheme})`, async () => {
    const app = await open("./testing/ToolCardsApp.tsx", {
      platform: "macos", width: 900, height: 300, colorScheme: scheme, host: { params: { scenario: "stepslive", probes: "1" } },
    });
    await app.waitFor("id:run-latest:s1");
    await app.wait(500);
    const frame = async (name: string) => {
      const png = await app.screenshot().catch(() => new Uint8Array());
      if (png.length) await app.screenshot(`${DIR}/ticker-${name}-${scheme}.png`);
    };
    await frame("1-before");
    await app.press("id:probe-step");
    await app.wait(330);
    await frame("2-swap");
    await app.wait(40);
    await frame("3-sliding");
    await app.wait(120);
    await frame("4-settled");
  });
}
