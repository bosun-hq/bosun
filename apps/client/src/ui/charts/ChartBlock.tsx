// Charts, stat tiles and tables inside replies (Desktop-Charts), drawn natively: Fish Charts cards (#674) with the
// line, area and ranking primitives of ./fish, views for tiles and tables. Nothing from the reply runs: blocks are
// JSON read by ./spec.ts. While a block is still streaming it shows a placeholder; a block that does not read
// falls back to a table of what does, with the reason and the raw data.
import { Clipboard, computed, OffscreenCanvas, platform, Scroll, signal, Text, token, View, windowSize } from "nsh";
import { Dialog, type TextViewCustomNode } from "nsh/base";
import type { Store } from "../../store";
import { popupLinkContextMenu, popupTableCellContextMenu } from "../context-menus";
import { Glyph, type GlyphName } from "../glyphs";
import { Button, ink } from "../kit";
import { openMessageLink } from "../links";
import { measured } from "../measure";
import { countMake } from "../makes";
import { markStreamed, tableStateKey, wasStreamed } from "../streamed";
import { chartAxis, chartSeries, tickText } from "./axis";
import { drawExport, exportSize } from "./draw";
import { FishCard } from "./fish/Card";
import { HBarChart } from "./fish/HBarChart";
import { LineChart } from "./fish/LineChart";
import { fishText } from "./fish/style";
import type { Span } from "./inline";
import { PAIR, pairMinWidth, rowValueSize } from "./layout";
import { CHART_LANGS, type ChartLang, readTablePair } from "./markdown";
import {
  type BarChart,
  blockKey,
  LIMITS,
  type Chart,
  chartTable,
  formatValue,
  nextSort,
  parseChart,
  parseMarkdownTable,
  parseStats,
  rawPreview,
  sortOrder,
  type StatTile,
  type TableData,
  toCsv,
  UP_DOWN,
  type XYChart,
} from "./spec";

/** What a block needs from the row it is in. */
export type BlockContext = {
  store: Store;
  itemId: () => string;
  /** The reply is still streaming (used to avoid native ScrollView remount churn on live tables). */
  streaming?: () => boolean;
  /** The reply is still streaming and ends inside this block. */
  streamingOpen: (lang: string, text: string) => boolean;
};

/** The text view's extensions: these fences become custom nodes (`renderReplyBlock`). */
export const REPLY_EXTENSIONS = CHART_LANGS.map((lang) => ({ name: lang, language: lang }));

function flash(store: Store, key: string, text: string) {
  store.setBlockState(key, { flash: text });
  setTimeout(() => store.blockState(key).flash === text && store.setBlockState(key, { flash: undefined }), 1500);
}

// Tables

export const TABLE_COLLAPSE_AFTER = 15;
export const TABLE_COLLAPSED_ROWS = 10;

const runClass = (run: Span) => [
  run.code && "font-mono text-xs text-code-fg",
  run.strong && "font-semibold",
  run.em && "italic",
  run.del && "line-through",
  run.link && "text-primary underline",
].filter(Boolean).join(" ");

/** A cell's text: its inline Markdown as styled runs (code as a chip like the paragraphs', links clickable and right-clickable), or plain text. */
function CellRuns(props: { spans?: Span[]; text: string; store: Store; csv?: () => string }) {
  const styled = () => !!props.spans && props.spans.some((run) => run.code || run.strong || run.em || run.del || run.link);
  return (
    <If when={styled() ? props.spans : undefined} else={<>{props.text}</>}>
      {(spans) => (
        <Each of={spans()} key="index">
          {(run) => {
            const href = () => run().link;
            return (
              <Text
                role={href() ? "link" : undefined}
                class={runClass(run())}
                style={run().code ? { backgroundColor: token("fill") } : undefined}
                onPress={href() ? () => openMessageLink(props.store, href()!) : undefined}
                onContextMenu={platform.desktop && href()
                  ? (e) => popupLinkContextMenu({
                      store: props.store,
                      url: href()!,
                      label: run().text,
                      at: e.pagePosition,
                      extra: props.csv ? [{ label: "复制表格（CSV）", onSelect: () => { void Clipboard.writeText(props.csv!()).catch(() => {}); } }] : undefined,
                    })
                  : undefined}
              >
                {run().text}
              </Text>
            );
          }}
        </Each>
      )}
    </If>
  );
}

/** A sortable table: numbers right-aligned in tabular figures, signed numbers in the up / down
 * colors, the first column fixed while the others scroll sideways. Columns are laid out as columns
 * (every cell of a column in one stack) so widths agree without measuring. */
export function DataTable(props: { table: () => TableData; stateKey: () => string; store: Store; testID?: string; streaming?: () => boolean }) {
  const s = props.store;
  countMake(`table:${props.stateKey()}`);
  const t = () => props.table();
  const sort = () => s.blockState(props.stateKey()).sort;
  // Row indexes in display order (a cell finds its styled runs by its row's own index).
  const order = computed(() => {
    const so = sort();
    return so && so.col < t().head.length ? sortOrder(t(), so.col, so.dir) : t().rows.map((_, i) => i);
  });
  // A table of more than TABLE_COLLAPSE_AFTER rows that arrives complete (history, a reload) shows its first TABLE_COLLAPSED_ROWS
  // (of the sorted order) until opened; one that streamed in front of the reader stays open (./streamed.ts). The choice is kept with
  // the block's other state under the message and the table's place in it, so it survives every streamed chunk and a recycled row.
  const long = () => t().rows.length > TABLE_COLLAPSE_AFTER;
  const streamedIn = wasStreamed(props.stateKey());
  const open = () => s.blockState(props.stateKey()).all ?? streamedIn;
  // The table is cut at LIMITS.tableRows (the rest of such a reply stays text): then the control says it shows that many, not "all".
  const rowsLabel = () => (open() ? "收起" : t().rows.length >= LIMITS.tableRows ? `显示前 ${t().rows.length} 行（已到上限）` : `显示全部 ${t().rows.length} 行`);
  const shown = computed(() => (long() && !open() ? order().slice(0, TABLE_COLLAPSED_ROWS) : order()));
  const colors = () => ({ up: token(UP_DOWN[s.upDown()].up), down: token(UP_DOWN[s.upDown()].down) });
  const cellColor = (c: number, v: string) => {
    if (!t().signed[c]) return undefined;
    const n = v.trim();
    return /^[+]/.test(n) ? colors().up : /^[-−–]/.test(n) ? colors().down : undefined;
  };
  const csv = () => toCsv(t());
  const tableHeight = () => 35 + shown().length * 37;
  const Column = (cp: { c: number; grow: boolean }) => {
    const right = () => t().align[cp.c] === "right";
    const center = () => t().align[cp.c] === "center";
    const arrow = () => (sort()?.col === cp.c ? (sort()!.dir === "desc" ? " ↓" : " ↑") : "");
    return (
      <View style={{ flexGrow: cp.grow ? 1 : 0, flexShrink: 0, maxWidth: cp.grow ? undefined : 220 }}>
        <View
          role="button"
          testID={`${props.testID ?? "table"}:head:${cp.c}`}
          accessibilityLabel={`${t().head[cp.c] || "第 1 列"}${sort()?.col === cp.c ? (sort()!.dir === "desc" ? "，降序" : "，升序") : ""}，按此列排序`}
          onPress={() => s.setBlockState(props.stateKey(), { sort: nextSort(sort(), cp.c) })}
          class="h-[35px] justify-center border-b border-hairline px-2 active:bg-fill-weak"
          classList={{ "items-end": right(), "items-center": center() }}
        >
          <Text class={`${cp.grow ? "" : "truncate "}text-xs font-semibold text-description`}>
            <CellRuns spans={t().headSpans?.[cp.c]} text={t().head[cp.c] ?? ""} store={s} csv={csv} />
            {arrow()}
          </Text>
        </View>
        <Each of={shown()} key="index">
          {(at) => {
            const cellText = () => t().rows[at()]?.[cp.c] ?? "";
            const cellSpans = () => t().rowSpans?.[at()]?.[cp.c];
            const soleLink = () => {
              const spans = cellSpans();
              if (!spans) return undefined;
              const links = spans.filter((run) => run.link);
              return links.length === 1 && spans.every((run) => run.link || !run.text.trim()) ? links[0] : undefined;
            };
            return (
              <View
                class="h-[37px] justify-center border-b border-hairline px-2"
                classList={{ "items-end": right(), "items-center": center() }}
                onContextMenu={platform.desktop ? (e) => {
                  const link = soleLink();
                  if (link?.link) {
                    popupLinkContextMenu({
                      store: s,
                      url: link.link,
                      label: link.text,
                      at: e.pagePosition,
                      extra: [{ label: "复制表格（CSV）", onSelect: () => { void Clipboard.writeText(csv()).catch(() => {}); } }],
                    });
                  } else {
                    popupTableCellContextMenu({ text: cellText(), csv, at: e.pagePosition });
                  }
                } : undefined}
              >
                <Text
                  class={`${cp.grow ? "" : "truncate "}text-[13px] text-body`}
                  style={{ color: cellColor(cp.c, cellText()), fontVariant: t().numeric[cp.c] ? ["tabular-nums"] : undefined }}
                >
                  <CellRuns spans={cellSpans()} text={cellText()} store={s} csv={csv} />
                </Text>
              </View>
            );
          }}
        </Each>
      </View>
    );
  };
  const restCols = () => (
    <Each of={t().head.slice(1)} key="index">
      {(_, i) => <Column c={i() + 1} grow />}
    </Each>
  );
  // While the reply is still streaming, each delta remounts the custom node; drawing columns directly without a native
  // horizontal ScrollView avoids macOS NSScrollView sizing/paint churn that hid columns 1..N until the stream settled.
  return (
    <View testID={props.testID} class="w-full gap-1.5">
      <View class="w-full flex-row">
        <Column c={0} grow={false} />
        <If
          when={!props.streaming?.()}
          else={
            <View class="min-w-0 flex-1 flex-row overflow-hidden">
              {restCols()}
            </View>
          }
        >
          <Scroll
            ref={measured(`desk:table-scroll:${props.testID ?? "table"}`)}
            horizontal
            scrollbar={false}
            class="min-w-0 flex-1"
            style={{ height: tableHeight() }}
            contentStyle={{ flexGrow: 1 }}
          >
            <View class="flex-row" style={{ flexGrow: 1, minWidth: "100%" }}>
              {restCols()}
            </View>
          </Scroll>
        </If>
      </View>
      <If when={long()}>
        <View
          role="button"
          testID={`${props.testID ?? "table"}:rows`}
          accessibilityLabel={rowsLabel()}
          accessibilityState={{ expanded: open() }}
          onPress={() => s.setBlockState(props.stateKey(), { all: !open() })}
          class="h-8 flex-row items-center self-start rounded-md px-2 hover:bg-fill-weak active:bg-fill"
        >
          <Text class="text-xs text-subtitle">{rowsLabel()}</Text>
        </View>
      </If>
      <If when={t().note}>{(n) => <Text class="text-xs text-description">{n()}</Text>}</If>
    </View>
  );
}

/** Two titled tables (a gainers and a losers table): side by side where the column holds both at their least width, one under the other where not.
 * Each keeps the id and the state it would have as a table of its own. */
function TablePair(props: { text: string; store: Store; stateKey: () => string; itemId: string; testID: string; streaming?: () => boolean }) {
  // A pair that streamed in front of the reader keeps both of its tables open (./streamed.ts marks the pair's own key).
  const parts = readTablePair(props.text).map((p, i) => {
    if (wasStreamed(props.stateKey())) markStreamed(`${props.stateKey()}:${i}`);
    return { title: p.title, text: p.table, table: parseMarkdownTable(p.table) };
  });
  // The least width of a table, never more than the column itself (a narrower column holds one table at its own width).
  const row = signal(0);
  const least = () => pairMinWidth(row());
  return (
    <View testID={props.testID} onLayout={({ bounds }) => row.set(bounds.size.width)} class="w-full flex-row flex-wrap" style={{ columnGap: PAIR.gap, rowGap: 16 }}>
      <Each of={parts} key="index">
        {(part, i) => (
          <View class="min-w-0 flex-1 gap-1" style={{ minWidth: least() }}>
            <Text class="text-sm font-semibold leading-[22px] text-body">{part().title}</Text>
            <If when={part().table} else={<Text class="font-mono text-xs text-code-fg">{part().text}</Text>}>
              {(table) => (
                <DataTable
                  table={table}
                  stateKey={() => `${props.stateKey()}:${i()}`}
                  store={props.store}
                  testID={`bosun-table:${blockKey(props.itemId, "bosun-table", part().text)}`}
                  streaming={props.streaming}
                />
              )}
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}

// Stat tiles

/** A stat tile. The value takes the size its row gives it (`rowValueSize`), so a figure like `−1.88% / −3.88%` stays on one line (a single
 * 28pt line whatever its size, so the tile never changes height); it shows once the tile has its width, so it never flashes at the wrong
 * size. A rise is the highlight blue and a fall the quiet description ink; a change of zero has no label (Fish Charts, #674). */
function Tile(props: { tile: () => StatTile; size: () => number; ready: () => boolean; onWidth: (width: number) => void }) {
  return (
    <View
      onLayout={({ bounds }) => props.onWidth(bounds.size.width)}
      class="min-w-[150px] flex-1 gap-0.5 rounded-xl border border-hairline bg-surface px-3.5 py-3 shadow-xs"
    >
      <Text class="text-xs text-description">{props.tile().label}</Text>
      <Text class="line-clamp-1 font-semibold text-title" style={{ fontSize: props.size(), lineHeight: 28, opacity: props.ready() ? 1 : 0, fontVariant: ["tabular-nums"] }}>
        {props.tile().value}
      </Text>
      <Text class="text-xs text-description">
        {props.tile().note}
        <If when={props.tile().deltaSign !== 0 ? props.tile().delta : null}>
          {(d) => <Text style={{ color: props.tile().deltaSign > 0 ? token("fish-highlight") : undefined }}>{`${props.tile().note ? " " : ""}${d()}`}</Text>}
        </If>
      </Text>
    </View>
  );
}

export function StatsRow(props: { tiles: () => StatTile[]; testID?: string }) {
  // The width each tile was given: the row's values are sized together so the figures of one row read at one size.
  const widths = signal<number[]>([]);
  const size = computed(() => rowValueSize(props.tiles().map((t) => t.value), widths()));
  const setWidth = (i: number, width: number) => {
    const w = Math.round(width);
    if (widths()[i] !== w) widths.set(Object.assign([], widths(), { [i]: w }));
  };
  return (
    <View testID={props.testID} class="flex-row flex-wrap gap-2.5">
      <Each of={props.tiles()} key="index">
        {(tile, i) => <Tile tile={tile} size={size} ready={() => (widths()[i()] ?? 0) > 0} onWidth={(w) => setWidth(i(), w)} />}
      </Each>
    </View>
  );
}

// Charts

/** The plot of a line or area chart: the Fish line primitive on the chart's own axis, with one pointer handler whatever the number of points. */
function LineChartView(props: { chart: () => XYChart; height: number; testID: string; onFail: () => void }) {
  const c = () => props.chart();
  const axis = computed(() => chartAxis(c()));
  return (
    <LineChart
      testID={props.testID}
      tooltipTestID={`${props.testID}:tooltip`}
      summary={() => `${c().title || (c().type === "area" ? "面积图" : "折线图")}：${c().series.map((s) => s.name).join("、")}`}
      labels={() => c().x}
      series={() => chartSeries(c())}
      area={c().type === "area"}
      ticks={axis().ticks}
      domain={() => ({ min: axis().min, max: axis().max })}
      tickLabel={tickText(c().y)}
      valueText={(v) => formatValue(v, c().y)}
      height={props.height}
      pointer="move"
      bands={() => c().bands}
      onError={props.onFail}
    />
  );
}

/** The ranking: one bar per entry, longest first unless the chart asked for its own order. */
function BarChartView(props: { chart: () => BarChart; testID: string; onFail: () => void }) {
  const c = () => props.chart();
  return (
    <HBarChart
      testID={props.testID}
      tooltipTestID={`${props.testID}:tooltip`}
      summary={() => `${c().title || "条形图"}：${c().bars.map((b) => `${b.label} ${formatValue(b.value, c().y)}`).join("，")}`}
      rows={() => c().bars.map((b, i) => ({ key: String(i), label: b.label, value: b.value }))}
      valueText={(v) => formatValue(v, c().y)}
      onError={props.onFail}
    />
  );
}

function ToolButton(props: { label: string; glyph: GlyphName; testID: string; onPress: () => void; pressed?: boolean }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={props.label}
      accessibilityState={props.pressed === undefined ? undefined : { selected: props.pressed }}
      onPress={props.onPress}
      class="h-7 w-7 shrink-0 items-center justify-center rounded-full active:bg-fill-weak"
      classList={{ "bg-fill": !!props.pressed }}
    >
      <Glyph name={props.glyph} size={14} />
    </View>
  );
}

/** Base64 of bytes (for a `data:` URL the clipboard takes). */
function base64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** 复制为图片: the chart drawn again into an offscreen canvas as a Fish card, as a PNG on the clipboard. */
export async function copyChartImage(chart: Chart, width = 860): Promise<void> {
  const canvas = new OffscreenCanvas(width, exportSize(chart, width));
  drawExport(canvas.getContext("2d"), chart, width);
  const blob = await canvas.convertToBlob({ type: "image/png", scale: 2 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  await Clipboard.writeImage(`data:image/png;base64,${base64(bytes)}`);
}

/** The height of a chart's plot in a thread (the Fish default), and in the full-screen view. */
const PLOT_HEIGHT = 200;

/** A chart in its Fish card: the title and its caption, the tools (表格视图, 复制 CSV, 复制为图片, 全屏), the plot and, under it, the legend. */
export function ChartCard(props: { chart: () => Chart; stateKey: () => string; store: Store; raw: () => string; full?: boolean; testID: string }) {
  const s = props.store;
  const st = () => s.blockState(props.stateKey());
  const xy = () => (props.chart().type === "bar" ? null : (props.chart() as XYChart));
  const bar = () => (props.chart().type === "bar" ? (props.chart() as BarChart) : null);
  const table = computed(() => chartTable(props.chart()));
  // Drawing threw (data the checks let through): the card shows the table instead and says so.
  const drawFailed = () => s.setBlockState(props.stateKey(), { table: true, flash: "这张图画不出来，已改用表格" });
  return (
    <FishCard testID={props.testID}>
      <View class="flex-row flex-wrap items-center gap-2">
        <View class="min-w-0 flex-1 flex-row flex-wrap items-baseline gap-x-3">
          <Text class="text-title" style={fishText.title}>{props.chart().title}</Text>
          <Text class="text-description" style={fishText.caption}>{props.chart().subtitle}</Text>
          <If when={st().flash}>{(f) => <Text testID={`${props.testID}:flash`} class="text-xs text-success-fg">{f()}</Text>}</If>
        </View>
        <View class="shrink-0 flex-row gap-0.5 rounded-full border border-hairline bg-card p-0.5">
          <ToolButton
            testID={`${props.testID}:table`}
            label="表格视图"
            glyph="table"
            pressed={!!st().table}
            onPress={() => s.setBlockState(props.stateKey(), { table: !st().table })}
          />
          <ToolButton
            testID={`${props.testID}:csv`}
            label="复制数据（CSV）"
            glyph="copy"
            onPress={() => void Clipboard.writeText(toCsv(props.chart())).then(() => flash(s, props.stateKey(), "已复制 CSV"))}
          />
          <ToolButton
            testID={`${props.testID}:image`}
            label="复制为图片"
            glyph="image"
            onPress={() =>
              void copyChartImage(props.chart()).then(
                () => flash(s, props.stateKey(), "已复制图片"),
                () => flash(s, props.stateKey(), "这台设备不能复制图片"),
              )
            }
          />
          <If when={!props.full}>
            <ToolButton
              testID={`${props.testID}:full`}
              label="全屏"
              glyph="maximize"
              onPress={() => s.chartFullscreen.set({ itemId: props.stateKey(), name: "bosun-chart", text: props.raw(), key: props.stateKey() })}
            />
          </If>
        </View>
      </View>
      <If
        when={!st().table}
        else={<DataTable table={table} stateKey={() => `${props.stateKey()}:table`} store={s} testID={`${props.testID}:data`} />}
      >
        <If when={xy()}>
          {(c) => <LineChartView chart={c} height={props.full ? Math.max(PLOT_HEIGHT, windowSize().height - 300) : PLOT_HEIGHT} testID={`${props.testID}:plot`} onFail={drawFailed} />}
        </If>
        <If when={bar()}>{(b) => <BarChartView chart={b} testID={`${props.testID}:bars`} onFail={drawFailed} />}</If>
      </If>
    </FishCard>
  );
}

// States

export function ChartPlaceholder(props: { testID: string }) {
  return (
    <FishCard testID={props.testID}>
      <View class="h-3 w-40 rounded-md bg-fill" />
      <View class="h-[120px] items-center justify-center rounded-[12px] bg-fill-weak">
        <Text class="text-description" style={fishText.caption}>正在生成图表…（数据还在流式输出）</Text>
      </View>
    </FishCard>
  );
}

export function ChartFallback(props: { title: string; reason: string; table: TableData | null; raw: string; stateKey: () => string; store: Store; testID: string }) {
  const s = props.store;
  const st = () => s.blockState(props.stateKey());
  return (
    <FishCard testID={props.testID} style={{ borderColor: token("warning-border") }}>
      <Text class="text-title" style={fishText.title}>{props.title}</Text>
      <Text testID={`${props.testID}:reason`} class="text-subtitle" style={fishText.caption}>
        {props.table ? `${props.reason}，可以用表格查看能读懂的部分。` : `${props.reason}。`}
      </Text>
      <View class="flex-row flex-wrap gap-2">
        <If when={props.table}>
          <Button
            testID={`${props.testID}:as-table`}
            label={st().table ? "收起表格" : "以表格查看"}
            compact
            onPress={() => s.setBlockState(props.stateKey(), { table: !st().table })}
          />
        </If>
        <Button
          testID={`${props.testID}:raw`}
          label={st().raw ? "收起原始数据" : "查看原始数据"}
          variant="tertiary"
          compact
          onPress={() => s.setBlockState(props.stateKey(), { raw: !st().raw })}
        />
      </View>
      <If when={st().table && props.table ? props.table : null}>
        {(t) => <DataTable table={t} stateKey={() => `${props.stateKey()}:table`} store={s} testID={`${props.testID}:data`} />}
      </If>
      <If when={st().raw}>
        <Scroll horizontal class="rounded-lg bg-fill-weak">
          <Text testID={`${props.testID}:raw-text`} class="select-text px-2.5 py-2 font-mono text-xs text-title">
            {rawPreview(props.raw)}
          </Text>
        </Scroll>
      </If>
    </FishCard>
  );
}

// The renderer the timeline registers

/** A chart, stats or table block of a reply (`TextView`'s `renderCustom`). */
export function renderReplyBlock(node: TextViewCustomNode, ctx: BlockContext) {
  const name = node.name as ChartLang;
  const text = node.text ?? "";
  if (!(CHART_LANGS as readonly string[]).includes(name)) return <Text class="font-mono text-xs text-code-fg">{text}</Text>;
  return <ReplyBlock name={name} text={text} ctx={ctx} place={node.attributes?.n} />;
}

function ReplyBlock(props: { name: ChartLang; text: string; ctx: BlockContext; full?: boolean; place?: string }) {
  const { store } = props.ctx;
  // What a person did to the block (sorted it, opened it) is kept under the message and the block's place in it, so it survives
  // every streamed chunk (the text, and with it a hash of the text, changes with each); the test id keeps the hash.
  const key = () => (props.place !== undefined ? tableStateKey(props.ctx.itemId(), props.name, props.place) : blockKey(props.ctx.itemId(), props.name, props.text));
  const id = () => `${props.name}:${blockKey(props.ctx.itemId(), props.name, props.text)}`;
  const streaming = () => props.name !== "bosun-table" && props.name !== "bosun-tables" && props.ctx.streamingOpen(props.name, props.text);
  return (
    <If when={!streaming()} else={<ChartPlaceholder testID="chart-placeholder" />}>
      <BlockBody name={props.name} text={props.text} store={store} stateKey={key} testID={id()} itemId={props.ctx.itemId()} full={props.full} streaming={props.ctx.streaming} />
    </If>
  );
}

function BlockBody(props: { name: ChartLang; text: string; store: Store; stateKey: () => string; testID: string; itemId?: string; full?: boolean; streaming?: () => boolean }) {
  if (props.name === "bosun-tables") return <TablePair text={props.text} store={props.store} stateKey={props.stateKey} itemId={props.itemId ?? ""} testID={props.testID} streaming={props.streaming} />;
  if (props.name === "bosun-table") {
    const t = parseMarkdownTable(props.text);
    if (!t) return <Text class="font-mono text-xs text-code-fg">{props.text}</Text>;
    return <DataTable table={() => t} stateKey={props.stateKey} store={props.store} testID={props.testID} streaming={props.streaming} />;
  }
  if (props.name === "bosun-stats") {
    const r = parseStats(props.text);
    if (!r.ok) return <ChartFallback title="这段指标数据无法渲染" reason={r.reason} table={null} raw={r.raw} stateKey={props.stateKey} store={props.store} testID={props.testID} />;
    return <StatsRow tiles={() => r.value} testID={props.testID} />;
  }
  const r = parseChart(props.text);
  if (!r.ok) return <ChartFallback title="这段图表数据无法渲染" reason={r.reason} table={r.table} raw={r.raw} stateKey={props.stateKey} store={props.store} testID={props.testID} />;
  return <ChartCard chart={() => r.value} stateKey={props.stateKey} store={props.store} raw={() => props.text} full={props.full} testID={props.testID} />;
}

/** 全屏: the chart over the window. */
export function ChartFullscreen(props: { store: Store }) {
  const s = props.store;
  const f = () => s.chartFullscreen()!;
  const pad = () => Math.min(48, Math.max(16, Math.floor(windowSize().width * 0.05)));
  return (
    <Dialog
      open
      testID="chart-fullscreen"
      animation="fade"
      accessibilityLabel="全屏图表"
      onOpenChange={(e) => !e.open && s.chartFullscreen.set(null)}
      backdropClass="bg-overlay"
      style={{ width: windowSize().width - pad() * 2, height: windowSize().height - pad() * 2, marginLeft: pad(), marginTop: pad() }}
      class="rounded-2xl bg-background p-6"
    >
      <View class="mb-3 shrink-0 flex-row justify-end">
        <Button testID="chart-fullscreen-close" label="关闭" compact onPress={() => s.chartFullscreen.set(null)} />
      </View>
      <Scroll class="min-h-0 flex-1">
        <BlockBody name="bosun-chart" text={f().text} store={s} stateKey={() => f().key} testID="fullscreen-chart" full />
      </Scroll>
    </Dialog>
  );
}
