import type { ApprovalItem, UnifiedFileDiff } from "../types.ts";

export type BatchKind = "command" | "file_change" | "network" | "tool";

const KINDS: readonly string[] = ["command", "file_change", "network", "tool"];
const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** 64-bit non-cryptographic digest used strictly alongside clear path/cwd/command fields to distinguish edits. */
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

function diffDigest(diff: UnifiedFileDiff): string {
  const payload = [
    diff.path,
    diff.kind,
    ...diff.lines.map(l => `${l.type}:${l.oldLine ?? ""}:${l.newLine ?? ""}:${l.text}`),
  ].join("\n");
  return digestText(payload);
}

export const COMMAND_LINES = 3;
export const COMMAND_CHARS = 240;

/** Folds long commands with an explicit indicator so nothing is truncated silently. */
export function foldCommand(command: string): { text: string; folded: boolean } {
  const lines = command.split("\n");
  if (lines.length <= COMMAND_LINES && command.length <= COMMAND_CHARS) {
    return { text: command, folded: false };
  }
  const head = lines.slice(0, COMMAND_LINES).join("\n");
  return {
    text: head.length > COMMAND_CHARS ? `${head.slice(0, COMMAND_CHARS - 1)}…` : `${head}…`,
    folded: true,
  };
}

export interface BatchKey {
  key: string;
  kind: BatchKind;
  scope: string;
}

/**
 * Exact matching-scope key matching `apps/client/src/data/approval-batch.ts`.
 * Only eligible pending approvals with identical scope may be grouped together:
 * - Never `mediated`, `onceOnly`, or `bosun` orchestration tools
 * - `command`: exact `[kind, cwd, command]`
 * - `file_change`: single file (`diffs.length === 1`), exact `[kind, cwd, command, path, diffHash]`
 * - `network`: single host (`hosts.length === 1`), exact `[kind, host, command]`
 * - `tool`: non-`bosun` server, exact `[kind, server.name, args]`
 */
export function batchKey(item: ApprovalItem): BatchKey | null {
  if (item.state !== "pending") return null;
  if (!item.requestId || !item.bindDigest) return null;
  if (item.mediated || item.onceOnly) return null;
  if (item.scopeSummary) return null;

  const type = item.type ?? "command";
  if (!KINDS.includes(type)) return null;
  const kind = type as BatchKind;

  if (kind === "command") {
    const line = oneLine(item.command);
    if (!line) return null;
    return {
      key: JSON.stringify([kind, item.cwd, item.command]),
      kind,
      scope: clip(line, 60),
    };
  }

  if (kind === "file_change") {
    if (!item.diffs || item.diffs.length !== 1) return null;
    const only = item.diffs[0]!;
    return {
      key: JSON.stringify([kind, item.cwd, item.command, only.path, diffDigest(only)]),
      kind,
      scope: clip(oneLine(item.command || only.path), 60),
    };
  }

  if (kind === "network") {
    if (!item.hosts || item.hosts.length !== 1) return null;
    const host = item.hosts[0]!;
    return {
      key: JSON.stringify([kind, host, item.command]),
      kind,
      scope: clip(host, 60),
    };
  }

  // MCP tool calls: Bosun's own orchestration tools are always reviewed individually.
  if (!item.tool || item.tool.server === "bosun") return null;
  const name = `${item.tool.server}.${item.tool.name}`;
  const args = item.tool.args.map(([k, v]) => [k, v]);
  const shown = `${name}${args.length ? `（${args.map(([k, v]) => `${k}=${clip(oneLine(v ?? ""), 24)}`).join(", ")}）` : ""}`;
  return {
    key: JSON.stringify([kind, name, args]),
    kind,
    scope: clip(oneLine(shown), 80),
  };
}

export interface BatchGroup {
  key: string;
  kind: BatchKind;
  scope: string;
  label: string;
  entries: ApprovalItem[];
}

function batchLabel(group: Pick<BatchGroup, "kind" | "scope" | "entries">): string {
  const n = group.entries.length;
  switch (group.kind) {
    case "command":
      return `${n} 个相同命令「${group.scope}」等你批准`;
    case "file_change":
      return `${n} 次相同改动「${group.scope}」等你批准`;
    case "network":
      return `${n} 个相同网络访问「${group.scope}」等你批准`;
    case "tool":
      return `${n} 次相同调用「${group.scope}」等你批准`;
  }
}

/**
 * Returns groups of `>= 2` pending approvals sharing an exact eligible scope,
 * preserving first-appearance order.
 */
export function batchGroups(
  items: readonly ApprovalItem[],
  skip: ReadonlySet<string> = new Set(),
): BatchGroup[] {
  const groups = new Map<string, BatchGroup>();
  for (const item of items) {
    if (skip.has(item.id)) continue;
    const key = batchKey(item);
    if (!key) continue;
    const existing = groups.get(key.key) ?? { ...key, entries: [], label: "" };
    existing.entries.push(item);
    groups.set(key.key, existing);
  }
  return [...groups.values()]
    .filter(g => g.entries.length >= 2)
    .map(g => ({ ...g, label: batchLabel(g) }));
}

/** Pending approvals eligible for the multi-approval review modal (each still signed individually). */
export function reviewableApprovals(items: readonly ApprovalItem[]): ApprovalItem[] {
  return items.filter(i => i.state === "pending" && !i.mediated);
}

/** Short request/bind identifier for confirmation lists so entries stay distinguishable. */
export function shortId(id: string | undefined): string {
  if (!id) return "—";
  return id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-6)}` : id;
}

export function approvalSummary(item: ApprovalItem): string {
  if (item.hosts?.length === 1) return item.hosts[0]!;
  return clip(oneLine(item.command), 60) || "这条审批";
}
