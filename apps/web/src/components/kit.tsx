import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type FormEvent, type FormHTMLAttributes, type MouseEvent, type ReactNode, type Ref, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon.tsx";
import { useModalFocus } from "./useModalFocus.ts";
import "../styles/kit.css";

/** The buttons, dialogs and small parts that pages share. */

/** True from the press until the promise that `run` returned settles. The button gets the focus back that `disabled` took. */
function usePending(button: RefObject<HTMLButtonElement | null>) {
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const focused = useRef(false);
  useEffect(() => {
    if (pending || !focused.current) return;
    focused.current = false;
    if (document.activeElement === document.body) button.current?.focus({ preventScroll: true });
  }, [pending, button]);
  const run = (action: () => unknown) => {
    if (running.current) return;
    const result = action();
    if (!result || typeof (result as Promise<unknown>).then !== "function") return;
    running.current = true;
    focused.current = document.activeElement === button.current;
    setPending(true);
    const settle = () => { running.current = false; setPending(false); };
    (result as Promise<unknown>).then(settle, (error: unknown) => { settle(); throw error; });
  };
  return { pending, run };
}

/** The width of the button at rest, so that the spinner doesn't resize it. */
function useIdleWidth(button: RefObject<HTMLButtonElement | null>, busy: boolean, label?: string) {
  const [idleWidth, setIdleWidth] = useState<number>();
  useLayoutEffect(() => {
    if (!busy && button.current) setIdleWidth(button.current.offsetWidth || undefined);
  }, [busy, label, button]);
  return busy ? idleWidth : undefined;
}

const Submitting = createContext(false);

/** A form that is sent once: its `ActionButton type="submit"` waits while the promise that `onSubmit` returns is open. */
export function ActionForm({ onSubmit, ...rest }: Omit<FormHTMLAttributes<HTMLFormElement>, "onSubmit"> & {
  ref?: Ref<HTMLFormElement>;
  onSubmit: (event: FormEvent<HTMLFormElement>) => unknown;
  [data: `data-${string}`]: unknown;
}) {
  const none = useRef<HTMLButtonElement>(null);
  const { pending, run } = usePending(none);
  return (
    <Submitting.Provider value={pending}>
      <form {...rest} onSubmit={event => { event.preventDefault(); run(() => onSubmit(event)); }} />
    </Submitting.Provider>
  );
}

/**
 * A plain button for a press that waits for something. While the promise that `onClick` returns is open, or `busy` is set,
 * it draws a spinner in place of its icon, keeps its width and takes no clicks.
 */
export function ActionButton({ busy = false, disabled, onClick, children, style, type = "button", ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> & {
  busy?: boolean;
  onClick?: (event: MouseEvent<HTMLButtonElement>) => unknown;
  [data: `data-${string}`]: unknown;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const { pending, run } = usePending(button);
  const submitting = useContext(Submitting);
  const waiting = busy || pending || (type === "submit" && submitting);
  const minWidth = useIdleWidth(button, waiting);
  return (
    <button
      {...rest}
      ref={button}
      type={type}
      aria-busy={waiting || undefined}
      disabled={disabled || waiting}
      style={minWidth ? { ...style, minWidth } : style}
      onClick={onClick && (event => run(() => onClick(event)))}
    >
      {waiting && <Spinner />}
      {children}
    </button>
  );
}

export type ButtonVariant = "primary" | "secondary" | "tertiary" | "danger" | "danger-soft";

export function Button({ label, ariaLabel, variant = "secondary", compact, busy: givenBusy = false, busyLabel, disabled, leading, testId, onClick, autoFocus, submit, dim }: {
  label: string;
  /** Says which row the button is about. */
  ariaLabel?: string;
  variant?: ButtonVariant;
  /** 28px tall */
  compact?: boolean;
  /** Draws a spinner, keeps the width, and takes no clicks. So does an open promise from `onClick`. */
  busy?: boolean;
  busyLabel?: string;
  disabled?: boolean;
  /** Looks disabled but still answers, to say why it cannot be done. */
  dim?: boolean;
  leading?: ReactNode;
  testId?: string;
  onClick?: () => unknown;
  autoFocus?: boolean;
  submit?: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const { pending, run } = usePending(button);
  const busy = givenBusy || pending;
  const idleWidth = useIdleWidth(button, busy, label);
  return (
    <button
      ref={button}
      type={submit ? "submit" : "button"}
      className={`kit-btn kit-btn--${variant}${compact ? " kit-btn--compact" : ""}`}
      data-testid={testId}
      data-dim={dim || undefined}
      aria-label={ariaLabel}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      autoFocus={autoFocus}
      style={busy ? { minWidth: idleWidth } : undefined}
      onClick={onClick && (() => run(onClick))}
    >
      {busy ? <Spinner /> : leading}
      <span>{busy ? busyLabel ?? label : label}</span>
    </button>
  );
}

/** A faint ring with a quarter arc turning on it, in the color of the text beside it. */
export const Spinner = ({ size = 16 }: { size?: number }) => (
  <span className="kit-spinner" aria-hidden="true">
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
      <circle cx="8" cy="8" r="6.5" opacity={0.28} />
      <path d="M8 1.5A6.5 6.5 0 0 1 14.5 8" />
    </svg>
  </span>
);

export function TextButton({ label, testId, onClick }: { label: string; testId?: string; onClick: () => void }) {
  return <button type="button" className="kit-text-btn" data-testid={testId} onClick={onClick}>{label}</button>;
}

export const Bullets = ({ lines }: { lines: (string | undefined)[] }) => (
  <ul className="kit-bullets">{lines.map(line => line && <li key={line}>{line}</li>)}</ul>
);

export const ErrorLine = ({ testId, children }: { testId?: string; children: ReactNode }) => (
  <p className="kit-error" role="alert" data-testid={testId}>{children}</p>
);

/**
 * A dialog; on a phone, a sheet. A press beside it does nothing. Escape and `request` ask first while `dirty`, and wait while `busy`.
 */
export function Modal({ id, title, onClose, busy = false, dirty = false, discardTitle = "放弃输入?", footer, children }: {
  id: string;
  title: string;
  onClose: () => void;
  busy?: boolean;
  dirty?: boolean;
  discardTitle?: string;
  footer: (request: () => void) => ReactNode;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [asking, setAsking] = useState(false);
  useModalFocus(panel);
  const request = () => {
    if (busy) return;
    if (dirty && !asking) setAsking(true);
    else onClose();
  };
  const latest = useRef(request);
  latest.current = () => { if (asking) setAsking(false); else request(); };
  useEffect(() => {
    // Before the page behind it, which closes on Escape too.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  useEffect(() => {
    if (!panel.current?.contains(document.activeElement)) panel.current?.focus();
  }, [asking]);
  return createPortal(
    <div className="kit-modal-backdrop">
      <div ref={panel} className="kit-modal" role="dialog" aria-modal="true" aria-label={title} data-testid={id} tabIndex={-1}>
        <div className="kit-modal__face" hidden={asking}>
          <div className="kit-modal__head">
            <h2>{title}</h2>
            <button type="button" className="kit-modal__close" aria-label="关闭" disabled={busy} onClick={request}><Icon name="x" size={16} /></button>
          </div>
          <div className="kit-modal__body">{children}</div>
          <div className="kit-modal__foot">{footer(request)}</div>
        </div>
        {asking && (
          <div className="kit-modal__discard" data-testid="discard-confirm">
            <h2>{discardTitle}</h2>
            <div className="kit-modal__foot">
              <Button testId="discard-keep" label="继续填写" autoFocus onClick={() => setAsking(false)} />
              <Button testId="discard-discard" label="放弃" variant="danger" onClick={onClose} />
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function Field({ id, label, value, onChange, onSubmit, disabled, placeholder, mono, masked, type = "text", autoFocus }: {
  id: string; label: string; value: string; onChange: (value: string) => void; onSubmit: () => void;
  disabled?: boolean; placeholder?: string; mono?: boolean; masked?: boolean; type?: "text" | "email" | "url"; autoFocus?: boolean;
}) {
  return (
    <label className="kit-field">
      <span>{label}</span>
      <input
        data-testid={id} type={masked ? "password" : "text"} inputMode={type} value={value} placeholder={placeholder} disabled={disabled} autoFocus={autoFocus}
        autoComplete={masked ? "off" : undefined} autoCorrect="off" autoCapitalize="none" spellCheck={false} data-mono={mono || undefined}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); onSubmit(); } }}
      />
    </label>
  );
}

/** Six cells over one input, so that a paste and the system's code suggestion fill them all. */
export function CodeBoxes({ id, value, disabled, onChange, onSubmit }: {
  id: string; value: string; disabled?: boolean; onChange: (value: string) => void; onSubmit?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  useEffect(() => { if (!disabled) input.current?.focus(); }, [disabled]);
  return (
    <div className="kit-code" data-disabled={disabled || undefined}>
      {Array.from({ length: 6 }, (_, index) => (
        <span key={index} data-active={(focused && index === Math.min(value.length, 5)) || undefined}>{value[index] ?? ""}</span>
      ))}
      <input
        ref={input} data-testid={id} aria-label="6 位验证码" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={value} disabled={disabled}
        onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); onSubmit?.(); } }}
      />
    </div>
  );
}

export interface MenuEntry { id: string; label: string; danger?: boolean; dim?: boolean; onSelect: () => void }

/** The "…" at the end of a row. */
export function MoreMenu({ label, testId, items }: { label: string; testId?: string; items: MenuEntry[] }) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => {
      const entries = [...root.current!.querySelectorAll<HTMLElement>("[role=menuitem]")];
      const at = entries.indexOf(document.activeElement as HTMLElement);
      if (event.key === "Escape") { setOpen(false); button.current?.focus(); }
      else if (event.key === "ArrowDown") entries[(at + 1) % entries.length]?.focus();
      else if (event.key === "ArrowUp") entries[(at + entries.length - (at < 0 ? 0 : 1)) % entries.length]?.focus();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", onKey, true);
    return () => { window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", onKey, true); };
  }, [open]);
  return (
    <div className="kit-more" ref={root}>
      <button
        ref={button} type="button" className="kit-more__button" aria-haspopup="menu" aria-expanded={open} aria-label={label} data-testid={testId}
        onClick={() => {
          setUp(window.innerHeight - button.current!.getBoundingClientRect().bottom < items.length * 32 + 24);
          setOpen(!open);
        }}
      >
        <Icon name="more" size={18} />
      </button>
      {open && (
        <div className="kit-menu" role="menu" data-up={up || undefined}>
          {items.map(item => (
            <button
              key={item.id} type="button" role="menuitem" data-testid={item.id} data-danger={item.danger || undefined} data-dim={item.dim || undefined}
              onClick={() => { setOpen(false); button.current?.focus(); item.onSelect(); }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Toggle({ label, checked, disabled = false, testId, onChange }: {
  label: string; checked: boolean; disabled?: boolean; testId?: string;
  /** While the promise this returns is open, the thumb shows a spinner. */
  onChange: (checked: boolean) => unknown;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const { pending, run } = usePending(button);
  return (
    <button ref={button} type="button" role="switch" aria-checked={checked} aria-label={label} data-testid={testId} disabled={disabled || pending} aria-busy={pending || undefined}
      className={`bosun-toggle${checked ? " bosun-toggle--on" : ""}`} onClick={() => run(() => onChange(!checked))}>
      <span className="bosun-toggle__thumb">{pending && <Spinner size={12} />}</span>
    </button>
  );
}

/** Says for a moment whether the text was copied. `inline` draws the word alone. */
export function CopyButton({ text, label = "复制", name, inline = false, testId }: {
  text: string; label?: string; name?: string; inline?: boolean; testId?: string;
}) {
  const [result, setResult] = useState<"copied" | "failed">();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    const next = await navigator.clipboard.writeText(text).then(() => "copied" as const, () => "failed" as const);
    setResult(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult(undefined), 1400);
  };
  const said = result === "copied" ? "已复制" : result === "failed" ? "复制失败" : label;
  return (
    <button type="button" data-testid={testId} aria-label={name && !result ? name : said} 
      className={inline ? "kit-copy" : "kit-btn kit-btn--secondary kit-btn--compact"} data-result={result} onClick={() => void copy()}>
      {!inline && <Icon name={result === "copied" ? "check" : "copy"} size={14} />}
      {said}
    </button>
  );
}
