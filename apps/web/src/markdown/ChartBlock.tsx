// Charts, stat tiles and tables inside a reply. Nothing from the reply runs: the blocks are JSON that spec.ts reads. While a
// block is still being written it shows a placeholder, and one that cannot be read says why and offers what does read.
import React, { useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon.tsx";
import { useModalFocus } from "../components/useModalFocus.ts";
import { copyText, useFlash } from "./CodeBlock.tsx";
import { useMessageText } from "./context.ts";
import { DataTable } from "./DataTable.tsx";
import { copyChartImage } from "./draw.ts";
import { readTablePair, type ChartLang } from "./fences.ts";
import { HBarChart } from "./fish/HBarChart.tsx";
import { LineChart } from "./fish/LineChart.tsx";
import { PAIR, pairMinWidth, rowValueSize } from "./layout.ts";
import { restoreMath } from "./math.ts";
import { type Chart, chartTable, parseChart, parseMarkdownTable, parseStats, rawPreview, type StatTile, type TableData, toCsv } from "./spec.ts";
import { useWidth } from "./useWidth.ts";

/** The height of a chart's plot in a thread. */
const PLOT_HEIGHT = 200;

function TablePair({ text }: { text: string }) {
  const [ref, width] = useWidth<HTMLDivElement>(0);
  const parts = useMemo(() => readTablePair(text).map(p => ({ title: p.title, text: p.table, table: parseMarkdownTable(p.table) })), [text]);
  return (
    <div ref={ref} className="md-pair" style={{ columnGap: PAIR.gap }}>
      {parts.map((part, i) => (
        <div key={i} style={{ minWidth: pairMinWidth(width) }}>
          <strong>{part.title}</strong>
          {part.table ? <DataTable table={part.table} /> : <pre className="md-unread">{part.text}</pre>}
        </div>
      ))}
    </div>
  );
}

function StatsRow({ tiles }: { tiles: StatTile[] }) {
  const [ref, width] = useWidth<HTMLDivElement>(0);
  // Tiles are at least 150px wide with 10px between them, and share what a line has left.
  const perRow = Math.max(1, Math.min(tiles.length, Math.floor((width + 10) / 160)));
  const size = rowValueSize(tiles.map(t => t.value), tiles.map(() => (width ? (width - 10 * (perRow - 1)) / perRow : 0)));
  return (
    <div ref={ref} className="md-stats">
      {tiles.map((tile, i) => (
        <div key={i}>
          <span>{tile.label}</span>
          <strong className="truncate" style={{ fontSize: size }}>{tile.value}</strong>
          <span>
            {tile.note}
            {tile.delta && tile.deltaSign !== 0 && <em data-up={tile.deltaSign > 0}>{tile.note ? " " : ""}{tile.delta}</em>}
          </span>
        </div>
      ))}
    </div>
  );
}

/** Shows its table instead when drawing throws on data that the checks let through. */
class DrawGuard extends React.Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch() {
    this.props.onFail();
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

function ToolButton({ label, icon, pressed, onClick }: { label: string; icon: string; pressed?: boolean; onClick: () => void }) {
  return (
    <button type="button" aria-label={label} title={label} {...(pressed === undefined ? {} : { "aria-pressed": pressed })} onClick={onClick}>
      <Icon name={icon} size={14} />
    </button>
  );
}

function ChartCard({ chart, full = false }: { chart: Chart; full?: boolean }) {
  const [asTable, setAsTable] = useState(false);
  const [broken, setBroken] = useState(false);
  const [message, flash] = useFlash<string>();
  const [fullscreen, setFullscreen] = useState(false);
  const table = useMemo(() => chartTable(chart), [chart]);
  const said = broken && asTable ? "这张图画不出来，已改用表格" : message;
  return (
    <div className="md-card">
      <div className="md-card__head">
        <div>
          <strong>{chart.title}</strong>
          <span>{chart.subtitle}</span>
          <small role="status">{said}</small>
        </div>
        <div className="md-card__tools">
          <ToolButton label="表格视图" icon="table" pressed={asTable} onClick={() => setAsTable(!asTable)} />
          <ToolButton label="复制数据（CSV）" icon="copy" onClick={() => void copyText(toCsv(chart)).then(() => flash("已复制 CSV"), () => flash("无法复制"))} />
          <ToolButton label="复制为图片" icon="image" onClick={() => void copyChartImage(chart).then(() => flash("已复制图片"), () => flash("这台设备不能复制图片"))} />
          {!full && <ToolButton label="全屏" icon="maximize" onClick={() => setFullscreen(true)} />}
        </div>
      </div>
      {asTable || broken ? <DataTable table={table} /> : (
        <DrawGuard onFail={() => { setBroken(true); setAsTable(true); }}>
          {chart.type === "bar" ? <HBarChart chart={chart} /> : <LineChart chart={chart} height={full ? Math.max(PLOT_HEIGHT, window.innerHeight - 300) : PLOT_HEIGHT} />}
        </DrawGuard>
      )}
      {fullscreen && <ChartFullscreen chart={chart} onClose={() => setFullscreen(false)} />}
    </div>
  );
}

function ChartFullscreen({ chart, onClose }: { chart: Chart; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalFocus(ref);
  return createPortal(
    <div
      className="md-fullscreen"
      onMouseDown={e => e.target === e.currentTarget && onClose()}
      onKeyDown={e => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onClose();
      }}
    >
      <div ref={ref} role="dialog" aria-modal="true" aria-label="全屏图表">
        <button type="button" className="btn btn--secondary btn--kit" autoFocus onClick={onClose}>关闭</button>
        <ChartCard chart={chart} full />
      </div>
    </div>,
    document.body,
  );
}

function ChartPlaceholder() {
  return (
    <div className="md-card md-card--pending" role="status">
      <i />
      <span>正在生成图表…（数据还在流式输出）</span>
    </div>
  );
}

function ChartFallback({ title, reason, table, raw }: { title: string; reason: string; table: TableData | null; raw: string }) {
  const [asTable, setAsTable] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  return (
    <div className="md-card md-card--unread">
      <strong>{title}</strong>
      <span>{table ? `${reason}，可以用表格查看能读懂的部分。` : `${reason}。`}</span>
      <div className="md-card__choices">
        {table && <button type="button" className="btn btn--secondary btn--compact" aria-expanded={asTable} onClick={() => setAsTable(!asTable)}>{asTable ? "收起表格" : "以表格查看"}</button>}
        <button type="button" className="btn btn--ghost btn--compact" aria-expanded={showRaw} onClick={() => setShowRaw(!showRaw)}>{showRaw ? "收起原始数据" : "查看原始数据"}</button>
      </div>
      {asTable && table && <DataTable table={table} />}
      {showRaw && <pre className="md-card__raw">{rawPreview(raw)}</pre>}
    </div>
  );
}

/** A chart, stats or table block of a reply. `live` says that the reply is still writing it. */
export const ReplyBlock = React.memo(function ReplyBlock({ name, text, live }: { name: ChartLang; text: string; live: boolean }) {
  const { formulas } = useMessageText();
  if (name === "bosun-tables") return <TablePair text={text} />;
  if (name === "bosun-table") {
    const table = parseMarkdownTable(text);
    return table ? <DataTable table={table} /> : <pre className="md-unread">{restoreMath(text, formulas)}</pre>;
  }
  if (live) return <ChartPlaceholder />;
  if (name === "bosun-stats") {
    const read = parseStats(text);
    return read.ok ? <StatsRow tiles={read.value} /> : <ChartFallback title="这段指标数据无法渲染" reason={read.reason} table={null} raw={read.raw} />;
  }
  const read = parseChart(text);
  return read.ok ? <ChartCard chart={read.value} /> : <ChartFallback title="这段图表数据无法渲染" reason={read.reason} table={read.table} raw={read.raw} />;
});
