import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check } from "lucide-react";
import {
  MODE_RANK,
  modeConfirmationCopy,
  modeMenuDescription,
  PERMISSION_MODE_META,
  permissionModesUpTo,
  strictestMode,
  type PermissionMode,
  type RuntimeId,
  type RuntimeLabel,
} from "@bosun/client-core";
import { Icon } from "./Icon.tsx";
import { BottomSheet } from "./Primitives.tsx";
import { usePopoverPlacement } from "./usePopoverPlacement.ts";

const MODE_ICON: Record<PermissionMode, string> = {
  read_only: "eye",
  approval_required: "shield",
  auto_edit: "edit",
  full_access: "shield-off",
};

export function ModeIcon({ mode, size = 15, color }: { mode: PermissionMode; size?: number; color?: string }) {
  return <Icon name={MODE_ICON[mode]} size={size} {...(color ? { color } : {})} />;
}

export function modeTintColor(mode: PermissionMode): string {
  if (mode === "approval_required") return "var(--warning-fg)";
  if (mode === "full_access") return "var(--danger)";
  return "var(--subtitle)";
}

export interface ModePickerProps {
  value: PermissionMode;
  /** Highest permission mode allowed by machine/runtime policy cap. */
  ceiling?: PermissionMode;
  /** Current runtime (used for Codex workspace sandbox wording vs standard wording). */
  runtime?: RuntimeId | RuntimeLabel;
  /** When true (e.g. `agy_native_default`), locks mode to `approval_required`. */
  nativeProfileLocked?: boolean;
  /** Pending approval count in active thread, shown as notice when changing mode. */
  pendingApprovalCount?: number;
  /** Incrementing signal to open the menu programmatically (e.g. `/mode` local command). */
  openRequest?: number;
  compact?: boolean;
  onSelect: (mode: PermissionMode) => void | Promise<void>;
}

/**
 * The pill and its menu, strictest mode first. The menu lists only the modes up to the machine's limit.
 * Below 600px the menu is a bottom sheet.
 */
export function ModePicker({
  value,
  ceiling = "full_access",
  runtime,
  nativeProfileLocked = false,
  pendingApprovalCount = 0,
  openRequest = 0,
  compact = false,
  onSelect,
}: ModePickerProps) {
  const [open, setOpen] = useState(false);
  const [askingMode, setAskingMode] = useState<PermissionMode | null>(null);
  const [fullAccessConfirmed, setFullAccessConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [isNarrow, setIsNarrow] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 600 : false,
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastOpenReq = useRef(openRequest);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => setIsNarrow(window.innerWidth < 600);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const placement = usePopoverPlacement(rootRef, open && !isNarrow, 324);

  useEffect(() => {
    if (openRequest > lastOpenReq.current) {
      lastOpenReq.current = openRequest;
      setFailed(false);
      setAskingMode(null);
      setOpen(true);
    }
  }, [openRequest]);

  // Close desktop popover on outside click or Escape
  useEffect(() => {
    if (!open || isNarrow) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    // A menu opened from the keyboard has no mouse press, but it still replaces this one.
    document.addEventListener("click", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("click", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, isNarrow]);

  const effectiveCeiling = nativeProfileLocked ? "approval_required" : ceiling;
  const options = useMemo(
    () => permissionModesUpTo(effectiveCeiling),
    [effectiveCeiling],
  );
  const shown: PermissionMode = nativeProfileLocked
    ? "approval_required"
    : strictestMode(value, effectiveCeiling);

  const apply = (mode: PermissionMode) => {
    if (busy) return;
    setFailed(false);
    try {
      const result = onSelect(mode);
      if (result && typeof (result as Promise<void>).then === "function") {
        setBusy(true);
        void (result as Promise<void>)
          .then(() => {
            if (mode === "full_access") setFullAccessConfirmed(true);
            setAskingMode(null);
            setOpen(false);
          })
          .catch(() => {
            setFailed(true);
          })
          .finally(() => {
            setBusy(false);
          });
      } else {
        if (mode === "full_access") setFullAccessConfirmed(true);
        setAskingMode(null);
        setOpen(false);
      }
    } catch {
      setFailed(true);
    }
  };

  const choose = (mode: PermissionMode) => {
    if (busy || nativeProfileLocked) return;
    if (!options.includes(mode)) return;
    // Desktop & mobile: `full_access` asks once per session before enabling.
    // On mobile, widening to `full_access` asks; selecting Auto (`auto_edit`) applies immediately with zero friction!
    if (mode === "full_access" && shown !== "full_access" && !fullAccessConfirmed) {
      setFailed(false);
      setAskingMode("full_access");
      if (!isNarrow) setOpen(false);
      return;
    }
    void apply(mode);
  };

  const pillLabel = nativeProfileLocked
    ? "需确认 · 原生"
    : PERMISSION_MODE_META[shown].shortLabel;

  const mainMobileOptions = options.filter(m => m !== "full_access");
  const dangerMobileOption = options.find(m => m === "full_access") ?? null;

  const renderDesktopMenuRow = (mode: PermissionMode) => {
    const active = shown === mode;
    return (
      <button
        key={mode}
        type="button"
        role="menuitemradio"
        aria-checked={active}
        disabled={busy}
        data-testid={`mode-option:${mode}`}
        className={`bosun-mode-row${active ? " bosun-mode-row--active" : ""}`}
        onClick={() => choose(mode)}
      >
        <span className="bosun-mode-row__icon">
          <ModeIcon mode={mode} size={16} color={mode === "full_access" ? "var(--danger)" : "var(--subtitle)"} />
        </span>
        <span className="bosun-mode-row__body">
          <span className="bosun-mode-row__title">{PERMISSION_MODE_META[mode].label}</span>
          <span className="bosun-mode-row__desc" data-testid={`mode-desc:${mode}`}>
            {modeMenuDescription(mode, runtime)}
          </span>
        </span>
        <span className="bosun-mode-row__check" aria-hidden={!active}>
          {active && <Icon name="check" size={16} color="var(--title)" />}
        </span>
      </button>
    );
  };

  const renderMobileSheetRow = (mode: PermissionMode, first: boolean) => {
    const active = shown === mode;
    const desc = modeMenuDescription(mode, runtime);
    return (
      <button
        key={mode}
        type="button"
        role="menuitemradio"
        aria-checked={active}
        disabled={busy}
        data-testid={`mode-option:${mode}`}
        className={`bosun-mode-sheet-row${first ? "" : " bosun-mode-sheet-row--sep"}${active ? " bosun-mode-sheet-row--active" : ""}`}
        onClick={() => choose(mode)}
      >
        <span className="bosun-mode-row__icon" style={{ marginTop: 3 }}>
          <ModeIcon
            mode={mode}
            size={16}
            color={mode === "full_access" ? "var(--danger)" : "var(--subtitle)"}
          />
        </span>
        <span className="bosun-mode-row__body">
          <span
            className="bosun-mode-sheet-row__title"
            style={mode === "full_access" ? { color: "var(--danger)" } : undefined}
          >
            {PERMISSION_MODE_META[mode].label}
          </span>
          <span className="bosun-mode-row__desc" data-testid={`mode-desc:${mode}`}>
            {desc}
          </span>
        </span>
        <span className="bosun-mode-row__check" aria-hidden={!active}>
          {active && <Check size={17} strokeWidth={2} style={{ color: "var(--title)" }} />}
        </span>
      </button>
    );
  };

  return (
    <div ref={rootRef} className="bosun-picker-anchor bosun-picker-anchor--mode">
      <button
        type="button"
        data-testid="mode-trigger"
        aria-label={`权限模式：${pillLabel}`}
        aria-expanded={open}
        aria-haspopup="menu"
        title={nativeProfileLocked ? "需确认（agy_native_default 原生配置）" : PERMISSION_MODE_META[shown].label}
        className={`bosun-mode-pill${compact ? " bosun-mode-pill--compact" : ""}${open ? " bosun-mode-pill--open" : ""}`}
        onClick={() => {
          setFailed(false);
          setAskingMode(null);
          setOpen(prev => !prev);
        }}
      >
        <ModeIcon mode={shown} size={compact ? 14 : 15} color={modeTintColor(shown)} />
        <span
          className="bosun-mode-pill__label"
          style={shown === "full_access" ? { color: "var(--danger)" } : undefined}
        >
          {pillLabel}
        </span>
        <Icon name="chevron-down" size={compact ? 11 : 14} color="var(--subtitle)" />
      </button>

      {/* Desktop anchored upward popover (`apps/client/src/ui/ModePicker.tsx`) */}
      {open && !isNarrow && (
        <div
          role="menu"
          aria-label="权限模式"
          data-testid="mode-menu"
          className={`bosun-mode-popover${placement.below ? " bosun-mode-popover--below" : ""}`}
          style={{ maxHeight: placement.maxHeight }}
        >
          {nativeProfileLocked ? (
            <div data-testid="mode-native-profile-lock" className="bosun-native-lock-box">
              <div className="bosun-native-lock-box__head">
                <span className="bosun-mode-row__title">需确认（agy_native_default）</span>
                <span className="badge badge--info">原生配置</span>
              </div>
              <div className="bosun-mode-row__desc">
                Antigravity (agy) 使用受控原生配置文件，仅支持「需确认（approval_required）」模式；哪些操作需要批准由 Antigravity 自己决定，修改文件也可能不经询问。切换到 Claude 或 Codex 即可默认使用 Auto 自动编辑。
              </div>
            </div>
          ) : (
            <>
              {options.map(renderDesktopMenuRow)}
              {MODE_RANK[effectiveCeiling] < MODE_RANK.full_access && (
                <div className="bosun-mode-popover__foot">
                  当前机器/运行时策略上限：{PERMISSION_MODE_META[effectiveCeiling].shortLabel}
                </div>
              )}
              {pendingApprovalCount > 0 && (
                <div className="bosun-mode-popover__foot" style={{ color: "var(--warning-fg)" }}>
                  切换仅对后续操作生效，已在等待的 {pendingApprovalCount} 条仍需处理
                </div>
              )}
              {failed && (
                <div className="bosun-mode-popover__foot" style={{ color: "var(--danger)" }}>
                  无法切换模式，当前模式未改变。
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Mobile bottom sheet (`apps/client/src/ui/mobile/ModeSheet.tsx`) */}
      {isNarrow && (
        <BottomSheet
          open={open}
          title={askingMode ? `切换到${PERMISSION_MODE_META[askingMode].label}` : "权限"}
          onClose={() => {
            if (!busy) {
              setAskingMode(null);
              setOpen(false);
            }
          }}
          testId="mode-sheet"
        >
          {nativeProfileLocked ? (
            <div data-testid="mode-native-profile-lock" className="bosun-native-lock-box">
              <div className="bosun-native-lock-box__head">
                <span className="bosun-mode-row__title">需确认（agy_native_default）</span>
                <span className="badge badge--info">原生配置</span>
              </div>
              <div className="bosun-mode-row__desc">
                Antigravity (agy) 使用受控原生配置文件，仅支持「需确认（approval_required）」模式；哪些操作需要批准由 Antigravity 自己决定，修改文件也可能不经询问。切换到 Claude 或 Codex 即可默认使用 Auto 自动编辑。
              </div>
            </div>
          ) : askingMode ? (
            <div data-testid="mode-confirm" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <p style={{ margin: 0, fontSize: 15, lineHeight: 1.55, color: "var(--body)" }}>
                {modeConfirmationCopy(askingMode, runtime)}
              </p>
              {failed && (
                <div data-testid="mode-error" style={{ fontSize: 13.5, color: "var(--danger)" }}>
                  无法切换模式，当前模式未改变。
                </div>
              )}
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <button
                  type="button"
                  className="btn btn--danger"
                  disabled={busy}
                  data-testid="mode-full-confirm"
                  onClick={() => void apply(askingMode)}
                >
                  {busy ? "切换中…" : `切换到${PERMISSION_MODE_META[askingMode].label}`}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary"
                  disabled={busy}
                  data-testid="mode-full-cancel"
                  onClick={() => setAskingMode(null)}
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="bosun-mode-sheet-card">
                {mainMobileOptions.map((m, idx) => renderMobileSheetRow(m, idx === 0))}
              </div>
              {dangerMobileOption && (
                <div className="bosun-mode-sheet-card">
                  {renderMobileSheetRow(dangerMobileOption, true)}
                </div>
              )}
              {MODE_RANK[effectiveCeiling] < MODE_RANK.full_access && (
                <div style={{ fontSize: 12.5, color: "var(--description)", padding: "0 4px" }}>
                  当前机器/运行时策略上限：{PERMISSION_MODE_META[effectiveCeiling].shortLabel}
                </div>
              )}
              {pendingApprovalCount > 0 && (
                <div style={{ fontSize: 12.5, color: "var(--warning-fg)", padding: "0 4px" }}>
                  切换仅对后续操作生效，已在等待的 {pendingApprovalCount} 条仍需处理
                </div>
              )}
            </div>
          )}
        </BottomSheet>
      )}

      {/* Desktop full_access confirmation dialog (`apps/client/src/ui/ModePicker.tsx:134-146`) */}
      {!isNarrow && askingMode && (
        <div
          className="bosun-dialog-backdrop"
          onClick={() => {
            if (!busy) setAskingMode(null);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="切换到完全放行"
            data-testid="mode-full-dialog"
            className="bosun-dialog bosun-mode-dialog"
            onClick={e => e.stopPropagation()}
          >
            <h3 className="bosun-mode-dialog__title">切换到完全放行</h3>
            <p className="bosun-mode-dialog__text">
              {modeConfirmationCopy("full_access", runtime)}
            </p>
            {failed && (
              <div data-testid="mode-confirm-error" style={{ fontSize: 13.5, color: "var(--danger)" }}>
                无法切换模式，当前模式未改变。
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <button
                type="button"
                className="btn btn--ghost btn--kit"
                data-testid="mode-full-cancel"
                disabled={busy}
                onClick={() => setAskingMode(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--danger btn--kit"
                data-testid="mode-full-confirm"
                disabled={busy}
                onClick={() => void apply("full_access")}
              >
                {busy ? "切换中…" : "完全放行"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
