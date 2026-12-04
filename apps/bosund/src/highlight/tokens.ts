// Themed tokens for files, code blocks and diffs (plan §7.13, docs/protocol.md §3.5). Same engine,
// options and theme as Berth's code view and diff view, so all clients draw what Berth draws; the
// clients (QuickJS, no WebAssembly or DOM) only paint the spans.
import { canonicalBytes, sha256 } from "@bosun/crypto";
import {
  type CodeTokens,
  type DiffFile,
  type DiffHunk,
  type DiffRow,
  type DiffTokens,
  type FencedBlock,
  type RecordBody,
  TOKENS_BODY_BUDGET,
  type TokenBase,
  type TokenStyle,
  fencedCodeBlocks,
  fileDiffHash,
  fileDiffTokensMatch,
  preparePatchSource,
  readCodeTokens,
  readDiffTokens,
  sourceHash,
} from "@bosun/protocol";
import {
  type DiffsHighlighter,
  type FileDiffMetadata,
  getFiletypeFromFileName,
  getSharedHighlighter,
  parseDiffFromFile,
  parsePatchFiles,
  registerCustomTheme,
  renderDiffWithHighlighter,
} from "@pierre/diffs";
import { type Lang, type ThemedToken, codeToTokens, isSupportedLanguage } from "@pierre/highlights";
import { PALETTE, type PaletteKey, THEME_ID, THEME_NAME, berthTheme, paletteKeyOf } from "./theme.ts";

/** Versions pinned in apps/bosund/package.json; part of every cache key. */
export const ENGINE = "highlights@0.2.0+diffs@1.6.1";

/**
 * Limits. Over a limit a file gets no tokens (clients show plain text) and a diff file is sent
 * with `plain: true` (structure and word marks kept, no syntax colours).
 */
export const LIMITS = {
  /** Same cap as `fs.readFile` (plan §7.11). */
  fileBytes: 1024 * 1024,
  fileLines: 20_000,
  /** Berth's code view: longer lines become one unstyled span. */
  fileLineLength: 4000,
  patchBytes: 2 * 1024 * 1024,
  /** Rows per diff file above which syntax highlighting is skipped. */
  diffHighlightRows: 10_000,
  /** Rows in one diff (all files) above which no tokens are produced (the wire validator allows 200,000). */
  diffRows: 20_000,
  /** Default cap on one serialized token object (UTF-8 bytes of its JSON); over it, no tokens. */
  tokenBytes: 128 * 1024,
  /** Whole record body with all its tokens (protocol §3.5 `TOKENS_BODY_BUDGET`). */
  recordBodyBytes: TOKENS_BODY_BUDGET,
  /** Berth's diff view defaults (@pierre/diffs `tokenizeMaxLineLength`, `maxLineDiffLength`). */
  diffLineLength: 1000,
  wordDiffLineLength: 1000,
} as const;

const BASE: TokenBase = {
  light: { fg: PALETTE.light.fg, bg: PALETTE.light.bg },
  dark: { fg: PALETTE.dark.fg, bg: PALETTE.dark.bg },
};

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const utf8 = new TextEncoder();
export const contentHash = (...parts: string[]) => b64(sha256(utf8.encode(parts.join("\u0000"))));

/**
 * Style table: resolved (light, dark, flags) -> index. Index 0 is always the plain foreground.
 * Palette keys that resolve to the same colours (e.g. `keyword` and `constant`) share one entry.
 */
class Styles {
  readonly list: TokenStyle[] = [[PALETTE.light.fg, PALETTE.dark.fg, 0]];
  private readonly index = new Map<string, number>([[`${PALETTE.light.fg}/${PALETTE.dark.fg}/0`, 0]]);

  of(key: PaletteKey, flags: number): number {
    const light = PALETTE.light[key];
    const dark = PALETTE.dark[key];
    const id = `${light}/${dark}/${flags}`;
    let i = this.index.get(id);
    if (i === undefined) {
      i = this.list.length;
      this.list.push([light, dark, flags]);
      this.index.set(id, i);
    }
    return i;
  }
}

/** Appends a span, merging it into the previous one when the style is the same. */
function push(spans: number[], len: number, style: number): void {
  if (len <= 0) return;
  const n = spans.length;
  if (n >= 2 && spans[n - 1] === style) spans[n - 2] = (spans[n - 2] ?? 0) + len;
  else spans.push(len, style);
}

const plainSpans = (text: string): number[] => (text.length > 0 ? [text.length, 0] : []);

/** True when offset `at` sits between the halves of a surrogate pair. */
function splitsScalar(text: string, at: number): boolean {
  if (at <= 0 || at >= text.length) return false;
  const hi = text.charCodeAt(at - 1);
  const lo = text.charCodeAt(at);
  return hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff;
}

/** The wire forbids boundaries inside a scalar value (§3.5); degrade such a line to one plain span. */
function scalarSafeSpans(text: string, spans: number[]): number[] {
  let at = 0;
  for (let i = 0; i < spans.length; i += 2) {
    at += spans[i] ?? 0;
    if (splitsScalar(text, at)) return plainSpans(text);
  }
  return spans;
}

/** Drops word marks whose edges would split a scalar value. */
function scalarSafeMarks(text: string, marks: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < marks.length; i += 2) {
    const start = marks[i] ?? 0;
    const end = start + (marks[i + 1] ?? 0);
    if (!splitsScalar(text, start) && !splitsScalar(text, end)) out.push(start, end - start);
  }
  return out;
}

/** Highlights splits on LF and drops a trailing CR; so do we. */
const splitLines = (text: string): string[] => text.split(/\r?\n/);

export function resolveLang(opts: { lang?: string | undefined; name?: string | undefined }): string {
  const label = opts.lang?.trim().toLowerCase();
  if (label && isSupportedLanguage(label)) return label;
  if (opts.name) {
    const fromName = getFiletypeFromFileName(opts.name);
    if (fromName && isSupportedLanguage(fromName)) return fromName;
  }
  return "text";
}

const hasNul = (text: string) => text.includes("\u0000");

// ---------------------------------------------------------------------------------------------
// Cache: content hash -> tokens. LRU by insertion order, bounded by entries and by serialized size.
// ---------------------------------------------------------------------------------------------
export class TokenCache<V> {
  private readonly map = new Map<string, { value: V; size: number }>();
  private bytes = 0;
  hits = 0;
  misses = 0;

  constructor(
    readonly maxEntries = 512,
    readonly maxBytes = 64 * 1024 * 1024,
  ) {}

  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }

  set(key: string, value: V, size: number): void {
    const old = this.map.get(key);
    if (old) {
      this.bytes -= old.size;
      this.map.delete(key);
    }
    if (size > this.maxBytes) return;
    this.map.set(key, { value, size });
    this.bytes += size;
    for (const [k, e] of this.map) {
      if (this.map.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.map.delete(k);
      this.bytes -= e.size;
    }
  }

  get size(): number {
    return this.map.size;
  }
}

/** Cached result with its serialized size, so a per-call byte budget never recomputes tokens. */
type Sized<T> = { tokens: T | null; bytes: number };
const codeCache = new TokenCache<Sized<CodeTokens>>();
const diffCache = new TokenCache<Sized<DiffTokens>>();

function sized<T>(tokens: T | null): Sized<T> {
  return { tokens, bytes: tokens ? utf8.encode(JSON.stringify(tokens)).length : 0 };
}

export interface BudgetOptions {
  /** Max UTF-8 bytes of the serialized tokens; default LIMITS.tokenBytes. Over it, the result is null. */
  maxBytes?: number;
}

function withinBudget<T>(entry: Sized<T>, opts: BudgetOptions): T | null {
  return entry.tokens && entry.bytes <= Math.min(opts.maxBytes ?? LIMITS.tokenBytes, LIMITS.tokenBytes) ? entry.tokens : null;
}

/** For tests and `bosun status`-style reporting. */
export function cacheStats() {
  return {
    code: { entries: codeCache.size, hits: codeCache.hits, misses: codeCache.misses },
    diff: { entries: diffCache.size, hits: diffCache.hits, misses: diffCache.misses },
  };
}

// ---------------------------------------------------------------------------------------------
// Files and code blocks.
// ---------------------------------------------------------------------------------------------
function flagsOf(t: ThemedToken): number {
  return (t.fontStyle ?? 0) & 3;
}

/**
 * Tokens for one text (a file preview or a completed code block), light and dark in one table.
 * Returns null when the text is binary or over the limits: clients then show plain text.
 */
export function highlightCode(input: { text: string; lang?: string; name?: string }, opts: BudgetOptions = {}): CodeTokens | null {
  const { text } = input;
  if (hasNul(text) || utf8.encode(text).length > LIMITS.fileBytes) return null;
  const lang = resolveLang(input);
  const hash = sourceHash(text);
  const key = contentHash("code", ENGINE, THEME_ID, lang, text);
  const cached = codeCache.get(key);
  if (cached !== undefined) return withinBudget(cached, opts);

  let result: CodeTokens | null = null;
  const lines = splitLines(text);
  if (lines.length <= LIMITS.fileLines) {
    const styles = new Styles();
    let tokens: ThemedToken[][] = [];
    if (lang !== "text") {
      try {
        tokens = codeToTokens(text, { lang: lang as Lang, theme: berthTheme, tokenizeMaxLineLength: LIMITS.fileLineLength }).tokens;
      } catch {
        // A highlighter error leaves the original source available as plain text.
        return null;
      }
    }
    result = {
      v: 0,
      t: "code",
      engine: ENGINE,
      theme: THEME_ID,
      lang,
      hash,
      base: BASE,
      styles: styles.list,
      lines: lines.map((line, i) => {
        const toks = tokens[i];
        if (!toks || toks.map((t) => t.content).join("") !== line) return [line, plainSpans(line)];
        const spans: number[] = [];
        for (const t of toks) push(spans, t.content.length, styles.of(paletteKeyOf(t.color), flagsOf(t)));
        return [line, scalarSafeSpans(line, spans)];
      }),
    };
  }
  const entry = sized(readCodeTokens(result) ? result : null);
  codeCache.set(key, entry, entry.bytes + 16);
  return withinBudget(entry, opts);
}

/**
 * Tokens for the closed fenced code blocks of a completed message (plan §7.13: streaming blocks
 * stay plain until the record is final). Blocks are enumerated with the protocol's shared
 * `fencedCodeBlocks` (quotes and list items included), so `block` names the same block on every
 * client. Only closed blocks with a recognised language label get tokens; `hash` binds each to
 * its exact block text.
 */
export function highlightCodeBlocks(markdown: string, opts: BudgetOptions = {}): { block: number; tokens: CodeTokens }[] {
  const out: { block: number; tokens: CodeTokens }[] = [];
  for (const block of fencedCodeBlocks(markdown)) {
    const tokens = highlightBlock(block, opts);
    if (tokens) out.push({ block: block.index, tokens });
  }
  return out;
}

function highlightBlock(block: FencedBlock, opts: BudgetOptions): CodeTokens | null {
  if (!block.closed || !block.label) return null;
  const lang = resolveLang({ lang: block.label });
  return lang === "text" ? null : highlightCode({ text: block.text, lang }, opts);
}

// ---------------------------------------------------------------------------------------------
// Diffs.
// ---------------------------------------------------------------------------------------------
let themeRegistered = false;
let highlighterPromise: Promise<DiffsHighlighter> | null = null;

function highlighter(): Promise<DiffsHighlighter> {
  if (!themeRegistered) {
    registerCustomTheme(THEME_NAME, () => Promise.resolve(berthTheme), "zed");
    themeRegistered = true;
  }
  highlighterPromise ??= getSharedHighlighter({ themes: [THEME_NAME], langs: ["text"], preferredHighlighter: "highlights" }).catch(
    (e: unknown) => {
      highlighterPromise = null;
      throw e;
    },
  );
  return highlighterPromise;
}

type HastNode = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HastNode[] };

interface Segment {
  text: string;
  style: number;
  mark: boolean;
}

function styleOf(css: unknown, styles: Styles): number {
  if (typeof css !== "string") return 0;
  let color: string | undefined;
  let flags = 0;
  for (const decl of css.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim();
    const value = decl.slice(i + 1).trim();
    if (prop === "color") color = value;
    else if (prop === "font-style" && value === "italic") flags |= 1;
    else if (prop === "font-weight" && (value === "bold" || Number(value) >= 600)) flags |= 2;
  }
  return styles.of(paletteKeyOf(color), flags);
}

/** Flattens one rendered line (Pierre's HAST) into styled segments; `data-diff-span` marks changed words. */
function segments(node: HastNode | undefined, styles: Styles, out: Segment[], style = 0, mark = false): Segment[] {
  if (!node) return out;
  if (node.type === "text") {
    if (node.value) out.push({ text: node.value, style, mark });
    return out;
  }
  const props = node.properties ?? {};
  const nextMark = mark || "data-diff-span" in props;
  const nextStyle = props.style !== undefined ? styleOf(props.style, styles) : style;
  for (const child of node.children ?? []) segments(child, styles, out, nextStyle, nextMark);
  return out;
}

function row(type: DiffRow[0], node: HastNode | undefined, fallback: string, styles: Styles): DiffRow {
  const text = fallback.replace(/\r?\n$/, "");
  const segs = segments(node, styles, []);
  if (segs.map((s) => s.text).join("") !== text) return [type, text, plainSpans(text)];
  const spans: number[] = [];
  const marks: number[] = [];
  let at = 0;
  for (const s of segs) {
    push(spans, s.text.length, s.style);
    if (s.mark) {
      const n = marks.length;
      if (n >= 2 && (marks[n - 2] ?? 0) + (marks[n - 1] ?? 0) === at) marks[n - 1] = (marks[n - 1] ?? 0) + s.text.length;
      else marks.push(at, s.text.length);
    }
    at += s.text.length;
  }
  const safeSpans = scalarSafeSpans(text, spans);
  const safeMarks = scalarSafeMarks(text, marks);
  return safeMarks.length > 0 ? [type, text, safeSpans, safeMarks] : [type, text, safeSpans];
}

function totalRows(files: FileDiffMetadata[]): number {
  let n = 0;
  for (const fd of files) n += rowCount(fd);
  return n;
}

function rowCount(fd: FileDiffMetadata): number {
  let n = 0;
  for (const h of fd.hunks) for (const c of h.hunkContent) n += c.type === "context" ? c.lines : c.deletions + c.additions;
  return n;
}

async function diffFile(fd: FileDiffMetadata, styles: Styles): Promise<DiffFile> {
  const lang = fd.lang ?? resolveLang({ name: fd.name });
  const plain = lang === "text" || rowCount(fd) > LIMITS.diffHighlightRows;
  const hl = await highlighter();
  if (!plain) await hl.loadLanguages([lang]);
  const rendered = renderDiffWithHighlighter(
    fd,
    hl,
    {
      theme: THEME_NAME,
      useTokenTransformer: false,
      tokenizeMaxLineLength: LIMITS.diffLineLength,
      lineDiffType: "word-alt",
      maxLineDiffLength: LIMITS.wordDiffLineLength,
    },
    { forcePlainText: plain },
  );
  const del = rendered.code.deletionLines as (HastNode | undefined)[];
  const add = rendered.code.additionLines as (HastNode | undefined)[];
  const hunks = fd.hunks.map((h): DiffHunk => {
    const rows: DiffRow[] = [];
    for (const c of h.hunkContent) {
      if (c.type === "context") {
        for (let k = 0; k < c.lines; k++) {
          const i = c.additionLineIndex + k;
          rows.push(row("c", add[i], fd.additionLines[i] ?? "", styles));
        }
      } else {
        for (let k = 0; k < c.deletions; k++) {
          const i = c.deletionLineIndex + k;
          rows.push(row("-", del[i], fd.deletionLines[i] ?? "", styles));
        }
        for (let k = 0; k < c.additions; k++) {
          const i = c.additionLineIndex + k;
          rows.push(row("+", add[i], fd.additionLines[i] ?? "", styles));
        }
      }
    }
    const out: DiffHunk = { old: [h.deletionStart, h.deletionCount], new: [h.additionStart, h.additionCount], before: h.collapsedBefore, rows };
    const context = h.hunkContext?.trim();
    if (context) out.context = context;
    if (h.noEOFCRDeletions || h.noEOFCRAdditions) {
      out.noEol = { ...(h.noEOFCRDeletions ? { old: true as const } : {}), ...(h.noEOFCRAdditions ? { new: true as const } : {}) };
    }
    return out;
  });
  const file: DiffFile = { name: fd.name, type: fd.type, lang: plain ? "text" : lang, hunks };
  if (fd.prevName !== undefined && fd.prevName !== fd.name) file.prevName = fd.prevName;
  if (plain) file.plain = true;
  return file;
}

async function buildDiff(hash: string, files: FileDiffMetadata[]): Promise<DiffTokens> {
  const styles = new Styles();
  const out: DiffFile[] = [];
  for (const fd of files) out.push(await diffFile(fd, styles));
  return { v: 0, t: "diff", engine: ENGINE, theme: THEME_ID, hash, base: BASE, styles: styles.list, files: out };
}

/**
 * Tokens for a unified patch (one or more files), as Codex/Claude `file_change` items carry it.
 * Returns null for an empty, binary or oversized patch.
 */
export async function highlightPatch(patch: string, opts: BudgetOptions = {}): Promise<DiffTokens | null> {
  const key = contentHash("patch", ENGINE, THEME_ID, patch);
  const cached = diffCache.get(key);
  if (cached !== undefined) return withinBudget(cached, opts);
  let result: DiffTokens | null = null;
  if (!hasNul(patch) && utf8.encode(patch).length <= LIMITS.patchBytes) {
    try {
      const source = preparePatchSource(patch);
      const files = source ? parsePatchFiles(patch, undefined, true).flatMap(p => p.files) : [];
      if (source && files.length === source.fileTypes.length && totalRows(files) <= LIMITS.diffRows) {
        // A unified diff can identify new/deleted files with /dev/null and no Git mode header.
        for (const [i, file] of files.entries()) file.type = source.fileTypes[i]!;
        const tokens = readDiffTokens(await buildDiff(sourceHash(patch), files));
        if (tokens && source.matches(tokens)) result = tokens;
      }
    } catch {
      // Optional tokens should never break a file_change record.
    }
  }
  const entry = sized(result);
  diffCache.set(key, entry, entry.bytes + 16);
  return withinBudget(entry, opts);
}

/** Tokens for a diff computed from two versions of one file (null = absent: a new or deleted file). */
export async function highlightFileDiff(
  before: { name: string; text: string } | null,
  after: { name: string; text: string } | null,
  opts: BudgetOptions = {},
): Promise<DiffTokens | null> {
  if (!before && !after) return null;
  for (const side of [before, after]) {
    if (side && (hasNul(side.text) || utf8.encode(side.text).length > LIMITS.fileBytes
      || splitLines(side.text).length > LIMITS.fileLines)) return null;
  }
  let hash: string;
  try {
    hash = fileDiffHash(before, after);
  } catch {
    return null;
  }
  const key = contentHash("pair", ENGINE, THEME_ID, hash);
  const cached = diffCache.get(key);
  if (cached !== undefined) return withinBudget(cached, opts);

  let result: DiffTokens | null = null;
  try {
    const fd = parseDiffFromFile(
      before ? { name: before.name, contents: before.text } : null,
      after ? { name: after.name, contents: after.text } : null,
      undefined, true,
    );
    if (totalRows([fd]) <= LIMITS.diffRows) {
      // An empty file still exists. The absence of a side alone means new/deleted.
      if (before && after && before.name === after.name) fd.type = "change";
      const tokens = readDiffTokens(await buildDiff(hash, [fd]));
      if (tokens && fileDiffTokensMatch(tokens, before, after)) result = tokens;
    }
  } catch {
    // Content that the diff renderer cannot represent stays plain.
  }
  const entry = sized(result);
  diffCache.set(key, entry, entry.bytes + 16);
  return withinBudget(entry, opts);
}

// ---------------------------------------------------------------------------------------------
// Attaching tokens to record bodies (protocol §3.5 "Where tokens travel"). Tokens are optional:
// each is added only while the whole body stays within the record budget; otherwise it is omitted
// and clients show plain text. Never throws on content; the body is returned unchanged if nothing fits.
// ---------------------------------------------------------------------------------------------
const bodyBytes = (body: unknown) => canonicalBytes(body).length;

/** `file_change`: `data.changes[i].tokens` for each change's `diff`, in order, within the budget. */
export async function attachDiffTokens(body: RecordBody, maxBodyBytes: number = LIMITS.recordBodyBytes): Promise<RecordBody> {
  if (body.kind !== "file_change" || !Array.isArray(body.data.changes)) return body;
  const changes: unknown[] = body.data.changes.map((change: unknown) => {
    if (!change || typeof change !== "object" || !("tokens" in change)) return change;
    const { tokens: _drop, ...rest } = change;
    return rest;
  });
  const out: RecordBody = { ...body, data: { ...body.data, changes } };
  let room = Math.min(maxBodyBytes, LIMITS.recordBodyBytes) - bodyBytes(out);
  const fieldBytes = ',"tokens":'.length;
  for (const [index, change] of changes.entries()) {
    if (!(room > fieldBytes)) break;
    if (!change || typeof change !== "object" || !("diff" in change) || typeof change.diff !== "string" || !change.diff) continue;
    const tokens = await highlightPatch(change.diff, { maxBytes: room - fieldBytes });
    if (!tokens) continue;
    const bytes = fieldBytes + bodyBytes(tokens);
    if (bytes > room) continue;
    changes[index] = { ...change, tokens };
    room -= bytes;
  }
  return out;
}

/** Completed assistant_message: highlight only closed labelled fences that fit the record. */
export function attachCodeTokens(body: RecordBody, maxBodyBytes: number = LIMITS.recordBodyBytes): RecordBody {
  if (body.kind !== "assistant_message") return body;
  const { code: _drop, ...data } = body.data;
  const out: RecordBody = { ...body, data };
  if (body.status !== "completed" || typeof data.text !== "string") return out;
  let room = Math.min(maxBodyBytes, LIMITS.recordBodyBytes) - bodyBytes(out) - ',"code":[]'.length;
  if (!(room > 0)) return out;
  const code: { block: number; tokens: CodeTokens }[] = [];
  for (const block of fencedCodeBlocks(data.text)) {
    if (room <= 0) break;
    const tokens = highlightBlock(block, { maxBytes: room });
    if (!tokens) continue;
    const entry = { block: block.index, tokens };
    const bytes = bodyBytes(entry) + (code.length > 0 ? 1 : 0);
    if (bytes > room) continue;
    code.push(entry);
    room -= bytes;
  }
  return code.length > 0 ? { ...out, data: { ...data, code } } : out;
}
