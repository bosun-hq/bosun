// macOS captures of Claude subagent timing and spawn approvals projected from synthetic records.
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

const PREFIX = "after";

async function shot(app: App, name: string) {
  await app.wait(300);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/claude-ui-578-subagent-clock/${PREFIX}-${name}.png`);
}

const states: { name: string; height: number; expand?: boolean }[] = [
  { name: "claude-spawns-closed", height: 420 },
  { name: "claude-spawns-expanded", height: 900, expand: true },
];

for (const { name, height, expand } of states) {
  test(`Claude subagents: ${name}`, async () => {
    const app = await open("./testing/SubagentGroupApp.tsx", { platform: "macos", width: 1000, height, host: { params: { scenario: "claude-spawns" } } });
    await app.waitFor("text:/我开几个子智能体|started both|子智能体/").catch(() => undefined);
    await app.wait(500);
    // Without a group row (origin/main) every card is already on screen.
    if (expand && app.shows("id:subagent-group-toggle:agents:itm_demo_child_first")) {
      await app.press("id:subagent-group-toggle:agents:itm_demo_child_first");
      await app.wait(300);
    }
    await shot(app, `${name}-light`);
    await app.setColorScheme("dark");
    await shot(app, `${name}-dark`);
  });
}
