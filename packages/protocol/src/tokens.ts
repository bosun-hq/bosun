// Highlight and diff tokens (docs/protocol.md §3.5). Computed by bosund with the Berth/Pierre stack,
// drawn by clients. They travel only inside encrypted bodies; clients validate them here and fall
// back to plain monospace text on any error.
import { canonicalBytes, sha256 } from "@bosun/crypto";
import { b64u, fromB64u } from "./b64.ts";
import { fileDiffStructureMatches, hunkOffset, preparePatchSource, type DiffSide } from "./diff-source.ts";
import { ProtocolError } from "./errors.ts";
import { fencedCodeBlocks } from "./fences.ts";
import type { RecordBody } from "./types.ts";

export { fencedCodeBlocks, type FencedBlock } from "./fences.ts";

export const TOKENS_VERSION = 0 as const;

/** `[lightColor, darkColor, flags]`; colors are `#rrggbb`, flags: 1 italic, 2 bold. */
export type TokenStyle = [string, string, number];

/** `[text, spans]`. `spans` is flat `[length, style, length, style, …]`; lengths are UTF-16 code units summing to `text.length`. */
export type TokenLine = [string, number[]];

/** Default foreground and background per scheme. */
export interface TokenBase {
  light: { fg: string; bg: string };
  dark: { fg: string; bg: string };
}

interface TokensHeader {
  v: typeof TOKENS_VERSION;
  /** Engine and versions that produced the tokens, e.g. `highlights@0.2.0`. Informational. */
  engine: string;
  /** Theme id, e.g. `berth@1`. Informational: colors are resolved in `styles`. */
  theme: string;
  /** base64url sha256 of the tokenized input; also the cache key. */
  hash: string;
  base: TokenBase;
  /** Style table; spans index into it. Index 0 is the plain foreground. */
  styles: TokenStyle[];
}

export interface CodeTokens extends TokensHeader {
  t: "code";
  /** Resolved language; `text` when not highlighted. */
  lang: string;
  lines: TokenLine[];
}

/** `c` context, `-` deletion, `+` addition. */
export type DiffRowType = "c" | "-" | "+";
/**
 * `[type, text, spans]` or `[type, text, spans, marks]`. `marks` is flat `[start, length, …]` in
 * UTF-16 code units: the changed words of a modified line (Berth's word-level emphasis).
 */
export type DiffRow = [DiffRowType, string, number[]] | [DiffRowType, string, number[], number[]];

export interface DiffHunk {
  /** `[start, count]` from the hunk header. Row line numbers are counted from these. */
  old: [number, number];
  new: [number, number];
  /** Text after the second `@@` (function name), when present. */
  context?: string;
  /** Unchanged lines hidden between the previous hunk (or file start) and this one. */
  before: number;
  rows: DiffRow[];
  /** `\ No newline at end of file` on the old or new side. */
  noEol?: { old?: true; new?: true };
}

export type DiffFileType = "change" | "new" | "deleted" | "rename-pure" | "rename-changed";

export interface DiffFile {
  name: string;
  prevName?: string;
  type: DiffFileType;
  lang: string;
  /** Set when highlighting was skipped (size limits, unknown language): all spans use style 0. */
  plain?: true;
  hunks: DiffHunk[];
}

export interface DiffTokens extends TokensHeader {
  t: "diff";
  files: DiffFile[];
}

// ---------------------------------------------------------------------------------------------
// Validation. Limits are generous upper bounds, not the producer's limits.
// ---------------------------------------------------------------------------------------------
const MAX_LINES = 200_000;
const MAX_STYLES = 4096;
const COLOR = /^#[0-9a-f]{6}$/;
const ROW_TYPES = new Set(["c", "-", "+"]);
const FILE_TYPES = new Set(["change", "new", "deleted", "rename-pure", "rename-changed"]);

const bad = (msg: string): never => {
  throw new ProtocolError("invalid_tokens", msg);
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nat = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const str = (v: unknown, what: string): string => (typeof v === "string" ? v : bad(`${what} must be a string`));

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function lineText(value: unknown): string {
  const text = str(value, "line text");
  if (text.includes("\n") || loneSurrogate.test(text)) bad("line text must contain Unicode scalars without LF");
  return text;
}

function header(o: Record<string, unknown>): TokensHeader {
  if (o.v !== TOKENS_VERSION) throw new ProtocolError("unsupported_version", `unsupported tokens version ${String(o.v)}`);
  const base = o.base;
  const scheme = (s: unknown, n: string) => {
    if (!isObj(s) || typeof s.fg !== "string" || !COLOR.test(s.fg) || typeof s.bg !== "string" || !COLOR.test(s.bg)) bad(`base.${n} must be {fg, bg} colors`);
    const v = s as { fg: string; bg: string };
    return { fg: v.fg, bg: v.bg };
  };
  if (!isObj(base)) bad("base must be an object");
  const b = base as Record<string, unknown>;
  if (!Array.isArray(o.styles) || o.styles.length === 0 || o.styles.length > MAX_STYLES) bad("styles must be a non-empty array");
  const styles = Array.from(o.styles as unknown[], (s): TokenStyle => {
    if (!Array.isArray(s) || s.length !== 3 || typeof s[0] !== "string" || !COLOR.test(s[0]) || typeof s[1] !== "string" || !COLOR.test(s[1]) || !nat(s[2]) || s[2] > 3) {
      return bad("style must be [light, dark, flags]");
    }
    return [s[0], s[1], s[2]];
  });
  const light = scheme(b.light, "light");
  const dark = scheme(b.dark, "dark");
  const [plain] = styles;
  if (plain?.[0] !== light.fg || plain[1] !== dark.fg || plain[2] !== 0
    || new Set(styles.map(style => style.join("/"))).size !== styles.length) {
    bad("style 0 must be the plain foreground and style entries must be unique");
  }
  return {
    v: TOKENS_VERSION,
    engine: str(o.engine, "engine"),
    theme: str(o.theme, "theme"),
    hash: hash32(o.hash),
    base: { light, dark },
    styles,
  };
}

function hash32(v: unknown): string {
  const text = str(v, "hash");
  let n: number;
  try {
    n = fromB64u(text).length;
  } catch {
    return bad("hash must be canonical base64url");
  }
  return n === 32 ? text : bad("hash must be 32 bytes (SHA-256)");
}

/** True when a UTF-16 offset falls between the two halves of a surrogate pair (inside one scalar value). */
function splitsScalar(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const hi = text.charCodeAt(at - 1);
  const lo = text.charCodeAt(at);
  return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
}

function spans(text: string, value: unknown, styleCount: number): number[] {
  if (!Array.isArray(value) || value.length % 2 !== 0) return bad("spans must be [length, style] pairs");
  let total = 0;
  for (let i = 0; i < value.length; i += 2) {
    const len = value[i];
    const style = value[i + 1];
    if (!nat(len) || len === 0 || !nat(style) || style >= styleCount) bad("span must be a positive length and a known style");
    total += len as number;
    if (splitsScalar(text, total)) bad("span boundary splits a Unicode scalar value");
  }
  if (total !== text.length) bad("span lengths must add up to the line length");
  return value as number[];
}

function marks(text: string, value: unknown): number[] {
  if (!Array.isArray(value) || value.length % 2 !== 0) return bad("marks must be [start, length] pairs");
  let end = 0;
  for (let i = 0; i < value.length; i += 2) {
    const start = value[i];
    const len = value[i + 1];
    if (!nat(start) || !nat(len) || len === 0 || start < end || start + len > text.length) bad("marks must be ordered ranges inside the line");
    end = (start as number) + (len as number);
    if (splitsScalar(text, start as number) || splitsScalar(text, end)) bad("mark boundary splits a Unicode scalar value");
  }
  return value as number[];
}

/** Validates a `CodeTokens` object. Throws ProtocolError (`invalid_tokens` / `unsupported_version`). */
export function parseCodeTokens(value: unknown): CodeTokens {
  if (!isObj(value) || value.t !== "code") return bad("code tokens must be an object with t = code");
  const h = header(value);
  if (!Array.isArray(value.lines) || value.lines.length === 0 || value.lines.length > MAX_LINES) bad("lines must be a non-empty array");
  const lines = Array.from(value.lines as unknown[], (l): TokenLine => {
    if (!Array.isArray(l) || l.length !== 2) return bad("line must be [text, spans]");
    const text = lineText(l[0]);
    return [text, spans(text, l[1], h.styles.length)];
  });
  const lang = str(value.lang, "lang");
  if (!lang) bad("lang must not be empty");
  return { ...h, t: "code", lang, lines };
}

/** Validates a `DiffTokens` object. Throws ProtocolError (`invalid_tokens` / `unsupported_version`). */
export function parseDiffTokens(value: unknown): DiffTokens {
  if (!isObj(value) || value.t !== "diff") return bad("diff tokens must be an object with t = diff");
  const h = header(value);
  if (!Array.isArray(value.files) || value.files.length === 0) bad("files must be a non-empty array");
  let rowsTotal = 0;
  const pair = (v: unknown, what: string): [number, number] =>
    Array.isArray(v) && v.length === 2 && nat(v[0]) && nat(v[1]) ? [v[0], v[1]] : bad(`${what} must be [start, count]`);
  const files = Array.from(value.files as unknown[], (f): DiffFile => {
    if (!isObj(f)) return bad("file must be an object");
    const type = str(f.type, "file type");
    if (!FILE_TYPES.has(type)) bad(`unknown file type ${type}`);
    if (!Array.isArray(f.hunks)) bad("hunks must be an array");
    if (f.plain !== undefined && f.plain !== true) bad("plain must be true when present");
    let oldEnd = 0, newEnd = 0;
    let oldEof = false, newEof = false;
    const hunks = Array.from(f.hunks as unknown[], (hk): DiffHunk => {
      if (!isObj(hk) || !nat(hk.before) || !Array.isArray(hk.rows)) return bad("hunk must have before and rows");
      const old = pair(hk.old, "old");
      const neu = pair(hk.new, "new");
      const oldAt = hunkOffset(old);
      const newAt = hunkOffset(neu);
      if (oldAt < oldEnd || newAt < newEnd || oldAt - oldEnd !== hk.before || newAt - newEnd !== hk.before
        || (oldEof && (oldAt !== oldEnd || old[1] > 0)) || (newEof && (newAt !== newEnd || neu[1] > 0))) {
        bad("hunk offsets must agree with the unchanged line count");
      }
      oldEnd = oldAt + old[1];
      newEnd = newAt + neu[1];
      if (!nat(oldEnd) || !nat(newEnd) || (old[1] === 0 && neu[1] === 0)) bad("hunk range is invalid");
      rowsTotal += hk.rows.length;
      if (rowsTotal > MAX_LINES) bad("too many rows");
      let dels = 0;
      let adds = 0;
      const rows = Array.from(hk.rows as unknown[], (r): DiffRow => {
        if (!Array.isArray(r) || (r.length !== 3 && r.length !== 4)) return bad("row must be [type, text, spans, marks?]");
        const t = str(r[0], "row type");
        if (!ROW_TYPES.has(t)) bad(`unknown row type ${t}`);
        if (t !== "+") dels++;
        if (t !== "-") adds++;
        const text = lineText(r[1]);
        if (t === "c" && r.length === 4) bad("context rows do not have word marks");
        const s = spans(text, r[2], f.plain === true ? 1 : h.styles.length);
        return r.length === 4 ? [t as DiffRowType, text, s, marks(text, r[3])] : [t as DiffRowType, text, s];
      });
      if (dels !== old[1] || adds !== neu[1]) bad("hunk rows do not match its counts");
      const out: DiffHunk = { old, new: neu, before: hk.before as number, rows };
      if (hk.context !== undefined) out.context = str(hk.context, "context");
      if (hk.noEol !== undefined) {
        if (!isObj(hk.noEol)) bad("noEol must be an object");
        const n = hk.noEol as Record<string, unknown>;
        if (!Object.keys(n).length || Object.keys(n).some(key => (key !== "old" && key !== "new") || n[key] !== true)
          || (n.old === true && old[1] === 0) || (n.new === true && neu[1] === 0)) bad("invalid noEol sides");
        out.noEol = { ...(n.old === true ? { old: true as const } : {}), ...(n.new === true ? { new: true as const } : {}) };
        oldEof ||= n.old === true;
        newEof ||= n.new === true;
      }
      return out;
    });
    const file: DiffFile = { name: str(f.name, "name"), type: type as DiffFileType, lang: str(f.lang, "lang"), hunks };
    const rename = type === "rename-pure" || type === "rename-changed";
    if (rename) file.prevName = str(f.prevName, "prevName");
    if (!file.name || (rename && (!file.prevName || file.prevName === file.name))
      || (!rename && f.prevName !== undefined) || (type === "rename-pure" && hunks.length > 0)
      || (type === "rename-changed" && hunks.length === 0)
      || (type === "new" && hunks.some(h => h.old[0] !== 0 || h.old[1] !== 0))
      || (type === "deleted" && hunks.some(h => h.new[0] !== 0 || h.new[1] !== 0))) bad("invalid file metadata");
    if (f.plain === true) file.plain = true;
    return file;
  });
  return { ...h, t: "diff", files };
}

// ---------------------------------------------------------------------------------------------
// Optional tokens at the entry points. Tokens never decide whether a record or response is valid:
// absent stays absent, valid tokens are replaced by their parsed copy, and invalid or unknown-version
// tokens are dropped so the item renders as plain text (§3.5).
// ---------------------------------------------------------------------------------------------
function optional<T>(value: unknown, parse: (v: unknown) => T): T | undefined {
  if (value === undefined) return undefined;
  try {
    return parse(value);
  } catch (e) {
    if (e instanceof ProtocolError) return undefined;
    throw e;
  }
}

/** For a standalone `code` object. Check the source before drawing. */
export function readCodeTokens(value: unknown): CodeTokens | undefined {
  return optional(value, parseCodeTokens);
}

export function readDiffTokens(value: unknown): DiffTokens | undefined {
  return optional(value, parseDiffTokens);
}

/**
 * Validates the token fields a record body may carry: `file_change.data.changes[i].tokens` and
 * `assistant_message.data.code[]`. Returns the body with valid tokens parsed and invalid ones removed
 * (a `code` entry is dropped as a whole). Bodies without tokens are returned unchanged.
 */
export function sanitizeBodyTokens(body: RecordBody): RecordBody {
  const data = body.data;
  if (body.kind === "file_change" && Array.isArray(data.changes) && data.changes.some((c) => isObj(c) && "tokens" in c)) {
    const fits = tokensFitBody(body);
    const changes = data.changes.map((c: unknown) => {
      if (!isObj(c) || !("tokens" in c)) return c;
      const { tokens, ...rest } = c;
      const parsed = fits && typeof c.diff === "string" ? readDiffTokens(tokens) : undefined;
      return parsed && typeof c.diff === "string" && diffTokensMatch(parsed, c.diff) ? { ...rest, tokens: parsed } : rest;
    });
    return { ...body, data: { ...data, changes } };
  }
  if (body.kind === "assistant_message" && data.code !== undefined) {
    const { code, ...rest } = data;
    if (body.status !== "completed" || typeof data.text !== "string" || !Array.isArray(code) || !tokensFitBody(body)) {
      return { ...body, data: rest };
    }
    const blocks = fencedCodeBlocks(data.text);
    const seen = new Set<number>();
    const entries = code.flatMap((entry: unknown) => {
      if (!isObj(entry) || !nat(entry.block) || seen.has(entry.block)) return [];
      const block = blocks[entry.block];
      if (!block?.closed || !block.label) return [];
      const tokens = readCodeTokens(entry.tokens);
      if (!tokens || tokens.lang !== block.label.toLowerCase() || !codeTokensMatch(tokens, block.text)) return [];
      seen.add(entry.block);
      return [{ block: entry.block, tokens }];
    });
    return { ...body, data: entries.length > 0 ? { ...rest, code: entries } : rest };
  }
  return body;
}

function tokensFitBody(body: RecordBody): boolean {
  try {
    return canonicalBytes(body).length <= TOKENS_BODY_BUDGET;
  } catch {
    // A non-canonical optional extension must not prevent the record from opening.
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Binding tokens to their source (§3.5). Producers hash exactly the text they tokenized; clients
// recompute the hash from the source they are about to draw and use the tokens only if it matches
// and the token text equals the normalized source. Otherwise they draw the source as plain text.
// ---------------------------------------------------------------------------------------------
const enc = new TextEncoder();

/** `hash` of a `code` object (file text or fenced block text) and of a `diff` made from a patch. */
export function sourceHash(text: string): string {
  return b64u(sha256(enc.encode(text)));
}

/** `hash` of a `diff` computed from two versions of one file; an absent side (new/deleted file) is null. */
export function fileDiffHash(before: DiffSide | null, after: DiffSide | null): string {
  const source = (side: DiffSide | null) => side && { name: side.name, text: side.text };
  return b64u(sha256(canonicalBytes({ after: source(after), before: source(before) })));
}

/** Lines exactly as the tokens carry them: split on LF, a CR before the LF dropped. */
export const sourceLines = (text: string): string[] => text.split(/\r?\n/);

/** Client check before painting `code` tokens over `text`. */
export function codeTokensMatch(tokens: CodeTokens, text: string): boolean {
  if (tokens.hash !== sourceHash(text)) return false;
  const lines = sourceLines(text);
  return lines.length === tokens.lines.length && lines.every((l, i) => tokens.lines[i]?.[0] === l);
}

/** Client check before painting a diff derived from an exact unified patch. */
export function diffTokensMatch(tokens: DiffTokens, patch: string): boolean {
  return tokens.hash === sourceHash(patch) && preparePatchSource(patch)?.matches(tokens) === true;
}

/** Client check for a diff computed from two file versions rather than received as a patch. */
export function fileDiffTokensMatch(tokens: DiffTokens, before: DiffSide | null, after: DiffSide | null): boolean {
  return tokens.hash === fileDiffHash(before, after) && fileDiffStructureMatches(tokens, before, after);
}

/**
 * Producer budget for a record body that carries tokens: the canonical JSON of the whole body, all
 * token blocks included, stays within 192 KiB. Sealed, the record is about 4/3 of that plus a
 * fixed envelope (~256 KiB), far inside the relay's 1 MiB message cap. Tokens that do not fit are
 * omitted (never the record); a body already over the budget gets no tokens.
 */
export const TOKENS_BODY_BUDGET = 192 * 1024;
