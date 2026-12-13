// The iPhone thread composer (Mobile-Composer) through the PRODUCTION host composition: `Desktop` on the iOS platform mounts `MobileShell`, which mounts
// `ThreadScreen` and its `MobileComposer`; only the data source is the fake one, given the ports a signed source has (thread settings, runtime
// switch) and a machine inventory (testing/ThreadComposerApp.tsx). Headless on the iOS platform: `nsh test MobileComposer.test.tsx`.
// The rules themselves (what is offered, refused, confirmed) are tests/client-mobile-composer/*.test.ts, which CI runs at the root.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { touchTargets, undersized } from "./testing/touch";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
/** The Codex thread on dev-vm (idle, nothing waiting): its settings can change and its runtime can be switched. */
const start = async (params: Record<string, string> = {}, thread = "t-sync", size: { width?: number; height?: number } = {}): Promise<App> => {
  const app = await open("./testing/ThreadComposerApp.tsx", { ...phone, ...size, host: { params } });
  await app.waitFor("id:thread-search");
  await app.press(`id:thread:${thread}`);
  await app.waitFor("id:composer");
  return app;
};
const text = (app: App) => app.texts().join("\n");
/** What reached the source's ports, in order: `settings:{...}` and `switch:{...}`. */
const calls = (app: App, kind: "settings" | "switch") => text(app).split("\n").filter((line) => line.startsWith(`${kind}:`)).map((line) => JSON.parse(line.slice(kind.length + 1)));
const slider = (label: string) => `id:model-effort-slider >> label:思考强度：${label}`;
const openSheet = async (app: App) => {
  await app.type("id:composer", "x");
  await app.press("id:model");
  await app.waitFor("id:model-level-one");
};

test("the production host mounts the phone shell and its composer: one row, the agent's mark, the dimmed send arrow", async () => {
  const app = await start();
  expect(app.shows("id:mobile-shell")).toBe(true);
  expect(app.shows("id:mobile-composer")).toBe(true);
  for (const id of ["attach", "composer", "model", "send"]) expect(app.shows(`id:${id}`)).toBe(true);
  expect(app.enabled("id:send")).toBe(false);
  expect(app.shows("id:interrupt")).toBe(false);
  // Collapsed: the model is its mark alone (named for a screen reader), no permission button, no model name on the bar.
  expect(app.shows("label:模型：GPT-6.2 Sol 高")).toBe(true);
  expect(app.shows("id:mode")).toBe(false);
  expect(text(app)).not.toContain("GPT-6.2 Sol 高");
});

test("focusing the field expands the bar: the text above, the model with its effort, the permission mode and send below", async () => {
  const app = await start();
  await app.type("id:composer", "再加一个测试，重置时间为空的情况也要覆盖");
  expect(text(app)).toContain("GPT-6.2 Sol 高");
  expect(app.shows("label:/^权限模式：/")).toBe(true);
  for (const id of ["attach", "model", "mode", "send"]) expect(app.shows(`id:${id}`)).toBe(true);
  expect(app.enabled("id:send")).toBe(true);
  expect(app.value("id:composer")).toBe("再加一个测试，重置时间为空的情况也要覆盖");
});

test("the draft, and an input method's marked text, survive the bar changing shape; leaving the page and coming back restores the draft collapsed", async () => {
  const app = await start();
  // Composing opens the keyboard (the bar expands) while the marked text is in the field; the controls around it move, the field does not.
  await app.compose("id:composer", "ni hao");
  expect(app.shows("id:mode")).toBe(true);
  await app.type("id:composer", "再确认一下签名");
  expect(app.value("id:composer")).toContain("再确认一下签名");
  const draft = app.value("id:composer");
  await app.press("id:mobile-back");
  await app.waitFor("id:thread-search");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:composer");
  // Back on the page the keyboard is down: one row again, the draft where it was.
  expect(app.shows("id:mode")).toBe(false);
  expect(app.value("id:composer")).toBe(draft);
  expect(app.enabled("id:send")).toBe(true);
});

test("a hardware keyboard: ⌘↵ sends as a tap does", async () => {
  const app = await start({ tokens: "6" });
  await app.type("id:composer", "先看日志");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:interrupt");
  expect(app.value("id:composer") ?? "").toBe("");
});

test("the model button opens one sheet: the current model and runtime, the effort and fast output with a single list", async () => {
  const app = await start();
  await openSheet(app);
  const body = text(app);
  for (const s of ["GPT-6.2 Sol", "Codex", "思考强度", "快速输出", "更快，额度消耗更多"]) expect(body).toContain(s);
  expect(app.shows("id:model-done")).toBe(true);
  expect(app.shows("id:model-fast")).toBe(true);
  expect(app.shows("id:model-list")).toBe(true);
  // The sheet has a name for a screen reader and closes with the escape.
  expect(app.shows("label:模型")).toBe(true);
  await app.back();
  await app.waitFor("id:model-sheet", { state: "gone" });
});

test("the effort slider has exactly one stop per effort the catalog lists, in its order", async () => {
  const app = await start();
  await openSheet(app);
  for (const id of ["low", "medium", "high", "xhigh"]) expect(app.shows(`id:model-effort-stop:${id}`)).toBe(true);
  const one = await start({ efforts: "one" });
  await openSheet(one);
  expect(one.shows("id:model-effort-slider")).toBe(false);
  expect(one.shows("id:model-effort-value")).toBe(true);
  expect(one.texts()).toContain("中");
});

test("dragging the slider shows the effort under the finger and changes nothing until the finger lifts; the release commits once", async () => {
  const app = await start();
  await openSheet(app);
  await app.dragAndHold(slider("高"), { x: -300 });
  // The effort under the finger shows at once (the signal that the drag registered); nothing has been committed while it is held.
  await app.waitUntil(() => app.texts().includes("低"));
  expect(calls(app, "settings")).toEqual([]);
  await app.drop();
  await app.waitUntil(() => calls(app, "settings").length === 1);
  expect(calls(app, "settings")).toEqual([{ model: "GPT-5", effort: "low" }]);
  // A second drag from the other end commits a second time, once.
  await app.dragAndHold(slider("低"), { x: 300 });
  await app.waitUntil(() => app.texts().includes("极高"));
  expect(calls(app, "settings").length).toBe(1);
  await app.drop();
  await app.waitUntil(() => calls(app, "settings").length === 2);
  expect(calls(app, "settings")[1]).toEqual({ model: "GPT-5", effort: "xhigh" });
});

test("a change the writer holds for the next turn: the button says 下一轮 while a run is active, the sheet shows it and says the running turn keeps its settings", async () => {
  const app = await start({ next: "1", tokens: "6" });
  // Idle: the acknowledged next-turn effort is simply what the thread has; nothing says 下一轮.
  expect(text(app)).not.toContain("下一轮");
  await app.type("id:composer", "再跑一遍");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  expect(app.shows("label:模型：下一轮 GPT-6.2 Sol 低")).toBe(true);
  await app.press("id:model");
  await app.waitFor("id:model-level-one");
  expect(app.shows(slider("低"))).toBe(true);
  expect(app.shows("id:model-footnote")).toBe(true);
  expect(app.texts()).toContain("从下一条消息开始用，正在跑的这一轮不变");
});

test("no runtime switch is offered while a run is active: the list has only the current runtime", async () => {
  const app = await start({ tokens: "6" });
  await app.type("id:composer", "再跑一遍");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  await app.press("id:model");
  await app.waitFor("id:model-list");
  expect(app.shows("id:model-group:Codex")).toBe(true);
  expect(app.shows("id:model-group:Claude")).toBe(false);
  // It says why, in one line (the same sentence the desktop's picker shows).
  expect(app.texts()).toContain("这一轮结束后才能换 agent。");
});

test("the one gate removes 换 agent from the phone: the list has only the current runtime and no reason is given", async () => {
  const app = await start({ gate: "off" });
  await openSheet(app);
  await app.waitFor("id:model-list");
  expect(app.shows("id:model-group:Codex")).toBe(true);
  expect(app.shows("id:model-group:Claude")).toBe(false);
  expect(app.shows("id:model-switch-reason")).toBe(false);
});

test("the slider is the screen reader's adjustable, named with the effort it is on", async () => {
  const app = await start();
  await openSheet(app);
  expect(app.shows(slider("高"))).toBe(true);
  await app.dragAndHold(slider("高"), { x: 300 });
  await app.drop();
  await app.waitUntil(() => app.shows(slider("极高")));
});

test("a model with one effort has no slider, one with none has no row, one without fast output has no switch, and with neither there is no card", async () => {
  const none = await start({ efforts: "none" });
  await openSheet(none);
  expect(none.shows("id:model-effort-slider")).toBe(false);
  expect(text(none)).not.toContain("思考强度");
  expect(none.shows("id:model-fast")).toBe(true);
  const noFast = await start({ fast: "0" });
  await openSheet(noFast);
  expect(noFast.shows("id:model-effort-slider")).toBe(true);
  expect(noFast.shows("id:model-fast")).toBe(false);
  // The Claude model lists no fast output: with no efforts either, the card is not drawn at all.
  const neither = await start({ efforts: "none" }, "t-pay");
  await openSheet(neither);
  expect(neither.shows("id:model-settings")).toBe(false);
  expect(neither.shows("id:model-list")).toBe(true);
});

test("fast output is a switch that changes only that", async () => {
  const app = await start();
  await openSheet(app);
  await app.press("id:model-fast");
  await app.waitUntil(() => calls(app, "settings").length === 1);
  expect(calls(app, "settings")[0]).toEqual({ fast: true });
});

test("one sheet opens the current catalog and changes tabs without sending", async () => {
  const app = await start();
  await openSheet(app);
  await app.waitFor("id:model-list");
  for (const value of ["选择模型", "Codex", "Claude", "GPT-6.2 Sol", "GPT-6.2 Astra", "GPT-6 Luna"]) expect(text(app)).toContain(value);
  expect(app.shows("id:model-option:GPT-5")).toBe(true);
  expect(app.shows("id:model-option:Opus")).toBe(false);
  await app.press("id:model-runtime:Claude Code");
  for (const value of ["Opus 5.5", "Sonnet 5.5", "Fable 5.2", "Haiku 5.5"]) expect(text(app)).toContain(value);
  expect(app.shows("id:model-option:GPT-5")).toBe(false);
  expect(calls(app, "switch")).toEqual([]);
  await app.press("id:model-runtime:Codex");
  await app.waitFor("id:model-option:GPT-5");
  await app.press("id:model-done");
  await app.waitFor("id:model-sheet", { state: "gone" });
});

test("choosing a model of the same runtime applies it to the next message without leaving the sheet", async () => {
  const app = await start();
  await openSheet(app);
  await app.press("id:model-option:astra");
  await app.waitFor("id:model-level-one");
  expect(calls(app, "settings")).toEqual([{ model: "astra", effort: "high", fast: false }]);
  expect(text(app)).toContain("GPT-6.2 Astra");
  expect(calls(app, "switch")).toEqual([]);
});

test("a long catalog scrolls inside the list with the selected row revealed", async () => {
  const app = await start({ models: "long" }, "t-pay");
  await openSheet(app);
  await app.waitFor("id:model-list");
  // 25 models, the thread's own last: it is the selected one and is reachable without scrolling by hand.
  expect(app.shows("id:model-list")).toBe(true);
  expect(app.shows("id:model-option:Opus")).toBe(true);
  expect(app.texts()).toContain("Opus 5.5");
});

test("a failed probe hides stale models and keeps an explicit retry for the unavailable Codex selection", async () => {
  const app = await start({ down: "dsh" });
  await openSheet(app);
  expect(app.shows("id:model-runtime:DSH")).toBe(false);
  expect(app.shows("id:model-option:dsh-1")).toBe(false);
  const missing = await start({ down: "codex" });
  expect(missing.shows("id:model >> text:Codex · 重新检测")).toBe(true);
  await openSheet(missing);
  expect(text(missing)).toContain("Codex 登录状态暂时无法确认");
  expect(missing.shows("id:model-runtime:Codex")).toBe(false);
  expect(missing.shows("id:model-option:GPT-5")).toBe(false);
  expect(missing.shows("id:model-option:Opus")).toBe(true);
  expect(calls(missing, "switch")).toEqual([]);
});

test("without any available runtime the composer leads to the thread's machine", async () => {
  const app = await open("./testing/MobileNewThreadApp.tsx", { ...phone, host: { params: { noRuntime: "1" } } });
  await app.waitFor("id:thread:t-sync");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:composer");
  expect(app.shows("id:model >> text:暂无可用运行时 · 查看机器")).toBe(true);
  await app.press("id:model");
  await app.waitFor("id:machine-screen");
  expect(app.texts()).toContain("dev-vm");
  expect(app.shows("id:machine-runtimes >> text:暂无可用运行时")).toBe(true);
});

test("Codex probe retry in an open thread clears the block without sending the draft", async () => {
  const app = await open("./testing/MobileNewThreadApp.tsx", { ...phone, host: { params: { probe: "only" } } });
  await app.waitFor("id:thread:t-sync");
  await app.press("id:thread:t-sync");
  await app.waitFor("id:composer");
  await app.type("id:composer", "still a draft");
  expect(app.enabled("id:send")).toBe(false);
  await app.press("id:model");
  await app.waitFor("id:codex-probe-retry:dev-vm");
  expect(app.shows("id:model-option:gpt-6-luna")).toBe(false);
  await app.press("id:codex-probe-retry:dev-vm");
  await app.waitFor("id:model-option:gpt-6-luna");
  await app.press("id:model-done");
  await app.waitFor("id:model-sheet", { state: "gone" });
  expect(app.value("id:composer")).toBe("still a draft");
  expect(app.enabled("id:send")).toBe(true);
});

test("where the machine cannot switch the runtime the list has only the current runtime's group", async () => {
  const app = await start({ switch: "0" });
  await openSheet(app);
  await app.waitFor("id:model-list");
  expect(app.shows("id:model-group:Codex")).toBe(true);
  expect(app.shows("id:model-group:Claude")).toBe(false);
  // The same while a request waits for the person (the writer would refuse a switch as busy).
  const waiting = await start({}, "t-pay");
  await openSheet(waiting);
  await waiting.waitFor("id:model-list");
  expect(waiting.shows("id:model-group:Claude")).toBe(true);
  expect(waiting.shows("id:model-group:Codex")).toBe(false);
  expect(waiting.texts()).toContain("这一轮结束后才能换 agent。");
});

test("a catalog without models keeps 使用默认模型, which a thread cannot use (it sends a patch, not a default)", async () => {
  const app = await start({ catalog: "none" }, "t-pay");
  await openSheet(app);
  await app.waitFor("id:model-list");
  expect(text(app)).toContain("这台机器尚未提供模型目录");
  expect(app.shows("id:model-use-default")).toBe(true);
  await expect(app.press("id:model-use-default")).rejects.toThrow("disabled");
});

test("the verified target's default model switches only after confirmation", async () => {
  const app = await start({ catalog: "none" });
  await openSheet(app);
  await app.press("id:model-runtime:Claude Code");
  await app.press("id:model-use-default");
  await app.waitFor("id:model-switch");
  expect(calls(app, "switch")).toEqual([]);
  await app.press("id:model-switch-confirm");
  await app.waitFor("id:model-sheet", { state: "gone" });
  expect(calls(app, "switch")).toEqual([{ thread: "t-sync", epoch: 0, runtime: "claude", settings: {} }]);
  expect(calls(app, "settings")).toEqual([]);
});

test("another agent's model asks in the same sheet (换到 X); back cancels and nothing is sent, 交接 switches the runtime for the next message", async () => {
  const app = await start();
  await openSheet(app);
  await app.press("id:model-runtime:Claude Code");
  await app.press("id:model-option:Opus");
  await app.waitFor("id:model-switch");
  expect(app.shows("id:model-list")).toBe(false);
  const body = text(app);
  for (const s of ["换到 Claude", "Opus 5.5", "Claude Code 会从下一条消息接手，收到对话文字和工作区状态的摘要（有长度上限），包括改过的文件名、未完成的计划步骤、命令的退出状态和工具名称。思考过程、工具输出和附件不会交过去。", "交接"]) expect(body).toContain(s);
  expect(calls(app, "switch")).toEqual([]);
  await app.press("id:model-back");
  await app.waitFor("id:model-list");
  expect(calls(app, "switch")).toEqual([]);
  expect(calls(app, "settings")).toEqual([]);
  await app.press("id:model-option:Opus");
  await app.press("id:model-switch-confirm");
  await app.waitFor("id:model-sheet", { state: "gone" });
  expect(calls(app, "switch")).toEqual([{ thread: "t-sync", epoch: 0, runtime: "claude", settings: { model: "Opus", effort: "medium" } }]);
  expect(calls(app, "settings")).toEqual([]);
});

test("a refused change keeps the old choice and says so in the sheet", async () => {
  const app = await start({ fail: "1" });
  await openSheet(app);
  await app.dragAndHold(slider("高"), { x: -300 });
  await app.drop();
  await app.waitFor("id:model-error");
  expect(text(app)).toContain("无法切换模型，请重试。当前设置未改变。");
  // The slider is back on the effort the thread has.
  await app.waitUntil(() => app.texts().includes("高"));
  await app.press("id:model-runtime:Claude Code");
  await app.press("id:model-option:Opus");
  await app.press("id:model-switch-confirm");
  await app.waitUntil(() => text(app).includes("无法切换模型，请重试。当前设置未改变。") && app.shows("id:model-switch"));
  expect(app.shows("id:model-sheet")).toBe(true);
});

test("a machine that is offline says why the model cannot change, and there is no control that does nothing", async () => {
  const app = await start({}, "t-web");
  expect(app.shows("id:model-blocked")).toBe(true);
  expect(app.texts()).toContain("MacBook Pro 离线，上线后才能换模型。消息会在它上线后送达。");
  // No verified inventory: the old model name is private, but navigation to the machine still works.
  expect(app.shows("label:模型：GPT-5")).toBe(false);
  expect(app.shows("label:暂无可用运行时 · 查看机器")).toBe(true);
  await app.type("id:composer", "x");
  expect(app.shows("id:mode")).toBe(false);
  expect(app.shows("id:model-blocked")).toBe(true);
  // A message still goes: the bar sends.
  expect(app.enabled("id:send")).toBe(true);
});

test("a source that cannot change settings shows the model, not a button", async () => {
  const app = await start({ settings: "0" });
  await expect(app.press("id:model")).rejects.toThrow();
  expect(app.shows("id:model-blocked")).toBe(false);
});

test("the permission button opens the permission sheet: the modes in one card, 完全放行 in its own, each described", async () => {
  const app = await start();
  await app.type("id:composer", "x");
  await app.press("id:mode");
  await app.waitFor("id:mode-sheet");
  const body = text(app);
  for (const s of ["权限", "只读", "可运行只读命令，不能修改文件", "需审批", "可信的只读命令", "自动编辑", "可直接编辑工作区", "完全放行", "关闭沙箱"]) expect(body).toContain(s);
  expect(app.shows("id:mode-option:auto_edit")).toBe(true);
  expect(app.shows("id:mode-option:full_access")).toBe(true);
  // A stricter mode applies at once and closes the sheet.
  await app.press("id:mode-option:read_only");
  await app.waitFor("id:mode-sheet", { state: "gone" });
  await app.waitUntil(() => app.shows("label:权限模式：只读"));
});

test("the header's permission entry stays and opens the same sheet", async () => {
  const app = await start();
  await app.press("id:thread-title");
  await app.waitFor("id:mode-sheet");
  expect(app.shows("id:mode-option:auto_edit")).toBe(true);
});

test("the permission sheet offers only the modes the machine allows", async () => {
  const app = await start({ cap: "read_only" }, "t-pay");
  await app.type("id:composer", "x");
  await app.press("id:mode");
  await app.waitFor("id:mode-sheet");
  expect(app.shows("id:mode-option:read_only")).toBe(true);
  expect(app.shows("id:mode-option:auto_edit")).toBe(false);
  expect(app.shows("id:mode-option:full_access")).toBe(false);
});

test("while a run is active, a long press on send offers 排队 and 立即插话; 排队 waits behind the turn, 立即插话 goes into it", async () => {
  const app = await start({ tokens: "6" }, "t-pay");
  await app.type("id:composer", "先看日志");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  await app.type("id:composer", "再看签名");
  await app.longPress("id:send");
  await app.waitFor("id:send-choices");
  expect(app.shows("id:choice:queue")).toBe(true);
  expect(app.shows("id:choice:interject")).toBe(true);
  expect(app.texts()).toContain("排队");
  expect(app.texts()).toContain("立即插话");
  await app.press("id:choice:queue");
  await app.waitFor("id:queued");
  expect(app.texts()).toContain("再看签名");
  expect(app.value("id:composer") ?? "").toBe("");
  // 立即插话 sends now: the message is in the conversation and not in the queue.
  await app.type("id:composer", "马上看一下超时");
  await app.longPress("id:send");
  await app.press("id:choice:interject");
  await app.waitUntil(() => text(app).includes("马上看一下超时"), { timeout: 5000 });
  expect(app.count("id:queued-text:1")).toBe(0);
});

test("with no run active a long press on send offers nothing", async () => {
  const app = await start();
  await app.type("id:composer", "x");
  // A step resolves once the app is quiet, so the sheet would be up by now.
  await app.longPress("id:send");
  expect(app.shows("id:send-choices")).toBe(false);
});

test("with a usage limit holding sends, a long press offers nothing: it always queues", async () => {
  const app = await start({}, "t-lim-sign");
  await app.type("id:composer", "再看签名");
  await app.longPress("id:send");
  expect(app.shows("id:send-choices")).toBe(false);
});

test("the 发送方式 sheet is the composer's card sheet: a grabber, a title, one card; and it closes by itself when the run ends under it", async () => {
  const app = await start({ tokens: "12" }, "t-pay");
  await app.type("id:composer", "先看日志");
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  await app.type("id:composer", "再看签名");
  await app.longPress("id:send");
  await app.waitFor("id:send-choices");
  expect(app.shows("label:拖动关闭")).toBe(true);
  expect(app.texts()).toContain("发送方式");
  // The run ends while the sheet is open: nothing to choose any more, it must not sit empty.
  await app.waitFor("id:send-choices", { state: "gone", timeout: 20000 });
  expect(app.shows("id:choice:queue")).toBe(false);
  // The draft is still there, to send as a plain message.
  expect(app.value("id:composer")).toBe("再看签名");
});

test("⇧⌘↵ sends the other way while a run is active: with the default (interject) it queues", async () => {
  const app = await start({ tokens: "6" }, "t-pay");
  await app.type("id:composer", "先看日志");
  await app.keyboard.press("mod+enter");
  await app.waitFor("id:interrupt");
  await app.type("id:composer", "再看签名");
  await app.keyboard.press("mod+shift+enter");
  await app.waitFor("id:queued");
  expect(app.texts()).toContain("再看签名");
  expect(app.value("id:composer") ?? "").toBe("");
});

test("⌘. opens the model sheet; with it already up, it does not present it again", async () => {
  const app = await start();
  await app.type("id:composer", "x");
  await app.keyboard.press("mod+.");
  await app.waitFor("id:model-level-one");
  await app.press("id:model-runtime:Claude Code");
  await app.press("id:model-option:Opus");
  await app.waitFor("id:model-switch");
  // On level 3: the shortcut must not reset the sheet.
  await app.keyboard.press("mod+.");
  expect(app.shows("id:model-switch")).toBe(true);
  expect(app.shows("id:model-level-one")).toBe(false);
});

test("shortcuts do nothing while a sheet covers the bar: the draft is out of sight there", async () => {
  const app = await start({ tokens: "6" }, "t-pay");
  await app.type("id:composer", "不要发出去");
  // The model sheet is up.
  await app.press("id:model");
  await app.waitFor("id:model-level-one");
  await app.keyboard.press("mod+enter");
  await app.keyboard.press("mod+shift+enter");
  expect(app.shows("id:interrupt")).toBe(false);
  await app.back();
  await app.waitFor("id:model-sheet", { state: "gone" });
  // The permission sheet.
  await app.press("id:mode");
  await app.waitFor("id:mode-sheet");
  await app.keyboard.press("mod+enter");
  await app.keyboard.press("mod+.");
  expect(app.shows("id:interrupt")).toBe(false);
  expect(app.shows("id:model-sheet")).toBe(false);
  await app.press("id:mode-close");
  await app.waitFor("id:mode-sheet", { state: "gone" });
  // The attachment sheet.
  await app.press("id:attach");
  await app.waitFor("id:choice:photos");
  await app.keyboard.press("mod+enter");
  expect(app.shows("id:interrupt")).toBe(false);
  expect(app.value("id:composer")).toBe("不要发出去");
});

test("shortcuts do nothing while the page's own sheets (子任务, 文件) or a page pushed over the thread cover the bar", async () => {
  const app = await start({ tokens: "6" });
  await app.type("id:composer", "不要发出去");
  for (const [open, sheet, close] of [["id:thread-subtasks", "id:relationships-sheet", "id:relationships-close"], ["id:thread-files", "id:files-sheet", "id:files-close"]] as const) {
    await app.press(open);
    await app.waitFor(sheet);
    await app.keyboard.press("mod+enter");
    await app.keyboard.press("mod+shift+enter");
    await app.keyboard.press("mod+.");
    expect(app.shows("id:interrupt")).toBe(false);
    expect(app.shows("id:model-sheet")).toBe(false);
    await app.press(close);
    await app.waitFor(sheet, { state: "gone" });
  }
  // The sheets are down again; the draft is where it was.
  expect(app.value("id:composer")).toBe("不要发出去");
  // A child thread pushed over this one: the parent's composer is mounted under it, its draft out of sight.
  await app.press("id:open:sync-st1");
  await app.waitFor("text:/^任务说明/");
  await app.keyboard.press("mod+enter");
  expect(app.shows("id:interrupt")).toBe(false);
  expect(text(app)).not.toContain("不要发出去");
});

test("a sent message ends a composition: shortcuts work again after it, whatever the input method reported", async () => {
  const app = await start({ tokens: "6" });
  await app.type("id:composer", "先看日志");
  await app.compose("id:composer", "ni");
  // Marked text pending: the shortcut waits; a tap on send still sends the draft.
  await app.keyboard.press("mod+enter");
  expect(app.shows("id:interrupt")).toBe(false);
  await app.press("id:send");
  await app.waitFor("id:interrupt");
  await app.type("id:composer", "再看签名");
  await app.keyboard.press("mod+shift+enter");
  await app.waitFor("id:queued");
});

test("⌘↵ does not send an empty draft, nor one with marked text still pending in the input method", async () => {
  const app = await start({ tokens: "6" });
  await app.keyboard.press("mod+enter");
  expect(app.shows("id:interrupt")).toBe(false);
  expect(text(app)).not.toContain("收到");
  await app.type("id:composer", "先看日志");
  await app.compose("id:composer", "ni");
  await app.keyboard.press("mod+enter");
  expect(app.shows("id:interrupt")).toBe(false);
  expect(app.value("id:composer")).toContain("先看日志");
});

test("every control of the bar and of the sheets is at least 44pt, collapsed and expanded", async () => {
  // One measurement per app: the probe is a point at the window's corner, which a timeline that scrolled under it would cover.
  const fresh = () => start({ claudeFast: "1", shell: "bare" }, "t-berth");
  const collapsed = await touchTargets(await fresh());
  for (const id of ["attach", "model", "send"]) expect(collapsed[id]).toBeDefined();
  expect(undersized(collapsed)).toEqual([]);
  const bar = await fresh();
  await bar.type("id:composer", "x");
  const expanded = await touchTargets(bar);
  for (const id of ["attach", "model", "mode", "send"]) expect(expanded[id]).toBeDefined();
  expect(undersized(expanded)).toEqual([]);
  const one = await fresh();
  await openSheet(one);
  const sheet = await touchTargets(one);
  for (const id of ["model-done", "model-effort-slider", "model-fast"]) expect(sheet[id]).toBeDefined();
  expect(undersized(sheet)).toEqual([]);
  const two = await fresh();
  await openSheet(two);
  await two.waitFor("id:model-list");
  const list = await touchTargets(two);
  for (const id of ["model-runtime:Claude Code", "model-option:Opus"]) expect(list[id]).toBeDefined();
  expect(undersized(list)).toEqual([]);
});

test("at 320 wide (the smallest iPhone) the expanded row keeps every control, the model name shrinks instead of pushing the rest off", async () => {
  const app = await start({}, "t-sync", { width: 320, height: 568 });
  await app.type("id:composer", "x");
  const targets = await touchTargets(app);
  for (const id of ["attach", "model", "mode", "send"]) expect(targets[id]).toBeDefined();
  // 320 - the page's 24 - the bar's 12 = 284 for: attach 44 + mode 44 + send 44 + the model.
  expect(targets.model!.width).toBeLessThanOrEqual(284 - 132);
  expect(undersized(targets)).toEqual([]);
});

test("on its side (844 wide) the bar is still one row collapsed and keeps its controls expanded", async () => {
  const app = await start({}, "t-sync", { width: 844, height: 390 });
  for (const id of ["attach", "composer", "model", "send"]) expect(app.shows(`id:${id}`)).toBe(true);
  await app.type("id:composer", "x");
  for (const id of ["attach", "model", "mode", "send"]) expect(app.shows(`id:${id}`)).toBe(true);
});

test("dark mode draws the bar and the sheets", async () => {
  const app = await start();
  await app.setColorScheme("dark");
  await openSheet(app);
  expect(text(app)).toContain("思考强度");
  await app.waitFor("id:model-list");
  expect(text(app)).toContain("选择模型");
});

test("a new runtime epoch closes the phone's DSH switch confirmation without sending", async () => {
  const app = await start({ dsh: "offered", epochChange: "1" });
  await openSheet(app);
  await app.press("id:model-runtime:DSH");
  await app.press("id:model-option:dsh-1");
  await app.waitFor("id:model-switch-profile");
  await app.keyboard.press("alt+v");
  await app.waitFor("id:model-list");
  expect(app.shows("id:model-switch-profile")).toBe(false);
  expect(calls(app, "switch")).toEqual([]);
});
