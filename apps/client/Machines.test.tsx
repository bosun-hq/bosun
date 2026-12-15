// Settings → 机器 (Desktop-Settings board) and 运行时, on synthetic inventories (testing/MachinesTestApp.tsx):
//   nsh test Machines.test.tsx
import { expect, open, test } from "nsh/test";
import { cleanupOptions, machineStatus, resetText } from "./src/ui/settings/machine-model";

const unwired = /未提供|尚未|未接入|未知|暂不|不可用|unknown/i;
// Board controls and sections of the machine page. The runtimes page has none of them.
const withoutOperation = ["重命名", "安装说明", "接单权限", "自动接受来自", "移除这台机器", "移除…", "bosun project add"];
const launch = (params: Record<string, string> = {}) =>
  open("./testing/MachinesTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params } });

test("reset text is hours and minutes, days only for long windows", () => {
  const now = 1_000_000;
  expect(resetText(now + 232 * 60000, now)).toBe("3 小时 52 分钟后重置");
  expect(resetText(now + 120 * 60000, now)).toBe("2 小时后重置");
  expect(resetText(now + 59 * 60000, now)).toBe("59 分钟后重置");
  expect(resetText(now + 1, now)).toBe("1 分钟后重置");
  expect(resetText(now + 4 * 1440 * 60000 + 3 * 60 * 60000 + 5 * 60000, now)).toBe("4 天 3 小时后重置");
});

test("status line joins only the facts that are known", () => {
  expect(machineStatus({ online: true, lastSeen: "刚刚", os: "macOS" })).toBe("在线 · 最后通信刚刚 · macOS");
  expect(machineStatus({ online: false, lastSeen: "2 小时前", os: "Linux" })).toBe("离线 · 最后通信2 小时前 · Linux");
  expect(machineStatus({ online: false, presenceUnknown: true, lastSeen: "" })).toBe("");
  expect(cleanupOptions.map(option => option.value)).toEqual(["off", "1h", "2h", "6h", "24h"]);
});

test("the machine page keeps header, intake and removal together, with the unread ones disabled", async () => {
  const app = await launch();
  await app.waitFor("id:settings-machine-page");
  const texts = app.texts();
  expect(texts).toContain("Mac mini");
  expect(texts).toContain("在线 · 最后通信刚刚 · macOS");
  expect(app.shows("id:settings-runtime:mac-mini:claude")).toBe(false);
  for (const text of ["重命名", "接单权限", "自动接受来自", "移除这台机器", "移除…", "接受其他机器派来的任务", "子任务最高运行模式", "允许的工作目录"]) {
    expect(texts).toContain(text);
  }
  expect(texts).toContain("审批只认你客户端设备的签名，父 Agent 和服务端都不能代你批准。");
  // This fixture's machines advertise no machineSettings and its client cannot sign them: drawn as the board has them, never active, never a made-up value (the bound controls are in MachineSettings.test.tsx).
  for (const id of ["settings-machine-rename", "settings-machine-remove"]) {
    expect(app.enabled(`id:${id}`)).toBe(false);
  }
  expect(app.shows("id:settings-intake-policy >> text:—")).toBe(true);
  // An unread auto-accept policy is a dash, never an off switch.
  expect(app.shows("id:settings-intake-auto:macbook")).toBe(true);
  expect(texts.filter(text => text === "—").length).toBe(6);
  expect(app.shows("id:settings-intake-auto:mac-mini")).toBe(false);
  expect(texts.join("\n")).not.toMatch(unwired);
});

test("workspace cleanup is wired to the signed setting", async () => {
  const app = await launch();
  await app.waitFor("id:settings-workspace-cleanup");
  expect(app.texts()).toContain("工作区");
  expect(app.texts()).toContain("自动清理隔离工作区");
  await app.waitFor("id:settings-workspace-cleanup >> text:1 小时后");
  await app.press("id:settings-workspace-cleanup");
  await app.press("id:settings-workspace-cleanup:2h");
  await app.waitFor("id:settings-workspace-cleanup >> text:2 小时后");
  expect(app.texts()).toContain("mac-mini:2h");
  expect(app.shows("id:settings-workspace-cleanup-failed")).toBe(false);
});

test("a rejected cleanup change restores the reported value and says so", async () => {
  const app = await launch({ fail: "1" });
  await app.waitFor("id:settings-workspace-cleanup");
  await app.press("id:settings-workspace-cleanup");
  await app.press("id:settings-workspace-cleanup:off");
  await app.waitFor("id:settings-workspace-cleanup-failed");
  await app.waitFor("id:settings-workspace-cleanup >> text:1 小时后");
});

test("without a signing client the cleanup row and its section are not drawn", async () => {
  const app = await launch({ ops: "none" });
  await app.waitFor("id:settings-machine-page");
  expect(app.shows("id:settings-workspace-cleanup")).toBe(false);
  expect(app.shows("text:工作区")).toBe(false);
  expect(app.shows("id:settings-runtime:mac-mini:claude")).toBe(false);
  await app.press("id:settings-nav:runtimes");
  expect(app.shows("id:settings-runtime:mac-mini:claude")).toBe(true);
});

test("a machine that reported no inventory has a header and no sections", async () => {
  const app = await launch({ machine: "dev-vm" });
  await app.waitFor("id:settings-machine-page");
  expect(app.texts()).toContain("dev-vm");
  expect(app.texts()).toContain("在线 · 最后通信刚刚 · Linux");
  expect(app.shows("id:settings-runtime:dev-vm:claude")).toBe(false);
  expect(app.shows("text:工作区")).toBe(false);
  expect(app.shows("id:settings-workspace-cleanup")).toBe(false);
});

test("an offline machine keeps its facts but offers no cleanup change", async () => {
  const app = await launch({ machine: "macbook" });
  await app.waitFor("id:settings-machine-page");
  const texts = app.texts();
  expect(texts).toContain("离线 · 最后通信2 小时前 · macOS");
  expect(app.shows("id:settings-workspace-cleanup")).toBe(false);
  await app.press("id:settings-nav:runtimes");
  expect(app.texts()).toContain("2.1.300");
  expect(app.texts()).toContain("未登录");
  expect(app.texts()).toContain("0.9.1");
  // DSH is the only runtime missing from this inventory.
  expect(app.shows("id:settings-runtime:macbook:dsh")).toBe(false);
  expect(app.shows("id:settings-workspace-cleanup")).toBe(false);
  expect(app.shows("text:工作区")).toBe(false);
  expect(texts.join("\n")).not.toMatch(unwired);
});

test("a machine with unknown presence shows its name without a status line", async () => {
  const app = await launch({ machine: "relay-down" });
  await app.waitFor("id:settings-machine-page");
  expect(app.texts()).toContain("demo-linux");
  expect(app.shows("id:settings-machine-status")).toBe(false);
  expect(app.shows("id:settings-runtime:relay-down:claude")).toBe(false);
});

test("runtimes page has a selector for reporting machines, and owns runtime details", async () => {
  const app = await launch({ page: "runtimes" });
  await app.waitFor("id:settings-runtimes-page");
  const texts = app.texts();
  expect(texts).toContain("Mac mini");
  expect(app.shows("id:settings-runtime:macbook:codex")).toBe(false);
  // dev-vm and demo-linux reported no inventory.
  expect(texts).not.toContain("dev-vm");
  expect(texts).not.toContain("demo-linux");
  expect(app.shows("id:settings-runtime:mac-mini:claude")).toBe(true);
  expect(texts).toContain("Claude Code");
  expect(texts).toContain("2.1.323");
  expect(texts.join(" ")).toContain("剩余 96%");
  expect(app.shows("id:settings-runtime:mac-mini:codex")).toBe(false);
  expect(app.shows("id:settings-runtime:mac-mini:dsh")).toBe(false);
  await app.press("id:settings-runtime:mac-mini:claude");
  await app.waitFor("id:runtime-detail:claude");
  await app.press("id:settings-runtime:mac-mini:claude");
  expect(app.shows("id:runtime-detail:claude")).toBe(false);
  await app.press("id:runtime-machine:macbook");
  await app.press("id:settings-runtime:macbook:codex");
  await app.waitFor("id:runtime-detail:codex");
  expect(app.shows("id:settings-runtime:mac-mini:claude")).toBe(false);
  expect(app.shows("id:settings-workspace-cleanup")).toBe(false);
  for (const text of withoutOperation) expect(app.shows(`text:${text}`)).toBe(false);
  expect(texts.join("\n")).not.toMatch(unwired);
});
