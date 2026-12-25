// What agents write in their replies (docs/chart-spec.md): ```bosun-chart and ```bosun-stats
// blocks of JSON, and plain Markdown tables. This module reads and checks them; it runs no code
// from the reply and draws nothing (./draw.ts and ./ChartBlock.tsx draw).
import { inlineText, parseInline, type Span } from "./inline.ts";

/** At most this many series are drawn in their own colour (Fish Charts' eight); the rest fold into one 「其他」. */
export const MAX_SERIES = 8;
/** Budgets of a block, checked before anything is parsed or allocated (docs/chart-spec.md). */
export const LIMITS = {
  /** UTF-8 bytes of a block's JSON. */
  bytes: 256 * 1024,
  /** Nesting of arrays and objects (a chart needs 4). */
  depth: 6,
  points: 2000,
  series: 50,
  bars: 50,
  tiles: 8,
  bands: 10,
  /** Titles, names, labels and notes are cut to this many characters. */
  text: 80,
  /** A table cell (Markdown tables) is cut to this many characters. */
  cell: 200,
  tableRows: 500,
  tableColumns: 20,
  /** The raw data shown under 查看原始数据. */
  raw: 4000,
} as const;
/** Values a chart can place: zero, or a magnitude between these. Others are rejected (table). */
export const VALUE_RANGE = { min: 1e-9, max: 1e15 } as const;

/** Up / down colors (a setting): red up, green down by default. Theme tokens (`trend-red`, `trend-green`, each with a dark value). */
export const UP_DOWN = {
  "red-up": { up: "trend-red", down: "trend-green" },
  "green-up": { up: "trend-green", down: "trend-red" },
} as const;
export type UpDownSetting = keyof typeof UP_DOWN;

export type ValueFormat = { unit: string; decimals: number; signed: boolean };
export type Series = { name: string; values: (number | null)[] };
/** An annotation band between two x positions (indices), e.g. 午休. */
export type Band = { from: number; to: number; label: string };

export type XYChart = {
  type: "line" | "area";
  title: string;
  subtitle: string;
  x: string[];
  series: Series[];
  bands: Band[];
  y: ValueFormat & { min?: number; max?: number };
  /** Series folded into 「其他」 (beyond the eighth). */
  folded: string[];
  /** All series as written, for the table view and CSV. */
  all: Series[];
};

export type BarChart = {
  type: "bar";
  title: string;
  subtitle: string;
  bars: { label: string; value: number }[];
  name: string;
  y: ValueFormat;
};

export type Chart = XYChart | BarChart;

export type StatTile = { label: string; value: string; note: string; delta: string | null; deltaSign: -1 | 0 | 1 };

export type TableData = {
  head: string[];
  rows: string[][];
  align: ("left" | "center" | "right" | null)[];
  /** Columns whose cells are all numbers (they align right and sort by value). */
  numeric: boolean[];
  /** Numeric columns whose values carry a + / − sign: colored up and down. */
  signed: boolean[];
  /** Said under the table when it shows only part of the data. */
  note?: string;
  /** The cells' inline Markdown as styled runs (a Markdown table's; `head` and `rows` hold their plain text). */
  headSpans?: Span[][];
  rowSpans?: Span[][][];
};

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string; table: TableData | null; raw: string };

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** Text of a field, cut to `max` characters. */
const str = (v: unknown, max: number = LIMITS.text) => {
  const t = typeof v === "string" ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : "";
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
/** A value a chart can place (finite, zero or within `VALUE_RANGE`). */
export const drawable = (v: number) => Number.isFinite(v) && (v === 0 || (Math.abs(v) >= VALUE_RANGE.min && Math.abs(v) <= VALUE_RANGE.max));

/** Bytes and nesting of a block, measured before `JSON.parse` sees it. */
export function checkBudget(raw: string): string | null {
  // UTF-8 is at most 3 bytes per UTF-16 unit: skip encoding when that is under the budget.
  const bytes = raw.length * 3 <= LIMITS.bytes ? raw.length : new TextEncoder().encode(raw).length;
  if (bytes > LIMITS.bytes) return `数据太大（${Math.ceil(bytes / 1024)} KB，最多 ${LIMITS.bytes / 1024} KB）`;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (inString) {
      if (c === 92) i++; // backslash: skip the escaped character
      else if (c === 34) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 91 || c === 123) {
      if (++depth > LIMITS.depth) return `数据嵌套太深（超过 ${LIMITS.depth} 层）`;
    } else if (c === 93 || c === 125) depth--;
  }
  return null;
}

function readJson(raw: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  const over = checkBudget(raw);
  if (over) return { ok: false, reason: over };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, reason: "数据不是有效的 JSON" };
  }
}

function readFormat(y: unknown): ValueFormat & { min?: number; max?: number } {
  const o = (y && typeof y === "object" ? y : {}) as Record<string, unknown>;
  const decimals = isNum(o.decimals) ? Math.max(0, Math.min(6, Math.round(o.decimals))) : -1;
  return {
    unit: typeof o.unit === "string" ? o.unit.slice(0, 8) : "",
    decimals,
    signed: o.signed === true,
    ...(o.min !== undefined ? { min: o.min as number } : {}),
    ...(o.max !== undefined ? { max: o.max as number } : {}),
  };
}

/**
 * The table a broken chart still gives: x down the first column, the series that read whole. Only
 * what the table can show is looked at: the first `tableRows` points of the first
 * `tableColumns − 1` series.
 */
function salvage(o: Record<string, unknown>): TableData | null {
  const x = Array.isArray(o.x) ? o.x.slice(0, LIMITS.tableRows).map((v) => str(v, LIMITS.cell)) : [];
  const series = Array.isArray(o.series) ? o.series.slice(0, LIMITS.tableColumns - 1) : [];
  const good: { name: string; values: unknown[] }[] = [];
  for (const [i, s] of series.entries()) {
    const values = s && typeof s === "object" ? (s as { values?: unknown }).values : null;
    if (!Array.isArray(values)) continue;
    const shown = values.slice(0, LIMITS.tableRows);
    if (shown.every((v) => v === null || (isNum(v) && drawable(v)))) good.push({ name: str((s as { name?: unknown }).name) || `序列 ${i + 1}`, values: shown });
  }
  const n = Math.min(LIMITS.tableRows, Math.max(x.length, ...good.map((s) => s.values.length), 0));
  if (n === 0 || good.length === 0) return null;
  const head = ["", ...good.map((s) => s.name)];
  const rows = Array.from({ length: n }, (_, r) => [x[r] ?? String(r + 1), ...good.map((s) => (isNum(s.values[r]) ? String(s.values[r]) : ""))]);
  return tableFrom(head, rows, null);
}

/** At most `LIMITS.raw` characters of the raw block for 查看原始数据. */
export function rawPreview(raw: string): string {
  return raw.length > LIMITS.raw ? `${raw.slice(0, LIMITS.raw)}\n…（共 ${raw.length.toLocaleString("en-US")} 字，只显示前 ${LIMITS.raw.toLocaleString("en-US")} 字）` : raw;
}

const fail = (reason: string, raw: string, o: Record<string, unknown> | null): Parsed<never> => ({
  ok: false,
  reason,
  table: o ? salvage(o) : null,
  raw,
});

/** Reads a ```bosun-chart block: line, area or bar. */
export function parseChart(raw: string): Parsed<Chart> {
  const json = readJson(raw);
  if (!json.ok) return fail(json.reason, raw, null);
  if (!json.value || typeof json.value !== "object" || Array.isArray(json.value)) return fail("数据应是一个 JSON 对象", raw, null);
  const o = json.value as Record<string, unknown>;
  const type = o.type;
  if (type !== "line" && type !== "area" && type !== "bar") return fail(`不支持的图表类型「${str(type, 20) || "空"}」（支持 line、area、bar）`, raw, o);
  if ("y2" in o || (Array.isArray(o.series) && o.series.slice(0, LIMITS.series).some((s) => s && typeof s === "object" && "axis" in s))) {
    return fail("不支持双 Y 轴，请拆成两张图", raw, o);
  }
  if (!Array.isArray(o.x) || o.x.length === 0) return fail("缺少 x 轴的取值（x）", raw, o);
  if (o.x.length > LIMITS.points) return fail(`点太多（${o.x.length} 个，最多 ${LIMITS.points} 个）`, raw, o);
  if (!o.x.every((v) => typeof v === "string" || isNum(v))) return fail("x 轴的取值应是文字或数字", raw, o);
  if (!Array.isArray(o.series) || o.series.length === 0) return fail("没有数据序列（series）", raw, o);
  if (o.series.length > LIMITS.series) return fail(`序列太多（${o.series.length} 个，最多 ${LIMITS.series} 个）`, raw, o);
  const x = o.x.map((v) => str(v, 40));
  const series: Series[] = [];
  for (const [i, s] of o.series.entries()) {
    const n = i + 1;
    if (!s || typeof s !== "object") return fail(`第 ${n} 个序列应是对象`, raw, o);
    const values = (s as { values?: unknown }).values;
    if (!Array.isArray(values)) return fail(`第 ${n} 个序列缺少数值（values）`, raw, o);
    if (values.length !== x.length) return fail(`第 ${n} 个序列缺少数值（应有 ${x.length} 个，实际 ${values.length} 个）`, raw, o);
    const bad = values.findIndex((v) => v !== null && !isNum(v));
    if (bad >= 0) return fail(`第 ${n} 个序列第 ${bad + 1} 个值不是数字`, raw, o);
    const extreme = values.findIndex((v) => v !== null && !drawable(v as number));
    if (extreme >= 0) return fail(`第 ${n} 个序列第 ${extreme + 1} 个值超出可画范围（绝对值应为 0 或在 1e-9 到 1e15 之间）`, raw, o);
    series.push({ name: str((s as { name?: unknown }).name) || `序列 ${n}`, values: values as (number | null)[] });
  }
  const title = str(o.title);
  const subtitle = str(o.subtitle);
  const y = readFormat(o.y);
  if (y.min !== undefined || y.max !== undefined) {
    const ok = (v: unknown) => v === undefined || (isNum(v) && drawable(v));
    if (!ok(y.min) || !ok(y.max) || (y.min !== undefined && y.max !== undefined && !(y.min < y.max))) return fail("y 轴范围无效（min 应小于 max，且在可画范围内）", raw, o);
  }
  if (type === "bar") {
    if (series.length > 1) return fail("条形图只画一个序列，请拆开或改用折线", raw, o);
    if (x.length > LIMITS.bars) return fail(`条目太多（${x.length} 个，最多 ${LIMITS.bars} 个）`, raw, o);
    const bars = x.map((label, i) => ({ label, value: series[0]!.values[i] ?? 0 }));
    // A ranking: longest first, unless the agent asked for its own order.
    if (o.sort !== "none") bars.sort((a, b) => b.value - a.value);
    return { ok: true, value: { type, title, subtitle, bars, name: series[0]!.name, y: { unit: y.unit, signed: y.signed, decimals: y.decimals < 0 ? autoDecimals(bars.map((b) => b.value)) : y.decimals } } };
  }
  const bands: Band[] = [];
  if (Array.isArray(o.bands)) {
    for (const b of o.bands.slice(0, LIMITS.bands)) {
      if (!b || typeof b !== "object") continue;
      const r = b as Record<string, unknown>;
      const at = (v: unknown) => (isNum(v) && Number.isInteger(v) && v >= 0 && v < x.length ? v : x.indexOf(str(v, 40)));
      const from = at(r.from);
      const to = at(r.to ?? r.from);
      // A band off the axis is dropped; the chart still draws.
      if (from < 0 || to < 0) continue;
      const band = { from: Math.min(from, to), to: Math.max(from, to), label: str(r.label, 20) };
      // The same stretch twice is one band (the first label): bands are keyed by their stretch.
      if (!bands.some((b) => b.from === band.from && b.to === band.to)) bands.push(band);
    }
  }
  const decimals = y.decimals < 0 ? autoDecimals(series.flatMap((s) => s.values)) : y.decimals;
  const fold = foldSeries(series);
  if (!fold) return fail("合并「其他」时数值超出可画范围", raw, o);
  return { ok: true, value: { type, title, subtitle, x, series: fold.kept, bands, y: { ...y, decimals }, folded: fold.folded, all: series } };
}

/** Beyond `MAX_SERIES`, the ninth series on are summed point by point into 「其他」; null when a
 * sum leaves the drawable range (it never becomes Infinity). */
export function foldSeries(series: Series[]): { kept: Series[]; folded: string[] } | null {
  if (series.length <= MAX_SERIES) return { kept: series, folded: [] };
  const head = series.slice(0, MAX_SERIES);
  const rest = series.slice(MAX_SERIES);
  const n = series[0]!.values.length;
  const values: (number | null)[] = [];
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let any = false;
    for (const s of rest) {
      const v = s.values[i];
      if (!isNum(v)) continue;
      sum += v;
      any = true;
      if (!Number.isFinite(sum) || Math.abs(sum) > VALUE_RANGE.max) return null;
    }
    values.push(any ? Math.round(sum * 1e6) / 1e6 : null);
  }
  return { kept: [...head, { name: "其他", values }], folded: rest.map((s) => s.name) };
}

/** Reads a ```bosun-stats block: `{ "items": [...] }` or the array alone. */
export function parseStats(raw: string): Parsed<StatTile[]> {
  const json = readJson(raw);
  if (!json.ok) return fail(json.reason, raw, null);
  const v = json.value;
  const items = Array.isArray(v) ? v : v && typeof v === "object" ? (v as { items?: unknown }).items : null;
  if (!Array.isArray(items) || items.length === 0) return fail("没有指标（items）", raw, null);
  if (items.length > LIMITS.tiles) return fail(`指标太多（${items.length} 个，最多 ${LIMITS.tiles} 个）`, raw, null);
  const tiles: StatTile[] = [];
  for (const [i, it] of items.entries()) {
    if (!it || typeof it !== "object") return fail(`第 ${i + 1} 个指标应是对象`, raw, null);
    const o = it as Record<string, unknown>;
    if (!str(o.label)) return fail(`第 ${i + 1} 个指标缺少名称（label）`, raw, null);
    if (o.value === undefined || (typeof o.value !== "string" && !isNum(o.value))) return fail(`第 ${i + 1} 个指标缺少数值（value）`, raw, null);
    if (isNum(o.value) && !drawable(o.value)) return fail(`第 ${i + 1} 个指标的数值超出范围`, raw, null);
    const f = readFormat(o);
    const value = isNum(o.value) ? formatValue(o.value, { unit: f.unit, decimals: f.decimals < 0 ? autoDecimals([o.value]) : f.decimals, signed: f.signed }) : str(o.value, 40);
    let delta: string | null = null;
    let deltaSign: -1 | 0 | 1 = 0;
    if (isNum(o.delta) && drawable(o.delta)) {
      deltaSign = o.delta > 0 ? 1 : o.delta < 0 ? -1 : 0;
      delta = formatValue(o.delta, { unit: typeof o.deltaUnit === "string" ? o.deltaUnit.slice(0, 8) : "", decimals: autoDecimals([o.delta]), signed: true });
    }
    tiles.push({ label: str(o.label, 40), value, note: str(o.note, 60), delta, deltaSign });
  }
  return { ok: true, value: tiles };
}

/** Enough decimals for the values as written (at most 2). */
export function autoDecimals(values: (number | null)[]): number {
  let d = 0;
  for (const v of values) {
    if (!isNum(v)) continue;
    const s = String(v);
    const dot = s.indexOf(".");
    if (dot >= 0 && !s.includes("e")) d = Math.max(d, Math.min(2, s.length - dot - 1));
  }
  return d;
}

/** "−1.88%", "+5.74%", "10,439 亿": a true minus sign, a plus when signed, thousands grouped.
 * Never throws: decimals are kept to 0–6, a value off the drawable range shows in e-notation, and
 * a nonzero value too small for the decimals keeps two significant digits instead of reading 0. */
export function formatValue(v: number, f: ValueFormat): string {
  if (!Number.isFinite(v)) return "—";
  const decimals = Math.max(0, Math.min(6, Math.round(f.decimals) || 0));
  if (Math.abs(v) >= 1e21) return `${v < 0 ? "−" : f.signed ? "+" : ""}${Math.abs(v).toExponential(2)}${f.unit}`;
  const fixed = Math.abs(v).toFixed(decimals);
  const sign = v === 0 ? "" : v < 0 ? "−" : f.signed ? "+" : "";
  // A value that is not zero never shows as 0: too small for the decimals, it gets two
  // significant digits ("0.0040", "1.0e-9").
  if (v !== 0 && Number(fixed) === 0) return `${sign}${Math.abs(v).toPrecision(2)}${f.unit}`;
  const [int, frac] = fixed.split(".");
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}${grouped}${frac ? `.${frac}` : ""}${f.unit}`;
}

// Tables

/** A number in a cell: "+5.74%", "−2.65%", "10,439 亿", "1.2k"; null when the cell is not one. */
export function cellNumber(cell: string): number | null {
  const t = cell.trim().replace(/[−–]/g, "-").replace(/,/g, "");
  const m = /^([+-]?)\s*(\d+(?:\.\d+)?|\.\d+)\s*(%|‰|[a-zA-Z]{1,3}|[一-鿿]{1,2})?$/.exec(t);
  if (!m) return null;
  const n = Number(m[2]);
  return m[1] === "-" ? -n : n;
}

const hasSign = (cell: string) => /^\s*[+\-−–]/.test(cell);

export function tableFrom(head: string[], rows: string[][], align: TableData["align"] | null): TableData {
  const cols = head.length;
  const numeric: boolean[] = [];
  const signed: boolean[] = [];
  for (let c = 0; c < cols; c++) {
    const cells = rows.map((r) => r[c] ?? "").filter((v) => v.trim() !== "");
    const isNumeric = c > 0 && cells.length > 0 && cells.every((v) => cellNumber(v) !== null);
    numeric.push(isNumeric);
    signed.push(isNumeric && cells.every((v) => hasSign(v) || cellNumber(v) === 0) && cells.some(hasSign));
  }
  return { head, rows, align: align ?? head.map((_, c) => (numeric[c] ? "right" : null)), numeric, signed };
}

const DELIM_CELL = /^\s*:?-+:?\s*$/;

/**
 * Cells of a pipe-table row: outer pipes optional, `\\|` is a pipe inside a cell. Each cell is
 * trimmed first, and only then bounded: it keeps at most `LIMITS.cell` characters of its text
 * (padding does not count), and a cell cut short ends in "…" so it can never pass for a
 * delimiter cell. It stops after `LIMITS.tableColumns + 1` cells (one more, so a caller still
 * sees a column count mismatch).
 */
export function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith("|")) t = t.slice(1);
  if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
  const max = LIMITS.tableColumns + 1;
  const cells: string[] = [];
  let cur = ""; // the cell's text so far, without leading or trailing padding
  let pad = ""; // whitespace seen after `cur`, kept only if more text follows
  let cut = false;
  const add = (ch: string) => {
    if (cut) return;
    if (/\s/.test(ch)) {
      if (cur && pad.length <= LIMITS.cell) pad += ch;
      return;
    }
    if (cur.length + pad.length + 1 <= LIMITS.cell) {
      cur += pad + ch;
      pad = "";
    } else {
      cur = cur.slice(0, LIMITS.cell - 1) + "…";
      cut = true;
    }
  };
  for (let i = 0; i < t.length && cells.length < max; i++) {
    const ch = t[i]!;
    if (ch === "\\" && t[i + 1] === "|") {
      add("|");
      i++;
    } else if (ch === "|") {
      cells.push(cur);
      cur = pad = "";
      cut = false;
    } else add(ch);
  }
  if (cells.length < max) cells.push(cur);
  return cells;
}

export function isDelimiterRow(line: string): boolean {
  if (line.length > LIMITS.tableColumns * (LIMITS.cell + 8) || !line.includes("-")) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((c) => DELIM_CELL.test(c)) && (line.includes("|") || cells.length === 1);
}

/** Inline Markdown a cell shows as plain text: emphasis markers, code ticks and links gone, code verbatim. */
export function cellText(md: string): string {
  return inlineText(parseInline(md));
}

/** A GitHub pipe table (header, delimiter row, body); null when `text` is not one. */
export function parseMarkdownTable(text: string): TableData | null {
  const lines = text.split("\n", 2 + LIMITS.tableRows + 1).filter((l) => l.trim() !== "");
  if (lines.length < 2 || !isDelimiterRow(lines[1]!)) return null;
  const spans = (c: string) => parseInline(c);
  const cell = (c: string) => str(cellText(c), LIMITS.cell);
  const headSource = splitRow(lines[0]!).slice(0, LIMITS.tableColumns);
  const head = headSource.map(cell);
  const align = splitRow(lines[1]!)
    .slice(0, head.length)
    .map((c): "left" | "center" | "right" | null => {
      const l = c.startsWith(":");
      const r = c.endsWith(":");
      return l && r ? "center" : r ? "right" : l ? "left" : null;
    });
  while (align.length < head.length) align.push(null);
  const source = lines.slice(2, 2 + LIMITS.tableRows).map((l) => {
    const cells = splitRow(l).slice(0, head.length);
    return head.map((_, c) => cells[c] ?? "");
  });
  const t = tableFrom(head, source.map((r) => r.map(cell)), null);
  // Alignment as written wins; numbers align right where the table says nothing.
  return {
    ...t,
    align: align.map((a, c) => a ?? (t.numeric[c] ? "right" : null)),
    headSpans: headSource.map(spans),
    rowSpans: source.map((r) => r.map(spans)),
  };
}

/** The order of the rows (their indexes) by a column: numbers by value, text by locale; blanks last; ties keep their order. */
export function sortOrder(t: TableData, col: number, dir: "asc" | "desc"): number[] {
  const k = dir === "asc" ? 1 : -1;
  return t.rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const va = a.r[col] ?? "";
      const vb = b.r[col] ?? "";
      if (!va.trim() || !vb.trim()) return (!va.trim() ? 1 : 0) - (!vb.trim() ? 1 : 0) || a.i - b.i;
      if (t.numeric[col]) return ((cellNumber(va) ?? 0) - (cellNumber(vb) ?? 0)) * k || a.i - b.i;
      return va.localeCompare(vb, "zh-CN") * k || a.i - b.i;
    })
    .map((x) => x.i);
}

/** Rows ordered by a column (see `sortOrder`). */
export function sortRows(t: TableData, col: number, dir: "asc" | "desc"): string[][] {
  return sortOrder(t, col, dir).map((i) => t.rows[i]!);
}

/** Next sort of a column header press: descending, ascending, then as written. */
export function nextSort(cur: { col: number; dir: "asc" | "desc" } | undefined, col: number): { col: number; dir: "asc" | "desc" } | undefined {
  if (!cur || cur.col !== col) return { col, dir: "desc" };
  return cur.dir === "desc" ? { col, dir: "asc" } : undefined;
}

/**
 * The chart's data as the table view shows it: within the table budget (the first
 * `tableColumns − 1` series and `tableRows` points, also after a fold kept every series), with a
 * note when that is not all of it. CSV still has everything.
 */
export function chartTable(c: Chart): TableData {
  if (c.type === "bar") return tableFrom(["", c.name], c.bars.map((b) => [b.label, formatValue(b.value, c.y)]), null);
  const shown = c.all.slice(0, LIMITS.tableColumns - 1);
  const n = Math.min(c.x.length, LIMITS.tableRows);
  const t = tableFrom(
    ["", ...shown.map((s) => s.name)],
    c.x.slice(0, n).map((x, i) => [x, ...shown.map((s) => (s.values[i] === null ? "" : formatValue(s.values[i]!, c.y)))]),
    null,
  );
  const cut = shown.length < c.all.length || n < c.x.length;
  return cut ? { ...t, note: `表格只显示前 ${shown.length} 个序列、前 ${n} 个点（共 ${c.all.length} 个序列、${c.x.length} 个点）；完整数据请复制 CSV` } : t;
}

/**
 * A CSV field. Text a spreadsheet would read as a formula (`=`, `+`, `-`, `@`, a tab or a carriage
 * return first) gets a leading `'`, unless it is a plain number ("+5.74%", "-2"); typed numbers
 * are written as they are.
 */
function csvCell(v: string | number | null): string {
  if (v === null) return "";
  let t = String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(t) && cellNumber(t) === null) t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

/** RFC 4180 CSV of the raw values (numbers as written, no units). */
export function toCsv(c: Chart | TableData): string {
  let head: string[];
  let rows: (string | number | null)[][];
  if ("head" in c) {
    head = c.head;
    rows = c.rows;
  } else if (c.type === "bar") {
    head = ["", c.name];
    rows = c.bars.map((b) => [b.label, b.value]);
  } else {
    head = ["", ...c.all.map((s) => s.name)];
    rows = c.x.map((x, i) => [x, ...c.all.map((s) => s.values[i] ?? null)]);
  }
  return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\n");
}

/** A short stable key of a block's text (UI state is kept by item and block). */
export function blockKey(itemId: string, name: string, text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return `${itemId}:${name}:${(h >>> 0).toString(36)}`;
}
