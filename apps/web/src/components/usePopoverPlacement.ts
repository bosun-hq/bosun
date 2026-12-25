import { useLayoutEffect, useState, type RefObject } from "react";

/** The distance of a popover to its button and to the edge of the window. */
const GAP = 8;

/** The top and bottom of the area around `element` that nothing clips. */
function visibleRange(element: HTMLElement): { top: number; bottom: number } {
  const range = { top: 0, bottom: window.innerHeight };
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    if (!/hidden|clip/.test(getComputedStyle(parent).overflowY)) continue;
    const rect = parent.getBoundingClientRect();
    if (rect.height === 0) continue;
    range.top = Math.max(range.top, rect.top);
    range.bottom = Math.min(range.bottom, rect.bottom);
  }
  return range;
}

export interface PopoverPlacement {
  below: boolean;
  maxHeight: number | undefined;
}

/** Opens a popover above its button when `height` fits there, else on the side with more room, never past the window or a panel that clips it. */
export function usePopoverPlacement(anchor: RefObject<HTMLElement | null>, open: boolean, height: number): PopoverPlacement {
  const [placement, setPlacement] = useState<PopoverPlacement>({ below: false, maxHeight: undefined });
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      const range = visibleRange(anchor.current!);
      const above = rect.top - range.top - 2 * GAP;
      const under = range.bottom - rect.bottom - 2 * GAP;
      const below = above < height && under > above;
      setPlacement({ below, maxHeight: Math.max(0, below ? under : above) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor, open, height]);
  return placement;
}
