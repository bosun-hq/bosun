// Settings → 机器: what the page may offer for one machine and what a refused edit says (protocol §5.13, #554).
// Pure TypeScript with no UI imports, so `bun test` covers it from tests/client-machines.
//
// Three rules shape everything here:
//  - A value is drawn only from the machine's verified inventory (`machineSettings`, `terminalPolicy`). A command that was
//    accepted does not change what is shown: the inventory the machine publishes next does (§5.13 "applies the label and
//    policy only from verified discovery"). There is no optimistic value.
//  - A control is enabled only when the machine advertised it, this client can sign it, and the account connection is up
//    (a frozen or behind device list is not "connected"). Otherwise the page keeps a disabled control with a dash.
//  - A refusal says what actually happened. A reply that never came is `unknown`, never success and never a plain failure.
import {
  readTerminalPolicy, type MachineTaskPolicy, type MachineTaskPolicyPatch, type TaskPolicyRule, type TerminalPolicyMode,
  type TerminalPolicySnapshot,
} from "@bosun/protocol";
import { MODE_LABEL, MODE_RANK, type PermissionMode } from "./permissions";
import { isPlaceholderName } from "./machine-name";
import type { Machine } from "./types";

export type Decision = TaskPolicyRule["decision"];

export const decisionOptions: { value: Decision; label: string }[] = [
  { value: "accept", label: "自动接受" },
  { value: "ask", label: "需要你批准" },
  { value: "reject", label: "拒绝" },
];
export const decisionLabel = (decision: Decision): string => decisionOptions.find(option => option.value === decision)!.label;

/** Strictest first: the order of the menu. */
export const modeOptions: { value: PermissionMode; label: string }[] = (Object.keys(MODE_RANK) as PermissionMode[])
  .sort((a, b) => MODE_RANK[a] - MODE_RANK[b]).map(value => ({ value, label: MODE_LABEL[value] }));

/** What the terminal switch grants when on (§5.12 "account" mode): without it the row says nothing about the consequence. */
export const terminalGrant = "开启后，同一账号的客户端可以自动在这台机器所有已登记的项目里打开终端。";

export const terminalLabels: Record<TerminalPolicyMode, string> = { account: "允许", disabled: "禁用" };

// ---- Which controls are offered -------------------------------------------------------------------------------------

/** What this window can do, independent of any one machine. */
export type MachineAbilities = {
  /** The account connection is up with a usable device list (not behind, not frozen, not reconnecting). */
  connected: boolean;
  /** The signed client commands this window has. */
  signs: { rename: boolean; taskPolicy: boolean; terminal: boolean; remove: boolean };
};

/** A machine can take a change only while it is reachable. Relay presence is advisory, so an unknown presence is not "online". */
export const machineReachable = (machine: Pick<Machine, "online" | "presenceUnknown">): boolean =>
  machine.online && machine.presenceUnknown !== true;

export type MachineControls = {
  rename: { enabled: boolean };
  /** The §8.6 snapshot, when the machine advertised it. Absent: every policy value is a dash. */
  policy?: MachineTaskPolicy;
  policyEnabled: boolean;
  terminal?: TerminalPolicySnapshot;
  terminalEnabled: boolean;
  /** Removal is a local command that revokes the machine from the account; the machine need not advertise anything or be online. */
  removeEnabled: boolean;
};

export function machineControls(machine: Machine, abilities: MachineAbilities): MachineControls {
  const writable = abilities.connected && machineReachable(machine);
  const settings = machine.machineSettings;
  const policy = settings?.taskPolicy;
  const terminal = readTerminalPolicy(machine.terminalPolicy);
  return {
    rename: { enabled: writable && abilities.signs.rename && settings !== undefined },
    ...(policy && { policy }),
    policyEnabled: writable && abilities.signs.taskPolicy && policy !== undefined,
    ...(terminal && { terminal }),
    terminalEnabled: writable && abilities.signs.terminal && terminal !== undefined,
    removeEnabled: abilities.connected && abilities.signs.remove,
  };
}

// ---- Values shown ---------------------------------------------------------------------------------------------------

/** The cap the page shows: the saved machine-wide cap, else the default rule's own mode. Never above what is stored. */
export const shownMode = (policy: MachineTaskPolicy): PermissionMode => policy.cap ?? policy.default.maxMode;

/** The machine's own ceiling when it is stricter than the mode shown: the effective mode never exceeds it. */
export function stricterLocalCap(policy: MachineTaskPolicy): PermissionMode | undefined {
  const local = policy.localCap;
  return local !== null && MODE_RANK[local] < MODE_RANK[shownMode(policy)] ? local : undefined;
}

/** What the machine does with a task from `source`: its explicit rule, else the default rule (§5.13). */
export const peerDecision = (policy: MachineTaskPolicy, source: string): Decision =>
  policy.peers.find(peer => peer.source === source)?.decision ?? policy.default.decision;

/** The board's line under a machine in 自动接受来自. Only a state that needs saying: an accepted peer says nothing. */
export function peerDetail(decision: Decision): string | undefined {
  return decision === "ask" ? "每次都需要你批准" : decision === "reject" ? "已拒绝它派来的任务" : undefined;
}

export type ProjectChoice = { id: string; name: string };
export type ProjectOption = { value: string; label: string; disabled?: boolean };

export const ALL_PROJECTS = "all";
export const CURRENT_LIST = "list";
const projectValue = (id: string) => `project:${id}`;

/**
 * The 允许的工作目录 menu. `all` is the board's 只限已登记项目 (every registered project, §8.6). Narrowing offers one registered
 * project by NAME, because the command can only name existing registrations. A list the machine already holds that matches
 * no single entry is shown as the current value and cannot be picked.
 */
export function projectChoices(projects: MachineTaskPolicy["default"]["projects"], registered: readonly ProjectChoice[] | null):
  { value: string; options: ProjectOption[] } {
  const options: ProjectOption[] = [{ value: ALL_PROJECTS, label: "只限已登记项目" }];
  for (const { id, name } of registered ?? []) options.push({ value: projectValue(id), label: `只用“${name}”` });
  if (projects === "all") return { value: ALL_PROJECTS, options };
  if (projects.length === 1 && options.some(option => option.value === projectValue(projects[0]!))) {
    return { value: projectValue(projects[0]!), options };
  }
  options.push({ value: CURRENT_LIST, label: `指定 ${projects.length} 个项目`, disabled: true });
  return { value: CURRENT_LIST, options };
}

// ---- Patches --------------------------------------------------------------------------------------------------------

export const capPatch = (cap: PermissionMode): MachineTaskPolicyPatch => ({ cap });
export const decisionPatch = (decision: Decision): MachineTaskPolicyPatch => ({ default: { decision } });
export const peerPatch = (source: string, accept: boolean): MachineTaskPolicyPatch => ({ peer: { source, decision: accept ? "accept" : "ask" } });

/** The patch for a pick in the project menu; undefined for the current-list placeholder or a project that is not registered. */
export function projectsPatch(choice: string, registered: readonly ProjectChoice[] | null): MachineTaskPolicyPatch | undefined {
  if (choice === ALL_PROJECTS) return { default: { projects: "all" } };
  const id = registered?.find(project => choice === projectValue(project.id))?.id;
  return id === undefined ? undefined : { default: { projects: [id] } };
}

/** The mode the terminal switch writes: on is the account's own clients, off is disabled. */
export const terminalMode = (on: boolean): TerminalPolicyMode => on ? "account" : "disabled";

// ---- Rename ---------------------------------------------------------------------------------------------------------

/** C0/C1 controls, lone surrogates, and the Unicode line and paragraph separators (U+2028, U+2029). */
const NOT_NAME = new RegExp(`[\\p{Cc}${String.fromCharCode(0x2028, 0x2029)}\\p{Cs}]`, "u");

/** §5.13: trimmed, 1-128 UTF-8 bytes, no C0/C1 controls and no line or paragraph separators. Undefined when the input is not a name. */
export function normalizeMachineName(input: string): string | undefined {
  const name = input.trim();
  if (name.length === 0 || NOT_NAME.test(name)) return undefined;
  return new TextEncoder().encode(name).length <= 128 ? name : undefined;
}

/** A name can be saved when it is a valid name and differs from the one shown (the machine would count the same name as a new revision). */
export const canSaveName = (input: string, current: string): boolean => {
  const name = normalizeMachineName(input);
  // The stand-in word for a machine with no name is not a name anybody chose: it is never signed as one.
  return name !== undefined && name !== current && !isPlaceholderName(name);
};

// ---- Confirmation ---------------------------------------------------------------------------------------------------

/** The revision of the settings an edit changes, or undefined when the machine reports none. */
export type EditKey = "rename" | "decision" | "mode" | "projects" | "terminal" | `peer:${string}` | `profiles:${string}`;

export function revisionOf(machine: Pick<Machine, "machineSettings" | "terminalPolicy">, key: EditKey): number | undefined {
  if (key === "rename") return machine.machineSettings?.labelRevision;
  if (key === "terminal") return readTerminalPolicy(machine.terminalPolicy)?.revision;
  return machine.machineSettings?.taskPolicy?.revision;
}

/** Every accepted edit advances the revision, even when the value stays (§5.13), so a higher revision is the machine's confirmation. */
export const confirmed = (baseline: number, current: number | undefined): boolean => current !== undefined && current > baseline;

/** How long a control waits for the machine's next inventory before it says the machine has not confirmed. */
export const CONFIRM_WAIT_MS = 30_000;

// ---- What changed under a stale edit --------------------------------------------------------------------------------

/** Plain lines for what differs between two snapshots of the policy; empty when nothing a person sees differs. */
export function policyChanges(before: MachineTaskPolicy, after: MachineTaskPolicy, name: (machine: string) => string): string[] {
  const lines: string[] = [];
  if (before.default.decision !== after.default.decision) {
    lines.push(`接受其他机器派来的任务：${decisionLabel(before.default.decision)} → ${decisionLabel(after.default.decision)}`);
  }
  if (shownMode(before) !== shownMode(after)) lines.push(`子任务最高运行模式：${MODE_LABEL[shownMode(before)]} → ${MODE_LABEL[shownMode(after)]}`);
  if (JSON.stringify(before.default.projects) !== JSON.stringify(after.default.projects)) lines.push("允许的工作目录");
  if (before.localCap !== after.localCap) lines.push("这台机器本机设置的上限");
  const sources = [...new Set([...before.peers, ...after.peers].map(peer => peer.source))].sort();
  for (const source of sources) {
    const was = peerDecision(before, source), now = peerDecision(after, source);
    if (was !== now) lines.push(`自动接受来自 ${name(source)}：${decisionLabel(was)} → ${decisionLabel(now)}`);
  }
  return lines;
}

/**
 * The line shown after a `stale_revision`. The page keeps showing the machine's latest inventory, so once a newer revision has
 * arrived the line says what differs from what the person was looking at; until then it says the settings are being read again.
 */
export function staleMessage(edit: { key: EditKey; revision: number; before?: MachineTaskPolicy },
  current: { revision?: number; policy?: MachineTaskPolicy }, name: (machine: string) => string): string {
  if (!confirmed(edit.revision, current.revision)) return "机器上的设置已经被改动，正在读取最新设置。这次修改没有保存。";
  const what = edit.key === "rename" ? "名称" : edit.key === "terminal" ? "终端设置" : "接单权限";
  // Only an edit of the policy lists policy differences; a rename or terminal edit says nothing about unrelated settings.
  const lines = edit.key !== "rename" && edit.key !== "terminal" && edit.before && current.policy ? policyChanges(edit.before, current.policy, name) : [];
  return lines.length > 0
    ? `${what}在你修改之前已被改动：${lines.join("；")}。这次修改没有保存，显示的是最新设置，确认后再改。`
    : `${what}在你修改之前已被改动。这次修改没有保存，显示的是最新设置，确认后再改。`;
}

// ---- Refusals -------------------------------------------------------------------------------------------------------

/** How a signed edit (rename, task policy, terminal policy) ended when it did not apply. */
export type EditFailure =
  /** `stale_revision`: the machine's settings moved on. Nothing was saved. */
  | { kind: "stale" }
  /** `not_client`: the machine does not accept this device as a client. */
  | { kind: "not_client" }
  /** `fork`: the device list is frozen after a fork; signing is paused. */
  | { kind: "fork" }
  /** `missing_checkpoint`: the machine has no checkpoint of the device list for this command. */
  | { kind: "missing_checkpoint" }
  /** `list_behind`: this client's device list is still catching up; nothing was sent. */
  | { kind: "list_behind" }
  | { kind: "wrong_account" }
  | { kind: "expired" }
  | { kind: "invalid" }
  /** The typed name is not a name (§5.13): nothing was sent. */
  | { kind: "bad_name" }
  | { kind: "unavailable" }
  | { kind: "busy" }
  | { kind: "unsupported" }
  | { kind: "internal" }
  /** The machine is no longer in the verified device list. */
  | { kind: "not_target" }
  /** The account connection is not live; nothing was sent. */
  | { kind: "disconnected" }
  /** The command never left this client. */
  | { kind: "not_sent" }
  /** `delivery_unknown`, or no signed answer in time: the edit may or may not have been applied. */
  | { kind: "unknown" }
  | { kind: "failed" };

export type EditFailureKind = EditFailure["kind"];

/** Every message but `stale`, which depends on what the machine reports now (`staleMessage`). */
export const editFailureMessages: Record<Exclude<EditFailureKind, "stale">, string> = {
  not_client: "机器不认这台设备是已批准的客户端，没有改动。请先在账号与设备里检查这台设备。",
  fork: "设备列表出现分叉，签名命令已暂停，没有改动。",
  missing_checkpoint: "机器还没有收到这台设备最新的设备列表检查点，没有改动，稍后重试。",
  list_behind: "设备列表还没有同步完，命令没有发出，稍后重试。",
  wrong_account: "这台机器属于另一个账号，没有改动。",
  expired: "确认已过期，没有改动，请重试。",
  invalid: "机器认为这个修改无效，没有改动。可能是它引用的项目已不存在，也可能是两台设备的时钟相差太大，请稍后重试。",
  bad_name: "名称需要 1 到 128 个字节，不能含换行或控制字符，命令没有发出。",
  unavailable: "机器现在无法处理，没有改动，稍后重试。",
  busy: "机器正忙，没有改动，稍后重试。",
  unsupported: "这台机器不支持这个设置。",
  internal: "机器内部出错，没有保存，请重试。",
  not_target: "这台机器已不在设备列表里。",
  disconnected: "没有连接到账号服务，命令没有发出。",
  not_sent: "命令没有发出，请重试。",
  unknown: "不确定有没有保存，机器可能仍在处理。这里会在机器同步后显示它实际的设置，不要当作已保存。",
  failed: "没有保存，请重试。",
};

type Thrown = { code?: unknown; result?: { outcome?: unknown; reason?: unknown } };

/**
 * Maps what a signed edit threw. A signed reply (`result`) is a definite answer from the machine. Without one, only the codes
 * the client raises before anything is sent are "not sent"; everything else, including the wait running out, is `unknown`:
 * the machine may have applied the edit.
 */
export function editFailure(error: unknown, key?: EditKey): EditFailure {
  const { code, result } = (typeof error === "object" && error !== null ? error : {}) as Thrown;
  if (result && typeof result === "object") {
    if (result.outcome === "indeterminate") return { kind: "unknown" };
    switch (result.reason) {
      case "stale_revision": return { kind: "stale" };
      case "not_client": return { kind: "not_client" };
      case "fork": return { kind: "fork" };
      case "missing_checkpoint": return { kind: "missing_checkpoint" };
      case "list_behind": return { kind: "list_behind" };
      case "wrong_account": return { kind: "wrong_account" };
      case "expired": return { kind: "expired" };
      case "invalid": return { kind: "invalid" };
      case "unavailable": return { kind: "unavailable" };
      case "busy": return { kind: "busy" };
      case "unsupported_op": return { kind: "unsupported" };
      case "internal_error": return { kind: "internal" };
      case "delivery_unknown": return { kind: "unknown" };
      default: return { kind: "failed" };
    }
  }
  switch (code) {
    // Raised by the data source and the signer before anything is sent.
    case "stale_revision": return { kind: "stale" };
    case "not_target": return { kind: "not_target" };
    case "unsupported_op": return { kind: "unsupported" };
    case "unavailable": return { kind: "disconnected" };
    case "fork": return { kind: "fork" };
    case "list_behind": return { kind: "list_behind" };
    case "invalid": return key === "rename" ? { kind: "bad_name" } : { kind: "not_sent" };
    case "not_sent": case "mailbox_full": case "closed": case "too_large": return { kind: "not_sent" };
    default: return { kind: "unknown" };
  }
}

// ---- Removal --------------------------------------------------------------------------------------------------------

/** What a confirmed removal reported (`MachineRemovalResult`, protocol §5.13 "Machine removal"). Only `revoked` is a verified membership change. */
export type RemoveFailure =
  /** The revoke was submitted but is not verified yet; the machine stays in the list until it is. */
  | { kind: "pending" }
  | { kind: "not_target" } | { kind: "wrong_account" } | { kind: "not_client" } | { kind: "missing_checkpoint" }
  | { kind: "fork" } | { kind: "list_behind" } | { kind: "invalid" } | { kind: "expired" }
  | { kind: "cutoff_unrepresentable" } | { kind: "removal_pending" } | { kind: "unavailable" } | { kind: "internal" }
  /** Nothing the client can tell: the revoke may have been appended. The device list settles it. */
  | { kind: "unknown" };

export type RemoveFailureKind = RemoveFailure["kind"];

export const removeFailureMessages: Record<RemoveFailureKind, string> = {
  pending: "移除已提交，但还没有在设备列表里得到验证。这台机器在验证前仍留在列表里，验证后会自动消失。",
  not_target: "这台机器已不在设备列表里，没有执行。",
  wrong_account: "这台机器属于另一个账号，没有执行。",
  not_client: "这台设备不是已批准的客户端，不能移除机器，没有执行。",
  missing_checkpoint: "设备列表的检查点缺失，没有执行，稍后重试。",
  fork: "设备列表出现分叉，移除已暂停，没有执行。",
  list_behind: "设备列表还没有同步完，移除没有完成，稍后重试。",
  invalid: "移除命令无效，没有执行。",
  expired: "确认已过期，没有执行，请重试。",
  cutoff_unrepresentable: "这台机器的历史太长，无法记录移除时的截止点，没有移除。",
  removal_pending: "另一台设备的移除还在等待验证，请等它完成后再移除这台。",
  unavailable: "账号服务现在无法处理，没有执行，稍后重试。",
  internal: "内部出错，没有执行，请重试。",
  unknown: "不确定有没有移除。设备列表同步后会显示结果：这台机器仍在列表里，就是没有移除，可以再确认一次。",
};

/** A repeat press can help; for the others it cannot (a frozen list, another account, a refused device, a pending removal). */
export const canRetryRemoval = (kind: RemoveFailureKind): boolean =>
  kind === "missing_checkpoint" || kind === "list_behind" || kind === "expired" || kind === "unavailable" || kind === "internal" ||
  kind === "unknown";

export function removeFailure(error: unknown): RemoveFailure {
  const { code } = (typeof error === "object" && error !== null ? error : {}) as Thrown;
  switch (code) {
    case "not_target": case "wrong_account": case "not_client": case "missing_checkpoint": case "fork": case "list_behind":
    case "invalid": case "expired": case "cutoff_unrepresentable": case "removal_pending": case "unavailable":
      return { kind: code };
    case "internal_error": return { kind: "internal" };
    default: return { kind: "unknown" };
  }
}

/** What the confirmation says removal does (§5.13): the account revokes the machine, the machine forgets the account, and its threads stay readable. */
export function removeLines(name: string, last = false): string[] {
  return [
    ...(last ? [`${name} 是账号里的最后一台机器，移除后设置里不再有机器，要重新添加一台才能继续派任务`] : []),
    `从你的账号里撤销 ${name}：它不能再收发内容，它上面运行的终端、预览和任务会停止`,
    "撤销后所有线程密钥会轮换，已发出的旧内容不会重新加密",
    `${name} 写入的线程会保留为只读，标注“写入机器已移除”，不能再继续；之后重新加入同一台电脑也接不回它们`,
    "机器在线时会清除它保存的这个账号的登记和密钥，项目文件和运行时自己的数据不动；机器离线时不会自动清除，要在那台机器上运行 bosun sign-out，再用 bosun join 重新加入",
  ];
}

/** What the dialog says once the revoke is verified. Rotation can still be running. */
export const removedText = (name: string, rotation: "pending" | "complete"): string =>
  rotation === "complete" ? `已移除 ${name}，线程密钥已轮换。` : `已移除 ${name}，线程密钥还在轮换。`;
