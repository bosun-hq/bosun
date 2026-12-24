import React from "react";
import type { UnifiedFileDiff } from "@bosun/client-core";

export function DiffView({ diff }: { diff: UnifiedFileDiff }) {
  return (
    <div className="diff-box" data-testid={`diff:${diff.path}`}>
      <div className="diff-box__head">
        <span className="mono truncate" style={{ color: "var(--title)", fontWeight: 500 }}>
          {diff.path}
        </span>
        <span className="tabular" style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
          <span style={{ color: "var(--diff-add-fg)" }}>+{diff.added}</span>
          <span style={{ color: "var(--diff-del-fg)" }}>-{diff.removed}</span>
        </span>
      </div>
      <div className="diff-scroll">
        {diff.lines.map((line, idx) => {
          if (line.type === "hunk") {
            return (
              <div key={idx} className="diff-line diff-line--hunk">
                {line.text}
              </div>
            );
          }
          const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
          const lineClass =
            line.type === "add"
              ? "diff-line diff-line--add"
              : line.type === "del"
                ? "diff-line diff-line--del"
                : "diff-line";
          return (
            <div key={idx} className={lineClass}>
              <span className="diff-gutter">{line.oldLine ?? ""}</span>
              <span className="diff-gutter">{line.newLine ?? ""}</span>
              <span className="diff-code">
                {prefix}
                {line.text}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
