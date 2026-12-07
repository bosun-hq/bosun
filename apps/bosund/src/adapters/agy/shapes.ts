// The tool calls of the Antigravity CLI whose effect Bosun can show on a typed approval card (protocol §10.5): the
// asked shapes the 1.5.25 conformance run recorded. A request that matches one exactly, every value passing its rule,
// gets a typed card; any other answerable request gets a generic card with the whole call. A grant of either binds the
// call's name, kind, input and args (`exactFields`); a grant of a known edit also binds its one diff, compared as
// reported strings. A request is classified once, when its card is published (`classify`), and its grant uses that
// result: the grant check resolves no path, neither when the grant is written nor afterwards.
import { MAX_ENVELOPE_BYTES } from "@bosun/protocol";
import { approvalPath } from "../approval-display.ts";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";

/** The rule a single `rawInput` value must pass. Roles say what the value does, which decides how it is checked. */
export type ValueRule =
  /** Inert text with no path or effect meaning, such as a summary label. */
  | { type: "string"; role: "text"; maxLength?: number }
  /** The shell source an `execute` call runs. Shown verbatim on the card and bound in full. */
  | { type: "string"; role: "command" }
  /** An absolute file path the call reads or writes. */
  | { type: "string"; role: "path" }
  /** File content or replacement text the call writes. Bound in full. */
  | { type: "string"; role: "content" }
  | { type: "number"; min: number; max: number }
  | { type: "boolean" };

export interface KnownShape {
  /** The ACP tool call's `name`. */
  name: string;
  /** The ACP tool call's `kind`. */
  kind: "execute" | "edit" | "read";
  /** The exact key set of `rawInput`, each key with the rule its value must pass. */
  rawInput: Readonly<Record<string, ValueRule>>;
  /** Keys of `rawInput` that may be absent. */
  optional?: readonly string[];
}

const text: ValueRule = { type: "string", role: "text", maxLength: 4096 };
const path: ValueRule = { type: "string", role: "path" };
const content: ValueRule = { type: "string", role: "content" };

/**
 * The asked shapes of 1.5.25. A command carries no working-directory key: the conformance run showed it runs in the
 * session's working directory, which is the project.
 */
export const KNOWN_SHAPES: readonly KnownShape[] = Object.freeze([
  { name: "run_command", kind: "execute", optional: ["NotificationTimeoutSeconds"], rawInput: {
    CommandLine: { type: "string", role: "command" }, WaitMsBeforeAsync: { type: "number", min: 0, max: 3_600_000 },
    NotificationTimeoutSeconds: { type: "number", min: 0, max: 86_400 }, toolSummary: text,
  } },
  { name: "edit_file", kind: "edit", rawInput: { Path: path, Target: content, Replacement: content } },
  { name: "write_file", kind: "edit", optional: ["Overwrite"], rawInput: { Path: path, Content: content, Overwrite: { type: "boolean" } } },
  { name: "read_file", kind: "read", rawInput: { Path: path } },
]);

/** The largest bound action a card carries: the writer refuses a larger card record (protocol §3.1). */
export const CARD_ACTION_BYTES = Math.floor((MAX_ENVELOPE_BYTES - 4096) * 3 / 8);

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

/** One diff block of an edit: the file and its text before and after. */
export interface EditEffect {
  path: string;
  oldText?: string;
  newText: string;
}

/**
 * The canonical form of an absolute path: the real path of its longest existing ancestor joined with the rest, so
 * `/tmp/x` and `/private/tmp/x` compare equal. Undefined when the path is not absolute or an ancestor is unreadable.
 */
export function canonicalPath(path: string): string | undefined {
  if (!isAbsolute(path) || path.includes("\0") || path.split(sep).includes("..")) return;
  const tail: string[] = [];
  let ancestor = resolve(path);
  for (;;) {
    try {
      lstatSync(ancestor);
      return resolve(realpathSync(ancestor), ...tail);
    } catch (error) {
      const parent = dirname(ancestor);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === ancestor) return;
      tail.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}

const GLOB = /[*?[\]{}]/;
const PATH_LIKE = /^(?:\/|~|\.{1,2}\/|file:)/;

function passes(rule: ValueRule, value: unknown): boolean {
  switch (rule.type) {
    case "boolean": return typeof value === "boolean";
    case "number": return typeof value === "number" && Number.isFinite(value) && value >= rule.min && value <= rule.max;
    case "string": {
      if (typeof value !== "string" || value.includes("\0")) return false;
      switch (rule.role) {
        case "text": return value.length <= (rule.maxLength ?? 4096) && !PATH_LIKE.test(value);
        case "command": return value.length > 0 && value.length <= 65_536;
        case "content": return value.length <= 1 << 20;
        case "path": return isAbsolute(value) && !GLOB.test(value) && canonicalPath(value) !== undefined;
      }
    }
  }
}

/** `rawInput` has exactly the shape's keys and every value passes its rule. */
function inputMatches(shape: KnownShape, input: unknown): input is Json {
  if (!isObject(input)) return false;
  const keys = Object.keys(input);
  const optional = new Set(shape.optional ?? []);
  if (keys.some(key => !Object.hasOwn(shape.rawInput, key))) return false;
  for (const [key, rule] of Object.entries(shape.rawInput)) {
    if (!Object.hasOwn(input, key)) {
      if (!optional.has(key)) return false;
      continue;
    }
    if (!passes(rule, input[key])) return false;
  }
  return true;
}

/** The path values of `rawInput` under a shape, canonicalized. */
function shapePaths(shape: KnownShape, input: Json): string[] {
  return Object.entries(shape.rawInput).flatMap(([key, rule]) =>
    "role" in rule && rule.role === "path" && typeof input[key] === "string" ? [canonicalPath(input[key] as string)!] : []);
}

/** `locations[].path`, canonicalized; undefined when any entry is malformed. */
function locationPaths(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 64) return;
  const paths: string[] = [];
  for (const entry of value) {
    if (!isObject(entry) || typeof entry.path !== "string") return;
    const path = canonicalPath(entry.path);
    if (!path) return;
    paths.push(path);
  }
  return paths;
}

/** The diff blocks of `content`; undefined when an entry is malformed or not a diff. */
export function editEffects(content: unknown): EditEffect[] | undefined {
  if (content === undefined || content === null) return [];
  if (!Array.isArray(content) || content.length > 64) return;
  const effects: EditEffect[] = [];
  for (const entry of content) {
    if (!isObject(entry) || entry.type !== "diff" || typeof entry.path !== "string" || typeof entry.newText !== "string" ||
        (entry.oldText !== undefined && entry.oldText !== null && typeof entry.oldText !== "string")) return;
    const path = canonicalPath(entry.path);
    if (!path) return;
    effects.push({ path, newText: entry.newText, ...(typeof entry.oldText === "string" && { oldText: entry.oldText }) });
  }
  return effects;
}

/** `args`, when the runtime sends it, must say exactly what `rawInput` says. */
function sameArgs(call: Json): boolean {
  return call.args === undefined || JSON.stringify(canonical(call.args)) === JSON.stringify(canonical(call.rawInput));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

/**
 * The known shape a permission request's merged tool call matches, when its whole effect is known: the shape's exact
 * keys and value rules, every location one of its paths, and for an edit exactly one diff that says what its input
 * says (`consistentEdit`). Undefined otherwise; such a request gets a generic card.
 */
export function knownShape(call: Json): KnownShape | undefined {
  if (!sameArgs(call)) return;
  const locations = locationPaths(call.locations);
  if (!locations) return;
  const shape = KNOWN_SHAPES.find(entry => entry.name === call.name && entry.kind === call.kind);
  if (!shape || !inputMatches(shape, call.rawInput)) return;
  const paths = shapePaths(shape, call.rawInput as Json);
  if (locations.some(path => !paths.includes(path))) return;
  if (shape.kind === "edit" ? !consistentEdit(shape.name, call.rawInput as Json, call.content) : !emptyContent(call.content)) return;
  return shape;
}

/**
 * An edit's `content` is exactly one diff that restates its input, compared as strings: its path is `rawInput.Path`;
 * for `edit_file` its old and new texts are `Target` and `Replacement`, for `write_file` its new text is `Content`.
 */
function consistentEdit(name: string, input: Json, content: unknown): boolean {
  if (!Array.isArray(content) || content.length !== 1 || !isObject(content[0])) return false;
  const diff = content[0];
  // Every field the diff carries has its type: a path and a new text that are strings, and an old text, when present, a
  // string for either shape.
  if (diff.type !== "diff" || typeof diff.path !== "string" || typeof diff.newText !== "string" ||
      (Object.hasOwn(diff, "oldText") && typeof diff.oldText !== "string")) return false;
  if (diff.path !== input.Path) return false;
  return name === "edit_file" ? diff.oldText === input.Target && diff.newText === input.Replacement
    : diff.newText === input.Content;
}

function emptyContent(content: unknown): boolean {
  return content === undefined || content === null || (Array.isArray(content) && content.length === 0);
}

/**
 * The fields a grant binds exactly, as canonical JSON that every later report of the call must reproduce: `name`,
 * `kind`, `rawInput` and `args`. A field the call never reported is `null`. Locations are not bound after the request.
 */
export function exactFields(call: Json): string {
  return JSON.stringify(canonical({
    name: call.name ?? null, kind: call.kind ?? null, rawInput: call.rawInput ?? null, args: call.args ?? null,
  }));
}

/** The one diff of a granted known edit, as reported in its request. */
export type GrantedEdit =
  | { name: "edit_file"; path: string; oldText: string; newText: string }
  | { name: "write_file"; path: string; newText: string };

/**
 * A known edit as classified once, when its card is published: the card's one typed change and the diff a grant of
 * that card binds, made from the same validated diff. `change.path` is the display path relative to the root given
 * to `classify`.
 */
export interface ClassifiedEdit {
  change: { path: string; kind: "edit" | "update" };
  granted: GrantedEdit;
}

/**
 * A request classified once, when its card is published: the known shape that decides the typed presentation, and for
 * a known edit its typed change and the diff its grant binds. A generic card has neither, and its grant binds no diff.
 * A card shows an edit's change exactly when its grant binds that edit's diff.
 */
export interface Classified {
  shape?: KnownShape;
  edit?: ClassifiedEdit;
}

/** `root` is the directory the change's display path is relative to; without it the path is shown absolute. */
export function classify(call: Json, root?: string): Classified {
  const shape = knownShape(call);
  if (!shape) return {};
  if (shape.name !== "edit_file" && shape.name !== "write_file") return { shape };
  // `knownShape` checked that the one diff restates the input, every field of it typed.
  const diff = (call.content as Json[])[0]!;
  const path = diff.path as string;
  // Resolved here, once: the path rule of `knownShape` already found it canonicalizable.
  const shown = canonicalPath(path)!;
  const granted: GrantedEdit = shape.name === "edit_file"
    ? { name: shape.name, path, oldText: diff.oldText as string, newText: diff.newText as string }
    : { name: shape.name, path, newText: diff.newText as string };
  // A write replaces the whole file, whose prior content is not part of the approval: never an update of known text.
  return { shape, edit: {
    change: { path: root === undefined ? shown : approvalPath(shown, root), kind: shape.name === "edit_file" ? "update" : "edit" },
    granted,
  } };
}

/**
 * Whether an update's `content` still describes the granted edit: exactly one diff (other blocks are not diffs), with
 * the granted path string. For `edit_file` its texts are the granted ones, each may gain one trailing newline, or their
 * restatement in the whole file (`restates`), whose text after may end with one more newline. For `write_file` its new
 * text is the granted one, which may gain one trailing newline, and its old text is not compared.
 */
export function sameEdit(granted: GrantedEdit, content: unknown): boolean {
  const diffs = Array.isArray(content) ? content.filter(entry => isObject(entry) && entry.type === "diff") as Json[] : [];
  if (diffs.length !== 1) return false;
  const diff = diffs[0]!;
  if (diff.path !== granted.path || typeof diff.newText !== "string") return false;
  if (granted.name === "write_file") return newline(granted.newText, diff.newText);
  if (typeof diff.oldText !== "string") return false;
  if (newline(granted.oldText, diff.oldText) && newline(granted.newText, diff.newText)) return true;
  return restates(granted.oldText, granted.newText, diff.oldText, diff.newText) ||
    (diff.newText.endsWith("\n") && restates(granted.oldText, granted.newText, diff.oldText, diff.newText.slice(0, -1)));
}

/** `after` is `before`, or `before` with one trailing newline added. */
const newline = (before: string, after: string) => after === before || after === before + "\n";

/**
 * Whether `before` → `after` restates the replacement `old` → `next` in the whole file: there is a split with
 * `before = A + old + B` and `after = A + next + B`. Any one occurrence of `old` may be the one replaced, and `old`
 * may be empty (an insertion).
 */
export function restates(old: string, next: string, before: string, after: string): boolean {
  if (after.length !== before.length - old.length + next.length || before.length < old.length) return false;
  const shorter = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shorter && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (suffix < shorter && before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)) suffix++;
  // The split `at` = |A| needs A within the common prefix and B (|B| = |before| - at - |old|) within the common suffix.
  const last = Math.min(prefix, before.length - old.length);
  for (let at = Math.max(0, before.length - old.length - suffix); at <= last; at++) {
    if (before.startsWith(old, at) && after.startsWith(next, at)) return true;
  }
  return false;
}
