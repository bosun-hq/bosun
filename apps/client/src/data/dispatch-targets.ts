// The composer's 派给另一台机器 entry: when it exists, which machines, runtimes and projects it offers, why an entry is greyed,
// and the instruction it writes into the draft. Pure TypeScript with no UI imports, so `bun test` covers it from
// tests/client-composer.
//
// The client has no command that spawns a task: the parent agent does that with the `bosun` MCP tool `spawn_task` (protocol
// §8.4), under the thread's approval card and mode ceiling. The entry only writes a visible instruction into the draft, which
// the person reads, edits and sends. Every candidate comes from the verified machine directory (signed, sealed inventory:
// presence, `runtimes`, `machineSettings.taskPolicy`) and the registered project list. What the directory does not say is not
// listed and is not guessed: a machine without a runtime report offers no runtime, an unpublished policy is not called
// "accepted" or "rejected".
import type { RuntimeSummary } from "@bosun/identity";
import type { ProfileId } from "@bosun/protocol";
import { peerDecision } from "./machine-settings";
import { dispatchProfileNotes, runtimeRowBlock, targetProfileExpectation } from "./native-profiles";
import { runtimeById, SUBTASK_RUNTIMES } from "./runtime-registry";
import type { Project } from "./projects";
import { runtimeNames } from "./runtime-labels";
import type { Machine, MachineId, Runtime } from "./types";

export type RuntimeId = RuntimeSummary["id"];

/** Whether the parent thread can offer the entry at all. */
export type DispatchGateInput = {
  /** The parent thread's writer machine, from the verified directory. */
  writer: Pick<Machine, "taskOrchestrationV1"> | null | undefined;
  /** The thread can be written from this client (not imported, not revoked, not a read-only source or child view). */
  writable: boolean;
  /** A project-less scratch thread cannot delegate (§5.2.1, §8.1). */
  scratch: boolean;
};

/** The entry is drawn only when its writer advertises `taskOrchestrationV1: true` (literal), the thread is writable, and it is
 * not a scratch thread. Otherwise it is not drawn at all: no greyed entry stands for a capability that is not there. */
export function canDispatchFromThread(input: DispatchGateInput): boolean {
  return input.writer?.taskOrchestrationV1 === true && input.writable && !input.scratch;
}

export type DispatchRuntime = {
  id: RuntimeId;
  name: Runtime;
  /** Set when the runtime cannot take the task; the sentence the row shows. */
  disabledReason?: string;
  /** A fact worth knowing that does not stop the pick (DSH needs the person's approval each time). */
  note?: string;
};

export type DispatchProject = {
  id: string;
  name: string;
  disabledReason?: string;
};

export type DispatchMachine = {
  id: MachineId;
  name: string;
  online: boolean;
  /** Set when nothing on this machine can be picked; the sentence the row shows. */
  disabledReason?: string;
  /** A fact worth knowing that does not stop the pick (the target asks before it runs a task from this machine). */
  note?: string;
  runtimes: DispatchRuntime[];
  projects: DispatchProject[];
};

export type DispatchTargetsInput = {
  /** The parent thread's writer: the machine that would send the task. It is not offered as a target. */
  source: MachineId;
  /** That writer's verified inventory: whether it dispatches subtasks under an execution profile (§8.4). */
  writer?: Pick<Machine, "taskProfileChildren"> | null | undefined;
  machines: readonly Machine[];
  /** The registered projects across the account's machines. */
  projects: readonly Pick<Project, "id" | "machineId" | "name">[];
  /** False while a machine's inventory has not been read yet, so an empty list does not mean "no projects". */
  inventoryReady?: (machine: MachineId) => boolean;
};

export const dispatchReasons = {
  offline: "离线",
  presenceUnknown: "在线状态未知",
  rejects: "这台机器拒绝来自当前机器的任务",
  noRuntimeReport: "没有报告运行器",
  noRuntimeUsable: "没有可用的运行器",
  noProjects: "没有已登记的项目",
  projectsLoading: "项目清单还没读到",
  noProjectUsable: "没有可用的项目",
  loggedOut: "未登录",
  loginUnknown: "登录状态未知",
  unhealthy: "健康检查未通过",
  runtimeNotAllowed: "这台机器不接受这个运行器的任务",
  projectNotAllowed: "这台机器不接受这个项目的任务",
} as const;

export const dispatchNotes = {
  asks: "接单前需要在这台机器上批准",
} as const;

/**
 * The target's published rule toward `source` (§8.6, §5.13): a peer rule carries only its decision, so the default rule's project
 * and runtime allowlists are known to apply only when the source has no peer rule of its own. Without a published policy
 * nothing is known.
 */
function targetRule(machine: Machine, source: MachineId) {
  const policy = machine.machineSettings?.taskPolicy;
  if (!policy) return undefined;
  const peer = policy.peers.some((entry) => entry.source === source);
  return {
    decision: peerDecision(policy, source),
    projects: peer ? undefined : policy.default.projects,
    runtimes: peer ? undefined : policy.default.runtimes,
  };
}

const allows = (list: "all" | readonly string[] | undefined, id: string) => list === undefined || list === "all" || list.includes(id);

function dispatchProfileBlockFor(
  source: Pick<Machine, "taskProfileChildren"> | null | undefined,
  target: Pick<Machine, "taskProfileChildren">,
  runtimeRow: NonNullable<Machine["runtimes"]>[number],
  label: Runtime,
  executionProfile: { id: ProfileId; name: string },
): string | undefined {
  if (source?.taskProfileChildren !== true) return `当前机器的 Bosun 版本不支持派发 ${label} 子任务`;
  if (target.taskProfileChildren !== true) return `目标机器的 Bosun 版本不支持 ${label} 子任务`;
  if (!runtimeRow.profiles?.includes(executionProfile.id)) return `目标机器已关闭 ${executionProfile.name}`;
  return undefined;
}

function runtimesOf(machine: Machine, allowed: "all" | readonly string[] | undefined, input: DispatchTargetsInput): DispatchRuntime[] {
  const reported = machine.runtimes ?? [];
  // In list order, so two clients list them the same way.
  return SUBTASK_RUNTIMES.flatMap(({ id, label, profile: executionProfile }) => {
    const runtime = reported.find((entry) => entry.id === id);
    if (!runtime) return [];
    // A profiled runtime runs a subtask only under its execution profile: both writers must advertise profile subtasks and
    // the target's row must list the profile (§8.4). Without a profile entry in its rule the target asks its own user for each
    // attempt.
    const profile = executionProfile
      ? (runtimeRowBlock(id, runtime, machine.name) ?? dispatchProfileBlockFor(input.writer, machine, runtime, label, executionProfile))
      : undefined;
    const reason = runtime.login === "logged_out" ? dispatchReasons.loggedOut
      : runtime.login === "unknown" ? dispatchReasons.loginUnknown
      : runtime.healthy === false ? dispatchReasons.unhealthy
      : !allows(allowed, id) ? dispatchReasons.runtimeNotAllowed
      : profile;
    const asks = executionProfile && !reason && targetProfileExpectation(machine, input.source, executionProfile.id) === "ask";
    const note = executionProfile && !reason
      ? [`派给 ${label} 的任务每次都需要你在本线程批准执行配置`, ...(asks ? [dispatchProfileNotes.targetAsks] : [])].join("；") : undefined;
    return [{ id, name: label, ...(reason && { disabledReason: reason }), ...(note && { note }) }];
  });
}

function projectsOf(machine: Machine, input: DispatchTargetsInput, allowed: "all" | readonly string[] | undefined): DispatchProject[] {
  return input.projects
    .filter((project) => project.machineId === machine.id)
    .map((project) => ({
      id: project.id,
      name: project.name || "未命名项目",
      ...(!allows(allowed, project.id) && { disabledReason: dispatchReasons.projectNotAllowed }),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Every other machine of the account, with its runtimes and registered projects, each greyed with its reason when it cannot take
 * the task. Pickable machines come first, then by name; the order does not depend on the input order. */
export function dispatchTargets(input: DispatchTargetsInput): DispatchMachine[] {
  const list = input.machines
    .filter((machine) => machine.id !== input.source)
    .map((machine): DispatchMachine => {
      const rule = targetRule(machine, input.source);
      const runtimes = runtimesOf(machine, rule?.runtimes, input);
      const ready = input.inventoryReady?.(machine.id) ?? true;
      const projects = ready ? projectsOf(machine, input, rule?.projects) : [];
      const reachable = machine.online && machine.presenceUnknown !== true;
      const reason = !reachable ? (machine.online ? dispatchReasons.presenceUnknown : dispatchReasons.offline)
        : rule?.decision === "reject" ? dispatchReasons.rejects
        : !machine.runtimes ? dispatchReasons.noRuntimeReport
        : !runtimes.some((runtime) => !runtime.disabledReason) ? dispatchReasons.noRuntimeUsable
        : !ready ? dispatchReasons.projectsLoading
        : projects.length === 0 ? dispatchReasons.noProjects
        : !projects.some((project) => !project.disabledReason) ? dispatchReasons.noProjectUsable
        : undefined;
      return {
        id: machine.id, name: machine.name, online: reachable, runtimes, projects,
        ...(reason && { disabledReason: reason }),
        ...(!reason && rule?.decision === "ask" && { note: dispatchNotes.asks }),
      };
    });
  return list.sort((a, b) => Number(!!a.disabledReason) - Number(!!b.disabledReason) ||
    a.name.localeCompare(b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export type DispatchChoice = {
  machine: Pick<DispatchMachine, "id" | "name">;
  runtime: Pick<DispatchRuntime, "id" | "name">;
  project: Pick<DispatchProject, "id" | "name">;
};

/** The instruction lines: the names a person reads, with the exact ids `spawn_task` takes (`target`, `runtime`, `project`). */
export function dispatchInstruction(choice: DispatchChoice, about: "below" | "above"): string {
  return [
    `请用 bosun 的 spawn_task 把${about === "below" ? "下面" : "上面"}的任务派给另一台机器，不要在当前机器上做：`,
    `执行机：${choice.machine.name}（target: ${choice.machine.id}）`,
    `运行器：${choice.runtime.name}（runtime: ${choice.runtime.id}）`,
    `项目：${choice.project.name}（project: ${choice.project.id}）`,
    ...(runtimeById(choice.runtime.id)?.profile?.subtasks ? [`（${runtimeNames[choice.runtime.id]} 子任务需要我在本线程批准执行配置）`] : []),
  ].join("\n");
}

/**
 * The draft after a pick. An empty draft gets the instruction and a `任务：` line to type after. A draft that already holds text
 * keeps it as it is at the start (so `@` mentions keep their positions) and gets the instruction after it. Nothing is sent: the
 * cursor goes to the end and the person reads, edits and sends it.
 */
export function dispatchDraft(current: string, choice: DispatchChoice): { text: string; cursor: number } {
  const kept = current.replace(/\s+$/u, "");
  const text = kept.trim() === ""
    ? `${dispatchInstruction(choice, "below")}\n任务：`
    : `${kept}\n\n${dispatchInstruction(choice, "above")}`;
  return { text, cursor: text.length };
}
