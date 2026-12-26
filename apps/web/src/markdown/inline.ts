// Inline Markdown of a table cell (#578): code spans, emphasis, strikethrough, links, escapes, <br>.
// The cell is drawn as text, not through the Markdown view (a table can have thousands of cells), so
// this reads the few inline forms a cell uses the way GitHub does: a code span is taken first and
// its content is verbatim (underscores, asterisks, backticks inside longer fences, pipes), `_`
// inside a word is not emphasis (`snake_case`), a marker with no closer stays as written, and a
// backslash before punctuation is dropped. Links keep their href so cells can open and copy them,
// images show their alt text.

export type Span = { text: string; code?: boolean; strong?: boolean; em?: boolean; del?: boolean; link?: string };
type Style = Omit<Span, "text">;

const PUNCT = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;
const same = (a: Style, b: Style) =>
  !!a.code === !!b.code && !!a.strong === !!b.strong && !!a.em === !!b.em && !!a.del === !!b.del && a.link === b.link;

function emit(out: Span[], text: string, style: Style) {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && same(last, style)) last.text += text;
  else out.push({ text, ...style });
}

/** The index of the backtick run of exactly `len` backticks at or after `from`, or -1. */
function closeCode(src: string, from: number, len: number): number {
  for (let j = from; j < src.length;) {
    if (src[j] !== "`") {
      j++;
      continue;
    }
    let run = 0;
    while (src[j + run] === "`") run++;
    if (run === len) return j;
    j += run;
  }
  return -1;
}

/** The index of the closing `d` of an emphasis opened before `from`, or -1. Code spans and escapes are skipped. */
function closeEmphasis(src: string, from: number, d: string): number {
  for (let j = from; j < src.length;) {
    const ch = src[j]!;
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (src[j + run] === "`") run++;
      const end = closeCode(src, j + run, run);
      j = end < 0 ? j + run : end + run;
      continue;
    }
    if (src.startsWith(d, j)) {
      if (d.length === 1 && src[j + 1] === d) {
        j += 2;
        continue;
      }
      const before = src[j - 1] ?? "";
      const after = src[j + d.length] ?? "";
      if (j > from && !/\s/.test(before) && !(d[0] === "_" && WORD.test(after))) return j;
    }
    j++;
  }
  return -1;
}

/** The index of the `]` closing a link label that starts after `from`, or -1. */
function closeLabel(src: string, from: number): number {
  let depth = 0;
  for (let j = from; j < src.length; j++) {
    const ch = src[j];
    if (ch === "\\") j++;
    else if (ch === "`") {
      let run = 0;
      while (src[j + run] === "`") run++;
      const end = closeCode(src, j + run, run);
      j = (end < 0 ? j + run : end + run) - 1;
    } else if (ch === "[") depth++;
    else if (ch === "]") {
      if (depth === 0) return j;
      depth--;
    }
  }
  return -1;
}

/** The index of the `)` closing a link destination starting at `from` (respecting balanced parens and escapes), or -1. */
function closeParen(src: string, from: number): number {
  let depth = 0;
  for (let j = from; j < src.length; j++) {
    const ch = src[j];
    if (ch === "\\") j++;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      if (depth === 0) return j;
      depth--;
    }
  }
  return -1;
}

function linkHref(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    const dest = end > 1 ? trimmed.slice(1, end).trim() : "";
    return dest || undefined;
  }
  const dest = trimmed.split(/\s+/)[0] ?? "";
  return dest || undefined;
}

function walk(src: string, style: Style, out: Span[]) {
  let lit = "";
  const flush = () => {
    emit(out, lit, style);
    lit = "";
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length && PUNCT.test(src[i + 1]!)) {
      lit += src[i + 1];
      i += 2;
    } else if (ch === "`") {
      let run = 0;
      while (src[i + run] === "`") run++;
      const end = closeCode(src, i + run, run);
      if (end < 0) {
        lit += "`".repeat(run);
        i += run;
        continue;
      }
      let content = src.slice(i + run, end);
      if (content.length > 2 && content.startsWith(" ") && content.endsWith(" ") && content.trim() !== "") content = content.slice(1, -1);
      flush();
      emit(out, content, { ...style, code: true });
      i = end + run;
    } else if (ch === "<" && /^<br\s*\/?>/i.test(src.slice(i, i + 8))) {
      lit += " ";
      i += /^<br\s*\/?>/i.exec(src.slice(i, i + 8))![0].length;
    } else if (ch === "[" || (ch === "!" && src[i + 1] === "[")) {
      const isImg = ch === "!";
      const open = isImg ? i + 1 : i;
      const close = closeLabel(src, open + 1);
      const paren = close >= 0 && src[close + 1] === "(" ? closeParen(src, close + 2) : -1;
      if (paren < 0) {
        lit += ch;
        i++;
        continue;
      }
      flush();
      const href = isImg ? undefined : linkHref(src.slice(close + 2, paren));
      const nextStyle: Style = href ? { ...style, link: href } : style;
      walk(src.slice(open + 1, close), nextStyle, out);
      i = paren + 1;
    } else if (ch === "*" || ch === "_" || ch === "~") {
      let run = 0;
      while (src[i + run] === ch) run++;
      const d = ch === "~" ? (run >= 2 ? "~~" : "") : run >= 2 ? ch + ch : ch;
      const next = src[i + d.length] ?? "";
      const opens = d !== "" && next !== "" && !/\s/.test(next) && !(ch === "_" && i > 0 && WORD.test(src[i - 1]!));
      const close = opens ? closeEmphasis(src, i + d.length, d) : -1;
      if (close < 0) {
        lit += ch.repeat(run);
        i += run;
        continue;
      }
      flush();
      const inner: Style = { ...style, ...(d === "~~" ? { del: true } : d.length === 2 ? { strong: true } : { em: true }) };
      walk(src.slice(i + d.length, close), inner, out);
      i = close + d.length;
    } else {
      lit += ch;
      i++;
    }
  }
  flush();
}

/** A cell's inline Markdown as styled runs of text. */
export function parseInline(src: string): Span[] {
  const out: Span[] = [];
  walk(src, {}, out);
  return out;
}

/** The text of runs without their styling (what sorting and number detection read). */
export function inlineText(spans: Span[]): string {
  return spans.map((s) => s.text).join("");
}
