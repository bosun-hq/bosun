import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { runtimeMeta } from "@bosun/client-core";

export function BosunMark({ size = 28 }: { size?: number }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      role="img"
      aria-label="Bosun"
      style={{ flexShrink: 0 }}
    >
      <path d="M20 8.5 V55.5" stroke="var(--title)" strokeWidth="5" strokeLinecap="round" />
      <path
        d="M20 11 H50 L41.5 22.5 L50 34 H20 Z"
        fill="var(--warning)"
        stroke="var(--warning)"
        strokeWidth="4"
        strokeLinejoin="round"
      />
      <circle cx="30.5" cy="22.5" r="3.8" fill="var(--bg)" />
    </svg>
  );
}

export function StatusDot({
  tone = "neutral",
  pulse = false,
  label,
}: {
  tone?: "neutral" | "success" | "warning" | "danger" | "info";
  pulse?: boolean;
  label?: string;
}) {
  return (
    <span
      className={`status-dot${tone !== "neutral" ? ` status-dot--${tone}` : ""}${pulse ? " status-dot--pulse" : ""}`}
      aria-label={label}
      role={label ? "status" : undefined}
    />
  );
}

export function RuntimeDot({ runtime, size = 8 }: { runtime: string; size?: number }) {
  const meta = runtimeMeta(runtime);
  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-block",
        width: size,
        height: size,
        borderRadius: 999,
        background: meta.colorVar,
        flexShrink: 0,
      }}
    />
  );
}

export interface SegmentedItem<T extends string> {
  id: T;
  label: string;
  count?: number | string;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  testId?: string;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
  grow?: boolean;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Shared Bosun gliding-capsule segmented control:
 * - Compact recessed capsule rail hugging content (`width: fit-content`) unless `fullWidth` or `equal`.
 * - Single softly raised pill that positions instantaneously on first paint, resize, orientation,
 *   count changes, and scroll, and smoothly glides (`200ms`) only on active value transitions.
 * - Full keyboard navigation (`ArrowLeft`/`ArrowRight`/`Home`/`End`), roving `tabIndex`, ARIA roles,
 *   reduced-motion compliance, and `>= 44px` touch hit area when `touch` is set without bulky visuals.
 */
export function SegmentedControl<T extends string>({
  items,
  value,
  onChange,
  label,
  role = "tablist",
  size = "md",
  fullWidth = false,
  equal = false,
  scrollable = false,
  touch = false,
  hideCountsWhenTight = false,
  revealKey,
  testId,
  className,
}: {
  items: readonly SegmentedItem<T>[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  role?: "tablist" | "radiogroup";
  size?: "xs" | "sm" | "md";
  fullWidth?: boolean;
  equal?: boolean;
  scrollable?: boolean;
  touch?: boolean;
  hideCountsWhenTight?: boolean;
  revealKey?: number | undefined;
  testId?: string;
  className?: string;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef(new Map<T, HTMLButtonElement>());
  const activeValueRef = useRef<T>(value);
  activeValueRef.current = value;
  const prevValueRef = useRef<T>(value);
  const hasMeasuredRef = useRef(false);
  const [pill, setPill] = useState<{ left: number; width: number; ready: boolean; animate: boolean }>({
    left: 0,
    width: 0,
    ready: false,
    animate: false,
  });

  const itemsSig = items
    .map(i => `${i.id}:${i.label}:${i.count ?? ""}:${i.disabled ? 1 : 0}`)
    .join("|");
  const itemKeysSig = items.map(i => i.id).join("|");

  // Stable across selection changes: NEVER rebinds ResizeObserver/listeners when switching tabs,
  // and ignores unchanged `(left, width)` geometry so an in-flight glide is NEVER cancelled!
  const measure = useCallback((shouldAnimate: boolean) => {
    const btn = btnRefs.current.get(activeValueRef.current);
    if (!btn || btn.offsetWidth <= 0) {
      setPill(prev => (prev.ready ? { ...prev, ready: false, animate: false } : prev));
      return;
    }
    const left = btn.offsetLeft;
    const width = btn.offsetWidth;
    setPill(prev => {
      if (prev.ready && prev.left === left && prev.width === width) {
        return prev;
      }
      const animate = shouldAnimate && hasMeasuredRef.current && !prefersReducedMotion();
      hasMeasuredRef.current = true;
      return { left, width, ready: true, animate };
    });
  }, []);

  // Container-local horizontal reveal for scrollable strips: adjusts ONLY `scrollLeft`
  // on `.segmented-scroll-wrap` and NEVER calls `scrollIntoView()` (which scrolls ancestors).
  const ensureActiveTabVisible = useCallback(() => {
    if (!scrollable) return;
    const scroller = scrollWrapRef.current;
    const btn = btnRefs.current.get(activeValueRef.current);
    if (!scroller || !btn) return;
    const viewWidth = scroller.clientWidth;
    const maxScroll = Math.max(0, scroller.scrollWidth - viewWidth);
    if (viewWidth <= 0 || maxScroll <= 0) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    let btnLeft: number;
    let btnRight: number;
    if (scrollerRect.width > 0 && btnRect.width > 0) {
      btnLeft = btnRect.left - scrollerRect.left + scroller.scrollLeft;
      btnRight = btnLeft + btnRect.width;
    } else {
      btnLeft = btn.offsetLeft;
      btnRight = btnLeft + btn.offsetWidth;
    }
    if (btnRight <= btnLeft) return;
    const pad = 8;
    const curLeft = scroller.scrollLeft;
    const curRight = curLeft + viewWidth;
    let nextLeft = curLeft;
    if (btnRight - btnLeft + pad * 2 >= viewWidth) {
      nextLeft = Math.min(maxScroll, Math.max(0, btnLeft - pad));
    } else if (btnLeft - pad < curLeft) {
      nextLeft = Math.max(0, btnLeft - pad);
    } else if (btnRight + pad > curRight) {
      nextLeft = Math.min(maxScroll, btnRight + pad - viewWidth);
    }
    if (Math.abs(nextLeft - curLeft) >= 1) {
      scroller.scrollLeft = nextLeft;
    }
  }, [scrollable]);

  useLayoutEffect(() => {
    const valueChanged = prevValueRef.current !== value;
    prevValueRef.current = value;
    measure(valueChanged);
    ensureActiveTabVisible();
  }, [value, itemsSig, fullWidth, equal, size, touch, scrollable, revealKey, measure, ensureActiveTabVisible]);

  useEffect(() => {
    const onRelayout = () => {
      measure(false);
      ensureActiveTabVisible();
    };
    const onScroll = () => measure(false);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(onRelayout);
      if (scrollWrapRef.current) ro.observe(scrollWrapRef.current);
      if (railRef.current) ro.observe(railRef.current);
      for (const el of btnRefs.current.values()) ro.observe(el);
    }
    window.addEventListener("resize", onRelayout);
    window.addEventListener("orientationchange", onRelayout);
    const scroller = scrollWrapRef.current;
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", onRelayout);
      window.removeEventListener("orientationchange", onRelayout);
      scroller?.removeEventListener("scroll", onScroll);
    };
  }, [itemKeysSig, scrollable, measure, ensureActiveTabVisible]);

  useEffect(() => {
    let cancelled = false;
    document.fonts?.ready?.then(() => {
      if (!cancelled) measure(false);
    });
    return () => {
      cancelled = true;
    };
  }, [measure]);

  const itemRole = role === "tablist" ? "tab" : "radio";
  const enabledItems = items.filter(i => !i.disabled);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (enabledItems.length <= 1) return;
    let nextIdx = -1;
    const curIdx = enabledItems.findIndex(i => i.id === value);
    if (e.key === "ArrowRight") {
      nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % enabledItems.length;
    } else if (e.key === "ArrowLeft") {
      nextIdx = curIdx < 0 ? enabledItems.length - 1 : (curIdx - 1 + enabledItems.length) % enabledItems.length;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = enabledItems.length - 1;
    }
    if (nextIdx >= 0) {
      e.preventDefault();
      const target = enabledItems[nextIdx]!;
      onChange(target.id);
      requestAnimationFrame(() => btnRefs.current.get(target.id)?.focus());
    }
  };

  const rail = (
    <div
      ref={railRef}
      role={role}
      aria-label={label}
      data-testid={testId}
      onKeyDown={handleKeyDown}
      className={[
        "segmented",
        `segmented--${size}`,
        fullWidth ? "segmented--full" : "",
        equal ? "segmented--equal" : "",
        touch ? "segmented--touch" : "",
        hideCountsWhenTight ? "segmented--tight-counts" : "",
        !pill.ready ? "segmented--fallback" : "",
        className ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={equal ? { gridTemplateColumns: `repeat(${Math.max(1, items.length)}, minmax(0, 1fr))` } : undefined}
    >
      <span
        aria-hidden="true"
        data-testid={testId ? `${testId}:indicator` : undefined}
        data-gliding-indicator="true"
        data-active-id={value}
        data-animate={pill.animate ? "true" : "false"}
        className={`segmented__indicator${pill.animate ? " segmented__indicator--animate" : ""}`}
        style={
          pill.ready
            ? {
                width: `${pill.width}px`,
                transform: `translate3d(${pill.left}px, 0, 0)`,
                opacity: 1,
              }
            : { opacity: 0 }
        }
      />
      {items.map(item => {
        const active = item.id === value;
        const hasFocusable = items.some(i => i.id === value && !i.disabled);
        const isFirstEnabled = enabledItems[0]?.id === item.id;
        return (
          <button
            key={item.id}
            ref={el => {
              if (el) btnRefs.current.set(item.id, el);
              else btnRefs.current.delete(item.id);
            }}
            type="button"
            role={itemRole}
            tabIndex={active || (!hasFocusable && isFirstEnabled) ? 0 : -1}
            aria-selected={itemRole === "tab" ? active : undefined}
            aria-checked={itemRole === "radio" ? active : undefined}
            aria-label={item.ariaLabel}
            title={item.title}
            disabled={item.disabled}
            data-testid={item.testId ?? (testId ? `${testId}:${item.id}` : undefined)}
            className={`segmented__btn${active ? " segmented__btn--active" : ""}${item.grow ? " segmented__btn--grow" : ""}`}
            onClick={() => {
              if (!item.disabled) onChange(item.id);
            }}
          >
            {item.leading}
            <span className="segmented__label truncate">{item.label}</span>
            {item.count !== undefined && (
              <span className="segmented__count tabular">{item.count}</span>
            )}
            {item.trailing}
          </button>
        );
      })}
    </div>
  );

  if (scrollable) {
    return (
      <div
        ref={scrollWrapRef}
        className={`segmented-scroll-wrap${touch ? " segmented-scroll-wrap--touch" : ""}`}
      >
        {rail}
      </div>
    );
  }
  return rail;
}

export interface MobileDockItem<T extends string> {
  id: T;
  label: string;
  icon: React.ReactNode;
  count?: number;
}

/**
 * Slim softly elevated floating phone bottom dock with 4 equal targets, persistent labels,
 * icon-corner count badges (never shifting labels), and ONE softly gliding tonal active capsule.
 */
export function MobileDockNav<T extends string>({
  items,
  activeId,
  onSelect,
}: {
  items: readonly MobileDockItem<T>[];
  activeId: T;
  onSelect: (id: T) => void;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const btnRefs = useRef(new Map<T, HTMLButtonElement>());
  const activeIdRef = useRef<T>(activeId);
  activeIdRef.current = activeId;
  const prevIdRef = useRef<T>(activeId);
  const hasMeasuredRef = useRef(false);
  const [pill, setPill] = useState<{ left: number; width: number; ready: boolean; animate: boolean }>({
    left: 0,
    width: 0,
    ready: false,
    animate: false,
  });

  // Stable across tab switches: never rebinds ResizeObserver and ignores unchanged geometry mid-glide!
  const measure = useCallback((shouldAnimate: boolean) => {
    const btn = btnRefs.current.get(activeIdRef.current);
    if (!btn || btn.offsetWidth <= 0) {
      setPill(prev => (prev.ready ? { ...prev, ready: false, animate: false } : prev));
      return;
    }
    const left = btn.offsetLeft;
    const width = btn.offsetWidth;
    setPill(prev => {
      if (prev.ready && prev.left === left && prev.width === width) {
        return prev;
      }
      const animate = shouldAnimate && hasMeasuredRef.current && !prefersReducedMotion();
      hasMeasuredRef.current = true;
      return { left, width, ready: true, animate };
    });
  }, []);

  useLayoutEffect(() => {
    const changed = prevIdRef.current !== activeId;
    prevIdRef.current = activeId;
    measure(changed);
  }, [activeId, items.length, measure]);

  useEffect(() => {
    const onRelayout = () => measure(false);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && railRef.current) {
      ro = new ResizeObserver(onRelayout);
      ro.observe(railRef.current);
    }
    window.addEventListener("resize", onRelayout);
    window.addEventListener("orientationchange", onRelayout);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", onRelayout);
      window.removeEventListener("orientationchange", onRelayout);
    };
  }, [measure]);

  return (
    <nav className="mobile-dock-wrap" aria-label="底部导航" data-testid="mobile-tabbar">
      <div
        ref={railRef}
        className={`mobile-dock${!pill.ready ? " mobile-dock--fallback" : ""}`}
        style={{ gridTemplateColumns: `repeat(${Math.max(1, items.length)}, minmax(0, 1fr))` }}
      >
        <span
          aria-hidden="true"
          data-testid="mobile-tabbar:indicator"
          data-gliding-indicator="true"
          data-active-id={activeId}
          data-animate={pill.animate ? "true" : "false"}
          className={`mobile-dock__indicator${pill.animate ? " mobile-dock__indicator--animate" : ""}`}
          style={
            pill.ready
              ? {
                  width: `${pill.width}px`,
                  transform: `translate3d(${pill.left}px, 0, 0)`,
                  opacity: 1,
                }
              : { opacity: 0 }
          }
        />
        {items.map(item => {
          const active = item.id === activeId;
          const badgeText =
            item.count !== undefined && item.count > 0
              ? item.count > 99
                ? "99+"
                : String(item.count)
              : null;
          return (
            <button
              key={item.id}
              ref={el => {
                if (el) btnRefs.current.set(item.id, el);
                else btnRefs.current.delete(item.id);
              }}
              type="button"
              data-testid={`tab:${item.id}`}
              aria-current={active ? "page" : undefined}
              className={`mobile-dock__item${active ? " mobile-dock__item--active" : ""}`}
              onClick={() => onSelect(item.id)}
            >
              <span className="mobile-dock__icon-wrap">
                {item.icon}
                {badgeText && (
                  <span
                    className="mobile-dock__badge tabular"
                    data-testid={`tab-badge:${item.id}`}
                    aria-label={`${item.count} 项`}
                  >
                    {badgeText}
                  </span>
                )}
              </span>
              <span className="mobile-dock__label">{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

export function BottomSheet({
  open,
  title,
  onClose,
  children,
  footer,
  testId,
  backdropTestId,
  panelTestId,
  backdropClassName,
  panelRef,
  closeOnEscape = true,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  testId?: string;
  backdropTestId?: string;
  panelTestId?: string;
  backdropClassName?: string;
  panelRef?: React.Ref<HTMLDivElement>;
  closeOnEscape?: boolean;
}) {
  useEffect(() => {
    if (!open || !closeOnEscape) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, closeOnEscape, onClose]);

  if (!open) return null;

  return (
    <div
      className={`sheet-backdrop${backdropClassName ? ` ${backdropClassName}` : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={backdropTestId ?? testId}
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="sheet-panel"
        data-testid={panelTestId}
        onClick={e => e.stopPropagation()}
      >
        <div className="sheet-head">
          <h2 className="sheet-head__title">{title}</h2>
          <button
            type="button"
            className="sheet-close-btn"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
        <div className="sheet-body">{children}</div>
        {footer && <div className="sheet-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  message,
  actionLabel,
  actionTestId,
  onAction,
  testId,
  compact = false,
}: {
  icon: React.ReactNode;
  title?: string;
  message: string;
  actionLabel?: string;
  actionTestId?: string;
  onAction?: () => void;
  testId?: string;
  compact?: boolean;
}) {
  return (
    <div
      className={`bosun-empty${compact ? " bosun-empty--compact" : ""}`}
      data-testid={testId}
    >
      <span className="bosun-empty__tile" aria-hidden="true">
        {icon}
      </span>
      {title && <p className="bosun-empty__title">{title}</p>}
      <p className="bosun-empty__desc">{message}</p>
      {actionLabel && onAction && (
        <button
          type="button"
          data-testid={actionTestId}
          className="btn btn--secondary btn--sm bosun-empty__action"
          onClick={onAction}
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}
