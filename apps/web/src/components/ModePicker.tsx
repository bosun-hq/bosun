import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Eye, Pencil, Shield, ShieldOff, X } from "lucide-react";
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
import { BottomSheet } from "./Primitives.tsx";

export function ModeIcon({
  mode,
  size = 15,
  color,
}: {
  mode: PermissionMode;
  size?: number;
  color?: string;
}) {
  const style = { color, flexShrink: 0 } as const;
  switch (mode) {
    case "read_only":
      return <Eye size={size} strokeWidth={1.8} style={style} />;
    case "approval_required":
      return <Shield size={size} strokeWidth={1.8} style={style} />;
    case "auto_edit":
      return <Pencil size={size} strokeWidth={1.8} style={style} />;
    case "full_access":
      return <ShieldOff size={size} strokeWidth={1.8} style={style} />;
  }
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
 * Desktop (`>= 600px`) uses the compact GPUI-style rounded permission popover
 * (`apps/desktop/crates/bosun-desktop/src/views/composer.rs:705-809`):
 * Auto first with default marker, then read-only planning, strict approval, full access (filtered by policy cap),
 * short label + concise muted description, no leading row icons, right-side centered check, subtle active fill,
 * and proper CJK wrapping so neither text nor checkmark overflows.
 *
 * Mobile (`< 600px`) preserves the bottom sheet (`apps/client/src/ui/mobile/ModeSheet.tsx`).
 */
const DESKTOP_MODE_ORDER: readonly PermissionMode[] = [
  "auto_edit",
  "read_only",
  "approval_required",
  "full_access",
];

const DESKTOP_MODE_COPY: Record<PermissionMode, { title: string; desc: string }> = {
  auto_edit: {
    title: "Auto 自动编辑（默认）",
    desc: "工作区内自动编辑并连续执行授权子任务，跨边界与高风险仍需确认",
  },
  read_only: {
    title: "只读规划",
    desc: "仅读取文件与搜索，不允许改动",
  },
  approval_required: {
    title: "严格审批",
    desc: "每次命令、修改与子任务派发均需设备签名",
  },
  full_access: {
    title: "完全访问",
    desc: "由运行时在沙箱策略下自主执行（高权限，请谨慎开启）",
  },
};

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
  const [openBelow, setOpenBelow] = useState(false);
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

  const computeOpenBelow = () => {
    if (typeof window === "undefined" || !rootRef.current) return false;
    const rect = rootRef.current.getBoundingClientRect();
    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    return spaceAbove < 340 && spaceBelow > spaceAbove;
  };

  useEffect(() => {
    if (openRequest > lastOpenReq.current) {
      lastOpenReq.current = openRequest;
      setFailed(false);
      setAskingMode(null);
      setOpenBelow(computeOpenBelow());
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
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, isNarrow]);

  const effectiveCeiling = nativeProfileLocked ? "approval_required" : ceiling;
  const options = useMemo(
    () => permissionModesUpTo(effectiveCeiling),
    [effectiveCeiling],
  );
  const desktopOptions = useMemo(
    () => DESKTOP_MODE_ORDER.filter(m => options.includes(m)),
    [options],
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
    const copy = DESKTOP_MODE_COPY[mode];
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
        <span className="bosun-mode-row__body">
          <span className="bosun-mode-row__title">
            {copy.title}
          </span>
          <span className="bosun-mode-row__desc" data-testid={`mode-desc:${mode}`}>
            {copy.desc}
          </span>
        </span>
        <span className="bosun-mode-row__check" aria-hidden={!active}>
          {active && <Check size={14} strokeWidth={2} style={{ color: "var(--title)" }} />}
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
          setOpen(prev => {
            const next = !prev;
            if (next) setOpenBelow(computeOpenBelow());
            return next;
          });
        }}
      >
        <ModeIcon mode={shown} size={compact ? 14 : 15} color={modeTintColor(shown)} />
        <span
          className="bosun-mode-pill__label"
          style={shown === "full_access" ? { color: "var(--danger)" } : undefined}
        >
          {pillLabel}
        </span>
        <ChevronDown size={compact ? 11 : 13} strokeWidth={1.8} style={{ color: "var(--subtitle)", flexShrink: 0 }} />
      </button>

      {/* Desktop anchored upward popover (`apps/client/src/ui/ModePicker.tsx`) */}
      {open && !isNarrow && (
        <div
          role="menu"
          aria-label="权限模式"
          data-testid="mode-menu"
          className={`bosun-mode-popover${openBelow ? " bosun-mode-popover--below" : ""}`}
        >
          {nativeProfileLocked ? (
            <div data-testid="mode-native-profile-lock" className="bosun-native-lock-box">
              <div className="bosun-native-lock-box__head">
                <span className="bosun-mode-row__title">需确认（agy_native_default）</span>
                <span className="badge badge--info">原生配置</span>
              </div>
              <div className="bosun-mode-row__desc">
                Antigravity (agy) 使用受控原生配置文件，仅支持「需确认（approval_required）」模式；切换到 Claude 或 Codex 即可默认使用 Auto 自动编辑。
              </div>
            </div>
          ) : (
            <>
              {desktopOptions.map(renderDesktopMenuRow)}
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
                Antigravity (agy) 使用受控原生配置文件，仅支持「需确认（approval_required）」模式；切换到 Claude 或 Codex 即可默认使用 Auto 自动编辑。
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
            className="bosun-dialog"
            onClick={e => e.stopPropagation()}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--title)" }}>
                切换到完全放行
              </h3>
              <button
                type="button"
                className="bosun-icon-btn"
                aria-label="关闭"
                onClick={() => { if (!busy) setAskingMode(null); }}
              >
                <X size={15} strokeWidth={1.8} />
              </button>
            </div>
            <p style={{ margin: 0, fontSize: 14, lineHeight: 1.6, color: "var(--body)" }}>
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
                className="btn btn--ghost btn--sm"
                data-testid="mode-full-cancel"
                disabled={busy}
                onClick={() => setAskingMode(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--danger btn--sm"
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
