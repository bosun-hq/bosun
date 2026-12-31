// Markdown passes for replies: Markdown tables become ```bosun-table blocks (drawn as native,
// sortable tables), and a reply still streaming tells whether it ends inside a chart block.
import { isDelimiterRow, LIMITS, splitRow } from "./spec.ts";

export const CHART_LANGS = ["bosun-chart", "bosun-stats", "bosun-table", "bosun-tables"] as const;
export type ChartLang = (typeof CHART_LANGS)[number];

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

type Fence = { char: string; len: number; lang: string; start: number };

/** Walks pre-split lines, reporting each with the fence it is in (null outside code). */
export function scanLines(lines: readonly string[], visit?: (line: string, index: number, fence: Fence | null, opening: boolean) => void): Fence | null {
  let fence: Fence | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // Fast skip: lines that don't start with optional 0-3 spaces + backtick/tilde cannot be a fence.
    let p = 0;
    while (p < 3 && p < line.length && line.charCodeAt(p) === 32) p++;
    const ch = p < line.length ? line.charCodeAt(p) : 0;
    if (ch === 96 || ch === 126) {
      const m = FENCE.exec(line);
      if (!fence && m && !(m[1]![0] === "`" && m[2]!.includes("`"))) {
        fence = { char: m[1]![0]!, len: m[1]!.length, lang: m[2]!.trim().split(/\s+/)[0] ?? "", start: i };
        visit?.(line, i, fence, true);
        continue;
      }
      if (fence && m && m[1]![0] === fence.char && m[1]!.length >= fence.len && m[2]!.trim() === "") {
        visit?.(line, i, fence, false);
        fence = null;
        continue;
      }
    }
    visit?.(line, i, fence, false);
  }
  return fence;
}

/** Longest line that can be a table row (20 columns of 200 characters, with room for pipes). */
export const MAX_TABLE_LINE = LIMITS.tableColumns * (LIMITS.cell + 8);

/** One more than the longest run of backticks in `lines` (at least 3): a fence they cannot close. */
export function fenceFor(lines: string[]): string {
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

const CACHE_MAX = 64;
const CACHE_MAX_ENTRY_CHARS = 32_768;
const fenceTablesCache = new Map<string, string>();
const openFenceCache = new Map<string, { lang: string; body: string } | null>();

export function clearMarkdownCaches(): void {
  fenceTablesCache.clear();
  openFenceCache.clear();
}

function lruGet<V>(map: Map<string, V>, k: string): V | undefined {
  if (!map.has(k)) return undefined;
  const v = map.get(k)!;
  map.delete(k);
  map.set(k, v);
  return v;
}

function lruSet<V>(map: Map<string, V>, k: string, v: V): V {
  if (k.length > CACHE_MAX_ENTRY_CHARS) return v;
  map.delete(k);
  if (map.size >= CACHE_MAX) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(k, v);
  return v;
}

const TOP_LEVEL_START = /^ {0,3}\S/;
const BLOCK_PREFIX = /^ {0,3}(?:>|[-*+]\s|\d+[.)]\s)/;
const topLevel = (l: string) => TOP_LEVEL_START.test(l) && !BLOCK_PREFIX.test(l);

/**
 * Markdown with each top-level pipe table fenced as ```bosun-table (the table's lines as its
 * code), so the text view hands it to the native table. Code blocks, quotes and lists are left as
 * they are. Within budget by construction: a table takes its header, delimiter and at most
 * `LIMITS.tableRows` rows, a line longer than `MAX_TABLE_LINE` ends it (or keeps it from starting),
 * and what is left stays as plain text. Cheap when the text has no pipe at all.
 */
export function fenceTables(md: string): string {
  if (!md.includes("|")) return md;
  const cached = lruGet(fenceTablesCache, md);
  if (cached !== undefined) return cached;
  const normalized = md.includes("\r") ? md.replace(/\r\n?/g, "\n") : md;
  const lines = normalized.split("\n");
  const inCode = new Uint8Array(lines.length);
  let hasTableFence = false;
  scanLines(lines, (_, i, fence, opening) => {
    if (fence !== null) inCode[i] = 1;
    if (opening && fence?.lang === "bosun-table") hasTableFence = true;
  });
  const out: string[] = [];
  let changed = false;
  const row = (k: number) => k < lines.length && inCode[k] === 0 && lines[k]!.length <= MAX_TABLE_LINE && lines[k]!.includes("|") && lines[k]!.trim() !== "";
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
      hasTableFence = true;
      i = end - 1;
      continue;
    }
    out.push(line);
  }
  const paired = hasTableFence ? pairTables(out) : out;
  const result = changed || paired !== out ? paired.join("\n") : normalized;
  return lruSet(fenceTablesCache, md, result);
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
  const units: { from: number; end: number; title: string; table: string[] }[] = [];
  scanLines(lines, (_, i, fence, opening) => {
    if (!opening || fence?.lang !== "bosun-table") return;
    const t = titledTable(lines, i - 2);
    if (t) units.push({ from: i - 2, ...t });
  });
  if (units.length < 2) return lines;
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
  if (!md.includes("```") && !md.includes("~~~")) return null;
  const cached = lruGet(openFenceCache, md);
  if (cached !== undefined) return cached;
  const lines = md.split("\n");
  const open = scanLines(lines);
  const result = open ? { lang: open.lang, body: lines.slice(open.start + 1).join("\n") } : null;
  return lruSet(openFenceCache, md, result);
}
