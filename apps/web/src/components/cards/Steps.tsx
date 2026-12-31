import React from "react";
import type { WorkTaskStatus } from "@bosun/client-core";
import { TaskStatusIcon } from "../TaskStatusIcon.tsx";

type StepState = "pending" | "running" | "done";
const MARK: Record<StepState, WorkTaskStatus> = { pending: "todo", running: "running", done: "done" };

/** The steps of a plan, one line each. What is done is struck out. `active`: the agent works on them now. */
export function Steps({ steps, active = true }: { steps: readonly { text: string; state?: StepState | undefined }[]; active?: boolean }) {
  return (
    <ol className="steps">
      {steps.map(({ text, state = "pending" }, index) => (
        <li key={index} data-state={state}>
          <TaskStatusIcon status={MARK[state === "running" && !active ? "pending" : state]} size={16} />
          <span>{text}</span>
        </li>
      ))}
    </ol>
  );
}
