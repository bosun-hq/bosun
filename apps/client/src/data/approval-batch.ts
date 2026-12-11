// Which pending approvals the batch bar may decide together (Desktop-Interactions · 审批). A batch never
// carries risk the person has not seen: only a loaded card of a plain kind (command, file change, network,
// MCP tool) whose details are all there, and only with requests of the EXACT same scope: the same command
// line in the same directory, the same network endpoint, the same one file and change, the same tool with the same
// arguments. Different contents never share a group or a label. `permissions` requests, plan reviews, secret
// requests, requests that change several files, a subagent's own approvals and a mediated runtime's requests (Antigravity,
// DSH) never join a batch.
// What the person confirms is a snapshot (thread, request and bind of every entry); it is signed as it was
// shown, and a decision counts as done only when its record shows `approve_once` for that request.
import type { ApprovalItem } from "./types";
import { formatNetworkEndpoint } from "./network-approval";
import { BUILTIN_SERVER } from "./runtime-registry";

export type BatchKind = "command" | "file_change" | "network" | "tool";

const KINDS: readonly string[] = ["command", "file_change", "network", "tool"];
const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** A 64-bit non-cryptographic digest of canonical text: it tells two changes apart, the key also carries the
 * path, kind, tool and directory in the clear. */
export function digestText(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
    b ^= b >>> 13;
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

/** A command longer than this many lines or characters shows its first lines until it is opened. */
export const COMMAND_LINES = 3;
export const COMMAND_CHARS = 240;
/** The command as the confirmation first shows it, and whether more is behind "展开": never cut without saying so. */
export function foldCommand(command: string): { text: string; folded: boolean } {
  const lines = command.split("\n");
  if (lines.length <= COMMAND_LINES && command.length <= COMMAND_CHARS) return { text: command, folded: false };
  const head = lines.slice(0, COMMAND_LINES).join("\n");
  return { text: head.length > COMMAND_CHARS ? `${head.slice(0, COMMAND_CHARS - 1)}…` : `${head}…`, folded: true };
}

/** `key` is the exact scope; `scope` is how the label and the confirmation state it. */
export type BatchKey = { key: string; kind: BatchKind; scope: string };

function networkBatchKey(item: ApprovalItem): BatchKey | null {
  const network = item.network;
  if ((item.recordType ?? item.type) !== "network" || !network?.endpoint) return null;
  return { key: JSON.stringify(["network", item.recordTool ?? "", network.actionHash]), kind: "network",
    scope: formatNetworkEndpoint(network.endpoint) };
}

/** The group an approval belongs to, or null when it is never offered in a batch. */
export function batchKey(item: ApprovalItem): BatchKey | null {
  // Only a request whose bound `choices` and `scope` offer "批准一次" (the card's `once` scope, §5.3) can be signed
  // in a batch; a batch always signs `approve_once` with scope once and never remembers anything.
  // The request and its bind are pinned when the batch starts, so both must be there.
  if (item.state !== "pending" || !item.offeredScopes?.includes("once") || !item.request || !item.approvalBind) return null;
  // A request that names an execution profile is consented to on its own card, never in a batch (§8.4).
  if (item.profile) return null;
  // A mediated runtime's request (Antigravity, DSH) is bound to its exact call, which only its own card shows in full: each is
  // approved there, one at a time.
  if (item.mediated || item.onceOnly || item.exact) return null;
  // A subagent's own approvals (#396) belong to its card and panel, never to the thread's batch.
  if ((item as { subagent?: string }).subagent) return null;
  const type = item.recordType ?? item.type ?? "command";
  if (!KINDS.includes(type)) return null;
  const kind = type as BatchKind;
  // The card must show the command, patch, network endpoint or tool that the batch will approve.
  if (kind === "command") {
    if (!item.batchDetails) return null;
    const line = oneLine(item.command);
    return { key: JSON.stringify([kind, item.recordTool ?? "", item.cwd, item.command]), kind, scope: clip(line, 60) };
  }
  if (kind === "file_change") {
    // A request that changes several files has a card of its own: one diff per file cannot be reviewed in a row.
    if (!item.diff || item.changeCount !== 1 || item.fileChanges?.length !== 1 || !item.changeHash) return null;
    // The same file, the same change AND the same patch, in the same directory by the same tool.
    return { key: JSON.stringify([kind, item.recordTool ?? "", item.cwd, item.command, item.fileChanges[0]!.path, item.changeHash]), kind,
      scope: clip(oneLine(item.command), 60) };
  }
  if (kind === "network") return item.batchDetails ? networkBatchKey(item) : null;
  // Bosun's own tools (dispatching work to another machine) are decided one at a time: "仅此一次".
  if (!item.tool || item.tool.server === "bosun") return null;
  // A network permission or a tool lookup is about one host or one set of terms the person reads, whole, on its own card: two
  // such requests are never "the same call" and one tap never approves several of them. (Their args are empty or partial, so
  // the key below could not tell two hosts apart.)
  if (item.networkHost || item.toolSearch) return null;
  const name = `${item.tool.server}.${item.tool.name}`;
  const args = item.tool.args.map(([k, v]) => [k, v]);
  const shown = item.tool.server === BUILTIN_SERVER ? item.command
    : `${name}${args.length ? `（${args.map(([k, v]) => `${k}=${clip(oneLine(v ?? ""), 24)}`).join(", ")}）` : ""}`;
  return { key: JSON.stringify([kind, name, args]), kind, scope: clip(oneLine(shown), 80) };
}

export type BatchEntry<Owner> = { owner: Owner; item: ApprovalItem };
export type BatchGroup<Owner> = BatchKey & { entries: BatchEntry<Owner>[]; label: string };

/** Groups of two or more approvals of one exact scope, in the order their first approval appears. `skip` leaves
 * out approvals already sent or already in a confirmation. */
export function batchGroups<Owner>(entries: readonly BatchEntry<Owner>[], skip: ReadonlySet<string> = new Set()): BatchGroup<Owner>[] {
  const groups = new Map<string, BatchGroup<Owner>>();
  const networkScopes = new Map<string, Set<string>>();
  for (const entry of entries) {
    const { item } = entry;
    // Even a pending request that cannot be approved in a batch can share the displayed endpoint.
    const network = item.state === "pending" ? networkBatchKey(item) : null;
    if (network) {
      const actions = networkScopes.get(network.scope) ?? new Set<string>();
      actions.add(network.key);
      networkScopes.set(network.scope, actions);
    }
    const key = skip.has(item.id) ? null : batchKey(item);
    if (!key) continue;
    const group = groups.get(key.key) ?? { ...key, entries: [], label: "" };
    group.entries.push(entry);
    groups.set(key.key, group);
  }
  // When the displayed endpoint describes several distinct actions, approve each request individually.
  return [...groups.values()].filter((group) => group.entries.length >= 2 &&
    (group.kind !== "network" || networkScopes.get(group.scope)?.size === 1))
    .map((group) => ({ ...group, label: batchLabel(group) }));
}

/** "3 个相同命令「git status」等你批准": the label states the exact scope the requests share. */
function batchLabel(group: BatchKey & { entries: unknown[] }): string {
  const n = group.entries.length;
  switch (group.kind) {
    case "command": return `${n} 个相同命令「${group.scope}」等你批准`;
    case "file_change": return `${n} 次相同改动「${group.scope}」等你批准`;
    case "network": return `${n} 个相同网络访问「${group.scope}」等你批准`;
    case "tool": return `${n} 次相同调用「${group.scope}」等你批准`;
  }
}

/** A copy of what the person is shown when the confirmation opens: each entry with its thread, request and bind.
 * Whatever arrives later is not in it and gets a decision of its own. */
export function batchSnapshot<Owner>(group: BatchGroup<Owner>): { key: string; kind: BatchKind; scope: string; label: string; entries: BatchEntry<Owner>[] } {
  return { key: group.key, kind: group.kind, scope: group.scope, label: group.label, entries: group.entries.map((entry) => ({ owner: entry.owner, item: { ...entry.item } })) };
}

/** Whether a current item is still the request and bind that were pinned. */
export const samePin = (pinned: ApprovalItem, current: ApprovalItem | undefined): current is ApprovalItem =>
  current?.kind === "approval" && current.request === pinned.request && current.approvalBind === pinned.approvalBind;

export type BatchOutcome = { status: "done" } | { status: "pending" } | { status: "failed"; why: string };

/** What a pinned request's record says now. Only `approve_once` recorded for that request counts as done;
 * declined, cancelled, approved some other way, changed or gone are all not done and say why. */
export function batchOutcome(pinned: ApprovalItem, current: ApprovalItem | undefined): BatchOutcome {
  if (!current) return { status: "failed", why: "已不在时间线上" };
  if (!samePin(pinned, current)) return { status: "failed", why: "请求已变化" };
  if (current.state === "pending") return { status: "pending" };
  if (current.state === "approved") {
    return current.decision?.decision === "approve_once" ? { status: "done" } : { status: "failed", why: "不是仅此一次的批准" };
  }
  return { status: "failed", why: current.state === "cancelled" || current.decision?.decision === "cancel" ? "已取消" : "已被拒绝" };
}

/** A request or bind id in short form: enough to tell requests apart in the confirmation. */
export const shortId = (id: string | undefined) => !id ? "—" : id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-6)}` : id;

/** One line naming a request, for the confirmation and the failure message. */
export const approvalSummary = (item: ApprovalItem) => item.network?.endpoint
  ? formatNetworkEndpoint(item.network.endpoint)
  : item.networkHost || item.toolSearch ? item.command : clip(oneLine(item.command), 60) || "这条审批";

const reasons: Record<string, string> = {
  unknown_request: "已不在等待",
  bind_mismatch: "请求已变化",
  choice_not_offered: "不能只批准一次",
  scope_not_offered: "不能只批准一次",
  busy: "机器正忙",
  closed: "线程已关闭",
  read_only_thread: "线程只读",
  revoked_device: "此设备已被移除",
};

/** The writer's stable rejection code (§5.3, `ProtocolError.code`) in words; empty for a code that is not known. */
export function failureReason(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? reasons[code] ?? "" : "";
}
