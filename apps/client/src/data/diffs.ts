import { diffTokensMatch, readDiffTokens, type DiffRow, type TokenStyle } from "@bosun/protocol";
import type { CodeSpan, DiffLine } from "./types";

export type DiffSide = "old" | "new";
export type ReviewedLine = { side: DiffSide; number: number; text: string; type: DiffLine["type"] };

export function diffSpans(line: DiffLine): CodeSpan[] {
  if (line.spans && (line.text === undefined || line.spans.map((span) => span.text).join("") === line.text)) return line.spans;
  return [{ text: line.text ?? "" }];
}

/** Style the authoritative rows without changing their order, text or line addresses. */
export function applyDiffTokens(lines: DiffLine[], patch: string, value: unknown): void {
  const tokens = readDiffTokens(value);
  if (!tokens || !diffTokensMatch(tokens, patch)) return;
  // A tokenized change block can interleave additions and deletions differently
  // from the patch. Match by side and line number, keeping the original row order.
  const oldRows = new Map<number, DiffRow>();
  const newRows = new Map<number, DiffRow>();
  for (const hunk of tokens.files[0]!.hunks) {
    let old = hunk.old[0];
    let next = hunk.new[0];
    for (const row of hunk.rows) {
      if (row[0] === "-") oldRows.set(old++, row);
      else {
        newRows.set(next++, row);
        if (row[0] === "c") old++;
      }
    }
  }
  for (const line of lines) {
    const row = line.newLine === undefined ? oldRows.get(line.oldLine!) : newRows.get(line.newLine);
    if (row && row[1] === line.text) line.spans = styledDiffSpans(row, tokens.styles);
  }
}

/** Merge the ordered syntax spans and word ranges, both indexed in UTF-16. */
function styledDiffSpans([, text, syntax, marks = []]: DiffRow, styles: TokenStyle[]): CodeSpan[] {
  const spans: CodeSpan[] = [];
  let offset = 0;
  let mark = 0;
  for (let i = 0; i < syntax.length; i += 2) {
    const end = offset + syntax[i]!;
    const [color, darkColor, flags] = styles[syntax[i + 1]!]!;
    while (offset < end) {
      const markStart = marks[mark] ?? Infinity;
      const markEnd = markStart + (marks[mark + 1] ?? 0);
      const emphasis = offset >= markStart;
      const boundary = Math.min(end, emphasis ? markEnd : markStart);
      spans.push({
        text: text.slice(offset, boundary), color, darkColor,
        italic: (flags & 1) !== 0, bold: (flags & 2) !== 0, emphasis,
      });
      offset = boundary;
      if (offset === markEnd) mark += 2;
    }
  }
  return spans;
}

export function reviewLine(line: DiffLine, side: DiffSide): ReviewedLine | undefined {
  const number = side === "old" ? line.oldLine : line.newLine;
  if (number === undefined) return undefined;
  return { side, number, text: diffSpans(line).map((span) => span.text).join(""), type: line.type };
}

export const lineKey = (line: ReviewedLine) => `${line.side}:${line.number}`;

/** Like the native token layout, pair change blocks by position and align context on both sides. */
export function splitDiffLines(lines: DiffLine[]): { old?: DiffLine | undefined; new?: DiffLine | undefined }[] {
  const result: ReturnType<typeof splitDiffLines> = [];
  let removed: DiffLine[] = [];
  let added: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) result.push({ old: removed[i], new: added[i] });
    removed = [];
    added = [];
  };
  for (const line of lines) {
    if (line.type === "del") removed.push(line);
    else if (line.type === "add") added.push(line);
    else {
      flush();
      result.push({ old: line, new: line });
    }
  }
  flush();
  return result;
}

export function diffSnapshot(path: string, lines: readonly ReviewedLine[], note: string): string {
  const snapshot = lines.map((line) => {
    const symbol = line.type === "del" ? "-" : line.type === "add" ? "+" : " ";
    return `${line.side} L${line.number} ${symbol} ${line.text}`;
  });
  return [path, ...snapshot, ...(note ? [note] : [])].join("\n");
}
