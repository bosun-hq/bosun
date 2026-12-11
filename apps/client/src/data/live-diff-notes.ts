import { ProtocolError, sourceHash, type RecordBody } from "@bosun/protocol";
import { parsePatch } from "diff";
import { isRecordedFilePath } from "./diff-row-target";
import { applyDiffTokens, diffSnapshot, lineKey, reviewLine, type ReviewedLine } from "./diffs";
import type { DiffLine, TokenizedDiff } from "./types";
import { recordTraits } from "./runtime-registry";

/** The line the review panel shows over a snippet: its line numbers count the excerpt, not the file. */
export const SNIPPET_HEADER = "片段内行号";

export type ReviewableChange = {
  index: number;
  hash: string;
  timestamp: number;
  run: string | undefined;
  snippet: boolean;
  /** The signed patch text as recorded (a reference to the record's own string), for 复制 diff. */
  patch: string;
  diff: TokenizedDiff & { file: string };
};
export type LiveDiffSource = Pick<ReviewableChange, "index" | "hash" | "timestamp" | "run"> & {
  thread: string;
  item: string;
  parent?: { thread: string; attempt: DiffAttempt };
};
export type DiffNote = { lines: readonly ReviewedLine[]; text: string };
export type DiffAttempt = { item: string; task: string; attempt: string; thread: string; machine: string };
export type LiveDiffReply = { source: LiveDiffSource; recipient: DiffAttempt | null; notes: readonly DiffNote[] };

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Claude's marker-only hunks describe snippets without a file position. Number each side of
 * the displayed excerpt so repeated edits in a MultiEdit remain separately selectable. */
function numberSnippets(patch: string, path: string): string {
  // Claude writes the path verbatim, including tabs that a unified-diff parser treats
  // as header separators. Compare the raw header against the authenticated change path.
  const header = [`--- a/${path}\n+++ b/${path}\n`, `--- /dev/null\n+++ b/${path}\n`]
    .find(prefix => patch.startsWith(prefix));
  const excerpt = header ? patch.slice(header.length) : patch;
  if (!excerpt.startsWith("@@\n") || /^@@ -/m.test(excerpt)) return "";
  let oldLine = 1;
  let newLine = 1;
  return excerpt.replace(/^@@\n((?:[-+ ][^\n]*(?:\n|$))*)/gm, (_, rows: string) => {
    let oldCount = 0;
    let newCount = 0;
    for (const line of rows.split("\n")) {
      if (line.startsWith("-") || line.startsWith(" ")) oldCount++;
      if (line.startsWith("+") || line.startsWith(" ")) newCount++;
    }
    const header = `@@ -${oldCount ? oldLine : oldLine - 1},${oldCount} +${newCount ? newLine : newLine - 1},${newCount} @@`;
    oldLine += oldCount;
    newLine += newCount;
    return `${header}\n${rows}`;
  });
}

function diffLines(patch: string, path: string, movedTo: unknown): DiffLine[] {
  try {
    const files = parsePatch(patch);
    const file = files[0];
    if (files.length !== 1 || !file || file.isBinary) return [];
    const { oldFileName: old, newFileName: next } = file;
    if (old && old !== "/dev/null" && old !== path && old !== `a/${path}`) return [];
    const newPath = typeof movedTo === "string" ? movedTo : path;
    if (next && next !== "/dev/null" && next !== newPath && next !== `b/${newPath}`) return [];

    const rows: DiffLine[] = [];
    let oldEnd = 0;
    let newEnd = 0;
    for (const hunk of file.hunks) {
      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      // Overlapping hunks cannot be addressed unambiguously by side and line.
      if (!Number.isSafeInteger(oldLine + hunk.oldLines) || !Number.isSafeInteger(newLine + hunk.newLines) ||
          oldLine < oldEnd || newLine < newEnd || (hunk.oldLines && oldLine < 1) || (hunk.newLines && newLine < 1)) return [];
      for (const raw of hunk.lines) {
        const text = raw.slice(1);
        if (raw.startsWith("+")) rows.push({ type: "add", newLine: newLine++, text });
        else if (raw.startsWith("-")) rows.push({ type: "del", oldLine: oldLine++, text });
        else if (raw.startsWith(" ") || raw === "") rows.push({ type: "context", oldLine: oldLine++, newLine: newLine++, text });
      }
      oldEnd = oldLine;
      newEnd = newLine;
    }
    return rows;
  } catch {
    return [];
  }
}

export function truncatedChangeField(record: RecordBody, index: number, ...names: string[]): boolean {
  const { fields } = object(record.data.truncated);
  return Array.isArray(fields) && names.some(name => fields.includes(`changes.${index}.${name}`));
}

/** A native Codex Add always contains file text. Older bare records used the unmarked format. */
function bareAddition(kind: unknown, diff: string, nativeAdd: boolean): DiffLine[] | undefined {
  if (kind !== "add" || (!nativeAdd && /^@@/m.test(diff))) return;
  const rows = diff.split(/\r?\n/);
  if (rows.at(-1) === "") rows.pop();
  return rows.map((text, index): DiffLine => ({ type: "add", newLine: index + 1, text }));
}

export function reviewableChange(record: RecordBody, index: number, withStyles = true): ReviewableChange | undefined {
  if (record.kind !== "file_change" || record.status !== "completed" || !Array.isArray(record.data.changes)) return;
  const change = object(record.data.changes[index]);
  const { diff, diffTruncated, path, movePath, target, tokens } = change;
  if (diffTruncated || typeof diff !== "string" || typeof path !== "string" || !path ||
      truncatedChangeField(record, index, "diff", "kind", "path", "movePath", "target")) return;
  const kind = typeof change.kind === "string" ? change.kind : object(change.kind).type;
  const nativeAdd = !!recordTraits(record.native?.provider).addDiffIsContent && kind === "add";
  if (nativeAdd && (!isRecordedFilePath(path) || movePath != null || target != null || diff.includes("\0"))) return;
  const bare = bareAddition(kind, diff, nativeAdd);
  const snippet = !bare && /^@@$/m.test(diff);
  const lines = bare ?? diffLines(snippet ? numberSnippets(diff, path) : diff, path, movePath);
  if (!lines.length) return;
  if (withStyles && !snippet && !bare) applyDiffTokens(lines, diff, tokens);
  const movedTo = typeof movePath === "string" && movePath !== path ? movePath : null;
  const file = movedTo ? `${path} → ${movedTo}` : path;
  const hash = sourceHash(JSON.stringify([path, movedTo, diff]));
  return { index, hash, timestamp: record.ts, run: record.run, snippet, patch: diff,
    diff: { file, lines, ...(snippet && { header: SNIPPET_HEADER, snippet: true as const }) } };
}

export function reviewableChanges(record: RecordBody): ReviewableChange[] {
  if (!Array.isArray(record.data.changes)) return [];
  return record.data.changes.flatMap((_, index) => reviewableChange(record, index) ?? []);
}

export function matchesDiffSource(change: ReviewableChange, source: LiveDiffSource): boolean {
  return change.index === source.index && change.hash === source.hash && change.timestamp === source.timestamp && change.run === source.run;
}

export function currentDiffAttempt(record: RecordBody | undefined): DiffAttempt | undefined {
  if (record?.kind !== "task") return;
  const { task, attempt, childThread, state, target } = record.data;
  const { machine } = object(target);
  if (typeof task !== "string" || !task || typeof attempt !== "string" || !attempt.startsWith(`${task}.`) ||
      attempt.length <= task.length + 1 || typeof childThread !== "string" || !childThread ||
      typeof machine !== "string" || !machine ||
      !["running", "waiting_approval", "waiting_input", "paused", "done"].some(allowed => allowed === state)) return;
  return { item: record.item, task, attempt, thread: childThread, machine };
}

export function sameDiffAttempt(a: DiffAttempt, b: DiffAttempt | undefined): boolean {
  return !!b && a.item === b.item && a.task === b.task && a.attempt === b.attempt && a.thread === b.thread && a.machine === b.machine;
}

export function matchesDiffParent(header: RecordBody | undefined, thread: string, target: DiffAttempt): boolean {
  const parent = object(header?.data.parent);
  return header?.kind === "thread" && header.status === "completed" &&
    parent.thread === thread && parent.task === target.task && parent.attempt === target.attempt;
}

export function diffReplyText(record: RecordBody | undefined, source: LiveDiffSource, notes: readonly DiffNote[]): string {
  const change = record?.item === source.item ? reviewableChange(record, source.index, false) : undefined;
  if (!change || !matchesDiffSource(change, source)) {
    throw new ProtocolError("stale_diff", "The source diff changed");
  }
  const available = new Map<string, ReviewedLine>();
  for (const row of change.diff.lines) {
    for (const side of ["old", "new"] as const) {
      const line = reviewLine(row, side);
      if (line) available.set(lineKey(line), line);
    }
  }
  if (!notes.length) throw new ProtocolError("invalid", "Missing diff notes");
  return notes.map(({ lines, text }) => {
    const keys = new Set<string>();
    for (const line of lines) {
      const key = lineKey(line);
      const original = available.get(key);
      if (!original || keys.has(key) || original.text !== line.text || original.type !== line.type) {
        throw new ProtocolError("stale_diff", "The selected diff lines changed");
      }
      keys.add(key);
    }
    if (!keys.size) throw new ProtocolError("invalid", "Missing diff selection");
    const path = change.snippet ? `${change.diff.file}\nLine numbers are relative to the diff excerpt.` : change.diff.file;
    return diffSnapshot(path, lines, text).split("\n").map(line => `> ${line}`).join("\n");
  }).join("\n>\n");
}
