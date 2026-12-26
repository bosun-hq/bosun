import React, { useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown } from "lucide-react";
import { compactNumber, formatMoney, formatPercent, type UsageMetric, type UsageSnapshot } from "@bosun/client-core";
import { SegmentedControl } from "../components/Primitives.tsx";
import { RuntimeLogo } from "../components/RuntimeLogo.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import { defaultSort, detailLabel, detailRows, type DetailMode, type DetailRow, type Sort, type SortKey } from "./detail.ts";
import { chartColor } from "./scale.ts";
import "../styles/usage.css";

const PHONE_SORTS: readonly { id: SortKey; label: string }[] = [
  { id: "cost", label: "费用" },
  { id: "tokens", label: "token" },
  { id: "label", label: "名称" },
];

const costText = (row: DetailRow) => (row.cost === null ? "未定价" : formatMoney(row.cost) + (row.partial ? " · 部分" : ""));
const shareText = (row: DetailRow) => (row.share === null ? "—" : formatPercent(row.share));

function ShareBar({ row }: { row: DetailRow }) {
  if (!row.share || !row.runtimes[0]) return null;
  return <span className="usage-table__bar" style={{ width: `${Math.min(100, row.share * 100)}%`, background: chartColor(row.runtimes[0]) }} />;
}

function useDetail(data: UsageSnapshot, metric: UsageMetric) {
  const [chosenMode, setMode] = useState<DetailMode>("model");
  const [chosenSort, setSort] = useState<Sort | null>(null);
  const modes: DetailMode[] = data.machineRows ? ["model", "machine", "day"] : ["model", "day"];
  const mode = modes.includes(chosenMode) ? chosenMode : "model";
  // The token view has no cost column to sort by.
  const sort = chosenSort && (metric === "cost" || chosenSort.by !== "cost") ? chosenSort : defaultSort(mode, metric);
  return {
    mode, sort, setSort,
    rows: detailRows(data, mode, metric, sort),
    switcher: (
      <SegmentedControl<DetailMode> size="sm" label="明细分组" testId="usage-detail-group" value={mode}
        items={modes.map(id => ({ id, label: detailLabel(id, data.range === "24h"), testId: `usage-detail:${id}` }))}
        onChange={next => { setMode(next); setSort(null); }} />
    ),
  };
}

function SortHeader({ by, sort, onSort, className, children }: {
  by: SortKey; sort: Sort; onSort: (next: Sort) => void; className?: string; children: string;
}) {
  const active = sort.by === by;
  const Arrow = sort.desc ? ArrowDown : ArrowUp;
  return (
    <span className={className}>
      <button
        type="button"
        data-testid={`usage-sort:${by}`}
        className={`usage-sort${active ? " usage-sort--on" : ""}`}
        aria-label={`按${children}排序${active ? (sort.desc ? "，当前降序" : "，当前升序") : ""}`}
        // Numbers start with the largest, names with A.
        onClick={() => onSort({ by, desc: active ? !sort.desc : by !== "label" })}
      >
        {children}
        {active && <Arrow size={11} strokeWidth={2} />}
      </button>
    </span>
  );
}

export function DetailTable({ data, metric }: { data: UsageSnapshot; metric: UsageMetric }) {
  const { mode, sort, setSort, rows, switcher } = useDetail(data, metric);
  const priced = metric === "cost";
  return (
    <section data-testid="usage-detail" className="usage-detail">
      <div className="usage-row"><span className="usage-heading">明细</span>{switcher}</div>
      <div className="usage-table tabular">
        <div className="usage-table__row usage-table__row--head">
          <span className="usage-table__rank">#</span>
          <SortHeader by="label" sort={sort} onSort={setSort} className="usage-table__name">{detailLabel(mode, data.range === "24h")}</SortHeader>
          <span className="usage-table__figures">
            {priced && <SortHeader by="cost" sort={sort} onSort={setSort} className="usage-table__cost">费用</SortHeader>}
            <span className="usage-table__share">占比</span>
            <SortHeader by="tokens" sort={sort} onSort={setSort} className="usage-table__token">token</SortHeader>
          </span>
        </div>
        {rows.length === 0 && <div data-testid="usage-detail:empty" className="usage-table__empty">暂无数据</div>}
        {rows.map((row, index) => (
          <div key={row.key} data-testid={`usage-detail:row:${row.key}`} className="usage-table__row">
            <span className="usage-table__rank">{index + 1}</span>
            <div className="usage-table__name" title={[row.label, row.runtimes.join("、")].filter(Boolean).join(" · ")}>
              <span className="usage-table__label">
                {row.runtimes.map(rt => <RuntimeLogo key={rt} runtime={rt} size={14} />)}
                <span className="truncate">{row.label}</span>
              </span>
              {mode === "model" && <span className="usage-table__track"><ShareBar row={row} /></span>}
            </div>
            <span className="usage-table__figures">
              {priced && <span className={`usage-table__cost${row.cost === null ? " usage-table__cost--none" : ""}`}>{costText(row)}</span>}
              <span className="usage-table__share">{shareText(row)}</span>
              <span className="usage-table__token">{compactNumber(row.tokens)}</span>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

export function PhoneDetail({ data, metric }: { data: UsageSnapshot; metric: UsageMetric }) {
  const { mode, sort, setSort, rows, switcher } = useDetail(data, metric);
  const [picking, setPicking] = useState(false);
  return (
    <section data-testid="usage-detail" className="usage-detail usage-detail--phone">
      <div className="usage-row">
        <span className="usage-heading">{mode === "model" ? "模型排行" : "明细"}</span>
        {rows.length > 1 && mode !== "day" && (
          <button type="button" className="trigger-pill" data-testid="usage-sort" onClick={() => setPicking(true)}>
            <span>按{PHONE_SORTS.find(option => option.id === sort.by)!.label}</span>
            <ChevronDown size={12} strokeWidth={1.8} />
          </button>
        )}
        {switcher}
      </div>
      {rows.length === 0 && <div data-testid="usage-detail:empty" className="usage-table__empty">暂无数据</div>}
      {rows.map((row, index) => (
        <div key={row.key} data-testid={mode === "model" ? `usage-model:${row.key}` : `usage-detail:row:${row.key}`} className="usage-phone-row tabular">
          <div className="usage-table__name">
            <span className="usage-table__label">
              {mode === "model" && <span className="usage-table__rank">{index + 1}</span>}
              {row.runtimes.length === 1 && <RuntimeLogo runtime={row.runtimes[0]!} size={14} />}
              <span className="truncate">{row.label}</span>
            </span>
            <ShareBar row={row} />
          </div>
          <span className="usage-phone-row__sum">
            <b>{metric === "tokens" ? compactNumber(row.tokens) : costText(row)}</b>
            {row.share !== null && <span className="usage-tick">{formatPercent(row.share)}</span>}
          </span>
        </div>
      ))}
      <ChoiceSheet open={picking} title={mode === "model" ? "模型排序" : "排序"} selected={sort.by} choices={PHONE_SORTS}
        onSelect={by => setSort({ by, desc: by !== "label" })} onClose={() => setPicking(false)} />
    </section>
  );
}
