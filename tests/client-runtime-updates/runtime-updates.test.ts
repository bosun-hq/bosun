// Runtime CLI update hints on the client (protocol §5.16): the command table, expiry without a new inventory, the
// suggestion, where a terminal may open, and the signed command. The modules have no UI imports and apps/client is
// ignored by `bun test` (bunfig.toml), so this file lives here. The page tests are in apps/client/RuntimeUpdates.test.tsx.
import { describe, expect, test } from "bun:test";
import { buildCommand, buildDiscovery, DeviceList, openCommand, type RuntimeUpdate } from "@bosun/identity";
import { type CommandEnvelope, RUNTIME_UPDATE_CHECKS_SET } from "@bosun/protocol";
import { RUNTIME_UPDATE_FIELDS } from "../../apps/bosund/src/runtime-updates/testkit.ts";
import { CommandClient } from "../../apps/client/src/commands/client.ts";
import { resultCommandId } from "../../apps/client/src/commands/result.ts";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory.ts";
import {
  confirmDestination, followRuntimeUpdate, type RuntimeUpdateRow, runtimeUpdateRow, showsSuggestion, SUGGESTION_DISMISSED,
  suggestionKey, suggestionText, UPDATE_COMMANDS, UPDATE_DOCS, updateAgo, updateChecksState,
} from "../../apps/client/src/data/runtime-updates.ts";
import { threadReadOnly } from "../../apps/client/src/data/child-approvals.ts";
import { type TerminalContext, terminalCandidates } from "../../apps/client/src/data/terminal.ts";
import type { Machine } from "../../apps/client/src/data/types.ts";
import { account, ACTIVE, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture.ts";

const NOW = 1_800_000_000_000;
const WEEK = 7 * 86_400_000;
const update: RuntimeUpdate = {
  v: 1, kind: "npm_global", source: "npm", channel: "latest", status: "newer", latest: "2.1.0", offer: "2.1.0",
  hint: "command", checkedAt: NOW - 3 * 3_600_000,
};
const row = (patch: Partial<RuntimeUpdate> = {}, id: "claude" | "codex" | "agy" | "dsh" = "claude") =>
  runtimeUpdateRow({ id, update: { ...update, ...patch } }, NOW);

describe("the command table", () => {
  test("its keys are unique and a subset of the daemon's rows", () => {
    const daemon = new Set(Object.entries(RUNTIME_UPDATE_FIELDS).flatMap(([runtime, fields]) =>
      fields.updates.map(source => `${runtime} ${source.kind} ${source.channel}`)));
    const keys = UPDATE_COMMANDS.map(entry => `${entry.runtime} ${entry.kind} ${entry.channel}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(daemon).toContain(key);
    // The documentation pages match the daemon's.
    for (const [runtime, fields] of Object.entries(RUNTIME_UPDATE_FIELDS)) {
      expect(UPDATE_DOCS[runtime as keyof typeof UPDATE_DOCS]).toBe(fields.docs!);
    }
  });

  test("each command names its artifact, and only an npm one takes the offer", () => {
    for (const entry of UPDATE_COMMANDS) {
      expect(entry.command("9.8.7").includes("9.8.7")).toBe(entry.kind === "npm_global");
      expect(entry.check.length).toBeGreaterThan(0);
      const source = RUNTIME_UPDATE_FIELDS[entry.runtime].updates.find(row => row.kind === entry.kind && row.channel === entry.channel)!;
      if ("npm" in source.artifact) expect(entry.command("9.8.7")).toBe(`npm install --global ${source.artifact.npm}@9.8.7`);
      if ("cask" in source.artifact) expect(entry.command("9.8.7")).toBe(`brew upgrade --cask ${source.artifact.cask}`);
    }
  });

  test("a newer release shows the command and its check line", () => {
    expect(row()).toEqual({
      status: "有新版本 2.1.0（3 小时前检查）", expiresAt: update.checkedAt! + WEEK + 1,
      command: { text: "npm install --global @anthropic-ai/claude-code@2.1.0", check: "先运行 command -v npm claude，两个路径应在同一个文件夹里。" },
    });
    expect(row({ kind: "homebrew", source: "homebrew", channel: "stable" })!.command).toMatchObject({
      text: "brew upgrade --cask claude-code", checkNote: "Homebrew 可能同时更新它自己和其他软件包。",
    });
  });

  test("a missing key falls back to documentation or nothing, never to anything the machine sent", () => {
    const agy = row({ kind: "homebrew", source: "homebrew" }, "agy")!;
    expect(agy.command).toBeUndefined();
    expect(agy.docs).toBe(UPDATE_DOCS.agy);
    const codex = row({ kind: "native", channel: null }, "codex")!;
    expect(codex.command).toBeUndefined();
    expect(codex.docs).toBeUndefined();
  });

  test("a held release never shows a command", () => {
    const held = row({ status: "held", offer: undefined, hint: "docs", reason: "quarantined" })!;
    expect(held).toMatchObject({ status: "2.1.0 已发布，但这台机器上不支持（3 小时前检查）", reason: "Bosun 已停用这个版本。" });
    expect(held.command).toBeUndefined();
  });

  test("the other rows", () => {
    expect(row({ status: "current", latest: "2.0.0", offer: undefined, hint: "none" })!.status).toBe("已是最新（3 小时前检查）");
    expect(row({ hint: "docs", reason: "manager_unverified" })).toMatchObject({
      status: "有新版本 2.1.0（3 小时前检查）", reason: "Bosun 无法确认是哪个 npm 或 Homebrew 在更新这一份。", docs: UPDATE_DOCS.claude,
    });
    expect(row({ hint: "none", reason: "updates_disabled" })).toMatchObject({ reason: "这台机器已关闭更新。" });
    expect(row({ latest: "2.2.0" })!.note).toBe("更新的版本 Bosun 还不支持。");
    const app: Partial<RuntimeUpdate> = { status: "unchecked", kind: "app_bundle", source: "none", hint: "app", reason: "app_managed",
      latest: undefined, offer: undefined, checkedAt: undefined };
    expect(row(app, "codex")).toEqual({ status: "由 Codex 桌面应用更新" });
    expect(row(app, "dsh")).toEqual({ status: "由 DeepSeek Harness 应用更新" });
    expect(runtimeUpdateRow({ id: "claude" }, NOW)).toBeUndefined();
    expect([updateAgo(NOW, NOW), updateAgo(NOW - 600_000, NOW), updateAgo(NOW - 72 * 3_600_000, NOW)])
      .toEqual(["刚刚", "10 分钟前", "3 天前"]);
  });
});

describe("expiry", () => {
  test("a command row expires on a timer, with no new inventory", () => {
    let now = NOW;
    const timers: { run: () => void; ms: number }[] = [];
    const rows: (RuntimeUpdateRow | undefined)[] = [];
    followRuntimeUpdate({ id: "claude", update }, () => now, (run, ms) => { timers.push({ run, ms }); return () => {}; },
      next => rows.push(next));
    expect(rows[0]!.command).toBeDefined();
    expect(timers[0]!.ms).toBe(update.checkedAt! + WEEK + 1 - NOW);
    now += timers[0]!.ms;
    timers[0]!.run();
    expect(rows[1]).toEqual({ status: "上次检查失败，或结果已超过 7 天。", docs: UPDATE_DOCS.claude });
    expect(timers).toHaveLength(1);
  });

  test("a check from ahead of this clock reads as failed", () => {
    expect(row({ checkedAt: NOW + 6 * 60_000 })!.status).toBe("上次检查失败，或结果已超过 7 天。");
  });
});

describe("the suggestion", () => {
  const checks = (patch: object) => ({ runtimeUpdateChecks: { v: 1 as const, enabled: false, revision: 0, localOff: false, ...patch } });

  test("only a machine offering the switch, off, and not dismissed on this device", () => {
    expect(showsSuggestion(checks({}), null)).toBe(true);
    expect(showsSuggestion(checks({}), SUGGESTION_DISMISSED)).toBe(false);
    expect(showsSuggestion(checks({ enabled: true }), null)).toBe(false);
    expect(showsSuggestion(checks({ localOff: true }), null)).toBe(false);
    expect(showsSuggestion({}, null)).toBe(false);
    expect(updateChecksState(checks({ localOff: true, enabled: true }))).toBe("operator_off");
    expect(suggestionKey("dev_a")).not.toBe(suggestionKey("dev_b"));
  });

  test("its text names the machine, the hosts and what they see", () => {
    const text = suggestionText("Mac mini");
    for (const part of ["Mac mini", "registry.npmjs.org", "formulae.brew.sh", "IP 地址", "时间", "软件包名称", "6 小时", "不会发送其他内容"]) {
      expect(text).toContain(part);
    }
  });
});

describe("where a terminal may open", () => {
  const machine: Machine = {
    id: "mac", name: "Mac mini", online: true, lastSeen: "", inventorySeq: 1, terminalInstance: "AAAAAAAAAAAAAAAAAAAAAA",
    terminalPolicy: { mode: "account", revision: 1, localOverride: null },
  };
  const thread = (id: string, projectId: string, patch: object = {}) =>
    ({ id, updatedAt: 1, location: { machineId: "mac", projectId }, ...patch }) as unknown as TerminalContext["threads"][number];
  const context = (patch: Partial<TerminalContext> = {}): TerminalContext => ({
    connection: "connected", recent: ["b"], writable: thread => !threadReadOnly({}, thread),
    threads: [thread("a", "prj_a", { updatedAt: 9 }), thread("b", "prj_b"), thread("c", "prj_a", { updatedAt: 10 })],
    projects: [{ id: "prj_a", machineId: "mac", name: "alpha" }, { id: "prj_b", machineId: "mac", name: "beta" }] as TerminalContext["projects"],
    ...patch,
  });
  const found = (patch: Partial<TerminalContext> = {}, host: Partial<Machine> = {}) => terminalCandidates({ ...machine, ...host }, context(patch));

  test("one per registered project, the most recently viewed first", () => {
    expect(found()).toEqual([
      { thread: "b", projectId: "prj_b", project: "beta" }, { thread: "c", projectId: "prj_a", project: "alpha" },
    ]);
  });

  test.each<[string, Partial<TerminalContext>, Partial<Machine>]>([
    ["an offline machine", {}, { online: false }],
    ["no terminal instance", {}, { terminalInstance: undefined }],
    ["terminal access disabled", {}, { terminalPolicy: { mode: "disabled", revision: 2, localOverride: null } }],
    ["a local override", {}, { terminalPolicy: { mode: "account", revision: 1, localOverride: "disabled" } }],
    ["a dropped connection", { connection: "reconnecting" }, {}],
    ["no thread", { threads: [] }, {}],
    ["no registered project", { projects: [] }, {}],
    ["another machine's threads", { threads: [thread("a", "prj_a", { location: { machineId: "other", projectId: "prj_a" } })] }, {}],
    ["only read-only threads", { threads: [thread("a", "prj_a", { writerRevoked: true }), thread("b", "prj_b", { imported: null })] }, {}],
  ])("%s offers none, so only Copy remains", (_name, patch, host) => {
    expect(found(patch, host)).toEqual([]);
  });

  test("confirming reads the state again", () => {
    const chosen = found()[0]!;
    expect(confirmDestination(chosen, machine, context())).toEqual(chosen);
    const moved = thread("b", "prj_b", { location: { machineId: "other", projectId: "prj_b" } });
    expect(confirmDestination(chosen, machine, context({ threads: [moved] }))).toBeUndefined();
    expect(confirmDestination(chosen, { ...machine, online: false }, context())).toBeUndefined();
    expect(confirmDestination(chosen, null, context())).toBeUndefined();
    expect(confirmDestination(chosen, { ...machine, terminalInstance: undefined }, context())).toBeUndefined();
    expect(confirmDestination(chosen, machine, context({ projects: context().projects.slice(0, 1) }))).toBeUndefined();
  });
});

test("a verified inventory carries the setting and each row's object", () => {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const directory = new MachineDirectory();
  const key = list.currentAccountKey!;
  directory.sync({ key, machines: [mini.device] });
  const checks = { v: 1, enabled: true, revision: 2, localOff: false };
  const inventory = { name: "mini", at: NOW, runtimeUpdateChecks: checks,
    runtimes: [{ id: "claude", version: "2.0.0", login: "logged_in", update }] };
  directory.apply({ envelope: { author: mini.device, key, seq: 1 } as ReturnType<typeof buildDiscovery>, inventory });
  const [machine] = directory.machines();
  expect(machine!.runtimeUpdateChecks).toEqual(checks as Machine["runtimeUpdateChecks"]);
  expect(machine!.runtimes![0]!.update).toEqual(update);
});

test("the switch signs one closed body and reads the signed result", async () => {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const sent: CommandEnvelope[] = [];
  const client = new CommandClient({
    account: list.account,
    signCommand: (to, id, body) => buildCommand({ list, from: phone, to, id, body }),
    openCommand: async (raw, check) => {
      const command = openCommand(raw, { list, me: phone });
      check?.beforeCheckpoint(command);
      list.acceptCheckpoint(command.body.ckpt);
      return command;
    },
    recordContext: () => ({ list }),
  }, { send: envelope => { sent.push(envelope); return true; } }, 500);
  const exchange = async (detail: Record<string, unknown>) => {
    const pending = client.setRuntimeUpdateChecks(mini.device, true, 3);
    const command = sent.shift()!;
    const { body } = openCommand(command, { list, me: mini });
    const { ckpt, expiresAt, ...rest } = body;
    expect(rest).toEqual({ op: RUNTIME_UPDATE_CHECKS_SET, enabled: true, ifRevision: 3 });
    expect(ckpt).toEqual(list.checkpoint());
    expect((expiresAt as number) - Date.now()).toBeLessThanOrEqual(60_000);
    const reply = buildCommand({ list, from: mini, to: phone.device, id: resultCommandId(command), body: {
      op: "command_result", replyTo: command.id, at: Date.now(), ...detail,
    } });
    await client.receiveResult(reply);
    return pending;
  };
  await exchange({ outcome: "accepted", disposition: "applied" });
  await expect(exchange({ outcome: "rejected", reason: "stale_revision" })).rejects.toMatchObject({ code: "stale_revision" });
  client.close();
});
