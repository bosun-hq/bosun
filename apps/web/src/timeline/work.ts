import type { NoticeItem, ReasoningItem, TimelineItem, ToolRunItem, ToolStep, UnifiedFileDiff } from "@bosun/client-core";
import type { ToolDisplayPreference } from "../state/preferences.tsx";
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
  /** A picture that the agent drew. */
  | { kind: "drawing"; id: string; step: ToolStep; turn: boolean }
  /** The end of a turn that changed several files. */
  | { kind: "rollup"; id: string; files: ChangedFile[] }
  | WarningsRow;

/** Warnings of the agent itself that follow each other. A text that repeats is one line. */
export type WarningsRow = { kind: "warnings"; id: string; config: boolean; lines: { text: string; count: number }[] };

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
  ...(step.attachments ? { attachments: step.attachments } : {}),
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

/**
 * Leaves out the commands and tools that the settings hide: those that went well, or all of them. File changes, approvals,
 * questions, tasks and errors always stay.
 */
export function filterToolSteps(items: readonly TimelineItem[], show: ToolDisplayPreference): readonly TimelineItem[] {
  if (show === "all") return items;
  return items.flatMap((item): TimelineItem[] => {
    if (item.kind !== "tool_run") return [item];
    const steps = item.steps.filter(step => step.diff || step.generatedImage || (show === "failures" && step.status !== "ok"));
    return steps.length === item.steps.length ? [item] : steps.length ? [{ ...item, steps }] : [];
  });
}

/** Whether a message starts a turn. One that was sent into a running turn does not. */
const startsTurn = (item: TimelineItem) => item.kind === "user" && !item.steer;

/** The codes of what an agent warns about on its own. The person has nothing to do about these. */
const OWN_WARNINGS = new Set(["configWarning", "deprecationNotice", "warning", "guardianWarning"]);
const isOwnWarning = (item: TimelineItem): item is NoticeItem =>
  item.kind === "notice" && item.tone === "warning" && !!item.code && OWN_WARNINGS.has(item.code);

function addWarning(rows: TimelineRow[], item: NoticeItem): void {
  let row = rows.at(-1);
  if (row?.kind !== "warnings") rows.push(row = { kind: "warnings", id: `warnings:${item.id}`, config: true, lines: [] });
  if (item.code !== "configWarning") row.config = false;
  const text = [item.title, item.body].filter(Boolean).join(" · ");
  const line = row.lines.find(entry => entry.text === text);
  if (line) line.count++;
  else row.lines.push({ text, count: 1 });
}

/**
 * One word about a stop. While the run winds down it says that it was asked to stop; after that only that it was stopped, on
 * the answer that broke off if there is one.
 */
export function settleStops(items: readonly TimelineItem[], working: boolean): readonly TimelineItem[] {
  const isStop = (item: TimelineItem) => item.kind === "notice" && item.code === "interrupt_requested";
  if (!items.some(isStop)) return items;
  const lastTurn = working ? items.findLastIndex(startsTurn) : items.length;
  const out: TimelineItem[] = [];
  let turn: TimelineItem[] = [];
  const close = (running: boolean) => {
    const last = turn.findLastIndex(isStop);
    const cut = turn.some(item => item.kind === "assistant" && item.interrupted);
    turn.forEach((item, index) => {
      if (!isStop(item) || (running && index === last)) out.push(item);
      else if (index === last && !cut) out.push({ ...item, title: "已停止生成" } as NoticeItem);
    });
    turn = [];
  };
  items.forEach((item, index) => {
    if (startsTurn(item) && index) close(false);
    turn.push(item);
  });
  close(working && lastTurn >= 0);
  return out;
}

/** Whether the last turn took a stop. The run ends a moment later. */
export function stopTaken(items: readonly TimelineItem[]): boolean {
  return items.slice(Math.max(0, items.findLastIndex(startsTurn)))
    .some(item => item.kind === "notice" && item.code === "interrupt_requested");
}

/**
 * Puts the note about a switch of agents above the turn that the new agent answered first. The machine writes it when that
 * turn is over, because only then it knows that the new agent has the conversation.
 */
export function switchesInPlace(items: readonly TimelineItem[]): readonly TimelineItem[] {
  const isSwitch = (item: TimelineItem) => item.kind === "notice" && item.code === "runtime_handoff";
  if (!items.some(isSwitch)) return items;
  const out: TimelineItem[] = [];
  for (const item of items) {
    const turn = isSwitch(item) ? out.findLastIndex(startsTurn) : -1;
    if (turn < 0) out.push(item);
    else out.splice(turn, 0, item);
  }
  return out;
}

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
      const drawing = item.steps.find(step => step.generatedImage);
      if (drawing) {
        closeRun();
        closeChanges();
        inTurn = index > lastTurn;
        rows.push({ kind: "drawing", id: item.id, step: drawing, turn: inTurn });
        return;
      }
      const edits = item.steps.flatMap(step => step.diff
        ? [{ id: step.id, path: step.diff.path, kind: step.diff.kind, status: step.status, diff: step.diff }]
        : []);
      const calls = item.steps.filter(step => !step.diff).map((step): ToolCall =>
        ({ ...callOf(step), ...(item.steps.length === 1 ? { startedAt: item.ts } : {}) }));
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
    if (isOwnWarning(item)) addWarning(rows, item);
    else rows.push(item);
  });
  closeRun();
  closeChanges();
  closeTurn(working);

  // What follows the calls, such as a message, says that the agent went on from them.
  const trailing = rows.at(-1);
  if (trailing?.kind === "calls" && trailing.turn) trailing.trailing = true;
  return rows;
}

/** Whether the turn that goes on has shown work or words above its last row, so that a thought there is not its first. */
export function wentOn(rows: readonly TimelineRow[]): boolean {
  const turn = rows.slice(rows.findLastIndex(row => row.kind === "user" && !row.steer) + 1);
  const last = turn.at(-1);
  // A thought or a run of calls that ends the turn is where the agent thinks now.
  const above = last?.kind === "thought" || last?.kind === "calls" ? turn.slice(0, -1) : turn;
  return above.some(row => row.kind === "assistant" || row.kind === "thought" || row.kind === "calls" || row.kind === "files" || row.kind === "drawing");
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
