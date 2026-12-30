import type { DiffLine, TimelineItem, UnifiedFileDiff } from "../types.ts";

/** Hard bounds to keep untrusted daemon diff payloads fast, bounded, and safe to render. */
export const MAX_DIFF_CHARS = 256 * 1024;
export const MAX_DIFF_LINES_PER_FILE = 2_000;
export const MAX_CHANGES_PER_RECORD = 128;

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;
const MARKER_ONLY_HUNK_RE = /^@@(?:\s|$)/;

export type DiffFileKind = UnifiedFileDiff["kind"];

function normalizeSlashes(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
}

function stripTrailingSlash(raw: string): string {
  return raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
}

function stripPrivatePrefix(path: string): string {
  if (path.startsWith("/private/var/")) return path.slice("/private".length);
  if (path.startsWith("/private/tmp/")) return path.slice("/private".length);
  return path;
}

const BOSUN_MANAGED_WORKTREE_PREFIX_RE = /^\/(?:[^/]+\/)*\.bosun\/(?:worktrees|scratch)\/[^/]+\/(.+)$/;
const BOSUN_THREAD_WORKTREE_PREFIX_RE = /^\/(?:[^/]+\/)*worktrees\/thr_[a-z0-9_-]+\/(.+)$/i;

/**
 * Normalize a file path from daemon records (`file_change` or `approval_request`) so absolute
 * paths inside the project root (or a Bosun-managed worktree root) deduplicate cleanly against
 * cwd-relative paths.
 */
export function normalizeDiffPath(rawPath: string, projectPath?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  let normalized = normalizeSlashes(trimmed);

  let strippedByProject = false;
  if (projectPath && projectPath.trim()) {
    const base = stripTrailingSlash(normalizeSlashes(projectPath.trim()));
    if (base && normalized.startsWith(`${base}/`)) {
      normalized = normalized.slice(base.length + 1);
      strippedByProject = true;
    } else if (base) {
      // Handle macOS /private/var vs /var or /private/tmp vs /tmp mismatches.
      const altBase = stripPrivatePrefix(base);
      const altPath = stripPrivatePrefix(normalized);
      if (altBase && altPath.startsWith(`${altBase}/`)) {
        normalized = altPath.slice(altBase.length + 1);
        strippedByProject = true;
      }
    }
  }

  // Managed worktree threads omit `project.path` in `itm_thread`, while Codex emits absolute
  // worktree paths (`~/.bosun/worktrees/<id>/smoke.txt`). Strip the worktree root prefix so
  // `file_change` and `approval_request` paths stay clean and deduplicate reliably.
  if (!strippedByProject && normalized.startsWith("/")) {
    const managedMatch =
      BOSUN_MANAGED_WORKTREE_PREFIX_RE.exec(normalized) ??
      BOSUN_THREAD_WORKTREE_PREFIX_RE.exec(normalized);
    if (managedMatch?.[1]) {
      normalized = managedMatch[1];
    }
  }

  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

export function normalizeDiffKind(rawKind: unknown): DiffFileKind {
  if (rawKind && typeof rawKind === "object") {
    const nested = (rawKind as Record<string, unknown>).type;
    if (typeof nested === "string") return normalizeDiffKind(nested);
  }
  if (typeof rawKind === "string") {
    const lower = rawKind.toLowerCase();
    if (lower === "add" || lower === "create" || lower === "added" || lower === "created") return "add";
    if (lower === "delete" || lower === "remove" || lower === "deleted" || lower === "removed") return "delete";
  }
  return "update";
}

function isFileHeaderLine(line: string): boolean {
  return (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("copy from ") ||
    line.startsWith("copy to ")
  );
}

/**
 * Parse raw diff text into bounded, plain-text `DiffLine[]` with accurate line numbers.
 * Supports:
 * - Standard unified diffs (`@@ -a,b +c,d @@` with optional `---`/`+++`/`diff --git` headers)
 * - Marker-only unified diffs (`@@\n-old\n+new`, emitted by Claude and Managed ACP)
 * - Codex `file_change` `kind: "add"` raw new-file content (no `@@` header or `+` prefixes)
 * - Raw delete content without unified diff headers
 */
export function parseUnifiedDiffText(
  rawDiff: string,
  kind: DiffFileKind = "update",
): { lines: DiffLine[]; added: number; removed: number; truncated: boolean } {
  if (!rawDiff) return { lines: [], added: 0, removed: 0, truncated: false };

  let truncated = false;
  let source = rawDiff;
  if (source.length > MAX_DIFF_CHARS) {
    source = source.slice(0, MAX_DIFF_CHARS);
    truncated = true;
  }

  const normalizedText = source.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = normalizedText.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  if (rawLines.length === 0) {
    return { lines: [], added: 0, removed: 0, truncated };
  }

  const firstLine = rawLines[0] ?? "";
  const startsAsUnified =
    MARKER_ONLY_HUNK_RE.test(firstLine) ||
    firstLine.startsWith("diff --git ") ||
    (rawLines.length >= 2 && firstLine.startsWith("--- ") && rawLines[1]!.startsWith("+++ "));
  const hasUnifiedHeader =
    startsAsUnified ||
    (kind === "update" && rawLines.some(line => MARKER_ONLY_HUNK_RE.test(line)));

  // Codex `file_change` with kind === "add" sends raw file contents without `@@` or `+` prefixes.
  if (!hasUnifiedHeader && kind === "add") {
    const out: DiffLine[] = [];
    const total = rawLines.length;
    const cap = Math.min(total, MAX_DIFF_LINES_PER_FILE);
    out.push({ type: "hunk", text: `@@ -0,0 +1,${total} @@` });
    for (let i = 0; i < cap; i++) {
      out.push({ type: "add", newLine: i + 1, text: rawLines[i]! });
    }
    if (total > cap) {
      truncated = true;
      out.push({ type: "hunk", text: `@@ … diff truncated (${total - cap} more lines) @@` });
    }
    return { lines: out, added: total, removed: 0, truncated };
  }

  if (!hasUnifiedHeader && kind === "delete") {
    const allPrefixed = rawLines.every(line => line.startsWith("-"));
    const out: DiffLine[] = [];
    const total = rawLines.length;
    const cap = Math.min(total, MAX_DIFF_LINES_PER_FILE);
    out.push({ type: "hunk", text: `@@ -1,${total} +0,0 @@` });
    for (let i = 0; i < cap; i++) {
      const line = rawLines[i]!;
      out.push({ type: "del", oldLine: i + 1, text: allPrefixed ? line.slice(1) : line });
    }
    if (total > cap) {
      truncated = true;
      out.push({ type: "hunk", text: `@@ … diff truncated (${total - cap} more lines) @@` });
    }
    return { lines: out, added: 0, removed: total, truncated };
  }

  const out: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let inHunk = !hasUnifiedHeader;
  let oldLine: number | undefined;
  let newLine: number | undefined;
  let skippedLines = 0;

  for (const line of rawLines) {
    if (!inHunk && isFileHeaderLine(line)) {
      continue;
    }
    if (MARKER_ONLY_HUNK_RE.test(line)) {
      inHunk = true;
      const match = HUNK_HEADER_RE.exec(line);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
      } else {
        oldLine = undefined;
        newLine = undefined;
      }
      if (out.length < MAX_DIFF_LINES_PER_FILE) {
        out.push({ type: "hunk", text: line });
      } else {
        truncated = true;
        skippedLines++;
      }
      continue;
    }

    if (line === "\\ No newline at end of file") {
      continue;
    }

    if (line.startsWith("+") && (inHunk || !line.startsWith("+++"))) {
      added++;
      const currentNew = newLine;
      if (newLine !== undefined) newLine++;
      if (out.length < MAX_DIFF_LINES_PER_FILE) {
        out.push({
          type: "add",
          ...(currentNew !== undefined ? { newLine: currentNew } : {}),
          text: line.slice(1),
        });
      } else {
        truncated = true;
        skippedLines++;
      }
      continue;
    }

    if (line.startsWith("-") && (inHunk || !line.startsWith("---"))) {
      removed++;
      const currentOld = oldLine;
      if (oldLine !== undefined) oldLine++;
      if (out.length < MAX_DIFF_LINES_PER_FILE) {
        out.push({
          type: "del",
          ...(currentOld !== undefined ? { oldLine: currentOld } : {}),
          text: line.slice(1),
        });
      } else {
        truncated = true;
        skippedLines++;
      }
      continue;
    }

    if (isFileHeaderLine(line)) {
      inHunk = false;
      continue;
    }

    const currentOld = oldLine;
    const currentNew = newLine;
    if (oldLine !== undefined) oldLine++;
    if (newLine !== undefined) newLine++;
    if (out.length < MAX_DIFF_LINES_PER_FILE) {
      out.push({
        type: "context",
        ...(currentOld !== undefined ? { oldLine: currentOld } : {}),
        ...(currentNew !== undefined ? { newLine: currentNew } : {}),
        text: line.startsWith(" ") ? line.slice(1) : line,
      });
    } else {
      truncated = true;
      skippedLines++;
    }
  }

  if (truncated) {
    out.push({
      type: "hunk",
      text: skippedLines > 0
        ? `@@ … diff truncated (${skippedLines} more lines) @@`
        : "@@ … diff truncated @@",
    });
  }

  return { lines: out, added, removed, truncated };
}

function parsePreStructuredLines(rawLines: unknown): DiffLine[] | undefined {
  if (!Array.isArray(rawLines)) return undefined;
  const out: DiffLine[] = [];
  const cap = Math.min(rawLines.length, MAX_DIFF_LINES_PER_FILE);
  for (let i = 0; i < cap; i++) {
    const entry = rawLines[i];
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Record<string, unknown>;
    const type = obj.type;
    if (type !== "context" && type !== "add" && type !== "del" && type !== "hunk") continue;
    const text = typeof obj.text === "string" ? obj.text : "";
    const oldLineRaw = obj.oldLine ?? obj.old_line;
    const newLineRaw = obj.newLine ?? obj.new_line;
    const oldLine = typeof oldLineRaw === "number" && Number.isSafeInteger(oldLineRaw) && oldLineRaw >= 0
      ? oldLineRaw
      : undefined;
    const newLine = typeof newLineRaw === "number" && Number.isSafeInteger(newLineRaw) && newLineRaw >= 0
      ? newLineRaw
      : undefined;
    out.push({
      type,
      ...(oldLine !== undefined ? { oldLine } : {}),
      ...(newLine !== undefined ? { newLine } : {}),
      text,
    });
  }
  if (rawLines.length > cap) {
    out.push({ type: "hunk", text: `@@ … diff truncated (${rawLines.length - cap} more lines) @@` });
  }
  return out;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Parse a single file change entry from daemon `file_change.data.changes`, `approval_request.data.changes`,
 * or desktop bridge `file_edit` / `diffs` payloads into a bounded, normalized `UnifiedFileDiff`.
 */
export function parseSingleFileChange(
  raw: unknown,
  options?: { projectPath?: string },
): UnifiedFileDiff | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawPath = typeof obj.path === "string" && obj.path.trim()
    ? obj.path
    : typeof obj.movePath === "string" && obj.movePath.trim()
      ? obj.movePath
      : typeof obj.move_path === "string" && obj.move_path.trim()
        ? obj.move_path
        : "";
  const path = normalizeDiffPath(rawPath, options?.projectPath);
  if (!path) return null;

  const kind = normalizeDiffKind(obj.change_kind ?? obj.changeKind ?? obj.actionKind ?? obj.kind);
  const rawAdditions = nonNegativeInt(obj.additions ?? obj.added);
  const rawDeletions = nonNegativeInt(obj.deletions ?? obj.removed);

  const target = obj.movePath ?? obj.moved_to;
  const movedTo = typeof target === "string" ? normalizeDiffPath(target, options?.projectPath) : "";
  const more = {
    ...(movedTo && movedTo !== path ? { movedTo } : {}),
    ...(obj.diffTruncated === true || obj.truncated === true ? { truncated: true } : {}),
  };

  const structuredLines = parsePreStructuredLines(obj.lines);
  if (structuredLines) {
    const added = rawAdditions ?? structuredLines.filter(l => l.type === "add").length;
    const removed = rawDeletions ?? structuredLines.filter(l => l.type === "del").length;
    return { path, kind, added, removed, lines: structuredLines, ...more };
  }

  const diffText = typeof obj.diff === "string" ? obj.diff : "";
  const parsed = parseUnifiedDiffText(diffText, kind);
  const added = rawAdditions !== undefined ? Math.max(parsed.added, rawAdditions) : parsed.added;
  const removed = rawDeletions !== undefined ? Math.max(parsed.removed, rawDeletions) : parsed.removed;

  return {
    path,
    kind,
    added,
    removed,
    lines: parsed.lines,
    ...more,
  };
}

/**
 * Parse an array of file changes (`data.changes` or `data.diffs`), deduplicating by normalized
 * path within the record (latest entry wins).
 */
export function parseRecordFileChanges(
  rawChanges: unknown,
  options?: { projectPath?: string },
): UnifiedFileDiff[] {
  if (!Array.isArray(rawChanges) || rawChanges.length === 0) return [];
  const byPath = new Map<string, UnifiedFileDiff>();
  const cap = Math.min(rawChanges.length, MAX_CHANGES_PER_RECORD);
  for (let i = 0; i < cap; i++) {
    const parsed = parseSingleFileChange(rawChanges[i], options);
    if (!parsed) continue;
    byPath.delete(parsed.path);
    byPath.set(parsed.path, parsed);
  }
  return [...byPath.values()];
}

export function formatCommandValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value)) {
    const parts = value.filter((part): part is string => typeof part === "string" && part.length > 0);
    if (parts.length > 0) return parts.join(" ");
  }
  if (value && typeof value === "object") {
    const shell = (value as Record<string, unknown>).shell;
    if (typeof shell === "string" && shell.trim()) return shell;
  }
  return undefined;
}

function approvalAction(data: Record<string, unknown>): Record<string, unknown> {
  return data.action && typeof data.action === "object" ? (data.action as Record<string, unknown>) : {};
}

export function approvalCwd(data: Record<string, unknown>): string {
  const cwd = data.cwd ?? approvalAction(data).cwd;
  return typeof cwd === "string" ? cwd : "";
}

/** What approving gives besides the command or the changes on the card, one line for each. */
export function approvalGrants(action: unknown): string[] {
  if (!action || typeof action !== "object") return [];
  const { permissions, additionalPermissions, grantRoot, env } = action as Record<string, unknown>;
  const lines: string[] = [];
  // A form that is not known here is shown as it is. Nothing may be approved unseen.
  const raw = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
  const isSet = (value: unknown) =>
    value !== undefined && value !== null && (typeof value !== "object" || Object.keys(value).length > 0);
  for (const wanted of [permissions, additionalPermissions]) {
    if (!isSet(wanted)) continue;
    if (typeof wanted !== "object") {
      lines.push(`权限：${raw(wanted)}`);
      continue;
    }
    const { network, fileSystem, ...others } = wanted as Record<string, unknown>;
    if (isSet(network)) {
      const { enabled, ...rest } = typeof network === "object" ? (network as Record<string, unknown>) : { rest: network };
      if (enabled === true && Object.keys(rest).length === 0) lines.push("访问网络");
      else lines.push(`网络：${raw(network)}`);
    }
    if (isSet(fileSystem)) {
      const parts = typeof fileSystem === "object" && !Array.isArray(fileSystem) ? Object.entries(fileSystem as object) : [["", fileSystem]];
      for (const [access, paths] of parts as [string, unknown][]) {
        if (!isSet(paths)) continue;
        const verb = access === "read" ? "读取" : access === "write" ? "写入" : "";
        if (verb && Array.isArray(paths)) lines.push(...paths.map(path => `${verb} ${raw(path)}`));
        else lines.push(`文件权限：${access ? `${access} ` : ""}${raw(paths)}`);
      }
    }
    for (const [name, value] of Object.entries(others)) if (isSet(value)) lines.push(`${name}：${raw(value)}`);
  }
  if (isSet(grantRoot)) lines.push(`写入 ${raw(grantRoot)}`);
  if (isSet(env)) lines.push(`环境变量 ${typeof env === "object" ? Object.keys(env as object).join("、") : raw(env)}`);
  return [...new Set(lines)];
}

/** The hosts an approval opens. Codex keeps them in the action. */
export function approvalHosts(data: Record<string, unknown>): string[] {
  const hosts = Array.isArray(data.hosts) && data.hosts.length > 0 ? data.hosts : approvalAction(data).hosts;
  return Array.isArray(hosts) ? hosts.filter((h): h is string => typeof h === "string" && h.length > 0) : [];
}

/** Whether an approval record is a command whose text shows everything that approving it grants. */
export function isCompleteCommandApproval(data: Record<string, unknown>): boolean {
  if (data.type !== "command") return false;
  const action = approvalAction(data);
  const command = formatCommandValue(data.command) ? data.command : action.command;
  if (!formatCommandValue(command)) return false;
  if (Array.isArray(command) && command.some(part => typeof part !== "string" || !part)) return false;
  const isSet = (value: unknown) =>
    value !== undefined && value !== null && (typeof value !== "object" || Object.keys(value).length > 0);
  return ![data.hosts, data.changes, data.diffs, action.env, action.additionalPermissions, action.network].some(isSet);
}

/** Format a readable plain-text summary for an approval card's command/header line. */
export function formatApprovalCommand(
  data: Record<string, unknown>,
  diffs: readonly UnifiedFileDiff[],
): string {
  const command = formatCommandValue(data.command) ?? formatCommandValue(approvalAction(data).command);
  if (command) return command;
  if (data.type === "permissions") return "在这一轮里增加权限";

  if (diffs.length === 1) {
    const first = diffs[0]!;
    const verb = first.kind === "add" ? "新建" : first.kind === "delete" ? "删除" : "编辑";
    return `${verb} ${first.path}`;
  }
  if (diffs.length > 1) {
    return `修改 ${diffs.length} 个文件（${diffs[0]!.path} 等）`;
  }

  if (typeof data.title === "string" && data.title.trim()) return data.title;
  return "待审批操作";
}

/**
 * Derive authoritative, deduplicated `fileDiffs` and `changedFiles` from a thread's timeline.
 * - Applied/in-progress `tool_run` diffs (not failed, declined or interrupted)
 *   update the latest entry per normalized path.
 * - `approval` diffs are included ONLY while `item.state === "pending"` (declined, cancelled,
 *   and superseded approvals never linger as stale entries).
 * - Later authoritative edits for the same file replace earlier entries without duplicates.
 */
export function collectAuthoritativeFileDiffs(
  items: readonly TimelineItem[],
  options?: { projectPath?: string },
): { fileDiffs: UnifiedFileDiff[]; changedFiles: string[] } {
  const byPath = new Map<string, UnifiedFileDiff>();

  const upsert = (diff: UnifiedFileDiff) => {
    const path = normalizeDiffPath(diff.path, options?.projectPath);
    if (!path) return;
    const normalized: UnifiedFileDiff = path === diff.path ? diff : { ...diff, path };
    byPath.delete(path);
    byPath.set(path, normalized);
  };

  for (const item of items) {
    if (item.kind === "tool_run") {
      for (const step of item.steps) {
        if (!step.diff || !step.diff.path) continue;
        if (step.status === "failed" || step.status === "declined" || step.status === "interrupted") continue;
        upsert(step.diff);
      }
    } else if (item.kind === "approval" && item.state === "pending" && item.diffs?.length) {
      for (const diff of item.diffs) {
        if (!diff.path) continue;
        upsert(diff);
      }
    }
  }

  const fileDiffs = [...byPath.values()];
  return {
    fileDiffs,
    changedFiles: fileDiffs.map(d => d.path),
  };
}
