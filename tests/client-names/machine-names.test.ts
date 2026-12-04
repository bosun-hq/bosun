// Machine names in text (dogfood v12: a notification read "dev_… · Codex · prj_… 等你批准"). The production pieces, end to end where
// they can run without the nsh runtime: the record projection a live source uses (`taskItem`), the tracker and composer behind every
// notification, the machine directory the screens read, and the sidebar's machine lines. The notifier itself, over a store, is
// pinned in apps/client/Notify.test.ts.
import { describe, expect, test } from "bun:test";
import type { RecordBody } from "@bosun/protocol";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory";
import { accountData } from "../../apps/client/src/enrollment/account-data";
import { withLiveState } from "../../apps/client/src/ui/settings/account-model";
import { hasOwnName, isMachineName, isPlaceholderName, machineName, UNNAMED_MACHINE, unnamedLabel } from "../../apps/client/src/data/machine-name";
import { isOpaqueId } from "../../apps/client/src/data/threadTitle";
import { taskItem } from "../../apps/client/src/data/record-view";
import { attention } from "../../apps/client/src/data/pending-approvals";
import { targetPlace } from "../../apps/client/src/data/subtask-target";
import type { ThreadSummary } from "../../apps/client/src/data/types";
import { compose, type Signal } from "../../apps/client/src/notify/policy";
import { SignalTracker } from "../../apps/client/src/notify/signals";
import { groupHeader, machineStatus } from "../../apps/client/src/ui/sidebarGroup";

const mini = `dev_${"a".repeat(26)}`;
const vm = `dev_${"b".repeat(26)}`;
const task = (data: Record<string, unknown>): RecordBody => ({
  item: "tsk_3", kind: "task", run: "run_1", ts: 1, status: "pending",
  data: { task: "tsk_3", attempt: "tsk_3.a1", target: { machine: vm, runtime: "codex", project: "prj_pay" }, title: "Fix the callback", state: "waiting_approval", ...data },
});
const RAW = /\b(?:dev|thr|prj)_/;

describe("machineName", () => {
  test("a name stays, an id or nothing is 另一台机器", () => {
    expect(machineName({ id: mini, name: "Mac mini" })).toBe("Mac mini");
    expect(machineName({ id: "dev-vm", name: "dev-vm" })).toBe("dev-vm");
    expect(machineName({ id: mini, name: mini })).toBe(UNNAMED_MACHINE);
    expect(machineName({ id: mini, name: `dev_${"z".repeat(26)}` })).toBe(UNNAMED_MACHINE);
    expect(machineName({ id: mini, name: "  " })).toBe(UNNAMED_MACHINE);
    expect(machineName(null, mini)).toBe(UNNAMED_MACHINE);
    expect(machineName(undefined)).toBe(UNNAMED_MACHINE);
    expect(isMachineName("dev_server_fix", "dev_x")).toBe(true);
  });
});

describe("the machine directory", () => {
  test("a machine whose inventory has not arrived, or names nothing, is not called by its id", () => {
    const dir = new MachineDirectory(async () => "prj_x");
    dir.sync({ key: "k", machines: [mini, vm] } as never);
    expect(dir.machines().map((machine) => machine.name)).toEqual([UNNAMED_MACHINE, `${UNNAMED_MACHINE} 2`]);
    dir.apply({ envelope: { author: mini, key: "k", seq: 1 }, inventory: { name: "Mac mini", runtimes: [], projects: [], at: 1 } } as never);
    dir.apply({ envelope: { author: vm, key: "k", seq: 1 }, inventory: { name: "   ", runtimes: [], projects: [], at: 1 } } as never);
    expect(dir.machines().map((machine) => machine.name)).toEqual(["Mac mini", UNNAMED_MACHINE]);
    // The stand-in word is a display name only: the machine says it has none, so a rename field never starts with it.
    expect(dir.machines().map((machine) => machine.unnamed)).toEqual([undefined, true]);
  });
});

describe("a subtask that waits for you, from the record to the notification", () => {
  const registered = [{ id: "prj_pay", machineId: vm, name: "pay-gateway" }];
  const tracker = (named: Record<string, string>, projects = registered) => new SignalTracker({
    titleOf: () => "支付回调",
    machine: (id) => machineName(named[id] ? { id, name: named[id] } : null, id),
    place: (item) => targetPlace(item, projects, () => "/Users/demo"),
  });
  const take = (named: Record<string, string>, data: Record<string, unknown> = {}, projects = registered): Signal => {
    const item = { ...taskItem(task(data)), kind: "subtask" };
    expect(item.target).toContain(vm); // the projection keeps the ids; it is the names that must not
    return tracker(named, projects).take({ type: "item", threadId: "thr_a", item } as never)[0]!;
  };

  test("is named by the machine's name and the project's name", () => {
    const signal = take({ [vm]: "dev-vm" });
    expect(signal.subject).toBe("dev-vm · Codex · pay-gateway");
    const shown = compose("thread:thr_a", [signal], true);
    expect(shown).toMatchObject({ title: "支付回调", body: "dev-vm · Codex · pay-gateway 等你批准" });
  });

  test("a machine without a name is 另一台机器, never its id, and an unregistered project is never its prj_ id", () => {
    for (const state of ["waiting_approval", "waiting_input"]) {
      const signal = take({}, { state }, []);
      expect(signal.subject).not.toMatch(RAW);
      expect(signal.subject).toBe(`${UNNAMED_MACHINE} · Codex · pay`);
      expect(compose("thread:thr_a", [signal], true).body).not.toMatch(RAW);
    }
  });

  test("with 通知中显示内容 off the machine, the project and the title stay out", () => {
    const shown = compose("thread:thr_a", [take({ [vm]: "dev-vm" })], false);
    expect(shown).toMatchObject({ title: "Bosun", body: "1 个任务等你批准" });
  });

  test("a done or failed subtask says its name, not a machine", () => {
    for (const state of ["done", "failed"]) {
      const signal = take({}, { state });
      expect(signal.subject).toBe("Fix the callback");
    }
  });

  test("an id that a source did send is named when it is a machine and dropped otherwise, before and inside the composer", () => {
    const loose = (fields: Record<string, unknown>) => ({ type: "item", threadId: "thr_a", item: { id: "q1", ...fields } }) as never;
    const names = tracker({ [mini]: "Mac mini" });
    expect(names.take(loose({ kind: "question", state: "waiting", machine: mini, runtime: "Claude" }))[0]?.subject).toBe("Mac mini · Claude");
    expect(names.take(loose({ kind: "approval", state: "pending", id: "ap", who: `Claude Code · ${vm}` }))[0]?.subject).toBe(`Claude Code · ${UNNAMED_MACHINE}`);
    expect(names.take(loose({ kind: "secret", state: "waiting", id: "s", machine: `thr_${"c".repeat(26)}`, runtime: "Codex" }))[0]?.subject).toBe("Codex");
    // A name that merely looks like an id stays a name: `prj_notes`, `dev_server_fix`, `itm_workspace` are what a person wrote.
    expect(names.take(loose({ kind: "secret", state: "waiting", id: "s2", machine: "prj_notes", runtime: "Codex" }))[0]?.subject).toBe("prj_notes · Codex");
    // A signal built elsewhere cannot print an id either, and keeps the names.
    const stray: Signal = { kind: "approval", threadId: "thr_a", itemId: "x", title: "t", subject: `${mini} · Codex · prj_notes · dev_server_fix · itm_${"d".repeat(26)}` };
    expect(compose("thread:thr_a", [stray], true).body).toBe("Codex · prj_notes · dev_server_fix 等你批准");
  });
});

describe("the lists that name a machine", () => {
  test("the sidebar's group header and hover line", () => {
    expect(groupHeader({ name: "pay", machineId: vm }, null)).toMatchObject({ machine: UNNAMED_MACHINE, machineLine: UNNAMED_MACHINE });
    expect(groupHeader({ name: "pay", machineId: vm }, { name: vm, online: false, presenceUnknown: false }).machineLine).toBe(`${UNNAMED_MACHINE} · 离线`);
    expect(machineStatus(null, vm)).toBe(`${UNNAMED_MACHINE} · 在线状态未知`);
    expect(machineStatus({ name: "dev-vm", online: true }, vm)).toBe("dev-vm · 在线");
  });

  test("等你处理 names the other machine of a waiting subtask", () => {
    const location = (machineId: string) => ({ machineId, runtime: "Codex", project: "pay", path: "" });
    const parent = {
      id: "thr_p", title: "父线程", updatedAt: 5, waiting: [], location: location(mini), subtasks: [
        { id: "tsk_1", title: "子任务一", runtime: "Codex", machine: vm, state: "waiting_approval", updatedAt: 6 },
      ],
    } as unknown as ThreadSummary;
    const rows = attention([parent], (id) => machineName(null, id));
    expect(rows.map((row) => row.detail)).toEqual([`${UNNAMED_MACHINE} · 批准`]);
  });
});

describe("two machines with no name", () => {
  test("the directory tells them apart in the account's own order, never by an id", () => {
    const dir = new MachineDirectory(async () => "prj_x");
    const third = `dev_${"c".repeat(26)}`;
    dir.sync({ key: "k", machines: [mini, vm, third] } as never);
    dir.apply({ envelope: { author: vm, key: "k", seq: 1 }, inventory: { name: "dev-vm", runtimes: [], projects: [], at: 1 } } as never);
    expect(dir.machines().map((machine) => machine.name)).toEqual([UNNAMED_MACHINE, "dev-vm", `${UNNAMED_MACHINE} 2`]);
    expect(unnamedLabel(1)).toBe(UNNAMED_MACHINE);
    expect(unnamedLabel(3)).toBe(`${UNNAMED_MACHINE} 3`);
    // A numbered stand-in is still the stand-in: a rename field never starts with it.
    expect(isPlaceholderName(`${UNNAMED_MACHINE} 2`)).toBe(true);
    expect(isPlaceholderName("另一台机器人")).toBe(false);
  });
});

describe("the account page", () => {
  const roster = (id: string, name: string) => ({ id, name, kind: "machine" as const, current: false, added: "今天" });
  const unnamed = (id: string, label: string) => ({ id, name: label, unnamed: true as const, online: true, lastSeen: "", os: "Linux" as const });
  const account = { devices: [roster("m1", "机器 ab12"), roster("m2", "机器 cd34"), roster("m3", "Studio")] } as never;

  test("two machines with no name keep the labels the account page already gave them", () => {
    const shown = withLiveState(account, [unnamed("m1", UNNAMED_MACHINE), unnamed("m2", `${UNNAMED_MACHINE} 2`),
      { id: "m3", name: "Studio build", online: true, lastSeen: "", os: "Linux" }], "connected");
    expect(shown.devices!.map((device) => device.name)).toEqual(["机器 ab12", "机器 cd34", "Studio build"]);
    expect(hasOwnName(unnamed("m1", UNNAMED_MACHINE))).toBe(false);
    expect(hasOwnName({ id: "m3", name: "Studio build" })).toBe(true);
    expect(hasOwnName({ id: "dev-vm", name: "dev-vm" })).toBe(false);
  });

  test("accountData offers a name only for a machine that has one", () => {
    const data = accountData("wss://relay.example.test", "connected", [
      { device: "m1", role: "machine" }, { device: "m2", role: "machine" }, { device: "m3", role: "machine" },
    ], [unnamed("m1", UNNAMED_MACHINE), unnamed("m2", `${UNNAMED_MACHINE} 2`), { id: "m3", name: "Studio build" }]);
    expect(data.devices.map((device) => device.name)).toEqual([undefined, undefined, "Studio build"]);
  });
});

describe("what counts as an id", () => {
  test("only the shapes the generators mint; a name that starts like one is a name", () => {
    const base32 = "a".repeat(26);
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    for (const id of [`thr_${base32}`, `dev_${base32}`, `acc_${base32}`, `itm_${base32}`, `itm_${uuid}`, `tsk_${uuid}`, `tsk_${uuid}.a2`, uuid]) expect(isOpaqueId(id)).toBe(true);
    for (const name of ["prj_notes", "prj_pay-gateway", "itm_workspace", "itm_abcdefgh", "dev_server_fix", "thr_1", "acc_balance", "tsk_build", `dev_${base32}x`]) expect(isOpaqueId(name)).toBe(false);
    expect(isMachineName("prj_notes", mini)).toBe(true);
    expect(isMachineName(`dev_${"z".repeat(26)}`, mini)).toBe(false);
  });
});
