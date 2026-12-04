// Removing a project registration from Settings → 项目: the signed `project_remove` command (protocol §5.2.3, #730) from the
// client's side: its closed body, how a failure maps to an outcome, the strict reader of the machine's reply, and the words.
// Pure TypeScript with no UI imports, so `bun test` covers it from tests/client-projects.
//
// The contract types stay here, behind `ProjectSource.removeProject`, because packages/protocol has no parser for them
// on this branch (a change there needs a `contract` issue and a second reviewer, AGENTS.md rule 7).
import { ProtocolError } from "@bosun/protocol";
import type { Project } from "./projects";

export const PROJECT_REMOVE = "project_remove";
/** §5.2.3: the machine answers `invalid` for a deadline more than 300 000 ms ahead of its own clock. */
export const PROJECT_REMOVE_DEADLINE_MAX_MS = 300_000;
/** The deadline this client signs: a minute under the limit, so a client clock a little ahead of the machine's still passes. */
export const PROJECT_REMOVE_DEADLINE_MS = 240_000;

/** How a signed removal ended, as far as this client can honestly say. */
export type RemoveProjectOutcome =
  /** `accepted: applied`: the registration is absent (removed now, or `already` absent). The files and threads are untouched. */
  | { kind: "removed"; already?: true }
  /** Work of the project is active (a run, an approval, a queued item, a terminal, a preview, a worktree in use); nothing was removed. */
  | { kind: "busy" }
  /** The machine did not answer; nothing was sent. */
  | { kind: "offline" }
  /** Another machine holds this registration, or the machine is not eligible to serve the removal. */
  | { kind: "not_target" }
  /** The signed deadline had passed before the machine acted; nothing was removed. */
  | { kind: "expired" }
  /** The machine refused the body or deadline: the usual cause is a clock more than a minute off. */
  | { kind: "invalid" }
  /** The machine cannot decide now (for instance an ambiguous legacy registration); nothing was changed. */
  | { kind: "unavailable" }
  /** The machine does not offer §5.2.3. */
  | { kind: "unsupported" }
  /** The registration may or may not be gone (`indeterminate: delivery_unknown`, or no authenticated answer). Only a newer verified inventory or a fresh confirmation settles it. */
  | { kind: "unknown" }
  /** The command never left this client. */
  | { kind: "not_sent" }
  /** The device list is frozen after a fork (§11.2): signing is paused until recovery. Nothing was sent. */
  | { kind: "paused" }
  /** The device list is still catching up. Nothing was sent. */
  | { kind: "behind" }
  /** The machine refused this device (`not_client`) or its device list (`fork`, `missing_checkpoint`, `wrong_account`): a repeat cannot succeed. */
  | { kind: "refused" }
  /** Any other refusal. */
  | { kind: "failed" };

export const removeProjectMessages: Record<Exclude<RemoveProjectOutcome["kind"], "removed">, string> = {
  busy: "机器正忙：项目里还有运行中、等你处理或排队的事，或者终端和预览在使用它，也可能是上一次移除还在收尾。稍后再看看。",
  offline: "机器离线，命令没有发出，恢复后再移除。",
  not_target: "这台机器不能处理这个项目的移除，命令没有执行。",
  expired: "确认已过期，什么都没有改动，请重试。",
  invalid: "机器拒绝了这个命令，什么都没有改动。两台设备的时钟相差超过一分钟时也会这样。",
  unavailable: "这台机器现在无法处理这个项目，什么都没有改动，稍后重试。",
  unsupported: "这台机器不支持移除项目。",
  unknown: "不确定有没有移除，机器可能仍在处理。项目列表会在机器同步后更新，也可以再确认一次。",
  not_sent: "命令没有发出，请重试。",
  paused: "设备列表出现分叉，签名命令已暂停，命令没有发出。",
  behind: "设备列表还没有同步完，命令没有发出，稍后重试。",
  refused: "机器拒绝了这个设备或它的设备列表，重试也不会成功。请先检查设备状态。",
  failed: "没有移除，请重试。",
};

/** Every press signs a new command with a new deadline. A retry after `unknown` is safe: if the first command took effect,
 * the machine answers that the registration is already absent. A frozen device list (`paused`) has nothing to retry. */
export function canRetryRemoval(kind: RemoveProjectOutcome["kind"]): boolean {
  return kind === "busy" || kind === "offline" || kind === "expired" || kind === "invalid" || kind === "unavailable" || kind === "unknown" ||
    kind === "not_sent" || kind === "behind" || kind === "failed";
}

/** The lines of the confirmation (§5.2.3). Only the registration goes: the folder, its files, the worktrees and the
 * threads with their history stay. The threads keep their history but can no longer be continued, and adding the folder
 * again makes a new registration that does not take them over. */
export function removeProjectLines(where: string): string[] {
  return [
    `只取消 ${where} 上的登记，项目文件夹、独立工作区和里面的文件都不会被删除`,
    "项目里的线程和聊天记录会保留，但不能再向它们发新消息",
    "之后重新添加这个项目会得到一个新的登记，已有的线程不会自动归到它名下",
  ];
}

const PROJECT_ID = /^prj_[a-z0-9_-]{1,60}$/;

/** The closed `project_remove` body (the signer adds `ckpt`): the registry id and a deadline, and nothing else. The deadline
 * is computed when sending, never when the dialog opens. */
export function projectRemoveBody(project: string, now: number): { op: typeof PROJECT_REMOVE; project: string; expiresAt: number } {
  if (typeof project !== "string" || !PROJECT_ID.test(project) || !Number.isFinite(now)) throw new ProtocolError("invalid", "Invalid project");
  return { op: PROJECT_REMOVE, project, expiresAt: Math.floor(now) + PROJECT_REMOVE_DEADLINE_MS };
}

type Failure = { code?: unknown; result?: { outcome?: unknown; reason?: unknown } };

/**
 * Maps what a signed `project_remove` threw to an outcome. `sealed` is whether the command was signed: before that nothing
 * can have reached the machine. After it, anything that is not a signed refusal (an `indeterminate` result, no answer, a
 * reply this client could not read, a closed client) is `unknown`, never "failed": the registration may be gone.
 */
export function projectRemoveFailure(error: unknown, sealed = true): RemoveProjectOutcome {
  const { code, result } = (typeof error === "object" && error !== null ? error : {}) as Failure;
  if (!sealed) {
    if (code === "fork") return { kind: "paused" };
    if (code === "list_behind") return { kind: "behind" };
    return { kind: "not_sent" };
  }
  if (result && typeof result === "object") {
    if (result.outcome === "indeterminate") return { kind: "unknown" };
    switch (result.reason) {
      case "busy": return { kind: "busy" };
      case "not_target": return { kind: "not_target" };
      case "expired": return { kind: "expired" };
      case "invalid": return { kind: "invalid" };
      case "unavailable": return { kind: "unavailable" };
      case "unsupported_op": return { kind: "unsupported" };
      case "fork": case "missing_checkpoint": case "not_client": case "wrong_account": case "list_behind": return { kind: "refused" };
      case "delivery_unknown": return { kind: "unknown" };
      default: return { kind: "failed" };
    }
  }
  if (code === "not_sent" || code === "mailbox_full") return { kind: "not_sent" };
  return { kind: "unknown" };
}

const REJECTIONS: ReadonlySet<string> = new Set([
  "busy", "not_target", "not_client", "expired", "invalid", "unsupported_op", "unavailable", "internal_error",
  "missing_checkpoint", "wrong_account", "fork",
]);
const ACCEPTED_FIELDS = ["op", "replyTo", "outcome", "disposition", "project", "removed", "already", "at", "ckpt"];
const REJECTED_FIELDS = ["op", "replyTo", "outcome", "reason", "at", "ckpt"];
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export type ProjectRemoveReply =
  | { outcome: "accepted"; disposition: "applied"; replyTo: string; at: number; project: string; removed: boolean; already: boolean }
  | { outcome: "rejected"; reason: string; replyTo: string; at: number }
  | { outcome: "indeterminate"; reason: "delivery_unknown"; replyTo: string; at: number };

/**
 * Strict reader of the machine's reply to `project_remove` (§5.2.3). Success is exactly
 * `{outcome:"accepted", disposition:"applied", project, removed, already}` echoing the requested project, with `removed`
 * and `already` opposite booleans; a rejection or the one indeterminate answer (`delivery_unknown`) carries only the common
 * fields. Anything else is `invalid`, and the caller treats it as uncertain.
 */
export function parseProjectRemoveReply(body: Record<string, unknown>, project: string | undefined): ProjectRemoveReply {
  const { replyTo, outcome, at } = body;
  const fields = outcome === "accepted" ? ACCEPTED_FIELDS : REJECTED_FIELDS;
  if (body.op !== "command_result" || typeof replyTo !== "string" || !ID.test(replyTo) || !Number.isSafeInteger(at) || (at as number) < 0 ||
      (outcome !== "accepted" && outcome !== "rejected" && outcome !== "indeterminate") ||
      Object.keys(body).some(key => !fields.includes(key))) {
    throw new ProtocolError("invalid", "Invalid project removal reply");
  }
  const common = { replyTo, at: at as number };
  if (outcome === "accepted") {
    const { removed, already } = body;
    if (body.disposition !== "applied" || !project || body.project !== project || typeof removed !== "boolean" ||
        typeof already !== "boolean" || removed === already) {
      throw new ProtocolError("invalid", "Unexpected project removal outcome");
    }
    return { ...common, outcome, disposition: "applied", project, removed, already };
  }
  if (typeof body.reason !== "string" || !ID.test(body.reason)) throw new ProtocolError("invalid", "Invalid project removal reason");
  if (outcome === "indeterminate") {
    if (body.reason !== "delivery_unknown") throw new ProtocolError("invalid", "Unexpected project removal outcome");
    return { ...common, outcome, reason: "delivery_unknown" };
  }
  return { ...common, outcome, reason: REJECTIONS.has(body.reason) ? body.reason : "internal_error" };
}

/** One registration of a repository: a machine and the id it registered the project under. A machine that holds the
 * repository twice has two registrations, and each is removed on its own, with its own confirmation. */
export type ProjectRegistration = { machineId: string; machine: string; project: string; branch: string | null };

export type ProjectRow = { key: string; name: string; machines: string[]; registrations: ProjectRegistration[] };

/** One row per repository, in the order the source lists it. Machines the directory does not know are left out. */
export function projectRows(projects: Project[], machineName: (id: string) => string | undefined): ProjectRow[] {
  const groups = new Map<string, ProjectRow>();
  for (const project of projects) {
    const key = project.remote ?? `${project.machineId}/${project.id}`;
    const group = groups.get(key) ?? { key, name: project.name, machines: [], registrations: [] };
    const machine = machineName(project.machineId);
    if (machine) {
      if (!group.machines.includes(machine)) group.machines.push(machine);
      group.registrations.push({ machineId: project.machineId, machine, project: project.id, branch: project.branch });
    }
    groups.set(key, group);
  }
  return [...groups.values()];
}

export type RemoveEntry = { id: string; label: string; registration: ProjectRegistration; /** What the dialog calls the registration. */ where: string };

/** The menu of a row: one plain entry for a single registration, otherwise one per registration. Two registrations on the
 * same machine are told apart by their branch, else by their order, because no path is ever shown. Only registrations on a
 * machine that advertises `projectRemoval` get an entry (`eligible`); a row with none has no menu at all. */
export function removeEntries(row: ProjectRow, eligible: (registration: ProjectRegistration) => boolean = () => true): RemoveEntry[] {
  const only = row.registrations.length === 1;
  return row.registrations.filter(eligible).map((registration) => {
    const onMachine = row.registrations.filter((entry) => entry.machineId === registration.machineId);
    const mark = onMachine.length > 1 ? registration.branch ?? `第 ${onMachine.indexOf(registration) + 1} 个` : null;
    const where = mark ? `${registration.machine} · ${mark}` : registration.machine;
    return { id: `${registration.machineId}/${registration.project}`, label: only ? "移除项目" : `从 ${where} 移除`, registration, where };
  });
}

/** Sends one signed removal. A command that cannot even be built is "not sent". */
export async function removeRegistration(
  remove: (machine: string, project: string) => Promise<RemoveProjectOutcome>,
  registration: ProjectRegistration,
): Promise<RemoveProjectOutcome> {
  try { return await remove(registration.machineId, registration.project); } catch { return { kind: "not_sent" }; }
}
