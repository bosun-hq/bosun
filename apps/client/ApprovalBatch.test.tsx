// 全部批准: one quiet bar above the composer when two or more approvals of the exact same scope wait. 全部批准 only
// opens a confirmation listing every request; 确认批准 signs that snapshot, each approval on its own with its own
// bind; the first request that is not recorded as approved stops the rest. Headless: `nsh test ApprovalBatch.test.tsx`.
import { expect, open, test } from "nsh/test";
import { show } from "./testing/approvalQueue";

const start = async (name: "Loop" | "Fail" | "Declined" | "Slow" | "Elsewhere") => {
  const app = await open(`./testing/ApprovalBatch${name}App.tsx`, { platform: "macos", width: 1200, height: 4200, clock: {} });
  await app.waitFor("id:approval-batch");
  // The bar and the cards have only just appeared (and settle for a moment): their buttons wait out the press delay.
  await app.wait(2000);
  return app;
};
type App = Awaited<ReturnType<typeof start>>;
const calls = (app: App) => app.texts().find((text) => /^approve:/.test(text))?.split(" ") ?? [];
const STATUS = "id:approval-batch-all:command_git_status";
const LONG = "bun test apps/client/ApprovalBatch.test.tsx --timeout 30000 --bail --reporter=junit --coverage --verbose";
const VERY_LONG = `echo ${"segment ".repeat(40)}TAILMARK`;
/** The test id of a row's 全部批准: its kind and its scope text, cut at 60 characters like the row's label. */
const allId = (kind: string, text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return `id:approval-batch-all:${kind}_${(line.length > 60 ? `${line.slice(0, 59)}…` : line).replace(/[^\w.-]+/g, "_")}`;
};
/** Waiting for the person: the open card, or one of the rows of the queue (one card is open at a time). */
const waiting = (app: App, id: string) => app.count(`id:approve:${id}`) + app.count(`id:approval-queued:${id}`);
const status = (...ids: string[]) => ids.map((id) => `approve:${id}:approve_once:once`);

test("the bar offers each exact scope that has two or more waiting, and only those", async () => {
  const app = await start("Loop");
  // Three `git status` (a fourth offers only 拒绝, two are permissions requests, one did not load), the same README
  // read twice, the same one-file edit twice, the same network endpoint twice.
  expect(app.shows("id:approval-batch >> text:3 个相同命令「git status」等你批准")).toBe(true);
  expect(app.shows("id:approval-batch >> text:2 次相同调用「读取 README.md」等你批准")).toBe(true);
  expect(app.shows("id:approval-batch >> text:2 次相同改动「编辑 math.ts」等你批准")).toBe(true);
  expect(app.shows("id:approval-batch >> text:2 个相同网络访问「https api.example.test:443」等你批准")).toBe(true);
  expect(app.count("id:approval-batch >> text:全部批准")).toBe(6);
  // Different contents never share a label: one `git log`, one read of math.ts, one edit of other.ts, one other port,
  // two requests that change two files, a subagent's approvals, the plan review and the secret request have no row.
  const text = app.texts().join("\n");
  for (const alone of ["git log", "读取 math.ts", "other.ts", "9443", "cdn.example.test", "a.ts", "ls src", "重构计划", "STRIPE_KEY"]) {
    expect(app.shows(`id:approval-batch >> text:/${alone}/`)).toBe(false);
  }
  expect(text).not.toContain("4 个相同命令");
  expect(text).not.toContain("5 个相同命令");
});

test("a network permission and a tool lookup are never a batch: two hosts, one host twice, two queries, one query twice", async () => {
  const app = await start("Loop");
  // The bar is the same six rows as before: none of the twelve requests added for this test is in it, even the ones that are
  // exactly alike (the same host, the same query), because each is read whole on its own card and approved by its own press.
  expect(app.count("id:approval-batch >> text:全部批准")).toBe(6);
  expect(app.shows("id:approval-batch >> text:/允许访问网络|查找可用工具|SandboxNetworkAccess|ToolSearch|mcp__/")).toBe(false);
  for (const id of ["itm_sn1", "itm_sn3", "itm_ts1", "itm_ts3"]) expect(app.count(`id:approval-queued:${id}`) + app.count(`id:approve:${id}`)).toBe(1);
});

test("network confirmation names every full endpoint and excludes different or unresolved requests", async () => {
  const app = await start("Loop");
  await show(app, "itm_n3");
  expect(app.shows("id:approval:itm_n3 >> text:https api.example.test:9443")).toBe(true);
  await show(app, "itm_n4");
  expect(app.shows("id:approval:itm_n4 >> text:主机：api.example.test")).toBe(true);
  expect(app.shows("id:approval:itm_n4 >> text:协议：https")).toBe(true);
  expect(app.shows("id:approval:itm_n4 >> text:网络端点信息不完整，需逐项审批")).toBe(true);
  expect(app.shows("id:approve:itm_n4")).toBe(true);
  await show(app, "itm_n7");
  expect(app.shows("id:approval:itm_n7 >> text:socks5Udp api.example.test:443")).toBe(true);
  await show(app, "itm_n6");
  expect(app.shows("id:approval:itm_n6 >> text:主机：api.example.test、cdn.example.test")).toBe(true);
  expect(app.shows("id:approval:itm_n6 >> text:端口：443、9443")).toBe(true);
  expect(app.shows("id:approval:itm_n6 >> text:主机与端口对应关系不明确，需逐项审批")).toBe(true);
  expect(app.shows("id:approval:itm_n6 >> text:/example.test:/")).toBe(false);

  await app.press(allId("network", "https api.example.test:443"));
  await app.waitFor("id:approval-batch-confirm");
  expect(app.shows("id:approval-batch-confirm >> text:确认批准 2 项")).toBe(true);
  for (const id of ["itm_n1", "itm_n2"]) {
    expect(app.shows(`id:approval-batch-confirm-row:${id} >> text:https api.example.test:443`)).toBe(true);
    expect(app.shows(`id:approval-batch-confirm-row:${id} >> text:apr_${id} · bind_${id}`)).toBe(true);
  }
  for (const id of ["itm_n3", "itm_n4", "itm_n5", "itm_n6", "itm_n7"]) {
    expect(app.count(`id:approval-batch-confirm-row:${id}`)).toBe(0);
  }
  await app.press("id:approval-batch-cancel");
  expect(calls(app)).toEqual([]);
});

test("全部批准 opens a confirmation of every request, with its id and bind; only 确认批准 signs", async () => {
  const app = await start("Loop");
  await app.press(STATUS);
  await app.waitFor("id:approval-batch-confirm");
  for (const id of ["itm_c1", "itm_c2", "itm_c3"]) {
    expect(app.shows(`id:approval-batch-confirm-row:${id} >> text:git status`)).toBe(true);
    expect(app.shows(`id:approval-batch-confirm-row:${id} >> text:apr_${id} · bind_${id}`)).toBe(true);
  }
  expect(app.count("id:approval-batch-confirm-row:itm_c6")).toBe(0);
  expect(app.shows("id:approval-batch-confirm >> text:确认批准 3 项")).toBe(true);
  expect(app.shows("id:approval-batch-confirm >> text:取消")).toBe(true);
  expect(calls(app)).toEqual([]);
  // 取消 leaves everything as it was.
  await app.press("id:approval-batch-cancel");
  await app.waitFor("id:approval-batch-confirm", { state: "gone" });
  expect(calls(app)).toEqual([]);
  expect(app.shows("id:approval-batch >> text:3 个相同命令「git status」等你批准")).toBe(true);
  // The bar moved when the confirmation closed: its buttons wait out the press delay again.
  await app.wait(2000);
  await app.press(STATUS);
  await app.waitFor("id:approval-batch-confirm");
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval:itm_c3 >> text:你批准了");
  expect(calls(app)).toEqual(status("itm_c1", "itm_c2", "itm_c3"));
  // The decided requests are gone from the bar; the other rows and the requests that never joined stay.
  expect(app.count(STATUS)).toBe(0);
  expect(app.count("id:approval-batch-all:tool__README.md")).toBe(1);
  expect(waiting(app, "itm_c4")).toBe(1);
  expect(waiting(app, "itm_perm1")).toBe(1);
  expect(waiting(app, "itm_f2")).toBe(1);
  expect(calls(app).some((call) => /itm_(c4|c5|c6|s|perm|f2|f3|f5|n3|r3)/.test(call))).toBe(false);
});

test("what arrives while the confirmation is open is not approved with it and gets a row of its own", async () => {
  const app = await start("Loop");
  await app.press(STATUS);
  await app.waitFor("id:approval-batch-confirm");
  await app.press("id:probe-arrive");
  await app.press("id:probe-arrive");
  // The snapshot still lists three; the two that arrived wait in a row of their own.
  expect(app.shows("id:approval-batch-confirm >> text:确认批准 3 项")).toBe(true);
  expect(app.count("id:approval-batch-confirm-row:itm_late1")).toBe(0);
  await app.waitFor("id:approval-batch >> text:2 个相同命令「git status」等你批准");
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval:itm_c3 >> text:你批准了");
  expect(calls(app)).toEqual(status("itm_c1", "itm_c2", "itm_c3"));
  expect(app.shows("id:approval-batch >> text:2 个相同命令「git status」等你批准")).toBe(true);
  expect(waiting(app, "itm_late1")).toBe(1);
});

test("a request whose bind changed after it was shown is not signed, and the rest stop", async () => {
  const app = await start("Loop");
  await app.press(STATUS);
  await app.waitFor("id:approval-batch-confirm");
  await app.press("id:probe-rebind");
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval-batch-error");
  expect(app.texts()).toContain("未能批准「git status」（第 2 个，共 3 个）：请求已变化，其余 1 个未处理");
  expect(calls(app)).toEqual(status("itm_c1"));
});

test("the first failure stops the rest and says which request failed and why", async () => {
  const app = await start("Fail");
  await app.press(STATUS);
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval-batch-error");
  expect(app.texts()).toContain("未能批准「git status」（第 2 个，共 3 个）：请求已变化，其余 1 个未处理");
  expect(calls(app)).toEqual(status("itm_c1"));
  expect(app.shows("id:approval:itm_c1 >> text:你批准了")).toBe(true);
  expect(waiting(app, "itm_c2")).toBe(1);
  expect(waiting(app, "itm_c3")).toBe(1);
  await app.press("id:approval-batch-dismiss");
  await app.waitFor("id:approval-batch-error", { state: "gone" });
});

test("a request that ends declined is not counted as approved: it is named and the rest stop", async () => {
  const app = await start("Declined");
  await app.press(STATUS);
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval-batch-error");
  expect(app.texts()).toContain("未能批准「git status」（第 2 个，共 3 个）：已被拒绝，其余 1 个未处理");
  expect(calls(app)).toEqual(status("itm_c1", "itm_c2"));
  expect(app.shows("id:approval:itm_c2 >> text:策略拒绝了")).toBe(true);
  expect(waiting(app, "itm_c3")).toBe(1);
  expect(app.count("id:approval-batch-progress")).toBe(0);
});

test("确认批准 N 项 is off while the confirmation has only just opened: a press or key right after 全部批准 signs nothing", async () => {
  const app = await start("Loop");
  await app.press(STATUS);
  await app.waitFor("id:approval-batch-confirm");
  await expect(app.press("id:approval-batch-confirm-all")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.keyboard.press("enter");
  await app.keyboard.press("space");
  expect(calls(app)).toEqual([]);
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval:itm_c3 >> text:你批准了");
  expect(calls(app)).toEqual(status("itm_c1", "itm_c2", "itm_c3"));
});

test("查看 opens the first request's card and signs nothing", async () => {
  const app = await start("Loop");
  await app.press("id:approval-batch-view:command_git_status");
  await app.waitFor("id:approve:itm_c1");
  expect(calls(app)).toEqual([]);
  expect(app.count("id:approval-batch-confirm")).toBe(0);
  expect(waiting(app, "itm_c2")).toBe(1);
});

test("⇧⌘⏎ does nothing while no batch has the focus", async () => {
  const app = await start("Loop");
  await app.keyboard.press("mod+shift+enter");
  await app.wait(100);
  expect(app.count("id:approval-batch-confirm")).toBe(0);
  expect(calls(app)).toEqual([]);
});

test("⇧⌘⏎ opens the confirmation of the batch that has the focus and never signs", async () => {
  const app = await start("Loop");
  let opened = false;
  for (let tabs = 0; tabs < 160 && !opened; tabs++) {
    await app.keyboard.press("tab");
    await app.keyboard.press("mod+shift+enter");
    opened = app.count("id:approval-batch-confirm") > 0;
  }
  expect(opened).toBe(true);
  // The first row in the bar is the `git status` one: its pills are the first the focus reaches.
  expect(app.count("id:approval-batch-confirm-row:itm_c1")).toBe(1);
  await app.keyboard.press("mod+shift+enter");
  await app.wait(100);
  expect(calls(app)).toEqual([]);
  expect(app.count("id:approval-batch-confirm")).toBe(1);
});

test("⇧⌘⏎ leaves the key to a text field that has the focus", async () => {
  const app = await start("Loop");
  await app.type("id:composer", "x");
  await app.keyboard.press("mod+shift+enter");
  await app.wait(100);
  expect(app.count("id:approval-batch-confirm")).toBe(0);
  expect(calls(app)).toEqual([]);
  expect(app.shows("id:approval-batch >> text:3 个相同命令「git status」等你批准")).toBe(true);
});

test("the subtask tab beside the thread adds the same scope to its row, and each request keeps its own thread", async () => {
  const app = await start("Loop");
  await app.press("id:probe-open-berth");
  await app.waitUntil(() => waiting(app, "itm_b2") === 1);
  expect(app.shows("id:approval-batch >> text:4 个相同命令「git status」等你批准")).toBe(true);
  await app.wait(2000);
  await app.press(STATUS);
  await app.waitFor("id:approval-batch-confirm-row:itm_b1");
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval:itm_b1 >> text:你批准了");
  expect(calls(app)).toEqual(status("itm_c1", "itm_c2", "itm_c3", "itm_b1"));
  expect(waiting(app, "itm_b2")).toBe(1);
});

test("a double click or a second key press on 确认批准 cannot sign a request twice", async () => {
  const app = await start("Slow");
  await app.press(STATUS);
  await app.waitFor("id:approval-batch-confirm");
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  // In flight: a quiet progress, the buttons are off, and a second click, ⇧⌘⏎ or 取消 does nothing.
  await app.waitFor("id:approval-batch-progress");
  expect(app.enabled("id:approval-batch-confirm-all")).toBe(false);
  expect(app.enabled("id:approval-batch-cancel")).toBe(false);
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all").catch(() => {});
  await app.press("id:approval-batch-cancel").catch(() => {});
  await app.keyboard.press("mod+shift+enter");
  await app.wait(1500);
  await app.waitFor("id:approval:itm_c3 >> text:你批准了");
  expect(calls(app)).toEqual(status("itm_c1", "itm_c2", "itm_c3"));
  expect(app.count("id:approval-batch-confirm")).toBe(0);
  expect(app.count("id:approval-batch-error")).toBe(0);
});

test("a request decided from its card during the batch is skipped, named and not counted", async () => {
  const app = await start("Elsewhere");
  await app.press(STATUS);
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval-batch-error");
  // `itm_c1` and `itm_c3` were signed by the batch; `itm_c2` was approved from its card, so no second signature.
  expect(calls(app)).toEqual(status("itm_c1", "itm_c3"));
  expect(app.texts()).toContain("已跳过 1 项，未计入：「git status」已在别处批准");
  expect(app.shows("id:approval:itm_c2 >> text:你批准了")).toBe(true);
});

test("the confirmation shows a command longer than 60 characters in full", async () => {
  const app = await start("Loop");
  // The row's label cuts it for the bar; the confirmation never does.
  expect(LONG.length).toBeGreaterThan(60);
  await app.press(allId("command", LONG));
  await app.waitFor("id:approval-batch-confirm");
  expect(app.texts()).toContain(LONG);
  expect(app.shows("id:approval-batch-confirm-row:itm_l1 >> text:/--verbose/")).toBe(true);
  expect(app.shows("id:approval-batch-confirm-row:itm_l2 >> text:/--verbose/")).toBe(true);
  expect(app.count("id:approval-batch-expand:itm_l1")).toBe(0);
});

test("a command too long for three lines is cut with 展开, and the whole text is one press away", async () => {
  const app = await start("Loop");
  await app.press(allId("command", VERY_LONG));
  await app.waitFor("id:approval-batch-confirm");
  for (const id of ["itm_v1", "itm_v2"]) {
    expect(app.shows(`id:approval-batch-command:${id} >> text:/TAILMARK/`)).toBe(false);
    expect(app.shows(`id:approval-batch-expand:${id} >> text:展开完整命令`)).toBe(true);
  }
  await app.wait(2000);
  await expect(app.press("id:approval-batch-confirm-all")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.press("id:approval-batch-expand:itm_v1");
  expect(app.shows("id:approval-batch-command:itm_v1 >> text:/TAILMARK/")).toBe(true);
  expect(app.texts()).toContain(VERY_LONG);
  expect(app.shows("id:approval-batch-command:itm_v2 >> text:/TAILMARK/")).toBe(false);
  await app.press("id:approval-batch-expand:itm_v1");
  expect(app.shows("id:approval-batch-command:itm_v1 >> text:/TAILMARK/")).toBe(false);
  await app.press("id:approval-batch-expand:itm_v1");
  await app.wait(2000);
  await expect(app.press("id:approval-batch-confirm-all")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.press("id:approval-batch-expand:itm_v2");
  await app.wait(2000);
  await app.press("id:approval-batch-confirm-all");
  await app.waitFor("id:approval-batch-confirm", { state: "gone" });
});

test("every file change in the confirmation has its diff behind 查看改动, and another patch to the same file is not in it", async () => {
  const app = await start("Loop");
  await app.press(allId("file_change", "编辑 math.ts"));
  await app.waitFor("id:approval-batch-confirm");
  expect(app.count("id:approval-batch-confirm-row:itm_f1")).toBe(1);
  expect(app.count("id:approval-batch-confirm-row:itm_f4")).toBe(1);
  expect(app.count("id:approval-batch-confirm-row:itm_f6")).toBe(0);
  for (const id of ["itm_f1", "itm_f4"]) {
    expect(app.count(`id:approval-batch-diff:${id}`)).toBe(0);
    await app.press(`id:approval-batch-diff-toggle:${id}`);
    expect(app.count(`id:approval-batch-diff:${id}`)).toBe(1);
    expect(app.shows(`id:approval-batch-diff:${id} >> text:/math.ts/`)).toBe(true);
  }
});

test("#1022: 确认批准 stays off for a file change whose diff was never opened and shown", async () => {
  const app = await start("Loop");
  await app.press(allId("file_change", "编辑 math.ts"));
  await app.waitFor("id:approval-batch-confirm");
  await app.wait(300);
  // Nothing of the patch has been shown: the confirmation cannot sign it.
  expect(app.enabled("id:approval-batch-confirm-all")).toBe(false);
  await app.press("id:approval-batch-diff-toggle:itm_f1");
  await app.wait(200);
  expect(app.enabled("id:approval-batch-confirm-all")).toBe(false);
  await app.press("id:approval-batch-diff-toggle:itm_f4");
  for (let i = 0; i < 20 && !app.enabled("id:approval-batch-confirm-all"); i++) await app.wait(100);
  await app.wait(300);
  expect(app.enabled("id:approval-batch-confirm-all")).toBe(true);
});
