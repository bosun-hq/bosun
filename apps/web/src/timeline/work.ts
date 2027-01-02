import type { NoticeItem, ReasoningItem, TimelineItem, ToolRunItem, ToolStep, UnifiedFileDiff } from "@bosun/client-core";
import { itemOfStep } from "@bosun/client-core";
import type { ToolDisplayPreference } from "../state/preferences.tsx";
import { callState, type CallState, type ToolCall } from "./tool-run.ts";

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
  /**
   * A picture that the agent drew. `retried`: the agent asked the same subtask for it again. `broughtBy`: the step that has the
   * files, when it is not `step`. `inReply`: for a card that brought nothing, the image links of the answers of its turn.
   */
  | { kind: "drawing"; id: string; step: ToolStep; turn: boolean; retried?: boolean; broughtBy?: string; inReply?: ReplyImage[] }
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

/**
 * An image that was handed on to a subtask, with what came of it: a later call that names the same subtask brings the image
 * or asks for it again. Without such an ID nothing is matched, as one image would be taken for another. `brought` has, by the
 * ID of the card, the step whose files the image is one of.
 */
export function joinHandedOn(items: readonly TimelineItem[]): { items: readonly TimelineItem[]; retried: ReadonlySet<string>; brought: ReadonlyMap<string, string> } {
  const retried = new Set<string>();
  const brought = new Map<string, string>();
  const open = new Map<string, number>();
  if (!items.some(item => item.kind === "tool_run" && item.steps.some(step => step.generatedImage?.handedOn))) return { items, retried, brought };
  const out: TimelineItem[] = [];
  for (const item of items) {
    // A new turn hands its images on anew, even to a subtask with the same ID. A message sent into the turn does not.
    if (startsTurn(item)) open.clear();
    const step = item.kind === "tool_run" && item.steps.length === 1 ? item.steps[0]! : undefined;
    const at = step?.agentTask === undefined ? undefined : open.get(step.agentTask);
    if (at !== undefined && step) {
      const card = out[at] as ToolRunItem;
      if (step.attachments?.length) {
        out[at] = { ...card, steps: [{ ...card.steps[0]!, attachments: step.attachments }] };
        brought.set(card.id, step.id);
        // The next image of this subtask is another one.
        open.delete(step.agentTask!);
        continue;
      }
      retried.add(card.id);
      if (step.generatedImage) continue;
    } else if (step?.agentTask !== undefined && step.generatedImage?.handedOn && !step.attachments?.length) open.set(step.agentTask, out.length);
    out.push(item);
  }
  return { items: out, retried, brought };
}

/**
 * The image that Antigravity drew under this name, for a link in the message `messageId`. A machine corrects the ending where
 * it does not fit what is in the file. The image is the one of the turn of the message, or else one of an earlier turn, and is
 * read from the record that brought it. Where more than one fits and the whole name does not tell them apart, there is none.
 */
export function drawnUnder(all: readonly TimelineItem[], name: string, messageId?: string): { itemId: string; id: string; name: string } | undefined {
  const { items, brought } = joinHandedOn(all);
  const stem = (file: string) => file.replace(/\.[^.]*$/, "");
  const found: { turn: number; itemId: string; id: string; name: string }[] = [];
  let turn = 0;
  let messageTurn: number | undefined;
  for (const item of items) {
    if (startsTurn(item)) turn++;
    if (messageId !== undefined && item.id === messageId && item.kind !== "tool_run") messageTurn = turn;
    if (item.kind !== "tool_run") continue;
    for (const step of item.steps) {
      if (!step.generatedImage?.handedOn) continue;
      const from = itemOfStep(item.steps.length === 1 ? brought.get(item.id) ?? step.id : step.id);
      for (const file of step.attachments ?? []) {
        if (file.kind === "image" && stem(file.name) === stem(name)) found.push({ turn, itemId: from, id: file.id, name: file.name });
      }
    }
  }
  const only = (list: typeof found) => {
    const ids = new Set(list.map(file => `${file.itemId}\n${file.id}`));
    if (ids.size === 1) return list[0];
    const whole = list.filter(file => file.name === name);
    return new Set(whole.map(file => `${file.itemId}\n${file.id}`)).size === 1 ? whole[0] : undefined;
  };
  const pick = (list: typeof found) => {
    const file = only(list);
    return file && { itemId: file.itemId, id: file.id, name: file.name };
  };
  if (messageId === undefined) return pick(found);
  // A message that is not in the thread has no turn, and so no image.
  if (messageTurn === undefined) return undefined;
  const here = found.filter(file => file.turn === messageTurn);
  // A later turn drew its images after the message was written.
  return here.length ? pick(here) : pick(found.filter(file => file.turn < messageTurn!));
}

/** A link of an answer to an image that is no file of Antigravity's folder. The card of a drawing can point to it. */
export type ReplyImage = { href: string; label: string };

const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|avif|heic)$/i;
/** How Antigravity names what the person gave it. */
const GIVEN = /^(?:media__|uploaded_)/;

/** What follows the label of a link. The second one stops where the address does. */
const TARGET = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/y;
const ADDRESS = /\]\(\s*<?[^)\s>]*/y;

/** The links and images in a text as label and address. Reads it once, also when it is full of brackets that never close. */
function linksIn(text: string): [label: string, href: string][] {
  const out: [string, string][] = [];
  let open = -1;
  let failedTo = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "\n") open = -1;
    else if (char === "[" && open < 0) open = i;
    else if (char === "]") {
      // What goes wrong after an address goes wrong for every link that starts inside it. One at its very end has an
      // address of its own.
      if (open >= 0 && text[i + 1] === "(" && i >= failedTo) {
        TARGET.lastIndex = ADDRESS.lastIndex = i;
        const found = TARGET.exec(text);
        if (found) {
          out.push([text.slice(open + 1, i), found[1]!]);
          i = TARGET.lastIndex - 1;
        } else {
          ADDRESS.exec(text);
          failedTo = ADDRESS.lastIndex - 2;
        }
      }
      open = -1;
    }
  }
  return out;
}

/**
 * The links to image files in a text, once per file. Addresses of the web, of Antigravity's folder and of what the person gave
 * are left out: these are no image that was drawn and saved by the agent.
 */
export function replyImages(md: string): ReplyImage[] {
  const out: ReplyImage[] = [];
  const seen = new Set<string>();
  for (const [label, href] of linksIn(withoutCode(md))) {
    const key = imageKey(href);
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    out.push({ href, label: label.trim() || key.split("/").at(-1)! });
  }
  return out;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * A paragraph with each code span, a run of backticks to the next run of the same length, as one space. A run that nothing
 * closes may still open a shorter one. Each run is looked up, not searched for, so a text full of backticks takes no longer.
 */
function withoutSpans(text: string): string {
  const runs = [...text.matchAll(/`+/g)];
  const closing = new Map<number, number[]>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const { index, 0: run } = runs[i]!;
    if (index === 0 || text[index - 1] === "\n") continue;
    const same = closing.get(run.length);
    if (same) same.push(i);
    else closing.set(run.length, [i]);
  }
  let out = "";
  let at = 0;
  for (let i = 0; i < runs.length; i++) {
    const end = runs[i]!.index + runs[i]![0].length;
    for (let length = runs[i]![0].length; length > 0; length--) {
      const later = closing.get(length);
      while (later && later.length > 0 && later.at(-1)! <= i) later.pop();
      const close = later?.at(-1);
      if (close === undefined) continue;
      out += `${text.slice(at, end - length)} `;
      at = runs[close]!.index + length;
      i = close;
      break;
    }
  }
  return out + text.slice(at);
}

/** A reply without its code. A link in a code block or in a code span is an example, and names no file. */
function withoutCode(md: string): string {
  if (!md.includes("`") && !md.includes("~~~")) return md;
  const lines: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) lines.push(withoutSpans(paragraph.join("\n")));
    paragraph = [];
  };
  let fence: { char: string; len: number } | undefined;
  for (const line of md.replace(/\r\n?/g, "\n").split("\n")) {
    const mark = FENCE.exec(line);
    if (fence) {
      if (mark && mark[1]![0] === fence.char && mark[1]!.length >= fence.len && !mark[2]!.trim()) fence = undefined;
      lines.push("");
    } else if (mark && !(mark[1]![0] === "`" && mark[2]!.includes("`"))) {
      fence = { char: mark[1]![0]!, len: mark[1]!.length };
      flush();
      lines.push("");
    } else if (/^[ \t]*$/.test(line)) {
      flush();
      lines.push(line);
    } else paragraph.push(line);
  }
  flush();
  return lines.join("\n");
}

/** The file that a link to a saved image names, the same however it is written; nothing for any other link. */
function imageKey(href: string): string | undefined {
  if (/^[a-z][\w+.-]*:/i.test(href) && !/^file:/i.test(href)) return undefined;
  let path: string;
  try {
    path = decodeURIComponent(href.replace(/[?#].*$/, ""));
  } catch {
    return undefined;
  }
  path = path.replace(/^file:\/\//i, "").replace(/^(?:\.\/)+/, "").replace(/^\[scratch\]\//i, "");
  if (/^\[antigravity\](?:\/|$)/i.test(path)) return undefined;
  const file = path.split("/").at(-1) ?? "";
  return IMAGE_FILE.test(file) && !GIVEN.test(file) ? path : undefined;
}

/**
 * For each card of an image that was handed on and brought nothing, the image links of the answers after it in its turn. A
 * turn with more than one such card gives them none: nothing says which link is whose.
 */
function imagesInReply(items: readonly TimelineItem[]): ReadonlyMap<string, ReplyImage[]> {
  const out = new Map<string, ReplyImage[]>();
  let cards: string[] = [];
  let links: ReplyImage[] = [];
  const close = () => {
    if (cards.length === 1) out.set(cards[0]!, links);
    cards = [];
    links = [];
  };
  for (const item of items) {
    if (startsTurn(item)) close();
    if (item.kind === "tool_run") {
      const step = item.steps.find(entry => entry.generatedImage);
      if (step?.generatedImage?.handedOn && step.status === "ok" && !step.attachments?.length) cards.push(item.id);
    } else if (item.kind === "assistant" && cards.length) {
      for (const link of replyImages(item.md)) {
        if (!links.some(known => imageKey(known.href) === imageKey(link.href))) links.push(link);
      }
    }
  }
  close();
  return out;
}

/** The images of the turn that goes on that were handed on and have not come yet. */
export const waitsForImage = (rows: readonly TimelineRow[]): boolean =>
  rows.some(row => row.kind === "drawing" && drawingState(row) === "waiting");

export type DrawingState = CallState | "waiting" | "unsure";

/** Handing an image on ends at once, so its end says nothing about the image. */
export function drawingState({ step, turn }: Pick<Extract<WorkRow, { kind: "drawing" }>, "step" | "turn">): DrawingState {
  const state = callState(step, turn);
  if (state !== "ok" || step.attachments?.length) return state;
  if (step.generatedImage?.handedOn) return turn ? "waiting" : "unsure";
  return step.output ? "ok" : "unsure";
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
 * The rows of a thread. Commands, tools and thoughts that follow each other are one row, and so are file changes. A row has
 * the ID of the first thing in it, so it stays the same row while it grows. `working` is whether the thread has a turn that
 * runs: what says "running" anywhere else never said how it ended.
 */
export function timelineRows(all: readonly TimelineItem[], working: boolean): TimelineRow[] {
  const { items, retried, brought } = joinHandedOn(all);
  const inReply = imagesInReply(items);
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
        rows.push({ kind: "drawing", id: item.id, step: drawing, turn: inTurn, ...(retried.has(item.id) && { retried: true }),
          ...(brought.has(item.id) && { broughtBy: brought.get(item.id)! }),
          ...((inReply.get(item.id)?.length ?? 0) > 0 && { inReply: inReply.get(item.id)! }) });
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
