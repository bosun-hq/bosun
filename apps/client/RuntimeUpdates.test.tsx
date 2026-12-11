// Runtime CLI update hints (protocol §5.16) on the runtime rows, on a scripted machine (testing/RuntimeUpdatesApp.tsx):
//   nsh test RuntimeUpdates.test.tsx
// The command table, expiry rules, destination rules and the signed command are in tests/client-runtime-updates, which CI's
// `bun test` runs. This file checks the pages: what is drawn, the switch, the suggestion, and opening a terminal.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const launch = (params: Record<string, string> = {}) =>
  open("./testing/RuntimeUpdatesApp.tsx", { platform: "macos", width: 1440, height: 1100, host: { params }, clock: {} });
const ready = async (params: Record<string, string> = {}) => {
  const app = await launch(params);
  await app.waitFor("id:settings-runtime:mac-mini:claude");
  // The scripted connection finishes shortly after the first paint; before it nothing can be offered, so "absent" proves nothing.
  await app.wait(500);
  return app;
};
const sent = (app: App) => app.texts().filter(text => text.startsWith("call "));
const command = "npm install --global @anthropic-ai/claude-code@2.1.0";

for (const page of ["machines", "runtimes"]) test(`the ${page} page shows the offer, the command, its check line and Copy`, async () => {
  const app = await ready({ page });
  await app.waitFor("id:runtime-update-command:mac-mini:claude");
  expect(app.texts()).toContain(command);
  expect(app.shows("id:runtime-update-check:mac-mini:claude")).toBe(true);
  expect(app.shows("id:runtime-update-copy:mac-mini:claude")).toBe(true);
  await app.waitFor("id:runtime-update-terminal:mac-mini:claude");
});

test("a held release never shows a command", async () => {
  const app = await ready({ row: "held" });
  await app.waitFor("id:runtime-update-status:mac-mini:claude");
  expect(app.shows("id:runtime-update-command:mac-mini:claude")).toBe(false);
  expect(app.shows("id:runtime-update-docs:mac-mini:claude")).toBe(true);
});

test("a command expires on this device's clock with no new inventory", async () => {
  const app = await ready({ row: "expiring" });
  await app.waitFor("id:runtime-update-command:mac-mini:claude");
  await app.wait(61_000);
  await app.waitFor("id:runtime-update-command:mac-mini:claude", { state: "gone" });
  expect(app.shows("id:runtime-update-check:mac-mini:claude")).toBe(false);
  expect(app.texts()).toContain("上次检查失败，或结果已超过 7 天。");
});

test("the switch signs the change with the revision shown", async () => {
  const app = await ready({ checks: "off" });
  await app.press("id:settings-runtime-updates");
  await app.waitUntil(() => sent(app).length === 1);
  expect(sent(app)[0]).toBe(`call ${JSON.stringify({ op: "runtime_update_checks_set", machine: "mac-mini", enabled: true, ifRevision: 1 })}`);
});

test("the suggestion names the hosts, and 以后再说 dismisses it", async () => {
  const app = await ready({ checks: "off" });
  await app.waitFor("id:runtime-update-suggestion:mac-mini");
  expect(app.texts().some(text => text.includes("registry.npmjs.org") && text.includes("formulae.brew.sh"))).toBe(true);
  await app.press("id:runtime-update-suggestion-dismiss:mac-mini");
  await app.waitFor("id:runtime-update-suggestion:mac-mini", { state: "gone" });
  expect(sent(app)).toEqual([]);
});

test("the operator's switch and an older machine offer no switch and no suggestion", async () => {
  const operator = await ready({ checks: "operator" });
  await operator.waitFor("id:settings-runtime-updates-operator-off");
  expect(operator.shows("id:settings-runtime-updates")).toBe(false);
  const older = await ready({ checks: "none" });
  expect(older.shows("id:settings-runtime-updates")).toBe(false);
  expect(older.shows("id:runtime-update-suggestion:mac-mini")).toBe(false);
});

const openSheet = async (app: App) => {
  await app.press("id:runtime-update-terminal:mac-mini:claude");
  await app.waitFor("id:settings-runtime-terminal");
};

test("the sheet names the machine and project, then opens a terminal without typing into it", async () => {
  const app = await ready();
  await openSheet(app);
  expect(app.texts()).toContain("机器：Mac mini");
  expect(app.texts()).toContain("pay-gateway");
  await app.press("id:settings-runtime-terminal-open");
  await app.waitFor("id:terminal-dock >> id:terminal-view");
  await app.waitFor("id:terminal-tab:tab_1");
  await app.wait(500);
  expect(app.count("id:terminal-tab:tab_2")).toBe(0);
  expect(app.texts()).toContain("input 0");
});

test("a thread that already has a terminal gets exactly one more", async () => {
  const app = await ready();
  await openSheet(app);
  await app.press("id:settings-runtime-terminal-open");
  await app.waitFor("id:terminal-tab:tab_1");
  await app.keyboard.press("alt+s");
  await app.waitFor("id:runtime-update-terminal:mac-mini:claude");
  await openSheet(app);
  await app.press("id:settings-runtime-terminal-open");
  await app.waitFor("id:terminal-tab:tab_2");
  await app.wait(500);
  expect(app.count("id:terminal-tab:tab_3")).toBe(0);
  expect(app.texts()).toContain("input 0");
});

test("a destination that changed keeps Copy only", async () => {
  const app = await ready();
  await openSheet(app);
  await app.keyboard.press("alt+g");
  await app.press("id:settings-runtime-terminal-open");
  await app.waitFor("id:settings-runtime-terminal-changed");
  expect(app.shows("id:settings-runtime-terminal-copy")).toBe(true);
  expect(app.shows("id:terminal-dock")).toBe(false);
});

// What a refused terminal says is the terminal's own business (§5.12), unchanged by this feature. Today only `denied` has its
// own words on screen; the other refusals are retried and end in the generic line. Whatever it says, nothing is typed.
for (const error of ["denied", "terminal_denied", "terminal_disabled", "terminal_unpinned"]) test(`a ${error} refusal is the terminal's own, and nothing is typed`, async () => {
  const app = await ready({ error });
  await openSheet(app);
  await app.press("id:settings-runtime-terminal-open");
  await app.waitFor("id:terminal-view");
  await app.wait(60_000);
  expect(error === "denied" ? app.shows("id:terminal-access-allow") || app.shows("id:terminal-access-instruction")
    : app.shows("id:terminal-status")).toBe(true);
  expect(app.texts()).toContain("input 0");
});

const nowhere: Record<string, string>[] = [{ policy: "disabled" }, { projects: "0" }];
for (const params of nowhere) test(`with no destination (${JSON.stringify(params)}) there is only Copy`, async () => {
  const app = await ready(params);
  await app.waitFor("id:runtime-update-copy:mac-mini:claude");
  expect(app.shows("id:runtime-update-terminal:mac-mini:claude")).toBe(false);
});

test("the phone shows the same lines and offers Copy only", async () => {
  const app = await open("./testing/RuntimeUpdatesApp.tsx", { platform: "ios", width: 390, height: 844, host: { params: { page: "mobile" } }, clock: {} });
  await app.waitFor("id:runtime-update-command:mac-mini:claude");
  expect(app.shows("id:runtime-update-copy:mac-mini:claude")).toBe(true);
  expect(app.shows("id:runtime-update-terminal:mac-mini:claude")).toBe(false);
});
