// How one runtime warning reads in the opened 配置警告 group (ui/cards/WarningGroup.tsx): a title, a description, and, for the
// runtime's "scope (path): `key` is ignored." shape, each key once and the file once. Pure text work, in the runtime's own
// words and language: nothing is translated, nothing is parsed as Markdown or a link; the one rule is the backtick span
// (`like this`), drawn as inline code without its backticks. Every piece remembers where it sits in the original string, so a
// selection copies the original text, backticks and all (`rawFor`). Each pass is linear in the text, however long it is.

/** A run of one look. `from`..`to` is its place in the original string; `at` is where `text` starts there when `text` is that
 * text unchanged (a code span's content, a plain run), -1 when it was changed (a home directory shown as ~) or is only a join. */
export type Span = { text: string; mono: boolean; from: number; to: number; at: number };

const BOUNDARY_BEFORE = /[\s("'`<[{]/;
const BOUNDARY_AFTER = /[\s)\]}>"'`,;:]/;

/** `home` as a prefix to cut: an absolute directory with no trailing slash, never the root. Anything else is not a home. */
function homeOf(home: string | undefined): string {
  if (typeof home !== "string" || !home.startsWith("/") || home.startsWith("//") || /[\u0000-\u001F\u007F]/.test(home)) return "";
  const clean = home.replace(/\/+$/, "");
  return clean.length > 1 ? clean : "";
}

/** `text` cut where the writer's home is shown as ~ (see `tildeHome`): each cut keeps its place in `text`. */
function tildeSegments(text: string, home: string | undefined, before: string): { text: string; from: number; to: number; changed: boolean }[] {
  const prefix = homeOf(home);
  if (!prefix || !text.includes(prefix)) return text ? [{ text, from: 0, to: text.length, changed: false }] : [];
  const out: { text: string; from: number; to: number; changed: boolean }[] = [];
  let from = 0;
  for (let at = text.indexOf(prefix); at !== -1; at = text.indexOf(prefix, at + prefix.length)) {
    const prev = at === 0 ? before : text[at - 1]!;
    const next = text[at + prefix.length];
    const starts = prev === "" || BOUNDARY_BEFORE.test(prev);
    const dot = next === "." && (at + prefix.length + 1 >= text.length || /\s/.test(text[at + prefix.length + 1]!));
    const ends = next === undefined || next === "/" || BOUNDARY_AFTER.test(next) || dot;
    if (!starts || !ends) continue;
    if (at > from) out.push({ text: text.slice(from, at), from, to: at, changed: false });
    out.push({ text: "~", from: at, to: at + prefix.length, changed: true });
    from = at + prefix.length;
  }
  if (from < text.length) out.push({ text: text.slice(from), from, to: text.length, changed: false });
  return out;
}

/**
 * Shows the writer's home directory as ~, only where a path token starts with it: at the start of the text, after white space or
 * an opening bracket or quote, and ending the token (a slash, white space, a closing bracket, a quote, or a punctuation mark
 * that ends it). `home` is what the writing machine reported; without one the text is returned as it is. `before` is the
 * character in the original that precedes `text`.
 */
export function tildeHome(text: string, home: string | undefined, before = ""): string {
  return tildeSegments(text, home, before).map(segment => segment.text).join("");
}

type Piece = { code: boolean; from: number; to: number; /** A code span's content. */ cFrom: number; cTo: number };

/**
 * The text as plain runs and code spans. A run of N backticks opens a span that the next run of exactly N closes (so a
 * double-backtick span can hold a single one); a run that never closes, or closes on nothing but white space, is plain text.
 */
export function pieces(raw: string): Piece[] {
  const runs: { at: number; len: number }[] = [];
  for (let i = 0; i < raw.length;) {
    if (raw[i] !== "`") { i++; continue; }
    let j = i;
    while (raw[j] === "`") j++;
    runs.push({ at: i, len: j - i });
    i = j;
  }
  if (!runs.length) return raw ? [{ code: false, from: 0, to: raw.length, cFrom: 0, cTo: raw.length }] : [];
  // The next run of the same length after each run, found in one pass from the end.
  const next: number[] = new Array(runs.length).fill(-1);
  const latest = new Map<number, number>();
  for (let r = runs.length - 1; r >= 0; r--) {
    next[r] = latest.get(runs[r]!.len) ?? -1;
    latest.set(runs[r]!.len, r);
  }
  const out: Piece[] = [];
  let plain = 0;
  const flush = (to: number) => { if (to > plain) out.push({ code: false, from: plain, to, cFrom: plain, cTo: to }); };
  for (let r = 0; r < runs.length; r++) {
    const open = runs[r]!;
    if (open.at < plain) continue;
    const close = next[r] !== -1 ? runs[next[r]!]! : undefined;
    if (!close) continue;
    const cFrom = open.at + open.len;
    if (!raw.slice(cFrom, close.at).trim()) continue;
    flush(open.at);
    out.push({ code: true, from: open.at, to: close.at + close.len, cFrom, cTo: close.at });
    plain = close.at + close.len;
  }
  flush(raw.length);
  return out;
}

/** Where the sentences are: `[from, to)` in the original, trimmed. A sentence ends at . ! ? followed by white space or the end
 * (at 。！？ at once), or at a line break, never inside a code span or parentheses (a path with a dot is not a sentence). */
function sentences(raw: string, parts: readonly Piece[]): [number, number][] {
  const out: [number, number][] = [];
  let start = 0;
  let depth = 0;
  const end = (to: number) => {
    let a = start;
    let b = to;
    while (a < b && /\s/.test(raw[a]!)) a++;
    while (b > a && /\s/.test(raw[b - 1]!)) b--;
    if (b > a) out.push([a, b]);
    start = to;
  };
  for (const piece of parts) {
    if (piece.code) continue;
    for (let i = piece.from; i < piece.to; i++) {
      const c = raw[i]!;
      if (c === "\n") { depth = 0; end(i + 1); continue; }
      if (c === "(") depth++;
      else if (c === ")" && depth > 0) depth--;
      if (depth > 0) continue;
      if (c === "。" || c === "！" || c === "？") end(i + 1);
      else if ((c === "." || c === "!" || c === "?") && (i + 1 >= raw.length || /\s/.test(raw[i + 1]!))) end(i + 1);
    }
  }
  if (start < raw.length) end(raw.length);
  return out;
}

/** The pieces of `[from, to)`, cut at its edges. */
function within(parts: readonly Piece[], from: number, to: number): Piece[] {
  const out: Piece[] = [];
  // The pieces are in order: binary search for the first that ends after `from`.
  let low = 0;
  let high = parts.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (parts[mid]!.to <= from) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < parts.length; i++) {
    const piece = parts[i]!;
    if (piece.from >= to) break;
    if (piece.code) out.push(piece);
    else out.push({ code: false, from: Math.max(piece.from, from), to: Math.min(piece.to, to), cFrom: Math.max(piece.from, from), cTo: Math.min(piece.to, to) });
  }
  return out;
}

/** The spans of pieces: plain runs and code content, with the writer's home shown as ~ (a plain run is cut around it, so only
 * the ~ itself is a stretch that has no place of its own in the original). */
function spansOf(raw: string, parts: readonly Piece[], home: string | undefined): Span[] {
  const out: Span[] = [];
  for (const piece of parts) {
    const original = raw.slice(piece.cFrom, piece.cTo);
    if (piece.code) {
      const text = tildeHome(original, home);
      out.push({ text, mono: true, from: piece.from, to: piece.to, at: text === original ? piece.cFrom : -1 });
      continue;
    }
    for (const segment of tildeSegments(original, home, raw[piece.from - 1] ?? "")) {
      out.push({ text: segment.text, mono: false, from: piece.cFrom + segment.from, to: piece.cFrom + segment.to, at: segment.changed ? -1 : piece.cFrom + segment.from });
    }
  }
  return out;
}

const join = (groups: Span[][]): Span[] => {
  const out: Span[] = [];
  for (const spans of groups) {
    const prev = out[out.length - 1];
    const first = spans[0];
    if (prev && first) out.push({ text: " ", mono: false, from: prev.to, to: first.from, at: -1 });
    out.push(...spans);
  }
  return out;
};

/**
 * The shape "scope (path): `key`, `other` is ignored." (a runtime naming the keys of a file it did not accept). Matching runs on
 * the sentence with each code span replaced by ONE placeholder character, U+E000 (CODE below): the text is made free of U+E000
 * first (`hide`), so a placeholder is always a code span. A character of the flat text is a character of a plain run and a
 * code span is one character, so the n-th placeholder is the n-th code piece (`afterFlat` walks the pieces the same way).
 */
const CODE = "";
const ENTRY = new RegExp(`^([^\\s():${CODE}]+(?: [^\\s():${CODE}]+)?) \\(([^()]+)\\): (.+)$`, "su");
/** After the first key: more keys joined by a comma, "and" or "or", then the tail, which holds no code span. */
const KEYS = new RegExp(`^${CODE}(?:(?:, | and |, and | or |、)${CODE})*([^${CODE}]*)$`, "u");
const PATHLIKE = /[/\\~]|\.\w{1,6}$/;

type Entry = {
  scope: Span; file: Span; keys: Span[]; tail: string;
  /** Where the sentence ends in the original. */
  to: number;
  /** Where the keys start (flat index). */
  rest: number; parts: Piece[];
};

function entryOf(raw: string, parts: readonly Piece[], to: number, home: string | undefined): Entry | undefined {
  if (!parts.some(piece => piece.code)) return;
  const flat = parts.map(piece => piece.code ? CODE : raw.slice(piece.from, piece.to)).join("");
  const match = ENTRY.exec(flat);
  if (!match) return;
  const [, scope, where, rest] = match as unknown as [string, string, string, string];
  // The rest of the sentence is a first key, and what follows: `rest` begins with the placeholder of the first key.
  const keys = KEYS.exec(rest);
  if (!keys) return;
  const tail = keys[1]!.trim();
  if (tail.length > 60) return;
  const first = parts[0]!;
  if (first.code) return;
  const codes = parts.filter(piece => piece.code);
  let file: Span;
  let used = 0;
  if (where === CODE) {
    const code = codes[0]!;
    const text = tildeHome(raw.slice(code.cFrom, code.cTo), home);
    if (!PATHLIKE.test(text)) return;
    file = { text, mono: false, from: code.from, to: code.to, at: -1 };
    used = 1;
  } else {
    if (where.includes(CODE) || !PATHLIKE.test(where)) return;
    const at = flat.indexOf(`(${where}):`) + 1;
    if (at <= 0) return;
    const text = tildeHome(where, home, "(");
    file = { text, mono: false, from: first.from + at, to: first.from + at + where.length, at: text === where ? first.from + at : -1 };
  }
  const keyPieces = codes.slice(used);
  if (!keyPieces.length) return;
  return {
    scope: { text: scope, mono: false, from: first.from, to: first.from + scope.length, at: first.from },
    file, tail, to, rest: flat.length - rest.length, parts: [...parts],
    keys: keyPieces.map(code => ({ text: tildeHome(raw.slice(code.cFrom, code.cTo), home), mono: true, from: code.from, to: code.to, at: code.cFrom })),
  };
}

/** The rest of an entry's sentence from flat index `flatFrom` on, as pieces (a plain run counts a character a character, a code span one). */
function afterFlat(parts: readonly Piece[], flatFrom: number): Piece[] {
  const out: Piece[] = [];
  let flat = 0;
  for (const piece of parts) {
    if (piece.code) {
      if (flat >= flatFrom) out.push(piece);
      flat += 1;
      continue;
    }
    const length = piece.to - piece.from;
    if (flat + length > flatFrom) {
      const cut = Math.max(0, flatFrom - flat);
      out.push({ code: false, from: piece.from + cut, to: piece.to, cFrom: piece.from + cut, cTo: piece.to });
    }
    flat += length;
  }
  return out;
}

/** The scope and file of a group, drawn as one line: "user · ~/.codex/config.toml". */
export type FileGroup = {
  scope: Span;
  file: Span;
  /** Each key once, as a line: the key (mono) and, when the runtime wrote one after it, its tail ("is ignored."). */
  keys: Span[][];
};

export type WarningBlock = {
  /** The warning as the runtime wrote it. */
  raw: string;
  count: number;
  /** "2 次" when the warning repeated, else null. */
  chip: string | null;
  /** The first sentence (when it is itself a line of keys: that line without its scope and file). */
  title: Span[];
  /** The sentences that follow (empty when there is nothing). */
  description: Span[];
  /** Keys per file, one group for each scope and file, in the order they came. */
  files: FileGroup[];
  /** The files stand directly under the title (the text is only such lines, or begins with one): the description follows them. */
  filesFirst: boolean;
};

/** Control, zero-width and bidirectional-override characters, line and paragraph separators, tag characters and U+E000 (the
 * placeholder): never part of a plain line. Same set as the notice text's own (data/notice-codes.ts) plus U+061C and the tags,
 * except U+200C and U+200D (zero-width non-joiner and joiner): they carry meaning in emoji sequences and in Persian and Indic text. */
const HIDDEN = new RegExp(
  "[\\u0000-\\u0009\\u000B-\\u001F\\u007F-\\u009F\\u00AD\\u061C\\u180E\\u200B\\u200E\\u200F\\u2028-\\u202E"
  + "\\u2060-\\u206F\\uFEFF\\uFFF9-\\uFFFB\\uE000]|[\\u{E0000}-\\u{E007F}]", "gu");
/** `raw` with those characters as spaces, so every position is the same as in the original. */
const hide = (raw: string): string => raw.replace(HIDDEN, (match) => " ".repeat(match.length));

/**
 * One warning as its blocks: the title, the description, and the keys per file. A warning reaches here as one line of at most 500
 * characters (plainNoticeText), so the passes below stay small; they are linear in any case.
 */
export function parseWarning(original: string, count = 1, home?: string): WarningBlock {
  const raw = hide(original);
  const parts = pieces(raw);
  const spans = sentences(raw, parts);
  const sentenceParts = spans.map(([from, to]) => within(parts, from, to));
  const entries = sentenceParts.map((each, i) => entryOf(raw, each, spans[i]![1], home));
  // Keys are listed apart only when every such line closes the same way ("is ignored."): another tail would be lost.
  const tails = new Set(entries.filter((entry): entry is Entry => !!entry).map(entry => entry.tail.toLowerCase()));
  const listed = tails.size <= 1 ? entries : entries.map(() => undefined);
  const block: WarningBlock = { raw: original, count, chip: count > 1 ? `${count} 次` : null, title: [], description: [], files: [], filesFirst: false };
  if (!spans.length) return block;
  const first = listed[0];
  if (first) {
    // The text begins with such a line: its keys and tail are the title, its scope and file are the file line under it.
    block.title = spansOf(raw, afterFlat(first.parts, first.rest), home);
    block.filesFirst = true;
  } else block.title = spansOf(raw, sentenceParts[0]!, home);
  const description: Span[][] = [];
  const groups = new Map<string, { group: FileGroup; seen: Set<string> }>();
  const group = (entry: Entry) => {
    const id = `${entry.scope.text}\u0000${entry.file.text}`;
    let held = groups.get(id);
    if (!held) groups.set(id, held = { group: { scope: entry.scope, file: entry.file, keys: [] }, seen: new Set() });
    return held;
  };
  if (first) {
    // The keys of the first line are in the title: the same key on a later line is not printed again.
    const held = group(first);
    for (const key of first.keys) held.seen.add(key.text);
  }
  for (let i = 1; i < spans.length; i++) {
    const entry = listed[i];
    if (!entry) { description.push(spansOf(raw, sentenceParts[i]!, home)); continue; }
    const held = group(entry);
    for (const key of entry.keys) {
      if (held.seen.has(key.text)) continue;
      held.seen.add(key.text);
      held.group.keys.push(entry.tail ? [key, { text: ` ${entry.tail}`, mono: false, from: key.to, to: entry.to, at: -1 }] : [key]);
    }
  }
  block.description = join(description);
  block.files = [...groups.values()].map(held => held.group);
  return block;
}

/** The file line of a group: "user · ~/.codex/config.toml", with the places of its parts in the original. */
export const fileLine = ({ scope, file }: FileGroup): Span[] => [scope, { text: " · ", mono: false, from: scope.to, to: file.from, at: -1 }, file];

/** One drawn line of a block. */
export type BlockLine = { key: string; kind: "title" | "text" | "key" | "file"; spans: Span[] };

/** The lines of a block in the order they are drawn: the title, the description, then each file's keys and its file line (the
 * file lines come right after the title when `filesFirst`). */
export function blockLines(block: WarningBlock): BlockLine[] {
  const title: BlockLine[] = block.title.length ? [{ key: "title", kind: "title", spans: block.title }] : [];
  const text: BlockLine[] = block.description.length ? [{ key: "text", kind: "text", spans: block.description }] : [];
  const files: BlockLine[] = block.files.flatMap((group, g) => [
    ...group.keys.map((spans, k): BlockLine => ({ key: `key:${g}:${k}`, kind: "key", spans })),
    { key: `file:${g}`, kind: "file" as const, spans: fileLine(group) },
  ]);
  return block.filesFirst ? [...title, ...files, ...text] : [...title, ...text, ...files];
}

const textOf = (spans: readonly Span[]) => spans.map(span => span.text).join("");

/** What a block says, one reading: the title, "2 次", then each line. For assistive technology. */
export function reading(block: WarningBlock): string {
  const lines = blockLines(block);
  const out: string[] = lines[0]?.kind === "title" ? [] : [block.chip ?? ""];
  for (const line of lines) {
    out.push(textOf(line.spans));
    if (line.kind === "title") out.push(block.chip ?? "");
  }
  return out.filter(part => part.trim()).join("，");
}

/**
 * What a copy of a selection gives: the original text. The whole block (or a selection across its lines, or one the pieces
 * cannot place exactly) gives the whole warning as the runtime wrote it; a selection inside one line gives that stretch of the
 * original, with the backticks when it takes a whole code span.
 */
export function rawFor(block: WarningBlock, selected: string): string {
  if (!selected) return "";
  for (const { spans } of blockLines(block)) {
    const text = textOf(spans);
    const start = text.indexOf(selected);
    if (start === -1) continue;
    const end = start + selected.length;
    let from = -1;
    let to = -1;
    let offset = 0;
    let previous: Span | undefined;
    for (const span of spans) {
      const spanEnd = offset + span.text.length;
      if (spanEnd > start && offset < end) {
        const a = Math.max(start, offset) - offset;
        const b = Math.min(end, spanEnd) - offset;
        const whole = a === 0 && b === span.text.length;
        const exact = span.at !== -1;
        if (!whole && !exact) return block.raw;
        if (previous && block.raw.slice(previous.to, span.from).trim()) return block.raw;
        if (from === -1) from = whole ? span.from : span.at + a;
        to = whole ? span.to : span.at + b;
        previous = span;
      }
      offset = spanEnd;
    }
    return from === -1 || to <= from ? block.raw : block.raw.slice(from, to);
  }
  return block.raw;
}

/**
 * The height of the first `max` lines of a block drawn as `parts` (how many lines each part took when laid out whole and how
 * tall it was, so a line is its height over its lines, and the gap above it), cut at a line. 0 while nothing has been laid out.
 */
export function foldHeight(parts: readonly { lines: number; height: number; gap: number }[], max: number): number {
  let left = max;
  let height = 0;
  for (const part of parts) {
    if (left <= 0) break;
    const lines = Math.min(part.lines, left);
    if (lines <= 0) continue;
    height += (height ? part.gap : 0) + lines * (part.height / part.lines);
    left -= lines;
  }
  return height;
}

/** Who holds the selection of the blocks: the block that wrote it last. A block that reports nothing selected lets go only of its own. */
export type SelectionOwner = { id: string; text: string } | null;
export function selectionAfter(current: SelectionOwner, id: string, selected: string): SelectionOwner {
  if (selected) return { id, text: selected };
  return current?.id === id ? null : current;
}
