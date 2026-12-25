// Syntax colours for fenced code in messages (#578; Orca's incremental-syntax-tokenizer ideas on
// highlight.js through lowlight, which the file preview already uses). Pure functions, no UI:
//  - a finished block is tokenised whole, in one pass, and remembered by (language, text) in a
//    size-bounded LRU, so a row that scrolls back into view paints in colour without tokenising
//    again, and what stays on screen never depends on how the stream was cut;
//  - a block still being written keeps a per-block progress as a preview: the lines already finished
//    are never tokenised again, each chunk tokenises only the lines completed since the last one, and
//    the unterminated last line stays plain until its newline arrives;
//  - at most MAX_HIGHLIGHT_CHARS of a block are coloured (the rest is plain), and a line longer than
//    MAX_LINE is plain on its own (Berth's `tokenizeMaxLineLength`).
// highlight.js cannot resume from a saved grammar state, so a live segment is committed only when it
// ends in the root state (no multi-line comment or string is open, read from the tree); until then the
// lines since the last commit are tokenised together again, but never more than MAX_OPEN_CHARS of
// them: past that they stay plain until the construct closes. Grammars whose state is not visible in
// the tree (YAML block scalars, <script> in HTML, ...) never commit live text.
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { createLowlight } from "lowlight";

/** What a token is coloured as: the `--syntax-*` colours, and the diff tokens for `+` / `-` lines. */
export type SyntaxKind = "comment" | "string" | "number" | "keyword" | "title" | "attr" | "add" | "del";
/** A piece of the source in one colour (no kind: the code's own ink). Newlines stay inside the text. */
export type CodeRun = { text: string; kind?: SyntaxKind | undefined };

export const MAX_HIGHLIGHT_CHARS = 50_000;
const MAX_LINE = 1_000;
const MAX_FINISHED_ENTRIES = 128;
const MAX_FINISHED_CHARS = 1_000_000;
const MAX_PROGRESS_ENTRIES = 24;

const lowlight = createLowlight({
  bash, c, cpp, csharp, css, diff, dockerfile, go, ini, java, javascript, json, kotlin, markdown, php, python, ruby,
  rust, scss, shell, sql, swift, typescript, xml, yaml,
});

// hljs scope names (the `hljs-` class without its prefix) to the colour kinds. Operators and
// punctuation keep the code's own ink, which also keeps the span count down.
const KIND: Record<string, SyntaxKind> = {
  comment: "comment", quote: "comment", doctag: "comment",
  string: "string", regexp: "string", symbol: "string", "template-string": "string", "meta-string": "string",
  number: "number",
  keyword: "keyword", built_in: "keyword", type: "keyword", literal: "keyword", "selector-tag": "keyword", meta: "keyword",
  title: "title", section: "title", class: "title", function: "title",
  attr: "attr", attribute: "attr", property: "attr", tag: "attr", name: "attr", variable: "attr", "template-variable": "attr",
  "selector-class": "attr", "selector-id": "attr", "selector-attr": "attr",
  addition: "add", deletion: "del",
};

// Fence tags that highlight.js does not know under that name, or that are not worth guessing at.
const TAG_ALIAS: Record<string, string> = {
  mts: "typescript", cts: "typescript", tsx: "typescript", jsx: "javascript", mjs: "javascript", cjs: "javascript", node: "javascript",
  jsonc: "json", json5: "json", golang: "go", zsh: "bash", console: "shell", "shell-session": "shell",
  vue: "xml", svg: "xml", html: "xml", plist: "xml", patch: "diff", toml: "ini", "c++": "cpp", cc: "cpp", hpp: "cpp", h: "c", cs: "csharp",
  kt: "kotlin", rb: "ruby", md: "markdown",
};

/** The highlight.js language for a fence tag, or undefined when there is none (the block stays plain). */
export function resolveLanguage(tag: string | undefined): string | undefined {
  const key = tag?.trim().toLowerCase();
  if (!key) return;
  const name = TAG_ALIAS[key] ?? key;
  return lowlight.registered(name) ? name : undefined;
}

/** The highlight.js language of a file, by its name. */
export function languageOfPath(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (/^(?:dockerfile|containerfile)(?:\.|$)/.test(name)) return "dockerfile";
  if (/^\.(?:bash|zsh)(?:rc|_profile|env)$|^\.profile$/.test(name)) return "bash";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? resolveLanguage(FILE_TAG[name.slice(dot + 1)] ?? name.slice(dot + 1)) : undefined;
}

/** The endings that highlight.js does not know. */
const FILE_TAG: Record<string, string> = { htm: "xml", cfg: "ini", conf: "ini", env: "ini" };

const LABELS: Record<string, string> = {
  ts: "TypeScript", typescript: "TypeScript", mts: "TypeScript", cts: "TypeScript", tsx: "TSX",
  js: "JavaScript", javascript: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", node: "JavaScript", jsx: "JSX",
  json: "JSON", jsonc: "JSON", json5: "JSON5", py: "Python", python: "Python", go: "Go", golang: "Go", rs: "Rust", rust: "Rust",
  sh: "Shell", bash: "Bash", zsh: "Zsh", fish: "Fish", shell: "Shell", console: "Console", "shell-session": "Console",
  css: "CSS", scss: "SCSS", less: "Less", html: "HTML", xml: "XML", svg: "SVG", vue: "Vue", sql: "SQL",
  yml: "YAML", yaml: "YAML", toml: "TOML", ini: "INI", diff: "Diff", patch: "Diff", md: "Markdown", markdown: "Markdown",
  swift: "Swift", kt: "Kotlin", kotlin: "Kotlin", java: "Java", c: "C", h: "C", cpp: "C++", "c++": "C++", cc: "C++", hpp: "C++",
  cs: "C#", csharp: "C#", rb: "Ruby", ruby: "Ruby", php: "PHP", dockerfile: "Dockerfile", docker: "Dockerfile",
  graphql: "GraphQL", lua: "Lua", text: "Text", txt: "Text", plaintext: "Text", plain: "Text",
};

/** The language as a person writes it ("TypeScript" for `ts`); an unknown tag is shown as written. */
export function codeLanguageLabel(tag: string): string {
  return LABELS[tag.trim().toLowerCase()] ?? tag.trim();
}

type HastNode = ReturnType<typeof lowlight.highlight>["children"][number];

function kindOf(classes: unknown, inherited: SyntaxKind | undefined): SyntaxKind | undefined {
  if (Array.isArray(classes)) {
    for (const name of classes) {
      const kind = typeof name === "string" && name.startsWith("hljs-") ? KIND[name.slice(5)] : undefined;
      if (kind) return kind;
    }
  }
  return inherited;
}

function textOf(node: HastNode): string {
  if (node.type === "text") return node.value;
  return node.type === "element" ? node.children.map(textOf).join("") : "";
}

function push(runs: CodeRun[], text: string, kind: SyntaxKind | undefined) {
  if (!text) return;
  const last = runs[runs.length - 1];
  if (last && last.kind === kind) last.text += text;
  else runs.push({ text, kind });
}

function collect(node: HastNode, runs: CodeRun[], inherited: SyntaxKind | undefined) {
  if (node.type === "text") push(runs, node.value, inherited);
  else if (node.type === "element") {
    const kind = kindOf(node.properties.className, inherited);
    for (const child of node.children) collect(child, runs, kind);
  }
}

/** One piece through highlight.js: its runs, and whether it ended in the root state (nothing
 * multi-line left open, so the next piece can start fresh). A grammar that throws or rewrites the
 * text leaves the piece plain. */
function tokenizeOnce(language: string, text: string): { runs: CodeRun[]; closed: boolean } {
  if (!text) return { runs: [], closed: true };
  try {
    const tree = lowlight.highlight(language, text);
    const runs: CodeRun[] = [];
    for (const child of tree.children) collect(child, runs, undefined);
    // The runs must be exactly the source: otherwise the grammar rewrote something, and plain is the honest answer.
    if (runs.map((run) => run.text).join("") !== text) return { runs: [{ text }], closed: true };
    const last = tree.children[tree.children.length - 1];
    return { runs, closed: !(last && last.type === "element" && textOf(last).includes("\n")) };
  } catch {
    return { runs: [{ text }], closed: true };
  }
}

/** A text through highlight.js, except that a line over MAX_LINE is one plain run of its own (Berth's
 * `tokenizeMaxLineLength`): the lines around it are still coloured. */
function tokenize(language: string, text: string): { runs: CodeRun[]; closed: boolean } {
  const runs: CodeRun[] = [];
  let closed = true;
  let from = 0;
  let piece = 0;
  const flush = (end: number) => {
    if (end <= piece) return;
    const done = tokenizeOnce(language, text.slice(piece, end));
    for (const run of done.runs) push(runs, run.text, run.kind);
    closed = done.closed;
  };
  while (from < text.length) {
    const newline = text.indexOf("\n", from);
    const to = newline < 0 ? text.length : newline + 1;
    if (to - from - (newline < 0 ? 0 : 1) > MAX_LINE) {
      flush(from);
      push(runs, text.slice(from, to), undefined);
      piece = to;
      closed = true;
    }
    from = to;
  }
  flush(text.length);
  return { runs, closed };
}

/** `push` that leaves the runs it was given alone (the array is a copy, its objects may be shared). */
function pushShared(runs: CodeRun[], text: string, kind: SyntaxKind | undefined) {
  if (!text) return;
  const last = runs[runs.length - 1];
  if (last && last.kind === kind) runs[runs.length - 1] = { text: last.text + text, kind };
  else runs.push({ text, kind });
}

// Finished blocks by language and text, bounded by entries and by characters.
const finished = new Map<string, { runs: CodeRun[]; size: number }>();
let finishedChars = 0;

function remember(key: string, runs: CodeRun[], size: number) {
  const old = finished.get(key);
  if (old) {
    finishedChars -= old.size;
    finished.delete(key);
  }
  finished.set(key, { runs, size });
  finishedChars += size;
  for (const [oldest, entry] of finished) {
    if (finished.size <= MAX_FINISHED_ENTRIES && finishedChars <= MAX_FINISHED_CHARS) break;
    finishedChars -= entry.size;
    finished.delete(oldest);
  }
}

// Blocks still being written: what has been tokenised and committed so far.
type Progress = { language: string; committed: string; runs: CodeRun[] };
const progress = new Map<string, Progress>();

/** Counts the tokenising passes the module has made, for tests (a finished block repainted from the cache adds none). */
export const highlightStats = { passes: 0, passChars: 0 };

export type HighlightOptions = {
  /** The block is still being written: its unterminated last line stays plain. */
  live?: boolean;
  /** Names the block, so a live one tokenises only what is new since the last call. */
  key?: string;
};

/** The runs of a code block: coloured when its language is known, one plain run otherwise. */
export function highlightCode(code: string, tag: string | undefined, options: HighlightOptions = {}): CodeRun[] {
  if (!code) return [];
  const language = resolveLanguage(tag);
  if (!language) return [{ text: code }];
  // Only the start of a very long block is coloured, cut at a line end.
  let head = code;
  if (code.length > MAX_HIGHLIGHT_CHARS) head = code.slice(0, code.lastIndexOf("\n", MAX_HIGHLIGHT_CHARS) + 1);
  // A block still being written leaves its last, unterminated line plain.
  const body = options.live ? head.slice(0, head.lastIndexOf("\n") + 1) : head;
  const runs = colour(language, body, options);
  pushShared(runs, code.slice(body.length), undefined);
  return runs;
}

// Grammars whose state is not in a span of the tree (a YAML block scalar, a <script> body, an inline
// fence), so "ended in the root state" cannot be read from it: their live text is never committed.
const CONTEXTUAL = new Set(["yaml", "xml", "markdown", "php"]);
// What a live block may leave uncommitted (an open comment or string, or any contextual text) and still
// have tokenised again for each chunk; beyond it the open lines stay plain until the construct closes.
export const MAX_OPEN_CHARS = 2_000;

function colour(language: string, body: string, options: HighlightOptions): CodeRun[] {
  const { key, live } = options;
  if (!body) return [];
  if (!live) {
    // A finished block is tokenised whole, in one pass, whatever the stream did before: what a live
    // block committed piece by piece is only a preview, so the colours that stay are the whole text's.
    const cacheKey = `${language}\n${body}`;
    const hit = finished.get(cacheKey);
    if (hit) {
      // Mark it recently used.
      finished.delete(cacheKey);
      finished.set(cacheKey, hit);
      return hit.runs.slice();
    }
    if (key) progress.delete(key);
    const runs = tokenizeSegment(language, body).runs;
    remember(cacheKey, runs.slice(), body.length);
    return runs;
  }
  let state = key ? progress.get(key) : undefined;
  if (state && (state.language !== language || !body.startsWith(state.committed))) state = undefined;
  if (!state) state = { language, committed: "", runs: [] };
  const pending = body.slice(state.committed.length);
  let open: CodeRun[] = [];
  let tail = "";
  if (pending) {
    if (pending.length > MAX_OPEN_CHARS) tail = pending;
    else {
      const done = tokenizeSegment(language, pending);
      if (done.closed && !CONTEXTUAL.has(language)) {
        for (const run of done.runs) pushShared(state.runs, run.text, run.kind);
        state.committed = body;
      } else open = done.runs;
    }
  }
  if (key) {
    progress.delete(key);
    progress.set(key, state);
    for (const [oldest] of progress) {
      if (progress.size <= MAX_PROGRESS_ENTRIES) break;
      progress.delete(oldest);
    }
  }
  const runs = state.runs.slice();
  for (const run of open) pushShared(runs, run.text, run.kind);
  pushShared(runs, tail, undefined);
  return runs;
}

function tokenizeSegment(language: string, text: string) {
  highlightStats.passes++;
  highlightStats.passChars += text.length;
  return tokenize(language, text);
}

/** Forgets every remembered block (tests). */
export function resetHighlightMemory() {
  finished.clear();
  finishedChars = 0;
  progress.clear();
}

/** The runs of the first `lines` lines of a text (no line break after the last one). */
export function takeLines(runs: CodeRun[], lines: number): CodeRun[] {
  const out: CodeRun[] = [];
  let newlines = 0;
  for (const run of runs) {
    let end = -1;
    for (let from = 0; ;) {
      const at = run.text.indexOf("\n", from);
      if (at < 0) break;
      if (++newlines === lines) {
        end = at;
        break;
      }
      from = at + 1;
    }
    if (end >= 0) {
      // A CRLF text ends its last line before the `\r` too.
      const kept = run.text.slice(0, run.text[end - 1] === "\r" ? end - 1 : end);
      if (kept) out.push({ ...run, text: kept });
      else if (end === 0 && out.length) {
        const last = out[out.length - 1]!;
        if (last.text.endsWith("\r")) out[out.length - 1] = { ...last, text: last.text.slice(0, -1) };
      }
      return out;
    }
    out.push(run);
  }
  return out;
}

/** How many lines a block of code has (the code has no final line break). */
export function countLines(code: string): number {
  let n = 1;
  for (let at = code.indexOf("\n"); at >= 0; at = code.indexOf("\n", at + 1)) n++;
  return n;
}

/** The runs of each line. A run that goes over a line break is in both lines. */
export function runsByLine(runs: readonly CodeRun[]): CodeRun[][] {
  const lines: CodeRun[][] = [[]];
  for (const { text, kind } of runs) {
    for (const [index, part] of text.split("\n").entries()) {
      if (index > 0) lines.push([]);
      if (part) lines[lines.length - 1]!.push({ text: part, kind });
    }
  }
  return lines;
}
