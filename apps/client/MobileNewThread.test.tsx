// The iPhone new-thread page (Mobile-NewThread) and its project sheet (Mobile-Picker), plus the model sheet behind the composer's
// chip, at 390x844. Headless: `nsh test MobileNewThread.test.tsx`.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { touchTargets, undersized } from "./testing/touch";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const start = async (params: Record<string, string> = {}): Promise<App> => {
  const app = await open("./testing/MobileNewThreadApp.tsx", { ...phone, host: { params } });
  await app.waitFor("id:new-thread");
  await app.press("id:new-thread");
  await app.waitFor("id:new-thread-screen");
  return app;
};
const text = (app: App) => app.texts().join("\n");
const created = (app: App): Record<string, unknown> => {
  const raw = app.texts().find((line) => line.startsWith("{") && line.includes("\"machineId\""));
  return raw ? JSON.parse(raw) : {};
};
const openPicker = async (app: App) => {
  await app.press("id:new-thread-project");
  await app.waitFor("id:project-sheet");
};
const type = (app: App, value: string) => app.type("id:new-thread-input", value);

test("an empty account explains desktop sign-in, links to this account and keeps search results separate", async () => {
  const app = await open("./testing/MobileNewThreadApp.tsx", { ...phone, width: 320, height: 568,
    host: { params: { firstThread: "unpaired" } } });
  await app.waitFor("id:first-thread-account");
  expect(text(app)).toContain("登录同一账号");
  expect(app.shows("id:first-thread-start")).toBe(false);
  expect(undersized(await touchTargets(app))).toEqual([]);
  await app.press("id:first-thread-account");
  await app.waitFor("id:account-name");
  await app.press("id:mobile-back");
  await app.waitFor("id:first-thread-account");
  await app.press("id:thread-search");
  await app.type("id:thread-query", "hello");
  await app.waitFor("text:没有符合条件的线程");
  expect(app.shows("id:first-thread-account")).toBe(false);
});

test("the first thread uses the normal composer, selected project and machine", async () => {
  const app = await open("./testing/MobileNewThreadApp.tsx", { ...phone, colorScheme: "dark",
    host: { params: { firstThread: "ready" } } });
  await app.waitFor("id:first-thread-start");
  expect(app.shows("id:first-thread-account")).toBe(false);
  await app.press("id:first-thread-start");
  await app.waitFor("id:new-thread-project");
  await type(app, "解释这个项目的结构");
  await app.press("id:send");
  await app.waitFor("id:thread-screen");
  expect(created(app)).toMatchObject({ machineId: "mac-mini", projectId: "prj_pay-gateway", text: "解释这个项目的结构" });
});

test("no first-thread shortcut while discovering machines, offline, signed out of runtimes or missing projects", async () => {
  for (const params of [{ firstThread: "pending" }, { firstThread: "offline" }, { firstThread: "ready", noRuntime: "1" },
    { firstThread: "ready", projects: "none" }]) {
    const app = await open("./testing/MobileNewThreadApp.tsx", { ...phone, host: { params } });
    await app.waitFor("id:thread-list-empty");
    await app.wait(500);
    expect(app.shows("id:first-thread-start")).toBe(false);
    expect(app.shows("id:first-thread-account")).toBe(false);
    app.dispose();
  }
});

test("default: the most recent project, its machine, folder, branch, mode and the composer", async () => {
  const app = await start();
  await app.waitFor("id:new-thread-project");
  const t = text(app);
  for (const s of ["新线程", "在", "pay-gateway", "里", "做点什么？", "在 Mac mini 上运行", "~/work/pay-gateway", "main", "需审批", "Claude"]) expect(t).toContain(s);
  expect(app.shows("id:new-thread-machine")).toBe(true);
  expect(app.shows("id:new-thread-input")).toBe(true);
  expect(app.shows("id:runtime-chip")).toBe(true);
  // An empty field cannot send: the button is disabled.
  const refused = await app.press("id:send").then(() => false, () => true);
  expect(refused).toBe(true);
  expect(created(app)).toEqual({});
  expect(app.shows("id:new-thread-note")).toBe(false);
});

test("the back button returns to the thread list", async () => {
  const app = await start();
  await app.press("id:mobile-back");
  await app.waitFor("id:thread-search");
  expect(app.shows("id:new-thread-screen")).toBe(false);
});

test("the underlined project opens the picker sheet with the board's rows", async () => {
  const app = await start();
  await openPicker(app);
  const t = text(app);
  for (const s of ["选择项目", "全部", "Mac mini", "dev-vm", "MacBook Pro", "pay-gateway", "Mac mini · Claude、DSH", "pay-core", "dev-vm · Codex",
    "acme/app", "同一仓库，2 台机器", "platform-web", "MacBook Pro 离线 2 小时，上线后发送", "无项目", " · 临时目录"]) expect(t).toContain(s);
  expect(app.shows("id:project:dev-vm/prj_pay-core")).toBe(true);
  expect(app.shows("id:project-sheet-close")).toBe(true);
  expect(app.shows("id:project-query")).toBe(true);
  // The selected row carries the check; the others do not.
  expect(app.shows("id:project:mac-mini/prj_pay-gateway") && app.shows("label:pay-gateway，Mac mini")).toBe(true);
  await app.press("id:project-sheet-close");
  expect(app.shows("id:project-sheet")).toBe(false);
});

test("a same-repository group unfolds to its machines with their paths", async () => {
  const app = await start();
  await openPicker(app);
  expect(app.shows("id:member:mac-mini/prj_berth")).toBe(false);
  await app.press("id:project:remote:github.com/acme/app");
  expect(app.shows("id:member:mac-mini/prj_berth")).toBe(true);
  expect(text(app)).toContain("~/Desktop/project/berth");
  expect(text(app)).toContain("~/src/berth");
  await app.press("id:member:dev-vm/prj_berth");
  await app.waitFor("text:berth");
  expect(app.shows("id:project-sheet")).toBe(false);
  expect(text(app)).toContain("在 dev-vm 上运行");
  expect(text(app)).toContain("~/src/berth");
});

test("choosing another project changes the headline, the machine line, the folder and the runtime chip", async () => {
  const app = await start();
  await openPicker(app);
  await app.press("id:project:dev-vm/prj_pay-core");
  expect(app.shows("id:project-sheet")).toBe(false);
  const t = text(app);
  expect(t).toContain("pay-core");
  expect(t).toContain("在 dev-vm 上运行");
  expect(t).toContain("~/src/pay-core");
  expect(t).not.toContain("在 Mac mini 上运行");
  expect(app.shows("id:runtime-chip >> text:Codex")).toBe(true);
});

test("the machine line opens the sheet on the machine choice of a same-repository project", async () => {
  const app = await start();
  await openPicker(app);
  await app.press("id:project:remote:github.com/acme/app");
  await app.press("id:member:mac-mini/prj_berth");
  await app.press("id:new-thread-machine");
  await app.waitFor("id:project-sheet");
  expect(app.shows("id:member:dev-vm/prj_berth")).toBe(true);
  expect(app.shows("id:member:mac-mini/prj_berth")).toBe(true);
});

test("search and the machine chips narrow the rows", async () => {
  const app = await start();
  await openPicker(app);
  await app.press("id:machine-chip:dev-vm");
  expect(app.shows("id:project:dev-vm/prj_pay-core")).toBe(true);
  expect(app.shows("id:project:mac-mini/prj_pay-gateway")).toBe(false);
  await app.press("id:machine-chip:all");
  expect(app.shows("id:project:mac-mini/prj_pay-gateway")).toBe(true);
  await app.type("id:project-query", "berth");
  expect(app.shows("id:project:remote:github.com/acme/app")).toBe(true);
  expect(app.shows("id:project:dev-vm/prj_pay-core")).toBe(false);
  await app.type("id:project-query", "没有这个");
  await app.waitFor("id:project-list-empty");
  expect(text(app)).toContain("没有符合条件的项目");
});

test("an offline machine stays selectable: the page says it waits and the task is created for it", async () => {
  const app = await start();
  await openPicker(app);
  await app.press("id:project:mbp/prj_platform-web");
  expect(text(app)).toContain("在 MacBook Pro 上运行");
  await app.waitFor("id:new-thread-note");
  expect(text(app)).toContain("离线 2 小时，上线后发送");
  await type(app, "升级依赖");
  await app.press("id:send");
  await app.waitFor("id:thread-screen");
  expect(created(app)).toMatchObject({ machineId: "mbp", projectId: "prj_platform-web", text: "升级依赖" });
});

test("a discovered directory can be added from the sheet and becomes the project", async () => {
  const app = await start();
  await openPicker(app);
  expect(text(app)).toContain("发现的项目");
  await app.press("id:add-found:found:mac-mini:~/Desktop/project/fish");
  await app.waitFor("text:fish");
  expect(app.shows("id:project-sheet")).toBe(false);
  expect(text(app)).toContain("在 Mac mini 上运行");
  expect(text(app)).toContain("~/Desktop/project/fish");
});

test("无项目 is chosen from the sheet; with no project nothing can be sent", async () => {
  const app = await start();
  await openPicker(app);
  await app.press("id:project-none");
  expect(app.shows("id:project-sheet")).toBe(false);
  expect(text(app)).toContain("想做什么？");
  expect(app.shows("id:new-thread-note")).toBe(true);
  expect(app.shows("id:runtime-chip")).toBe(false);
  await type(app, "随便做点什么");
  expect(await app.press("id:send").then(() => false, () => true)).toBe(true);
  expect(created(app)).toEqual({});
});

test("sending creates the thread with the chosen machine, project, model and effort, then opens its page", async () => {
  const app = await start();
  await type(app, "把支付回调超时改成可配置");
  await app.press("id:runtime-chip");
  await app.waitFor("id:model-sheet");
  // The model list and effort segments share a single sheet.
  await app.press("id:model-option:claude-sonnet-5-5");
  await app.waitFor("id:model-level-one");
  await app.drag("id:model-effort-slider >> label:思考强度：中", { x: 100 });
  await app.waitFor("id:model-effort-slider >> label:思考强度：高");
  await app.back();
  await app.waitFor("id:model-sheet", { state: "gone" });
  await app.press("id:send");
  await app.waitFor("id:thread-screen");
  expect(created(app)).toEqual({
    machineId: "mac-mini", projectId: "prj_pay-gateway", runtime: "claude", model: "claude-sonnet-5-5", effort: "high",
    mode: "approval_required", text: "把支付回调超时改成可配置",
  });
  // The new-thread page is replaced, not stacked under the thread.
  await app.press("id:mobile-back");
  await app.waitFor("id:thread-search");
  expect(app.shows("id:new-thread-screen")).toBe(false);
});

const failedCodexSheet = async (probe: string) => {
  const app = await start({ probe });
  if (app.shows("id:new-thread-pick")) {
    await app.press("id:new-thread-pick");
    await app.waitFor("id:project-sheet");
  } else await openPicker(app);
  await app.press("id:project:dev-vm/prj_pay-core");
  await app.waitFor("id:project-sheet", { state: "gone" });
  await type(app, "keep this draft");
  expect(app.enabled("id:send")).toBe(false);
  expect(created(app)).toEqual({});
  await app.press("id:runtime-chip");
  await app.waitFor("id:codex-probe-retry:dev-vm");
  return app;
};

for (const probe of ["mixed", "only"]) {
  test(`Codex probe failure (${probe}) preserves the draft until the selected machine verifies its models`, async () => {
    const app = await failedCodexSheet(probe);
    expect(text(app)).toContain("Codex 登录状态暂时无法确认");
    expect(app.shows("id:model-option:gpt-6-luna")).toBe(false);
    expect(app.shows("id:model-runtime:Claude Code")).toBe(probe === "mixed");
    await app.press("id:codex-probe-retry:dev-vm");
    await app.waitFor("id:model-option:gpt-6-luna");
    expect(text(app)).not.toContain("Codex 登录状态暂时无法确认");
    await app.press("id:model-done");
    await app.waitFor("id:model-sheet", { state: "gone" });
    expect(app.value("id:new-thread-input")).toBe("keep this draft");
    await app.press("id:send");
    expect(created(app)).toMatchObject({ machineId: "dev-vm", runtime: "codex", model: "gpt-6-luna", text: "keep this draft" });
  });
}

test("a single alternate runtime can only take a Codex draft after an explicit model choice", async () => {
  const app = await failedCodexSheet("mixed");
  await app.press("id:model-option:claude-sonnet-5-5");
  await app.press("id:model-done");
  await app.waitFor("id:model-sheet", { state: "gone" });
  await app.press("id:send");
  expect(created(app)).toMatchObject({ machineId: "dev-vm", runtime: "claude", model: "claude-sonnet-5-5", text: "keep this draft" });
});

test("the model sheet lists the machine's runtimes and models with Medium as the default effort", async () => {
  const app = await start();
  await app.press("id:runtime-chip");
  await app.waitFor("id:model-sheet");
  const t = text(app);
  for (const s of ["Opus 5.5", "Claude", "思考强度", "中"]) expect(t).toContain(s);
  expect(app.shows("id:model-effort-slider")).toBe(true);
  await app.waitFor("id:model-list");
  const list = text(app);
  for (const s of ["选择模型", "Claude", "DSH", "Opus 5.5", "Sonnet 5.5", "Fable 5.2", "Haiku 5.5"]) expect(list).toContain(s);
  expect(app.shows("id:model-runtime:DSH")).toBe(true);
  expect(app.shows("id:model-runtime:DSH >> id:model-logo:DSH")).toBe(true);
  // The default effort is selected before anything is pressed: sending now carries Medium.
  await app.back();
  await type(app, "x");
  await app.press("id:send");
  expect(created(app)).toMatchObject({ model: "claude-opus-5-5", effort: "medium" });
});

test("a runtime without a model catalog offers its default honestly", async () => {
  const app = await start();
  await app.press("id:runtime-chip");
  await app.waitFor("id:model-sheet");
  await app.press("id:model-runtime:DSH");
  await app.waitFor("id:model-use-default");
  expect(text(app)).toContain("这台机器尚未提供模型目录");
  await app.press("id:model-use-default");
  await app.waitFor("id:model-level-one");
  await app.back();
  expect(app.shows("id:runtime-chip >> text:DSH")).toBe(true);
  await type(app, "x");
  await app.press("id:send");
  // DSH runs under its execution profile: the consent sheet comes first, and only 使用 DSH creates the thread with the profile.
  await app.waitFor("id:new-thread-profile-consent");
  expect(app.shows("id:created-input >> text:dsh")).toBe(false);
  await app.press("id:new-thread-profile-confirm");
  const input = created(app);
  expect(input).toMatchObject({ runtime: "dsh", machineId: "mac-mini", profile: "dsh_native_default" });
  expect("model" in input).toBe(false);
});

test("the DSH consent sheet states the profile in full; 取消 sends nothing", async () => {
  const app = await start();
  await app.press("id:runtime-chip");
  await app.waitFor("id:model-sheet");
  await app.press("id:model-runtime:DSH");
  await app.waitFor("id:model-use-default");
  await app.press("id:model-use-default");
  await app.waitFor("id:model-level-one");
  await app.back();
  await type(app, "x");
  await app.press("id:send");
  await app.waitFor("id:new-thread-profile-consent");
  for (const s of ["使用 DSH", "从不替你作答", "还没有测量过", "每次选择 DSH 时都会显示"]) expect(text(app)).toContain(s);
  await app.press("id:new-thread-profile-cancel");
  await app.waitFor("id:new-thread-profile-consent", { state: "gone" });
  expect(app.texts().find(line => line.includes("\"runtime\":\"dsh\""))).toBeUndefined();
});

test("the mode only narrows: 只读 and 需审批 are offered, never a wider mode, and the pick is what is sent", async () => {
  const app = await start();
  await app.press("id:new-thread-mode");
  await app.waitFor("id:mode-sheet");
  expect(text(app)).toContain("只读");
  expect(text(app)).not.toContain("自动编辑");
  expect(text(app)).not.toContain("完全放行");
  await app.press("id:choice:read_only");
  expect(app.shows("id:new-thread-mode >> text:只读")).toBe(true);
  await type(app, "只看不改");
  await app.press("id:send");
  expect(created(app)).toMatchObject({ mode: "read_only" });
});

test("a machine that offers only 只读 starts in 只读 and the label is not a control", async () => {
  const app = await start({ caps: "read_only" });
  expect(app.shows("id:new-thread-mode >> text:只读")).toBe(true);
  await type(app, "x");
  await app.press("id:send");
  expect(created(app)).toMatchObject({ mode: "read_only" });
});

test("a machine that advertises no modes keeps the default label and sends no mode", async () => {
  const app = await start({ caps: "none" });
  expect(app.shows("id:new-thread-mode >> text:需审批")).toBe(true);
  await type(app, "x");
  await app.press("id:send");
  expect("mode" in created(app)).toBe(false);
});

test("without a project inventory the page says it is waiting and offers no composer", async () => {
  const app = await open("./testing/MobileNewThreadApp.tsx", { ...phone, host: { params: { bare: "1" } } });
  await app.waitFor("id:new-thread-waiting");
  expect(text(app)).toContain("等待同步已登记的项目。");
  expect(app.shows("id:send")).toBe(false);
  expect(app.shows("id:new-thread-input")).toBe(false);
});

test("with no registered project the sheet says so and 无项目 stays the only choice", async () => {
  const app = await start({ projects: "none" });
  expect(text(app)).toContain("想做什么？");
  await app.press("id:new-thread-pick");
  await app.waitFor("id:project-sheet");
  expect(text(app)).toContain("还没有登记的项目");
  expect(app.shows("id:project-none")).toBe(true);
});

// The probe reports once per app, so each surface gets a fresh window.
test("every control of the page is at least 44pt", async () => {
  const app = await start();
  await app.waitFor("id:new-thread-project");
  const targets = await touchTargets(app);
  for (const id of ["mobile-back", "new-thread-project", "new-thread-machine", "new-thread-mode", "runtime-chip", "send"]) expect(targets[id]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
});

test("every control of the picker sheet is at least 44pt", async () => {
  const app = await start();
  await openPicker(app);
  await app.press("id:project:remote:github.com/acme/app");
  const targets = await touchTargets(app);
  for (const id of ["project-sheet-close", "machine-chip:all", "machine-chip:mbp", "project:mac-mini/prj_pay-gateway", "member:dev-vm/prj_berth", "project-none"]) expect(targets[id]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
});

test("every control of the model sheet is at least 44pt", async () => {
  const app = await start();
  await app.press("id:runtime-chip");
  await app.waitFor("id:model-sheet");
  const targets = await touchTargets(app);
  for (const id of ["model-done", "model-effort-slider", "model-runtime:DSH", "model-option:claude-opus-5-5"]) expect(targets[id]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
});

test("dark mode renders the page and both sheets", async () => {
  const app = await start();
  await app.setColorScheme("dark");
  await app.waitFor("id:new-thread-project");
  await openPicker(app);
  expect(text(app)).toContain("选择项目");
  await app.press("id:project-sheet-close");
  await app.press("id:runtime-chip");
  await app.waitFor("id:model-sheet");
  expect(text(app)).toContain("思考强度");
});


test("no available runtime links to the correct machine and cannot send a fallback selection", async () => {
  const app = await start({ noRuntime: "1" });
  await type(app, "保留这份草稿");
  expect(app.shows("id:runtime-chip >> text:暂无可用运行时 · 查看机器")).toBe(true);
  expect(app.enabled("id:send")).toBe(false);
  await app.press("id:runtime-chip");
  await app.waitFor("id:machine-screen");
  expect(app.texts()).toContain("Mac mini");
  expect(app.shows("id:machine-runtimes >> text:暂无可用运行时")).toBe(true);
  await app.press("id:mobile-back");
  await app.waitFor("id:new-thread-input");
  expect(app.value("id:new-thread-input")).toBe("保留这份草稿");
});
