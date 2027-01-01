import { describe, expect, test } from "bun:test";
import { ProtocolError } from "@bosun/protocol";
import { authorizeCommand, buildCommand, openCommand, recordsProfile } from "./commands.ts";
import { buildDiscovery, openDiscovery } from "./discovery.ts";
import { DeviceList } from "./device-list.ts";
import { account, ACCOUNT_KEY, ACTIVE, fixtureEntries, mac, mini } from "./fixture.ts";
import { Keyring } from "./keys.ts";
import { readRuntimeSummaries } from "./runtime-inventory.ts";

const code = (fn: () => unknown): string => {
  try { fn(); } catch (e) { if (e instanceof ProtocolError) return e.code; throw e; }
  throw new Error("expected a ProtocolError");
};
const activeList = () => DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });

describe("thread_settings that records a profile", () => {
  const adoption = { op: "thread_settings", thread: "thr_1", expectedRuntime: "dsh", expectedRuntimeEpoch: 0, profile: "dsh_native_default" };

  test("is a sensitive operation; a profile-free settings change is not", () => {
    expect(recordsProfile(adoption)).toBe(true);
    expect(recordsProfile({ op: "thread_settings", thread: "thr_1", model: "m" })).toBe(false);
    expect(recordsProfile({ op: "thread_create", profile: "dsh_native_default" })).toBe(false);
    const list = activeList();
    const opened = openCommand(buildCommand({ list, from: mac, to: mini.device, id: "cmd_1", body: adoption }), { list, me: mini });
    const { ckpt: _ckpt, ...bare } = opened.body;
    expect(code(() => authorizeCommand({ ...opened, body: bare }, list))).toBe("missing_checkpoint");
    const plain = openCommand(buildCommand({ list, from: mac, to: mini.device, id: "cmd_2",
      body: { op: "thread_settings", thread: "thr_1", model: "m" } }), { list, me: mini });
    const { ckpt: _plain, ...plainBare } = plain.body;
    expect(() => authorizeCommand({ ...plain, body: plainBare }, list)).not.toThrow();
  });
});

describe("inventory readers", () => {
  test("runtime rows keep only profiles known for their runtime", () => {
    const rows = readRuntimeSummaries([
      { id: "dsh", login: "logged_in", accountCount: 1, profiles: ["dsh_native_default", "agy_native_default", "x"] },
      { id: "codex", login: "logged_in", accountCount: 1, profiles: ["dsh_native_default"] },
      { id: "agy", login: "logged_in", profiles: ["agy_native_default"] },
    ])!;
    expect(rows.map(row => row.id)).toEqual(["codex", "dsh", "agy"]);
    expect(rows.find(row => row.id === "dsh")!.profiles).toEqual(["dsh_native_default"]);
    expect(rows.find(row => row.id === "codex")).not.toHaveProperty("profiles");
    expect(rows.find(row => row.id === "agy")!.profiles).toEqual(["agy_native_default"]);
  });

  test("a row keeps its build state only when its runtime can have it and it is a known value", () => {
    const rows = readRuntimeSummaries([
      { id: "agy", login: "unknown", version: "1.5.26", healthy: false, buildState: "outdated", profiles: ["agy_native_default"] },
      { id: "devin", login: "logged_in", buildState: "quarantined" },
      { id: "codex", login: "logged_in", buildState: "outdated" },
      { id: "claude", login: "logged_in", version: "2.1.30", healthy: false, buildState: "outdated" },
    ])!;
    expect(rows.find(row => row.id === "agy")).toMatchObject({ version: "1.5.26", healthy: false, buildState: "outdated" });
    expect(rows.find(row => row.id === "claude")).toMatchObject({ buildState: "outdated" });
    expect(rows.find(row => row.id === "devin")).toMatchObject({ buildState: "quarantined" });
    expect(rows.find(row => row.id === "codex")).not.toHaveProperty("buildState");
    expect(readRuntimeSummaries([{ id: "agy", login: "unknown", buildState: "maybe" }])![0]).not.toHaveProperty("buildState");
  });

  test("a row says why its last quota reading failed, except when it is signed out", () => {
    const read = (login: string, quotaError: unknown) => readRuntimeSummaries([{ id: "agy", login, quotaError }])![0]!.quotaError;
    expect(read("logged_in", { reason: "network", at: 5 })).toEqual({ reason: "network", at: 5 });
    expect(read("logged_in", { reason: "network", at: 5, retryAt: 9 })).toEqual({ reason: "network", at: 5, retryAt: 9 });
    expect(read("logged_in", { reason: "network", at: 5, retryAt: "9" })).toEqual({ reason: "network", at: 5 });
    // A newer machine can know more reasons.
    expect(read("logged_in", { reason: "solar_flare", at: 5 })).toEqual({ reason: "failed", at: 5 });
    for (const bad of [undefined, null, "network", { reason: "network" }, { reason: "network", at: "5" }]) expect(read("logged_in", bad)).toBeUndefined();
    expect(read("logged_out", { reason: "network", at: 5 })).toBeUndefined();
  });

  test("taskProfileChildren and taskProfilePolicy are read only from a machine, and only when well formed", () => {
    const list = activeList();
    const ring = new Keyring(account.account);
    ring.add(ACCOUNT_KEY);
    const policy = { revision: 2, default: ["dsh_native_default"], peers: [] };
    const open = (author: typeof mini, inventory: Record<string, unknown>) => {
      const raw = buildDiscovery({ account: account.account, author, seq: 1, accountKey: ACCOUNT_KEY,
        inventory: { name: "m", at: 1, ...inventory } });
      return openDiscovery(raw, { list, accountKeys: ring }).inventory;
    };
    expect(open(mini, { taskProfileChildren: true, taskProfilePolicy: policy })).toMatchObject({ taskProfileChildren: true, taskProfilePolicy: policy });
    expect(open(mini, { taskProfileChildren: "yes", taskProfilePolicy: { ...policy, default: "all" } }))
      .not.toHaveProperty("taskProfileChildren");
    expect(open(mini, { taskProfilePolicy: { ...policy, extra: 1 } })).not.toHaveProperty("taskProfilePolicy");
    expect(open(mac, { taskProfileChildren: true, taskProfilePolicy: policy })).not.toHaveProperty("taskProfilePolicy");
    expect(open(mac, { taskProfileChildren: true })).not.toHaveProperty("taskProfileChildren");
  });
});

test("a runtime row's relaysQuestions is kept only as literal true", () => {
  const read = (relaysQuestions: unknown) => readRuntimeSummaries([{ id: "agy", login: "logged_in", relaysQuestions }])![0]!;
  expect(read(true).relaysQuestions).toBe(true);
  for (const value of [false, "true", 1, null, {}, undefined]) expect(read(value)).not.toHaveProperty("relaysQuestions");
});
