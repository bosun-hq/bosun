// #578 captures of the tool-call runs, single calls, output boxes and file-change cards, light and dark, from synthetic
// records (testing/ToolCardsApp.tsx). Run with --target macos under /tmp/bosun-ui-appkit.lock; headless it is a smoke
// test (a screenshot needs a real platform). The board crops beside them are in the same folder.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const DIR = "screenshots/578-tools";
const states: { name: string; scenario: string; height: number; width?: number; steps?: (app: App) => Promise<void>; params?: Record<string, string> }[] = [
  { name: "run-live", scenario: "live", height: 230 },
  { name: "run-settled", scenario: "settled", height: 230 },
  { name: "run-open", scenario: "settled", height: 330, steps: async app => { await app.press("id:worklog:c1"); } },
  { name: "run-failed", scenario: "failed", height: 400 },
  { name: "output-long", scenario: "output", height: 760 },
  { name: "call-single", scenario: "single", height: 190 },
  { name: "file-collapsed", scenario: "file", height: 250 },
  { name: "file-expanded", scenario: "file", height: 470, steps: async app => { await app.press("id:file-row:f1:0"); } },
  { name: "file-snippet", scenario: "snippet", height: 380, steps: async app => { await app.press("id:file-row:f1:0"); } },
  { name: "file-narrow", scenario: "file", width: 420, height: 400, steps: async app => { await app.press("id:file-row:f1:0"); } },
  { name: "rollup", scenario: "rollup", height: 520 },
  { name: "rollup-open", scenario: "rollup", height: 980, steps: async app => {
    await app.press("id:file-group:f2");
    await app.press("id:rollup-file:rollup:f1:src/pay_core/sign.py");
  } },
];

for (const scheme of ["light", "dark"] as const) {
  for (const state of states) {
    test(`${state.name} (${scheme})`, async () => {
      const app = await open("./testing/ToolCardsApp.tsx", {
        platform: "macos", width: state.width ?? 900, height: state.height, colorScheme: scheme,
        host: { params: { scenario: state.scenario, ...state.params } },
      });
      await app.waitFor("id:tool-cards");
      await app.wait(300);
      await state.steps?.(app);
      await app.wait(300);
      const png = await app.screenshot().catch(() => new Uint8Array());
      if (png.length) await app.screenshot(`${DIR}/${state.name}-${scheme}.png`);
    });
  }
}
