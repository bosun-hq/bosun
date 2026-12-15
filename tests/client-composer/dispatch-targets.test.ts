// 派给另一台机器 (apps/client/src/data/dispatch-targets.ts): when the composer offers it, which machines, runtimes and projects it
// lists, why an entry is greyed, and the draft it writes. The module has no UI imports and apps/client is ignored by `bun test`
// (bunfig.toml), so this file lives here. The menu itself is tested in apps/client/DispatchMenu.test.tsx. All data is synthetic.
import { describe, expect, test } from "bun:test";
import type { RuntimeSummary } from "@bosun/identity";
import type { MachineTaskPolicy } from "@bosun/protocol";
import { buildLocalCommands } from "../../apps/client/src/data/composer-menu.ts";
import {
  canDispatchFromThread, dispatchDraft, dispatchNotes, dispatchReasons, dispatchTargets, type DispatchChoice,
} from "../../apps/client/src/data/dispatch-targets.ts";
import { targetOfflineNote } from "../../apps/client/src/data/subtask-target.ts";
import type { Machine } from "../../apps/client/src/data/types.ts";

const runtime = (id: RuntimeSummary["id"], extra: Partial<RuntimeSummary> = {}): RuntimeSummary =>
  ({ id, version: "1.0.0", login: "logged_in", accountCount: 1, healthy: true, limits: [], ...extra });

const machine = (id: string, name: string, extra: Partial<Machine> = {}): Machine =>
  ({ id, name, online: true, lastSeen: "刚刚", runtimes: [runtime("claude"), runtime("codex")], ...extra });

const policy = (extra: Partial<MachineTaskPolicy> = {}): MachineTaskPolicy => ({
  revision: 1, cap: null, localCap: null,
  default: { decision: "accept", maxMode: "approval_required", projects: "all", runtimes: "all" }, peers: [], ...extra,
});

const settings = (taskPolicy: MachineTaskPolicy) => ({ daemonVersion: "0.1.0", registeredProjects: 2, labelRevision: 0, taskPolicy });

const SOURCE = "dev_source";
const projects = [
  { id: "prj_alpha", machineId: "dev_beta", name: "alpha" },
  { id: "prj_bravo", machineId: "dev_beta", name: "bravo" },
  { id: "prj_gamma", machineId: "dev_gamma", name: "gamma" },
  { id: "prj_own", machineId: SOURCE, name: "own" },
];

describe("when the entry exists", () => {
  test("only for a writable, non-scratch thread whose writer advertises taskOrchestrationV1", () => {
    expect(canDispatchFromThread({ writer: { taskOrchestrationV1: true }, writable: true, scratch: false })).toBe(true);
    expect(canDispatchFromThread({ writer: {}, writable: true, scratch: false })).toBe(false);
    expect(canDispatchFromThread({ writer: null, writable: true, scratch: false })).toBe(false);
    expect(canDispatchFromThread({ writer: { taskOrchestrationV1: true }, writable: false, scratch: false })).toBe(false);
    expect(canDispatchFromThread({ writer: { taskOrchestrationV1: true }, writable: true, scratch: true })).toBe(false);
    // Only the literal `true` counts.
    expect(canDispatchFromThread({ writer: { taskOrchestrationV1: "true" as unknown as true }, writable: true, scratch: false })).toBe(false);
  });

  test("the local command is listed only when the thread can dispatch: never a greyed stand-in", () => {
    const base = { canModel: true, canMode: true, canNew: true, stopState: "idle" as const, canTerminal: true };
    expect(buildLocalCommands(base).some((command) => command.id === "dispatch")).toBe(false);
    expect(buildLocalCommands({ ...base, canDispatch: false }).some((command) => command.id === "dispatch")).toBe(false);
    const listed = buildLocalCommands({ ...base, canDispatch: true }).find((command) => command.id === "dispatch");
    expect(listed).toEqual({ id: "dispatch", name: "dispatch", command: "/dispatch", description: "派给另一台机器", icon: "server" });
    expect(listed?.disabled).toBeUndefined();
  });
});

describe("candidates", () => {
  test("lists the other machines with their runtimes and registered projects, never the writer itself", () => {
    // Antigravity is a candidate only under its execution profile: both machines advertise profile subtasks and Gamma's agy row the profile.
    const list = dispatchTargets({
      source: SOURCE, projects, writer: { taskProfileChildren: true },
      machines: [machine(SOURCE, "Source"), machine("dev_beta", "Beta"),
        machine("dev_gamma", "Gamma", { taskProfileChildren: true, runtimes: [runtime("agy", { profiles: ["agy_native_default"] })] })],
    });
    expect(list.map((entry) => entry.id)).toEqual(["dev_beta", "dev_gamma"]);
    const beta = list[0]!;
    expect(beta.disabledReason).toBeUndefined();
    expect(beta.runtimes).toEqual([{ id: "claude", name: "Claude Code" }, { id: "codex", name: "Codex" }]);
    expect(beta.projects).toEqual([{ id: "prj_alpha", name: "alpha" }, { id: "prj_bravo", name: "bravo" }]);
    expect(list[1]!.runtimes).toEqual([{ id: "agy", name: "Antigravity", note: "派给 Antigravity 的任务每次都需要你在本线程批准执行配置" }]);
    expect(list[1]!.projects).toEqual([{ id: "prj_gamma", name: "gamma" }]);
  });

  test("offline, unknown presence and a rejecting policy grey the machine with the reason", () => {
    const list = dispatchTargets({
      source: SOURCE, projects,
      machines: [
        machine("dev_beta", "Beta", { online: false }),
        machine("dev_gamma", "Gamma", { presenceUnknown: true }),
        machine("dev_delta", "Delta", { machineSettings: settings(policy({ peers: [{ source: SOURCE, decision: "reject" }] })) }),
        machine("dev_echo", "Echo", { machineSettings: settings(policy({ default: { decision: "reject", maxMode: "read_only", projects: "all", runtimes: "all" } })) }),
      ],
    });
    const reason = (id: string) => list.find((entry) => entry.id === id)?.disabledReason;
    expect(reason("dev_beta")).toBe(dispatchReasons.offline);
    expect(reason("dev_gamma")).toBe(dispatchReasons.presenceUnknown);
    expect(reason("dev_delta")).toBe(dispatchReasons.rejects);
    expect(reason("dev_echo")).toBe(dispatchReasons.rejects);
  });

  test("a peer rule that accepts overrides a rejecting default; ask is a note, not a refusal", () => {
    const rejectAll = { decision: "reject" as const, maxMode: "read_only" as const, projects: "all" as const, runtimes: "all" as const };
    const list = dispatchTargets({
      source: SOURCE, projects,
      machines: [
        machine("dev_beta", "Beta", { machineSettings: settings(policy({ default: rejectAll, peers: [{ source: SOURCE, decision: "accept" }] })) }),
        machine("dev_gamma", "Gamma", { machineSettings: settings(policy({ peers: [{ source: SOURCE, decision: "ask" }] })) }),
      ],
    });
    expect(list.find((entry) => entry.id === "dev_beta")?.disabledReason).toBeUndefined();
    const gamma = list.find((entry) => entry.id === "dev_gamma")!;
    expect(gamma.disabledReason).toBeUndefined();
    expect(gamma.note).toBe(dispatchNotes.asks);
  });

  test("an unpublished policy is not called accepted or rejected", () => {
    const [beta] = dispatchTargets({ source: SOURCE, projects, machines: [machine("dev_beta", "Beta")] });
    expect(beta!.disabledReason).toBeUndefined();
    expect(beta!.note).toBeUndefined();
  });

  test("logged-out, unknown-login and unhealthy runtimes are greyed with their reason", () => {
    const [beta] = dispatchTargets({
      source: SOURCE, projects,
      machines: [machine("dev_beta", "Beta", { runtimes: [
        runtime("agy", { healthy: false }), runtime("codex", { login: "unknown" }), runtime("claude", { login: "logged_out" }),
      ] })],
    });
    expect(beta!.runtimes).toEqual([
      { id: "claude", name: "Claude Code", disabledReason: dispatchReasons.loggedOut },
      { id: "codex", name: "Codex", disabledReason: dispatchReasons.loginUnknown },
      { id: "agy", name: "Antigravity", disabledReason: dispatchReasons.unhealthy },
    ]);
    expect(beta!.disabledReason).toBe(dispatchReasons.noRuntimeUsable);
  });

  test("the default rule's allowlists grey runtimes and projects outside them when no peer rule applies", () => {
    const narrow = { decision: "accept" as const, maxMode: "approval_required" as const, projects: ["prj_bravo"], runtimes: ["codex"] };
    const [beta] = dispatchTargets({
      source: SOURCE, projects, machines: [machine("dev_beta", "Beta", { machineSettings: settings(policy({ default: narrow })) })],
    });
    expect(beta!.runtimes.find((entry) => entry.id === "claude")?.disabledReason).toBe(dispatchReasons.runtimeNotAllowed);
    expect(beta!.runtimes.find((entry) => entry.id === "codex")?.disabledReason).toBeUndefined();
    expect(beta!.projects.find((entry) => entry.id === "prj_alpha")?.disabledReason).toBe(dispatchReasons.projectNotAllowed);
    expect(beta!.projects.find((entry) => entry.id === "prj_bravo")?.disabledReason).toBeUndefined();
    // A peer rule publishes only its decision: its allowlists are unknown, so nothing is greyed on a guess.
    const [peer] = dispatchTargets({
      source: SOURCE, projects,
      machines: [machine("dev_beta", "Beta", { machineSettings: settings(policy({ default: narrow, peers: [{ source: SOURCE, decision: "accept" }] })) })],
    });
    expect(peer!.runtimes.every((entry) => !entry.disabledReason)).toBe(true);
    expect(peer!.projects.every((entry) => !entry.disabledReason)).toBe(true);
  });

  test("missing reports are not filled in", () => {
    const list = dispatchTargets({
      source: SOURCE, projects,
      inventoryReady: (id) => id !== "dev_gamma",
      machines: [
        machine("dev_beta", "Beta", { runtimes: undefined }),
        machine("dev_gamma", "Gamma"),
        machine("dev_hotel", "Hotel"),
      ],
    });
    const entry = (id: string) => list.find((item) => item.id === id)!;
    expect(entry("dev_beta").runtimes).toEqual([]);
    expect(entry("dev_beta").disabledReason).toBe(dispatchReasons.noRuntimeReport);
    expect(entry("dev_gamma").projects).toEqual([]);
    expect(entry("dev_gamma").disabledReason).toBe(dispatchReasons.projectsLoading);
    expect(entry("dev_hotel").disabledReason).toBe(dispatchReasons.noProjects);
  });

  test("the order does not depend on the input order; pickable machines come first", () => {
    const machines = [
      machine("dev_gamma", "Gamma", { online: false }), machine("dev_beta", "Beta"), machine("dev_delta", "Delta"),
      machine("dev_hotel", "Hotel"),
    ];
    const extra = [...projects, { id: "prj_delta", machineId: "dev_delta", name: "delta" }];
    const forward = dispatchTargets({ source: SOURCE, projects: extra, machines });
    const backward = dispatchTargets({ source: SOURCE, projects: [...extra].reverse(), machines: [...machines].reverse() });
    expect(backward).toEqual(forward);
    expect(forward.map((entry) => entry.id)).toEqual(["dev_beta", "dev_delta", "dev_gamma", "dev_hotel"]);
  });
});

describe("the draft", () => {
  const choice: DispatchChoice = {
    machine: { id: "dev_beta", name: "Beta" },
    runtime: { id: "codex", name: "Codex" },
    project: { id: "prj_alpha", name: "alpha" },
  };

  test("an empty draft gets the instruction and a task line to type after", () => {
    const next = dispatchDraft("", choice);
    expect(next.text).toBe([
      "请用 bosun 的 spawn_task 把下面的任务派给另一台机器，不要在当前机器上做：",
      "执行机：Beta（target: dev_beta）",
      "运行器：Codex（runtime: codex）",
      "项目：alpha（project: prj_alpha）",
      "任务：",
    ].join("\n"));
    expect(next.cursor).toBe(next.text.length);
    expect(dispatchDraft("  \n", choice).text).toBe(next.text);
  });

  test("text already typed stays first, unchanged, and the instruction refers to it", () => {
    const typed = "跑一遍 @src/store.ts 的测试";
    const next = dispatchDraft(`${typed}\n\n`, choice);
    expect(next.text.startsWith(`${typed}\n\n请用 bosun 的 spawn_task 把上面的任务派给另一台机器`)).toBe(true);
    expect(next.text).toContain("执行机：Beta（target: dev_beta）");
    expect(next.text).toContain("运行器：Codex（runtime: codex）");
    expect(next.text).toContain("项目：alpha（project: prj_alpha）");
    expect(next.cursor).toBe(next.text.length);
  });
});

describe("the subtask card's offline line", () => {
  test("only for an unfinished subtask whose machine is known to be offline", () => {
    expect(targetOfflineNote("running", { online: false, lastSeen: "5 分钟前" })).toBe("执行机离线 · 最后在线 5 分钟前");
    expect(targetOfflineNote("waiting_approval", { online: false, lastSeen: "" })).toBe("执行机离线");
    expect(targetOfflineNote("running", { online: true, lastSeen: "刚刚" })).toBeUndefined();
    expect(targetOfflineNote("running", { online: false, presenceUnknown: true, lastSeen: "" })).toBeUndefined();
    expect(targetOfflineNote("running", null)).toBeUndefined();
    expect(targetOfflineNote("done", { online: false, lastSeen: "1 小时前" })).toBeUndefined();
  });
});
