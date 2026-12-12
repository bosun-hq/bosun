// What the iPhone settings pages say, from facts only: each line is built when the data says it and left out otherwise.
import type { RuntimeSummary } from "@bosun/identity";
import { expect, test } from "nsh/test";
import {
  accountSummary, chatSummary, deviceDetail, deviceGroups, hasAccount, machinePresenceText, machineRowText, privacyText, runtimeFacts, runtimeSection,
} from "./src/ui/mobile/settings/settingsModel";

const NOW = 1_000_000_000_000;
const claude: RuntimeSummary = {
  id: "claude", version: "2.1.323", login: "logged_in", accountCount: 1,
  limits: [{ window: "five_hour", remaining: 0.96, limited: false, resetAt: NOW + 232 * 60_000 }],
};
const dsh: RuntimeSummary = { id: "dsh", version: null, login: "logged_in", accountCount: 1, privacy: { sessionLogUpload: false, telemetry: false }, limits: [] };

test("a machine row names presence and only the usable runtimes, and how long an offline machine has been away", () => {
  expect(machineRowText({ online: true, lastSeen: "刚刚", runtimes: [dsh, claude] })).toBe("在线 · Claude Code");
  expect(machineRowText({ online: true, lastSeen: "", runtimes: [{ ...dsh, profiles: ["dsh_native_default"] }, claude] })).toBe("在线 · Claude Code、DSH");
  expect(machineRowText({ online: true, lastSeen: "", runtimes: [{ ...claude, login: "unknown" }] })).toBe("在线");
  expect(machineRowText({ online: true, lastSeen: "刚刚", runtimes: null })).toBe("在线");
  expect(machineRowText({ online: false, lastSeen: "2 小时前" })).toBe("离线 2 小时");
  expect(machineRowText({ online: false, lastSeen: "3 天前" })).toBe("离线 3 天");
  // Nothing says how long: nothing is claimed.
  expect(machineRowText({ online: false, lastSeen: "" })).toBe("离线");
  expect(machineRowText({ online: false, lastSeen: "刚刚" })).toBe("离线");
  // A live directory with the relay down has no presence at all.
  expect(machineRowText({ online: false, presenceUnknown: true, lastSeen: "", runtimes: [claude] })).toBe("Claude Code");
});

test("the presence line under a machine's name", () => {
  expect(machinePresenceText({ online: true, lastSeen: "刚刚" })).toBe("在线 · 刚刚");
  expect(machinePresenceText({ online: false, lastSeen: "2 小时前" })).toBe("离线 · 2 小时前");
  expect(machinePresenceText({ online: false, presenceUnknown: true, lastSeen: "" })).toBe("");
});

test("a runtime shows version, login, DSH's privacy line and a quota only while it is current", () => {
  const facts = runtimeFacts({ runtimes: [claude, dsh] }, "claude", NOW);
  expect(facts).toMatchObject({ installed: true, version: "2.1.323", login: "已登录" });
  expect(facts.quota).toEqual({ remaining: 0.96, text: "剩余 96%，3 小时 52 分钟后重置" });
  expect(runtimeFacts({ runtimes: [claude] }, "claude", NOW + 300 * 60_000).quota).toBeUndefined();
  expect(runtimeFacts({ runtimes: [claude, dsh] }, "dsh", NOW).privacy).toBe("日志上传和遥测已关闭");
  expect(runtimeFacts({ runtimes: [claude] }, "claude", NOW).privacy).toBeUndefined();
  expect(runtimeFacts({ runtimes: [claude] }, "codex", NOW)).toEqual({ id: "codex", name: "Codex", installed: false });
  expect(runtimeFacts({ runtimes: [{ ...claude, login: "unknown" }] }, "claude", NOW).login).toBeUndefined();
});

test("the runtime group exists only once the machine has reported an inventory", () => {
  expect(runtimeSection({ runtimes: null }, NOW)).toEqual([]);
  expect(runtimeSection({}, NOW)).toEqual([]);
  expect(runtimeSection({ runtimes: [claude] }, NOW).map((entry) => `${entry.id}:${entry.installed}`)).toEqual(["claude:true", "dsh:false", "codex:false"]);
});

test("the privacy line says only what the machine reported", () => {
  expect(privacyText({ sessionLogUpload: false, telemetry: false })).toBe("日志上传和遥测已关闭");
  expect(privacyText({ sessionLogUpload: true, telemetry: true })).toBe("日志上传和遥测已开启");
  expect(privacyText({ sessionLogUpload: false, telemetry: true })).toBe("日志上传已关闭，遥测已开启");
  expect(privacyText({ telemetry: false })).toBe("遥测已关闭");
  expect(privacyText({})).toBeUndefined();
  expect(privacyText(undefined)).toBeUndefined();
});

test("the account summary counts devices that are not removed and says the recovery code only when it is saved", () => {
  const devices = [{ id: "a", name: "a", kind: "client" as const }, { id: "b", name: "b", kind: "machine" as const }, { id: "c", name: "c", kind: "client" as const, removed: "11 月 2 日" }];
  expect(accountSummary({ devices, recoverySaved: "11 月 25 日" })).toBe("2 台设备 · 恢复码已保存");
  expect(accountSummary({ devices })).toBe("2 台设备");
  expect(accountSummary({ recoverySaved: "11 月 25 日" })).toBe("恢复码已保存");
  expect(accountSummary({})).toBe("");
});

test("the account row is drawn only when the account says who it is or lists a device", () => {
  expect(hasAccount(undefined)).toBe(false);
  expect(hasAccount({})).toBe(false);
  expect(hasAccount({ devices: [{ id: "a", name: "a", kind: "client", removed: "x" }] })).toBe(false);
  expect(hasAccount({ email: "us***@example.test" })).toBe(true);
  expect(hasAccount({ devices: [{ id: "a", name: "a", kind: "client" }] })).toBe(true);
});

test("devices fall into clients, machines and removed; the removed one says when", () => {
  const groups = deviceGroups([
    { id: "a", name: "a", kind: "client", platform: "iOS 20.1", added: "10 月 20 日" },
    { id: "b", name: "b", kind: "machine" },
    { id: "c", name: "c", kind: "client", removed: "11 月 2 日", platform: "macOS 15.6" },
  ]);
  expect(groups.map((group) => `${group.id}:${group.items.map((item) => item.id).join()}`)).toEqual(["clients:a", "machines:b", "removed:c"]);
  expect(deviceDetail(groups[0]!.items[0]!)).toBe("iOS 20.1 · 添加于 10 月 20 日");
  expect(deviceDetail(groups[2]!.items[0]!)).toBe("macOS 15.6 · 已于 11 月 2 日移除");
});

test("the chat row's value follows the two preferences it summarises", () => {
  expect(chatSummary({ duringRun: "steer", syncDrafts: true })).toBe("插话 · 同步草稿");
  expect(chatSummary({ duringRun: "queue", syncDrafts: false })).toBe("排队");
});
