// Settings → 项目与工作区 → 临时目录 (#586, protocol §5.2.2), on a scripted scratch source (testing/ScratchSettingsApp.tsx):
//   nsh test ScratchSettings.test.tsx
// The pure rules (sizes, states, deadlines, outcome mapping) are in tests/client-scratch, which CI's `bun test` runs.
import { expect, open, test } from "nsh/test";

const launch = (params: Record<string, string> = {}) =>
  open("./testing/ScratchSettingsApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params } });
const count = (log: string, prefix: string) => log.split(";").filter(entry => entry.startsWith(prefix)).length;
const log = (app: Awaited<ReturnType<typeof launch>>) => app.texts().find(text => text.startsWith("list:") || text.startsWith("remove:")) ?? "";

test("lists each directory with the thread's own title, a size, and the state", async () => {
  const app = await launch();
  await app.waitFor("id:scratch-row:t-pay");
  expect(app.texts()).toContain("临时目录");
  expect(app.shows("id:scratch-row:t-pay >> text:支付回调偶发 500")).toBe(true);
  expect(app.shows("id:scratch-row:t-berth >> text:重构 berth worker 运行时")).toBe(true);
  // A thread this client has no title for gets a neutral name, never its id.
  expect(app.shows("id:scratch-row:thr_unsynced >> text:新线程")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("thr_unsynced");
  expect(app.shows("id:scratch-row:t-pay >> text:12 MB")).toBe(true);
  // The 1 GiB limit is a lower bound, an unverifiable size a dash.
  expect(app.shows("id:scratch-row:t-berth >> text:≥ 1 GB")).toBe(true);
  expect(app.shows("label:至少 1 GB")).toBe(true);
  expect(app.shows("id:scratch-row:thr_unsynced >> text:—")).toBe(true);
  // An idle directory says nothing; only a state that needs attention is named.
  expect(app.texts()).not.toContain("空闲");
  expect(app.shows("id:scratch-row:t-release >> text:忙碌")).toBe(true);
  expect(app.shows("id:scratch-row:thr_unsynced >> text:移除中")).toBe(true);
  expect(app.shows("id:scratch-empty")).toBe(false);
});

test("removal is in the row menu, asks first and signs nothing until confirmed", async () => {
  const app = await launch();
  await app.waitFor("id:scratch-row:t-pay");
  expect(app.shows("text:移除文件")).toBe(false);
  await app.press("id:scratch-menu:t-pay");
  await app.press("id:scratch-remove:t-pay");
  await app.waitFor("id:scratch-remove-dialog");
  const dialog = app.texts().join("\n");
  expect(dialog).toContain("永久移除“支付回调偶发 500”的临时目录？");
  expect(dialog).toContain("这会永久删除 Mac mini 上该线程临时目录里的所有文件，无法恢复");
  expect(dialog).toContain("线程和聊天记录会保留，但不能再向它派新任务");
  expect(count(log(app), "remove:")).toBe(0);
  await app.press("id:scratch-remove-cancel");
  await app.waitFor("id:scratch-remove-dialog", { state: "gone", timeout: 250 });
  expect(app.shows("id:scratch-remove-dialog")).toBe(false);
  expect(count(log(app), "remove:")).toBe(0);
  expect(app.shows("id:scratch-row:t-pay")).toBe(true);
});

test("confirming signs one removal, then the list is read again and the row is gone", async () => {
  const app = await launch();
  await app.waitFor("id:scratch-row:t-pay");
  await app.press("id:scratch-menu:t-pay");
  await app.press("id:scratch-remove:t-pay");
  await app.press("id:scratch-remove-confirm");
  await app.waitFor("id:scratch-row:t-pay", { state: "gone" });
  expect(app.shows("id:scratch-remove-dialog")).toBe(false);
  const entries = log(app);
  expect(count(entries, "remove:")).toBe(1);
  expect(entries).toContain("remove:mac-mini:t-pay;");
  expect(count(entries, "list:")).toBe(2);
  expect(app.shows("id:scratch-row:t-berth")).toBe(true);
});

test("a busy directory cannot be removed and says why in its menu", async () => {
  const app = await launch();
  await app.waitFor("id:scratch-row:t-release");
  await app.press("id:scratch-menu:t-release");
  expect(app.shows("id:scratch-remove:t-release >> text:有任务在使用，暂不能移除")).toBe(true);
  // A press on a disabled entry is refused by the host, so no dialog can open for it.
  expect(app.enabled("id:scratch-remove:t-release")).toBe(false);
  expect(app.shows("id:scratch-remove-dialog")).toBe(false);
});

test("a directory that is already being removed can be resumed with a new signed removal", async () => {
  const app = await launch();
  await app.waitFor("id:scratch-row:thr_unsynced");
  await app.press("id:scratch-menu:thr_unsynced");
  expect(app.shows("id:scratch-remove:thr_unsynced >> text:继续移除…")).toBe(true);
  expect(app.enabled("id:scratch-remove:thr_unsynced")).toBe(true);
});

test("an uncertain removal says so and a retry signs a second, separate command", async () => {
  const app = await launch({ outcomes: "unknown,removed" });
  await app.waitFor("id:scratch-row:t-pay");
  await app.press("id:scratch-menu:t-pay");
  await app.press("id:scratch-remove:t-pay");
  await app.press("id:scratch-remove-confirm");
  await app.waitFor("id:scratch-remove-error");
  expect(app.texts().includes("不确定文件是否已经移除。重试会用一条新的签名命令。")).toBe(true);
  expect(app.shows("id:scratch-remove-dialog")).toBe(true);
  expect(app.shows("id:scratch-remove-confirm >> text:重试移除")).toBe(true);
  expect(count(log(app), "remove:")).toBe(1);
  await app.press("id:scratch-remove-confirm");
  await app.waitFor("id:scratch-remove-dialog", { state: "gone" });
  expect(count(log(app), "remove:")).toBe(2);
  expect(app.shows("id:scratch-row:t-pay")).toBe(false);
});

test("each refusal is told in its own words and keeps the dialog", async () => {
  for (const [outcome, text] of [
    ["busy", "这个目录正被任务使用，命令没有执行。"],
    ["expired", "确认已过期，命令没有执行。"],
    ["notsent", "命令没有发出。"],
    ["invalid", "机器拒绝了这个命令，命令没有执行。两台设备的时钟相差超过一分钟时也会这样。"],
    ["paused", "设备列表出现分叉，签名命令已暂停，命令没有发出。"],
  ] as const) {
    const app = await launch({ outcomes: outcome });
    await app.waitFor("id:scratch-row:t-pay");
    await app.press("id:scratch-menu:t-pay");
    await app.press("id:scratch-remove:t-pay");
    await app.press("id:scratch-remove-confirm");
    await app.waitFor("id:scratch-remove-error");
    expect(app.texts().includes(text)).toBe(true);
    // A frozen device list needs recovery, not a retry; every other refusal can be tried again with a new command.
    expect(app.shows("id:scratch-remove-confirm")).toBe(outcome !== "paused");
    // Nothing was removed: the row stays.
    await app.press("id:scratch-remove-cancel");
    expect(app.shows("id:scratch-row:t-pay")).toBe(true);
  }
});

test("a reply the client cannot read, after the command was signed, is uncertain and never says nothing happened", async () => {
  const app = await launch({ outcomes: "garbled" });
  await app.waitFor("id:scratch-row:t-pay");
  await app.press("id:scratch-menu:t-pay");
  await app.press("id:scratch-remove:t-pay");
  await app.press("id:scratch-remove-confirm");
  await app.waitFor("id:scratch-remove-error");
  expect(app.texts().includes("不确定文件是否已经移除。重试会用一条新的签名命令。")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("没有执行");
});

test("choosing another machine never shows the first machine's rows under it", async () => {
  const app = await launch({ slow: "studio" });
  await app.waitFor("id:scratch-row:t-pay");
  await app.press("id:scratch-machine:studio");
  // The page is not remounted: the old rows must be gone while the new machine is still being read.
  await app.waitFor("id:scratch-loading");
  expect(app.shows("id:scratch-row:t-pay")).toBe(false);
  expect(app.shows("id:scratch-row:t-berth")).toBe(false);
  await app.waitFor("id:scratch-row:thr_studio");
  expect(app.shows("id:scratch-row:t-pay")).toBe(false);
  await app.press("id:scratch-machine:mac-mini");
  await app.waitFor("id:scratch-row:t-pay");
  expect(app.shows("id:scratch-row:thr_studio")).toBe(false);
});

test("a writer that does not support removal offers no retry", async () => {
  const app = await launch({ outcomes: "unsupported" });
  await app.waitFor("id:scratch-row:t-pay");
  await app.press("id:scratch-menu:t-pay");
  await app.press("id:scratch-remove:t-pay");
  await app.press("id:scratch-remove-confirm");
  await app.waitFor("text:这台机器不支持移除临时目录。");
  expect(app.shows("id:scratch-remove-confirm")).toBe(false);
  expect(app.shows("id:scratch-remove-cancel >> text:关闭")).toBe(true);
});

test("a removal in flight blocks a second press and cannot be dismissed", async () => {
  const app = await launch({ delay: "1500" });
  await app.waitFor("id:scratch-row:t-pay");
  await app.press("id:scratch-menu:t-pay");
  await app.press("id:scratch-remove:t-pay");
  await app.press("id:scratch-remove-confirm");
  await app.press("id:scratch-remove-confirm");
  expect(app.shows("id:scratch-remove-confirm >> text:正在移除…")).toBe(true);
  expect(app.enabled("id:scratch-remove-cancel")).toBe(false);
  await app.waitFor("id:scratch-remove-dialog", { state: "gone", timeout: 8000 });
  expect(count(log(app), "remove:")).toBe(1);
});

test("a machine that reports a removal in progress is asked again until it is done", async () => {
  const app = await launch({ settle: "2" });
  await app.waitFor("id:scratch-row:thr_unsynced >> text:移除中");
  await app.waitFor("id:scratch-row:thr_unsynced", { state: "gone", timeout: 10_000 });
  expect(count(log(app), "list:")).toBeGreaterThanOrEqual(2);
  expect(app.shows("id:scratch-row:t-pay")).toBe(true);
});

test("a re-read leaves an open row menu where it is", async () => {
  const app = await launch({ settle: "2" });
  await app.waitFor("id:scratch-row:t-pay");
  await app.press("id:scratch-menu:t-pay");
  await app.waitFor("id:scratch-remove:t-pay");
  await app.waitFor("id:scratch-row:thr_unsynced", { state: "gone", timeout: 10_000 });
  expect(app.shows("id:scratch-remove:t-pay")).toBe(true);
  await app.press("id:scratch-remove:t-pay");
  await app.waitFor("id:scratch-remove-dialog");
});

test("an empty list says so", async () => {
  const app = await launch({ empty: "1" });
  await app.waitFor("id:scratch-empty");
  expect(app.texts().includes("没有临时目录")).toBe(true);
  expect(app.shows("id:scratch-row:t-pay")).toBe(false);
});

test("a failed read says so and can be retried", async () => {
  const app = await launch({ listFail: "1" });
  await app.waitFor("id:scratch-error");
  expect(app.shows("id:scratch-empty")).toBe(false);
  expect(app.shows("id:scratch-retry")).toBe(true);
  await app.press("id:scratch-retry");
  await app.waitFor("id:scratch-error");
  expect(count(log(app), "list:")).toBe(2);
});

test("the section is not drawn for a machine without the capability or a client that cannot sign", async () => {
  const plain = await launch({ machine: "dev-vm" });
  await plain.waitFor("id:settings-projects-page");
  await plain.wait(300);
  expect(plain.shows("text:临时目录")).toBe(false);
  expect(count(log(plain), "list:")).toBe(0);
  const unsigned = await launch({ ops: "none" });
  await unsigned.waitFor("id:settings-projects-page");
  await unsigned.wait(300);
  expect(unsigned.shows("text:临时目录")).toBe(false);
  expect(unsigned.shows("id:scratch-row:t-pay")).toBe(false);
});

test("an offline machine is not asked and nothing is offered", async () => {
  const app = await launch({ machine: "macbook" });
  await app.waitFor("id:scratch-offline");
  await app.wait(300);
  expect(app.shows("id:scratch-row:t-pay")).toBe(false);
  expect(count(log(app), "list:")).toBe(0);
});
