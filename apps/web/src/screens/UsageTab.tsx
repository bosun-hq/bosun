import React, { useMemo, useState } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import {
  compactNumber,
  formatBalance,
  formatMoney,
  formatPercent,
  formatResetCountdown,
  runtimeMeta,
  type BosunDataSource,
  type MachineId,
  type RuntimeLabel,
  type UsageChartStyle,
  type UsageMetric,
  type UsageRange,
  type UsageSnapshot,
  type UsageViewTab,
} from "@bosun/client-core";
import { RuntimeDot, SegmentedControl } from "../components/Primitives.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import { usePreferences } from "../state/preferences.tsx";

const RANGE_OPTIONS: readonly { id: UsageRange; label: string }[] = [
  { id: "24h", label: "24 小时" },
  { id: "7d", label: "7 天" },
  { id: "30d", label: "30 天" },
];

function metricValue(amount: number, metric: UsageMetric): string {
  return metric === "cost" ? formatMoney(amount) : compactNumber(amount);
}

function SwimlanesChart({
  data,
  metric,
}: {
  data: UsageSnapshot;
  metric: UsageMetric;
}) {
  const [selectedIdx, setSelectedIdx] = useState<number | null>(null);
  const runtimes = data.activeRuntimes;
  const buckets = data.buckets;

  const { globalMax, totalsByRuntime, grandTotal } = useMemo(() => {
    let max = 0;
    let grand = 0;
    const totals = new Map<RuntimeLabel, number>();
    for (const rt of runtimes) totals.set(rt, 0);
    for (const b of buckets) {
      const map = metric === "cost" ? b.byRuntimeCost : b.byRuntimeTokens;
      for (const rt of runtimes) {
        const v = map[rt] ?? 0;
        if (v > max) max = v;
        totals.set(rt, (totals.get(rt) ?? 0) + v);
        grand += v;
      }
    }
    return { globalMax: max || 1, totalsByRuntime: totals, grandTotal: grand || 1 };
  }, [buckets, runtimes, metric]);

  const activeBucket = selectedIdx !== null ? buckets[selectedIdx] : null;
  const startLabel = buckets[0]?.label ?? "";
  const midLabel = buckets[Math.floor(buckets.length / 2)]?.label ?? "";
  const endLabel = buckets[buckets.length - 1]?.label ?? "";

  return (
    <div data-testid="usage-chart-swimlanes" style={{ display: "flex", flexDirection: "column" }}>
      {activeBucket && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "6px 10px",
            marginBottom: 8,
            borderRadius: 8,
            background: "var(--fill-weak)",
            fontSize: 12,
            color: "var(--subtitle)",
          }}
        >
          <span className="tabular" style={{ fontWeight: 500, color: "var(--title)" }}>
            {activeBucket.label}
          </span>
          <span className="tabular">
            {runtimes
              .map(rt => {
                const map = metric === "cost" ? activeBucket.byRuntimeCost : activeBucket.byRuntimeTokens;
                return `${runtimeMeta(rt).shortLabel} ${metricValue(map[rt] ?? 0, metric)}`;
              })
              .join(" · ")}
          </span>
        </div>
      )}

      {runtimes.map((rt, idx) => {
        const meta = runtimeMeta(rt);
        const rtTotal = totalsByRuntime.get(rt) ?? 0;
        const share = rtTotal / grandTotal;
        return (
          <div
            key={rt}
            style={{
              padding: "12px 0",
              borderTop: idx > 0 ? "1px solid var(--hairline)" : "none",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                <RuntimeDot runtime={rt} size={8} />
                <span style={{ fontSize: 14, fontWeight: 500, color: "var(--title)" }}>{rt}</span>
                <span className="tabular" style={{ fontSize: 12, color: "var(--description)" }}>
                  {formatPercent(share)}
                </span>
              </div>
              <span className="tabular" style={{ fontSize: 14, fontWeight: 600, color: "var(--title)" }}>
                {metricValue(rtTotal, metric)}
              </span>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "flex-end",
                gap: 2,
                height: 36,
                width: "100%",
              }}
            >
              {buckets.map((b, bIdx) => {
                const map = metric === "cost" ? b.byRuntimeCost : b.byRuntimeTokens;
                const val = map[rt] ?? 0;
                const heightPx = val > 0 ? Math.max(4, Math.round((val / globalMax) * 34)) : 2;
                const isSelected = selectedIdx === bIdx;
                return (
                  <button
                    key={b.key}
                    type="button"
                    aria-label={`${rt} ${b.label} ${metricValue(val, metric)}`}
                    onClick={() => setSelectedIdx(prev => (prev === bIdx ? null : bIdx))}
                    onMouseEnter={() => setSelectedIdx(bIdx)}
                    style={{
                      flex: "1 1 0",
                      height: 36,
                      display: "flex",
                      alignItems: "flex-end",
                      justifyContent: "center",
                      padding: 0,
                    }}
                  >
                    <span
                      style={{
                        width: "100%",
                        maxWidth: 10,
                        height: heightPx,
                        borderRadius: 2,
                        background: val > 0 ? meta.colorVar : "var(--fill-medium)",
                        opacity: selectedIdx !== null && !isSelected ? 0.35 : val > 0 ? 0.92 : 0.45,
                        transition: "height 220ms var(--ease-out), opacity 120ms var(--ease-out)",
                      }}
                    />
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}

      <div
        className="tabular"
        style={{
          display: "flex",
          justifyContent: "space-between",
          paddingTop: 6,
          borderTop: "1px solid var(--fish-baseline)",
          fontSize: 11,
          color: "var(--helper)",
        }}
      >
        <span>{startLabel}</span>
        <span>{midLabel}</span>
        <span>{endLabel}</span>
      </div>
    </div>
  );
}

function StackedBarsChart({
  data,
  metric,
}: {
  data: UsageSnapshot;
  metric: UsageMetric;
}) {
  const [focusedRuntime, setFocusedRuntime] = useState<RuntimeLabel | null>(null);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const runtimes = data.activeRuntimes;
  const buckets = data.buckets;

  const { maxBucketTotal, runtimeTotals, grandTotal } = useMemo(() => {
    let maxT = 0;
    let grand = 0;
    const totals = new Map<RuntimeLabel, number>();
    for (const rt of runtimes) totals.set(rt, 0);
    for (const b of buckets) {
      const map = metric === "cost" ? b.byRuntimeCost : b.byRuntimeTokens;
      let sum = 0;
      for (const rt of runtimes) {
        const v = map[rt] ?? 0;
        sum += v;
        totals.set(rt, (totals.get(rt) ?? 0) + v);
      }
      if (sum > maxT) maxT = sum;
      grand += sum;
    }
    return { maxBucketTotal: maxT || 1, runtimeTotals: totals, grandTotal: grand || 1 };
  }, [buckets, runtimes, metric]);

  const hovered = hoverIdx !== null ? buckets[hoverIdx] : null;

  return (
    <div data-testid="usage-chart-stacked" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {/* Interactive runtime focus strips (tap to highlight single runtime, dim others to 0.14) */}
      <div style={{ display: "grid", gridTemplateColumns: `repeat(${Math.max(1, runtimes.length)}, minmax(0, 1fr))`, gap: 8 }}>
        {runtimes.map(rt => {
          const val = runtimeTotals.get(rt) ?? 0;
          const active = focusedRuntime === rt;
          const dimmed = focusedRuntime !== null && !active;
          return (
            <button
              key={rt}
              type="button"
              data-testid={`stacked-focus:${rt}`}
              onClick={() => setFocusedRuntime(prev => (prev === rt ? null : rt))}
              style={{
                padding: "8px 10px",
                borderRadius: 10,
                border: `1px solid ${active ? "var(--border)" : "var(--hairline)"}`,
                background: active ? "var(--fill-weak)" : "transparent",
                textAlign: "left",
                opacity: dimmed ? 0.45 : 1,
                transition: "opacity 140ms var(--ease-out)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <RuntimeDot runtime={rt} size={7} />
                <span className="truncate" style={{ fontSize: 12, color: "var(--subtitle)", fontWeight: 500 }}>
                  {runtimeMeta(rt).shortLabel}
                </span>
              </div>
              <div className="tabular" style={{ fontSize: 14, fontWeight: 600, color: "var(--title)", marginTop: 4 }}>
                {metricValue(val, metric)}
              </div>
              <div className="tabular" style={{ fontSize: 11, color: "var(--description)" }}>
                {formatPercent(val / grandTotal)}
              </div>
            </button>
          );
        })}
      </div>

      {hovered && (
        <div
          className="tabular"
          style={{
            padding: "6px 10px",
            borderRadius: 8,
            background: "var(--fill-weak)",
            fontSize: 12,
            color: "var(--subtitle)",
            display: "flex",
            justifyContent: "space-between",
          }}
        >
          <span style={{ fontWeight: 600, color: "var(--title)" }}>{hovered.label}</span>
          <span>
            合计{" "}
            {metricValue(
              runtimes.reduce((acc, rt) => acc + ((metric === "cost" ? hovered.byRuntimeCost : hovered.byRuntimeTokens)[rt] ?? 0), 0),
              metric,
            )}
          </span>
        </div>
      )}

      <div
        style={{
          height: 128,
          display: "flex",
          alignItems: "flex-end",
          gap: 3,
          borderBottom: "1px solid var(--fish-baseline)",
          backgroundImage:
            "repeating-linear-gradient(to top, transparent, transparent 31px, var(--fish-grid) 31px, var(--fish-grid) 32px)",
        }}
      >
        {buckets.map((b, idx) => {
          const map = metric === "cost" ? b.byRuntimeCost : b.byRuntimeTokens;
          return (
            <button
              key={b.key}
              type="button"
              aria-label={b.label}
              onClick={() => setHoverIdx(prev => (prev === idx ? null : idx))}
              onMouseEnter={() => setHoverIdx(idx)}
              style={{
                flex: "1 1 0",
                height: 120,
                display: "flex",
                flexDirection: "column-reverse",
                alignItems: "center",
                gap: 1,
                padding: 0,
              }}
            >
              {runtimes.map(rt => {
                const v = map[rt] ?? 0;
                if (v <= 0) return null;
                const h = Math.max(2, Math.round((v / maxBucketTotal) * 114));
                const isDimmed = focusedRuntime !== null && focusedRuntime !== rt;
                return (
                  <span
                    key={rt}
                    style={{
                      width: "100%",
                      maxWidth: 14,
                      height: h,
                      borderRadius: 2,
                      background: runtimeMeta(rt).colorVar,
                      opacity: isDimmed ? 0.14 : 0.92,
                      transition: "opacity 160ms var(--ease-out)",
                    }}
                  />
                );
              })}
            </button>
          );
        })}
      </div>

      <div className="tabular" style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--helper)" }}>
        <span>{buckets[0]?.label ?? ""}</span>
        <span>{buckets[Math.floor(buckets.length / 2)]?.label ?? ""}</span>
        <span>{buckets[buckets.length - 1]?.label ?? ""}</span>
      </div>
    </div>
  );
}

function CumulativeMatrixChart({
  data,
  metric,
}: {
  data: UsageSnapshot;
  metric: UsageMetric;
}) {
  const runtimes = data.activeRuntimes;
  const buckets = data.buckets;

  const { points, maxCell } = useMemo(() => {
    let running = 0;
    let peakCell = 0;
    const cum: number[] = [];
    for (const b of buckets) {
      const map = metric === "cost" ? b.byRuntimeCost : b.byRuntimeTokens;
      for (const rt of runtimes) {
        const v = map[rt] ?? 0;
        if (v > peakCell) peakCell = v;
        running += v;
      }
      cum.push(running);
    }
    const maxCum = running || 1;
    const width = 260;
    const height = 100;
    const pts = cum
      .map((val, i) => {
        const x = cum.length > 1 ? (i / (cum.length - 1)) * width : width;
        const y = height - (val / maxCum) * (height - 8) - 4;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
    return { points: pts, maxCell: peakCell || 1 };
  }, [buckets, runtimes, metric]);

  return (
    <div
      data-testid="usage-chart-cumulative-matrix"
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))",
        gap: 16,
      }}
    >
      <div>
        <div style={{ fontSize: 12, color: "var(--description)", marginBottom: 8 }}>累计消耗曲线</div>
        <svg viewBox="0 0 260 100" style={{ width: "100%", height: 108, display: "block" }} role="img" aria-label="累计消耗曲线">
          <line x1="0" y1="96" x2="260" y2="4" stroke="var(--fish-previous)" strokeWidth="1" strokeDasharray="4 4" />
          {points && (
            <polyline
              fill="none"
              stroke="var(--primary)"
              strokeWidth="1.8"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={points}
            />
          )}
        </svg>
        <div className="tabular" style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: "var(--helper)" }}>
          <span>{buckets[0]?.label ?? ""}</span>
          <span>均匀参考虚线</span>
          <span>{buckets[buckets.length - 1]?.label ?? ""}</span>
        </div>
      </div>

      <div>
        <div style={{ fontSize: 12, color: "var(--description)", marginBottom: 8 }}>运行时活跃密度矩阵</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {runtimes.map(rt => {
            const meta = runtimeMeta(rt);
            return (
              <div key={rt} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="truncate" style={{ width: 64, fontSize: 11.5, color: "var(--subtitle)", flexShrink: 0 }}>
                  {meta.shortLabel}
                </span>
                <div style={{ display: "flex", flex: 1, gap: 2 }}>
                  {buckets.map(b => {
                    const map = metric === "cost" ? b.byRuntimeCost : b.byRuntimeTokens;
                    const v = map[rt] ?? 0;
                    const opacity = v > 0 ? Math.max(0.18, Math.min(1, v / maxCell)) : 0.08;
                    return (
                      <span
                        key={b.key}
                        title={`${rt} · ${b.label}: ${metricValue(v, metric)}`}
                        style={{
                          flex: "1 1 0",
                          height: 18,
                          borderRadius: 3,
                          background: v > 0 ? meta.colorVar : "var(--fill-strong)",
                          opacity,
                        }}
                      />
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function UsageTab({ source }: { source: BosunDataSource }) {
  const { usageChartStyle } = usePreferences();
  const [tab, setTab] = useState<UsageViewTab>("cost");
  const [range, setRange] = useState<UsageRange>("30d");
  const [machineId, setMachineId] = useState<MachineId | null>(null);
  const [runtime, setRuntime] = useState<RuntimeLabel | null>(null);
  const [picker, setPicker] = useState<"machine" | "runtime" | "range" | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const machines = source.machines();
  const data = useMemo(
    () => source.usage({ range, machineId, runtime }),
    [source, range, machineId, runtime],
  );

  const metric: UsageMetric = tab === "tokens" ? "tokens" : "cost";
  const machineLabel = machineId ? machines.find(m => m.id === machineId)?.name ?? "机器" : "所有机器";
  const runtimeLabel = runtime ?? "所有运行时";
  const rangeLabel = RANGE_OPTIONS.find(r => r.id === range)?.label ?? "30 天";

  const splitTotal = Math.max(
    1,
    data.tokenSplit.cacheRead + data.tokenSplit.cacheWrite + data.tokenSplit.output + data.tokenSplit.uncachedInput,
  );
  const splitParts = [
    { key: "cacheRead", label: "缓存读取", value: data.tokenSplit.cacheRead, color: "var(--title)" },
    { key: "output", label: "输出", value: data.tokenSplit.output, color: "var(--subtitle)" },
    { key: "cacheWrite", label: "缓存写入", value: data.tokenSplit.cacheWrite, color: "var(--description)" },
    { key: "uncached", label: "未缓存输入", value: data.tokenSplit.uncachedInput, color: "var(--fill-strong)" },
  ];

  const renderChart = (style: UsageChartStyle) => {
    if (style === "stacked") return <StackedBarsChart data={data} metric={metric} />;
    if (style === "cumulative_matrix") return <CumulativeMatrixChart data={data} metric={metric} />;
    return <SwimlanesChart data={data} metric={metric} />;
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, background: "var(--surface)" }} data-testid="usage-tab">
      <header className="top-header" style={{ justifyContent: "space-between", background: "var(--surface)", paddingRight: 8 }}>
        <h1 className="top-header__title">用量</h1>

        <div style={{ display: "flex", alignItems: "center", gap: 6, overflowX: "auto", scrollbarWidth: "none" }}>
          <button
            type="button"
            className="trigger-pill"
            style={{ minHeight: 36 }}
            data-testid="usage-filter-machine"
            onClick={() => setPicker("machine")}
          >
            <span className="truncate" style={{ maxWidth: 92 }}>{machineLabel}</span>
            <ChevronDown size={12} strokeWidth={1.8} />
          </button>

          <button
            type="button"
            className="trigger-pill"
            style={{ minHeight: 36 }}
            data-testid="usage-filter-runtime"
            onClick={() => setPicker("runtime")}
          >
            <span className="truncate" style={{ maxWidth: 88 }}>{runtimeLabel}</span>
            <ChevronDown size={12} strokeWidth={1.8} />
          </button>

          {tab !== "limits" && (
            <button
              type="button"
              className="trigger-pill"
              style={{ minHeight: 36 }}
              data-testid="usage-filter-range"
              onClick={() => setPicker("range")}
            >
              <span className="tabular">{rangeLabel}</span>
              <ChevronDown size={12} strokeWidth={1.8} />
            </button>
          )}

          <button
            type="button"
            className="btn--icon"
            aria-label="刷新用量"
            disabled={refreshing}
            onClick={async () => {
              setRefreshing(true);
              try {
                await source.refreshUsage();
              } finally {
                setRefreshing(false);
              }
            }}
          >
            <RefreshCw size={17} strokeWidth={1.8} />
          </button>
        </div>
      </header>

      <div style={{ padding: "10px 18px 6px", background: "var(--bg)" }}>
        <div style={{ maxWidth: 820, margin: "0 auto", width: "100%" }}>
          <SegmentedControl
            label="用量视图"
            fullWidth
            testId="usage-view-segments"
            value={tab}
            onChange={setTab}
            items={[
              { id: "cost", label: "费用" },
              { id: "tokens", label: "token" },
              { id: "limits", label: "限制" },
            ]}
          />
        </div>
      </div>

      <div className="scroll-body">
        <div className="usage-page">
          {tab !== "limits" ? (
            <>
              {/* Frameless 32px Total + Subtitle + 3-column summary */}
              <div>
                <div className="usage-total" data-testid="usage-headline-total">
                  {metric === "cost" ? formatMoney(data.totalCostUsd) : compactNumber(data.totalTokens)}
                </div>
                <div className="tabular" style={{ fontSize: 13, color: "var(--description)", marginTop: 4 }}>
                  {data.sessions} 个会话 · {data.activeRuntimes.length} 个已启用运行时
                </div>

                <div className="usage-kpi-grid">
                  <div>
                    <div style={{ fontSize: 12, color: "var(--description)" }}>缓存读取</div>
                    <div className="tabular" style={{ fontSize: 15, fontWeight: 600, color: "var(--title)", marginTop: 2 }}>
                      {compactNumber(data.tokenSplit.cacheRead)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 12, color: "var(--description)" }}>输出</div>
                    <div className="tabular" style={{ fontSize: 15, fontWeight: 600, color: "var(--title)", marginTop: 2 }}>
                      {compactNumber(data.tokenSplit.output)}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 12, color: "var(--description)" }}>缓存节省</div>
                    <div className="tabular" style={{ fontSize: 15, fontWeight: 600, color: "var(--success-fg)", marginTop: 2 }}>
                      {formatMoney(data.tokenSplit.cacheSavingsUsd)}
                    </div>
                  </div>
                </div>
              </div>

              <div className="usage-divider" />

              {/* Chart Section (controlled by usageChartStyle) */}
              {renderChart(usageChartStyle)}

              <div className="usage-divider" />

              {/* 6px Horizontal Proportional Bar */}
              <div>
                <div style={{ fontSize: 13, fontWeight: 500, color: "var(--title)", marginBottom: 8 }}>
                  {metric === "cost" ? "按类型统计的费用分布" : "按类型统计的 token 分布"}
                </div>
                <div
                  style={{
                    height: 6,
                    borderRadius: 999,
                    overflow: "hidden",
                    display: "flex",
                    gap: 2,
                    background: "var(--fill-weak)",
                  }}
                >
                  {splitParts.map(part => (
                    <span
                      key={part.key}
                      style={{
                        width: `${Math.max(2, (part.value / splitTotal) * 100)}%`,
                        background: part.color,
                        display: "block",
                      }}
                    />
                  ))}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 16px", marginTop: 10 }}>
                  {splitParts.map(part => (
                    <div key={part.key} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                      <span style={{ width: 6, height: 6, borderRadius: 999, background: part.color }} />
                      <span style={{ color: "var(--description)" }}>{part.label}</span>
                      <span className="tabular" style={{ color: "var(--title)", fontWeight: 500 }}>
                        {compactNumber(part.value)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="usage-divider" />

              {/* Frameless Model Ranking with 2px brand-colored bottom ratio bar */}
              <div>
                <div style={{ fontSize: 13, fontWeight: 500, color: "var(--title)", marginBottom: 8 }}>
                  模型排行
                </div>
                {data.models.map((row, idx) => {
                  const share = metric === "cost" ? row.shareCost : row.shareTokens;
                  const meta = runtimeMeta(row.runtime);
                  return (
                    <div
                      key={`${row.runtime}:${row.model}`}
                      style={{
                        padding: "10px 0",
                        borderTop: idx > 0 ? "1px solid var(--hairline)" : "none",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          <span className="tabular" style={{ fontSize: 12, color: "var(--helper)", width: 16 }}>
                            {idx + 1}
                          </span>
                          <span className="mono truncate" style={{ fontSize: 13.5, fontWeight: 500, color: "var(--title)" }}>
                            {row.model}
                          </span>
                        </div>
                        <div className="tabular" style={{ display: "inline-flex", alignItems: "baseline", gap: 10, flexShrink: 0 }}>
                          <span style={{ fontSize: 12, color: "var(--description)" }}>{formatPercent(share)}</span>
                          <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--title)" }}>
                            {metric === "cost" ? formatMoney(row.costUsd) : compactNumber(row.tokens)}
                          </span>
                        </div>
                      </div>
                      <div
                        style={{
                          marginTop: 6,
                          marginLeft: 24,
                          height: 2,
                          borderRadius: 1,
                          background: "var(--fill-weak)",
                          overflow: "hidden",
                        }}
                      >
                        <div
                          style={{
                            height: "100%",
                            width: `${Math.max(3, Math.round(share * 100))}%`,
                            background: meta.colorVar,
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            /* Live Quota Limits View (frameless, <=15% warning sorted first, 7px bar + pace tick) */
            <div data-testid="usage-limits-view">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingBottom: 8, fontSize: 12, color: "var(--description)" }}>
                <span>低余量运行时优先靠前展示</span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span style={{ width: 2, height: 10, background: "var(--title)", opacity: 0.65, display: "inline-block" }} />
                  <span>均匀消耗节奏参考线</span>
                </span>
              </div>

              {data.limits.map((lim, idx) => {
                const isLow = lim.kind === "percent" && (lim.limited || (lim.remainingPct ?? 100) <= 15);
                const meta = runtimeMeta(lim.runtime);
                return (
                  <div
                    key={lim.id}
                    data-testid={`limit-row:${lim.id}`}
                    style={{
                      padding: "14px 0",
                      borderTop: idx > 0 ? "1px solid var(--hairline)" : "1px solid var(--hairline)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <RuntimeDot runtime={lim.runtime} size={8} />
                          <span style={{ fontSize: 15, fontWeight: 600, color: "var(--title)" }}>{lim.runtime}</span>
                          {isLow && <span className="badge badge--warning">低余量</span>}
                        </div>
                        <div className="tabular" style={{ fontSize: 12.5, color: "var(--description)", marginTop: 2 }}>
                          {lim.windowLabel} · {lim.machineName}
                          {lim.resetAt ? ` · ${formatResetCountdown(lim.resetAt)}` : ""}
                        </div>
                      </div>

                      <div
                        className="tabular"
                        style={{
                          fontSize: 22,
                          fontWeight: 600,
                          color: isLow ? "var(--warning-fg)" : "var(--title)",
                          flexShrink: 0,
                        }}
                      >
                        {lim.kind === "percent"
                          ? lim.limited
                            ? "已满"
                            : `${lim.remainingPct ?? 0}%`
                          : lim.kind === "tokens"
                            ? compactNumber(lim.tokenCount ?? 0)
                            : formatBalance(lim.balanceUsd ?? 0)}
                      </div>
                    </div>

                    {lim.kind === "percent" && (
                      <div className="usage-bar-track">
                        <div
                          className="usage-bar-fill"
                          style={{
                            width: `${Math.max(2, Math.min(100, lim.remainingPct ?? 0))}%`,
                            background: isLow ? "var(--warning)" : meta.colorVar,
                          }}
                        />
                        {lim.pacePct !== undefined && (
                          <span
                            className="usage-pace-tick"
                            style={{ left: `${Math.max(2, Math.min(98, lim.pacePct))}%` }}
                            title={`均匀节奏参考 ${lim.pacePct}%`}
                          />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <ChoiceSheet
        open={picker === "machine"}
        title="筛选机器"
        selected={machineId ?? "__all__"}
        choices={[
          { id: "__all__", label: "所有机器" },
          ...machines.map(m => ({ id: m.id, label: m.name, subtitle: m.os })),
        ]}
        onSelect={id => setMachineId(id === "__all__" ? null : id)}
        onClose={() => setPicker(null)}
      />

      <ChoiceSheet
        open={picker === "runtime"}
        title="筛选运行时"
        selected={runtime ?? "__all__"}
        choices={[
          { id: "__all__", label: "所有运行时" },
          ...(["Claude Code", "Codex", "Antigravity"] as RuntimeLabel[]).map(rt => ({ id: rt, label: rt })),
        ]}
        onSelect={id => setRuntime(id === "__all__" ? null : (id as RuntimeLabel))}
        onClose={() => setPicker(null)}
      />

      <ChoiceSheet
        open={picker === "range"}
        title="时间范围"
        selected={range}
        choices={RANGE_OPTIONS}
        onSelect={setRange}
        onClose={() => setPicker(null)}
      />
    </div>
  );
}
