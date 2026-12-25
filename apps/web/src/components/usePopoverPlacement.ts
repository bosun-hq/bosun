import { useLayoutEffect, useState, type RefObject } from "react";

/** The distance of a popover to its button and to the edge of the window. */
const GAP = 8;

export interface PopoverPlacement {
  below: boolean;
  maxHeight: number | undefined;
}

/** Opens a popover above its button when `height` fits there, else on the side with more room, never past the window. */
export function usePopoverPlacement(anchor: RefObject<HTMLElement | null>, open: boolean, height: number): PopoverPlacement {
  const [placement, setPlacement] = useState<PopoverPlacement>({ below: false, maxHeight: undefined });
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      const above = rect.top - 2 * GAP;
      const under = window.innerHeight - rect.bottom - 2 * GAP;
      const below = above < height && under > above;
      setPlacement({ below, maxHeight: Math.max(0, below ? under : above) });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor, open, height]);
  return placement;
}
