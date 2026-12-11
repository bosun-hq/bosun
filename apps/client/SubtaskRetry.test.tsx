// 重试 on an ended subtask (§8.8 "User retry") on the production shells over synthetic data (testing/SubtaskRetryApp.tsx): the control
// exists only for a valid offer on the current attempt of a writable thread whose writer advertises `taskUserRetry`, shows its count,
// waits with a reason while a result is queued, and leaves 重新打开 to an open breaker; nothing is signed before the confirmation,
// which names the machine, project, model, workspace, mode and text; one confirm signs one command; every refusal has its words.
// A card whose offer does not validate is kept as it is. Headless: `nsh test SubtaskRetry.test.tsx`. The pure rules are
// tests/client-subagents/subtask-retry.test.ts and tests/integration/client-task-commands.test.ts.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { taskRetryMessage, type TaskRetryFailureKind } from "./src/data/subtask-retry";

const start = async (params: Record<string, string> = {}, wait = "id:subtask:r_retry") => {
  const app = await open("./testing/SubtaskRetryApp.tsx", { platform: "macos", width: 1440, height: 3200, clock: {}, host: { params } });
  await app.waitFor("id:thread:t-pay");
  await app.press("id:thread:t-pay");
  await app.waitFor(wait);
  return app;
};

const calls = (app: App) => app.texts().find(text => /^(retry|reopen) /.test(text)) ?? "";
const dialog = "id:subtask-retry-dialog";

test("重试 with its count is drawn only for a valid offer of the current ended attempt; every card stays", async () => {
  const app = await start();
  expect(app.shows("id:task-retry:r_retry >> text:重试")).toBe(true);
  expect(app.shows("id:task-retry-count:r_retry")).toBe(true);
  expect(app.shows("id:subtask:r_retry >> text:已重试 1/3")).toBe(true);
  expect(app.shows("id:task-retry-count:r_default")).toBe(true);
  expect(app.shows("id:subtask:r_default >> text:已重试 0/3")).toBe(true);
  // A tampered text digest, a spent limit: no control, and the card is unchanged.
  for (const card of ["tampered", "limit"]) {
    expect(app.shows(`id:task-retry:r_${card}`)).toBe(false);
    expect(app.shows(`id:subtask-state:r_${card} >> text:失败`)).toBe(true);
  }
  // An open start breaker keeps 重新打开 and has no 重试.
  expect(app.shows("id:task-reopen:r_tripped")).toBe(true);
  expect(app.shows("id:task-retry:r_tripped")).toBe(false);
  // A done card has none.
  expect(app.shows("id:task-retry:r_again")).toBe(false);
});

test("an older card keeps its details but cannot retry when a newer attempt exists", async () => {
  const app = await start({ newer: "1" }, "id:subtask:r_successor");
  expect(app.shows("id:subtask:r_retry")).toBe(true);
  expect(app.shows("id:task-retry:r_retry")).toBe(false);
});

test("a result still queued for the agent holds the control, with one line that says why", async () => {
  const app = await start();
  expect(app.enabled("id:task-retry:r_queued")).toBe(false);
  expect(app.shows("id:task-retry-wait:r_queued")).toBe(true);
  expect(app.texts().join("\n")).toContain("结果还在线程队列里");
});

const hidden: [string, Record<string, string>][] = [
  ["a writer that does not advertise taskUserRetry", { cap: "none" }],
  ["a source without the retry port", { port: "0" }],
  ["a read-only source", { readonly: "1" }],
];

for (const [name, params] of hidden) test(`no control: ${name}`, async () => {
  const app = await start(params);
  expect(app.shows("id:task-retry:r_retry")).toBe(false);
  expect(app.shows("id:subtask-state:r_retry >> text:失败")).toBe(true);
});

test("a press opens the confirmation and signs nothing; 取消 and Escape close it without sending", async () => {
  const app = await start();
  await app.press("id:task-retry:r_retry");
  await app.waitFor(dialog);
  expect(calls(app)).toBe("");
  await app.press("id:subtask-retry-cancel");
  await app.waitFor(dialog, { state: "gone" });
  await app.press("id:task-retry:r_retry");
  await app.waitFor(dialog);
  await app.keyboard.press("escape");
  await app.waitFor(dialog, { state: "gone" });
  expect(calls(app)).toBe("");
});

test("the confirm press does nothing while an input method is composing", async () => {
  const app = await start();
  await app.press("id:task-retry:r_retry");
  await app.waitFor(dialog);
  await app.compose("id:composer", "chong");
  await app.press("id:subtask-retry-confirm");
  expect(calls(app)).toBe("");
  expect(app.shows(dialog)).toBe(true);
  await app.compose("id:composer", "");
  await app.press("id:subtask-retry-confirm");
  await app.waitFor("text:/^retry t-pay tsk_retry tsk_retry.a1 /");
});

test("the confirmation names where, what and how, from the offer, and never an id", async () => {
  const app = await start();
  await app.press("id:task-retry:r_retry");
  await app.waitFor(dialog);
  const text = app.texts().join("\n");
  for (const needle of ["重试这个子任务？", "Codex", "pay-core", "gpt-5.4", "与上一次尝试指定的相同", "共享工作区", "「自动编辑」",
    "新的子线程", "第 2 次重试", "已用 1/3", "不会退回", "父线程可以接收时", "已经运行了 2 个回合", "可能是重复的",
    "Synthetic: run the payment checks and report failures."]) {
    expect(text).toContain(needle);
  }
  expect(app.shows("id:subtask-retry-expand")).toBe(false);
  for (const line of app.texts().filter(t => !/^(retry|reopen) /.test(t))) expect(line).not.toMatch(/tsk_|thr_|prj_/);
});

test("a default model says it is the runtime's current default and may differ; a long text expands", async () => {
  const app = await start({}, "id:task-retry:r_default");
  await app.press("id:task-retry:r_default");
  await app.waitFor(dialog);
  expect(app.shows("text:/当前的默认模型.*可能与上一次实际使用的模型不同/")).toBe(true);
  expect(app.texts().join("\n")).not.toContain("Synthetic step 30");
  await app.press("id:subtask-retry-expand");
  expect(app.texts().join("\n")).toContain("Synthetic step 30");
});

test("a worktree retry says where it starts and what would keep it from starting, with the whole ID on expand", async () => {
  const app = await start({ worktree: "1" }, "id:task-retry:r_tree");
  await app.press("id:task-retry:r_tree");
  await app.waitFor(dialog);
  const text = app.texts().join("\n");
  for (const needle of ["启动前会检查它位于 ID 为 89abcdef0123 的对象所指的提交", "这次重试的次数仍会计入", "索引里有被标记为隐藏的文件",
    "这些检查是依次进行的", "上一次尝试的工作树里还有改动", "上一次尝试在那台机器上无法使用这个 ID 或项目。"]) {
    expect(text).toContain(needle);
  }
  expect(text).not.toContain("89abcdef0123456789abcdef0123456789abcdef");
  expect(app.shows("id:subtask-retry-base")).toBe(false);
  await app.press("id:subtask-retry-base-expand");
  expect(app.shows("id:subtask-retry-base >> text:89abcdef0123456789abcdef0123456789abcdef")).toBe(true);
  await app.press("id:subtask-retry-confirm");
  await app.waitFor("text:/^retry t-pay tsk_tree tsk_tree.a1 [A-Za-z0-9_-]{43} auto_edit$/");
});

test("one confirm signs one retry of the exact attempt with the offer's digest and mode, and holds the control", async () => {
  const app = await start({ delay: "400" });
  await app.press("id:task-retry:r_retry");
  await app.waitFor(dialog);
  await app.press("id:subtask-retry-confirm");
  await app.waitFor(dialog, { state: "gone" });
  await app.waitFor("text:/^retry t-pay tsk_retry tsk_retry.a1 [A-Za-z0-9_-]{43} auto_edit$/");
  expect(app.shows("id:task-retry:r_retry >> text:正在重试…")).toBe(true);
  expect(app.enabled("id:task-retry:r_retry")).toBe(false);
  // The answer is not the record: the card still says 失败.
  await app.wait(500);
  expect(app.shows("id:subtask-state:r_retry >> text:失败")).toBe(true);
  expect(calls(app).split("|")).toHaveLength(1);
});

const answers: TaskRetryFailureKind[] = [
  "retry_limit", "queue_full", "read_only", "child_spawn_denied", "unknown_target", "policy_rejected", "runtime_unavailable",
  "unknown_project", "breaker_open", "busy", "unknown", "internal_error", "changed",
];

for (const kind of answers) test(`a ${kind} answer says why in its own words`, async () => {
  const app = await start({ retry: kind });
  await app.press("id:task-retry:r_retry");
  await app.waitFor(dialog);
  await app.press("id:subtask-retry-confirm");
  await app.waitFor("id:task-retry-error:r_retry");
  expect(app.texts()).toContain(taskRetryMessage(kind));
  for (const text of app.texts().filter(t => !/^(retry|reopen) /.test(t))) expect(text).not.toMatch(/bind_mismatch|retry_limit|tsk_/);
});

test("a changed action does not offer to send the same one again; an uncertain answer gives the control back", async () => {
  const changed = await start({ retry: "changed" });
  await changed.press("id:task-retry:r_retry");
  await changed.waitFor(dialog);
  await changed.press("id:subtask-retry-confirm");
  await changed.waitFor("id:task-retry-error:r_retry");
  expect(changed.shows("id:task-retry:r_retry")).toBe(false);

  const unknown = await start({ retry: "unknown" });
  await unknown.press("id:task-retry:r_retry");
  await unknown.waitFor(dialog);
  await unknown.press("id:subtask-retry-confirm");
  await unknown.waitFor("id:task-retry-error:r_retry");
  expect(unknown.enabled("id:task-retry:r_retry")).toBe(true);
});

test("the confirmation says so and sends nothing once the connection drops under it", async () => {
  const app = await start();
  await app.press("id:task-retry:r_retry");
  await app.waitFor(dialog);
  await app.press("id:go-offline");
  await app.waitFor("id:subtask-retry-changed");
  expect(app.shows("id:subtask-retry-confirm")).toBe(false);
  expect(calls(app)).toBe("");
});

test("the 任务 view's row offers the same control and the same confirmation", async () => {
  const app = await open("./testing/SubtaskRetryApp.tsx", { platform: "macos", width: 1440, height: 2400, clock: {}, host: { params: {} } });
  await app.waitFor("id:nav-tasks");
  await app.press("id:nav-tasks");
  await app.waitFor("id:task-board");
  await app.waitFor("id:task-row:t-pay:tsk_retry >> id:task-retry:r_retry");
  expect(app.shows("id:task-row:t-pay:tsk_retry >> id:task-retry-count:r_retry")).toBe(true);
  expect(app.shows("id:task-row:t-pay:tsk_retry >> text:已重试 1/3")).toBe(true);
  expect(app.shows("id:task-row:t-pay:tsk_tampered >> id:task-retry:r_tampered")).toBe(false);
  await app.press("id:task-row:t-pay:tsk_retry >> id:task-retry:r_retry");
  await app.waitFor(dialog);
  await app.press("id:subtask-retry-confirm");
  await app.waitFor("text:/^retry t-pay tsk_retry tsk_retry.a1 /");
});

test("on the phone the card offers 重试 and asks in a sheet before signing", async () => {
  const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
  const app = await open("./testing/SubtaskRetryApp.tsx", { ...phone, host: { params: { phone: "1" } } });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:task-retry:r_retry");
  expect(app.shows("id:task-retry-count:r_retry")).toBe(true);
  expect(app.shows("id:subtask:r_retry >> text:已重试 1/3")).toBe(true);
  expect(app.shows("id:task-retry:r_tampered")).toBe(false);
  await app.press("id:task-retry:r_retry");
  await app.waitFor("id:subtask-retry-sheet");
  expect(calls(app)).toBe("");
  expect(app.shows("id:subtask-retry-sheet >> text:/父线程可以接收时/")).toBe(true);
  await app.press("id:subtask-retry-cancel");
  await app.waitFor("id:subtask-retry-sheet", { state: "gone" });
  expect(calls(app)).toBe("");
  await app.press("id:task-retry:r_retry");
  await app.waitFor("id:subtask-retry-sheet");
  await app.press("id:subtask-retry-confirm");
  await app.waitFor("text:/^retry t-pay tsk_retry tsk_retry.a1 /");
});

test("on the phone a worktree retry expands the full base ID before signing", async () => {
  const phone = { platform: "ios", width: 390, height: 1400, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
  const app = await open("./testing/SubtaskRetryApp.tsx", { ...phone, host: { params: { phone: "1", worktree: "1" } } });
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-pay");
  await app.waitFor("id:task-retry:r_tree");
  await app.press("id:task-retry:r_tree");
  await app.waitFor("id:subtask-retry-sheet");
  const text = app.texts().join("\n");
  expect(text).toContain("启动前会检查它位于 ID 为 89abcdef0123 的对象所指的提交");
  expect(text).toContain("上一次尝试的工作树里还有改动");
  expect(text).not.toContain("89abcdef0123456789abcdef0123456789abcdef");
  expect(app.shows("id:subtask-retry-base")).toBe(false);
  await app.press("id:subtask-retry-base-expand");
  expect(app.shows("id:subtask-retry-base >> text:89abcdef0123456789abcdef0123456789abcdef")).toBe(true);
  await app.press("id:subtask-retry-confirm");
  await app.waitFor("text:/^retry t-pay tsk_tree tsk_tree.a1 [A-Za-z0-9_-]{43} auto_edit$/");
});
