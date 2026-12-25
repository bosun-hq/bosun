import React, { useMemo } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";
import type { Formula } from "./math.ts";

/** KaTeX's own markup for a formula, or null when it cannot be read. */
function typeset({ tex, display }: Formula): string | null {
  try {
    // `trust` stays off, so a formula cannot make a link or load a picture.
    return katex.renderToString(tex, { displayMode: display, throwOnError: true, strict: "ignore", maxExpand: 1000, maxSize: 40 });
  } catch {
    return null;
  }
}

/** A formula. One that cannot be read, or is still being written, shows as its source. */
export const FormulaView = React.memo(function FormulaView({ formula }: { formula: Formula }) {
  const { tex, display, open, raw } = formula;
  const html = useMemo(() => typeset({ tex, display, raw }), [tex, display, raw]);
  const className = display ? "md-math md-math--block" : "md-math";
  if (html !== null) return <span className={className} dangerouslySetInnerHTML={{ __html: html }} />;
  return (
    <span className={`${className} md-math--source`} {...(open ? {} : { title: "这段公式无法排版，显示的是原文" })}>
      {open ? tex : raw}
    </span>
  );
});
