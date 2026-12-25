import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Check, ChevronDown, RefreshCw, X } from "lucide-react";
import {
  compactNumber,
  formatBalance,
  formatMoney,
  formatPercent,
  formatResetCountdown,
  quotaEmptyText,
  quotaObservationDigest,
  refreshFailureText,
  roundToTotal,
  runtimeMeta,
  type BosunDataSource,
  type MachineId,
  type QuotaLimitItem,
  type RuntimeLabel,
  type UsageBucket,
  type UsageChartStyle,
  type UsageMetric,
  type UsageRange,
  type UsageSnapshot,
  type UsageViewTab,
} from "@bosun/client-core";
import { RuntimeDot, SegmentedControl } from "../components/Primitives.tsx";
import { RuntimeLogo } from "../components/RuntimeLogo.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import { UsageConsentNote } from "../components/UsageConsentNote.tsx";
import { usePreferences } from "../state/preferences.tsx";
import { ActionButton } from "../components/kit.tsx";

export const ALL_USAGE_RANGES: readonly { id: UsageRange; label: string }[] = [
  { id: "24h", label: "24 小时" },
  { id: "7d", label: "7 天" },
  { id: "30d", label: "30 天" },
  { id: "90d", label: "90 天" },
];

/** Exact `apps/client/src/ui/usage/toolbarLayout.ts` constants. */
export const USAGE_ROW_MIN_WIDTH = 1000;
export const USAGE_NAV_EXTRA_WIDTH = 170;
export const USAGE_PAGE_MAX_WIDTH = 980;
export const USAGE_COMPACT_BREAKPOINT = 880;

export function usageAvailableWidth(windowWidth: number, sidebarOpen: boolean, desktop: boolean, sidebarWidth = 280): number {
  return Math.max(0, windowWidth - (sidebarOpen && desktop ? sidebarWidth : 0));
}

export function usageToolbarLayout(availableWidth: number, sidebarOpen: boolean): "row" | "stacked" {
  return availableWidth >= USAGE_ROW_MIN_WIDTH + (sidebarOpen ? 0 : USAGE_NAV_EXTRA_WIDTH) ? "row" : "stacked";
}

interface UsageRefresh {
  refreshing: boolean;
  /** Why the last refresh failed, until newer numbers arrive. */
  refreshError: string | null;
  onRefresh: () => Promise<void>;
}

export function useUsageRefresh(source: BosunDataSource | null | undefined): UsageRefresh {
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<{ source: BosunDataSource; text: string; digest: string } | null>(null);
  const readings = () => quotaObservationDigest(source?.machines() ?? [], Date.now());
  return {
    refreshing,
    refreshError: failure && failure.source === source && failure.digest === readings() ? failure.text : null,
    onRefresh: async () => {
      if (!source) return;
      setRefreshing(true);
      setFailure(null);
      try {
        await source.refreshUsage();
      } catch (error) {
        setFailure({ source, text: refreshFailureText(error), digest: readings() });
      } finally {
        setRefreshing(false);
      }
    },
  };
}

export interface UsageController extends UsageRefresh {
  tab: UsageViewTab;
  setTab: (tab: UsageViewTab) => void;
  range: UsageRange;
  setRange: (range: UsageRange) => void;
  machineId: MachineId | null;
  setMachineId: (id: MachineId | null) => void;
  runtime: RuntimeLabel | null;
  setRuntime: (rt: RuntimeLabel | null) => void;
  onClose: () => void;
}

function metricValue(amount: number | null, metric: UsageMetric): string {
  if (amount === null) return "—";
  return metric === "cost" ? formatMoney(amount) : compactNumber(amount);
}

/** The sum over buckets and runtimes, or null when they hold usage but no price for any of it. */
function metricSum(buckets: readonly UsageBucket[], runtimes: readonly RuntimeLabel[], metric: UsageMetric): number | null {
  let sum = 0;
  let priced = false;
  let used = false;
  for (const b of buckets) {
    for (const rt of runtimes) {
      const value = (metric === "cost" ? b.byRuntimeCost : b.byRuntimeTokens)[rt];
      sum += value ?? 0;
      priced ||= value !== undefined;
      used ||= (b.byRuntimeTokens[rt] ?? 0) > 0;
    }
  }
  return priced || !used ? sum : null;
}

// ---- Desktop SegGroup & FilterMenu (`apps/client/src/ui/usage/UsageBar.tsx`) ----

export function DesktopSegGroup<T extends string>({
  label,
  testId,
  value,
  options,
  onChange,
  role = "radiogroup",
}: {
  label: string;
  testId?: string;
  value: T;
  options: readonly { id: T; label: string; testId?: string; disabled?: boolean }[];
  onChange: (next: T) => void;
  role?: "radiogroup" | "tablist";
}) {
  return (
    <SegmentedControl<T>
      role={role}
      size="sm"
      label={label}
      {...(testId ? { testId } : {})}
      value={value}
      onChange={onChange}
      items={options.map(opt => ({
        id: opt.id,
        label: opt.label,
        ...(opt.disabled !== undefined ? { disabled: opt.disabled } : {}),
        ...(opt.testId ? { testId: opt.testId } : {}),
      }))}
    />
  );
}

function DesktopFilterMenu({
  testId,
  showRuntime,
  allLabel,
  value,
  options,
  disabled,
  disabledTitle,
  onChange,
}: {
  testId: string;
  showRuntime?: boolean;
  allLabel: string;
  value: string | null;
  options: readonly { id: string; label: string }[];
  disabled?: boolean;
  disabledTitle?: string;
  onChange: (id: string | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const currentLabel = value === null ? allLabel : options.find(o => o.id === value)?.label ?? allLabel;

  return (
    <div ref={ref} style={{ position: "relative", minWidth: 0, display: "inline-flex" }}>
      <button
        type="button"
        data-testid={testId}
        aria-label={`筛选：${currentLabel}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        title={disabled ? disabledTitle : currentLabel}
        className={`bosun-usage-filter-btn${open ? " bosun-usage-filter-btn--open" : ""}`}
        onClick={() => {
          if (!disabled) setOpen(v => !v);
        }}
      >
        {showRuntime && value && currentLabel !== allLabel && (
          <RuntimeLogo runtime={currentLabel} size={14} />
        )}
        <span className="truncate">{currentLabel}</span>
        <ChevronDown size={12} strokeWidth={1.8} style={{ color: "var(--subtitle)", flexShrink: 0 }} />
      </button>

      {open && !disabled && (
        <div
          role="menu"
          data-testid={`${testId}:menu`}
          className="bosun-popover-menu bosun-usage-filter-menu"
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={value === null}
            data-testid={`${testId}:all`}
            className={`bosun-popover-item${value === null ? " bosun-popover-item--active" : ""}`}
            onClick={() => {
              onChange(null);
              setOpen(false);
            }}
          >
            <span className="truncate" style={{ flex: 1 }}>{allLabel}</span>
            {value === null && <Check size={14} strokeWidth={2} style={{ color: "var(--title)", flexShrink: 0 }} />}
          </button>
          {options.map(opt => {
            const active = value === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                data-testid={`${testId}:${opt.id}`}
                className={`bosun-popover-item${active ? " bosun-popover-item--active" : ""}`}
                onClick={() => {
                  onChange(opt.id);
                  setOpen(false);
                }}
              >
                {showRuntime && <RuntimeLogo runtime={opt.label} size={14} />}
                <span className="truncate" style={{ flex: 1 }}>{opt.label}</span>
                {active && <Check size={14} strokeWidth={2} style={{ color: "var(--title)", flexShrink: 0 }} />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function UsageSwitches({
  controller,
  supportedRanges,
}: {
  controller: UsageController;
  supportedRanges: readonly UsageRange[];
}) {
  const rangeOptions = useMemo(
    () =>
      ALL_USAGE_RANGES.filter(r => supportedRanges.includes(r.id)).map(r => ({
        id: r.id,
        label: r.label,
        testId: `usage-range:${r.id}`,
      })),
    [supportedRanges],
  );

  return (
    <>
      {controller.tab !== "limits" && (
        <DesktopSegGroup<UsageRange>
          label="时间范围"
          testId="usage-range-segments"
          value={controller.range}
          options={rangeOptions}
          onChange={controller.setRange}
        />
      )}
      <DesktopSegGroup<UsageViewTab>
        label="视图"
        testId="usage-view-segments"
        role="tablist"
        value={controller.tab}
        options={[
          { id: "cost", label: "费用", testId: "usage-tab:cost" },
          { id: "tokens", label: "token", testId: "usage-tab:tokens" },
          { id: "limits", label: "限制", testId: "usage-tab:limits" },
        ]}
        onChange={controller.setTab}
      />
    </>
  );
}

/**
 * Exact `apps/client/src/ui/usage/UsageBar.tsx` content placed directly inside the single
 * desktop ChromeBar (`DesktopTopBar`) when `activeRoute === "usage"`.
 */
export function UsageBarLeft({
  source,
  controller,
  machineFilterSupported,
  availableRuntimes,
}: {
  source: BosunDataSource;
  controller: UsageController;
  machineFilterSupported: boolean;
  availableRuntimes: readonly RuntimeLabel[];
}) {
  const machines = source.machines();
  const machineOptions = machines.map(m => ({ id: m.id, label: m.name }));
  const runtimeOptions = availableRuntimes.map(rt => ({ id: rt, label: rt }));

  return (
    <div className="bosun-usage-bar-left" data-testid="usage-filters">
      <span data-testid="page-title" className="bosun-usage-crumb-title">
        用量
      </span>
      <span className="bosun-usage-crumb-sep">/</span>
      <DesktopFilterMenu
        testId="usage-machine"
        allLabel="所有机器"
        value={machineFilterSupported ? controller.machineId : null}
        options={machineOptions}
        disabled={!machineFilterSupported}
        disabledTitle="当前数据源未按单台机器拆分历史用量，显示全部机器合计"
        onChange={controller.setMachineId}
      />
      <span className="bosun-usage-crumb-sep">/</span>
      <DesktopFilterMenu
        testId="usage-runtime"
        showRuntime
        allLabel="所有运行时"
        value={controller.runtime}
        options={runtimeOptions}
        onChange={id => controller.setRuntime(id as RuntimeLabel | null)}
      />
    </div>
  );
}

export function UsageBarActions({
  controller,
  stacked,
  supportedRanges,
}: {
  controller: UsageController;
  stacked: boolean;
  supportedRanges: readonly UsageRange[];
}) {
  return (
    <div className="bosun-usage-bar-right" data-testid="usage-bar-actions">
      {!stacked && (
        <div className="bosun-usage-switches-inline" data-testid="usage-switches">
          <UsageSwitches controller={controller} supportedRanges={supportedRanges} />
        </div>
      )}
      <ActionButton
        type="button"
        className="bosun-chrome-icon-btn"
        data-testid="usage-refresh"
        aria-label="刷新"
        title="刷新"
        disabled={controller.refreshing}
        onClick={() => controller.onRefresh()}
      >
        <RefreshCw size={15} strokeWidth={1.8} className={controller.refreshing ? "bosun-spin" : undefined} />
      </ActionButton>
      <button
        type="button"
        className="bosun-chrome-icon-btn"
        data-testid="usage-close"
        aria-label="关闭"
        title="关闭"
        onClick={controller.onClose}
      >
        <X size={15} strokeWidth={1.8} />
      </button>
    </div>
  );
}

// ---- Charts (shared between desktop & mobile) ----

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
        <div className="bosun-usage-hover-strip tabular">
          <span style={{ fontWeight: 500, color: "var(--title)" }}>{activeBucket.label}</span>
          <span>
            {runtimes
              .map(rt => `${runtimeMeta(rt).shortLabel} ${metricValue(metricSum([activeBucket], [rt], metric), metric)}`)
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
                {metricValue(metricSum(buckets, [rt], metric), metric)}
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
                    aria-label={`${rt} ${b.label} ${metricValue(metricSum([b], [rt], metric), metric)}`}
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
                {metricValue(metricSum(buckets, [rt], metric), metric)}
              </div>
              <div className="tabular" style={{ fontSize: 11, color: "var(--description)" }}>
                {formatPercent(val / grandTotal)}
              </div>
            </button>
          );
        })}
      </div>

      {hovered && (
        <div className="bosun-usage-hover-strip tabular">
          <span style={{ fontWeight: 600, color: "var(--title)" }}>{hovered.label}</span>
          <span>
            合计 {metricValue(metricSum([hovered], runtimes, metric), metric)}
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
                        title={`${rt} · ${b.label}: ${metricValue(metricSum([b], [rt], metric), metric)}`}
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

// ---- Desktop DetailTable (`apps/client/src/ui/usage/CostTab.tsx:77-148`) ----

type DetailGroupMode = "model" | "day";

type UsageSortKey = "label" | "cost" | "tokens";
interface UsageSort { by: UsageSortKey; desc: boolean }

/** Rows without a price stay last in both directions. Equal rows keep one order, whatever order they came in. */
function sortUsageRows<T extends { key: string; label: string; cost: number | null; tokens: number }>(
  rows: readonly T[], { by, desc }: UsageSort,
): T[] {
  const sign = desc ? -1 : 1;
  const compare = (a: T, b: T): number => {
    if (by === "tokens") return sign * (a.tokens - b.tokens);
    if (by === "label") return sign * a.label.localeCompare(b.label, "en", { numeric: true });
    if (a.cost === null || b.cost === null) return Number(a.cost === null) - Number(b.cost === null);
    return sign * (a.cost - b.cost);
  };
  return [...rows].sort((a, b) => compare(a, b) || b.tokens - a.tokens || (a.key < b.key ? -1 : 1));
}

const MOBILE_SORTS: readonly { id: UsageSortKey; label: string }[] = [
  { id: "cost", label: "费用" },
  { id: "tokens", label: "token" },
  { id: "label", label: "名称" },
];

function SortHeader({ by, sort, onSort, className, children }: {
  by: UsageSortKey;
  sort: UsageSort;
  onSort: (next: UsageSort) => void;
  className?: string;
  children: string;
}) {
  const active = sort.by === by;
  const Arrow = sort.desc ? ArrowDown : ArrowUp;
  return (
    <span className={className}>
      <button
        type="button"
        data-testid={`usage-sort:${by}`}
        className={`bosun-usage-sort${active ? " bosun-usage-sort--active" : ""}`}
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

function DesktopDetailTable({
  data,
  metric,
  range,
}: {
  data: UsageSnapshot;
  metric: UsageMetric;
  range: UsageRange;
}) {
  const [groupMode, setGroupMode] = useState<DetailGroupMode>("model");
  const [chosenSort, setChosenSort] = useState<UsageSort | null>(null);
  const priced = metric === "cost";
  // Days come newest first. The token view has no cost column to sort by.
  const sort: UsageSort = chosenSort && (priced || chosenSort.by !== "cost")
    ? chosenSort
    : { by: groupMode === "day" ? "label" : metric, desc: true };
  const timeLabel = range === "24h" ? "小时" : "天";

  const rows = useMemo(() => {
    if (groupMode === "model") {
      return sortUsageRows(data.models.map(m => ({
        key: `${m.runtime}:${m.model}`,
        label: m.model,
        runtimes: [m.runtime] as RuntimeLabel[],
        cost: m.costUsd,
        tokens: m.tokens,
        share: priced ? m.shareCost : m.shareTokens,
      })), { by: sort.by, desc: sort.desc });
    }
    const grand = priced ? data.totalCostUsd : data.totalTokens;
    const byTime = data.buckets
      .map(b => {
        const rts = data.activeRuntimes.filter(
          rt => (b.byRuntimeCost[rt] ?? 0) > 0 || (b.byRuntimeTokens[rt] ?? 0) > 0,
        );
        const cost = metricSum([b], rts, "cost");
        const tokens = rts.reduce((s, rt) => s + (b.byRuntimeTokens[rt] ?? 0), 0);
        const val = priced ? cost ?? 0 : tokens;
        return {
          key: b.key,
          label: b.label,
          runtimes: rts,
          cost,
          tokens,
          share: grand > 0 ? val / grand : 0,
        };
      })
      .filter(r => (r.cost ?? 0) > 0 || r.tokens > 0);
    // The label of a day leaves out the year, so the time comes from the order of the buckets.
    if (sort.by === "label") return sort.desc ? byTime.reverse() : byTime;
    return sortUsageRows(byTime, { by: sort.by, desc: sort.desc });
  }, [data, groupMode, priced, sort.by, sort.desc]);

  return (
    <section data-testid="usage-detail" className="bosun-usage-detail">
      <div className="bosun-usage-detail__head">
        <span className="bosun-usage-section-title">明细</span>
        <DesktopSegGroup<DetailGroupMode>
          label="明细分组"
          testId="usage-detail-group"
          value={groupMode}
          options={[
            { id: "model", label: "模型", testId: "usage-detail:model" },
            { id: "day", label: timeLabel, testId: "usage-detail:day" },
          ]}
          onChange={mode => {
            setGroupMode(mode);
            setChosenSort(null);
          }}
        />
      </div>

      <div className="bosun-usage-table">
        <div className="bosun-usage-table__row bosun-usage-table__row--head">
          <div className="bosun-usage-table__namecol">
            <span className="bosun-usage-table__rank">#</span>
            <SortHeader by="label" sort={sort} onSort={setChosenSort}>{groupMode === "model" ? "模型" : timeLabel}</SortHeader>
          </div>
          <div className="bosun-usage-table__numcols">
            {priced && <SortHeader by="cost" sort={sort} onSort={setChosenSort} className="bosun-usage-table__cost">费用</SortHeader>}
            <span className="bosun-usage-table__share">占比</span>
            <SortHeader by="tokens" sort={sort} onSort={setChosenSort} className="bosun-usage-table__token">token</SortHeader>
          </div>
        </div>

        {rows.length === 0 ? (
          <div data-testid="usage-detail:empty" className="bosun-usage-table__empty">
            暂无数据
          </div>
        ) : (
          rows.map((r, idx) => (
            <div key={r.key} data-testid={`usage-detail:row:${r.key}`} className="bosun-usage-table__row">
              <div className="bosun-usage-table__namecol">
                <span className="bosun-usage-table__rank tabular">{idx + 1}</span>
                <div className="bosun-usage-table__item">
                  <div className="bosun-usage-table__item-top">
                    {r.runtimes.slice(0, 3).map(rt => (
                      <RuntimeLogo key={rt} runtime={rt} size={14} />
                    ))}
                    <span className="truncate tabular" style={{ fontSize: 13, color: "var(--title)" }}>
                      {r.label}
                    </span>
                  </div>
                  {groupMode === "model" && r.share > 0 && r.runtimes[0] && (
                    <div className="bosun-usage-table__sharebar-wrap">
                      <span
                        className="bosun-usage-table__sharebar"
                        style={{
                          width: `${Math.max(2, Math.round(r.share * 100))}%`,
                          background: runtimeMeta(r.runtimes[0]).colorVar,
                        }}
                      />
                    </div>
                  )}
                </div>
              </div>
              <div className="bosun-usage-table__numcols tabular">
                {priced && (
                  <span className="bosun-usage-table__cost" style={{ fontWeight: 600, color: "var(--title)" }}>
                    {r.cost === null ? "—" : formatMoney(r.cost)}
                  </span>
                )}
                <span className="bosun-usage-table__share" style={{ color: "var(--description)" }}>
                  {priced && r.cost === null ? "—" : formatPercent(r.share)}
                </span>
                <span className="bosun-usage-table__token" style={{ color: "var(--subtitle)" }}>
                  {compactNumber(r.tokens)}
                </span>
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

// ---- Desktop LiveQuotaTab (`apps/client/src/ui/usage/LiveQuotaTab.tsx`) ----

function DesktopLimitsView({ limits, emptyText }: { limits: readonly QuotaLimitItem[]; emptyText: string }) {
  const hasPace = limits.some(l => l.kind === "percent" && l.pacePct !== undefined);

  const grouped = useMemo(() => {
    const map = new Map<string, QuotaLimitItem[]>();
    for (const lim of limits) {
      const list = map.get(lim.runtime) ?? [];
      list.push(lim);
      map.set(lim.runtime, list);
    }
    return [...map.entries()].map(([runtime, items]) => {
      const worst = Math.min(
        ...items.map(i => (i.kind === "percent" ? (i.limited ? -1 : i.remainingPct ?? 100) : 101)),
      );
      return { runtime, items, worst };
    }).sort((a, b) => a.worst - b.worst);
  }, [limits]);

  return (
    <div data-testid="usage-limits-view" className="bosun-usage-limits">
      {hasPace && (
        <div className="bosun-usage-pace-legend">
          <span className="bosun-usage-pace-legend__mark" />
          <span>竖线表示按时间均匀使用时，此刻应剩余的位置。条在竖线右边说明用得比节奏慢。</span>
        </div>
      )}

      {grouped.length === 0 ? (
        <div style={{ fontSize: 13.5, color: "var(--description)" }}>{emptyText}</div>
      ) : (
        grouped.map(group => (
          <section key={group.runtime} data-testid={`quota-runtime:${group.runtime}`} className="bosun-quota-group">
            <div className="bosun-quota-group__head">
              {group.items[0]?.runtimeId !== "custom" && (
                <RuntimeLogo runtime={group.runtime} size={16} />
              )}
              <span className="bosun-quota-group__title">{group.runtime}</span>
              <span className="bosun-quota-group__meta tabular">{group.items.length} 个窗口</span>
            </div>

            {group.items.map((lim, idx) => {
              const isLow = lim.kind === "percent" && (lim.limited || (lim.remainingPct ?? 100) <= 15);
              const meta = runtimeMeta(lim.runtime);
              const primaryFigure =
                lim.kind === "percent"
                  ? lim.limited
                    ? "0%"
                    : `${lim.remainingPct ?? 0}%`
                  : lim.kind === "tokens"
                    ? compactNumber(lim.tokenCount ?? 0)
                    : formatBalance(lim.balanceUsd ?? 0);
              const balanceText =
                lim.kind === "percent"
                  ? lim.limited
                    ? "已达上限"
                    : `剩余 ${lim.remainingPct ?? 0}%`
                  : lim.kind === "tokens"
                    ? `${compactNumber(lim.tokenCount ?? 0)} token`
                    : formatBalance(lim.balanceUsd ?? 0);
              const resetPart = lim.resetAt ? formatResetCountdown(lim.resetAt) : lim.tokenPeriodLabel ?? "";

              return (
                <div
                  key={lim.id}
                  data-testid={`limit-row:${lim.id}`}
                  className={`bosun-quota-block${idx > 0 ? " bosun-quota-block--sep" : ""}`}
                >
                  <div className="bosun-quota-block__left">
                    <div className="bosun-quota-block__win">{lim.windowLabel}</div>
                    <div className="bosun-quota-block__figure-row tabular">
                      <span
                        className="bosun-quota-block__figure"
                        style={isLow ? { color: "var(--warning-fg)" } : undefined}
                      >
                        {primaryFigure}
                      </span>
                      {lim.kind === "percent" && (
                        <span style={{ fontSize: 12, color: "var(--description)" }}>剩余</span>
                      )}
                    </div>
                    {isLow && (
                      <div className="bosun-quota-block__warn">
                        {lim.limited ? "已达上限" : "低余量"}
                      </div>
                    )}
                  </div>

                  <div className="bosun-quota-block__right">
                    <div className="bosun-quota-bar-meta tabular">
                      <span className="truncate" style={{ color: "var(--subtitle)" }}>
                        {lim.machineName}
                      </span>
                      <span style={{ color: isLow ? "var(--warning-fg)" : "var(--description)", fontWeight: isLow ? 600 : 400, flexShrink: 0 }}>
                        {[balanceText, lim.cached && "缓存", resetPart].filter(Boolean).join(" · ")}
                      </span>
                    </div>
                    {lim.kind === "percent" && (
                      <div className="usage-bar-track" role="progressbar" aria-label={`${lim.windowLabel} · ${balanceText}`}>
                        <div
                          className="usage-bar-fill"
                          style={{
                            width: `${Math.max(2, Math.min(100, lim.remainingPct ?? 0))}%`,
                            background: isLow ? "var(--warning)" : lim.cached ? "var(--helper)" : meta.colorVar,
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
                </div>
              );
            })}
          </section>
        ))
      )}
    </div>
  );
}

/** Why numbers are missing, and the way to let a machine read them. */
function UsageNotes({ source, data, limits, error }: {
  source: BosunDataSource;
  data: UsageSnapshot;
  limits: boolean;
  error: string | null;
}) {
  const notes = [...((limits && data.limitNotes) || []), ...(data.capabilities?.notes ?? [])];
  const consent = source.allowUsage ? data.consent ?? [] : [];
  if (notes.length === 0 && consent.length === 0 && !error) return null;
  return (
    <div className="bosun-usage-notes" data-testid="usage-capability-notes">
      {error && <div role="alert" className="bosun-usage-note" style={{ color: "var(--danger)" }}>{error}</div>}
      {consent.map(request => <UsageConsentNote key={request.machineId} source={source} request={request} />)}
      {notes.map(note => <div key={note} className="bosun-usage-note">{note}</div>)}
    </div>
  );
}

// ---- Main UsageTab (Desktop UsageView + Mobile UsageScreen, ONE shared component) ----

export function UsageTab({
  source,
  desktop = false,
  controller,
  availableWidth = 1160,
  sidebarOpen = true,
  dataVersion = 0,
}: {
  source: BosunDataSource;
  desktop?: boolean;
  controller?: UsageController;
  availableWidth?: number;
  sidebarOpen?: boolean;
  dataVersion?: number;
}) {
  const { usageChartStyle } = usePreferences();
  const [localTab, setLocalTab] = useState<UsageViewTab>("cost");
  const [localRange, setLocalRange] = useState<UsageRange>("30d");
  const [localMachineId, setLocalMachineId] = useState<MachineId | null>(null);
  const [localRuntime, setLocalRuntime] = useState<RuntimeLabel | null>(null);
  const localRefresh = useUsageRefresh(source);
  const [picker, setPicker] = useState<"machine" | "runtime" | "range" | "sort" | null>(null);
  const [mobileSort, setMobileSort] = useState<UsageSortKey | null>(null);
  const [sourceRev, setSourceRev] = useState(0);

  // Subscribe directly so UsageTab reacts to source data events (refresh/bootstrap) even when rendered standalone
  useEffect(() => {
    return source.subscribe(() => setSourceRev(v => v + 1));
  }, [source]);

  const tab = controller ? controller.tab : localTab;
  const setTab = controller ? controller.setTab : setLocalTab;
  const range = controller ? controller.range : localRange;
  const setRange = controller ? controller.setRange : setLocalRange;
  const machineId = controller ? controller.machineId : localMachineId;
  const setMachineId = controller ? controller.setMachineId : setLocalMachineId;
  const runtime = controller ? controller.runtime : localRuntime;
  const setRuntime = controller ? controller.setRuntime : setLocalRuntime;
  const { refreshing, refreshError, onRefresh } = controller ?? localRefresh;

  void dataVersion;
  void sourceRev;
  const machines = source.machines();
  const data = source.usage({ range, machineId, runtime });
  const quotaEmpty = quotaEmptyText(machineId ? machines.filter(m => m.id === machineId) : machines, runtime);
  const unfilteredSnapshot =
    runtime !== null || machineId !== null
      ? source.usage({ range, machineId: null, runtime: null })
      : data;
  const availableRuntimesForMenu: RuntimeLabel[] =
    unfilteredSnapshot.activeRuntimes.length > 0
      ? unfilteredSnapshot.activeRuntimes
      : (["Claude Code", "Codex", "Antigravity"] as RuntimeLabel[]);
  const caps = data.capabilities ?? {
    ranges: ["24h", "7d", "30d", "90d"] as readonly UsageRange[],
    machineFilter: true,
    tokenSplitAvailable: true,
    cacheWriteAvailable: true,
    cacheSavingsAvailable: true,
  };

  const metric: UsageMetric = tab === "tokens" ? "tokens" : "cost";
  const tokensKnown = caps.historyAvailable !== false;
  const known = tokensKnown && (metric === "tokens" || caps.costAvailable !== false);
  const headline = !known ? "—" : metric === "cost" ? formatMoney(data.totalCostUsd) : compactNumber(data.totalTokens);
  const machineLabel = machineId ? machines.find(m => m.id === machineId)?.name ?? "机器" : "所有机器";
  const runtimeLabel = runtime ?? "所有运行时";
  const rangeLabel = ALL_USAGE_RANGES.find(r => r.id === range)?.label ?? "30 天";

  const splitParts = useMemo(() => {
    if (!caps.tokenSplitAvailable) return [];
    const { tokenSplit: tokens, tokenCosts: costs } = data;
    const list: { key: string; label: string; tokens: number; cost: number | null; color: string }[] = [
      { key: "output", label: "输出", tokens: tokens.output, cost: costs?.output ?? null, color: "var(--title)" },
      { key: "uncached", label: "未缓存输入", tokens: tokens.uncachedInput, cost: costs?.uncachedInput ?? null, color: "var(--subtitle)" },
      { key: "cacheRead", label: "缓存读取", tokens: tokens.cacheRead, cost: costs?.cacheRead ?? null, color: "var(--description)" },
      ...(caps.cacheWriteAvailable
        ? [{ key: "cacheWrite", label: "缓存写入", tokens: tokens.cacheWrite, cost: costs?.cacheWrite ?? null, color: "var(--helper)" }]
        : []),
    ].filter(p => p.tokens > 0);
    if (metric === "tokens") return list.map(p => ({ ...p, value: p.tokens, text: compactNumber(p.tokens) }));
    if (costs && costs.other >= 0.005) list.push({ key: "other", label: "未分类", tokens: 0, cost: costs.other, color: "var(--fill-strong)" });
    const cents = roundToTotal(list.map(p => p.cost ?? 0), data.totalCostUsd);
    return list.map((p, i) => ({
      ...p,
      value: p.cost ?? 0,
      // Less than a cent keeps its own text.
      text: p.cost === null ? "—" : formatMoney(cents[i] || Math.min(p.cost, 0.009)),
    }));
  }, [caps.tokenSplitAvailable, caps.cacheWriteAvailable, data, metric]);
  const splitTotal = splitParts.reduce((s, p) => s + p.value, 0);
  const splitBar = splitParts.filter(p => p.value > 0);
  const mobileSortBy = mobileSort ?? metric;
  const mobileRows = sortUsageRows(
    data.models.map(row => ({ ...row, key: `${row.runtime}:${row.model}`, label: row.model, cost: row.costUsd })),
    { by: mobileSortBy, desc: mobileSortBy !== "label" },
  );

  const renderChart = (style: UsageChartStyle) => {
    if (!known || data.buckets.length === 0 || data.activeRuntimes.length === 0) {
      return (
        <div data-testid="usage-history-empty" style={{ fontSize: 13.5, color: "var(--description)", padding: "8px 0" }}>
          {known || !tokensKnown ? "暂无历史数据" : "暂无费用数据"}
        </div>
      );
    }
    if (style === "stacked") return <StackedBarsChart data={data} metric={metric} />;
    if (style === "cumulative_matrix") return <CumulativeMatrixChart data={data} metric={metric} />;
    return <SwimlanesChart data={data} metric={metric} />;
  };

  // ---- DESKTOP `UsageView` (`apps/client/src/ui/usage/UsageView.tsx` + `CostTab.tsx` + `LiveQuotaTab.tsx`) ----
  if (desktop) {
    const compact = availableWidth < USAGE_COMPACT_BREAKPOINT;
    const stacked = usageToolbarLayout(availableWidth, sidebarOpen) === "stacked";
    const totalInput = data.tokenSplit.cacheRead + data.tokenSplit.cacheWrite + data.tokenSplit.uncachedInput;
    const factsText = [
      data.sessions > 0 ? `${data.sessions} 个会话` : null,
      data.activeRuntimes.length > 0 ? `${data.activeRuntimes.length} 个运行时` : null,
    ]
      .filter(Boolean)
      .join(" · ");

    const kpiMetrics: { id: string; label: string; value: string; empty?: boolean; success?: boolean }[] =
      metric === "cost"
        ? [
            { id: "tokens", label: "总 token", value: tokensKnown ? compactNumber(data.totalTokens) : "—", empty: !tokensKnown },
            {
              id: "read",
              label: "缓存读取",
              value: caps.tokenSplitAvailable ? compactNumber(data.tokenSplit.cacheRead) : "—",
              empty: !caps.tokenSplitAvailable,
            },
            {
              id: "uncached",
              label: "未缓存输入",
              value: caps.tokenSplitAvailable ? compactNumber(data.tokenSplit.uncachedInput) : "—",
              empty: !caps.tokenSplitAvailable,
            },
            {
              id: "output",
              label: "输出",
              value: caps.tokenSplitAvailable ? compactNumber(data.tokenSplit.output) : "—",
              empty: !caps.tokenSplitAvailable,
            },
            {
              id: "cache-saved",
              label: "缓存节省",
              value: caps.cacheSavingsAvailable ? formatMoney(data.tokenSplit.cacheSavingsUsd) : "—",
              empty: !caps.cacheSavingsAvailable,
              success: caps.cacheSavingsAvailable,
            },
          ]
        : [
            {
              id: "input",
              label: "总输入",
              value: caps.tokenSplitAvailable ? compactNumber(totalInput) : "—",
              empty: !caps.tokenSplitAvailable,
            },
            {
              id: "read",
              label: "缓存读取",
              value: caps.tokenSplitAvailable ? compactNumber(data.tokenSplit.cacheRead) : "—",
              empty: !caps.tokenSplitAvailable,
            },
            {
              id: "uncached",
              label: "未缓存输入",
              value: caps.tokenSplitAvailable ? compactNumber(data.tokenSplit.uncachedInput) : "—",
              empty: !caps.tokenSplitAvailable,
            },
            {
              id: "output",
              label: "输出",
              value: caps.tokenSplitAvailable ? compactNumber(data.tokenSplit.output) : "—",
              empty: !caps.tokenSplitAvailable,
            },
            {
              id: "write",
              label: "缓存写入",
              value: caps.tokenSplitAvailable && caps.cacheWriteAvailable ? compactNumber(data.tokenSplit.cacheWrite) : "—",
              empty: !caps.tokenSplitAvailable || !caps.cacheWriteAvailable,
            },
          ];

    return (
      <div className="bosun-usage-view" data-testid="usage-view">
        <div
          className={`scroll-body bosun-usage-scroll${compact ? " bosun-usage-scroll--compact" : ""}`}
          data-testid="usage-scroll"
        >
          <div className="bosun-usage-inner" style={{ maxWidth: USAGE_PAGE_MAX_WIDTH }}>
            {stacked && controller && (
              <div className="bosun-usage-stacked-switches" data-testid="usage-stacked-switches">
                <UsageSwitches controller={controller} supportedRanges={caps.ranges} />
              </div>
            )}

            <UsageNotes source={source} data={data} limits={tab === "limits"} error={refreshError} />

            {tab !== "limits" ? (
              <div data-testid={`usage-${metric}`} className="bosun-usage-cost-body">
                {/* SummaryBand (`apps/client/src/ui/usage/CostTab.tsx:49-75`) */}
                <section data-testid="usage-summary" className="bosun-usage-summary-band">
                  <div className="bosun-usage-summary-hero">
                    <span className="bosun-usage-kpi-label">{metric === "cost" ? "总费用" : "总 token"}</span>
                    <div
                      className={`bosun-usage-summary-val tabular${compact ? " bosun-usage-summary-val--compact" : ""}`}
                      data-testid="usage-headline-total"
                    >
                      {headline}
                    </div>
                    <span className="bosun-usage-summary-facts tabular">{factsText}</span>
                  </div>

                  <div className="bosun-usage-summary-kpis">
                    {kpiMetrics.map(m => (
                      <div key={m.id} data-testid={`tile-${m.id}`} className="bosun-usage-kpi-item">
                        <span className="bosun-usage-kpi-label">{m.label}</span>
                        <span
                          className="bosun-usage-kpi-val tabular"
                          style={
                            m.empty
                              ? { color: "var(--helper)" }
                              : m.success
                                ? { color: "var(--success-fg)" }
                                : undefined
                          }
                        >
                          {m.value}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>

                {/* Chart Section */}
                {renderChart(usageChartStyle)}

                {/* TokenTypeCard (`apps/client/src/ui/usage/TokenTypeCard.tsx`) */}
                <section data-testid="by-token-type" className="bosun-usage-breakdown">
                  <div className="bosun-usage-section-title">
                    {metric === "cost" ? "按类型统计的费用" : "按类型统计的 token"}
                  </div>
                  {splitParts.length === 0 ? (
                    <div data-testid="token-type-unavailable" style={{ fontSize: 12.5, color: "var(--description)" }}>
                      暂无数据
                    </div>
                  ) : (
                    <>
                      <div className="bosun-usage-ratio-track">
                        {splitBar.map(part => (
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
                      <div className="bosun-usage-ratio-legend">
                        {splitParts.map(part => (
                          <div key={part.key} data-testid={`token-type:${part.key}`} className="bosun-usage-ratio-item">
                            <span className="bosun-usage-ratio-swatch" style={{ background: part.color }} />
                            <span style={{ color: "var(--description)" }}>{part.label}</span>
                            <span className="tabular" style={{ color: "var(--title)", fontWeight: 500 }}>
                              {part.text}
                            </span>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </section>

                {/* DetailTable (`明细`) */}
                <DesktopDetailTable data={data} metric={metric} range={range} />
              </div>
            ) : (
              <DesktopLimitsView limits={data.limits} emptyText={quotaEmpty} />
            )}
          </div>
        </div>
      </div>
    );
  }

  // ---- MOBILE `UsageScreen` (`< 900px`) ----
  const mobileRanges = ALL_USAGE_RANGES.filter(r => caps.ranges.includes(r.id));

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
            disabled={!caps.machineFilter}
            onClick={() => setPicker("machine")}
          >
            <span className="truncate" style={{ maxWidth: 92 }}>{caps.machineFilter ? machineLabel : "所有机器"}</span>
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

          <ActionButton
            type="button"
            className="btn--icon"
            aria-label="刷新用量"
            disabled={refreshing}
            onClick={() => onRefresh()}
          >
            <RefreshCw size={17} strokeWidth={1.8} />
          </ActionButton>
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
          <UsageNotes source={source} data={data} limits={tab === "limits"} error={refreshError} />
          {tab !== "limits" ? (
            <>
              <div>
                <div className="usage-total" data-testid="usage-headline-total">
                  {headline}
                </div>
                <div className="tabular" style={{ fontSize: 13, color: "var(--description)", marginTop: 4 }}>
                  {[data.sessions > 0 ? `${data.sessions} 个会话` : null, data.activeRuntimes.length > 0 ? `${data.activeRuntimes.length} 个已启用运行时` : null]
                    .filter(Boolean)
                    .join(" · ")}
                </div>

                <div className="usage-kpi-grid">
                  <div>
                    <div style={{ fontSize: 12, color: "var(--description)" }}>缓存读取</div>
                    <div className="tabular" style={{ fontSize: 15, fontWeight: 600, color: caps.tokenSplitAvailable ? "var(--title)" : "var(--helper)", marginTop: 2 }}>
                      {caps.tokenSplitAvailable ? compactNumber(data.tokenSplit.cacheRead) : "—"}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 12, color: "var(--description)" }}>输出</div>
                    <div className="tabular" style={{ fontSize: 15, fontWeight: 600, color: caps.tokenSplitAvailable ? "var(--title)" : "var(--helper)", marginTop: 2 }}>
                      {caps.tokenSplitAvailable ? compactNumber(data.tokenSplit.output) : "—"}
                    </div>
                  </div>
                  <div>
                    <div style={{ fontSize: 12, color: "var(--description)" }}>缓存节省</div>
                    <div className="tabular" style={{ fontSize: 15, fontWeight: 600, color: caps.cacheSavingsAvailable ? "var(--success-fg)" : "var(--helper)", marginTop: 2 }}>
                      {caps.cacheSavingsAvailable ? formatMoney(data.tokenSplit.cacheSavingsUsd) : "—"}
                    </div>
                  </div>
                </div>
              </div>

              <div className="usage-divider" />
              {renderChart(usageChartStyle)}
              <div className="usage-divider" />

              <div>
                <div style={{ fontSize: 13, fontWeight: 500, color: "var(--title)", marginBottom: 8 }}>
                  {metric === "cost" ? "按类型统计的费用分布" : "按类型统计的 token 分布"}
                </div>
                {splitParts.length === 0 ? (
                  <div style={{ fontSize: 12.5, color: "var(--description)" }}>暂无数据</div>
                ) : (
                  <>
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
                      {splitBar.map(part => (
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
                        <div key={part.key} data-testid={`token-type:${part.key}`} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
                          <span style={{ width: 6, height: 6, borderRadius: 999, background: part.color }} />
                          <span style={{ color: "var(--description)" }}>{part.label}</span>
                          <span className="tabular" style={{ color: "var(--title)", fontWeight: 500 }}>
                            {part.text}
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <div className="usage-divider" />

              <div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 4 }}>
                  <span style={{ fontSize: 13, fontWeight: 500, color: "var(--title)" }}>模型排行</span>
                  {data.models.length > 1 && (
                    <button
                      type="button"
                      className="trigger-pill"
                      style={{ minHeight: 36 }}
                      data-testid="usage-sort"
                      onClick={() => setPicker("sort")}
                    >
                      <span>按{MOBILE_SORTS.find(o => o.id === mobileSortBy)!.label}</span>
                      <ChevronDown size={12} strokeWidth={1.8} />
                    </button>
                  )}
                </div>
                {data.models.length === 0 && <div style={{ fontSize: 12.5, color: "var(--description)" }}>暂无数据</div>}
                {mobileRows.map((row, idx) => {
                  const share = metric === "cost" ? row.shareCost : row.shareTokens;
                  const unpriced = metric === "cost" && row.costUsd === null;
                  const meta = runtimeMeta(row.runtime);
                  return (
                    <div
                      key={row.key}
                      data-testid={`usage-model:${row.key}`}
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
                          {!unpriced && <span style={{ fontSize: 12, color: "var(--description)" }}>{formatPercent(share)}</span>}
                          <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--title)" }}>
                            {metricValue(metric === "cost" ? row.costUsd : row.tokens, metric)}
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
                            width: unpriced ? 0 : `${Math.max(3, Math.round(share * 100))}%`,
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
            <div data-testid="usage-limits-view">
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingBottom: 8, fontSize: 12, color: "var(--description)" }}>
                <span>低余量运行时优先靠前展示</span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <span style={{ width: 2, height: 10, background: "var(--title)", opacity: 0.65, display: "inline-block" }} />
                  <span>均匀消耗节奏参考线</span>
                </span>
              </div>

              {data.limits.length === 0 && (
                <div style={{ fontSize: 13.5, color: "var(--description)" }}>{quotaEmpty}</div>
              )}
              {data.limits.map(lim => {
                const isLow = lim.kind === "percent" && (lim.limited || (lim.remainingPct ?? 100) <= 15);
                const meta = runtimeMeta(lim.runtime);
                return (
                  <div
                    key={lim.id}
                    data-testid={`limit-row:${lim.id}`}
                    style={{
                      padding: "14px 0",
                      borderTop: "1px solid var(--hairline)",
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
                          {lim.cached ? " · 缓存" : ""}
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
                            background: isLow ? "var(--warning)" : lim.cached ? "var(--helper)" : meta.colorVar,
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
          ...availableRuntimesForMenu.map(rt => ({ id: rt, label: rt })),
        ]}
        onSelect={id => setRuntime(id === "__all__" ? null : (id as RuntimeLabel))}
        onClose={() => setPicker(null)}
      />

      <ChoiceSheet
        open={picker === "sort"}
        title="模型排序"
        selected={mobileSortBy}
        choices={MOBILE_SORTS}
        onSelect={setMobileSort}
        onClose={() => setPicker(null)}
      />

      <ChoiceSheet
        open={picker === "range"}
        title="时间范围"
        selected={range}
        choices={mobileRanges}
        onSelect={setRange}
        onClose={() => setPicker(null)}
      />
    </div>
  );
}
