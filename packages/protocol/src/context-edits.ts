// A person's changes to a project's shared context that wait for the machine of its main chat (§5.18).
import { canonicalBytes } from "@bosun/crypto";
import { ProtocolError } from "./validate.ts";

export interface ContextDecision { id: string; text: string; ts: number; thread?: string }
/** `from` is the text that the person saw. An empty `to` removes a decision. */
export interface ContextChange { from: string; to: string }
export interface ContextChanges {
  goal?: ContextChange;
  rules?: ContextChange;
  /** By decision ID. */
  decisions?: Record<string, ContextChange>;
  added?: ContextDecision[];
}
/** One save. `dev` is the device and the session that wrote it, as `<device>/<session>`, and `at` counts its edits. */
export interface ContextEdit extends ContextChanges {
  dev: string;
  at: number;
  /** IDs of the conflicts that the person decided with it. */
  resolves?: string[];
}

export const CONTEXT_EDITS_MAX_BYTES = 256 * 1024;
const MAX_EDITS = 256;

function invalid(): never {
  throw new ProtocolError("invalid", "Invalid project context edits");
}

const isObject = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw);
const text = (raw: unknown): string => (typeof raw === "string" ? raw : invalid());
const filled = (raw: unknown): string => text(raw) || invalid();
const list = (raw: unknown): unknown[] => (Array.isArray(raw) ? raw : invalid());
const count = (raw: unknown): number => (Number.isSafeInteger(raw) && (raw as number) >= 0 ? (raw as number) : invalid());

function change(raw: unknown): ContextChange {
  return isObject(raw) ? { from: text(raw.from), to: text(raw.to) } : invalid();
}

function decision(raw: unknown): ContextDecision {
  if (!isObject(raw)) return invalid();
  const { thread } = raw;
  return { id: filled(raw.id), text: filled(raw.text), ts: count(raw.ts), ...(thread !== undefined ? { thread: filled(thread) } : {}) };
}

export function readContextChanges(raw: Record<string, unknown>): ContextChanges {
  const { goal, rules, decisions, added } = raw;
  if (decisions !== undefined && !isObject(decisions)) invalid();
  return {
    ...(goal !== undefined ? { goal: change(goal) } : {}),
    ...(rules !== undefined ? { rules: change(rules) } : {}),
    ...(decisions !== undefined
      ? { decisions: Object.fromEntries(Object.entries(decisions as Record<string, unknown>).map(([id, c]) => [filled(id), change(c)])) }
      : {}),
    ...(added !== undefined ? { added: list(added).map(decision) } : {}),
  };
}

/** Unknown fields are left out. Anything malformed refuses the whole list. */
export function readContextEdits(raw: unknown): ContextEdit[] {
  const edits = list(raw);
  if (edits.length > MAX_EDITS) invalid();
  const read = edits.map(edit => (isObject(edit)
    ? {
        dev: filled(edit.dev),
        at: count(edit.at) || invalid(),
        ...readContextChanges(edit),
        ...(edit.resolves !== undefined ? { resolves: list(edit.resolves).map(filled) } : {}),
      }
    : invalid()));
  if (canonicalBytes(read).length > CONTEXT_EDITS_MAX_BYTES) {
    throw new ProtocolError("too_large", "Project context edits exceed their limit");
  }
  return read;
}

/** The device that wrote an edit. */
export const editDevice = (edit: Pick<ContextEdit, "dev">): string => edit.dev.split("/", 1)[0]!;
