// Settings → 机器 → DSH 执行配置 (§8.6 `profiles`) on the scripted machine settings source (testing/MachineSettingsApp.tsx, `profiles`):
// one switch per rule, off by default, read from the machine's published profile policy; turning it on shows what the profile
// means and signs only after 允许; turning it off signs at once; "所有运行器" is said not to include it; a machine without profile
// subtasks offers no write. Headless: `nsh test NativeProfilePolicy.test.tsx`. The pure rules are tests/client-profiles.
import { expect, open, test } from "nsh/test";
import type { App } from "nsh/test";

const launch = (params: Record<string, string> = {}) =>
  open("./testing/MachineSettingsApp.tsx", { platform: "macos", width: 1440, height: 1600, host: { params }, clock: {} });
const sent = (app: App) => app.texts().filter(text => text.startsWith("call ")).map(text => text.slice(5));
const profilesCall = (source: string, profiles: string[], ifRevision = 4) =>
  JSON.stringify({ op: "machine_task_policy_set", machine: "mac-mini", patch: { profiles: { source, profiles } }, ifRevision });
const ready = async (params: Record<string, string>) => {
  const app = await launch(params);
  await app.waitFor("id:settings-machine-page");
  await app.waitFor("id:settings-intake-policy");
  return app;
};

test("one switch per rule, off by default, with the note that all runtimes does not include the profile", async () => {
  const app = await ready({ profiles: "1" });
  await app.waitFor("id:settings-intake-profile:default");
  // nsh's headless API cannot read a Switch's state: "off" shows as the press opening the confirmation that turns it on.
  expect(app.enabled("id:settings-intake-profile:default")).toBe(true);
  expect(app.enabled("id:settings-intake-profile:dev-vm")).toBe(true);
  await app.press("id:settings-intake-profile:dev-vm");
  await app.waitFor("id:settings-intake-profile-dialog");
  expect(sent(app)).toEqual([]);
  expect(app.texts().join("\n")).toContain("“所有运行器”不包含 DSH 执行配置");
  expect(app.texts().join("\n")).toContain("每次都要在这里单独批准");
});

test("turning it on shows the statement and signs only after 允许; 取消 sends nothing", async () => {
  const app = await ready({ profiles: "1" });
  await app.press("id:settings-intake-profile:default");
  await app.waitFor("id:settings-intake-profile-dialog");
  expect(sent(app)).toEqual([]);
  expect(app.texts().join("\n")).toContain("从不替你作答");
  await app.press("id:settings-intake-profile-cancel");
  await app.waitFor("id:settings-intake-profile-dialog", { state: "gone" });
  expect(sent(app)).toEqual([]);
  await app.press("id:settings-intake-profile:default");
  await app.waitFor("id:settings-intake-profile-dialog");
  await app.press("id:settings-intake-profile-confirm");
  await app.waitUntil(() => sent(app).length === 1);
  expect(sent(app)).toEqual([profilesCall("default", ["dsh_native_default"])]);
});

test("a peer rule that lists the profile shows it on; turning it off signs at once without a dialog", async () => {
  const app = await ready({ profiles: "peer" });
  await app.waitFor("id:settings-intake-profile:dev-vm");
  // "On" shows as the press signing the removal at once, with no confirmation.
  await app.press("id:settings-intake-profile:dev-vm");
  await app.waitUntil(() => sent(app).length === 1);
  expect(app.shows("id:settings-intake-profile-dialog")).toBe(false);
  expect(sent(app)).toEqual([profilesCall("dev-vm", [])]);
});

test("a machine without profile subtasks shows the switch disabled with why; a stale profile list cannot be signed", async () => {
  const plain = await ready({});
  expect(plain.shows("id:settings-intake-profile:default")).toBe(true);
  expect(plain.enabled("id:settings-intake-profile:default")).toBe(false);
  expect(plain.texts().join("\n")).toContain("需要更新后才能设置 DSH 执行配置");
  const stale = await ready({ profiles: "stale" });
  expect(stale.enabled("id:settings-intake-profile:default")).toBe(false);
});

test("a newer policy revision closes an open profile confirmation without sending", async () => {
  const app = await ready({ profiles: "1" });
  await app.press("id:settings-intake-profile:default");
  await app.waitFor("id:settings-intake-profile-dialog");
  await app.keyboard.press("alt+p");
  await app.waitFor("id:settings-intake-profile-dialog", { state: "gone" });
  expect(app.enabled("id:settings-intake-profile:default")).toBe(true);
  expect(sent(app)).toEqual([]);
});
