import React, { useId } from "react";
import { Icon } from "./Icon.tsx";

const STEP = 24;
const TALL = 14;

/** A quiet wave up to the words. The more an agent thinks, the higher it goes, as in the control for the level. */
function Wave({ height }: { height: number }) {
  const id = useId();
  const middle = TALL / 2;
  const half = STEP / 2;
  // The curve of a quarter goes as far as its control points say, times three quarters.
  const swing = height / 0.75;
  const path = `M${-half} ${middle}`
    + Array.from({ length: 4 }, (_, i) => `c4 ${i % 2 ? swing : -swing} 8 ${i % 2 ? swing : -swing} ${half} 0`).join("");
  return (
    <svg className="change-divider__wave" height={TALL} aria-hidden="true">
      <defs>
        <pattern id={id} width={STEP} height={TALL} patternUnits="userSpaceOnUse">
          <path d={path} fill="none" stroke="currentColor" strokeWidth="1.25" />
        </pattern>
      </defs>
      <rect width="100%" height={TALL} fill={`url(#${id})`} />
    </svg>
  );
}

export const CALM = 1.5;

/** A line across the conversation for what changed there: who works on it, how, or where. */
export function ChangeDivider({ children, note, before = CALM, after = CALM, summary, testId, action }: {
  children: React.ReactNode;
  /** The smaller words under it. */
  note?: React.ReactNode;
  /** How high the wave goes on each side. */
  before?: number;
  after?: number;
  /** All of it as one sentence, for a screen reader. */
  summary: string;
  testId: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="change-divider" data-testid={testId}>
      <span className="sr-only">{summary}</span>
      <div className="change-divider__line" aria-hidden="true">
        <Wave height={before} />
        <div className="change-divider__what">{children}</div>
        <Wave height={after} />
      </div>
      {(note || action) && <div className="change-divider__note">{note && <span aria-hidden="true">{note}</span>}{action}</div>}
    </div>
  );
}

export const ChangeArrow = () => <Icon name="arrow-right" size={13} className="change-divider__arrow" />;
