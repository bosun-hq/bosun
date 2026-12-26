import React from "react";
import { formatRelativeTime } from "@bosun/client-core";
import { MarkdownBody } from "./MarkdownBody.tsx";

/** The closing summary of a Thread. It is also what the project's list shows. */
export function ThreadResultCard({ md, ts }: { md: string; ts: number }) {
  return (
    <section className="bosun-thread-result" data-testid="thread-result" aria-label="结论">
      <header>
        <h3>结论</h3>
        <span className="tabular">{formatRelativeTime(ts)}</span>
      </header>
      <MarkdownBody markdown={md} size="card" />
    </section>
  );
}
