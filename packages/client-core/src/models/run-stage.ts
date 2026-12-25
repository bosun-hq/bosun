import type { ThreadSnapshot } from "../types.ts";

export type RunStage = "starting" | "thinking" | "tool" | "replying";

/** What the run that goes on is doing, from what this device has of it. */
export function runStage({ summary, items }: Pick<ThreadSnapshot, "summary" | "items">): RunStage {
  let replying = false;
  for (const item of items.toReversed()) {
    if (item.kind === "user") break;
    if (item.kind === "tool_run" && item.steps.some(step => step.status === "running")) return "tool";
    if (item.kind === "assistant" && item.streaming) replying = true;
  }
  if (replying) return "replying";
  // A model that has not written anything yet is thinking, also when its runtime does not say so.
  return summary.starting ? "starting" : "thinking";
}

export function runStageText(stage: RunStage, runtime: string): string {
  switch (stage) {
    case "starting": return `正在启动 ${runtime}…`;
    case "thinking": return "正在思考…";
    case "tool": return "正在使用工具…";
    case "replying": return "正在回复…";
  }
}
