// The composer's permission mode picker: only advertised modes under the cap, a change that waits while the
// thread is not idle and goes out when it is, the one-time 完全放行 confirmation, and the legacy pill without caps.
//   nsh test ModePicker.test.tsx
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";
import { LEGACY_OF, PERMISSION_OF, effectiveMode } from "./src/data/modes";
import { modeView, newThreadMode, parseMode, shownModeLabel } from "./src/data/modePicker";
import { createFakePermissions } from "./src/data/fakePermissions";
import { PERMISSION_MODES } from "./src/data/permissions";

const start = async (): Promise<App> => {
  const app = await open("./testing/ModePickerApp.tsx", { platform: "macos", width: 900, height: 520 });
  await app.waitFor("text:同步代码并查看工单");
  await app.waitFor("id:composer");
  return app;
};
const options = (app: App) => PERMISSION_MODES.filter((mode) => app.shows(`id:mode-option:${mode}`));
const pill = (app: App, label: string) => app.shows(`id:mode >> text:${label}`);
const sent = (app: App, modes: string) => app.shows(`text:sent:${modes}`);

test("the menu lists the four modes the machine advertises", async () => {
  const app = await start();
  expect(pill(app, "需审批")).toBe(true);
  await app.press("id:mode");
  await app.waitFor("id:mode-option:read_only");
  expect(options(app)).toEqual(["read_only", "approval_required", "auto_edit", "full_access"]);
  expect(app.shows("id:mode-option:full_access >> text:完全放行")).toBe(true);
});

test("a cap hides the modes above it, and a mode the machine does not advertise is not offered", async () => {
  const app = await start();
  await app.press("id:cap-auto-edit");
  await app.press("id:mode");
  await app.waitFor("id:mode-option:auto_edit");
  expect(options(app)).toEqual(["read_only", "approval_required", "auto_edit"]);
  await app.keyboard.press("escape");
  await app.press("id:cap-approval");
  await app.press("id:mode");
  await app.waitFor("id:mode-option:read_only");
  expect(options(app)).toEqual(["read_only", "approval_required"]);
  await app.keyboard.press("escape");
  await app.press("id:drop-read-only");
  await app.press("id:mode");
  await app.waitFor("id:mode-option:approval_required");
  expect(options(app)).toEqual(["approval_required"]);
});

test("a machine without caps shows a static label and becomes interactive when caps arrive", async () => {
  const app = await start();
  await app.press("id:no-caps");
  expect(pill(app, "需审批")).toBe(true);
  expect(app.shows("id:mode-fixed")).toBe(true);
  expect(options(app)).toEqual([]);
  await app.press("id:cap-auto-edit");
  await app.waitFor("id:mode-fixed", { state: "gone" });
  await app.press("id:mode");
  await app.waitFor("id:mode-option:auto_edit");
});

test("on an idle thread the change goes out at once and shows the effective mode", async () => {
  const app = await start();
  await app.press("id:mode");
  await app.press("id:mode-option:auto_edit");
  await app.waitFor("id:mode >> text:自动编辑");
  expect(pill(app, "待切换 自动编辑")).toBe(false);
  expect(sent(app, "auto_edit")).toBe(true);
});

test("during a run a change waits as pending and goes out when the thread is idle", async () => {
  const app = await start();
  await app.press("id:run");
  await app.press("id:mode");
  await app.press("id:mode-option:auto_edit");
  await app.waitFor("id:mode >> text:待切换 自动编辑");
  expect(sent(app, "")).toBe(true);
  await app.press("id:mode");
  await app.waitFor("id:mode-waiting");
  expect(app.shows("text:将在本轮结束后切换")).toBe(true);
  await app.keyboard.press("escape");
  await app.waitFor("id:mode >> text:自动编辑");
  expect(pill(app, "待切换 自动编辑")).toBe(false);
  expect(sent(app, "auto_edit")).toBe(true);
});

test("a busy answer keeps the change pending and retries at the next idle moment", async () => {
  const app = await start();
  await app.press("id:busy");
  await app.press("id:mode");
  await app.press("id:mode-option:auto_edit");
  await app.waitFor("text:sent:auto_edit");
  expect(pill(app, "待切换 自动编辑")).toBe(true);
  await app.press("id:not-busy");
  await app.press("id:run");
  await app.waitFor("text:sent:auto_edit,auto_edit");
  await app.waitFor("id:mode >> text:自动编辑");
  expect(pill(app, "待切换 自动编辑")).toBe(false);
});

test("the pill never shows a mode above the cap, whatever the thread reports", async () => {
  const app = await start();
  await app.press("id:report-full");
  await app.waitFor("id:mode >> text:完全放行");
  await app.press("id:cap-approval");
  await app.waitFor("id:mode >> text:需审批");
  expect(pill(app, "完全放行")).toBe(false);
});

test("完全放行 asks once per thread, and cancel changes nothing", async () => {
  const app = await start();
  await app.press("id:mode");
  await app.press("id:mode-option:full_access");
  await app.waitFor("id:mode-full-confirm");
  expect(app.shows("text:Codex 将关闭沙箱，可运行命令、修改项目外的文件，不再逐条询问。")).toBe(true);
  await app.press("id:mode-full-cancel");
  await app.wait(200);
  expect(app.shows("id:mode-full-confirm")).toBe(false);
  expect(pill(app, "需审批")).toBe(true);
  expect(sent(app, "")).toBe(true);
  await app.press("id:mode");
  await app.press("id:mode-option:full_access");
  await app.press("id:mode-full-confirm");
  await app.waitFor("id:mode >> text:完全放行");
  // Down and back up in this thread: no second dialog.
  await app.press("id:mode");
  await app.press("id:mode-option:auto_edit");
  await app.waitFor("id:mode >> text:自动编辑");
  await app.press("id:mode");
  await app.press("id:mode-option:full_access");
  await app.waitFor("id:mode >> text:完全放行");
  expect(app.shows("id:mode-full-confirm")).toBe(false);
  expect(sent(app, "full_access,auto_edit,full_access")).toBe(true);
});

test("the menu works from the keyboard", async () => {
  const app = await start();
  await app.press("id:mode");
  await app.waitFor("id:mode-option:read_only");
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("id:mode >> text:自动编辑");
  await app.press("id:mode");
  await app.waitFor("id:mode-option:read_only");
  await app.keyboard.press("escape");
  await app.wait(300);
  expect(options(app)).toEqual([]);
});

test("a refused change leaves the mode as it was and says so", async () => {
  const app = await start();
  await app.press("id:refuse-mode");
  await app.press("id:mode");
  await app.press("id:mode-option:auto_edit");
  await app.waitFor("text:无法切换模式，当前模式未改变");
  expect(pill(app, "需审批")).toBe(true);
});

test("modes read in either vocabulary, and only narrow", () => {
  expect(parseMode("只读")).toBe("read_only");
  expect(parseMode("自动")).toBe("auto_edit");
  expect(parseMode("auto")).toBe("auto_edit");
  expect(parseMode("完全放行")).toBe("full_access");
  expect(parseMode("bogus")).toBeNull();
  const caps = createFakePermissions(["m"]).caps("m", "claude")!;
  const capped = { ...caps, cap: "approval_required" as const };
  expect(shownModeLabel("完全放行", capped)).toBe("需审批");
  expect(shownModeLabel("完全放行", null)).toBe("完全放行");
  expect(shownModeLabel("自动", null)).toBe("自动");
  expect(modeView("完全放行", capped)?.effective).toBe("approval_required");
  expect(modeView("需审批", capped, "full_access")?.pending).toBeNull();
  expect(modeView("需审批", caps, "full_access")?.shown).toBe("full_access");
  expect(modeView("bogus", caps)?.effective).toBe("read_only");
  expect(modeView("需审批", null)).toBeNull();
  expect(newThreadMode(caps)).toBe("approval_required");
  expect(newThreadMode({ ...caps, cap: "read_only" })).toBe("read_only");
});

test("plan review and incoming tasks keep the three-mode ranks and read a new-vocabulary cap as a cap", () => {
  const offered = ["只读", "需审批", "自动"];
  expect(effectiveMode("自动", offered, { writerCap: "需审批" })).toBe("需审批");
  expect(effectiveMode("自动", offered, { writerCap: "自动编辑" })).toBe("自动");
  expect(effectiveMode("自动", offered, { writerCap: "full_access" })).toBe("自动");
  expect(effectiveMode("自动", offered, { writerCap: "read_only" })).toBe("只读");
  expect(effectiveMode("自动", offered, { writerCap: "自动编辑", child: { ceiling: "approval_required" } })).toBe("需审批");
  expect(LEGACY_OF.auto_edit).toBe("自动");
  expect(LEGACY_OF.full_access).toBe("完全放行");
  expect(PERMISSION_OF["自动"]).toBe("auto_edit");
});
