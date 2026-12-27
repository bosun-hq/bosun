import type { MachineTaskPolicy, PermissionMode } from "@bosun/protocol";
import type { Machine, MachineId } from "../types.ts";

export type TaskPolicyDecision = MachineTaskPolicy["default"]["decision"];

/** One change of `machine_task_policy_set`. `default` drops the rule for that machine. */
export type TaskPolicyEdit =
  | { cap: PermissionMode }
  | { default: { decision?: TaskPolicyDecision; projects?: "all" | string[] } }
  | { peer: { source: MachineId; decision: TaskPolicyDecision | "default" } };

export const TASK_POLICY_TEXT: Readonly<Record<TaskPolicyDecision, string>> = {
  accept: "自动接受",
  ask: "先问我",
  reject: "拒绝",
};

/** No task from another machine runs with more than this. */
export const taskPolicyCap = (policy: MachineTaskPolicy): PermissionMode => policy.cap ?? policy.default.maxMode;

export interface TaskPolicySource {
  id: MachineId;
  name: string;
  /** What was remembered for this machine. Without it the default applies. */
  decision?: TaskPolicyDecision;
}

/**
 * Every machine that could send `target` a task, and those that a rule is remembered for though they are gone. An old
 * enrollment in `replaced` sends nothing any more, and a rule for it does not count for the current machine.
 */
export function taskPolicySources(
  policy: MachineTaskPolicy,
  target: MachineId,
  machines: readonly Machine[],
  replaced: Pick<ReadonlyMap<MachineId, unknown>, "has"> = new Map(),
): TaskPolicySource[] {
  const decisions = new Map(policy.peers.filter(p => p.source !== target && !replaced.has(p.source)).map(p => [p.source, p.decision]));
  const known = machines.filter(m => m.id !== target && !replaced.has(m.id)).map(m => {
    const decision = decisions.get(m.id);
    decisions.delete(m.id);
    return { id: m.id, name: m.name, ...(decision ? { decision } : {}) };
  });
  return [...known, ...[...decisions].map(([id, decision]) => ({ id, name: "已移除的机器", decision }))];
}

/** The projects that tasks may use, in words. */
export function taskPolicyProjects(policy: MachineTaskPolicy, machine: Machine): string {
  const { projects } = policy.default;
  if (projects === "all") return "所有已登记的项目";
  const names = projects.map(id => machine.projects.find(p => p.id === id)?.name).filter(name => name !== undefined);
  if (names.length === 0) return "没有可用的项目";
  return names.length <= 2 ? `只能用 ${names.join("、")}` : `只能用 ${names[0]} 等 ${names.length} 个项目`;
}

/** The policy after an edit, as the machine reports it. */
export function applyTaskPolicyEdit(policy: MachineTaskPolicy, edit: TaskPolicyEdit): MachineTaskPolicy {
  const next = { ...policy, revision: policy.revision + 1 };
  if ("cap" in edit) return { ...next, cap: edit.cap, default: { ...policy.default, maxMode: edit.cap } };
  if ("default" in edit) return { ...next, default: { ...policy.default, ...edit.default } };
  const { source, decision } = edit.peer;
  const peers = policy.peers.filter(p => p.source !== source);
  if (decision !== "default") peers.push({ source, decision });
  return { ...next, peers: peers.sort((a, b) => (a.source < b.source ? -1 : 1)) };
}
