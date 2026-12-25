import type { DiffLine, UnifiedFileDiff } from "@bosun/client-core";
import { highlightCode, languageOfPath, runsByLine, type CodeRun, type SyntaxKind } from "../markdown/code-highlight.ts";

/** A part of a diff line in one colour. `changed`: the words that differ from the line it replaces. */
export type DiffRun = { text: string; kind?: SyntaxKind | undefined; changed?: true };
/** One row of the 并排 layout: the places of its lines in the diff. Both are the same for a line that did not change. */
export type SplitRow = { old?: number; new?: number };

/** Colours cost time, so a very long diff has none. */
const MOST_COLOURED = 200_000;
const MOST_TOKENS = 400;
/** Below this share of the text in common, two lines are not versions of one. */
const RELATED = 0.3;

/** Puts the lines of a change side by side by their order, and starts again at each line that did not change. */
export function splitRows(lines: readonly DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let removed: number[] = [];
  let added: number[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      const [old, next] = [removed[i], added[i]];
      rows.push({ ...(old !== undefined ? { old } : {}), ...(next !== undefined ? { new: next } : {}) });
    }
    removed = [];
    added = [];
  };
  lines.forEach((line, index) => {
    if (line.type === "del") removed.push(index);
    else if (line.type === "add") added.push(index);
    else {
      flush();
      rows.push({ old: index, new: index });
    }
  });
  flush();
  return rows;
}

const tokensOf = (text: string) => text.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];

/** Which characters of two versions of a line differ, word by word. Nothing when the lines have little in common. */
export function changedWords(before: string, after: string): { old: [number, number][]; new: [number, number][] } | undefined {
  const [a, b] = [tokensOf(before), tokensOf(after)];
  if (before === after || !a.length || !b.length || a.length > MOST_TOKENS || b.length > MOST_TOKENS) return;
  // At i and j: how many tokens the rest of `a` and the rest of `b` have in common, in the same order.
  const width = b.length + 1;
  const common = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const ranges = { old: [] as [number, number][], new: [] as [number, number][] };
  const add = (list: [number, number][], text: string, from: number, to: number) => {
    const last = list.at(-1);
    // One space between two changed words belongs to the change.
    if (last && !text.slice(last[1], from).trim() && from - last[1] <= 1) last[1] = to;
    else list.push([from, to]);
  };
  let [i, j, atA, atB, shared] = [0, 0, 0, 0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      shared += a[i]!.trim().length;
      atA += a[i++]!.length;
      atB += b[j++]!.length;
    } else if (j >= b.length || (i < a.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) {
      add(ranges.old, before, atA, atA += a[i++]!.length);
    } else {
      add(ranges.new, after, atB, atB += b[j++]!.length);
    }
  }
  const longest = Math.max(before.replace(/\s/g, "").length, after.replace(/\s/g, "").length);
  return shared / Math.max(1, longest) >= RELATED ? ranges : undefined;
}

/** Cuts the runs of a line where the marked ranges start and end. */
function mark(runs: readonly CodeRun[], ranges: readonly [number, number][]): DiffRun[] {
  if (!ranges.length) return [...runs];
  const out: DiffRun[] = [];
  let at = 0;
  let next = 0;
  for (const { text, kind } of runs) {
    let from = 0;
    while (from < text.length) {
      while (next < ranges.length && ranges[next]![1] <= at + from) next++;
      const range = ranges[next];
      const inside = range && range[0] <= at + from;
      const end = Math.min(text.length, (range ? (inside ? range[1] : range[0]) : Infinity) - at);
      out.push({ text: text.slice(from, end), kind, ...(inside ? { changed: true as const } : {}) });
      from = end;
    }
    at += text.length;
  }
  return out;
}

const known = new WeakMap<readonly DiffLine[], readonly (readonly DiffRun[])[]>();

/** The coloured text of every line, in the order of `diff.lines`. */
export function diffRuns(diff: UnifiedFileDiff): readonly (readonly DiffRun[])[] {
  const { lines } = diff;
  const ready = known.get(lines);
  if (ready?.length === lines.length) return ready;
  const runs: CodeRun[][] = lines.map(({ text }) => (text ? [{ text }] : []));
  const language = languageOfPath(diff.movedTo ?? diff.path);
  if (language && lines.reduce((sum, line) => sum + line.text.length, 0) <= MOST_COLOURED) {
    // Each part of the file is coloured as the text it was before and as the text it is now.
    for (let start = 0; start < lines.length;) {
      let end = start;
      while (end < lines.length && lines[end]!.type !== "hunk") end++;
      for (const side of ["del", "add"] as const) {
        const own: number[] = [];
        for (let i = start; i < end; i++) if (lines[i]!.type === side || lines[i]!.type === "context") own.push(i);
        if (!own.some(i => lines[i]!.type === side) && side === "del") continue;
        const coloured = runsByLine(highlightCode(own.map(i => lines[i]!.text).join("\n"), language));
        if (coloured.length === own.length) own.forEach((i, at) => { runs[i] = coloured[at]!; });
      }
      start = end + 1;
    }
  }
  const marked: (readonly DiffRun[])[] = [...runs];
  for (const { old, new: next } of splitRows(lines)) {
    if (old === undefined || next === undefined || old === next) continue;
    const words = changedWords(lines[old]!.text, lines[next]!.text);
    if (!words) continue;
    marked[old] = mark(runs[old]!, words.old);
    marked[next] = mark(runs[next]!, words.new);
  }
  known.set(lines, marked);
  return marked;
}
