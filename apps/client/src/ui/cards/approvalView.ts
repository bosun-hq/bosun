// What an approval card says about its request, apart from how it is laid out: where it runs, what it asked, what was decided.
// The desktop card (ApprovalCard.tsx) and the iPhone card (ui/mobile/cards) both read it; neither decides anything here.
import { SCOPE_LABEL } from "../../data/approval-confirm";
import { clipText } from "../../data/network-host";
import { clockText } from "../../data/limits";
import { formatNetworkEndpoint } from "../../data/network-approval";
import type { ApprovalScope } from "../../data/permissions";
import type { AllowScope, ApprovalItem } from "../../data/types";
import type { Store } from "../../store";
import { approvalProfileBlocked, sourceApprovalView, type SourceApprovalView } from "../../data/native-profiles";

/** The always-present dropdown next to 批准一次 (P1 #3): "允许更多". */
export const allowTriggerLabel = (_scopes: readonly AllowScope[]): string => "允许更多";

/** No single-key shortcut for always-allow or 本线程不再询问 (P1 #3 safety invariant). */
export const allowKeyHint = (_scopes: readonly AllowScope[]): string => "";

/** Both menus and the iPhone shortcuts use the same scope names. Native patches can cover later edits. */
export const allowItemText: Record<AllowScope, { title: (item: ApprovalItem) => string; note: (item: ApprovalItem) => string }> = {
  session: {
    title: i => i.codexSessionRoot ? "会话内允许写入此目录" : i.codexSessionFiles?.length ? "会话内允许多次修改这些文件" : "本次会话总是允许",
    note: i => i.codexSessionRoot ? "可能涉及目录中的其他文件" : i.codexSessionFiles?.length ? "恢复会话后可能再次询问" : "仅记住本会话内的这一个精确操作",
  },
  project: { title: () => "本项目总是允许", note: () => "仅记住此项目内的这一个精确操作，可撤销" },
  machine: { title: () => "本机总是允许", note: () => "仅记住这台机器上的这一个精确操作，可撤销" },
  server_readonly: { title: (i) => `信任 ${i.tool?.server ?? ""} 的所有只读工具`, note: () => "list_*、get_* 不再询问" },
};

export const runtimeOf = (item: ApprovalItem) => item.who.split(" · ")[0] ?? "";
export const machineOf = (item: ApprovalItem) => item.who.split(" · ")[1] ?? "";
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();
export const clip = clipText;

/** A command longer than this many lines or characters is cut to its first lines until pressed. */
export const PREVIEW_LINES = 6;
const COMMAND_CHARS = 480;
export const needsFold = (command: string) => command.split("\n").length > PREVIEW_LINES || command.length > COMMAND_CHARS;
export const folded = (command: string) => clip(command.split("\n").slice(0, PREVIEW_LINES).join("\n"), COMMAND_CHARS);
/** A long exact action (the confirmation of a remembered scope) shows this many characters until expanded. */
export const PREVIEW_CHARS = 240;

/** How much of a cut text is not shown, in words ("还有 4 行未显示"), from the cut we make ourselves, never from the layout. */
export function hiddenCue(text: string, shown: string): string {
  const lines = text.split("\n").length - shown.split("\n").length;
  if (lines > 0) return `还有 ${lines} 行未显示`;
  const chars = text.length - (shown.endsWith("…") ? shown.length - 1 : shown.length);
  return chars > 0 ? `还有 ${chars} 个字符未显示` : "";
}

/**
 * Whether a text laid out with a line clamp is cut: the host reports the lines it drew, so it is cut when more than
 * `max` came back, or when the lines it drew hold less of the text than there is (the soft wraps and line breaks only
 * drop a space or a newline each). Nothing is guessed from the text's own length.
 */
export function layoutClamps(lines: readonly { text: string }[], text: string, max: number): boolean {
  if (lines.length > max) return true;
  const drawn = lines.reduce((sum, line) => sum + line.text.length, 0);
  const breaks = text.split("\n").length - 1;
  return drawn + lines.length + breaks < text.length;
}

/** What an approval asks, in one line: the command, network endpoint, or `server · tool`. */
export function approvalSubject(item: ApprovalItem): string {
  if (item.network?.endpoint) return formatNetworkEndpoint(item.network.endpoint);
  if (item.toolSearch) return item.toolSearch.names.join("\n");
  return item.tool ? item.tool.label ?? `${item.tool.server} · ${item.tool.name}` : item.command;
}

/** A summary that is a host or the agent's search terms is shown whole, wrapped, never cut at its end. */
export const wholeSummary = (item: ApprovalItem): boolean => !!item.networkHost || !!item.toolSearch;

/** What the decided line says it was about: "编辑 math.ts +3 −1", "运行 git log", "读取 README.md". */
export function summaryOf(item: ApprovalItem): string {
  if (item.type === "network") return approvalSubject(item);
  if (item.type === "file_change" || item.type === "tool") {
    const { added = 0, removed = 0 } = item.type === "file_change" ? item.counts ?? {} : {};
    return item.command + (added || removed ? ` +${added} −${removed}` : "");
  }
  return item.command ? `运行 ${clip(oneLine(item.command), 60)}` : "执行命令";
}

export const resultLabel = (item: ApprovalItem) => item.state === "approved" ? "已批准"
  : item.expired ? "已失效"
  : item.state === "cancelled" ? "已取消" : item.feedback
    ? item.declineFeedbackAsMessage ? "已拒绝并附说明" : "已拒绝并回复"
    : "已拒绝";

/** A live record does not name the machine (it is the thread's) or the runtime (the one in force where the request began: the thread's
 * current runtime may be another since a 换 agent). */
export function approvalWhere(store: Store, item: ApprovalItem) {
  const location = store.summary()?.location;
  return {
    machine: machineOf(item) || (location && store.machine(location.machineId)?.name) || "",
    runtime: runtimeOf(item) || store.runLabelOf(item.id).runtime || "",
  };
}

/** Where a command runs: the daemon sends the working directory relative to the project ("." for its root)
 * and keeps a directory outside the project absolute. The project is shown by name (and worktree branch when
 * isolated in a worktree); an outside directory is shown as it is. */
export function approvalProject(store: Store, item: ApprovalItem): string {
  const summary = store.summary();
  const location = summary?.location;
  const name = location?.project || "";
  const worktreeBranch = summary?.workspace?.branch
    || summary?.attachment?.branch?.replace(/^refs\/heads\//, "")
    || (summary?.attachment ? summary.attachment.workspace : "");
  const targetName = worktreeBranch && name ? `${name} · ${worktreeBranch}` : worktreeBranch || name;
  let cwd = item.cwd;
  const root = location?.path ?? "";
  if (root && cwd === root) cwd = ".";
  else if (root && cwd.startsWith(`${root}/`)) cwd = cwd.slice(root.length + 1);
  if (cwd.startsWith("/") || cwd.startsWith("~")) return cwd;
  if (!cwd || cwd === ".") return targetName;
  return targetName ? `${targetName}/${cwd}` : cwd;
}

/** A device this client can vouch for: its own id, or one its source names (the live source names this device only).
 * Not an importer ("t3"), not a machine and not a bare name, and not merely an id that looks like a device id. */
export const knownDevice = (store: Store, by: string): boolean =>
  !!by && (by === store.terminalClientId || store.source.deviceLabel?.(by) !== undefined);

/** The decisions a person's device signs. An importer's `unknown` is none of them. */
const SIGNED = new Set(["approve_once", "approve_session", "approve_machine", "trust_server_readonly", "decline", "cancel"]);

/** Whether THIS device made the decision: its record names this device's id (or, where the source has no id, a device the
 * source names as its own). A record that names no one is nobody's: this client's note is not claimed for it. */
const decidedHere = (store: Store, item: ApprovalItem) => {
  const by = item.decision?.by;
  return !!by && knownDevice(store, by);
};

/** Who a decided record names, for its details line: a policy, a device the source names, another device (a `dev_…` id,
 * by the shape the signed records use) or nobody it can name. A machine name or an importer is never shown as a decider. */
function deciderName(store: Store, by: string): string | undefined {
  if (by === "policy") return "策略";
  if (knownDevice(store, by)) return store.source.deviceLabel?.(by) ?? "这台设备";
  return /^dev_/.test(by) ? "另一台设备" : undefined;
}

/** What an approval asks, for a name read aloud: the summary and, when it is cut at 60 characters, how much is left out. */
export function askedSummary(item: ApprovalItem): string {
  const summary = summaryOf(item);
  if (item.type && item.type !== "command") return summary;
  const line = oneLine(item.command);
  const cue = line.length > 60 ? hiddenCue(line, clip(line, 60)) : "";
  return cue ? `${summary}（${cue}）` : summary;
}

/** The scope a decided approval was remembered with: what the signed record says, and only where the record is silent
 * (a project or machine rule) what this client remembers sending, and only if this device decided it. */
export const approvalScopeKind = (store: Store, item: ApprovalItem): ApprovalScope | undefined => {
  const recorded = item.decision?.decision;
  if (recorded === "approve_session") return "session";
  if (recorded === "trust_server_readonly") return "server_readonly";
  const note = store.approvalNotes()[item.id];
  return note && decidedHere(store, item) ? note : undefined;
};

/** The decided line's scope: "本会话", "此项目", "这台机器", or the server's read-only tools. */
export function approvalScopeNote(store: Store, item: ApprovalItem): string {
  const scope = approvalScopeKind(store, item);
  if (scope === "server_readonly") return item.tool ? `信任 ${item.tool.server} 的只读工具` : "";
  if (scope === "session" && item.codexSessionFiles?.length) return item.codexSessionRoot ? "本会话 · 目录写入" : "本会话 · 可多次修改";
  if (scope === "session" || scope === "project" || scope === "machine") return SCOPE_LABEL[scope];
  return "";
}

/** How a decided approval reads in the transcript: the shield's tone and the sentence around the tool chip. */
export type ReceiptTone = "allowed" | "denied" | "cancelled" | "withdrawn";
export type Receipt = {
  tone: ReceiptTone;
  /** Before the chip: "你批准了". */
  lead: string;
  /** The tool: "运行 git log", "编辑 math.ts +2 −1", "berth · list_logs". */
  chip: string;
  /** After the chip: "（本会话）", "（始终 · 此项目）", "的请求已取消". */
  trail: string;
  /** When it was decided, when the record says. */
  at: string;
};

/**
 * "你批准了 {tool}", "你批准了 {tool}（本会话）", "你批准了 {tool}（始终 · 此项目）", "你拒绝了 {tool}", "{tool} 的请求已取消".
 * "你" only where the signed record names who decided (one of this person's devices); "策略" for a policy; a record with
 * no decider (imported, or decided natively) is the neutral 已批准 / 已拒绝. A request the runtime withdrew has its own tone.
 */
export function approvalReceipt(store: Store, item: ApprovalItem): Receipt {
  const by = item.decision?.by;
  const policy = by === "policy";
  // "你" only for a decision a known device of this person signed; an importer's record ("t3", `unknown`) is neutral.
  const you = !!by && !policy && SIGNED.has(item.decision?.decision ?? "") && knownDevice(store, by);
  const at = item.decision?.at ? clockText(item.decision.at) : "";
  const chip = summaryOf(item);
  if (item.state === "cancelled") {
    if (item.expired) {
      return { tone: "withdrawn", lead: "已失效", chip, trail: "（运行时已重启）", at };
    }
    return { tone: by ? "cancelled" : "withdrawn", lead: "", chip, trail: "的请求已取消", at };
  }
  if (item.state === "declined") return { tone: "denied", lead: policy ? "策略拒绝了" : you ? "你拒绝了" : "已拒绝", chip, trail: "", at };
  const scope = approvalScopeKind(store, item);
  const trail = scope === "session" ? `（${approvalScopeNote(store, item)}）`
    : scope === "project" || scope === "machine" ? `（始终 · ${SCOPE_LABEL[scope]}）`
    : scope === "server_readonly" ? `（始终 · ${item.tool ? `${item.tool.server} 的只读工具` : "只读工具"}）` : "";
  return { tone: "allowed", lead: policy ? "策略批准了" : you ? "你批准了" : "已批准", chip, trail, at };
}

/** The receipt as one sentence, for assistive technology and the compact lists. */
export const receiptSentence = (receipt: Receipt): string =>
  receipt.lead ? `${receipt.lead} ${receipt.chip}${receipt.trail}` : `${receipt.chip} ${receipt.trail}`;

/** "由这台 Mac 批准 · 22:41" for a live record (the scope is on the line above); the fake source writes its own line. */
export function approvalResult(store: Store, item: ApprovalItem): string {
  if (item.state === "pending" && store.approvalReadOnly()) return "导入时已中断";
  if (item.cancellation) return item.cancellation;
  if (item.resolution) return item.resolution;
  const by = item.decision?.by;
  // A cancelled record's signed `cancel` is a cancellation, not a refusal.
  const verb = item.state === "approved" ? "批准" : item.state === "cancelled" ? "取消" : "拒绝";
  return [
    by ? (SIGNED.has(item.decision?.decision ?? "") || by === "policy") && deciderName(store, by)
      ? `由${deciderName(store, by)}${verb}` : "未记录由哪台设备决定" : "",
    // A rule made on another device: the record names it but not where it applies.
    item.decision?.remembered && !approvalScopeNote(store, item) ? "已记住这条规则" : "",
    item.decision?.at ? clockText(item.decision.at) : "",
  ].filter(Boolean).join(" · ");
}

/** "已批准 · 编辑 math.ts · 本会话": the one line a decided approval becomes. */
export const approvalDecidedLine = (store: Store, item: ApprovalItem): string =>
  [resultLabel(item), summaryOf(item), item.state === "approved" ? approvalScopeNote(store, item) : ""].filter(Boolean).join(" · ");

/** 撤销 (signed `native_rule_revoke`) only when the source can revoke and the resolution names the rule it made. */
export const canRevokeApproval = (store: Store, item: ApprovalItem): boolean =>
  !!item.rule && !!store.source.commandActions?.revokeRememberedApproval && !store.card<boolean>(item.id, "revoked", false);

export async function revokeApproval(store: Store, item: ApprovalItem): Promise<void> {
  const rule = item.rule;
  const location = store.summary()?.location;
  if (!rule || !location) return;
  try {
    await store.source.commandActions!.revokeRememberedApproval!(location.machineId, rule);
    store.setCard(item.id, { revoked: true, revokeFailed: false });
  } catch { store.setCard(item.id, { revokeFailed: true }); }
}

/**
 * What a spawn approval that names an execution profile says, from the card's own bound action and the verified directory:
 * where each task runs (names, never ids), what the profile means, that it is once only, and what each target machine is
 * expected to do in addition. `blocked` replaces it all when the card cannot be approved here.
 */
export function profileApprovalView(store: Store, item: ApprovalItem): { view?: SourceApprovalView; blocked?: string } | undefined {
  const profile = item.profile;
  if (!profile) return undefined;
  if (profile.state !== "bound") return { blocked: approvalProfileBlocked[profile.state] };
  const source = store.summary()?.location.machineId ?? "";
  return { view: sourceApprovalView(profile, {
    machine: (id) => store.machineLabel(id),
    project: (machine, project) =>
      store.registeredProjects().find((entry) => entry.machineId === machine && entry.id === project)?.name.trim() || "未命名项目",
    source,
    target: (id) => store.machine(id) ?? undefined,
  }) };
}
