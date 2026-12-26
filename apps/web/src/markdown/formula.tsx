import React, { useEffect, useMemo, useRef } from "react";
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

/** What can be drawn of a formula that is still being written, the longest first. */
export function unfinishedTex(tex: string): string[] {
  const closed = (part: string) => {
    let depth = 0;
    for (const brace of part.replace(/\\[\s\S]/g, "").match(/[{}]/g) ?? []) depth = Math.max(0, depth + (brace === "{" ? 1 : -1));
    const environments: string[] = [];
    for (const [, kind, name] of part.matchAll(/\\(begin|end)\{([a-zA-Z]+\*?)\}/g)) kind === "begin" ? environments.push(name!) : environments.pop();
    return part + "}".repeat(depth) + environments.reverse().map(name => `\\end{${name}}`).join("");
  };
  const whole = tex.replace(/\\$/, "");
  const shorter = whole.replace(/\\(?:begin|end)?\{?[a-zA-Z]*\*?$/, "").replace(/[\^_]\{?\s*$/, "");
  return [closed(whole), closed(shorter)];
}

/** A formula. One that cannot be read shows as its source, and one that is still being written as far as it can be drawn. */
export const FormulaView = React.memo(function FormulaView({ formula }: { formula: Formula }) {
  const { tex, display, open, raw } = formula;
  const html = useMemo(() => {
    for (const part of open ? unfinishedTex(tex) : [tex]) {
      const drawn = typeset({ tex: part, display, raw });
      if (drawn !== null) return drawn;
    }
    return null;
  }, [tex, display, raw, open]);
  // Until more of it can be drawn, what was drawn before stays.
  const before = useRef<string | null>(null);
  useEffect(() => {
    if (html !== null) before.current = html;
  }, [html]);
  const className = display ? "md-math md-math--block" : "md-math";
  if (html === null && open) return before.current ? <span className={className} dangerouslySetInnerHTML={{ __html: before.current }} /> : null;
  if (html !== null) return <span className={className} dangerouslySetInnerHTML={{ __html: html }} />;
  return (
    <span className={`${className} md-math--source`} title="这段公式无法排版，显示的是原文">
      {raw}
    </span>
  );
});
