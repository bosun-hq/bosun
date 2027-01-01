import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, RefreshCw, X } from "lucide-react";
import {
  compactNumber,
  formatMoney,
  hasUsage,
  quotaEmptyText,
  quotaObservationDigest,
  refreshFailureText,
  type BosunDataSource,
  type MachineId,
  type RuntimeLabel,
  type UsageMetric,
  type UsageRange,
  type UsageSnapshot,
  type UsageViewTab,
  VISIBLE_RUNTIMES,
} from "@bosun/client-core";
import { SegmentedControl } from "../components/Primitives.tsx";
import { RuntimeLogo } from "../components/RuntimeLogo.tsx";
import { ChoiceSheet } from "../components/Sheets.tsx";
import { UsageConsentNote } from "../components/UsageConsentNote.tsx";
import { usePreferences } from "../state/preferences.tsx";
import { ActionButton } from "../components/kit.tsx";
import { SpeedBreakdown, TypeBreakdown } from "../usage/Breakdown.tsx";
import { DetailTable, PhoneDetail } from "../usage/DetailTable.tsx";
import { ImportIntro } from "../usage/ImportIntro.tsx";
import { LimitsView } from "../usage/LimitsView.tsx";
import { Summary } from "../usage/Summary.tsx";
import { TokenReadings } from "../usage/TokenReadings.tsx";
import { UsageChart } from "../usage/UsageChart.tsx";
import { UsageHeatmap } from "../usage/UsageHeatmap.tsx";
import { oldMachineName, useMachineRoster } from "../state/machine-roster.ts";
import "../styles/usage.css";

export const ALL_USAGE_RANGES: readonly { id: UsageRange; label: string }[] = [
  { id: "24h", label: "24 小时" },
  { id: "7d", label: "7 天" },
  { id: "30d", label: "30 天" },
  { id: "90d", label: "90 天" },
];

/** The choice in a sheet that stands for no filter. */
const ALL = "__all__";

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
  account: string | null;
  setAccount: (id: string | null) => void;
  onClose: () => void;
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
  accounts,
}: {
  source: BosunDataSource;
  controller: UsageController;
  machineFilterSupported: boolean;
  availableRuntimes: readonly RuntimeLabel[];
  accounts: NonNullable<UsageSnapshot["accounts"]>;
}) {
  const { active, inactive } = useMachineRoster(source);
  // Old machines have a history, and no quota that counts.
  const machineOptions = [
    ...active.map(m => ({ id: m.id, label: m.name })),
    ...(controller.tab === "limits" ? [] : inactive.filter(({ machine }) => hasUsage(machine)).map(entry => ({ id: entry.machine.id, label: oldMachineName(entry) }))),
  ];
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
        value={machineFilterSupported && machineOptions.some(m => m.id === controller.machineId) ? controller.machineId : null}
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
      {accounts.length > 0 && <>
        <span className="bosun-usage-crumb-sep">/</span>
        <DesktopFilterMenu testId="usage-account" allLabel="所有账号" value={controller.account} options={accounts} onChange={controller.setAccount} />
      </>}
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

/** Why numbers are missing, and the way to let a machine read them. */
function UsageNotes({ source, data, tab, error }: {
  source: BosunDataSource;
  data: UsageSnapshot;
  tab: UsageViewTab;
  error: string | null;
}) {
  const notes = [...(tab !== "limits" && data.accountNote ? [data.accountNote] : []), ...((tab === "limits" && data.limitNotes) || []), ...(data.capabilities?.notes ?? []), ...((tab === "cost" && data.capabilities?.costNotes) || [])];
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
/** The usage page. Desktop and phone show the same parts; the filters of the desktop live in the app's bar. */
export function UsageTab({
  source,
  desktop = false,
  controller,
  availableWidth = 1160,
  sidebarOpen = true,
  dataVersion = 0,
  onOpenUsageSettings,
}: {
  source: BosunDataSource;
  desktop?: boolean;
  controller?: UsageController;
  availableWidth?: number;
  sidebarOpen?: boolean;
  dataVersion?: number;
  onOpenUsageSettings?: () => void;
}) {
  const { usageChartStyle } = usePreferences();
  const [localTab, setLocalTab] = useState<UsageViewTab>("cost");
  const [localRange, setLocalRange] = useState<UsageRange>("30d");
  const [localMachineId, setLocalMachineId] = useState<MachineId | null>(null);
  const [localRuntime, setLocalRuntime] = useState<RuntimeLabel | null>(null);
  const [localAccount, setLocalAccount] = useState<string | null>(null);
  const localRefresh = useUsageRefresh(source);
  const [picker, setPicker] = useState<"machine" | "runtime" | "account" | "range" | null>(null);
  const [sourceRev, setSourceRev] = useState(0);

  // Subscribe directly so UsageTab reacts to source data events (refresh/bootstrap) even when rendered standalone
  useEffect(() => {
    return source.subscribe(() => setSourceRev(v => v + 1));
  }, [source]);

  const {
    tab, setTab, range, setRange, machineId: pickedMachineId, setMachineId, runtime, setRuntime, account, setAccount, refreshing, refreshError, onRefresh,
  } = controller ?? {
    ...localRefresh, tab: localTab, setTab: setLocalTab, range: localRange, setRange: setLocalRange,
    machineId: localMachineId, setMachineId: setLocalMachineId, runtime: localRuntime, setRuntime: setLocalRuntime,
    account: localAccount, setAccount: setLocalAccount,
  };

  const { active: machines, inactive } = useMachineRoster(source);
  const oldMachines = tab === "limits" ? [] : inactive.filter(({ machine }) => hasUsage(machine));
  const machineId = machines.some(m => m.id === pickedMachineId) || oldMachines.some(({ machine }) => machine.id === pickedMachineId) ? pickedMachineId : null;
  const shownMachines = machineId ? machines.filter(m => m.id === machineId) : machines;
  const hidden = new Set(inactive.map(({ machine }) => machine.id));
  const data = source.usage({ range, machineId, runtime, account, retired: hidden });
  const limitsData = hidden.size > 0 ? { ...data, limits: data.limits.filter(limit => !hidden.has(limit.machineId ?? "")) } : data;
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
  const compact = !desktop || availableWidth < USAGE_COMPACT_BREAKPOINT;

  const body = <>
    <UsageNotes source={source} data={data} tab={tab} error={refreshError} />
    {tab === "limits" ? (
      <LimitsView source={source} data={limitsData} machines={shownMachines} emptyText={quotaEmptyText(shownMachines, runtime)}
        phone={!desktop} refreshing={refreshing} onRefresh={onRefresh} />
    ) : (
      <div data-testid={`usage-${metric}`} className={desktop ? "usage-body" : "usage-body usage-body--phone"}>
        <Summary data={data} metric={metric} known={known} caps={caps} phone={!desktop} compact={compact} />
        {!known || data.buckets.length === 0 || data.activeRuntimes.length === 0
          ? <div data-testid="usage-history-empty" className="usage-muted">{known || !tokensKnown ? "暂无历史数据" : "暂无费用数据"}</div>
          : <UsageChart data={data} metric={metric} style={usageChartStyle} phone={!desktop} />}
        <div className={metric === "cost" && !compact ? "usage-breakdowns" : "usage-breakdowns usage-breakdowns--stacked"}>
          <TypeBreakdown data={data} metric={metric} cacheWrite={caps.cacheWriteAvailable} available={caps.tokenSplitAvailable} />
          {metric === "cost" && known && <SpeedBreakdown data={data} />}
        </div>
        {desktop ? <DetailTable data={data} metric={metric} /> : <PhoneDetail data={data} metric={metric} />}
        {metric === "tokens" && <UsageHeatmap source={source} filter={{ machineId, runtime, account }} version={dataVersion + sourceRev} />}
        {metric === "tokens" && data.tokenReadings && <TokenReadings readings={data.tokenReadings} />}
      </div>
    )}
  </>;

  if (desktop) {
    const stacked = usageToolbarLayout(availableWidth, sidebarOpen) === "stacked";
    return (
      <div className="bosun-usage-view" data-testid="usage-view">
        <div className={`scroll-body bosun-usage-scroll${compact ? " bosun-usage-scroll--compact" : ""}`} data-testid="usage-scroll">
          <div className="bosun-usage-inner" style={{ maxWidth: USAGE_PAGE_MAX_WIDTH }}>
            {stacked && controller && (
              <div className="bosun-usage-stacked-switches" data-testid="usage-stacked-switches">
                <UsageSwitches controller={controller} supportedRanges={caps.ranges} />
              </div>
            )}
            {body}
          </div>
        </div>
        {onOpenUsageSettings && <ImportIntro source={source} onOpenSettings={onOpenUsageSettings} />}
      </div>
    );
  }

  const everything = runtime !== null || machineId !== null || account !== null
    ? source.usage({ range, machineId: null, runtime: null })
    : data;
  const runtimes: readonly RuntimeLabel[] = everything.activeRuntimes.length > 0 ? everything.activeRuntimes : VISIBLE_RUNTIMES.map(row => row.label);
  const accounts = data.accounts ?? [];
  const pill = (id: NonNullable<typeof picker>, label: string, disabled = false) => (
    <button type="button" className="trigger-pill" data-testid={`usage-filter-${id}`} disabled={disabled} onClick={() => setPicker(id)}>
      <span className="truncate">{label}</span>
      <ChevronDown size={12} strokeWidth={1.8} />
    </button>
  );
  const machineChoices = [
    ...machines.map(m => ({ id: m.id, label: m.name, subtitle: m.os })),
    ...oldMachines.map(entry => ({ id: entry.machine.id, label: oldMachineName(entry), subtitle: entry.machine.os })),
  ];
  const chosen = (set: (id: string | null) => void) => (id: string) => set(id === ALL ? null : id);
  return (
    <div className="usage-phone" data-testid="usage-tab">
      <header className="top-header usage-phone__head">
        <h1 className="top-header__title">用量</h1>
        <div className="usage-phone__filters">
          {pill("machine", (caps.machineFilter && machineId && machineChoices.find(m => m.id === machineId)?.label) || "所有机器", !caps.machineFilter)}
          {pill("runtime", runtime ?? "所有运行时")}
          {accounts.length > 0 && pill("account", accounts.find(entry => entry.id === account)?.label ?? "所有账号")}
          {tab !== "limits" && pill("range", ALL_USAGE_RANGES.find(r => r.id === range)!.label)}
        </div>
        <ActionButton type="button" className="btn--icon" aria-label="刷新用量" disabled={refreshing} onClick={() => onRefresh()}>
          <RefreshCw size={17} strokeWidth={1.8} />
        </ActionButton>
      </header>
      <div className="usage-phone__views">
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
      <div className="scroll-body"><div className="usage-page">{body}</div></div>

      <ChoiceSheet
        open={picker === "machine"}
        title="筛选机器"
        selected={machineId ?? ALL}
        choices={[{ id: ALL, label: "所有机器" }, ...machineChoices]}
        onSelect={chosen(setMachineId)}
        onClose={() => setPicker(null)}
      />
      <ChoiceSheet
        open={picker === "runtime"}
        title="筛选运行时"
        selected={runtime ?? ALL}
        choices={[{ id: ALL, label: "所有运行时" }, ...runtimes.map(rt => ({ id: rt, label: rt }))]}
        onSelect={chosen(id => setRuntime(id as RuntimeLabel | null))}
        onClose={() => setPicker(null)}
      />
      <ChoiceSheet
        open={picker === "account"}
        title="筛选账号"
        selected={account ?? ALL}
        choices={[{ id: ALL, label: "所有账号" }, ...accounts]}
        onSelect={chosen(setAccount)}
        onClose={() => setPicker(null)}
      />
      <ChoiceSheet
        open={picker === "range"}
        title="时间范围"
        selected={range}
        choices={ALL_USAGE_RANGES.filter(r => caps.ranges.includes(r.id))}
        onSelect={setRange}
        onClose={() => setPicker(null)}
      />
    </div>
  );
}
