// Parallel subagents in the thread (#578): the group row and the cards it folds, on the fake source
// (testing/SubagentGroupApp.tsx, no Desktop). The clocks run on the manual clock.
//   nsh test SubagentGroups.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const G = "agents:sa-sign";
const GROUP = `id:subagent-group:${G}`;

const start = async (scenario: string, ready = `id:subagent-group:${G}`, controls = false): Promise<App> => {
  const app = await open("./testing/SubagentGroupApp.tsx", { platform: "macos", width: 1000, height: 1100, clock: {},
    host: { params: { scenario, ...(controls && { controls: "1" }) } } });
  await app.waitFor(ready);
  return app;
};

test("a lone subagent keeps its card: its state, the line it is on and a ticking footer", async () => {
  const app = await start("single", "id:subagent:sa-sign");
  expect(app.shows("id:subagent-group:agents:sa-sign")).toBe(false);
  expect(app.shows("id:subagent:sa-sign >> text:子智能体 · Mac mini · Claude Code")).toBe(true);
  expect(app.shows("id:subagent-state:sa-sign >> text:运行中")).toBe(true);
  // While it runs: the current line, not a Markdown body.
  expect(app.shows("id:subagent:sa-sign >> text:最近一步：运行 pytest tests/test_sign.py -x")).toBe(true);
  expect(app.shows("id:subagent-activity:sa-sign")).toBe(true);
  expect(app.shows("id:subagent-result:sa-sign")).toBe(false);
  expect(app.shows("id:open:sa-sign >> text:打开子会话")).toBe(true);
  const clock = () => app.texts().find((text) => /^运行 \d+:\d\d$/.test(text));
  const before = clock();
  expect(before).toBeDefined();
  await app.wait(3_000);
  await app.waitUntil(() => clock() !== undefined && clock() !== before);
});

test("three parallel subagents are one closed row: headline, verdict, a ticking clock, and no cards until it opens", async () => {
  const app = await start("running");
  expect(app.shows(`${GROUP} >> text:启动了 3 个子智能体`)).toBe(true);
  expect(app.shows(`${GROUP} >> text:3 个运行中`)).toBe(true);
  // Nothing in the closed group says a number the records do not carry: these have no tokens.
  expect(app.shows(`id:subagent-group-tokens:${G}`)).toBe(false);
  // The clock is the union of the runs: the earliest child started 2:14 ago.
  const clock = () => app.texts().find((text) => /^\d+:\d\d$/.test(text));
  expect(clock()).toMatch(/^2:1\d$/);
  const before = clock();
  await app.wait(3_000);
  await app.waitUntil(() => clock() !== undefined && clock() !== before);
  // Closed: the cards are not mounted.
  for (const id of ["sa-sign", "sa-retry", "sa-logs"]) expect(app.shows(`id:subagent:${id}`)).toBe(false);
  expect(app.shows(`id:subagent-group-children:${G}`)).toBe(false);
});

test("opening the group lists the children as cards and closing it hides them again", async () => {
  const app = await start("running");
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor(`id:subagent-group-children:${G}`);
  for (const [id, title] of [["sa-sign", "查签名校验"], ["sa-retry", "查重试队列"], ["sa-logs", "查日志采样"]]) {
    expect(app.shows(`id:subagent:${id} >> text:${title}`)).toBe(true);
    expect(app.shows(`id:subagent-state:${id} >> text:运行中`)).toBe(true);
    expect(app.shows(`id:open:${id} >> text:打开子会话`)).toBe(true);
  }
  expect(app.shows(`id:subagent:sa-retry >> text:最近一步：读取 src/pay_core/retry.py`)).toBe(true);
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor(`id:subagent-group-children:${G}`, { state: "gone" });
  expect(app.shows("id:subagent:sa-sign")).toBe(false);
});

test("an early failure is on the row while siblings still run", async () => {
  const app = await start("mixed");
  expect(app.shows(`${GROUP} >> text:2 个运行中`)).toBe(true);
  expect(app.shows(`${GROUP} >> text:+1 个失败`)).toBe(true);
  expect(app.shows(`${GROUP} >> text:启动了 3 个子智能体`)).toBe(true);
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor("id:subagent:sa-logs");
  // The failed one is listed after the running ones, with its state and what it said.
  expect(app.shows("id:subagent-state:sa-logs >> text:失败")).toBe(true);
  expect(app.shows("id:subagent:sa-logs >> text:/测试环境没有启动/")).toBe(true);
  const titles = app.texts().filter((text) => ["查签名校验", "查重试队列", "查日志采样"].includes(text));
  expect(titles).toEqual(["查签名校验", "查重试队列", "查日志采样"]);
});

test("a settled group says ran, the worst outcome, its time and tokens; the clock is frozen", async () => {
  const app = await start("done");
  expect(app.shows(`${GROUP} >> text:运行了 3 个子智能体`)).toBe(true);
  expect(app.shows(`${GROUP} >> text:全部完成`)).toBe(true);
  // Every child carries its times and its tokens: 18.4k + 9.1k + 6.3k.
  expect(app.shows(`${GROUP} >> text:/33.8k tokens/`)).toBe(true);
  const clock = app.texts().find((text) => /^\d+:\d\d$/.test(text));
  expect(clock).toBeDefined();
  await app.wait(5_000);
  expect(app.texts().find((text) => /^\d+:\d\d$/.test(text))).toBe(clock);
  // Opened, a card shows the result and `role · tokens`, and its footer time does not move either.
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor("id:subagent:sa-logs");
  expect(app.shows("id:subagent-state:sa-logs >> text:完成")).toBe(true);
  expect(app.shows("id:subagent-result:sa-logs >> text:/14 条 SignatureMismatch/")).toBe(true);
  expect(app.shows("id:subagent-activity:sa-logs")).toBe(false);
  expect(app.shows("id:subagent:sa-sign >> text:Explore · 18.4k tokens")).toBe(true);
  expect(app.shows("id:subagent:sa-logs >> text:6.3k tokens")).toBe(true);
  const times = () => app.texts().filter((text) => /^\d+:\d\d$/.test(text));
  const frozen = times();
  expect(frozen.length).toBe(4);
  await app.wait(5_000);
  expect(times()).toEqual(frozen);
  expect(app.shows("text:/运行 \\d+:\\d\\d/")).toBe(false);
});

test("a settled result is a few lines of Markdown with 显示更多 and 收起", async () => {
  const app = await start("clamp", "id:subagent:sa-sign");
  expect(app.shows("id:subagent-result:sa-sign >> text:/verify_signature/")).toBe(true);
  expect(app.shows("id:subagent-result-toggle:sa-sign >> text:显示更多")).toBe(true);
  await app.press("id:subagent-result-toggle:sa-sign");
  expect(app.shows("id:subagent-result-toggle:sa-sign >> text:收起")).toBe(true);
  expect(app.shows("id:subagent-result:sa-sign >> text:/日志级别保持原样/")).toBe(true);
  await app.press("id:subagent-result-toggle:sa-sign");
  expect(app.shows("id:subagent-result-toggle:sa-sign >> text:显示更多")).toBe(true);
  // A short result has nothing to open.
  const done = await start("done");
  await done.press(`id:subagent-group-toggle:${G}`);
  await done.waitFor("id:subagent:sa-retry");
  expect(done.shows("id:subagent-result-toggle:sa-retry")).toBe(false);
});

test("a child that waits for the user opens its group, is listed first and shows the pill on the row", async () => {
  // The group takes the id of its first sibling: the finished 查重试队列.
  const G = "agents:sa-retry";
  const GROUP = `id:subagent-group:${G}`;
  const app = await start("waiting", GROUP);
  // Open until the reader chooses: the approval is on its card, answerable here.
  await app.waitFor(`id:subagent-group-children:${G}`);
  expect(app.shows(`id:subagent-group-state:${G} >> text:等你批准`)).toBe(true);
  expect(app.shows("id:subagent-state:sa-logs >> text:等你批准")).toBe(true);
  expect(app.shows("id:subagent:sa-logs >> id:subagent-approval:ap-logs")).toBe(true);
  expect(app.shows("id:subagent-approve:ap-logs >> text:批准一次")).toBe(true);
  // Needs-you first, then running, then done.
  const titles = app.texts().filter((text) => ["查签名校验", "查重试队列", "查日志采样"].includes(text));
  expect(titles).toEqual(["查日志采样", "查签名校验", "查重试队列"]);
  // While something waits the group cannot be closed: the request is on its card, not only on the row's pill.
  // (The row takes no press then, so there is nothing that closes it.)
  await expect(app.press(`id:subagent-group-toggle:${G}`)).rejects.toThrow();
  expect(app.shows(`id:subagent-group-children:${G}`)).toBe(true);
  expect(app.shows(`id:subagent-group-state:${G} >> text:等你批准`)).toBe(true);
  await app.waitFor("id:subagent-approve:ap-logs");
  // The decision is the card's own, through the store's signing path; the group follows the child.
  await app.wait(2000);
  await app.press("id:subagent-approve:ap-logs");
  await app.waitFor("id:subagent-approval:ap-logs >> text:你批准了");
  await app.waitFor("id:subagent-state:sa-logs >> text:完成");
  expect(app.shows(`id:subagent-group-state:${G}`)).toBe(false);
  expect(app.shows(`${GROUP} >> text:1 个运行中`)).toBe(true);
  // The card does not jump under the pointer when it settles: the order was fixed when the group opened.
  const after = app.texts().filter((text) => ["查签名校验", "查重试队列", "查日志采样"].includes(text));
  expect(after).toEqual(["查日志采样", "查签名校验", "查重试队列"]);
});

test("a sibling that starts waiting after the reader closed the group opens it again, and its card is answerable", async () => {
  const app = await start("running", `id:subagent-group:${G}`, true);
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor(`id:subagent-group-children:${G}`);
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor(`id:subagent-group-children:${G}`, { state: "gone" });
  // A request arrives inside the closed group.
  await app.press("id:deliver:wait");
  await app.waitFor("id:subagent-approve:ap-late");
  expect(app.shows(`id:subagent-group-state:${G} >> text:等你批准`)).toBe(true);
  expect(app.shows("id:subagent:sa-retry >> id:subagent-approval:ap-late")).toBe(true);
  // The waiting card is first; answering it is the card's own signed decision, and the group stays open.
  const titles = app.texts().filter((text) => ["查签名校验", "查重试队列", "查日志采样"].includes(text));
  expect(titles[0]).toBe("查重试队列");
  await app.wait(2000);
  await app.press("id:subagent-approve:ap-late");
  await app.waitFor("id:subagent-approval:ap-late >> text:你批准了");
  expect(app.shows(`id:subagent-group-children:${G}`)).toBe(true);
});

test("an unknown child that waits on an approval still opens its group and says so", async () => {
  const app = await start("unknown-waiting", GROUP);
  await app.waitFor(`id:subagent-group-children:${G}`);
  expect(app.shows(`id:subagent-group-state:${G} >> text:等你批准`)).toBe(true);
  expect(app.shows("id:subagent-state:sa-sign >> text:等你批准")).toBe(true);
  expect(app.shows("id:subagent-approve:ap-sign >> text:批准一次")).toBe(true);
  expect(app.shows("text:运行中")).toBe(false);
});

test("a stale running tick after a child finished does not revive it", async () => {
  const app = await start("done", GROUP, true);
  await app.press("id:deliver:stale");
  await app.wait(300);
  expect(app.shows(`${GROUP} >> text:全部完成`)).toBe(true);
  expect(app.shows(`${GROUP} >> text:运行了 3 个子智能体`)).toBe(true);
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor("id:subagent:sa-logs");
  expect(app.shows("id:subagent-state:sa-logs >> text:完成")).toBe(true);
  expect(app.shows("text:运行中")).toBe(false);
});

test("a sibling that joins the run later is one more child of the same group", async () => {
  const app = await start("running", GROUP, true);
  await app.press("id:deliver:sibling");
  await app.waitFor(`${GROUP} >> text:启动了 4 个子智能体`);
  expect(app.shows(`${GROUP} >> text:4 个运行中`)).toBe(true);
});

test("Claude subagents: one group row with the run duration, and each spawn approval inside its child's card", async () => {
  const FIRST = "itm_demo_child_first";
  const SECOND = "itm_demo_child_second";
  const app = await open("./testing/SubagentGroupApp.tsx", { platform: "macos", width: 1000, height: 1100, clock: {}, host: { params: { scenario: "claude-spawns" } } });
  const group = `id:subagent-group:agents:${FIRST}`;
  await app.waitFor(group);
  expect(app.shows(`${group} >> text:运行了 2 个子智能体`)).toBe(true);
  expect(app.shows(`${group} >> text:全部完成`)).toBe(true);
  expect(app.shows(`${group} >> text:/35.7k tokens/`)).toBe(true);
  // The span of the two runs, 5.3 s: not 0:00.
  expect(app.texts()).toContain("0:05");
  // No receipt is a loose row between the cards.
  expect(app.shows("id:row:itm_demo_approval_first")).toBe(false);
  expect(app.shows("id:row:itm_demo_approval_second")).toBe(false);
  await app.press(`id:subagent-group-toggle:agents:${FIRST}`);
  await app.waitFor(`id:subagent:${SECOND}`);
  // Each card shows how long it ran (3.9 s, 3.6 s) and the decided approval of the call that spawned it.
  expect(app.shows(`id:open:${FIRST} >> text:0:03`)).toBe(true);
  expect(app.shows(`id:open:${SECOND} >> text:0:03`)).toBe(true);
  expect(app.shows(`id:subagent:${FIRST} >> id:subagent-approval:itm_demo_approval_first`)).toBe(true);
  expect(app.shows(`id:subagent:${SECOND} >> id:subagent-approval:itm_demo_approval_second`)).toBe(true);
  expect(app.shows("id:subagent-approve:itm_demo_approval_first")).toBe(false);
});

test("a state the build cannot read is 状态未知 and never 运行中", async () => {
  const app = await start("unknown");
  expect(app.shows(`${GROUP} >> text:1 个状态未知`)).toBe(true);
  expect(app.shows(`${GROUP} >> text:运行了 2 个子智能体`)).toBe(true);
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor("id:subagent:sa-sign");
  expect(app.shows("id:subagent-state:sa-sign >> text:状态未知")).toBe(true);
  expect(app.shows("text:运行中")).toBe(false);
  // Its last known words are not a live "最近一步"; its footer does not tick.
  expect(app.shows("id:subagent-activity:sa-sign")).toBe(false);
  expect(app.shows("id:open:sa-sign >> text:/运行 \\d/")).toBe(false);
  const single = await start("single-unknown", "id:subagent:sa-sign");
  expect(single.shows("id:subagent-state:sa-sign >> text:状态未知")).toBe(true);
  expect(single.shows("text:运行中")).toBe(false);
});

test("the footer shows which child is on the right; a closed group says so on its row", async () => {
  const app = await start("running");
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor("id:subagent:sa-retry");
  await app.press("id:open:sa-retry");
  await app.waitFor("id:open:sa-retry >> text:正在右侧显示");
  expect(app.shows("id:open:sa-sign >> text:打开子会话")).toBe(true);
  expect(app.shows("label:子智能体：运行中，右栏当前会话")).toBe(true);
  expect(app.shows(`id:subagent-group-linked:${G}`)).toBe(false);
  await app.press(`id:subagent-group-toggle:${G}`);
  await app.waitFor(`id:subagent-group-children:${G}`, { state: "gone" });
  expect(app.shows(`id:subagent-group-linked:${G}`)).toBe(true);
  expect(app.shows("label:右栏当前会话：查重试队列")).toBe(true);
});

test("a subagent's approval on its card holds its controls right after it appears, then answers", async () => {
  const G2 = "agents:sa-retry";
  const app = await start("waiting", `id:subagent-group:${G2}`);
  await app.waitFor("id:subagent-approve:ap-logs");
  // Just appeared: off (disabled); a press (or ⏎) right now decides nothing.
  await expect(app.press("id:subagent-approve:ap-logs")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await expect(app.press("id:subagent-decline:ap-logs")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.keyboard.press("enter");
  expect(app.shows("id:subagent-state:sa-logs >> text:等你批准")).toBe(true);
  await app.wait(2000);
  expect(app.enabled("id:subagent-approve:ap-logs")).toBe(true);
  await app.press("id:subagent-approve:ap-logs");
  await app.waitFor("id:subagent-approval:ap-logs >> text:你批准了");
});
