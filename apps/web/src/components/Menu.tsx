import { useCallback, useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon.tsx";
import { Spinner } from "./kit.tsx";
import "../styles/kit.css";

/** The menus that pages share: under a "…" button, under any other button, and at the pointer. */

export interface MenuEntry {
  id: string;
  label: string;
  /** A file name in `assets/icons`. */
  icon?: string;
  /** A shortcut, at the end of the row. */
  hint?: string;
  /** Words at the end of the row in a sheet. */
  detail?: string;
  /** A second line under the label. */
  note?: string;
  danger?: boolean;
  /** Looks unavailable but can be pressed, for an entry that says why. */
  dim?: boolean;
  disabled?: boolean;
  /** Entries that open under this one. */
  items?: readonly MenuEntry[];
  /** While the promise this returns is open, the row waits and the menu stays. When it rejects, the menu says so. */
  onSelect?: () => unknown;
}

/** Empty values are left out, and a rule is drawn only between entries. */
export type MenuItems = readonly (MenuEntry | "rule" | null | false | "" | undefined)[];

export type MenuAnchor = RefObject<HTMLElement | null> | { x: number; y: number };

const GAP = 4;
const EDGE = 8;
const LEAVE_MS = 130;

export const tidyMenu = (items: MenuItems): (MenuEntry | "rule")[] => {
  const kept: (MenuEntry | "rule")[] = [];
  for (const item of items) {
    if (!item || (item === "rule" && (kept.length === 0 || kept.at(-1) === "rule"))) continue;
    kept.push(item);
  }
  if (kept.at(-1) === "rule") kept.pop();
  return kept;
};

/** Lets through only presses that began inside. A finger that opens a menu by a long press lifts over it. */
export function useOwnPresses() {
  const began = useRef(false);
  return {
    onPointerDownCapture: () => { began.current = true; },
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      // A press of the keyboard has no pointer, and counts as 0.
      if (began.current || event.detail === 0) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

const failure = (error: unknown) => (error instanceof Error && error.message ? error.message : "没有成功，请重试。");

/**
 * Moves the focus and keeps the text that is selected. WebKit drops the selection when something outside it takes the focus.
 * Returns what puts the selection back if it goes away after that.
 */
function focusBeside(element: HTMLElement | null | undefined): () => void {
  const selection = document.getSelection();
  const ranges = selection && !selection.isCollapsed ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange()) : [];
  element?.focus({ preventScroll: true });
  const keep = () => { if (selection?.isCollapsed) for (const range of ranges) selection.addRange(range); };
  keep();
  return keep;
}

/** An open menu. The page draws it while it is open, and stops when `onClose` is called. */
export function Menu({ label, items, anchor, align = "end", width, testId, pressing = false, onClose }: {
  label: string;
  items: MenuItems;
  anchor: MenuAnchor;
  align?: "start" | "end";
  width?: number | undefined;
  testId?: string | undefined;
  /** The mouse button that opened it is still down. */
  pressing?: boolean;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const glide = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; maxHeight: number; up: boolean; origin: string }>();
  const [closing, setClosing] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [came] = useState(() => document.activeElement as HTMLElement | null);
  const button = "current" in anchor ? anchor : undefined;
  const own = useOwnPresses();
  const latest = useRef(onClose);
  latest.current = onClose;

  const close = useCallback((refocus: boolean) => {
    setClosing(true);
    if (refocus) (button?.current ?? came)?.focus({ preventScroll: true });
  }, [button, came]);
  useEffect(() => {
    if (!closing) return;
    const timer = setTimeout(() => latest.current(), matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : LEAVE_MS);
    return () => clearTimeout(timer);
  }, [closing]);

  const put = useCallback(() => {
    const menu = panel.current;
    if (!menu) return;
    const at = button ? button.current?.getBoundingClientRect() : new DOMRect((anchor as { x: number }).x, (anchor as { y: number }).y, 0, 0);
    if (!at) return;
    const gap = button ? GAP : 0;
    // The size without the opening scale.
    const size = { width: menu.offsetWidth, height: menu.scrollHeight + 2 };
    const under = window.innerHeight - at.bottom - gap - EDGE;
    const above = at.top - gap - EDGE;
    const up = under < size.height && above > under;
    const maxHeight = Math.max(80, up ? above : under);
    const height = Math.min(size.height, maxHeight);
    const start = button ? align === "start" : at.left + size.width + EDGE <= window.innerWidth;
    const left = Math.max(EDGE, Math.min(start ? at.left : at.right - size.width, window.innerWidth - size.width - EDGE));
    setPlace({ left, top: up ? at.top - gap - height : at.bottom + gap, maxHeight, up, origin: `${start ? "left" : "right"} ${up ? "bottom" : "top"}` });
  }, [anchor, button, align]);
  useLayoutEffect(put, [put, expanded, error, items.length]);

  useEffect(() => {
    const keepSelection = focusBeside(panel.current);
    // The press that opened the menu can end over it, and WebKit then drops the selection once more.
    let settle: ReturnType<typeof setTimeout> | undefined;
    const released = () => { settle = setTimeout(keepSelection); };
    if (pressing) window.addEventListener("mouseup", released, { capture: true, once: true });
    const outside = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      // The button's own press closes the menu.
      if (!panel.current?.contains(target) && !button?.current?.contains(target)) {
        window.removeEventListener("mouseup", released, true);
        close(false);
      }
    };
    const onScroll = (event: Event) => {
      if (button && !panel.current?.contains(event.target as Node)) put();
    };
    // A menu at the pointer has nothing to follow, so it goes when the user scrolls (a finger presses outside first). A thread also scrolls by itself while
    // a reply arrives, and that must not take the menu away.
    const onUserScroll = (event: Event) => {
      if (!button && !panel.current?.contains(event.target as Node)) close(false);
    };
    const onKey = (event: KeyboardEvent) => {
      // While the menu fades out, keys go to what comes after it.
      if (panel.current!.hasAttribute("data-closing")) return;
      const rows = [...panel.current!.querySelectorAll<HTMLElement>("[role=menuitem]:not(:disabled)")];
      const at = rows.indexOf(document.activeElement as HTMLElement);
      const go = (index: number) => focusBeside(rows[(index + rows.length) % rows.length]);
      if (event.key === "Escape" || event.key === "Tab") close(true);
      else if (event.key === "ArrowDown") go(at + 1);
      else if (event.key === "ArrowUp") go(at < 0 ? -1 : at - 1);
      else if (event.key === "Home") go(0);
      else if (event.key === "End") go(-1);
      else if (event.key === "ArrowRight" && rows[at]?.getAttribute("aria-expanded") === "false") rows[at]!.click();
      else if (event.key === "ArrowLeft" && rows[at]?.getAttribute("aria-expanded") === "true") rows[at]!.click();
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    const leave = () => close(false);
    window.addEventListener("pointerdown", outside);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("wheel", onUserScroll, { capture: true, passive: true });
    window.addEventListener("resize", leave);
    window.addEventListener("keydown", onKey, true);
    return () => {
      clearTimeout(settle);
      window.removeEventListener("mouseup", released, true);
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("wheel", onUserScroll, true);
      window.removeEventListener("resize", leave);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [button, close, put, pressing]);

  /** One highlight that slides from row to row. */
  const light = (row: HTMLElement | null, danger = false) => {
    const layer = glide.current;
    if (!layer) return;
    if (!row) return void layer.removeAttribute("data-on");
    layer.toggleAttribute("data-moves", layer.hasAttribute("data-on"));
    layer.toggleAttribute("data-danger", danger);
    layer.style.transform = `translateY(${row.offsetTop}px)`;
    layer.style.left = `${row.offsetLeft}px`;
    layer.style.width = `${row.offsetWidth}px`;
    layer.style.height = `${row.offsetHeight}px`;
    layer.setAttribute("data-on", "");
  };

  const choose = (item: MenuEntry) => {
    if (item.items) return setExpanded(expanded === item.id ? undefined : item.id);
    setError(undefined);
    // The focus goes back first, so that a dialog the entry opens can take it.
    (button?.current ?? came)?.focus({ preventScroll: true });
    const result = item.onSelect?.() as Promise<unknown> | undefined;
    if (typeof result?.then !== "function") return close(false);
    setBusy(item.id);
    result.then(() => close(false), (reason: unknown) => { setBusy(undefined); setError(failure(reason)); panel.current?.focus(); });
  };

  const row = (item: MenuEntry): ReactNode => (
    <button
      key={item.id} type="button" role="menuitem" className="kit-menu__item" tabIndex={-1} data-testid={item.id}
      data-danger={item.danger || undefined} data-dim={item.dim || undefined}
      disabled={item.disabled || busy !== undefined} aria-busy={busy === item.id || undefined}
      aria-expanded={item.items ? expanded === item.id : undefined}
      onPointerEnter={event => light(event.currentTarget, item.danger)} onFocus={event => light(event.currentTarget, item.danger)}
      onClick={() => choose(item)}
    >
      {busy === item.id ? <Spinner size={14} /> : item.icon && <Icon name={item.icon} size={14} />}
      <span className="kit-menu__label">{item.label}{item.note && <small>{item.note}</small>}</span>
      {item.hint && <span className="kit-menu__hint">{item.hint}</span>}
      {item.items && <Icon name={expanded === item.id ? "chevron-down" : "chevron-right"} size={14} />}
    </button>
  );

  return createPortal(
    <div
      ref={panel} className="kit-menu" role="menu" aria-label={label} data-testid={testId} tabIndex={-1}
      data-up={place?.up || undefined} data-closing={closing || undefined}
      style={{ width, left: place?.left ?? 0, top: place?.top ?? 0, maxHeight: place?.maxHeight, transformOrigin: place?.origin }}
      onPointerLeave={() => light(null)}
      {...own}
      // The press belongs to the menu, not to the row that it opened from.
      onClick={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}
      onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
    >
      <div ref={glide} className="kit-menu__glide" aria-hidden="true" />
      {tidyMenu(items).map((item, index) => item === "rule"
        ? <div key={`rule-${index}`} className="kit-menu__rule" role="separator" />
        : item.items && expanded === item.id
          ? <div key={item.id} role="none">{row(item)}<div className="kit-menu__sub" role="group" aria-label={item.label}>{item.items.map(row)}</div></div>
          : row(item))}
      {error && <p className="kit-menu__error" role="alert" data-testid={testId && `${testId}-error`}>{error}</p>}
    </div>,
    document.body,
  );
}

/** The "…" at the end of a row, with its menu. */
export function MoreMenu({ label, testId, items, size = 18, className = "kit-more__button", width, onOpenChange }: {
  label: string;
  testId?: string;
  items: MenuItems;
  size?: number;
  className?: string;
  width?: number;
  onOpenChange?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const show = (next: boolean) => { setOpen(next); onOpenChange?.(next); };
  return (
    <>
      <button
        ref={button} type="button" className={className} aria-haspopup="menu" aria-expanded={open} aria-label={label} data-testid={testId}
        onClick={event => { event.stopPropagation(); show(!open); }}
      >
        <Icon name="more" size={size} />
      </button>
      {open && <Menu label={label} items={items} anchor={button} width={width} onClose={() => show(false)} />}
    </>
  );
}

const HOLD_MS = 500;
const HOLD_SLOP = 10;

/** Whether text inside the element is selected. */
const hasSelection = (element: HTMLElement) => {
  const selection = document.getSelection();
  return !!selection && !selection.isCollapsed && element.contains(selection.anchorNode);
};

/**
 * The menu of a right-click, and of a long press on a touch screen. Spread `on` over the row and draw `menu` next to it.
 * `items` is read when the menu opens and while it is open, with what was pressed.
 */
export function useContextMenu({ label, items, width, testId, links, render }: {
  label: string;
  items: (pressed: HTMLElement) => MenuItems;
  width?: number;
  testId?: string;
  /** The menu has entries for a link, so links do not keep the browser's own. */
  links?: boolean;
  /** Draws the menu another way, as in a sheet. */
  render?: ((menu: { items: MenuItems; onClose: () => void }) => ReactNode) | undefined;
}): {
  on: Pick<HTMLAttributes<HTMLElement>, "onContextMenu" | "onPointerDown" | "onPointerMove" | "onPointerUp" | "onPointerCancel" | "onClickCapture">;
  open: boolean;
  menu: ReactNode;
} {
  const [at, setAt] = useState<{ x: number; y: number; pressed: HTMLElement; time: number; pressing: boolean }>();
  const hold = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number }>(undefined);
  const held = useRef(false);
  const drop = () => { clearTimeout(hold.current?.timer); hold.current = undefined; };
  useEffect(() => drop, []);
  const openAt = (x: number, y: number, pressed: HTMLElement, pressing = false) => { drop(); if (tidyMenu(items(pressed)).length > 0) setAt({ x, y, pressed, time: performance.now(), pressing }); };
  const on = {
    onContextMenu: (event: MouseEvent<HTMLElement>) => {
      // A link or a field keeps the browser's own menu.
      const pressed = event.target as HTMLElement;
      if (pressed.closest(links ? "input, textarea, img" : "input, textarea, a[href]")) return;
      // A finger on selected text moves the selection.
      if ((event.nativeEvent as globalThis.PointerEvent).pointerType === "touch" && hasSelection(event.currentTarget)) return;
      event.preventDefault();
      event.stopPropagation();
      // The keyboard's menu key has no pointer.
      const box = event.currentTarget.getBoundingClientRect();
      if (!held.current) openAt(event.clientX || box.left + 16, event.clientY || box.bottom, pressed, event.buttons !== 0);
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      held.current = false;
      drop();
      if (event.pointerType !== "touch") return;
      const { clientX: x, clientY: y, currentTarget: row } = event;
      const pressed = event.target as HTMLElement;
      if (pressed.closest("input, textarea")) return;
      hold.current = {
        x, y,
        timer: setTimeout(() => {
          if (hasSelection(row)) return;
          held.current = true;
          navigator.vibrate?.(10);
          openAt(x, y, pressed);
        }, HOLD_MS),
      };
    },
    onPointerMove: (event: PointerEvent<HTMLElement>) => {
      const start = hold.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > HOLD_SLOP) drop();
    },
    // The press of the finger that lifts comes right after this. A later one is another press.
    onPointerUp: () => { drop(); setTimeout(() => { held.current = false; }, 300); },
    onPointerCancel: drop,
    // The finger that opened the menu must not also press the row.
    onClickCapture: (event: MouseEvent<HTMLElement>) => {
      if (!held.current) return;
      held.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
  const onClose = () => setAt(undefined);
  const menu = at && (render
    ? render({ items: items(at.pressed), onClose })
    : <Menu key={at.time} label={label} items={items(at.pressed)} anchor={at} width={width} testId={testId} pressing={at.pressing} onClose={onClose} />);
  return { on, open: at !== undefined, menu };
}
