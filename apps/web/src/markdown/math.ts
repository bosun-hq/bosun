// Formulas in message Markdown. They are taken out of the text before Markdown reads it, because Markdown would eat their
// backslashes, underscores and pipes, and each leaves a mark behind that is drawn as the formula later. Read are `\( \)`,
// `\[ \]`, `$ $`, `$$ $$` and a bare `\begin{…}…\end{…}`. Code, link addresses and sums of money are left alone.

export interface Formula {
  tex: string;
  display: boolean;
  /** The text as it was written, delimiters included. */
  raw: string;
  /** The reply is still writing it. */
  open?: boolean;
}

export interface MathText {
  text: string;
  formulas: Formula[];
}

// Private characters that no message carries: a mark is START, the formula's number, END.
const START = "\uE000";
const END = "\uE001";
const MARKS = /[\uE000\uE001]/g;
const MARK = /\uE000(\d+)\uE001/g;

const FENCE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})(.*)$/;
const ENVIRONMENT = /^\\begin\{((?:equation|align|alignat|gather|multline|aligned|gathered|cases|split|array|[pbvBV]?matrix)\*?)\}/;
const CJK = /[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]/;

/** Whether the text between two single dollars is a formula, and not two prices, two shell variables or a sentence. */
function isInlineFormula(tex: string, before: string, after: string): boolean {
  if (!tex || /^\s|\s$/.test(tex) || /[\w$\\]/.test(before) || /[\w$]/.test(after)) return false;
  if (/\\[a-zA-Z]/.test(tex)) return true;
  if (CJK.test(tex)) return false;
  // `$5 or 10$` and `$1,200$` are money unless something only a formula has stands in them.
  if (/^[\d.,]+(?:\s|$)/.test(tex) || /^\d[\d.,]*[kKmMbB]?$/.test(tex)) return /[\\^_={}<>+*]/.test(tex);
  // Several plain words are prose.
  return /[\\^_={}<>+*/|()\d-]/.test(tex) || !/\s/.test(tex);
}

/** Whether the text between `\[` and `\]` is a formula, and not a bracket that was escaped. */
function isBracketFormula(tex: string, after: string): boolean {
  if (!tex.trim() || after === "(" || after === ":") return false;
  return /[\\^_=+*/<>|{}-]/.test(tex) || (tex.includes("\n") && !CJK.test(tex));
}

/** Drops the `>` that a quote puts before every line of a formula. */
function unquote(tex: string, linePrefix: string): string {
  return linePrefix.includes(">") ? tex.replace(/\n[ \t]*(?:>[ \t]?)+/g, "\n") : tex;
}

class Extractor {
  readonly formulas: Formula[] = [];

  private mark(formula: Formula): string {
    this.formulas.push(formula);
    return `${START}${this.formulas.length - 1}${END}`;
  }

  /** Text without code blocks. `last` is the end of a reply that is still being written. */
  prose(src: string, last: boolean): string {
    let out = "";
    let i = 0;
    /** Finds `close` from `from` on, inside the same paragraph unless `blankLines`. */
    const find = (close: string, from: number, blankLines: boolean): number => {
      let at = src.indexOf(close, from);
      // A backslash that is itself escaped does not close anything.
      while (at > 0 && close.startsWith("\\") && src[at - 1] === "\\" && src[at - 2] !== "\\") at = src.indexOf(close, at + 1);
      if (at < 0) return -1;
      return !blankLines && /\n[ \t>]*\n/.test(src.slice(from, at)) ? -1 : at;
    };
    const linePrefix = () => src.slice(src.lastIndexOf("\n", i - 1) + 1, i);
    /** Per length, the run of backticks that was found last. It stays the next one until the text is past it. */
    const runs = new Map<number, number>();
    const nextRun = (length: number, from: number): number => {
      const known = runs.get(length);
      if (known !== undefined && (known < 0 || known >= from)) return known;
      const mark = "`".repeat(length);
      let at = src.indexOf(mark, from);
      while (at >= 0) {
        let end = at + length;
        while (src[end] === "`") end++;
        if (end - at === length) break;
        at = src.indexOf(mark, end);
      }
      runs.set(length, at);
      return at;
    };
    const take = (tex: string, display: boolean, end: number, open?: boolean) => {
      out += this.mark({ tex: unquote(tex, linePrefix()).trim(), display, raw: src.slice(i, end), ...(open ? { open } : {}) });
      i = end;
    };
    /** The rest of a paragraph that a reply is still writing a formula into. */
    const openTail = (from: number) => last && !/\n[ \t>]*\n/.test(src.slice(from));

    while (i < src.length) {
      const ch = src[i]!;
      if (ch === "`") {
        const run = /^`+/.exec(src.slice(i))![0].length;
        const close = nextRun(run, i + run);
        const end = close < 0 ? i + run : close + run;
        out += src.slice(i, end);
        i = end;
        continue;
      }
      if (ch === "]" && src[i + 1] === "(") {
        // A link's address, which may hold brackets of its own.
        const address = /^\]\((?:[^()\n\\]|\\.|\([^()\n]*\))*\)/.exec(src.slice(i))?.[0] ?? "](";
        out += address;
        i += address.length;
        continue;
      }
      if (ch === "h" && /^https?:\/\//.test(src.slice(i, i + 8))) {
        const address = /^[^\s<>)]+/.exec(src.slice(i))![0];
        out += address;
        i += address.length;
        continue;
      }
      if (ch === "\\") {
        const next = src[i + 1];
        if (next === "(" || next === "[") {
          const display = next === "[";
          const close = find(display ? "\\]" : "\\)", i + 2, display);
          if (close >= 0) {
            const tex = src.slice(i + 2, close);
            if (display ? isBracketFormula(tex, src[close + 2] ?? "") : tex.trim()) {
              take(tex, display, close + 2);
              continue;
            }
          } else if (openTail(i)) {
            take(src.slice(i + 2), display, src.length, true);
            continue;
          }
        }
        const environment = ENVIRONMENT.exec(src.slice(i, i + 40))?.[1];
        if (environment && /^[ \t>]*$/.test(linePrefix())) {
          const closing = `\\end{${environment}}`;
          const close = find(closing, i, false);
          if (close >= 0 || openTail(i)) {
            const end = close < 0 ? src.length : close + closing.length;
            take(src.slice(i, end), true, end, close < 0);
            continue;
          }
        }
        // The rest of this mark is still on its way.
        if (!last || next !== undefined) out += src.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === "$") {
        if (src[i + 1] === "$") {
          const close = find("$$", i + 2, false);
          if (close > i + 2 && src.slice(i + 2, close).trim()) {
            take(src.slice(i + 2, close), true, close + 2);
            continue;
          }
          if (close < 0 && openTail(i)) {
            take(src.slice(i + 2), true, src.length, true);
            continue;
          }
          out += "$$";
          i += 2;
          continue;
        }
        const close = /^(?:[^$\n\\`]|\\.)+(?=\$)/.exec(src.slice(i + 1))?.[0];
        if (close !== undefined && isInlineFormula(close, src[i - 1] ?? "", src[i + close.length + 2] ?? "")) {
          take(close, false, i + close.length + 2);
          continue;
        }
        // One that is still being written, once something only a formula has stands in it.
        const rest = src.slice(i + 1);
        if (last && !/[$\n`]/.test(rest) && /^\S/.test(rest) && !/[\w$\\]/.test(src[i - 1] ?? "") && !CJK.test(rest) && /\\[a-zA-Z]|[\^_]/.test(rest)) {
          take(rest, false, src.length, true);
          continue;
        }
      }
      out += ch;
      i++;
    }
    return out;
  }
}

/** Takes the formulas out of a message. `streaming` says that the reply is still being written. */
export function extractMath(markdown: string, streaming = false): MathText {
  const src = markdown.replace(MARKS, "");
  if (!/[$\\]/.test(src)) return { text: src, formulas: [] };
  const extractor = new Extractor();
  const out: string[] = [];
  let prose: string[] = [];
  let fence: { mark: string; length: number } | null = null;
  const flush = (last: boolean) => {
    if (prose.length > 0) out.push(extractor.prose(prose.join("\n"), last));
    prose = [];
  };
  for (const line of src.split("\n")) {
    const found = FENCE.exec(line);
    if (fence) {
      out.push(line);
      if (found && found[1]![0] === fence.mark && found[1]!.length >= fence.length && !found[2]!.trim()) fence = null;
    } else if (found && !(found[1]![0] === "`" && found[2]!.includes("`"))) {
      flush(false);
      fence = { mark: found[1]![0]!, length: found[1]!.length };
      out.push(line);
    } else prose.push(line);
  }
  flush(streaming);
  return { text: out.join("\n"), formulas: extractor.formulas };
}

/** The text with every mark turned back into what was written. */
export function restoreMath(text: string, formulas: readonly Formula[]): string {
  return text.includes(START) ? text.replace(MARK, (mark, n: string) => formulas[Number(n)]?.raw ?? mark) : text;
}

/** The text cut at its marks: strings, and the formulas between them. */
export function splitMath(text: string, formulas: readonly Formula[]): (string | Formula)[] {
  if (!text.includes(START)) return [text];
  return text.split(/\uE000(\d+)\uE001/).flatMap((part, i): (string | Formula)[] => {
    if (i % 2 === 0) return part ? [part] : [];
    const formula = formulas[Number(part)];
    return formula ? [formula] : [];
  });
}

interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hName: string; hProperties: Record<string, string> };
}

/** The element a formula becomes. `MarkdownBody` draws it. */
export const MATH_ELEMENT = "bosun-math";

/** Turns the marks in a parsed document into elements, and gives a formula that stands on its own a block of its own. */
export function markMath(tree: MarkdownNode, formulas: readonly Formula[]): void {
  const node = (n: string): MarkdownNode => ({
    type: MATH_ELEMENT,
    children: [],
    data: { hName: MATH_ELEMENT, hProperties: { formula: n } },
  });
  const visit = (parent: MarkdownNode) => {
    if (!parent.children) return;
    parent.children = parent.children.flatMap(child => {
      if (child.type === "text" && child.value?.includes(START)) {
        return child.value.split(/\uE000(\d+)\uE001/).flatMap((part, i): MarkdownNode[] =>
          i % 2 === 1 ? [node(part)] : part ? [{ type: "text", value: part }] : []);
      }
      visit(child);
      return child.type === "paragraph" ? splitParagraph(child) : [child];
    });
  };
  const isDisplay = (n: MarkdownNode) => n.type === MATH_ELEMENT && !!formulas[Number(n.data?.hProperties.formula)]?.display;
  const isBlank = (n: MarkdownNode) => n.type === "break" || (n.type === "text" && !n.value?.trim());
  const splitParagraph = (paragraph: MarkdownNode): MarkdownNode[] => {
    const children = paragraph.children ?? [];
    if (!children.some(isDisplay)) return [paragraph];
    const out: MarkdownNode[] = [];
    let run: MarkdownNode[] = [];
    const flush = () => {
      while (run[0] && isBlank(run[0])) run.shift();
      while (run.length > 0 && isBlank(run[run.length - 1]!)) run.pop();
      if (run.length > 0) out.push({ ...paragraph, children: run });
      run = [];
    };
    for (const child of children) {
      if (isDisplay(child)) {
        flush();
        out.push(child);
      } else run.push(child);
    }
    flush();
    return out;
  };
  visit(tree);
}
