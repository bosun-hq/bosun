import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Folds long content to a few lines, with a button for the rest. */
export function Clamped({ children }: { children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => { if (el.dataset.folded !== undefined || !open) setLong(el.scrollHeight > el.clientHeight + 4); };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open]);
  return (
    <div className="clamped">
      <div ref={box} className="clamped__box" data-folded={open ? undefined : ""} data-long={(long && !open) || undefined}>{children}</div>
      {(long || open) && <button type="button" className="clamped__more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "收起" : "展开全部"}</button>}
    </div>
  );
}
