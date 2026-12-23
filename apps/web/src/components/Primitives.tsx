import React, { useEffect } from "react";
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
  leading?: React.ReactNode;
}

export function SegmentedControl<T extends string>({
  items,
  value,
  onChange,
  label,
  fullWidth = false,
  scrollable = false,
  touch = false,
  testId,
}: {
  items: readonly SegmentedItem<T>[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  fullWidth?: boolean;
  scrollable?: boolean;
  touch?: boolean;
  testId?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      data-testid={testId}
      className={`segmented${fullWidth ? " segmented--full" : ""}${scrollable ? " segmented--scroll" : ""}${touch ? " segmented--touch" : ""}`}
    >
      {items.map(item => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            className={`segmented__btn${active ? " segmented__btn--active" : ""}`}
            onClick={() => onChange(item.id)}
          >
            {item.leading}
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function BottomSheet({
  open,
  title,
  onClose,
  children,
  testId,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  testId?: string;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={testId}
      onClick={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="sheet-panel">
        <div className="sheet-head">
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: "var(--title)" }}>{title}</h2>
          <button type="button" className="btn--icon" aria-label="关闭" onClick={onClose}>
            <X size={18} strokeWidth={1.8} />
          </button>
        </div>
        <div className="sheet-body">{children}</div>
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  message,
  actionLabel,
  onAction,
}: {
  icon: React.ReactNode;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 12,
        padding: "40px 24px",
        textAlign: "center",
        color: "var(--description)",
      }}
    >
      <div style={{ color: "var(--helper)" }}>{icon}</div>
      <p style={{ margin: 0, maxWidth: 280, fontSize: 14, color: "var(--description)" }}>{message}</p>
      {actionLabel && onAction && (
        <button type="button" className="btn btn--secondary btn--sm" onClick={onAction}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}
