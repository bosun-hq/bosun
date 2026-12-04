// Run with --target macos under the shared /tmp/bosun-ui-appkit.lock. Native captures of the subagent states of #578 into
// screenshots/claude-ui-578-subagents/<PREFIX>-<state>-<light|dark>.png, from the synthetic fixtures of
// testing/SubagentGroupApp.tsx (never a real conversation). Headless runs are a smoke test and write nothing.
// The board crops are Desktop-Subtask-States.png (card anatomy) and Desktop-Thread.png (cards in the thread).
import { open, test } from "nsh/test";
import type { App } from "nsh/test";

/** `after` for this branch; the same file run from origin/main with `before` gives the other side of each pair. */
const PREFIX = "after";

async function shot(app: App, name: string) {
  await app.wait(300);
  const png = await app.screenshot().catch(() => new Uint8Array());
  if (png.length) await app.screenshot(`screenshots/claude-ui-578-subagents/${PREFIX}-${name}.png`);
}

const expand = async (app: App, last: string) => {
  await app.press("id:subagent-group-toggle:agents:sa-sign");
  await app.waitFor(last);
};

const states: { name: string; scenario: string; height: number; steps?: (app: App) => Promise<void> }[] = [
  { name: "single-running", scenario: "single", height: 330 },
  { name: "parallel-running", scenario: "running", height: 330 },
  { name: "parallel-mixed", scenario: "mixed", height: 330 },
  { name: "parallel-done", scenario: "done", height: 330 },
  { name: "parallel-expanded", scenario: "running", height: 800, steps: (app) => expand(app, "id:subagent:sa-logs") },
  { name: "parallel-waiting", scenario: "waiting", height: 900 },
  { name: "done-expanded", scenario: "done", height: 900, steps: (app) => expand(app, "id:subagent:sa-logs") },
  { name: "unknown", scenario: "unknown", height: 620, steps: (app) => expand(app, "id:subagent:sa-retry") },
  { name: "clamped-result", scenario: "clamp", height: 420 },
];

for (const { name, scenario, height, steps } of states) {
  test(`subagents: ${name}`, async () => {
    const app = await open("./testing/SubagentGroupApp.tsx", { platform: "macos", width: 1000, height, host: { params: { scenario } } });
    // The thread's reply is in every state; the subagents arrive with it.
    await app.waitFor("text:/我开几个子智能体并行排查/");
    await app.wait(400);
    // Without a group row (origin/main) every card is already on screen: nothing to open.
    if (app.shows("id:subagent-group-toggle:agents:sa-sign")) await steps?.(app);
    await shot(app, `${name}-light`);
    await app.setColorScheme("dark");
    await shot(app, `${name}-dark`);
  });
}
