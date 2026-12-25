import { readContextEdits, type ContextEdit } from "@bosun/protocol";
import { readConflict, type ContextConflict, type ContextOrigin } from "./context-edits.ts";
import type { ThreadId } from "../types.ts";

/** Something the project settled on, which every later Thread has to know. */
export interface ProjectDecision {
  id: string;
  text: string;
  ts: number;
  /** The Thread that recorded it. Absent when the user wrote it. */
  thread?: ThreadId;
}

/** What every Thread of a project starts from. It is stored as a record of the project's main chat. */
export interface ProjectContext {
  /** Counts saves. A save has to name the one it was based on. */
  rev: number;
  goal: string;
  rules: string;
  decisions: readonly ProjectDecision[];
  /** The last edit saved here of each session that edited while the machine was away. */
  settled?: Readonly<Record<string, number>>;
  /** Changes that wait for the person's decision. */
  conflicts?: readonly ContextConflict[];
  /** Only in the copy of a Thread on another machine. */
  from?: ContextOrigin;
  edits?: readonly ContextEdit[];
}

/** How a Thread ended, in its agent's words. */
export interface ThreadResult {
  summary: string;
  ts: number;
}

export const EMPTY_PROJECT_CONTEXT: ProjectContext = { rev: 0, goal: "", rules: "", decisions: [] };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function readDecision(value: unknown): ProjectDecision | null {
  if (!isObject(value) || typeof value.id !== "string" || !text(value.text).trim()) return null;
  return {
    id: value.id,
    text: text(value.text),
    ts: typeof value.ts === "number" ? value.ts : 0,
    ...(typeof value.thread === "string" ? { thread: value.thread } : {}),
  };
}

function readSettled(raw: unknown): Record<string, number> {
  if (!isObject(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, number] => Number.isSafeInteger(e[1])));
}

function readOrigin(raw: unknown): ContextOrigin | undefined {
  if (!isObject(raw) || typeof raw.chat !== "string" || typeof raw.rev !== "number") return undefined;
  const earlier = Array.isArray(raw.earlier) ? raw.earlier.filter((id): id is string => typeof id === "string") : [];
  return { chat: raw.chat, earlier, rev: raw.rev };
}

function readCopiedEdits(raw: unknown): ContextEdit[] {
  try {
    return readContextEdits(raw ?? []);
  } catch {
    return [];
  }
}

export function readProjectContext(data: unknown): ProjectContext | undefined {
  if (!isObject(data) || typeof data.rev !== "number" || !Number.isSafeInteger(data.rev) || data.rev < 0) return undefined;
  const decisions = Array.isArray(data.decisions) ? data.decisions : [];
  const settled = readSettled(data.settled);
  const conflicts = Array.isArray(data.conflicts) ? data.conflicts.flatMap(c => readConflict(c) ?? []) : [];
  const from = readOrigin(data.from);
  const edits = readCopiedEdits(data.edits);
  return {
    rev: data.rev,
    goal: text(data.goal),
    rules: text(data.rules),
    decisions: decisions.flatMap(d => readDecision(d) ?? []),
    ...(Object.keys(settled).length > 0 ? { settled } : {}),
    ...(conflicts.length > 0 ? { conflicts } : {}),
    ...(from ? { from } : {}),
    ...(edits.length > 0 ? { edits } : {}),
  };
}

export function readThreadResult(data: unknown, ts: number): ThreadResult | undefined {
  const summary = isObject(data) ? text(data.summary).trim() : "";
  return summary ? { summary, ts } : undefined;
}

/** What the user changed, kept apart from the text it was based on, so that it also applies to a newer version. */
export interface ProjectContextEdit {
  goal?: string;
  rules?: string;
  /** New text by decision ID. An empty text removes the decision. */
  decisions?: Readonly<Record<string, string>>;
  added?: readonly ProjectDecision[];
}

/**
 * `base` is the version the edit was started from. With it, an edited decision that was deleted in the meantime
 * is kept with the user's text.
 */
export function applyContextEdit(context: ProjectContext, edit: ProjectContextEdit, base?: ProjectContext): ProjectContext {
  const current = new Set(context.decisions.map(d => d.id));
  // A save can arrive even though it looked failed, and then an added decision is already there.
  const added = new Map((edit.added ?? []).map(d => [d.id, d.text]));
  const deletedElsewhere = (base?.decisions ?? []).filter(d => !current.has(d.id) && edit.decisions?.[d.id]?.trim());
  return {
    rev: context.rev,
    goal: (edit.goal ?? context.goal).trim(),
    rules: (edit.rules ?? context.rules).trim(),
    decisions: [
      ...context.decisions.map(d => ({ ...d, text: (edit.decisions?.[d.id] ?? added.get(d.id) ?? d.text).trim() })),
      ...deletedElsewhere.map(d => ({ ...d, text: edit.decisions![d.id]!.trim() })),
      ...(edit.added ?? []).filter(d => !current.has(d.id)).map(d => ({ ...d, text: d.text.trim() })),
    ].filter(d => d.text),
  };
}
