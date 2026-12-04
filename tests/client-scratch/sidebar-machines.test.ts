// The sidebar group header's model (Main.png, #302): the project name and, as a separate line, the machine with its
// presence. The module has no UI imports and apps/client is ignored by `bun test` (bunfig.toml), so this file lives
// here, where CI collects it. The component test is apps/client/SidebarMachines.test.tsx.
import { describe, expect, test } from "bun:test";
import { rowLabel, subtaskMachineLabel, threadActivity, waitingSubtaskDetail } from "../../apps/client/src/data/sidebar-rows";
import { groupHeader, groupPresence, machineStatus } from "../../apps/client/src/ui/sidebarGroup";

const online = { name: "Mac mini", online: true };
const offline = { name: "MacBook Pro (Staging QA)", online: false };
const unknown = { name: "Peer Mac", online: false, presenceUnknown: true };

describe("presence", () => {
  test("online and offline are known facts", () => {
    expect(groupPresence(online)).toBe("online");
    expect(groupPresence(offline)).toBe("offline");
  });

  test("a live directory without presence, and a machine the inventory lacks, are unknown", () => {
    expect(groupPresence(unknown)).toBe("unknown");
    expect(groupPresence({ online: true, presenceUnknown: true })).toBe("unknown");
    expect(groupPresence(null)).toBe("unknown");
    expect(groupPresence(undefined)).toBe("unknown");
  });
});

describe("group header", () => {
  test("an online machine is its name; the project name is untouched", () => {
    expect(groupHeader({ name: "pay-gateway", machineId: "mac-mini" }, online))
      .toEqual({ name: "pay-gateway", machine: "Mac mini", presence: "online", machineLine: "Mac mini", label: "pay-gateway，Mac mini，在线" });
  });

  test("an offline machine adds 离线 to its own line, never to the name", () => {
    const header = groupHeader({ name: "platform-web", machineId: "mbp" }, { name: "MacBook Pro", online: false });
    expect(header.machineLine).toBe("MacBook Pro · 离线");
    expect(header.name).toBe("platform-web");
    expect(header.presence).toBe("offline");
  });

  test("the reported case: the long machine name stays out of the project name", () => {
    for (const name of ["todo-agent-demo", "qa-pr-panel"]) {
      const header = groupHeader({ name, machineId: "qa" }, offline);
      expect(header.name).toBe(name);
      expect(header.name).not.toContain("MacBook");
      expect(header.name).not.toContain("离线");
      expect(header.machineLine).toBe("MacBook Pro (Staging QA) · 离线");
    }
  });

  test("unknown presence names the machine without claiming it is offline", () => {
    const header = groupHeader({ name: "relay-bench", machineId: "peer" }, unknown);
    expect(header.machineLine).toBe("Peer Mac");
    expect(header.presence).toBe("unknown");
  });

  test("a machine the inventory does not list is 另一台机器, unknown, never its id", () => {
    expect(groupHeader({ name: "orphan", machineId: "gone-machine" }, null))
      .toEqual({ name: "orphan", machine: "另一台机器", presence: "unknown", machineLine: "另一台机器", label: "orphan，另一台机器，在线状态未知" });
    expect(groupHeader({ name: "orphan", machineId: "gone-machine" }, { name: "", online: true }).machine).toBe("另一台机器");
  });

  test("the same project on two machines is two headers, each with its own machine, never a disambiguating suffix", () => {
    const a = groupHeader({ name: "pay-gateway", machineId: "mac-mini" }, online);
    const b = groupHeader({ name: "pay-gateway", machineId: "dev-vm" }, { name: "dev-vm", online: true });
    expect(a.name).toBe("pay-gateway");
    expect(b.name).toBe("pay-gateway");
    expect([a.machineLine, b.machineLine]).toEqual(["Mac mini", "dev-vm"]);
  });

  test("a machine named like a project does not change the project's name", () => {
    const header = groupHeader({ name: "berth", machineId: "berth-box" }, { name: "berth", online: true });
    expect(header.name).toBe("berth");
    expect(header.machine).toBe("berth");
    expect(header.machineLine).toBe("berth");
    const offlineTwin = groupHeader({ name: "dev-vm", machineId: "dev-vm" }, { name: "dev-vm", online: false });
    expect(offlineTwin.name).toBe("dev-vm");
    expect(offlineTwin.machineLine).toBe("dev-vm · 离线");
  });

  test("very long names are kept whole: truncation is the view's job, by the sidebar width", () => {
    const long = "payments-gateway-callback-signature-verification-service".repeat(4);
    const machine = "Build lab workstation in the second floor server room ".repeat(3).trim();
    const header = groupHeader({ name: long, machineId: "lab" }, { name: machine, online: false });
    expect(header.name).toBe(long);
    expect(header.machineLine).toBe(`${machine} · 离线`);
    expect(header.name.length).toBe(long.length);
  });

  test("the name never contains the machine text, for any presence", () => {
    for (const machine of [online, offline, unknown, null]) {
      const header = groupHeader({ name: "pay-gateway", machineId: "m" }, machine);
      expect(header.name).toBe("pay-gateway");
      expect(header.machineLine.startsWith(header.machine)).toBe(true);
    }
  });
});

describe("presence in words (accessibility label and hover card)", () => {
  test("the header's label says presence in words: online, offline and unknown differ", () => {
    const at = (machine: Parameters<typeof groupHeader>[1]) => groupHeader({ name: "pay-gateway", machineId: "m" }, machine).label;
    expect(at(online)).toBe("pay-gateway，Mac mini，在线");
    expect(at({ name: "MacBook Pro", online: false })).toBe("pay-gateway，MacBook Pro，离线");
    expect(at(unknown)).toBe("pay-gateway，Peer Mac，在线状态未知");
    expect(at(null)).toBe("pay-gateway，另一台机器，在线状态未知");
    expect(new Set([at(online), at(offline), at(unknown)]).size).toBe(3);
  });

  test("the hover card never calls a machine of unknown presence offline", () => {
    expect(machineStatus(online, "mac-mini")).toBe("Mac mini · 在线");
    expect(machineStatus({ name: "MacBook Pro", online: false }, "mbp")).toBe("MacBook Pro · 离线");
    expect(machineStatus(unknown, "peer")).toBe("Peer Mac · 在线状态未知");
    expect(machineStatus({ name: "Peer Mac", online: true, presenceUnknown: true }, "peer")).toBe("Peer Mac · 在线状态未知");
    expect(machineStatus(null, "gone-machine")).toBe("另一台机器 · 在线状态未知");
  });
});

describe("nested subtask rows", () => {
  const label = (id: string) => ({ "dev-vm": "dev-vm", mbp: "MacBook Pro" })[id] ?? id;

  test("a subtask names its machine only when it differs from its parent's", () => {
    expect(subtaskMachineLabel("mac-mini", "dev-vm", label)).toBe("dev-vm");
    expect(subtaskMachineLabel("mac-mini", "mbp", label)).toBe("MacBook Pro");
    expect(subtaskMachineLabel("dev-vm", "dev-vm", label)).toBeUndefined();
    expect(subtaskMachineLabel("mac-mini", "mac-mini", label)).toBeUndefined();
  });

  test("a waiting subtask in 等你处理 names its machine only when it differs from its parent's (attention() uses this)", () => {
    expect(waitingSubtaskDetail("mac-mini", "dev-vm", "批准", label)).toBe("dev-vm · 批准");
    expect(waitingSubtaskDetail("dev-vm", "dev-vm", "批准", label)).toBe("批准");
    expect(waitingSubtaskDetail("mac-mini", "mbp", "回复", label)).toBe("MacBook Pro · 回复");
    expect(waitingSubtaskDetail("mac-mini", "mac-mini", "回复", label)).toBe("回复");
  });
});

describe("thread activity and row labels", () => {
  const t = (badge: "waiting_approval" | "running" | "new_result" | null, waiting: string[] = []) => ({ badge, waiting: waiting as never[] });

  test("a thread that waits is drawn waiting, with or without the approval badge (as 等你处理 lists it)", () => {
    expect(threadActivity(t(null, ["question", "question"]))).toBe("waiting");
    expect(threadActivity(t("waiting_approval"))).toBe("waiting");
    expect(threadActivity(t("running", ["approval"]))).toBe("waiting");
  });

  test("running and a new result come from the badge, nothing else is a dot", () => {
    expect(threadActivity(t("running"))).toBe("running");
    expect(threadActivity(t("new_result"))).toBe("new");
    expect(threadActivity(t(null))).toBeNull();
  });

  test("a row's accessibility label carries what its dot and its hint say", () => {
    expect(rowLabel("签名测试补全", "waiting", "回答 · 2")).toBe("签名测试补全，等你处理，回答 · 2");
    expect(rowLabel("同步代码并查看工单", "new", "1 条新结果")).toBe("同步代码并查看工单，新结果，1 条新结果");
    expect(rowLabel("重构 berth worker 运行时", "running")).toBe("重构 berth worker 运行时，运行中");
    expect(rowLabel("platform-web 依赖升级", null)).toBe("platform-web 依赖升级");
    expect(rowLabel("子任务：定位", "waiting", "dev-vm")).toBe("子任务：定位，等你处理，dev-vm");
  });
});
