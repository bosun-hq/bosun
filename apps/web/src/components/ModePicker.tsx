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
import { ActionButton } from "./kit.tsx";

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
  /** Pending approval count in active thread, shown as notice when changing mode. */
  pendingApprovalCount?: number;
  /** Incrementing signal to open the menu programmatically (e.g. `/mode` local command). */
  openRequest?: number;
  compact?: boolean;
  /** Opens the menu under the pill, where the page has room for it. */
  below?: boolean;
  /** A mode that was asked for and is not in force yet. */
  pending?: PermissionMode;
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
  pendingApprovalCount = 0,
  openRequest = 0,
  compact = false,
  below = false,
  pending,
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

  const options = useMemo(() => permissionModesUpTo(ceiling, runtime), [ceiling, runtime]);
  const shown = strictestMode(pending ?? value, ceiling);

  const apply = (mode: PermissionMode) => {
    if (busy) return;
    setFailed(false);
    try {
      const result = onSelect(mode);
      if (result && typeof (result as Promise<void>).then === "function") {
        setBusy(true);
        return (result as Promise<void>)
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
    if (busy) return;
    if (!options.includes(mode)) return;
    // Desktop & mobile: `full_access` asks once per session before enabling.
    // On mobile, widening to `full_access` asks; selecting Auto (`auto_edit`) applies immediately with zero friction!
    if (mode === "full_access" && shown !== "full_access" && !fullAccessConfirmed) {
      setFailed(false);
      setAskingMode("full_access");
      if (!isNarrow) setOpen(false);
      return;
    }
    return apply(mode);
  };

  const pillLabel = `${pending ? "待切换 " : ""}${PERMISSION_MODE_META[shown].shortLabel}`;
  const waitingNotice = pendingApprovalCount > 0 ? `这一轮结束后生效，已在等待的 ${pendingApprovalCount} 条仍需处理` : "将在本轮结束后切换";

  const mainMobileOptions = options.filter(m => m !== "full_access");
  const dangerMobileOption = options.find(m => m === "full_access") ?? null;

  const renderDesktopMenuRow = (mode: PermissionMode) => {
    const active = shown === mode;
    return (
      <ActionButton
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
      </ActionButton>
    );
  };

  const renderMobileSheetRow = (mode: PermissionMode, first: boolean) => {
    const active = shown === mode;
    const desc = modeMenuDescription(mode, runtime);
    return (
      <ActionButton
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
      </ActionButton>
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
        title={pending ? waitingNotice : PERMISSION_MODE_META[shown].label}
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
          className={`bosun-mode-popover${below || placement.below ? " bosun-mode-popover--below" : ""}`}
          {...(below ? {} : { style: { maxHeight: placement.maxHeight } })}
        >
          {options.map(renderDesktopMenuRow)}
          {MODE_RANK[ceiling] < MODE_RANK.full_access && (
            <div className="bosun-mode-popover__foot">
              这台机器最高允许：{PERMISSION_MODE_META[ceiling].shortLabel}
            </div>
          )}
          {pending && (
            <div className="bosun-mode-popover__foot" style={{ color: "var(--warning-fg)" }} data-testid="mode-waiting">{waitingNotice}</div>
          )}
          {!pending && pendingApprovalCount > 0 && (
            <div className="bosun-mode-popover__foot" style={{ color: "var(--warning-fg)" }}>
              切换仅对后续操作生效，已在等待的 {pendingApprovalCount} 条仍需处理
            </div>
          )}
          {failed && (
            <div className="bosun-mode-popover__foot" style={{ color: "var(--danger)" }}>
              无法切换模式，当前模式未改变。
            </div>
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
          {askingMode ? (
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
                <ActionButton
                  type="button"
                  className="btn btn--danger"
                  disabled={busy}
                  data-testid="mode-full-confirm"
                  onClick={() => apply(askingMode)}
                >
                  {busy ? "切换中…" : `切换到${PERMISSION_MODE_META[askingMode].label}`}
                </ActionButton>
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
              {MODE_RANK[ceiling] < MODE_RANK.full_access && (
                <div style={{ fontSize: 12.5, color: "var(--description)", padding: "0 4px" }}>
                  这台机器最高允许：{PERMISSION_MODE_META[ceiling].shortLabel}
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
              <ActionButton
                type="button"
                className="btn btn--danger btn--kit"
                data-testid="mode-full-confirm"
                disabled={busy}
                onClick={() => apply("full_access")}
              >
                {busy ? "切换中…" : "完全放行"}
              </ActionButton>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
