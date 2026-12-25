// What 派给另一台机器 offers: which machines, agents and projects can take a task, why one cannot, and the text it writes into
// the draft. The client starts no task: the agent of the thread does that with the `bosun` tool `spawn_task` once the user sends
// the text. What a machine does not report is left out or named as unknown, never guessed.
import type { Machine, MachineId, RuntimeId, RuntimeLabel, RuntimeSummary } from "../types.ts";
import { runtimeBlock } from "./runtime-setup.ts";
import { runtimeById, visibleMachineRuntimes } from "./runtime-visibility.ts";

/** The agents that can take a subtask. */
export const SUBTASK_RUNTIMES: readonly RuntimeId[] = ["claude", "codex", "agy"];
/** Decides itself what it asks for, so each subtask of it needs the user's approval. */
const NEEDS_APPROVAL: RuntimeId = "agy";

export interface DispatchRow {
  id: string;
  name: string;
  /** Why it cannot be picked. */
  disabledReason?: string;
}

export interface DispatchRuntime extends DispatchRow {
  id: RuntimeId;
  name: RuntimeLabel;
  /** Something to know that does not stop the pick. */
  note?: string;
}

export interface DispatchMachine extends DispatchRow {
  id: MachineId;
  note?: string;
  runtimes: DispatchRuntime[];
  projects: DispatchRow[];
}

const REASONS = {
  offline: "离线",
  presenceUnknown: "在线状态未知",
  rejects: "这台机器拒绝来自当前机器的任务",
  noRuntimeReport: "没有报告运行器",
  noRuntimeUsable: "没有可用的运行器",
  noProjects: "没有已登记的项目",
  noProjectUsable: "没有可用的项目",
  loggedOut: "未登录",
  loginUnknown: "登录状态未知",
  unhealthy: "健康检查未通过",
  runtimeNotAllowed: "这台机器不接受这个运行器的任务",
  projectNotAllowed: "这台机器不接受这个项目的任务",
} as const;

const allows = (list: "all" | readonly string[] | undefined, id: string) => list === undefined || list === "all" || list.includes(id);

/** What `target` does with tasks from `source`. The limits of the default rule are not known to hold for a machine with its own rule. */
function ruleFor(target: Machine, source: MachineId) {
  const policy = target.taskPolicy;
  if (!policy) return undefined;
  const peer = policy.peers.find(entry => entry.source === source);
  return peer ? { decision: peer.decision } : policy.default;
}

function runtimeReason(row: RuntimeSummary, target: Machine, source: Machine | undefined, allowed: "all" | readonly string[] | undefined): string | undefined {
  if (row.login === "logged_out") return REASONS.loggedOut;
  if (row.login === "unknown") return REASONS.loginUnknown;
  if (row.healthy === false) return REASONS.unhealthy;
  if (!allows(allowed, row.id)) return REASONS.runtimeNotAllowed;
  if (row.id !== NEEDS_APPROVAL) return undefined;
  const block = runtimeBlock(row, target.name);
  if (block) return block;
  if (!source?.runsSubtaskProfiles) return "当前机器的 Bosun 版本不支持派发 Antigravity 子任务";
  return target.runsSubtaskProfiles ? undefined : "目标机器的 Bosun 版本不支持 Antigravity 子任务";
}

const byName = <T extends DispatchRow>(a: T, b: T) => a.name.localeCompare(b.name) || (a.id < b.id ? -1 : 1);

/** Every other machine of the account, those that can take a task first. */
export function dispatchTargets(sourceId: MachineId, machines: readonly Machine[]): DispatchMachine[] {
  const source = machines.find(machine => machine.id === sourceId);
  return machines.filter(machine => machine.id !== sourceId).map((machine): DispatchMachine => {
    const rule = ruleFor(machine, sourceId);
    const limits = rule && "projects" in rule ? rule : undefined;
    const reported = visibleMachineRuntimes(machine);
    const runtimes = SUBTASK_RUNTIMES.flatMap((id): DispatchRuntime[] => {
      const row = reported.find(entry => entry.id === id);
      if (!row) return [];
      const reason = runtimeReason(row, machine, source, limits?.runtimes);
      const name = runtimeById(id)!.label;
      return [{
        id, name,
        ...(reason ? { disabledReason: reason } : id === NEEDS_APPROVAL ? { note: `派给 ${name} 的任务每次都需要你在本线程批准执行配置` } : {}),
      }];
    });
    const projects = machine.projects.map((project): DispatchRow => ({
      id: project.id, name: project.name || "未命名项目",
      ...(!allows(limits?.projects, project.id) && { disabledReason: REASONS.projectNotAllowed }),
    })).sort(byName);
    const usable = (rows: readonly DispatchRow[]) => rows.some(row => !row.disabledReason);
    const reason = !machine.online ? REASONS.offline
      : machine.presenceUnknown ? REASONS.presenceUnknown
      : rule?.decision === "reject" ? REASONS.rejects
      : machine.runtimes.length === 0 ? REASONS.noRuntimeReport
      : !usable(runtimes) ? REASONS.noRuntimeUsable
      : projects.length === 0 ? REASONS.noProjects
      : !usable(projects) ? REASONS.noProjectUsable
      : undefined;
    return {
      id: machine.id, name: machine.name, runtimes, projects,
      ...(reason ? { disabledReason: reason } : rule?.decision === "ask" ? { note: "接单前需要在这台机器上批准" } : {}),
    };
  }).sort((a, b) => Number(!!a.disabledReason) - Number(!!b.disabledReason) || byName(a, b));
}

/** The second line of a machine that can be picked. */
export function dispatchMachineDetail({ runtimes, projects, note }: DispatchMachine): string {
  const usable = <T extends DispatchRow>(rows: readonly T[]) => rows.filter(row => !row.disabledReason);
  return [usable(runtimes).map(runtime => runtime.name).join("、"), `${usable(projects).length} 个项目`, note].filter(Boolean).join(" · ");
}

export interface DispatchChoice {
  machine: Pick<DispatchMachine, "id" | "name">;
  runtime: Pick<DispatchRuntime, "id" | "name">;
  project: Pick<DispatchRow, "id" | "name">;
}

/** Puts the instruction around what is written already. The text before it stays in place, so that `@` names keep theirs. */
export function dispatchDraft(current: string, { machine, runtime, project }: DispatchChoice): string {
  const kept = current.replace(/\s+$/u, "");
  const instruction = [
    `请用 bosun 的 spawn_task 把${kept ? "上面" : "下面"}的任务派给另一台机器，不要在当前机器上做：`,
    `执行机：${machine.name}（target: ${machine.id}）`,
    `运行器：${runtime.name}（runtime: ${runtime.id}）`,
    `项目：${project.name}（project: ${project.id}）`,
    ...(runtime.id === NEEDS_APPROVAL ? [`（${runtime.name} 子任务需要我在本线程批准执行配置）`] : []),
  ].join("\n");
  return kept ? `${kept}\n\n${instruction}` : `${instruction}\n任务：`;
}
