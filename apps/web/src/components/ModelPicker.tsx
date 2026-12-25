import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronLeft, X } from "lucide-react";
import {
  buildModelChoice,
  formatModelChoiceLabel,
  modelChoiceParts,
  runtimeCatalogs,
  type Machine,
  type ModelCatalog,
  type ModelChoice,
  type RuntimeId,
} from "@bosun/client-core";
import { BottomSheet, SegmentedControl } from "./Primitives.tsx";
import { RuntimeLogo } from "./RuntimeLogo.tsx";
import { usePopoverPlacement } from "./usePopoverPlacement.ts";

export interface ModelPickerProps {
  machine: Machine | null | undefined;
  value: ModelChoice | null;
  /** True inside an existing thread (runtime switch asks confirmation). */
  inThread?: boolean;
  /** Compact mobile trigger that takes only remaining toolbar width without overlapping siblings. */
  compact?: boolean;
  /** Incrementing signal to open the picker programmatically (e.g. `/model`). */
  openRequest?: number;
  onSelect: (choice: ModelChoice) => void | Promise<void>;
  onOpenMachineSettings?: () => void;
}

/**
 * Exact faithful port of `apps/client/src/ui/ModelPicker.tsx` (desktop anchored popover) and
 * `apps/client/src/ui/mobile/ModelSheet.tsx` (narrow `< 600px` bottom sheet).
 *
 * - Real `<RuntimeLogo />` marks in trigger and runtime segmented tabs.
 * - Real machine-specific catalogs (`runtimeCatalogs(machine)`), real version, real quota,
 *   real context/description, real per-model `efforts` (zero fake effort levels), and real
 *   `fastOutput` availability (hidden when unsupported by the selected model).
 * - Syncs active runtime tab cleanly on open/machine/value change so there is zero stale model state.
 */
export function ModelPicker({
  machine,
  value: givenValue,
  inThread = false,
  compact = false,
  openRequest = 0,
  onSelect,
  onOpenMachineSettings,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<RuntimeId | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<ModelChoice | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 600 : false,
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastOpenReq = useRef(openRequest);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setIsNarrow(window.innerWidth < 600);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const placement = usePopoverPlacement(rootRef, open && !isNarrow, 440);

  const catalogs = useMemo<ModelCatalog[]>(() => runtimeCatalogs(machine), [machine]);

  // A session started without a model runs on its agent's default, so that one is shown with its thinking levels.
  const value = useMemo<ModelChoice | null>(() => {
    if (!givenValue || givenValue.model) return givenValue;
    const catalog = catalogs.find(c => c.runtimeId === givenValue.runtimeId);
    const model = catalog?.models.find(m => m.id === catalog.defaultModel);
    return model ? { ...givenValue, model: model.id } : givenValue;
  }, [givenValue, catalogs]);

  // Reset active tab whenever machine or chosen runtime changes so stale tabs never linger
  useEffect(() => {
    setTab(null);
    setPendingSwitch(null);
    setError(null);
  }, [machine?.id, value?.runtimeId]);

  useEffect(() => {
    if (openRequest > lastOpenReq.current) {
      lastOpenReq.current = openRequest;
      if (!machine) return;
      if (catalogs.length === 0) {
        onOpenMachineSettings?.();
        return;
      }
      setTab(value?.runtimeId ?? catalogs[0]?.runtimeId ?? null);
      setError(null);
      setPendingSwitch(null);
      setOpen(true);
    }
  }, [openRequest, machine, catalogs, value?.runtimeId, onOpenMachineSettings]);

  // Close the desktop popover on an outside click
  useEffect(() => {
    if (!open || isNarrow) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open, isNarrow]);

  const activeCatalog = useMemo(() => {
    const preferred = tab ?? value?.runtimeId;
    return catalogs.find(c => c.runtimeId === preferred) ?? catalogs[0] ?? null;
  }, [catalogs, tab, value?.runtimeId]);

  const isViewingSelectedRuntime = Boolean(
    activeCatalog && value && activeCatalog.runtimeId === value.runtimeId,
  );

  const selectedModel = useMemo(() => {
    if (!activeCatalog || !isViewingSelectedRuntime) return undefined;
    // Exact runtime + model match (`apps/client/src/ui/ModelPicker.tsx:107`):
    // NEVER fall back to default/first model when an explicit model is missing from the catalog,
    // so a vanished thread model never gets a false checkmark or silent model switch on effort/fast click.
    return activeCatalog.models.find(m => m.id === value?.model);
  }, [activeCatalog, isViewingSelectedRuntime, value?.model]);

  const currentEffort = useMemo(() => {
    if (!selectedModel?.efforts?.length) return undefined;
    if (value?.effort && selectedModel.efforts.some(e => e.id === value.effort)) {
      return value.effort;
    }
    return selectedModel.defaultEffort ?? selectedModel.efforts[0]?.id;
  }, [selectedModel, value?.effort]);

  const visibleChoice = Boolean(value && catalogs.some(c => c.runtimeId === value.runtimeId));
  const triggerParts = value && visibleChoice ? modelChoiceParts(value, catalogs) : null;
  const triggerLabel = value && visibleChoice ? formatModelChoiceLabel(value, catalogs) : "选择模型";

  const applyChoice = (choice: ModelChoice, closeAfter: boolean) => {
    if (busy) return;
    setError(null);
    try {
      const result = onSelect(choice);
      if (result && typeof (result as Promise<void>).then === "function") {
        setBusy(true);
        void (result as Promise<void>)
          .then(() => {
            setPendingSwitch(null);
            if (closeAfter) setOpen(false);
          })
          .catch(() => {
            setError("无法切换模型，请重试。当前设置未改变。");
          })
          .finally(() => {
            setBusy(false);
          });
      } else {
        setPendingSwitch(null);
        if (closeAfter) setOpen(false);
      }
    } catch {
      setError("无法切换模型，请重试。当前设置未改变。");
    }
  };

  const handleSelectModel = (catalog: ModelCatalog, modelId?: string) => {
    const sameRuntime = value?.runtimeId === catalog.runtimeId;
    const nextChoice = buildModelChoice(
      catalog,
      modelId,
      sameRuntime ? currentEffort : undefined,
      sameRuntime ? value?.fast : false,
    );
    if (inThread && value && catalog.runtimeId !== value.runtimeId) {
      setPendingSwitch(nextChoice);
      if (!isNarrow) setOpen(false);
      return;
    }
    void applyChoice(nextChoice, true);
  };

  const handleSelectEffort = (effortId: string) => {
    if (!activeCatalog || !selectedModel) return;
    const nextChoice = buildModelChoice(activeCatalog, selectedModel.id, effortId, value?.fast);
    void applyChoice(nextChoice, false);
  };

  const handleToggleFast = () => {
    if (!activeCatalog || !selectedModel || !selectedModel.fastOutput) return;
    const nextChoice = buildModelChoice(
      activeCatalog,
      selectedModel.id,
      currentEffort,
      !value?.fast,
    );
    void applyChoice(nextChoice, false);
  };

  // The native client's keys: ⌥1 to ⌥4 pick a model, ↑ and ↓ move between them, ← and → change the thinking level.
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
      return;
    }
    if (busy || !activeCatalog) return;
    const digit = /^Digit([1-4])$/.exec(e.code);
    if (e.altKey && digit) {
      const model = activeCatalog.models[Number(digit[1]) - 1];
      if (!model) return;
      e.preventDefault();
      handleSelectModel(activeCatalog, model.id);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[role=option]") ?? [])];
      if (rows.length === 0) return;
      e.preventDefault();
      const focused = rows.indexOf(document.activeElement as HTMLElement);
      const from = focused >= 0 ? focused : rows.findIndex(row => row.getAttribute("aria-selected") === "true");
      const step = e.key === "ArrowDown" ? 1 : -1;
      const next = from < 0 ? (step > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, from + step));
      rows[next]!.focus();
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && selectedModel?.efforts?.length) {
      // The tabs and the levels move with the arrow keys themselves.
      if ((document.activeElement as HTMLElement | null)?.closest("[role=tablist], [role=radiogroup]")) return;
      e.preventDefault();
      const at = selectedModel.efforts.findIndex(x => x.id === currentEffort);
      const next = selectedModel.efforts[at + (e.key === "ArrowRight" ? 1 : -1)];
      if (next) handleSelectEffort(next.id);
    }
  };
  const onKeyRef = useRef(onKey);
  onKeyRef.current = onKey;
  useEffect(() => {
    if (!open || isNarrow) return;
    const listen = (e: KeyboardEvent) => onKeyRef.current(e);
    document.addEventListener("keydown", listen, true);
    return () => document.removeEventListener("keydown", listen, true);
  }, [open, isNarrow]);

  // Opens at the selected model instead of the top of a long list.
  useEffect(() => {
    if (open) listRef.current?.querySelector("[aria-selected=true]")?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeCatalog?.runtimeId]);

  if (!machine) {
    return null;
  }

  if (catalogs.length === 0) {
    return (
      <div
        className={`bosun-picker-anchor bosun-picker-anchor--model${compact ? " bosun-picker-anchor--model-compact" : ""}`}
      >
        <button
          type="button"
          data-testid="no-runtime-trigger"
          className="bosun-model-empty-pill truncate"
          onClick={() => onOpenMachineSettings?.()}
        >
          去机器页启用或登录
        </button>
      </div>
    );
  }

  const renderPickerContent = (mobileLayout: boolean) => {
    if (!activeCatalog) return null;
    const showEffortBar = Boolean(selectedModel?.efforts && selectedModel.efforts.length > 0);
    const showFastToggle = Boolean(selectedModel?.fastOutput);

    return (
      <div className="bosun-model-content" data-testid={mobileLayout ? undefined : "model-picker"}>
        {/* Top section: Runtime segmented tabs + version/quota/manage meta row */}
        <div className={mobileLayout ? "bosun-model-head bosun-model-head--mobile" : "bosun-model-head"}>
          {catalogs.length > 1 ? (
            <SegmentedControl
              role="tablist"
              size={mobileLayout ? "md" : "sm"}
              touch={mobileLayout}
              fullWidth
              label="运行时"
              testId="model-sheet-runtimes"
              value={activeCatalog.runtimeId}
              onChange={nextId => {
                setError(null);
                setTab(nextId);
              }}
              items={catalogs.map(c => ({
                id: c.runtimeId,
                label: c.shortLabel,
                title: c.runtime,
                testId: `model-runtime:${c.runtimeId}`,
                leading: <RuntimeLogo runtime={c.runtime} size={13} testId={`model-logo:${c.runtimeId}`} />,
              }))}
            />
          ) : (
            <div className="bosun-model-single-title" data-testid="model-runtime-title">
              <RuntimeLogo runtime={activeCatalog.runtime} size={14} />
              <span className="truncate">{activeCatalog.shortLabel}</span>
            </div>
          )}

          <div className="bosun-model-meta">
            <div className="bosun-model-meta__left">
              {activeCatalog.version && (
                <span className="mono tabular truncate" data-testid="model-version">
                  {activeCatalog.version}
                </span>
              )}
              {activeCatalog.experimental && (
                <span className="bosun-experimental-tag" data-testid="model-runtime-experimental">
                  实验性
                </span>
              )}
            </div>
            <div className="bosun-model-meta__right">
              {activeCatalog.remainingPct != null && (
                <span
                  data-testid="model-remaining"
                  className="tabular"
                  style={{
                    color:
                      activeCatalog.remainingPct <= 15 || activeCatalog.limited
                        ? "var(--warning-fg)"
                        : "var(--description)",
                    fontWeight: activeCatalog.remainingPct <= 15 ? 500 : 400,
                  }}
                >
                  {activeCatalog.limited ? "已达上限" : `剩余 ${activeCatalog.remainingPct}%`}
                </span>
              )}
              {onOpenMachineSettings && (
                <button
                  type="button"
                  data-testid="model-manage"
                  className="bosun-model-manage-btn"
                  onClick={() => {
                    setOpen(false);
                    onOpenMachineSettings();
                  }}
                >
                  管理
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Model list (scrollable, real machine-specific options only) */}
        <div
          ref={listRef}
          role="listbox"
          aria-label="模型"
          data-testid="model-list"
          className="bosun-model-list"
        >
          {activeCatalog.models.length > 0 ? (
            activeCatalog.models.map((m, idx) => {
              const selected = isViewingSelectedRuntime && selectedModel?.id === m.id;
              return (
                <button
                  key={`${activeCatalog.runtimeId}:${m.id}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={busy}
                  title={m.description}
                  data-testid={`model-option:${m.id}`}
                  className={`bosun-model-row${selected ? " bosun-model-row--selected" : ""}`}
                  onClick={() => handleSelectModel(activeCatalog, m.id)}
                >
                  <span className="bosun-model-row__body">
                    <span className="bosun-model-row__name">{m.name}</span>
                    {m.description && (
                      <span className="bosun-model-row__desc">{m.description}</span>
                    )}
                  </span>
                  <span className="bosun-model-row__right">
                    {selected ? (
                      <Check size={16} strokeWidth={2} style={{ color: "var(--title)" }} />
                    ) : !mobileLayout && idx < 4 ? (
                      <span className="tabular bosun-model-shortcut">{`⌥${idx + 1}`}</span>
                    ) : null}
                  </span>
                </button>
              );
            })
          ) : (
            <div data-testid="model-unavailable" className="bosun-model-empty-box">
              <div style={{ fontSize: 12.5, color: "var(--description)", marginBottom: 8 }}>
                这台机器尚未提供模型目录
              </div>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                data-testid="model-use-default"
                disabled={busy}
                onClick={() => handleSelectModel(activeCatalog, undefined)}
              >
                使用默认模型
              </button>
            </div>
          )}
        </div>

        {/* Effort & Fast controls — ONLY rendered when actually supported by the selected model! */}
        {(showEffortBar || showFastToggle) && (
          <div className={mobileLayout ? "bosun-model-foot bosun-model-foot--mobile" : "bosun-model-foot"}>
            {showEffortBar && selectedModel?.efforts && (
              <div className="bosun-model-effort-wrap">
                <span className="bosun-model-foot__label">思考强度</span>
                <SegmentedControl
                  role="radiogroup"
                  size={mobileLayout ? "md" : "xs"}
                  touch={mobileLayout}
                  label="思考强度"
                  testId="model-sheet-effort"
                  value={currentEffort ?? selectedModel.efforts[0]!.id}
                  onChange={nextEffort => void handleSelectEffort(nextEffort)}
                  items={selectedModel.efforts.map(e => ({
                    id: e.id,
                    label: e.label,
                    disabled: busy,
                    testId: `model-effort:${e.id}`,
                  }))}
                />
              </div>
            )}

            {showFastToggle && (
              mobileLayout ? (
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(value?.fast)}
                  disabled={busy}
                  data-testid="model-fast"
                  className="bosun-fast-mobile-row"
                  onClick={handleToggleFast}
                >
                  <span style={{ display: "flex", flexDirection: "column", textAlign: "left" }}>
                    <span style={{ fontSize: 14, fontWeight: 500, color: "var(--title)" }}>快速输出</span>
                    <span style={{ fontSize: 12.5, color: "var(--description)" }}>更快，额度消耗更多</span>
                  </span>
                  <span className={`bosun-switch${value?.fast ? " bosun-switch--on" : ""}`}>
                    <span className="bosun-switch__thumb" />
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={Boolean(value?.fast)}
                  aria-label="快速输出"
                  title="更快，额度消耗更多"
                  disabled={busy}
                  data-testid="model-fast"
                  className="bosun-fast-check"
                  onClick={handleToggleFast}
                >
                  <span className={`bosun-fast-check__box${value?.fast ? " bosun-fast-check__box--on" : ""}`}>
                    {value?.fast && <Check size={11} strokeWidth={2.4} style={{ color: "var(--primary-foreground)" }} />}
                  </span>
                  <span>快速</span>
                </button>
              )
            )}
          </div>
        )}

        {error && (
          <div style={{ padding: "0 12px 10px", fontSize: 12.5, color: "var(--danger)" }}>
            {error}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className={`bosun-picker-anchor bosun-picker-anchor--model${compact ? " bosun-picker-anchor--model-compact" : ""}`}
    >
      <button
        type="button"
        data-testid="model-trigger"
        aria-label={`模型：${triggerLabel}`}
        aria-expanded={open}
        title={triggerLabel}
        className={`bosun-model-pill${compact ? " bosun-model-pill--compact" : ""}${open ? " bosun-model-pill--open" : ""}`}
        onClick={() => {
          if (!open) {
            setTab(value?.runtimeId ?? catalogs[0]?.runtimeId ?? null);
            setPendingSwitch(null);
            setError(null);
          }
          setOpen(prev => !prev);
        }}
      >
        {visibleChoice && value && <RuntimeLogo runtime={value.runtime} size={compact ? 14 : 14} />}
        <span className="bosun-model-pill__text truncate">
          <span>{triggerParts ? triggerParts.name : "选择模型"}</span>
          {triggerParts?.effort && (
            <span className="bosun-model-pill__effort">{` ${triggerParts.effort}`}</span>
          )}
        </span>
        <ChevronDown size={compact ? 11 : 12} strokeWidth={1.8} style={{ color: "var(--description)", flexShrink: 0 }} />
      </button>

      {/* Desktop anchored popover (`apps/client/src/ui/ModelPicker.tsx`) */}
      {open && !isNarrow && (
        <div
          className={`bosun-model-popover${placement.below ? " bosun-model-popover--below" : ""}`}
          style={{ maxHeight: placement.maxHeight }}
          role="dialog"
          aria-label="选择模型"
        >
          {renderPickerContent(false)}
        </div>
      )}

      {/* Mobile bottom sheet (`apps/client/src/ui/mobile/ModelSheet.tsx`) */}
      {isNarrow && (
        <BottomSheet
          open={open}
          title={pendingSwitch ? `换到 ${pendingSwitch.runtime}` : "选择模型"}
          onClose={() => {
            if (!busy) {
              setPendingSwitch(null);
              setOpen(false);
            }
          }}
          testId="model-sheet"
        >
          {pendingSwitch ? (
            <div data-testid="model-switch" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="bosun-mode-sheet-card" style={{ padding: "12px 14px", display: "flex", alignItems: "center", gap: 12 }}>
                <RuntimeLogo runtime={pendingSwitch.runtime} size={22} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 15, fontWeight: 600, color: "var(--title)" }}>
                    {formatModelChoiceLabel(pendingSwitch, catalogs)}
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--description)", marginTop: 2 }}>
                    下一条消息将切换到 {pendingSwitch.runtime} 继续当前对话。
                  </div>
                </div>
              </div>
              {pendingSwitch.runtimeId === "agy" && (
                <div className="bosun-native-lock-box">
                  <div className="bosun-mode-row__title">Antigravity 原生执行配置</div>
                  <div className="bosun-mode-row__desc">
                    切换到 Antigravity 后将遵循受控原生配置 agy_native_default，需确认模式生效。哪些操作需要批准由 Antigravity 自己决定，修改文件也可能不经询问。
                  </div>
                </div>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn--secondary"
                  style={{ flex: 1 }}
                  disabled={busy}
                  onClick={() => setPendingSwitch(null)}
                >
                  <ChevronLeft size={16} strokeWidth={1.8} />
                  <span>返回</span>
                </button>
                <button
                  type="button"
                  className="btn btn--primary"
                  style={{ flex: 2 }}
                  disabled={busy}
                  data-testid="model-switch-confirm"
                  onClick={() => void applyChoice(pendingSwitch, true)}
                >
                  {busy ? "切换中…" : "确认切换"}
                </button>
              </div>
            </div>
          ) : (
            renderPickerContent(true)
          )}
        </BottomSheet>
      )}

      {/* Desktop runtime handover confirmation dialog (`apps/client/src/ui/ModelPicker.tsx:414-456`) */}
      {!isNarrow && pendingSwitch && (
        <div
          className="bosun-dialog-backdrop"
          onClick={() => {
            if (!busy) setPendingSwitch(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`切换到 ${pendingSwitch.runtime}`}
            data-testid="model-switch-dialog"
            className="bosun-dialog"
            onClick={e => e.stopPropagation()}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--title)" }}>
                切换到 {pendingSwitch.runtime}
              </h3>
              <button
                type="button"
                className="bosun-icon-btn"
                aria-label="关闭"
                onClick={() => { if (!busy) setPendingSwitch(null); }}
              >
                <X size={15} strokeWidth={1.8} />
              </button>
            </div>
            <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: "var(--body)" }}>
              下一条消息将交接给 {pendingSwitch.runtime}（{formatModelChoiceLabel(pendingSwitch, catalogs)}）继续执行。
            </p>
            {pendingSwitch.runtimeId === "agy" && (
              <div className="bosun-native-lock-box">
                <div className="bosun-mode-row__title">Antigravity 原生执行配置（agy_native_default）</div>
                <div className="bosun-mode-row__desc">
                  Antigravity 由原生 CLI 决定何时请求审批，修改文件也可能不经询问；每次询问均需在本设备独立签名批准一次。
                </div>
              </div>
            )}
            {error && <div style={{ fontSize: 13, color: "var(--danger)" }}>{error}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                data-testid="model-switch-cancel"
                disabled={busy}
                onClick={() => setPendingSwitch(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                data-testid="model-switch-confirm"
                disabled={busy}
                onClick={() => void applyChoice(pendingSwitch, true)}
              >
                {busy ? "切换中…" : "切换"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
