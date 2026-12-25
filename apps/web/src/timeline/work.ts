import type { ReasoningItem, TimelineItem, ToolRunItem, ToolStep, UnifiedFileDiff } from "@bosun/client-core";
import type { ToolCall } from "./tool-run.ts";

/** One thought of the runtime. Several without anything between them are one row. */
export type ThoughtPart = { id: string; text: string; ms: number; streaming: boolean; startedAt: number };

export type FileChange = {
  id: string;
  path: string;
  kind: UnifiedFileDiff["kind"];
  status: ToolStep["status"];
  diff: UnifiedFileDiff;
};

/** What one turn did to a file, with its edits in order. */
export type ChangedFile = { path: string; added: number; removed: number; /** A diff in it is cut, so the counts are not the whole. */ partial: boolean; changes: FileChange[] };

export type WorkRow =
  /** Commands, tools and the thoughts between them. */
  | { kind: "calls"; id: string; calls: ToolCall[]; /** The turn it belongs to still works. */ turn: boolean; /** The agent works in it now. */ trailing: boolean }
  | { kind: "thought"; id: string; parts: ThoughtPart[] }
  | { kind: "files"; id: string; files: FileChange[]; turn: boolean }
  /** The end of a turn that changed several files. */
  | { kind: "rollup"; id: string; files: ChangedFile[] };

export type TimelineRow = Exclude<TimelineItem, ReasoningItem | ToolRunItem> | WorkRow;

const callOf = (step: ToolStep): ToolCall => ({
  // A step without words of its own is named by its title.
  ...(step.call ?? {
    kind: step.kind === "shell" ? "shell" : step.kind,
    summary: step.title,
    ...(step.code ? { description: step.title } : {}),
  }),
  id: step.id,
  status: step.status,
  duration: step.duration,
  ...(step.code ? { code: step.code } : {}),
  ...(step.exitCode === undefined ? {} : { exitCode: step.exitCode }),
  ...(step.output ? { output: step.output } : {}),
  ...(step.outputTruncated ? { outputTruncated: true } : {}),
});

function rollupOf(changes: readonly FileChange[]): ChangedFile[] {
  const byPath = new Map<string, ChangedFile>();
  for (const change of changes) {
    if (change.status !== "ok") continue;
    const file = byPath.get(change.path) ?? { path: change.path, added: 0, removed: 0, partial: false, changes: [] };
    byPath.set(change.path, file);
    file.changes.push(change);
    if (change.diff.truncated) file.partial = true;
    else {
      file.added += change.diff.added;
      file.removed += change.diff.removed;
    }
  }
  return [...byPath.values()];
}

/** Whether a message starts a turn. One that was sent into a running turn does not. */
const startsTurn = (item: TimelineItem) => item.kind === "user" && !item.steer;

/**
 * The rows of a thread. Commands, tools and thoughts that follow each other are one row, and so are file changes. A row has
 * the ID of the first thing in it, so it stays the same row while it grows. `working` is whether the thread has a turn that
 * runs: what says "running" anywhere else never said how it ended.
 */
export function timelineRows(items: readonly TimelineItem[], working: boolean): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const lastTurn = working ? items.findLastIndex(startsTurn) : items.length;
  let run: (ToolCall | ThoughtPart)[] = [];
  let changes: FileChange[] = [];
  let changedInTurn: FileChange[] = [];
  let inTurn = false;

  const closeRun = () => {
    if (!run.length) return;
    const parts = run;
    run = [];
    // Thoughts with nothing between them are one.
    const calls: ToolCall[] = [];
    for (const part of parts) {
      if ("status" in part) calls.push(part);
      else {
        const last = calls.at(-1);
        if (last?.thought) last.thought.push(part);
        else calls.push({ id: part.id, kind: "other", status: "ok", summary: "思考过程", duration: "", thought: [part] });
      }
    }
    const [first] = calls;
    if (calls.length === 1 && first!.thought) rows.push({ kind: "thought", id: first!.id, parts: first!.thought });
    else rows.push({ kind: "calls", id: first!.id, calls, turn: inTurn, trailing: false });
  };
  const closeChanges = () => {
    if (changes.length) rows.push({ kind: "files", id: changes[0]!.id, files: changes, turn: inTurn });
    changes = [];
  };
  const closeTurn = (open: boolean) => {
    if (!open) {
      const files = rollupOf(changedInTurn);
      // One file already has its own card.
      if (files.length > 1) rows.push({ kind: "rollup", id: `rollup:${changedInTurn[0]!.id}`, files });
    }
    changedInTurn = [];
  };

  items.forEach((item, index) => {
    if (item.kind === "reasoning") {
      const streaming = !!item.streaming && index > lastTurn;
      // Thinking without a text or a duration has nothing to show.
      if (!item.text.trim() && !item.durationMs && !streaming) return;
      closeChanges();
      inTurn = index > lastTurn;
      run.push({ id: item.id, text: item.text, ms: item.durationMs, streaming, startedAt: item.ts });
      return;
    }
    if (item.kind === "tool_run") {
      const edits = item.steps.flatMap(step => step.diff
        ? [{ id: step.id, path: step.diff.path, kind: step.diff.kind, status: step.status, diff: step.diff }]
        : []);
      const calls = item.steps.filter(step => !step.diff).map(callOf);
      if (calls.length) {
        closeChanges();
        inTurn = index > lastTurn;
        run.push(...calls);
      }
      if (edits.length) {
        closeRun();
        inTurn = index > lastTurn;
        changes.push(...edits);
        changedInTurn.push(...edits);
      }
      return;
    }
    closeRun();
    closeChanges();
    if (item.kind === "user") closeTurn(false);
    rows.push(item);
  });
  closeRun();
  closeChanges();
  closeTurn(working);

  const trailing = rows.findLast(row => row.kind === "calls");
  if (trailing?.kind === "calls" && trailing.turn) trailing.trailing = true;
  return rows;
}

/** The answers that end a turn. What an agent writes between its commands belongs to the turn and has no footer of its own. */
export function turnAnswers(items: readonly TimelineItem[]): { owners: ReadonlySet<string>; tail: string | undefined } {
  const owners = new Set<string>();
  let last: { id: string; run: string | undefined } | undefined;
  for (const item of items) {
    if (startsTurn(item)) {
      if (last) owners.add(last.id);
      last = undefined;
    } else if (item.kind === "assistant") {
      if (last?.run !== undefined && item.run !== undefined && last.run !== item.run) owners.add(last.id);
      last = { id: item.id, run: item.run ?? last?.run };
    }
  }
  if (last) owners.add(last.id);
  return { owners, tail: last?.id };
}
