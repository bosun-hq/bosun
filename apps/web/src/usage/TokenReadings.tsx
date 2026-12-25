import React from "react";
import type { UsageSnapshot } from "@bosun/client-core";
import { RuntimeLogo } from "../components/RuntimeLogo.tsx";
import "../styles/usage.css";

/** Counts that agents report beside the history. They can overlap with it, so they are never added up. */
export function TokenReadings({ readings }: { readings: NonNullable<UsageSnapshot["tokenReadings"]> }) {
  return <>
    {readings.map(({ runtime, blocks }) => (
      <section key={runtime} className="usage-readings" data-testid={`usage-readings:${runtime}`} aria-label={runtime}>
        <div className="usage-limits__head">
          {runtime !== "所有运行时" && <RuntimeLogo runtime={runtime} size={16} />}
          <b>{runtime}</b>
          <span>来源单独上报</span>
        </div>
        {blocks.map(block => (
          <div key={block.title} className="usage-limit">
            <span className="usage-limit__left usage-heading">{block.title}</span>
            <dl className="usage-limit__bars tabular">
              {block.lines.map((line, i) => <div key={i} className="usage-limit__line"><dt>{line.label}</dt><dd>{line.value}</dd></div>)}
            </dl>
          </div>
        ))}
      </section>
    ))}
  </>;
}
