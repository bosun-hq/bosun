import { expect, open, test } from "nsh/test";

const permissions = (params: Record<string, string> = { permissions: "1" }) =>
  open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000, host: { params } });

test("without machine support the page explains how to enable each capability", async () => {
  const app = await open("./testing/SettingsTestApp.tsx", { platform: "macos", width: 1440, height: 1000 });
  await app.waitFor("id:settings-nav:runtimes");
  await app.wait(200);
  await app.press("id:settings-nav:permissions");
  expect(app.shows("id:settings-permissions-page")).toBe(false);
  expect(app.texts()).toContain("连接支持审批规则的机器后，可在这里管理规则。");
  await app.press("id:settings-tab:mcp");
  expect(app.texts()).toContain("连接上报 MCP 服务器的机器后，可在这里管理工具权限。");
});

test("a machine that advertises nothing is not listed, even when others are", async () => {
  const app = await permissions();
  await app.press("id:settings-nav:permissions");
  await app.waitFor("id:settings-permissions-page");
  const texts = app.texts();
  expect(texts).toContain("Mac mini");
  expect(texts).toContain("dev-vm");
  expect(texts).not.toContain("MacBook Pro");
});

test("rules are grouped by machine and project with their source, never a device id", async () => {
  const app = await permissions();
  await app.press("id:settings-nav:permissions");
  await app.waitFor("id:permission-rule:r1");
  const text = app.texts().join("\n");
  expect(app.shows("id:permission-group:mac-mini:prj_bosun")).toBe(true);
  expect(app.shows("id:permission-group:mac-mini:machine")).toBe(true);
  expect(text).toContain("bosun");
  expect(text).toContain("所有项目");
  expect(text).toContain("Bash(bun test:*)");
  expect(text).toContain("编辑 src/**");
  expect(text).toContain("来自 这台 Mac · 11 月 25 日 14:32");
  expect(text).toContain("来自 demo-linux · 11 月 24 日 09:05");
  expect(text).toContain("来自 MacBook Pro · 11 月 20 日 18:40");
  expect(text).toContain("来自 iPhone 16 · 11 月 22 日 07:45");
  expect(text).not.toMatch(/dev_|fake-device|未提供|尚未|未接入|未知|暂不|不可用/);
  for (const word of ["允许", "询问", "拒绝"]) expect(text).toContain(word);
});

test("revoking a rule removes its row, and only that row", async () => {
  const app = await permissions();
  await app.press("id:settings-nav:permissions");
  await app.waitFor("id:permission-rule:r3");
  await app.press("id:permission-revoke:r3");
  await app.wait(100);
  expect(app.shows("id:permission-rule:r3")).toBe(false);
  expect(app.shows("id:permission-rule:r4")).toBe(true);
  expect(app.shows("id:permission-rule:r1")).toBe(true);
  expect(app.shows("id:permission-group:mac-mini:machine")).toBe(true);
  await app.press("id:permission-revoke:r4");
  await app.press("id:permission-revoke:r8");
  await app.wait(100);
  // An empty group is not shown.
  expect(app.shows("id:permission-group:mac-mini:machine")).toBe(false);
});

test("a remembered approval and a derived MCP trust are listed without a pattern, with their scope, and are revoked by id", async () => {
  const app = await permissions();
  await app.press("id:settings-nav:permissions");
  await app.waitFor("id:permission-rule:r7");
  const text = app.texts().join("\n");
  expect(text).toContain("精确批准");
  expect(text).toContain("github 的只读工具");
  expect(text).toContain("来自 demo-linux · 11 月 23 日 16:20");
  expect(app.shows("id:permission-group:mac-mini:prj_bosun >> id:permission-rule:r7")).toBe(true);
  expect(app.shows("id:permission-group:mac-mini:machine >> id:permission-rule:r8")).toBe(true);
  // Neither has an edit affordance.
  expect(app.shows("id:permission-edit:r7")).toBe(false);
  expect(app.shows("id:permission-edit:r8")).toBe(false);
  await app.press("id:permission-revoke:r7");
  await app.press("id:permission-revoke:r8");
  await app.wait(100);
  expect(app.shows("id:permission-rule:r7")).toBe(false);
  expect(app.shows("id:permission-rule:r8")).toBe(false);
  expect(app.shows("id:permission-rule:r1")).toBe(true);
});

test("default mode is the account setting, offering the modes some runtime offers up to its cap", async () => {
  const app = await permissions();
  await app.press("id:settings-nav:permissions");
  await app.waitFor("id:permission-default >> text:需审批");
  await app.press("id:permission-default");
  for (const mode of ["read_only", "approval_required", "auto_edit", "full_access"]) await app.waitFor(`id:permission-default:${mode}`);
  await app.press("id:permission-default:auto_edit");
  await app.waitFor("id:permission-default >> text:自动编辑");
  // It is one account value, not one per machine.
  expect(app.shows("id:permission-default:mac-mini")).toBe(false);
});

test("a capped machine does not offer the modes above its cap and rules it does not advertise stay out", async () => {
  const app = await permissions({ permissions: "capped" });
  await app.press("id:settings-nav:permissions");
  await app.waitFor("id:permission-default");
  await app.press("id:permission-default");
  await app.waitFor("id:permission-default:approval_required");
  expect(app.shows("id:permission-default:auto_edit")).toBe(false);
  expect(app.shows("id:permission-default:full_access")).toBe(false);
  expect(app.shows("id:permission-rule:r6")).toBe(false);
  expect(app.shows("id:permission-rule:r1")).toBe(true);
});

test("no runtime advertises rules: no rule editor", async () => {
  const app = await permissions({ permissions: "norules" });
  await app.waitFor("id:settings-nav:runtimes");
  await app.wait(200);
  await app.press("id:settings-nav:permissions");
  expect(app.shows("id:settings-permissions-page")).toBe(false);
  expect(app.texts()).toContain("连接支持审批规则的机器后，可在这里管理规则。");
});

test("session rules are in their own section and can only be revoked", async () => {
  const app = await permissions();
  await app.press("id:settings-nav:permissions");
  await app.waitFor("id:permission-rule:r5");
  expect(app.texts()).toContain("本会话");
  expect(app.shows("id:permission-group:mac-mini:machine >> id:permission-rule:r5")).toBe(false);
  expect(app.shows("id:permission-group:mac-mini:prj_bosun >> id:permission-rule:r5")).toBe(false);
  await app.press("id:permission-revoke:r5");
  await app.wait(100);
  expect(app.shows("id:permission-rule:r5")).toBe(false);
  expect(app.texts()).not.toContain("本会话");
});
