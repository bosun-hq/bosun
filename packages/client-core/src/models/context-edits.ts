import { readContextChanges, type ContextChange, type ContextChanges, type ContextEdit } from "@bosun/protocol";
import type { ProjectContext, ProjectDecision } from "./project-context.ts";

export type { ContextChange, ContextChanges, ContextEdit };

export const PROJECT_CONTEXT_MAX_BYTES = 64 * 1024;

/** What could not be saved because the same text had changed. The person decides. */
export interface ContextConflict extends ContextChanges {
  id: string;
  at: number;
}

/** The version of the main chat's context that a Thread's copy was made from. */
export interface ContextOrigin {
  chat: string;
  /** The threads that the main chat was before it moved. */
  earlier: string[];
  rev: number;
}

export const editId = (edit: Pick<ContextEdit, "dev" | "at">): string => `${edit.dev}:${edit.at}`;

const isSettled = (context: ProjectContext, edit: ContextEdit): boolean => edit.at <= (context.settled?.[edit.dev] ?? 0);

/** The edits that the machine has not saved yet, in the order in which it will take them. */
export function pendingEdits(context: ProjectContext, edits: readonly ContextEdit[] = []): ContextEdit[] {
  const byId = new Map(edits.filter(e => !isSettled(context, e)).map(e => [editId(e), e]));
  return [...byId.values()].sort((a, b) => a.at - b.at || (a.dev < b.dev ? -1 : 1));
}

export function isContextTooLarge({ rev, goal, rules, decisions }: ProjectContext): boolean {
  return new TextEncoder().encode(JSON.stringify({ rev, goal, rules, decisions })).length > PROJECT_CONTEXT_MAX_BYTES;
}

function mergeText(current: string, change: ContextChange | undefined): { text: string; left?: ContextChange } {
  if (!change || current === change.to) return { text: current };
  return current === change.from ? { text: change.to } : { text: current, left: change };
}

function applyEdit(context: ProjectContext, edit: ContextEdit): ProjectContext {
  const { dev, at, resolves = [], ...changes } = edit;
  const goal = mergeText(context.goal, changes.goal);
  const rules = mergeText(context.rules, changes.rules);
  const decisions: ProjectDecision[] = [...context.decisions];
  const leftDecisions: Record<string, ContextChange> = {};
  for (const [id, change] of Object.entries(changes.decisions ?? {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const i = decisions.findIndex(d => d.id === id);
    if (i < 0) {
      // Removed elsewhere, and the person still wants it.
      decisions.push({ id, text: change.to, ts: at });
      continue;
    }
    const merged = mergeText(decisions[i]!.text, change);
    decisions[i] = { ...decisions[i]!, text: merged.text };
    if (merged.left) leftDecisions[id] = merged.left;
  }
  for (const d of changes.added ?? []) if (!decisions.some(other => other.id === d.id)) decisions.push(d);

  let next = { ...context, goal: goal.text, rules: rules.text, decisions: decisions.filter(d => d.text.trim()) };
  let left: ContextChanges = {
    ...(goal.left ? { goal: goal.left } : {}),
    ...(rules.left ? { rules: rules.left } : {}),
    ...(Object.keys(leftDecisions).length > 0 ? { decisions: leftDecisions } : {}),
  };
  if (isContextTooLarge(next)) {
    next = { ...context, decisions: [...context.decisions] };
    left = changes;
  }
  const conflicts = [
    ...(context.conflicts ?? []).filter(c => !resolves.includes(c.id)),
    ...(Object.keys(left).length > 0 ? [{ id: editId(edit), at, ...left }] : []),
  ];
  const { conflicts: _, ...rest } = next;
  return { ...rest, settled: { ...context.settled, [dev]: at }, ...(conflicts.length > 0 ? { conflicts } : {}) };
}

/**
 * What the main chat's machine will make of the edits. `apply` in `crates/bosund/src/context_edits.rs` does the same,
 * and both are tested with `context-edits.cases.json`.
 */
export function applyContextEdits(context: ProjectContext, edits: readonly ContextEdit[] | undefined): ProjectContext {
  return pendingEdits(context, edits).reduce(applyEdit, context);
}

/** What the person changed, with the text it replaces. */
export function diffContext(before: ProjectContext, after: ProjectContext): ContextChanges {
  const change = (from: string, to: string) => (from === to ? undefined : { from, to });
  const goal = change(before.goal, after.goal);
  const rules = change(before.rules, after.rules);
  const kept = new Map(after.decisions.map(d => [d.id, d.text]));
  const known = new Set(before.decisions.map(d => d.id));
  const decisions = Object.fromEntries(before.decisions.flatMap(d => {
    const changed = change(d.text, kept.get(d.id) ?? "");
    return changed ? [[d.id, changed]] : [];
  }));
  const added = after.decisions.filter(d => !known.has(d.id));
  return {
    ...(goal ? { goal } : {}),
    ...(rules ? { rules } : {}),
    ...(Object.keys(decisions).length > 0 ? { decisions } : {}),
    ...(added.length > 0 ? { added: added.map(d => ({ ...d })) } : {}),
  };
}

export function readConflict(raw: unknown): ContextConflict | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { id, at, ...rest } = raw as Record<string, unknown>;
  if (typeof id !== "string" || typeof at !== "number") return null;
  try {
    return { id, at, ...readContextChanges(rest) };
  } catch {
    return null;
  }
}
