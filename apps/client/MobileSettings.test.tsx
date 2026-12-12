// The iPhone settings tab (Mobile-Settings), the machine detail (Mobile-Machine) and the pages the settings rows open, at 390x844.
// Headless: `nsh test MobileSettings.test.tsx`. Data is synthetic (testing/MobileSettingsApp.tsx); every control is pressed and its
// effect read back from the settings it changes.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { type Targets, undersized } from "./testing/touch";

const phone = { platform: "ios", width: 390, height: 844, safeArea: { top: 47, right: 0, bottom: 34, left: 0 } } as const;
const start = async (params: Record<string, string> = {}, scheme: "light" | "dark" = "light"): Promise<App> => {
  const app = await open("./testing/MobileSettingsApp.tsx", { ...phone, host: { params } });
  if (scheme === "dark") app.setColorScheme("dark");
  await app.press("id:tab:settings");
  await app.waitFor("id:settings-screen");
  return app;
};
const text = (app: App) => app.texts().join("\n");
/** The sizes of every control on screen, read from the app's polling probe (`touch:<id>=<w>x<h>`). */
const touchTargets = async (app: App, ready: string): Promise<Targets> => {
  await app.waitUntil(() => app.texts().some((line) => line.startsWith(`touch:${ready}=`)));
  const out: Targets = {};
  for (const line of app.texts()) {
    const m = /^touch:(.+)=(\d+)x(\d+)$/.exec(line);
    if (m) out[m[1]!] = { width: +m[2]!, height: +m[3]! };
  }
  return out;
};
const gone = (app: App, selector: string) => app.waitUntil(() => !app.shows(selector));
/** Whether the text `first` is drawn above the text `second`. */
const above = (app: App, first: string, second: string) => {
  const lines = app.texts();
  return lines.indexOf(first) >= 0 && lines.indexOf(first) < lines.indexOf(second);
};
const calls = (app: App) => app.texts().filter((line) => line.startsWith("call:")).map((line) => line.slice(5));

test("the list shows the account, the machines with their presence, this iPhone and the last two rows", async () => {
  const app = await start();
  expect(app.shows("id:account-row >> text:demo")).toBe(true);
  // "4 台设备" because the account lists four devices that are not removed; the fifth is removed.
  expect(app.shows("id:account-row >> text:4 台设备 · 恢复码已保存")).toBe(true);
  expect(app.shows("id:machines-group")).toBe(true);
  expect(app.shows("id:machine-row:mac-mini >> text:在线 · Claude Code、DSH")).toBe(true);
  expect(app.shows("id:machine-row:dev-vm >> text:在线 · Codex")).toBe(true);
  expect(app.shows("id:machine-row:mbp >> text:离线 2 小时")).toBe(true);
  expect(app.shows("id:machine-add")).toBe(true);
  expect(app.shows("id:row:alerts >> text:审批提醒")).toBe(true);
  expect(app.shows("id:row:alerts >> text:已开启")).toBe(true);
  expect(app.shows("id:row:chat >> text:插话")).toBe(true);
  expect(app.shows("id:row:privacy >> text:端到端")).toBe(true);
  expect(app.shows("id:row:import")).toBe(true);
  expect(app.shows("id:mobile-tabbar")).toBe(true);
});

test("a row without data behind it is not drawn", async () => {
  // The Live Activity switch has no setting in the preferences model yet, and no task is queued per machine: neither is invented.
  const app = await start();
  expect(text(app)).not.toContain("锁屏实时活动");
  expect(text(app)).not.toContain("任务待发送");
  const bare = await start({ account: "none", enroll: "none", import: "none", notifier: "none", machines: "none" });
  expect(bare.shows("id:account-row")).toBe(false);
  expect(bare.shows("id:machines-group")).toBe(false);
  expect(bare.shows("id:machine-add")).toBe(false);
  expect(bare.shows("id:row:alerts")).toBe(false);
  expect(bare.shows("id:row:import")).toBe(false);
  // What is always true stays: chat settings and the privacy facts.
  expect(bare.shows("id:row:chat")).toBe(true);
  expect(bare.shows("id:row:privacy")).toBe(true);
});

test("a machine row opens its page and back returns to the list", async () => {
  const app = await start();
  await app.press("id:machine-row:mac-mini");
  await app.waitFor("id:machine-screen");
  expect(app.shows("text:Mac mini")).toBe(true);
  expect(app.shows("id:mobile-tabbar")).toBe(false);
  await app.press("id:mobile-back");
  await app.waitFor("id:settings-screen");
  expect(app.shows("id:mobile-tabbar")).toBe(true);
});

test("添加 hands over to the add-machine flow", async () => {
  const app = await start();
  await app.press("id:machine-add");
  await app.waitFor("text:call:add-machine");
  expect(calls(app)).toEqual(["add-machine"]);
});

test("the machine page shows the runtimes as the machine reports them", async () => {
  const app = await start();
  await app.press("id:machine-row:mac-mini");
  await app.waitFor("id:settings-runtime:mac-mini:claude");
  expect(app.shows("text:在线 · 刚刚")).toBe(true);
  expect(app.shows("id:settings-runtime:mac-mini:claude >> text:2.1.323")).toBe(true);
  expect(app.shows("id:machine-runtimes >> text:可用运行时")).toBe(true);
  expect(app.shows("id:settings-runtime:mac-mini:claude >> text:/剩余 96%/")).toBe(true);
  expect(app.shows("id:settings-runtime:mac-mini:opencode")).toBe(false);
  expect(app.shows("id:machine-runtimes >> role:switch")).toBe(false);
  expect(text(app)).toContain("运行时启停与用量来源请在该电脑的桌面端设置中管理。");
  expect(app.shows("id:settings-runtime:mac-mini:codex")).toBe(false);
  await app.press("id:settings-runtime:mac-mini:claude");
  await app.waitFor("id:runtime-detail:claude");
  expect(app.texts().join(" ")).toContain("剩余 96%");
  await app.press("id:mobile-back");
  await app.press("id:settings-runtime:mac-mini:dsh");
  await app.waitFor("id:runtime-detail:dsh");
  expect(app.texts()).toContain("会话日志上传已关闭，遥测已关闭");
  await app.press("label:查看用量");
  await app.waitFor("id:usage-view");
  await app.waitFor("id:usage-screen >> id:usage-tab:2");
  await app.press("id:mobile-back");
  await app.waitFor("id:runtime-detail:dsh");
  // Policy, auto-accept and removal have no client operation: none of the board's three groups is drawn.
  for (const absent of ["接单权限", "自动接受来自", "移除这台机器", "子任务最高模式"]) expect(text(app)).not.toContain(absent);
});

test("an offline machine says how long, and one with no inventory has no runtime group", async () => {
  const app = await start();
  await app.press("id:machine-row:mbp");
  await app.waitFor("id:machine-screen");
  expect(app.shows("text:离线 · 2 小时前")).toBe(true);
  expect(app.shows("id:machine-runtimes")).toBe(false);
  expect(app.shows("id:machine-workspace")).toBe(false);
});

test("the workspace cleanup picker sends the signed command and shows the choice", async () => {
  const app = await start();
  await app.press("id:machine-row:mac-mini");
  await app.waitFor("id:workspace-cleanup");
  expect(app.shows("id:workspace-cleanup >> text:1 小时后")).toBe(true);
  await app.press("id:workspace-cleanup");
  await app.waitFor("id:choice:6h");
  await app.press("id:choice:6h");
  await app.waitFor("text:call:cleanup mac-mini 6h");
  expect(app.shows("id:workspace-cleanup >> text:6 小时后")).toBe(true);
});

test("a rejected cleanup says so and keeps the old value; without the operation the group is gone", async () => {
  const failing = await start({ fail: "1" });
  await failing.press("id:machine-row:mac-mini");
  await failing.waitFor("id:workspace-cleanup");
  await failing.press("id:workspace-cleanup");
  await failing.waitFor("id:choice:off");
  await failing.press("id:choice:off");
  await failing.waitFor("id:workspace-cleanup-failed");
  expect(failing.shows("id:workspace-cleanup >> text:1 小时后")).toBe(true);
  const none = await start({ ops: "none" });
  await none.press("id:machine-row:mac-mini");
  await none.waitFor("id:settings-runtime:mac-mini:claude");
  expect(none.shows("id:machine-workspace")).toBe(false);
});

test("审批提醒 switches change the notifier and the row's value follows", async () => {
  const app = await start();
  await app.press("id:row:alerts");
  await app.waitFor("id:notify-enabled");
  expect(app.shows("id:notify-content")).toBe(true);
  await app.press("id:notify-content");
  await app.waitUntil(() => JSON.parse(app.storage()["bosun.notifications.v1"] ?? "null")?.showContent === true);
  await app.press("id:notify-enabled");
  await app.waitUntil(() => JSON.parse(app.storage()["bosun.notifications.v1"] ?? "null")?.enabled === false);
  // Switched off, the content switch is out of reach: dimmed for a screen reader too (the row is the switch, with its state).
  await expect(app.press("id:notify-content")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(JSON.parse(app.storage()["bosun.notifications.v1"] ?? "null")?.showContent).toBe(true);
  await app.press("id:mobile-back");
  await app.waitFor("id:row:alerts");
  expect(app.shows("id:row:alerts >> text:已关闭")).toBe(true);
});

test("the content switch waits for notifications to be on, and the system permission can be asked for", async () => {
  const app = await start({ permission: "default" });
  await app.press("id:row:alerts");
  await app.waitFor("id:notify-permission");
  await app.press("id:notify-permission");
  await app.waitFor("id:notify-enabled");
  await gone(app, "id:notify-permission");
});

test("聊天 pickers and switches write the preferences", async () => {
  const app = await start();
  await app.press("id:row:chat");
  await app.waitFor("id:chat-setting:duringRun");
  expect(app.shows("id:chat-setting:showSkills")).toBe(false);
  expect(app.shows("id:chat-setting:richInput")).toBe(false);
  expect(text(app)).not.toContain("技能");
  expect(text(app)).not.toContain("富文本");
  await app.press("id:chat-setting:syncDrafts");
  await app.press("id:chat-setting:duringRun");
  await app.waitFor("id:choice:queue");
  await app.press("id:choice:queue");
  await app.waitFor("id:chat-setting:duringRun >> text:排队");
  await app.press("id:mobile-back");
  await app.waitFor("id:row:chat >> text:排队 · 同步草稿");
});

test("聊天 offers the rest of the account preferences through the same sheet", async () => {
  const app = await start();
  await app.press("id:row:chat");
  await app.waitFor("id:chat-setting:showToolCalls");
  await app.press("id:chat-setting:showToolCalls");
  for (const id of ["all", "failures", "focus"]) await app.waitFor(`id:choice:${id}`);
  await app.press("id:choice:failures");
  await app.waitFor("id:chat-setting:showToolCalls >> text:隐藏成功的调用");
  await app.press("id:chat-setting:subtaskReplyTarget");
  await app.waitFor("id:choice:parent");
  await app.press("id:choice:parent");
  await app.waitFor("id:chat-setting:subtaskReplyTarget >> text:主线程");
  // 播报 is desktop-only: nothing on the iPhone reads it, so the page has no such row.
  expect(app.shows("id:chat-setting:announceReplies")).toBe(false);
  expect(app.texts().join("\n")).not.toContain("播报");
});

test("聊天 keeps the usage-limit settings reachable on the iPhone", async () => {
  const app = await start();
  await app.press("id:row:chat");
  await app.waitFor("id:limit-setting:remind");
  expect(app.texts().join("\n")).toContain("达到用量上限时");
  expect(app.texts().filter(text => text === "达到用量上限时").length).toBe(1);
  await app.waitFor("id:chat-setting:onLimit");
  await app.press("id:chat-setting:onLimit");
  await app.waitFor("id:choice:auto");
  await app.press("id:choice:auto");
  await app.waitFor("id:chat-setting:onLimit >> text:重置后自动继续");
  await app.press("id:limit-setting:subtasks");
  await app.press("id:limit-setting:remind");
});

test("the account page lists the devices; the current one cannot be removed and the removed one is apart", async () => {
  const app = await start();
  await app.press("id:account-row");
  await app.waitFor("id:settings-page:account");
  expect(app.shows("text:iPhone")).toBe(true);
  expect(app.shows("id:device:phone >> text:这台设备")).toBe(true);
  expect(above(app, "机器", "demo-linux")).toBe(true);
  expect(above(app, "已移除", "MacBook Air")).toBe(true);
  expect(app.shows("id:account-sync-status >> text:已开启")).toBe(true);
  expect(app.shows("id:account-recovery")).toBe(false);
  await app.press("id:device:phone");
  await app.waitFor("id:device-action:rename");
  expect(app.shows("id:device-action:security")).toBe(true);
  expect(app.shows("id:device-action:remove")).toBe(false);
});

test("renaming a device the account calls by the stand-in word starts empty and saves nothing until a name is typed", async () => {
  const app = await start({ placeholder: "1" });
  await app.press("id:account-row");
  await app.press("id:device:demo-linux");
  await app.waitFor("id:device-action:rename");
  await app.press("id:device-action:rename");
  await app.waitFor("id:rename-input");
  expect(app.value("id:rename-input")).toBe("");
  expect(app.enabled("id:rename-save")).toBe(false);
  await app.type("id:rename-input", "书房");
  expect(app.enabled("id:rename-save")).toBe(true);
  await app.press("id:rename-save");
  await app.waitFor("text:call:rename demo-linux 书房");
});

test("renaming a device saves the name through the account", async () => {
  const app = await start();
  await app.press("id:account-row");
  await app.press("id:device:mini");
  await app.waitFor("id:device-action:rename");
  await app.press("id:device-action:rename");
  await app.waitFor("id:rename-input");
  await app.clear("id:rename-input");
  await app.type("id:rename-input", "书房 Mac");
  await app.press("id:rename-save");
  await app.waitFor("text:call:rename mini 书房 Mac");
  await app.waitFor("id:device:mini >> text:书房 Mac");
});

test("the security code is shown for the device", async () => {
  const app = await start();
  await app.press("id:account-row");
  await app.press("id:device:demo-linux");
  await app.press("id:device-action:security");
  await app.waitFor("text:1A2B 3C4D 5E6F 7A8B");
  expect(app.shows("text:1A2B 3C4D 5E6F 7A8B")).toBe(true);
  await app.press("id:security-done");
  await gone(app, "text:1A2B 3C4D 5E6F 7A8B");
});

test("the second tap of a fast double tap on 移除设备 never reaches the 移除 pill drawn in its place; a later single press does", async () => {
  const app = await start();
  await app.press("id:account-row");
  await app.press("id:device:demo-linux");
  await app.press("id:device-action:remove");
  await app.waitFor("id:remove-sheet:confirm");
  // Two presses on the same point within 300 ms: the pill is disabled for the first ~700 ms of its step.
  await app.press("id:remove-sheet:confirm").catch(() => {});
  await app.press("id:remove-sheet:confirm").catch(() => {});
  expect(app.texts().some((line) => line.startsWith("call:remove"))).toBe(false);
  expect(app.shows("id:remove-sheet:confirm")).toBe(true);
  await app.wait(900);
  await app.press("id:remove-sheet:confirm");
  await app.waitFor("text:call:remove demo-linux");
});

test("the removal confirmation stays up after the actions sheet it replaced has gone, and 取消 still reaches", async () => {
  const app = await start();
  await app.press("id:account-row");
  await app.press("id:device:demo-linux");
  await app.press("id:device-action:remove");
  await app.waitFor("id:remove-sheet:confirm");
  // The first sheet reports its own close as it goes away: that must not take the confirmation with it.
  await app.wait(1500);
  expect(app.shows("id:remove-sheet:confirm")).toBe(true);
  expect(calls(app)).toEqual([]);
  await app.press("id:remove-sheet:cancel");
  await gone(app, "id:remove-sheet:confirm");
  expect(calls(app)).toEqual([]);
});

test("removing a device asks first: cancel changes nothing, the confirmation signs the removal", async () => {
  const app = await start();
  await app.press("id:account-row");
  await app.press("id:device:demo-linux");
  await app.press("id:device-action:remove");
  await app.waitFor("id:remove-sheet:confirm");
  expect(calls(app)).toEqual([]);
  expect(text(app)).toContain("它写入的 6 个线程将变为只读");
  await app.press("id:remove-sheet:cancel");
  await gone(app, "id:remove-sheet:confirm");
  expect(calls(app)).toEqual([]);
  await app.press("id:device:demo-linux");
  await app.press("id:device-action:remove");
  await app.waitFor("id:remove-sheet:confirm");
  await app.wait(800); // the confirmation takes only a press that began after its step settled
  await app.press("id:remove-sheet:confirm");
  await app.waitFor("text:call:remove demo-linux");
  await app.waitUntil(() => above(app, "已移除", "demo-linux"));
});

test("a removal says it is in progress, then the roster lists the device removed", async () => {
  const app = await start({ removal: "pending" });
  await app.press("id:account-row");
  await app.press("id:device:demo-linux");
  await app.press("id:device-action:remove");
  await app.wait(800); // the confirmation takes only a press that began after its step settled
  await app.press("id:remove-sheet:confirm");
  await app.waitFor("id:device-removing:demo-linux");
  expect(text(app)).toContain("正在移除…");
  // While it runs, the row is visible but has no press handler.
  await expect(app.press("id:device:demo-linux")).rejects.toThrow("no pressable view matches");
  expect(app.shows("id:device-actions")).toBe(false);
  await app.press("id:removal-release");
  await app.waitFor("id:device-group:removed >> id:device:demo-linux");
  expect(app.shows("id:device-group:machines >> id:device:demo-linux")).toBe(false);
  expect(app.shows("id:device-removing:demo-linux")).toBe(false);
});

test("a refused removal says why and the row keeps its actions, 移除 among them", async () => {
  const app = await start({ removal: "fork" });
  await app.press("id:account-row");
  await app.press("id:device:demo-linux");
  await app.press("id:device-action:remove");
  await app.wait(800); // the confirmation takes only a press that began after its step settled
  await app.press("id:remove-sheet:confirm");
  await app.waitFor("id:device-removal:demo-linux");
  expect(text(app)).toContain("移除未完成：设备列表出现分叉");
  expect(text(app)).not.toContain("点按重试");
  // The row opens the normal actions: rename and the security code stay reachable, and 移除 asks for the confirmation again.
  await app.press("id:device:demo-linux");
  await app.waitFor("id:device-actions");
  expect(app.shows("id:device-action:rename")).toBe(true);
  expect(app.shows("id:device-action:security")).toBe(true);
  await app.press("id:device-action:remove");
  await app.waitFor("id:remove-sheet:confirm");
  expect(text(app)).toContain("它写入的 6 个线程将变为只读");
});

test("a removal waiting on the roster clears when another device's removal lists it removed", async () => {
  const app = await start({ removal: "pending" });
  await app.press("id:account-row");
  await app.press("id:device:demo-linux");
  await app.press("id:device-action:remove");
  await app.wait(800); // the confirmation takes only a press that began after its step settled
  await app.press("id:remove-sheet:confirm");
  await app.waitFor("id:device-removing:demo-linux");
  await app.press("id:roster-remove");
  await app.waitUntil(() => !app.shows("id:device-removing:demo-linux"));
  await app.waitUntil(() => above(app, "已移除", "demo-linux"));
});

test("without a signed revocation the account page offers no removal", async () => {
  const app = await start({ removal: "none" });
  await app.press("id:account-row");
  await app.press("id:device:demo-linux");
  await app.waitFor("id:device-action:rename");
  expect(app.shows("id:device-action:remove")).toBe(false);
});

test("signing out asks first", async () => {
  const app = await start();
  await app.press("id:account-row");
  await app.press("id:account-signout");
  await app.waitFor("id:signout-sheet:confirm");
  expect(calls(app)).toEqual([]);
  await app.press("id:signout-sheet:cancel");
  await gone(app, "id:signout-sheet:confirm");
  expect(calls(app)).toEqual([]);
  await app.press("id:account-signout");
  await app.press("id:signout-sheet:confirm");
  await app.waitFor("text:call:signout");
});

test("privacy states the guarantees and the DSH report of each machine", async () => {
  const app = await start();
  await app.press("id:row:privacy");
  await app.waitFor("id:settings-page:privacy");
  for (const line of ["端到端加密", "设备密钥", "使用数据和崩溃报告", "不发送", "本机缓存"]) expect(text(app)).toContain(line);
  expect(app.shows("text:/relay.example.test/")).toBe(true);
  expect(text(app)).toContain("日志上传和遥测已关闭");
});

test("the import page shows each machine's report and says how to run it", async () => {
  const app = await start();
  await app.press("id:row:import");
  await app.waitFor("id:settings-page:import");
  expect(text(app)).toContain("bosun import t3");
  await app.waitFor("text:已导入条目");
  expect(app.shows("id:refresh-t3-report")).toBe(true);
});

test("every control of the settings pages is at least 44pt", async () => {
  const app = await start();
  let targets = await touchTargets(app, "row:import");
  for (const id of ["account-row", "machine-add", "machine-row:mac-mini", "row:alerts", "row:chat", "row:privacy", "row:import"]) expect(targets[id]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
  await app.press("id:row:alerts");
  await app.waitFor("id:notify-enabled");
  targets = await touchTargets(app, "notify-enabled");
  expect(targets["notify-enabled"]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
  await app.press("id:mobile-back");
  await app.press("id:row:chat");
  await app.waitFor("id:chat-setting:duringRun");
  targets = await touchTargets(app, "chat-setting:duringRun");
  expect(targets["chat-setting:syncDrafts"]).toBeDefined();
  expect(targets["chat-setting:duringRun"]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
  await app.press("id:mobile-back");
  await app.press("id:machine-row:mac-mini");
  await app.waitFor("id:workspace-cleanup");
  targets = await touchTargets(app, "workspace-cleanup");
  expect(targets["workspace-cleanup"]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
  await app.press("id:mobile-back");
  await app.press("id:account-row");
  await app.waitFor("id:device:mini");
  targets = await touchTargets(app, "device:mini");
  expect(targets["device:mini"]).toBeDefined();
  expect(targets["account-signout"]).toBeDefined();
  expect(undersized(targets)).toEqual([]);
});

test("every page renders in dark mode", async () => {
  const app = await start({}, "dark");
  expect(app.shows("id:account-row")).toBe(true);
  for (const row of ["row:alerts", "row:chat", "row:privacy", "row:import", "account-row", "machine-row:mac-mini"]) {
    await app.press(`id:${row}`);
    await app.waitFor("id:mobile-back");
    await app.press("id:mobile-back");
    await app.waitFor("id:settings-screen");
  }
});

test("the rename sheet asks before a changed name is dropped (#302)", async () => {
  const app = await start();
  await app.press("id:account-row");
  await app.press("id:device:mini");
  await app.waitFor("id:device-action:rename");
  await app.press("id:device-action:rename");
  await app.waitFor("id:rename-input");
  await app.type("id:rename-input", " 2");
  await app.press("id:rename-cancel");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-keep");
  await app.waitFor("id:rename-input");
  await app.press("id:rename-sheet:close");
  await app.waitFor("id:discard-confirm");
  await app.press("id:discard-discard");
  await gone(app, "id:rename-sheet");
  expect(app.shows("id:discard-confirm")).toBe(false);
});

// ---- 管理登录方式 on the iPhone ----

test("管理登录方式 is drawn on the account page only when the host supplied the port, and never opens a web page", async () => {
  const bare = await start();
  await bare.press("id:account-row");
  await bare.waitFor("id:settings-page:account");
  expect(bare.shows("id:account-manage-login")).toBe(false);

  const app = await start({ login: "1" });
  await app.press("id:account-row");
  await app.waitFor("id:settings-page:account");
  expect(app.shows("text:管理登录方式")).toBe(true);
  await app.press("id:account-manage-login");
  await app.waitFor("id:settings-page:login-methods");
  await app.waitFor("id:login-email-change");
  const body = app.texts().join("\n");
  for (const line of ["邮箱", "us***@example.test", "iCloud 钥匙串", "GitHub", "恢复码"]) expect(body).toContain(line);
  // The phone has no native passkey module: nothing offers to add one.
  expect(app.shows("id:login-passkey-add")).toBe(false);
  expect(app.shows("id:login-methods-page")).toBe(true);
});

test("on the iPhone a server without the endpoints, one that refuses the origin, and one that needs verification each say so in the page", async () => {
  const old = await start({ login: "unsupported" });
  await old.press("id:account-row");
  await old.press("id:account-manage-login");
  await old.waitFor("id:login-methods-unsupported");
  expect(old.texts().join("\n")).toContain("服务器版本不支持");

  const refused = await start({ login: "forbidden" });
  await refused.press("id:account-row");
  await refused.press("id:account-manage-login");
  await refused.waitFor("id:login-methods-forbidden");

  const verify = await start({ login: "reauth" });
  await verify.press("id:account-row");
  await verify.press("id:account-manage-login");
  await verify.waitFor("id:login-verify-dialog");
  // Back leaves the page and the account page is there again.
  await verify.press("id:login-verify-cancel");
  await verify.waitFor("id:login-verify-dialog", { state: "gone" });
  await verify.press("id:mobile-back");
  await verify.waitFor("id:settings-page:account");
});
