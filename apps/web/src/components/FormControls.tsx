import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronsUpDown, Search, X } from "lucide-react";

export interface ChoiceOption<T extends string = string> {
  value: T;
  label: string;
  disabled?: boolean;
}

/**
 * Shared styled select popover matching `apps/client/src/ui/settings/parts.tsx:40-66` (`Choice`).
 * Replaces browser-native `<select>` controls with a consistent NSH rounded trigger and popover menu
 * while preserving full keyboard navigation (`ArrowUp`/`ArrowDown`/`Home`/`End`/`Enter`/`Escape`),
 * ARIA listbox semantics, and visible `:focus-visible` outlines.
 */
export function ChoiceSelect<T extends string = string>({
  value,
  options,
  onChange,
  ariaLabel,
  testId,
  disabled = false,
  fullWidth = false,
  compact = false,
  emptyLabel = "—",
  align = "end",
  onOpen,
  trigger,
  triggerClassName,
}: {
  value: T;
  options: readonly ChoiceOption<T>[];
  onChange: (value: T) => void;
  ariaLabel: string;
  testId?: string;
  disabled?: boolean;
  fullWidth?: boolean;
  compact?: boolean;
  emptyLabel?: string;
  align?: "start" | "end";
  onOpen?: () => void;
  /** Replaces the selected label, for a control that opens a menu of actions. */
  trigger?: React.ReactNode;
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({});
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const listboxId = useId();

  const selectedOption = useMemo(
    () => options.find(opt => opt.value === value),
    [options, value],
  );
  const enabledIndices = useMemo(
    () => options.map((opt, idx) => (!opt.disabled ? idx : -1)).filter(idx => idx >= 0),
    [options],
  );

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const minW = Math.max(fullWidth ? rect.width : 150, rect.width);
    const maxW = Math.min(300, Math.max(minW, window.innerWidth - 16));
    const width = Math.min(maxW, Math.max(minW, rect.width));
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < 220 && rect.top > spaceBelow;
    const rawLeft = align === "end" ? rect.right - width : rect.left;
    const clampedLeft = Math.max(8, Math.min(rawLeft, window.innerWidth - width - 8));
    const maxHeight = Math.max(120, Math.min(240, openUp ? rect.top - 12 : spaceBelow - 12));
    setMenuStyle({
      position: "fixed",
      // A label wider than the trigger grows away from the edge that the menu is aligned to.
      ...(align === "end" && rect.right >= maxW + 8
        ? { right: Math.max(8, window.innerWidth - rect.right) }
        : { left: clampedLeft }),
      minWidth: minW,
      maxWidth: maxW,
      maxHeight,
      zIndex: 220,
      ...(openUp
        ? { bottom: Math.max(8, window.innerHeight - rect.top + 4) }
        : { top: Math.min(window.innerHeight - 40, rect.bottom + 4) }),
    });
  }, [align, fullWidth]);

  const openMenu = () => {
    if (disabled || options.length === 0) return;
    updatePosition();
    const currentIdx = options.findIndex(opt => opt.value === value && !opt.disabled);
    setActiveIndex(currentIdx >= 0 ? currentIdx : (enabledIndices[0] ?? 0));
    setOpen(true);
    onOpen?.();
  };

  const closeMenu = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const commitIndex = (idx: number) => {
    const opt = options[idx];
    if (!opt || opt.disabled) return;
    onChange(opt.value);
    closeMenu(true);
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (!target || rootRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        closeMenu(true);
      }
    };
    const onReposition = () => updatePosition();
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, closeMenu, updatePosition]);

  const moveActive = (delta: 1 | -1 | "home" | "end") => {
    if (enabledIndices.length === 0) return;
    if (delta === "home") {
      setActiveIndex(enabledIndices[0]!);
      return;
    }
    if (delta === "end") {
      setActiveIndex(enabledIndices[enabledIndices.length - 1]!);
      return;
    }
    const pos = enabledIndices.indexOf(activeIndex);
    const nextPos =
      pos < 0
        ? delta === 1
          ? 0
          : enabledIndices.length - 1
        : (pos + delta + enabledIndices.length) % enabledIndices.length;
    setActiveIndex(enabledIndices[nextPos]!);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabled) return;
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        openMenu();
      }
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveActive(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveActive(-1);
    } else if (e.key === "Home") {
      e.preventDefault();
      moveActive("home");
    } else if (e.key === "End") {
      e.preventDefault();
      moveActive("end");
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      commitIndex(activeIndex);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  const displayLabel = selectedOption?.label ?? emptyLabel;

  return (
    <div
      ref={rootRef}
      className={`bosun-choice${fullWidth ? " bosun-choice--full" : ""}${compact ? " bosun-choice--compact" : ""}`}
    >
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        data-testid={testId}
        data-value={value}
        disabled={disabled}
        className={triggerClassName ?? `bosun-choice__trigger${fullWidth ? " bosun-choice__trigger--full" : ""}${compact ? " bosun-choice__trigger--compact" : ""}${open ? " bosun-choice__trigger--open" : ""}`}
        onMouseDown={e => e.stopPropagation()}
        onClick={e => {
          e.stopPropagation();
          if (open) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={handleKeyDown}
      >
        {trigger ?? (
          <>
            <span className="truncate bosun-choice__label">{displayLabel}</span>
            <ChevronsUpDown
              size={12}
              strokeWidth={1.8}
              aria-hidden="true"
              style={{ color: "var(--subtitle)", flexShrink: 0 }}
            />
          </>
        )}
      </button>

      {open && !disabled && typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            data-testid={testId ? `${testId}:menu` : undefined}
            className="bosun-choice__popover bosun-choice__popover--portal"
            style={menuStyle}
          >
            {options.map((opt, idx) => {
              const selected = opt.value === value;
              const highlighted = idx === activeIndex;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={opt.disabled}
                  data-testid={testId ? `${testId}:${opt.value}` : undefined}
                  className={`bosun-choice__item${selected ? " bosun-choice__item--selected" : ""}${highlighted ? " bosun-choice__item--active" : ""}`}
                  onMouseEnter={() => {
                    if (!opt.disabled) setActiveIndex(idx);
                  }}
                  onClick={() => commitIndex(idx)}
                >
                  <span className="truncate" style={{ flex: 1 }}>
                    {opt.label}
                  </span>
                  {selected && (
                    <Check
                      size={13}
                      strokeWidth={2}
                      aria-hidden="true"
                      style={{ color: "var(--title)", flexShrink: 0 }}
                    />
                  )}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}

/**
 * Shared rounded search/filter input with leading icon, clean `:focus-within` treatment on the outer
 * wrapper (no inner native blue rectangle), optional clear button, and optional trailing key hint.
 */
export const SearchInput = React.forwardRef<
  HTMLInputElement,
  {
    value: string;
    onChange: (next: string) => void;
    placeholder: string;
    ariaLabel: string;
    variant?: "compact" | "pill" | "mobile" | "palette";
    role?: "searchbox" | "combobox";
    ariaAutocomplete?: "none" | "inline" | "list" | "both";
    ariaExpanded?: boolean;
    icon?: React.ReactNode;
    trailing?: React.ReactNode;
    clearTestId?: string;
    clearLabel?: string;
    testId?: string;
    className?: string;
    autoFocus?: boolean;
    onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
    onCompositionStart?: React.CompositionEventHandler<HTMLInputElement>;
    onCompositionEnd?: React.CompositionEventHandler<HTMLInputElement>;
    onBlur?: React.FocusEventHandler<HTMLInputElement>;
  }
>(function SearchInput(
  {
    value,
    onChange,
    placeholder,
    ariaLabel,
    variant = "compact",
    role = "searchbox",
    ariaAutocomplete,
    ariaExpanded,
    icon,
    trailing,
    clearTestId,
    clearLabel = "清空",
    testId,
    className,
    autoFocus,
    onKeyDown,
    onCompositionStart,
    onCompositionEnd,
    onBlur,
  },
  ref,
) {
  const internalRef = useRef<HTMLInputElement | null>(null);
  const setRefs = (el: HTMLInputElement | null) => {
    internalRef.current = el;
    if (typeof ref === "function") ref(el);
    else if (ref) ref.current = el;
  };

  return (
    <div className={`bosun-composite-field bosun-composite-field--${variant}${className ? ` ${className}` : ""}`}>
      <span className="bosun-composite-field__icon" aria-hidden="true">
        {icon ?? <Search size={variant === "compact" ? 14 : 16} strokeWidth={1.8} />}
      </span>
      <input
        ref={setRefs}
        type="text"
        role={role}
        aria-autocomplete={ariaAutocomplete}
        aria-expanded={ariaExpanded}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        autoFocus={autoFocus}
        aria-label={ariaLabel}
        data-testid={testId}
        placeholder={placeholder}
        className="bosun-composite-input"
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onBlur={onBlur}
      />
      {value && (
        <button
          type="button"
          className="bosun-composite-field__clear"
          data-testid={clearTestId}
          aria-label={clearLabel}
          onClick={() => {
            onChange("");
            internalRef.current?.focus();
          }}
        >
          <X size={variant === "mobile" ? 15 : 13} strokeWidth={1.8} />
        </button>
      )}
      {trailing}
    </div>
  );
});
