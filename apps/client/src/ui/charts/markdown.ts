// Markdown passes for replies: Markdown tables become ```bosun-table blocks (drawn as native,
// sortable tables), and a reply still streaming tells whether it ends inside a chart block.
import { isDelimiterRow, LIMITS, splitRow } from "./spec";

export const CHART_LANGS = ["bosun-chart", "bosun-stats", "bosun-table", "bosun-tables"] as const;
export type ChartLang = (typeof CHART_LANGS)[number];

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

type Fence = { char: string; len: number; lang: string; start: number };

/** Walks lines, reporting each with the fence it is in (null outside code). */
function scan(md: string, visit: (line: string, index: number, fence: Fence | null, opening: boolean) => void): Fence | null {
  const lines = md.split("\n");
  let fence: Fence | null = null;
  lines.forEach((line, i) => {
    const m = FENCE.exec(line);
    if (!fence && m && !(m[1]![0] === "`" && m[2]!.includes("`"))) {
      fence = { char: m[1]![0]!, len: m[1]!.length, lang: m[2]!.trim().split(/\s+/)[0] ?? "", start: i };
      visit(line, i, fence, true);
      return;
    }
    if (fence && m && m[1]![0] === fence.char && m[1]!.length >= fence.len && m[2]!.trim() === "") {
      visit(line, i, fence, false);
      fence = null;
      return;
    }
    visit(line, i, fence, false);
  });
  return fence;
}

/** Longest line that can be a table row (20 columns of 200 characters, with room for pipes). */
export const MAX_TABLE_LINE = LIMITS.tableColumns * (LIMITS.cell + 8);

/** One more than the longest run of backticks in `lines` (at least 3): a fence they cannot close. */
function fenceFor(lines: string[]): string {
  let longest = 0;
  for (const l of lines) {
    let run = 0;
    for (let k = 0; k < l.length; k++) {
      run = l.charCodeAt(k) === 96 ? run + 1 : 0;
      if (run > longest) longest = run;
    }
  }
  return "`".repeat(Math.max(3, longest + 1));
}

/**
 * Markdown with each top-level pipe table fenced as ```bosun-table (the table's lines as its
 * code), so the text view hands it to the native table. Code blocks, quotes and lists are left as
 * they are. Within budget by construction: a table takes its header, delimiter and at most
 * `LIMITS.tableRows` rows, a line longer than `MAX_TABLE_LINE` ends it (or keeps it from starting),
 * and what is left stays as plain text. Cheap when the text has no pipe at all.
 */
export function fenceTables(md: string): string {
  if (!md.includes("|")) return md;
  // Line ends are read as `\n` (a Windows reply is not a different Markdown).
  if (md.includes("\r")) md = md.replace(/\r\n?/g, "\n");
  const lines = md.split("\n");
  const inCode = new Array<boolean>(lines.length).fill(false);
  scan(md, (_, i, fence) => (inCode[i] = fence !== null));
  const out: string[] = [];
  let changed = false;
  const topLevel = (l: string) => /^ {0,3}\S/.test(l) && !/^ {0,3}(>|[-*+]\s|\d+[.)]\s)/.test(l);
  const row = (k: number) => k < lines.length && !inCode[k] && lines[k]!.length <= MAX_TABLE_LINE && lines[k]!.trim() !== "" && lines[k]!.includes("|");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (row(i) && row(i + 1) && topLevel(line) && isDelimiterRow(lines[i + 1]!) && splitRow(lines[i + 1]!).length === splitRow(line).length) {
      let end = i + 2;
      while (end < i + 2 + LIMITS.tableRows && row(end)) end++;
      const body = lines.slice(i, end);
      const fence = fenceFor(body);
      out.push(`${fence}bosun-table`);
      for (const l of body) out.push(l);
      out.push(fence);
      changed = true;
      i = end - 1;
      continue;
    }
    out.push(line);
  }
  // The pass also pairs titled ```bosun-table fences the reply wrote itself, whether or not a pipe table was fenced above.
  const paired = pairTables(out);
  return changed || paired !== out ? paired.join("\n") : md;
}

/** A line that is only a bold title (`**涨幅前 5**`), the caption a reply gives a table. */
const TITLE = /^\*\*(\S(?:(?!\*\*).)*)\*\*$/;

/** A bold title, a blank line and a ```bosun-table block starting at `i`: where it ends (the closing fence's index) and what it is. */
function titledTable(lines: string[], i: number): { end: number; title: string; table: string[] } | null {
  const title = TITLE.exec(lines[i] ?? "")?.[1];
  const open = /^(`{3,})bosun-table$/.exec(lines[i + 2] ?? "");
  if (!title || lines[i + 1] !== "" || !open) return null;
  for (let j = i + 3; j < lines.length; j++) if (lines[j] === open[1]) return { end: j, title, table: lines.slice(i + 3, j) };
  return null;
}

/**
 * Two titled tables one after the other (a gainers and a losers table) become one ```bosun-tables block, so the reply can set them
 * side by side where the column is wide enough. Anything else between them (or a third table) leaves the tables as they are.
 */
function pairTables(lines: string[]): string[] {
  // Only fences outside any other code (a ```md block quoting two tables is text), found the way the text view finds them.
  const units: { from: number; end: number; title: string; table: string[] }[] = [];
  scan(lines.join("\n"), (_, i, fence, opening) => {
    if (!opening || fence?.lang !== "bosun-table") return;
    const t = titledTable(lines, i - 2);
    if (t) units.push({ from: i - 2, ...t });
  });
  const out: string[] = [];
  let at = 0;
  for (let k = 0; k + 1 < units.length; k++) {
    const a = units[k]!;
    const b = units[k + 1]!;
    if (b.from !== a.end + 2 || lines[a.end + 1] !== "") continue;
    out.push(...lines.slice(at, a.from));
    const body = [`**${a.title}**`, ...a.table, "", `**${b.title}**`, ...b.table];
    const fence = fenceFor(body);
    out.push(`${fence}bosun-tables`, ...body, fence);
    at = b.end + 1;
    k++;
  }
  if (at === 0) return lines;
  out.push(...lines.slice(at));
  return out;
}

/** The titled tables of a ```bosun-tables block: each title and the lines of its table. */
export function readTablePair(text: string): { title: string; table: string }[] {
  const out: { title: string; lines: string[] }[] = [];
  for (const line of text.split("\n")) {
    const title = line.startsWith("|") ? undefined : TITLE.exec(line)?.[1];
    if (title) out.push({ title, lines: [] });
    else out[out.length - 1]?.lines.push(line);
  }
  return out.map((t) => ({ title: t.title, table: t.lines.join("\n").trim() }));
}

/** The block a streaming reply ends inside: its language and its text so far; null when every
 * fence is closed. */
export function openFence(md: string): { lang: string; body: string } | null {
  const lines = md.split("\n");
  const open = scan(md, () => {});
  if (!open) return null;
  return { lang: open.lang, body: lines.slice(open.start + 1).join("\n") };
}
