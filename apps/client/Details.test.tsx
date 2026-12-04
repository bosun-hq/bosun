// Thread details panel (Desktop-Thread aside, canvas v38).
//   nsh test Details.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import theme from "./theme.json";
import { childrenOf, elapsedText } from "./src/ui/DetailsPanel";

const ink = (scheme: "light" | "dark", name: string) => `${(theme.cssVars[scheme] as Record<string, string>)[name]}ff`;

const start = async (): Promise<App> => {
  const app = await open("./DemoApp.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  // The popover is closed until the toggle opens it (#603).
  await app.waitFor("id:timeline");
  await app.press("id:toggle-details");
  await app.waitFor("id:details-machine");
  return app;
};

/** Each thread keeps its own details preference and starts closed: open the card of the thread just selected. */
const details = async (app: App) => {
  await app.waitFor("id:thread-title");
  if (!app.shows("id:details-column")) await app.press("id:toggle-details");
  await app.waitFor("id:details-column");
};

test("elapsed time of a script", () => {
  expect(elapsedText(42_000)).toBe("0:42");
  expect(elapsedText(725_400)).toBe("12:05");
  expect(elapsedText(-5)).toBe("0:00");
});

test("machine row", async () => {
  const app = await start();
  expect(app.shows("id:details-machine >> text:Mac mini")).toBe(true);
  expect(app.shows("id:details-machine >> text:在线 · 双向可达 · 刚刚")).toBe(true);
  // The open-in-editor row is covered by Editor.test.tsx (it needs the desktop editor module).
  // A thread on an offline machine.
  await app.press("id:thread:t-web");
  await details(app);
  await app.waitFor("id:details-machine >> text:离线 · 最后在线 2 小时前");
});

test("project scripts: compact rows, play on hover, running time, stop, shortcuts", async () => {
  const app = await start();
  // Running: elapsed time and a stop button.
  expect(app.shows("id:script:dev >> text:0:42")).toBe(true);
  await app.wait(3_000);
  expect(app.shows("id:script:dev >> text:0:45")).toBe(true);
  expect(app.shows("id:script:test >> text:⌘1")).toBe(true);
  expect(app.shows("id:script:typecheck >> text:bun run typecheck")).toBe(true);
  // The play button shows only on hover (or keyboard focus), with a --fill-weak row.
  expect(app.shows("id:script-run:test")).toBe(false);
  expect(app.viewStyle("id:script:test")?.backgroundColor).toBeUndefined();
  await app.hover("id:script:test");
  expect(app.shows("id:script-run:test")).toBe(true);
  expect(app.viewStyle("id:script:test")?.backgroundColor).toBe("#60000008");
  await app.press("id:script-run:test");
  await app.waitFor("id:script:test >> text:0:00");
  expect(app.shows("id:script-stop:test")).toBe(true);
  await app.press("id:script-stop:dev");
  await app.waitFor("id:script-running:dev", { state: "gone" });
  // ⌘2 runs and stops typecheck.
  await app.keyboard.press("mod+2");
  await app.waitFor("id:script-running:typecheck");
  await app.keyboard.press("mod+2");
  await app.waitFor("id:script-running:typecheck", { state: "gone" });
});

test("servers: globe tile, host, how it runs through the tunnel, one 打开", async () => {
  const app = await start();
  expect(app.shows("id:server:localhost:5173 >> text:localhost:5173")).toBe(true);
  // One line, beside a single action: the board's `bun run dev · 经加密隧道`, not a sentence that wraps into 打开.
  expect(app.shows("id:server:localhost:5173 >> text:bun run dev · 经加密隧道")).toBe(true);
  expect(app.shows("id:server:localhost:5173 >> id:open-server:localhost:5173")).toBe(true);
  expect(app.shows("id:server:localhost:5173 >> text:打开")).toBe(true);
  // 停止 is not drawn: a reported server has no stop (and a discovered one only shows it on hover).
  expect(app.shows("id:stop-server:localhost:5173")).toBe(false);
  expect(app.shows("id:server:localhost:5173 >> text:停止")).toBe(false);
});

test("the PR row: title over `#number · checks`, 合并 on the right; the checks carry their state's tone", async () => {
  const app = await start();
  expect(app.shows("id:pr-card:details:88 >> text:Fix callback signature on raw body")).toBe(true);
  expect(app.shows("id:pr-subtitle:details:88 >> text:#88")).toBe(true);
  expect(app.shows("id:pr-subtitle:details:88 >> text:/检查通过 3\\/3/")).toBe(true);
  expect(app.spanStyle("id:pr-subtitle:details:88 >> text:/检查通过 3\\/3/").color).toBe(ink("light", "success-fg"));
  expect(app.shows("id:pr-card:details:88 >> id:pr-merge:details:88")).toBe(true);
});

test("之前的智能体 is one row with its count; pressing it lists the earlier sessions", async () => {
  const app = await start();
  expect(app.shows("id:previous-agents >> text:之前的智能体")).toBe(true);
  expect(app.shows("id:previous-agents >> text:2")).toBe(true);
  expect(app.shows("id:previous-agent-list")).toBe(false);
  await app.press("id:previous-agents");
  await app.waitFor("id:previous-agent-list >> text:Mac mini · pay-gateway");
  // Two earlier Claude sessions are told apart by their folders.
  expect(app.count("id:previous-agent-list >> text:Claude Code")).toBe(2);
  expect(app.shows("id:previous-agent-list >> text:Mac mini · retry")).toBe(true);
  // Another thread's list starts closed, and this one is closed again when it is selected again.
  await app.press("id:thread:t-berth");
  await details(app);
  expect(app.shows("id:previous-agent-list")).toBe(false);
  await app.press("id:thread:t-pay");
  await details(app);
  await app.waitFor("id:previous-agents");
  expect(app.shows("id:previous-agent-list")).toBe(false);
  await app.press("id:previous-agents");
  await app.waitFor("id:previous-agent-list");
  await app.press("id:previous-agents");
  await app.waitFor("id:previous-agent-list", { state: "gone" });
  // A thread without earlier sessions has no such row.
  await app.press("id:thread:t-berth");
  await details(app);
  await app.waitFor("id:thread-relationships");
  expect(app.shows("id:previous-agents")).toBe(false);
});

test("会话关系 lists the thread's subtask cards, not a separate list", async () => {
  const app = await start();
  // 签名测试补全 has two subtask cards and used to show "没有子任务".
  await app.press("id:thread:t-sign");
  await details(app);
  await app.waitFor("id:child:sign-st1");
  expect(app.shows("id:details >> text:没有子任务")).toBe(false);
  expect(app.shows("id:child:sign-st1 >> text:在 pay-core 跑同样的用例")).toBe(true);
  expect(app.shows("id:child:sign-st1 >> text:dev-vm · Codex")).toBe(true);
  expect(app.shows("id:child:sign-st1 >> text:已拒绝")).toBe(true);
  expect(app.shows("id:child:sign-st2 >> text:已取消")).toBe(true);
  // Three children on berth, two of them in progress; open focuses the linked subtask in the right column.
  await app.press("id:thread:t-berth");
  await details(app);
  await app.waitFor("id:child:berth-st3");
  expect(app.shows("id:details >> text:会话关系 · 2 个运行中")).toBe(true);
  expect(app.shows("id:child:berth-st2 >> text:等你回复")).toBe(true);
  await app.press("id:open-child:berth-st1");
  await app.waitFor("id:split-pane >> id:split-tab:berth-st1");
  expect(app.shows("id:topbar >> text:重构 berth worker 运行时")).toBe(true);
  // A thread without subtasks.
  await app.press("id:thread:t-web");
  await details(app);
  await app.waitFor("id:details >> text:没有子任务");
});

test("children follow the card's state as it changes", async () => {
  const app = await start();
  expect(app.shows("id:child:pay-st1 >> text:等你批准")).toBe(true);
  await app.wait(2000);
  await app.press("id:approve:pay-st1");
  await app.waitFor("id:child:pay-st1 >> text:运行中");
});

test("childrenOf derives from subtask items; unknown states pass through", () => {
  const items = [
    { kind: "user", id: "u", md: "hi" },
    { kind: "subtask", id: "a", target: "dev-vm · Codex · ~/x", machineId: "dev-vm", title: "A", state: "running", body: "" },
    { kind: "subtask", id: "b", target: "Mac mini · Claude", machineId: "mac-mini", title: "B", state: "paused", body: "" },
  ] as never[];
  expect(childrenOf(items)).toEqual([
    { id: "a", title: "A", machine: "dev-vm", runtime: "Codex", state: "running" },
    { id: "b", title: "B", machine: "mac-mini", runtime: "Claude", state: "paused" },
  ]);
});
