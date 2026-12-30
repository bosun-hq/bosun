// Shared composer trigger detection, fuzzy matching, local `/` commands, `@` file browser/search,
// atomic `@rel/path` mention tokens, and capability-driven placeholders.
// Pure TypeScript with no UI framework imports so it can be tested without a browser.
import type { FileNode } from "./project-files.ts";
import type { ConnectionState } from "../types.ts";

export type TriggerKind = "file" | "command";

export type ComposerTrigger = {
  kind: TriggerKind;
  /** UTF-16 index of `@` or `/` in the draft text. */
  start: number;
  /** UTF-16 cursor index (end of the trigger token). */
  end: number;
  /** Text after `@` or `/` up to `end`. */
  query: string;
};

export type MatchRange = { start: number; end: number };

export type FuzzyResult = {
  score: number;
  ranges: MatchRange[];
};

export type HighlightSegment = {
  text: string;
  match: boolean;
};

export type LocalCommandId = "model" | "mode" | "new" | "stop" | "terminal" | "dispatch";

export type LocalCommandIcon = "asterisk" | "shield" | "edit" | "stopCircle" | "terminal" | "server";

export type LocalCommand = {
  id: LocalCommandId;
  /** Name without leading slash (e.g. "model"). */
  name: string;
  /** Leading slash spelling (e.g. "/model"). */
  command: string;
  /** Short factual Chinese description. */
  description: string;
  icon: LocalCommandIcon;
  /** True when the command belongs to this surface but cannot act right now (e.g. /stop while idle). */
  disabled?: boolean;
};

export type LocalCommandCapabilities = {
  canModel: boolean;
  canMode: boolean;
  canNew: boolean;
  /** `"running"` = enabled, `"idle"` = shown disabled with explanation, `"omit"` = not listed (NewThread). */
  stopState?: "running" | "idle" | "omit";
  /** Desktop threads with terminal entry only; never true on iOS or NewThread. */
  canTerminal: boolean;
  /** The thread has no project, so its bottom panel only lists what the agent ran: no interactive terminal is offered. */
  terminalHistoryOnly?: boolean;
  /** 派给另一台机器: only a writable, non-scratch thread whose writer advertises `taskOrchestrationV1` (data/dispatch-targets). */
  canDispatch?: boolean;
};

export type FilteredCommand = {
  command: LocalCommand;
  score: number;
  /** Highlight ranges within `command.command` (includes leading `/`). */
  ranges: MatchRange[];
};

export type FileMenuEntry = {
  kind: "file" | "directory";
  name: string;
  path: string;
  recent?: boolean;
  truncated?: boolean;
  score: number;
  /** Highlight ranges within `path`. */
  ranges: MatchRange[];
};

export type FileMenuListing = {
  mode: "browse" | "search";
  directory: string;
  items: FileMenuEntry[];
  /** True when browsing a directory marked `truncated` in the root tree that has not been fetched yet. */
  needsSubtreeFetch: boolean;
};

export type MentionToken = {
  path: string;
  start: number;
  end: number;
  /** True right after insertion when a trailing space was added; 1 Backspace deletes the token + space. */
  atomicSpace?: boolean;
};

export type ComposerPlaceholderOptions = {
  kind?: "thread" | "subtask" | "new" | "mobile" | "mobile-new";
  canMentionFiles: boolean;
  canSlashCommands: boolean;
  working?: boolean;
  limit?: string | null;
};

// ---- Capability-driven placeholders ----

/** Whether a thread can invoke §5.6 `fs.listTree` for `@` file mentions.
 * Scratch threads, read-only/imported threads, and uncommitted local-first threads have no registered project root. */
export function canMentionThreadFiles(input: {
  threadId: string | null | undefined;
  readOnly: boolean;
  scratch: boolean;
  hasListFiles: boolean;
}): boolean {
  return Boolean(input.threadId && !input.threadId.startsWith("local:") && !input.readOnly && !input.scratch && input.hasListFiles);
}

/** Composes placeholder text strictly from capabilities that actually work in this composer.
 * Never mentions `$`, and never mentions `@` or `/` unless that menu actually opens with working entries. */
export function composerPlaceholder(options: ComposerPlaceholderOptions): string {
  if (options.limit) return options.limit;
  const kind = options.kind ?? "thread";
  if (kind === "mobile") return options.working ? "插话，或排队一条消息" : "回复";
  if (kind === "mobile-new") return "描述任务";

  const base = kind === "subtask" ? "回复这个子任务" : kind === "new" ? "描述任务" : "回复";
  const parts = [base];
  if (options.canMentionFiles) parts.push("@ 引用文件");
  if (options.canSlashCommands) parts.push(kind === "new" ? "/ 输入命令" : "/ 命令");
  return parts.join("，");
}

/** Extracts trigger symbols (`@`, `/`, `$`) advertised in a placeholder string, for invariant testing. */
export function mentionedTriggerSymbols(placeholder: string): ("@" | "/" | "$")[] {
  const found: ("@" | "/" | "$")[] = [];
  if (/(?:^|[\s，。、])@(?:\s|$)/.test(placeholder)) found.push("@");
  if (/(?:^|[\s，。、])\/(?:\s|$)/.test(placeholder)) found.push("/");
  if (/(?:^|[\s，。、])\$(?:\s|$)/.test(placeholder)) found.push("$");
  return found;
}

// ---- Security / §5.6 project-relative path validation ----

const PRIVATE_KEY_EXTENSION = /\.(?:key|pem|p12|pfx|ppk|jks)$/;
const SSH_PRIVATE_KEY = /^id_(?:rsa|dsa|ecdsa(?:_sk)?|ed25519(?:_sk)?)$/;
const utf8Encoder = new TextEncoder();

export function isDeniedPathComponent(component: string): boolean {
  const lower = component.toLowerCase();
  return lower === ".git" || lower.startsWith(".env") || lower === ".netrc" ||
    PRIVATE_KEY_EXTENSION.test(lower) || SSH_PRIVATE_KEY.test(lower);
}

/** Client-side defense-in-depth mirror of §5.6 project-relative path rules:
 * rejects absolute paths, `~`, drive letters, `..`/`.` segments, backslashes, NUL, >4096 UTF-8 bytes, and §5.6 denylist components. */
export function isSafeProjectRelativePath(path: string): boolean {
  if (!path || path.length > 4096 || utf8Encoder.encode(path).byteLength > 4096) return false;
  if (path.startsWith("/") || path.startsWith("\\") || path.startsWith("~") || /^[A-Za-z]:/.test(path)) return false;
  if (path.includes("\\") || path.includes("\0") || path.endsWith("/")) return false;
  const parts = path.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== ".." && !isDeniedPathComponent(part));
}

export function sanitizeFileTree(nodes: readonly FileNode[]): FileNode[] {
  const out: FileNode[] = [];
  for (const node of nodes) {
    if (!isSafeProjectRelativePath(node.path)) continue;
    if (node.kind === "directory") {
      out.push({ ...node, children: sanitizeFileTree(node.children) });
    } else {
      out.push(node);
    }
  }
  return out;
}

// ---- Trigger detection ----

/** Returns true when `cursor` lies inside a Markdown fenced code block (``` / ~~~) or inline code span (`...`). */
export function isInsideCodeContext(text: string, cursor: number): boolean {
  const end = Math.max(0, Math.min(cursor, text.length));
  let i = 0;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let inlineTicks = 0;

  while (i < end) {
    const atLineStart = i === 0 || text[i - 1] === "\n";
    if (atLineStart && inlineTicks === 0) {
      let j = i;
      let spaces = 0;
      while (j < end && text[j] === " " && spaces < 3) { j++; spaces++; }
      const ch = text[j];
      if (ch === "`" || ch === "~") {
        let count = 0;
        while (j + count < end && text[j + count] === ch) count++;
        if (count >= 3) {
          const lineEnd = text.indexOf("\n", j + count);
          const nextPos = lineEnd === -1 ? end : Math.min(lineEnd + 1, end);
          const restOfLine = text.slice(j + count, lineEnd === -1 ? text.length : lineEnd);
          if (fenceChar === null) {
            // Opening fence: backtick fences cannot contain backticks in the info string.
            if (ch !== "`" || !restOfLine.includes("`")) {
              fenceChar = ch;
              fenceLen = count;
              i = nextPos;
              continue;
            }
          } else if (ch === fenceChar && count >= fenceLen && restOfLine.trim() === "") {
            fenceChar = null;
            fenceLen = 0;
            i = nextPos;
            continue;
          }
        }
      }
    }

    if (fenceChar !== null) {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? end : Math.min(nl + 1, end);
      continue;
    }

    if (text[i] === "\\" && inlineTicks === 0 && i + 1 < end && text[i + 1] === "`") {
      i += 2;
      continue;
    }

    if (text[i] === "`") {
      let count = 0;
      while (i + count < end && text[i + count] === "`") count++;
      if (inlineTicks === 0) {
        inlineTicks = count;
      } else if (count === inlineTicks) {
        inlineTicks = 0;
      }
      i += count;
      continue;
    }

    i++;
  }

  return fenceChar !== null || inlineTicks > 0;
}

/** Detects an active `@` file mention or `/` slash command at `cursor`.
 * - `/` triggers ONLY at start of message (ignoring leading spaces/tabs on line 1), never mid-sentence, on Unix paths with a second `/`, or with trailing non-whitespace after caret.
 * - `@` triggers at start of message OR immediately after whitespace, never inside emails (`a@b.com`), identifiers (`foo@bar`), code blocks, tracked mentions, or when trailing token contains `@`.
 * - Supports directory drill-in for directories containing spaces via `knownDirectories` and/or `activeFileStart`.
 * - `$` never triggers. */
export function detectComposerTrigger(
  text: string,
  cursor: number,
  options?: {
    allowFiles?: boolean;
    allowCommands?: boolean;
    mentions?: readonly MentionToken[];
    activeFileStart?: number | null;
    knownDirectories?: readonly string[];
  },
): ComposerTrigger | null {
  const allowFiles = options?.allowFiles !== false;
  const allowCommands = options?.allowCommands !== false;
  const end = Math.max(0, Math.min(cursor, text.length));
  if (end === 0) return null;
  if (isInsideCodeContext(text, end)) return null;

  const before = text.slice(0, end);
  let afterEnd = end;
  while (afterEnd < text.length && !/\s/.test(text[afterEnd]!)) afterEnd++;
  const afterToken = text.slice(end, afterEnd);

  if (allowCommands) {
    const slash = /^([ \t]*)\/([^\s]*)$/.exec(before);
    if (slash) {
      const query = slash[2]!;
      // A second `/` (like `/Users/name/file`) or non-whitespace after caret is not an active slash command trigger.
      if (!query.includes("/") && afterToken.length === 0) {
        return { kind: "command", start: slash[1]!.length, end, query };
      }
      return null;
    }
  }

  if (allowFiles) {
    // Never re-open `@` when the caret sits inside or immediately at the end of an already-tracked mention token.
    if (options?.mentions?.some((token) => end > token.start && end <= token.end)) return null;
    if (afterToken.includes("@")) return null;

    let tokenStart = end;
    while (tokenStart > 0 && !/\s/.test(before[tokenStart - 1]!)) tokenStart--;
    const token = before.slice(tokenStart, end);
    if (token.startsWith("@")) {
      const query = token.slice(1);
      // Reject `@@` or `@foo@bar`, and ensure the `@` itself isn't inside code.
      if (!query.includes("@") && !isInsideCodeContext(text, tokenStart)) {
        return { kind: "file", start: tokenStart, end, query };
      }
    }

    // Space-containing directory drill-in (e.g. `@My Folder/` or `@My Folder/notes`):
    // search backward on the current line for a boundary `@` that starts a known or active directory prefix.
    const lineStart = before.lastIndexOf("\n") + 1;
    const dirs = options?.knownDirectories;
    const activeStart = options?.activeFileStart ?? null;
    for (let at = before.lastIndexOf("@"); at >= lineStart; at = at > lineStart ? before.lastIndexOf("@", at - 1) : -1) {
      if (at > 0 && !/\s/.test(before[at - 1]!)) continue;
      if (isInsideCodeContext(text, at)) continue;
      if (options?.mentions?.some((m) => at >= m.start && at < m.end)) continue;
      const spanQuery = before.slice(at + 1, end);
      if (!spanQuery || spanQuery.includes("@")) continue;

      if (dirs?.length) {
        let matchedDir: string | null = null;
        for (const dir of dirs) {
          if (!/\s/.test(dir)) continue;
          const prefix = `${dir}/`;
          if (spanQuery === prefix || (spanQuery.startsWith(prefix) && !/\s/.test(spanQuery.slice(prefix.length)))) {
            if (matchedDir === null || dir.length > matchedDir.length) matchedDir = dir;
          }
        }
        if (matchedDir !== null) {
          return { kind: "file", start: at, end, query: spanQuery };
        }
      }

      if (activeStart === at) {
        const lastSlash = spanQuery.lastIndexOf("/");
        if (lastSlash > 0) {
          const dirPart = spanQuery.slice(0, lastSlash);
          const rest = spanQuery.slice(lastSlash + 1);
          if (!/\s/.test(rest) && isSafeProjectRelativePath(dirPart)) {
            return { kind: "file", start: at, end, query: spanQuery };
          }
        }
      }
    }
  }

  return null;
}

// ---- Fuzzy matching & highlight ranges ----

type CodePointUnit = { start: number; end: number; lower: string };

function toCodePointUnits(str: string): CodePointUnit[] {
  const units: CodePointUnit[] = [];
  for (let i = 0; i < str.length; ) {
    const cp = str.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    units.push({ start: i, end: i + len, lower: str.slice(i, i + len).toLowerCase() });
    i += len;
  }
  return units;
}

function isBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const prev = text[index - 1]!;
  const curr = text[index]!;
  if (prev === "/" || prev === "." || prev === "-" || prev === "_" || prev === " ") return true;
  if (prev >= "a" && prev <= "z" && curr >= "A" && curr <= "Z") return true;
  return false;
}

function mergeRanges(ranges: readonly MatchRange[]): MatchRange[] {
  if (!ranges.length) return [];
  const merged: MatchRange[] = [];
  let start = ranges[0]!.start;
  let end = ranges[0]!.end;
  for (let i = 1; i < ranges.length; i++) {
    const next = ranges[i]!;
    if (next.start === end) end = next.end;
    else {
      merged.push({ start, end });
      start = next.start;
      end = next.end;
    }
  }
  merged.push({ start, end });
  return merged;
}

function findUnitMatch(units: readonly CodePointUnit[], lowerChar: string, fromUnit: number): number {
  for (let i = fromUnit; i < units.length; i++) {
    if (units[i]!.lower === lowerChar) return i;
  }
  return -1;
}

function subsequenceUnitIndices(
  target: string,
  targetUnits: readonly CodePointUnit[],
  queryUnits: readonly CodePointUnit[],
  fromUnit: number,
): number[] | null {
  const indices: number[] = [];
  let pos = fromUnit;
  for (let qi = 0; qi < queryUnits.length; qi++) {
    const qLower = queryUnits[qi]!.lower;
    const scan = findUnitMatch(targetUnits, qLower, pos);
    if (scan === -1) return null;
    let best = scan;
    // Prefer a consecutive or boundary match if the remaining query still fits after it.
    if (qi > 0 && scan === indices[qi - 1]! + 1) {
      best = scan;
    } else {
      let probe = scan;
      while (probe !== -1) {
        if (isBoundary(target, targetUnits[probe]!.start)) {
          let rem = probe + 1;
          let ok = true;
          for (let r = qi + 1; r < queryUnits.length; r++) {
            rem = findUnitMatch(targetUnits, queryUnits[r]!.lower, rem);
            if (rem === -1) { ok = false; break; }
            rem++;
          }
          if (ok) { best = probe; break; }
        }
        probe = findUnitMatch(targetUnits, qLower, probe + 1);
      }
    }
    indices.push(best);
    pos = best + 1;
  }
  return indices;
}

function scoreUnitIndices(
  target: string,
  targetUnits: readonly CodePointUnit[],
  unitIndices: readonly number[],
  baseStart: number,
): number {
  let score = 0;
  for (let i = 0; i < unitIndices.length; i++) {
    const unitIdx = unitIndices[i]!;
    const offset = targetUnits[unitIdx]!.start;
    score += 10;
    if (offset >= baseStart) score += 15;
    if (isBoundary(target, offset)) score += 20;
    if (i > 0) {
      const gap = unitIdx - unitIndices[i - 1]! - 1;
      if (gap === 0) score += 25;
      else score -= Math.min(gap * 2, 16);
    }
  }
  score -= targetUnits.length * 0.5;
  return score;
}

function findContiguousUnitRange(
  targetUnits: readonly CodePointUnit[],
  queryUnits: readonly CodePointUnit[],
  fromUnit: number,
): MatchRange | null {
  if (queryUnits.length === 0 || targetUnits.length - fromUnit < queryUnits.length) return null;
  const maxStart = targetUnits.length - queryUnits.length;
  for (let i = fromUnit; i <= maxStart; i++) {
    let ok = true;
    for (let j = 0; j < queryUnits.length; j++) {
      if (targetUnits[i + j]!.lower !== queryUnits[j]!.lower) { ok = false; break; }
    }
    if (ok) {
      return { start: targetUnits[i]!.start, end: targetUnits[i + queryUnits.length - 1]!.end };
    }
  }
  return null;
}

/** Fuzzy-matches `query` against `target` (a relative path or command name), returning score + highlight ranges. */
export function fuzzyMatch(query: string, target: string): FuzzyResult | null {
  const trimmed = query.trim();
  if (!trimmed) return { score: 0, ranges: [] };
  const targetUnits = toCodePointUnits(target);
  const queryUnits = toCodePointUnits(trimmed);
  const lastSlash = target.lastIndexOf("/");
  const baseStart = lastSlash + 1;
  const baseUnitStart = targetUnits.findIndex((u) => u.start >= baseStart);
  const baseUnitsCount = baseUnitStart === -1 ? 0 : targetUnits.length - baseUnitStart;

  // 1. Exact full-target or basename match
  if (targetUnits.length === queryUnits.length && findContiguousUnitRange(targetUnits, queryUnits, 0)) {
    return { score: 1500 - targetUnits.length * 0.5, ranges: [{ start: 0, end: target.length }] };
  }
  if (baseUnitStart !== -1 && baseUnitsCount === queryUnits.length && findContiguousUnitRange(targetUnits, queryUnits, baseUnitStart)) {
    return { score: 1300 - targetUnits.length * 0.5, ranges: [{ start: baseStart, end: target.length }] };
  }

  // 2. Contiguous substring in basename
  const baseSub = baseUnitStart !== -1 ? findContiguousUnitRange(targetUnits, queryUnits, baseUnitStart) : null;
  if (baseSub) {
    const prefixBonus = baseSub.start === baseStart ? 500 : 300;
    return {
      score: prefixBonus + queryUnits.length * 25 - targetUnits.length * 0.5,
      ranges: [baseSub],
    };
  }

  // 3. Contiguous substring in full path
  const fullSub = findContiguousUnitRange(targetUnits, queryUnits, 0);
  if (fullSub) {
    const prefixBonus = fullSub.start === 0 ? 260 : isBoundary(target, fullSub.start) ? 210 : 150;
    return {
      score: prefixBonus + queryUnits.length * 20 - targetUnits.length * 0.5,
      ranges: [fullSub],
    };
  }

  // 4. Subsequence match in basename preferred over full path (iterating full Unicode code points)
  const baseIndices = baseUnitStart > 0 ? subsequenceUnitIndices(target, targetUnits, queryUnits, baseUnitStart) : null;
  if (baseIndices) {
    return {
      score: 120 + scoreUnitIndices(target, targetUnits, baseIndices, baseStart),
      ranges: mergeRanges(baseIndices.map((idx) => ({ start: targetUnits[idx]!.start, end: targetUnits[idx]!.end }))),
    };
  }

  const fullIndices = subsequenceUnitIndices(target, targetUnits, queryUnits, 0);
  if (fullIndices) {
    return {
      score: 40 + scoreUnitIndices(target, targetUnits, fullIndices, baseStart),
      ranges: mergeRanges(fullIndices.map((idx) => ({ start: targetUnits[idx]!.start, end: targetUnits[idx]!.end }))),
    };
  }

  return null;
}

/** Splits `text` into non-empty plain and matched segments for rendering highlighted text. */
export function splitHighlightSegments(text: string, ranges: readonly MatchRange[]): HighlightSegment[] {
  if (!text) return [];
  if (!ranges.length) return [{ text, match: false }];
  const out: HighlightSegment[] = [];
  let cursor = 0;
  for (const range of ranges) {
    const start = Math.max(cursor, Math.min(range.start, text.length));
    const end = Math.max(start, Math.min(range.end, text.length));
    if (start > cursor) out.push({ text: text.slice(cursor, start), match: false });
    if (end > start) out.push({ text: text.slice(start, end), match: true });
    cursor = end;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), match: false });
  return out;
}

// ---- `@` File browsing + fuzzy search + recents ----

function findDirectoryNode(nodes: readonly FileNode[], dirPath: string): Extract<FileNode, { kind: "directory" }> | null {
  if (!dirPath) return null;
  const parts = dirPath.split("/");
  let current: readonly FileNode[] = nodes;
  let found: Extract<FileNode, { kind: "directory" }> | null = null;
  for (const part of parts) {
    const next = current.find((node): node is Extract<FileNode, { kind: "directory" }> => node.kind === "directory" && node.name === part);
    if (!next) return null;
    found = next;
    current = next.children;
  }
  return found;
}

function collectNodes(
  nodes: readonly FileNode[],
  subtrees: ReadonlyMap<string, readonly FileNode[]> | undefined,
  files: Map<string, FileNode>,
  dirs: Map<string, Extract<FileNode, { kind: "directory" }>>,
) {
  for (const node of nodes) {
    if (!isSafeProjectRelativePath(node.path)) continue;
    if (node.kind === "file") {
      files.set(node.path, node);
    } else {
      dirs.set(node.path, node);
      const override = subtrees?.get(node.path);
      collectNodes(override ?? node.children, subtrees, files, dirs);
    }
  }
}

/** Collects all safe loaded directory paths (including fetched subtrees) for trigger detection. */
export function collectDirectoryPaths(
  tree: readonly FileNode[],
  subtrees?: ReadonlyMap<string, readonly FileNode[]>,
): string[] {
  const files = new Map<string, FileNode>();
  const dirs = new Map<string, Extract<FileNode, { kind: "directory" }>>();
  collectNodes(sanitizeFileTree(tree), subtrees, files, dirs);
  return [...dirs.keys()];
}

/** Builds the `@` file menu listing for either directory browsing (`""` or `"src/"`) or fuzzy search (`"comp"`).
 * Only safe project-relative paths are ever emitted. Recently mentioned files bubble to the top. */
export function buildFileMenuEntries(
  tree: readonly FileNode[],
  query: string,
  recents: readonly string[] = [],
  subtrees?: ReadonlyMap<string, readonly FileNode[]>,
  maxResults = 60,
): FileMenuListing {
  const safeTree = sanitizeFileTree(tree);
  const allFiles = new Map<string, FileNode>();
  const allDirs = new Map<string, Extract<FileNode, { kind: "directory" }>>();
  collectNodes(safeTree, subtrees, allFiles, allDirs);

  const recentRank = new Map<string, number>();
  for (const [idx, path] of recents.entries()) {
    if (isSafeProjectRelativePath(path) && !recentRank.has(path)) recentRank.set(path, idx);
  }

  // Browse mode: empty query (root + recents) or trailing `/` (children of that directory).
  if (query === "" || query.endsWith("/")) {
    const dir = query.endsWith("/") ? query.slice(0, -1) : "";
    if (dir === "") {
      const items: FileMenuEntry[] = [];
      const seen = new Set<string>();
      for (const path of recents) {
        if (items.length >= 5) break;
        const node = allFiles.get(path);
        if (!node || seen.has(node.path)) continue;
        seen.add(node.path);
        items.push({ kind: "file", name: node.name, path: node.path, recent: true, score: 1000 - items.length, ranges: [] });
      }
      for (const node of safeTree) {
        if (seen.has(node.path)) continue;
        seen.add(node.path);
        items.push({
          kind: node.kind,
          name: node.name,
          path: node.path,
          ...(node.kind === "directory" && node.truncated ? { truncated: true } : {}),
          score: 0,
          ranges: [],
        });
        if (items.length >= maxResults) break;
      }
      return { mode: "browse", directory: "", items, needsSubtreeFetch: false };
    }

    if (!isSafeProjectRelativePath(dir)) {
      return { mode: "browse", directory: dir, items: [], needsSubtreeFetch: false };
    }
    const dirNode = findDirectoryNode(safeTree, dir) ?? allDirs.get(dir) ?? null;
    const fetched = subtrees?.get(dir);
    const children = fetched ? sanitizeFileTree(fetched) : (dirNode?.children ?? []);
    const needsSubtreeFetch = Boolean(dirNode?.truncated && !fetched);
    const items: FileMenuEntry[] = children.slice(0, maxResults).map((node) => ({
      kind: node.kind,
      name: node.name,
      path: node.path,
      ...(node.kind === "file" && recentRank.has(node.path) ? { recent: true } : {}),
      ...(node.kind === "directory" && node.truncated ? { truncated: true } : {}),
      score: 0,
      ranges: [],
    }));
    return { mode: "browse", directory: dir, items, needsSubtreeFetch };
  }

  // Search mode: fuzzy match across all loaded files and directories, boosting recents.
  const scored: FileMenuEntry[] = [];
  for (const node of allFiles.values()) {
    const matched = fuzzyMatch(query, node.path);
    if (!matched) continue;
    const rank = recentRank.get(node.path);
    const recentBoost = rank !== undefined ? Math.max(40, 220 - rank * 20) : 0;
    scored.push({
      kind: "file",
      name: node.name,
      path: node.path,
      ...(rank !== undefined ? { recent: true } : {}),
      score: matched.score + recentBoost,
      ranges: matched.ranges,
    });
  }
  for (const dir of allDirs.values()) {
    const matched = fuzzyMatch(query, dir.path);
    if (!matched) continue;
    scored.push({
      kind: "directory",
      name: dir.name,
      path: dir.path,
      ...(dir.truncated ? { truncated: true } : {}),
      // Slightly prefer files over directories at identical fuzzy score when searching by name.
      score: matched.score - 25,
      ranges: matched.ranges,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return { mode: "search", directory: "", items: scored.slice(0, maxResults), needsSubtreeFetch: false };
}

// ---- `/` Local commands ----

/** Builds only the local commands wired and real in the current surface. */
export function buildLocalCommands(caps: LocalCommandCapabilities): LocalCommand[] {
  const list: LocalCommand[] = [];
  if (caps.canModel) {
    list.push({ id: "model", name: "model", command: "/model", description: "切换模型或推理强度", icon: "asterisk" });
  }
  if (caps.canMode) {
    list.push({ id: "mode", name: "mode", command: "/mode", description: "切换权限模式", icon: "shield" });
  }
  if (caps.canNew) {
    list.push({ id: "new", name: "new", command: "/new", description: "新建线程", icon: "edit" });
  }
  if (caps.stopState === "running") {
    list.push({ id: "stop", name: "stop", command: "/stop", description: "中断当前正在生成的回复", icon: "stopCircle" });
  } else if (caps.stopState === "idle") {
    list.push({ id: "stop", name: "stop", command: "/stop", description: "当前没有正在运行的任务", icon: "stopCircle", disabled: true });
  }
  if (caps.canTerminal) {
    list.push({
      id: "terminal", name: "terminal", command: "/terminal", icon: "terminal",
      description: caps.terminalHistoryOnly ? "查看智能体运行过的命令（无项目会话不能打开交互终端）" : "打开或关闭底部终端",
    });
  }
  if (caps.canDispatch) {
    list.push({ id: "dispatch", name: "dispatch", command: "/dispatch", description: "派给另一台机器", icon: "server" });
  }
  return list;
}

export function filterLocalCommands(commands: readonly LocalCommand[], query: string): FilteredCommand[] {
  const q = query.trim().toLowerCase();
  if (!q) {
    return commands.map((command, index) => ({ command, score: 100 - index, ranges: [] }));
  }
  const results: (FilteredCommand & { order: number })[] = [];
  for (let index = 0; index < commands.length; index++) {
    const command = commands[index]!;
    const nameMatch = fuzzyMatch(q, command.name);
    if (nameMatch) {
      // Preserve canonical command order (e.g. `/model` before `/mode` for `/mod`) on equal match quality
      // by cancelling `fuzzyMatch`'s target-length tie-breaker (`targetUnits.length * 0.5`).
      const lengthCompensation = toCodePointUnits(command.name).length * 0.5;
      // Shift ranges by +1 to account for the leading `/` in `command.command`.
      results.push({
        command,
        score: nameMatch.score + lengthCompensation + (command.disabled ? -200 : 100),
        ranges: nameMatch.ranges.map((r) => ({ start: r.start + 1, end: r.end + 1 })),
        order: index,
      });
      continue;
    }
    if (command.description.toLowerCase().includes(q)) {
      results.push({ command, score: (command.disabled ? -200 : 10), ranges: [], order: index });
    }
  }
  results.sort((a, b) => b.score - a.score || a.order - b.order);
  return results.map(({ order: _order, ...entry }) => entry);
}

// ---- Atomic `@rel/path` token management ----

function shiftTokensAfter(tokens: readonly MentionToken[], pivot: number, delta: number): MentionToken[] {
  return tokens.map((token) =>
    token.start >= pivot ? { ...token, start: token.start + delta, end: token.end + delta } : token,
  );
}

/** Inserts an atomic `@rel/path ` mention replacing `trigger`, returning updated text, caret, and tracked tokens. */
export function insertFileMention(
  text: string,
  trigger: Pick<ComposerTrigger, "start" | "end">,
  relPath: string,
  prevTokens: readonly MentionToken[],
): { text: string; cursor: number; tokens: MentionToken[] } {
  if (!isSafeProjectRelativePath(relPath)) {
    return { text, cursor: trigger.end, tokens: [...prevTokens] };
  }
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const mentionText = `@${relPath}`;
  const needsSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = needsSpace ? `${mentionText} ` : mentionText;
  const nextText = `${before}${inserted}${after}`;
  const delta = inserted.length - (trigger.end - trigger.start);

  const retained = prevTokens
    .filter((token) => token.end <= trigger.start || token.start >= trigger.end)
    .map((token) => ({
      ...token,
      atomicSpace: false,
      ...(token.start >= trigger.end ? { start: token.start + delta, end: token.end + delta } : {}),
    }));

  const created: MentionToken = {
    path: relPath,
    start: trigger.start,
    end: trigger.start + mentionText.length,
    atomicSpace: needsSpace,
  };

  const tokens = [...retained, created].sort((a, b) => a.start - b.start);
  const cursor = trigger.start + inserted.length;
  return { text: nextText, cursor, tokens };
}

/** Replaces the active `@query` with `@dirPath/` to browse inside a directory without closing the menu. */
export function insertDirectoryPrefix(
  text: string,
  trigger: Pick<ComposerTrigger, "start" | "end">,
  dirPath: string,
  prevTokens: readonly MentionToken[],
): { text: string; cursor: number; tokens: MentionToken[] } {
  if (!isSafeProjectRelativePath(dirPath)) {
    return { text, cursor: trigger.end, tokens: [...prevTokens] };
  }
  const inserted = `@${dirPath}/`;
  const nextText = `${text.slice(0, trigger.start)}${inserted}${text.slice(trigger.end)}`;
  const delta = inserted.length - (trigger.end - trigger.start);
  const tokens = shiftTokensAfter(
    prevTokens.filter((token) => token.end <= trigger.start || token.start >= trigger.end),
    trigger.end,
    delta,
  );
  return { text: nextText, cursor: trigger.start + inserted.length, tokens };
}

/** Navigates one directory level up from `currentDir` (e.g. `@src/ui/` -> `@src/`, `@src/` -> `@`),
 * shifting any subsequent tracked `MentionToken` offsets cleanly. */
export function navigateParentDirectoryPrefix(
  text: string,
  trigger: Pick<ComposerTrigger, "start" | "end">,
  currentDir: string,
  prevTokens: readonly MentionToken[],
): { text: string; cursor: number; tokens: MentionToken[]; parentDir: string } {
  if (!currentDir) {
    return { text, cursor: trigger.end, tokens: [...prevTokens], parentDir: "" };
  }
  const slash = currentDir.lastIndexOf("/");
  const parentDir = slash >= 0 ? currentDir.slice(0, slash) : "";
  const inserted = parentDir ? `@${parentDir}/` : "@";
  const nextText = `${text.slice(0, trigger.start)}${inserted}${text.slice(trigger.end)}`;
  const delta = inserted.length - (trigger.end - trigger.start);
  const tokens = shiftTokensAfter(
    prevTokens.filter((token) => token.end <= trigger.start || token.start >= trigger.end),
    trigger.end,
    delta,
  ).filter((token) => nextText.slice(token.start, token.end) === `@${token.path}`);
  return { text: nextText, cursor: trigger.start + inserted.length, tokens, parentDir };
}

/** Removes the `/command` trigger from the draft when a local slash command is executed. */
export function clearCommandTrigger(
  text: string,
  trigger: Pick<ComposerTrigger, "start" | "end">,
  prevTokens: readonly MentionToken[],
): { text: string; cursor: number; tokens: MentionToken[] } {
  const before = text.slice(0, trigger.start).replace(/[ \t]+$/, "");
  let after = text.slice(trigger.end);
  if (before === "") after = after.replace(/^[ \t]+/, "");
  const nextText = `${before}${after}`;
  const removedRight = text.slice(trigger.end).length - after.length;
  const delta = nextText.length - text.length;
  const tokens = shiftTokensAfter(
    prevTokens.filter((token) => token.start >= trigger.end + removedRight),
    trigger.end + removedRight,
    delta,
  ).filter((token) => nextText.slice(token.start, token.end) === `@${token.path}`);
  return { text: nextText, cursor: before.length, tokens };
}

function isSurrogatePairAt(text: string, index: number): boolean {
  if (index < 0 || index + 1 >= text.length) return false;
  const hi = text.charCodeAt(index);
  const lo = text.charCodeAt(index + 1);
  return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
}

/** Computes the minimal changed span `[prefix, prevChangeEnd)` -> `[prefix, nextChangeEnd)` between
 * `prevText` and `nextText`, respecting UTF-16 surrogate pairs and using `prevCursor` when given to
 * disambiguate duplicate-character insertions/deletions. */
function computeEditSpan(
  prevText: string,
  nextText: string,
  prevCursor?: number | null,
): { prefix: number; prevChangeEnd: number; nextChangeEnd: number; delta: number } {
  const delta = nextText.length - prevText.length;

  if (typeof prevCursor === "number" && Number.isFinite(prevCursor)) {
    const caret = Math.max(0, Math.min(prevCursor, prevText.length));
    if (delta > 0) {
      if (
        prevText.slice(0, caret) === nextText.slice(0, caret) &&
        prevText.slice(caret) === nextText.slice(caret + delta)
      ) {
        return { prefix: caret, prevChangeEnd: caret, nextChangeEnd: caret + delta, delta };
      }
    } else if (delta < 0) {
      // Backspace at caret: deleted span is `[caret + delta, caret)`.
      const bsStart = caret + delta;
      if (
        bsStart >= 0 &&
        prevText.slice(0, bsStart) === nextText.slice(0, bsStart) &&
        prevText.slice(caret) === nextText.slice(bsStart)
      ) {
        return { prefix: bsStart, prevChangeEnd: caret, nextChangeEnd: bsStart, delta };
      }
      // Forward Delete at caret: deleted span is `[caret, caret - delta)`.
      const delEnd = caret - delta;
      if (
        delEnd <= prevText.length &&
        prevText.slice(0, caret) === nextText.slice(0, caret) &&
        prevText.slice(delEnd) === nextText.slice(caret)
      ) {
        return { prefix: caret, prevChangeEnd: delEnd, nextChangeEnd: caret, delta };
      }
    }
  }

  let prefix = 0;
  const minLen = Math.min(prevText.length, nextText.length);
  while (prefix < minLen && prevText[prefix] === nextText[prefix]) prefix++;
  // Never split a UTF-16 surrogate pair at the prefix boundary.
  if (prefix > 0 && (isSurrogatePairAt(prevText, prefix - 1) || isSurrogatePairAt(nextText, prefix - 1))) {
    prefix--;
  }

  let suffix = 0;
  while (
    suffix < prevText.length - prefix &&
    suffix < nextText.length - prefix &&
    prevText[prevText.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) {
    suffix++;
  }
  // Never split a UTF-16 surrogate pair at the suffix boundary.
  if (
    suffix > 0 &&
    (isSurrogatePairAt(prevText, prevText.length - suffix - 1) ||
      isSurrogatePairAt(nextText, nextText.length - suffix - 1))
  ) {
    suffix--;
  }

  return {
    prefix,
    prevChangeEnd: prevText.length - suffix,
    nextChangeEnd: nextText.length - suffix,
    delta,
  };
}

/** Infers the post-edit UTF-16 cursor index from `(prevText, nextText, prevCursor)`. */
export function inferCursorAfterEdit(prevText: string, nextText: string, prevCursor?: number | null): number {
  return computeEditSpan(prevText, nextText, prevCursor).nextChangeEnd;
}

/** Reconciles an input text edit against tracked atomic `@rel/path` tokens.
 * - A single-character (or single non-BMP surrogate-pair) Backspace at the end (or inside) of a tracked `@rel/path` token,
 *   or on its auto-inserted trailing space, collapses the entire `@rel/path` reference in one keystroke.
 * - Uses `prevCursor` when provided to disambiguate duplicate-character prefix insertions/deletions.
 * - Never collapses during active IME composition (`composing: true`). */
export function reconcileMentionEdit(
  prevText: string,
  nextText: string,
  prevTokens: readonly MentionToken[],
  options?: { composing?: boolean; prevCursor?: number | null },
): { text: string; tokens: MentionToken[]; cursor?: number; collapsed?: boolean } {
  if (prevTokens.length === 0) return { text: nextText, tokens: [] };
  if (prevText === nextText) return { text: nextText, tokens: [...prevTokens] };

  const { prefix, prevChangeEnd, nextChangeEnd, delta } = computeEditSpan(prevText, nextText, options?.prevCursor);

  // Single-character (or single 2-unit surrogate pair) deletion (e.g. Backspace): check if it hit a tracked atomic mention token.
  const isSingleDelete =
    !options?.composing &&
    nextChangeEnd === prefix &&
    (delta === -1 || (delta === -2 && isSurrogatePairAt(prevText, prefix)));
  if (isSingleDelete) {
    const deletedAt = prefix;
    const hit = prevTokens.find((token) =>
      // Deleted a character inside or at the end of `@rel/path`
      (deletedAt >= token.start && deletedAt < token.end) ||
      // Deleted the auto-inserted trailing space immediately after `@rel/path`
      (token.atomicSpace === true && deletedAt === token.end && prevText[token.end] === " "),
    );
    if (hit) {
      const removeEnd = hit.atomicSpace && prevText[hit.end] === " " ? hit.end + 1 : hit.end;
      const collapsedText = `${prevText.slice(0, hit.start)}${prevText.slice(removeEnd)}`;
      const shift = -(removeEnd - hit.start);
      const tokens = prevTokens
        .filter((t) => t !== hit)
        .map((t) => ({
          ...t,
          atomicSpace: false,
          ...(t.start >= removeEnd ? { start: t.start + shift, end: t.end + shift } : {}),
        }))
        .filter((t) => collapsedText.slice(t.start, t.end) === `@${t.path}`);
      return { text: collapsedText, tokens, cursor: hit.start, collapsed: true };
    }
  }

  // General edit: shift unaffected tokens and drop tokens that were modified or overwritten.
  const tokens: MentionToken[] = [];
  for (const token of prevTokens) {
    if (token.end <= prefix) {
      // If text was typed right after this token's space, clear atomicSpace so future edits behave naturally.
      const keepAtomic = token.atomicSpace && prefix > token.end + 1;
      tokens.push({ ...token, atomicSpace: keepAtomic ? true : false });
    } else if (token.start >= prevChangeEnd) {
      const shifted = { ...token, start: token.start + delta, end: token.end + delta, atomicSpace: false };
      if (nextText.slice(shifted.start, shifted.end) === `@${shifted.path}`) tokens.push(shifted);
    }
    // Otherwise the edit overlapped the token itself -> drop tracking for it.
  }

  return { text: nextText, tokens };
}

/** Removes a specific tracked mention token (e.g., when clicking `×` on its chip). */
export function removeMentionToken(
  text: string,
  prevTokens: readonly MentionToken[],
  target: Pick<MentionToken, "start" | "end" | "path">,
): { text: string; tokens: MentionToken[]; cursor: number } {
  const token = prevTokens.find((t) => t.start === target.start && t.end === target.end && t.path === target.path);
  if (!token) return { text, tokens: [...prevTokens], cursor: text.length };
  let removeStart = token.start;
  let removeEnd = token.end;
  if (text[removeEnd] === " ") removeEnd += 1;
  else if (removeStart > 0 && text[removeStart - 1] === " ") removeStart -= 1;
  const nextText = `${text.slice(0, removeStart)}${text.slice(removeEnd)}`;
  const shift = -(removeEnd - removeStart);
  const tokens = prevTokens
    .filter((t) => t !== token)
    .map((t) => ({
      ...t,
      atomicSpace: false,
      ...(t.start >= removeEnd ? { start: t.start + shift, end: t.end + shift } : {}),
    }))
    .filter((t) => nextText.slice(t.start, t.end) === `@${t.path}`);
  return { text: nextText, tokens, cursor: removeStart };
}

// ---- Device-local recent files storage ----

export const RECENT_FILES_KEY = "bosun.composer.recentFiles.v1";
export const RECENT_FILES_MAX_PER_SCOPE = 10;
export const RECENT_FILES_MAX_SCOPES = 40;

function emptyRecentFilesMap(): Record<string, string[]> {
  return Object.create(null) as Record<string, string[]>;
}

export function parseRecentFilesMap(
  raw: string | null | undefined,
  maxPerScope = RECENT_FILES_MAX_PER_SCOPE,
  maxScopes = RECENT_FILES_MAX_SCOPES,
): Record<string, string[]> {
  const out = emptyRecentFilesMap();
  if (!raw) return out;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    let scopeCount = 0;
    for (const [scope, value] of Object.entries(parsed)) {
      if (scopeCount >= maxScopes) break;
      if (!scope || scope === "__proto__" || !Array.isArray(value)) continue;
      const seen = new Set<string>();
      const safe: string[] = [];
      for (const item of value) {
        if (typeof item !== "string" || !isSafeProjectRelativePath(item) || seen.has(item)) continue;
        seen.add(item);
        safe.push(item);
        if (safe.length >= maxPerScope) break;
      }
      if (safe.length) {
        out[scope] = safe;
        scopeCount++;
      }
    }
    return out;
  } catch {
    return emptyRecentFilesMap();
  }
}

export function recordRecentFileInMap(
  current: Record<string, string[]>,
  scopeKey: string,
  relPath: string,
  maxPerScope = RECENT_FILES_MAX_PER_SCOPE,
  maxScopes = RECENT_FILES_MAX_SCOPES,
): Record<string, string[]> {
  if (!scopeKey || scopeKey === "__proto__" || !isSafeProjectRelativePath(relPath)) return current;
  const prev = Object.prototype.hasOwnProperty.call(current, scopeKey) && Array.isArray(current[scopeKey])
    ? current[scopeKey]!
    : [];
  const nextList = [relPath, ...prev.filter((p) => p !== relPath)].slice(0, maxPerScope);
  const out = emptyRecentFilesMap();
  out[scopeKey] = nextList;
  let count = 1;
  for (const [key, list] of Object.entries(current)) {
    if (count >= maxScopes) break;
    if (key === scopeKey || !key || key === "__proto__" || !Array.isArray(list) || !list.length) continue;
    const seen = new Set<string>();
    const safe: string[] = [];
    for (const item of list) {
      if (typeof item !== "string" || !isSafeProjectRelativePath(item) || seen.has(item)) continue;
      seen.add(item);
      safe.push(item);
      if (safe.length >= maxPerScope) break;
    }
    if (safe.length) {
      out[key] = safe;
      count++;
    }
  }
  return out;
}

// ---- P4 honest error classification ----

export function fileListErrorMessage(
  error: unknown,
  context: { machineName: string; machineOnline: boolean; connection: ConnectionState; /** What the files are for. */ verb?: string },
): { message: string; retryable: boolean } {
  const code = typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : "";
  const host = context.machineName || "目标机器";
  const verb = context.verb ?? "引用";
  if (code === "offline" || context.connection !== "connected") {
    return { message: `当前离线，恢复连接后可${verb}文件`, retryable: true };
  }
  if (!context.machineOnline) {
    return { message: `${host} 离线，上线后可${verb}文件`, retryable: true };
  }
  if (code === "denied" || code === "not_client") {
    return { message: "没有权限读取该项目的文件列表", retryable: true };
  }
  if (code === "not_found") {
    return { message: "当前线程没有已登记的项目目录", retryable: false };
  }
  if (code === "busy" || code === "mailbox_full") {
    return { message: "正在处理其他文件读取，请稍后重试", retryable: true };
  }
  if (code === "expired") {
    return { message: `等待 ${host} 返回文件列表超时`, retryable: true };
  }
  return { message: "无法读取文件列表，请重试", retryable: true };
}

// ---- Menu keyboard navigation & Enter behavior ----

export function firstEnabledIndex(items: readonly { disabled?: boolean }[]): number {
  return items.findIndex((item) => !item.disabled);
}

export function nextEnabledIndex(items: readonly { disabled?: boolean }[], current: number, delta: 1 | -1): number {
  const len = items.length;
  if (len === 0) return -1;
  const start = current >= 0 && current < len ? current : (delta === 1 ? -1 : len);
  for (let step = 1; step <= len; step++) {
    const idx = (start + delta * step + len * 2) % len;
    if (!items[idx]?.disabled) return idx;
  }
  return -1;
}

export type MenuEnterAction = "accept" | "block" | "submit";

/** Decides what pressing Enter does given current menu + IME state:
 * - During active IME composition: `"block"` (never accept or submit).
 * - When menu is closed: `"submit"` (normal message send).
 * - When menu is open with a selectable item: `"accept"` (selects item, NEVER sends).
 * - When `/` has no matching local command: `"submit"` (unknown `/code-review` passes through).
 * - When `@` is open with loading/empty/error or `/` shows only disabled `/stop`: `"block"`. */
export function decideMenuEnter(state: {
  open: boolean;
  kind: TriggerKind | null;
  selectableCount: number;
  visibleCount: number;
  composing: boolean;
}): MenuEnterAction {
  if (state.composing) return "block";
  if (!state.open) return "submit";
  if (state.selectableCount > 0) return "accept";
  if (state.kind === "command" && state.visibleCount === 0) return "submit";
  return "block";
}
