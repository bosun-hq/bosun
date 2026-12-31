import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon.tsx";
import { selectedIn, selectionQuote } from "./message-menu.tsx";
import type { OnQuote } from "./Messages.tsx";
import "../styles/quote-selection.css";

interface Box { left: number; top: number; right: number; bottom: number }

const GAP = 8;

/**
 * Where the button goes: over the first selected line, or under the last one when there is no room or `below` asks for
 * it. When neither end is in view it stays at the top of `area`. Null while the selection is scrolled out of `area`.
 */
export function placeQuoteButton(first: Box, last: Box, area: Box, size: { width: number; height: number }, below = false): { left: number; top: number } | null {
  if (last.bottom <= area.top || first.top >= area.bottom) return null;
  const over = first.top - GAP - size.height;
  const under = last.bottom + GAP;
  const overFits = over >= area.top;
  const underFits = under + size.height <= area.bottom;
  const at = (line: Box, top: number) => ({
    left: Math.max(area.left + GAP, Math.min((line.left + line.right - size.width) / 2, area.right - GAP - size.width)),
    top,
  });
  if (underFits && (below || !overFits)) return at(last, under);
  return at(first, overFits ? over : area.top + GAP);
}

/** The first and the last line of the selection. A line can have several boxes, one for each piece of formatted text. */
function selectedLines(): { first: Box; last: Box } | null {
  const selection = document.getSelection();
  if (!selection?.rangeCount) return null;
  const boxes = [...selection.getRangeAt(0).getClientRects()].filter(box => box.width > 0 && box.height > 0);
  if (boxes.length === 0) return null;
  const line = (edge: Box): Box => {
    const middle = (edge.top + edge.bottom) / 2;
    const same = boxes.filter(box => box.top <= middle && box.bottom >= middle && box.height <= (edge.bottom - edge.top) * 2);
    const all = same.length > 0 ? same : [edge];
    return {
      left: Math.min(...all.map(box => box.left)), right: Math.max(...all.map(box => box.right)),
      top: Math.min(...all.map(box => box.top)), bottom: Math.max(...all.map(box => box.bottom)),
    };
  };
  return {
    first: line(boxes.reduce((a, b) => (b.top < a.top ? b : a))),
    last: line(boxes.reduce((a, b) => (b.bottom > a.bottom ? b : a))),
  };
}

/** Offers to quote the text that is selected in one message, right at the selection. */
export function QuoteSelection({ itemId, within, onQuote }: { itemId: string; within: RefObject<HTMLElement | null>; onQuote: OnQuote }) {
  const [text, setText] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // While the mouse still selects, the button would jump along and get in the way.
    let selecting = false;
    const read = () => { if (!selecting) setText(selectedIn(within.current)); };
    const down = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.button !== 0 || event.ctrlKey || button.current?.contains(event.target as Node)) return;
      selecting = true;
      setText("");
    };
    const up = () => {
      if (!selecting) return;
      selecting = false;
      // A press on selected text clears the selection only after this event.
      setTimeout(read);
    };
    document.addEventListener("selectionchange", read);
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    window.addEventListener("blur", up);
    return () => {
      document.removeEventListener("selectionchange", read);
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      window.removeEventListener("blur", up);
    };
  }, [within]);

  useLayoutEffect(() => {
    if (!text) return;
    // A touch screen shows its own menu over the selection.
    const touch = window.matchMedia?.("(hover: none) and (pointer: coarse)").matches ?? false;
    const place = () => {
      const el = button.current;
      const lines = selectedLines();
      if (!el || !lines) return;
      const area = within.current?.closest(".scroll-body")?.getBoundingClientRect() ?? new DOMRect(0, 0, window.innerWidth, window.innerHeight);
      const at = placeQuoteButton(lines.first, lines.last, area, { width: el.offsetWidth, height: el.offsetHeight }, touch);
      el.style.visibility = at ? "" : "hidden";
      if (at) Object.assign(el.style, { left: `${Math.round(at.left)}px`, top: `${Math.round(at.top)}px` });
    };
    place();
    document.addEventListener("selectionchange", place);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("selectionchange", place);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [text, within]);

  if (!text) return null;
  return createPortal(
    <button
      ref={button}
      type="button"
      className="quote-selection"
      data-testid="quote-selection"
      aria-label="引用选中文字"
      // A press would otherwise take the selection away first.
      onMouseDown={event => event.preventDefault()}
      onClick={() => {
        onQuote(selectionQuote(itemId, text));
        document.getSelection()?.removeAllRanges();
        setText("");
      }}
    >
      <Icon name="quote" size={14} />
      引用
    </button>,
    document.body,
  );
}
