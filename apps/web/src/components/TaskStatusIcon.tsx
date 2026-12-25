import React from "react";
import { WORK_TASK_STATUS_LABEL, type WorkTaskStatus } from "@bosun/client-core";

/**
 * The round status mark of a task. It moves only while the task is running, and never in a `still` group heading.
 * An `unfinished` task is over without a result, so it gets a dash instead of the check.
 */
export function TaskStatusIcon({ status, size = 18, still = false, unfinished = false }: {
  status: WorkTaskStatus;
  size?: number;
  still?: boolean;
  unfinished?: boolean;
}) {
  const label = unfinished ? "已结束，没有完成" : WORK_TASK_STATUS_LABEL[status];
  return (
    <svg
      className={`bosun-task-icon bosun-task-icon--${status}${still ? " bosun-task-icon--still" : ""}${unfinished ? " bosun-task-icon--unfinished" : ""}`}
      {...(still ? { "aria-hidden": true } : { "data-testid": `task-icon:${status}`, role: "img", "aria-label": label })}
      width={size}
      height={size}
      viewBox="0 0 18 18"
    >
      <circle className="bosun-task-icon__ring" cx="9" cy="9" r="7.5" strokeWidth="1.75" pathLength="98" />
      {/* A circle stroked as wide as its own diameter reads as a pie, so its dash length is the filled share. */}
      {status === "running" && (
        <circle
          className="bosun-task-icon__pie"
          cx="9"
          cy="9"
          r="2.25"
          strokeWidth="4.5"
          pathLength="100"
          transform="rotate(-90 9 9)"
        />
      )}
      {status === "needs_you" && (
        <circle className="bosun-task-icon__dot" cx="9" cy="9" r="1.5" strokeWidth="3" />
      )}
      {unfinished && <path d="M6 9h6" strokeWidth="1.75" strokeLinecap="round" />}
      {!unfinished && (status === "done" || status === "review") && (
        <path
          className="bosun-task-icon__check"
          d="M5.9 9.2l2.1 2.1 4.2-4.4"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          pathLength="100"
        />
      )}
    </svg>
  );
}
