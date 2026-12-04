// Native subagent cards in the timeline (Desktop-Subtask-States anatomy) on the fake source with the
// 并行排查回调失败 thread (probe/SubagentProbe.tsx).
//   nsh test SubagentCards.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const start = async (): Promise<App> => {
  const app = await open("./probe/SubagentProbe.tsx", { platform: "macos", width: 1440, height: 900, clock: {} });
  await app.waitFor("id:thread:t-subagents");
  await app.press("id:thread:t-subagents");
  await app.waitFor("id:subagent:sa-sign");
  return app;
};

test("two parallel subagents are one group row over two cards with their state, activity, result and approval", async () => {
  const app = await start();
  // The run started both: one row, open because one waits on the user, the pill on it, the waiting one first.
  expect(app.shows("id:subagent-group:agents:sa-sign >> text:启动了 2 个子智能体")).toBe(true);
  expect(app.shows("id:subagent-group-state:agents:sa-sign >> text:等你批准")).toBe(true);
  const texts = app.texts();
  expect(texts.indexOf("查签名校验")).toBeLessThan(texts.indexOf("查重试队列"));
  // Header: 子智能体 · machine · runtime, then the title, as the board's card.
  expect(app.shows("id:subagent:sa-sign >> text:子智能体 · Mac mini · Claude Code")).toBe(true);
  expect(app.shows("id:subagent:sa-sign >> text:查签名校验")).toBe(true);
  expect(app.shows("id:subagent:sa-retry >> text:子智能体 · Mac mini · Claude Code")).toBe(true);
  expect(app.shows("id:subagent:sa-retry >> text:查重试队列")).toBe(true);
  // One waits on an approval of its own, one is done with its result.
  expect(app.shows("id:subagent-state:sa-sign >> text:等你批准")).toBe(true);
  expect(app.shows("label:子智能体：等你批准")).toBe(true);
  expect(app.shows("id:subagent-state:sa-retry >> text:完成")).toBe(true);
  expect(app.shows("id:subagent:sa-retry >> text:/重试队列没有积压/")).toBe(true);
  // The running one says what it is doing.
  expect(app.shows("id:subagent:sa-sign >> text:/运行/")).toBe(true);
});

test("the footer opens the sub-session and carries the run time: ticking while it runs, fixed once it ended", async () => {
  const app = await start();
  // 打开子会话 · 运行 2:14 ›, as the board's footer.
  expect(app.shows("id:open:sa-sign >> text:打开子会话")).toBe(true);
  expect(app.shows("id:open:sa-sign >> text:/^运行 \\d+:\\d\\d$/")).toBe(true);
  // A finished one shows how long it ran, without 运行: startedAt to endedAt is 2:21.
  expect(app.shows("id:open:sa-retry >> text:打开子会话")).toBe(true);
  expect(app.shows("id:open:sa-retry >> text:2:21")).toBe(true);
  expect(app.shows("id:open:sa-retry >> text:/运行/")).toBe(false);
  const before = app.texts().find((text) => /^运行 \d+:\d\d$/.test(text));
  await app.wait(5_000);
  await app.waitUntil(() => app.texts().some((text) => /^运行 \d+:\d\d$/.test(text) && text !== before));
  expect(app.shows("id:open:sa-retry >> text:2:21")).toBe(true);
});

test("the footer and the title show the sub-session on the right; its card says so and the close returns", async () => {
  const app = await start();
  expect(app.shows("id:split-pane")).toBe(false);
  await app.press("id:open:sa-sign");
  await app.waitFor("id:split-pane >> id:subagent-timeline");
  // The card whose transcript is open says so in its footer, in the runtime's colour.
  expect(app.shows("id:open:sa-sign >> text:正在右侧显示")).toBe(true);
  expect(app.shows("id:open:sa-sign >> text:打开子会话")).toBe(false);
  expect(app.shows("label:子智能体：等你批准，右栏当前会话")).toBe(true);
  expect(app.shows("id:open:sa-retry >> text:打开子会话")).toBe(true);
  // The main thread stays where it was and the panel closes with its tab.
  expect(app.shows("id:topbar >> text:并行排查回调失败")).toBe(true);
  await app.press("id:split-close:subagent:t-subagents:sa-sign");
  await app.waitFor("id:split-pane", { state: "gone" });
  expect(app.shows("id:open:sa-sign >> text:打开子会话")).toBe(true);
  expect(app.shows("label:子智能体：等你批准，右栏当前会话")).toBe(false);
  // The title opens it too.
  await app.press("id:open-title:sa-retry");
  await app.waitFor("id:split-pane >> id:subagent-timeline");
  expect(app.shows("id:open:sa-retry >> text:正在右侧显示")).toBe(true);
});

test("a subagent's own records and approvals are never loose rows of the thread", async () => {
  const app = await start();
  // The thread has its own message, its reply and one group row holding the two cards.
  for (const id of ["sub-u1", "sub-a1", "agents:sa-sign"]) expect(app.shows(`id:row:${id}`)).toBe(true);
  for (const id of ["sa-sign", "sa-retry"]) expect(app.shows(`id:row:agents:sa-sign >> id:subagent:${id}`)).toBe(true);
  for (const id of ["sa-sign", "sa-retry"]) expect(app.shows(`id:row:${id}`)).toBe(false);
  for (const id of ["sub-sign-a1", "sub-sign-c1", "sub-sign-t1", "sub-sign-ap1", "sub-retry-a1", "sub-retry-c1",
    "sub-retry-ap1", "sub-retry-t1", "sub-retry-a2"]) {
    expect(app.shows(`id:row:${id}`)).toBe(false);
  }
  expect(app.shows("id:approval:sub-sign-ap1")).toBe(false);
  expect(app.shows("id:timeline >> text:/队列深度 0/")).toBe(false);
  // No folded 工作记录 row made of a subagent's commands either.
  expect(app.shows("id:timeline >> text:/工作记录/")).toBe(false);
  // The approval is inside the card: what it asks, 批准一次 and 拒绝.
  expect(app.shows("id:subagent:sa-sign >> id:subagent-approval:sub-sign-ap1")).toBe(true);
  expect(app.shows("id:subagent-approval:sub-sign-ap1 >> text:pytest tests/test_sign.py -x")).toBe(true);
  expect(app.shows("id:subagent-approve:sub-sign-ap1 >> text:批准一次")).toBe(true);
  expect(app.shows("id:subagent-decline:sub-sign-ap1 >> text:拒绝")).toBe(true);
  // It says it waits for the person, in the card's own words (the card's header keeps the pill).
  expect(app.shows("id:subagent-approval:sub-sign-ap1 >> text:等你批准")).toBe(true);
  // A decided one is the same quiet receipt row as in the thread, no buttons; its result is one chevron away.
  expect(app.shows("id:subagent:sa-retry >> id:subagent-approval:sub-retry-ap1")).toBe(true);
  expect(app.shows("id:subagent-approval:sub-retry-ap1 >> text:已批准")).toBe(true);
  expect(app.shows("id:subagent-approval:sub-retry-ap1 >> text:运行 redis-cli llen callback:retry")).toBe(true);
  expect(app.count("id:subagent-approval-result:sub-retry-ap1")).toBe(0);
  await app.press("id:receipt-toggle:sub-retry-ap1");
  expect(app.shows("id:subagent-approval:sub-retry-ap1 >> text:/已由这台 Mac 批准一次/")).toBe(true);
  expect(app.shows("id:subagent-approve:sub-retry-ap1")).toBe(false);
});

test("the thread waits for the user while a subagent's approval or question is open", async () => {
  const app = await start();
  // The sidebar lists the thread under 等你处理 while the subagent's approval is open.
  expect(app.shows("id:attention:t-subagents")).toBe(true);
  await app.wait(2000);
  await app.press("id:subagent-approve:sub-sign-ap1");
  await app.waitFor("id:subagent-state:sa-sign >> text:完成");
  // The question it also raised still waits (the thread is not clear until it is answered too).
  expect(app.shows("id:attention:t-subagents")).toBe(true);
  await app.press("id:option:sub-sign-q1:1");
  // Picking moved the buttons: the answer waits out the press delay.
  await app.wait(2000);
  await app.press("id:submit:sub-sign-q1");
  await app.waitFor("id:attention:t-subagents", { state: "gone" });
});

test("approving inside the card runs the same decision as an approval card and the subagent goes on", async () => {
  const app = await start();
  await app.wait(2000);
  await app.press("id:subagent-approve:sub-sign-ap1");
  // The pending block becomes one line with its result; the subagent finishes in its own card.
  await app.waitFor("id:subagent-approval:sub-sign-ap1 >> text:你批准了");
  expect(app.shows("id:subagent-approve:sub-sign-ap1")).toBe(false);
  await app.waitFor("id:subagent-state:sa-sign >> text:完成");
  expect(app.shows("id:subagent:sa-sign >> text:/签名测试 12 项全部通过/")).toBe(true);
  // The thread did not start a turn of its own and the subagent's last words are not a row.
  expect(app.shows("id:interrupt")).toBe(false);
  expect(app.shows("id:streaming")).toBe(false);
  expect(app.count("id:timeline >> text:/签名测试 12 项全部通过/")).toBe(1);
});

test("declining inside the card stops that subagent only", async () => {
  const app = await start();
  await app.wait(2000);
  await app.press("id:subagent-decline:sub-sign-ap1");
  await app.waitFor("id:subagent-state:sa-sign >> text:已取消");
  expect(app.shows("id:subagent-approval:sub-sign-ap1 >> text:你拒绝了")).toBe(true);
  expect(app.shows("id:subagent-state:sa-retry >> text:完成")).toBe(true);
});

test("a question raised inside a subagent is answered on its card, not only in the panel", async () => {
  const app = await start();
  // The question's own controls are on the card, and it is not a loose row of the thread.
  expect(app.shows("id:row:sub-sign-q1")).toBe(false);
  expect(app.shows("id:subagent-question:sa-sign >> text:要不要把 tests/ 下的相关测试一起跑？")).toBe(true);
  await app.press("id:option:sub-sign-q1:1");
  // Picking moved the buttons: the answer waits out the press delay.
  await app.wait(2000);
  await app.press("id:submit:sub-sign-q1");
  await app.waitFor("id:subagent-question:sa-sign", { state: "gone" });
});
