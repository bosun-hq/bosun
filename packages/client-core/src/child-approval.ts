import { rejectionText } from "./models/daemon-text.ts";
import type { ApprovalItem, BosunDataSource, SubtaskItem } from "./types.ts";

/** Answers what a subtask waits for. The request is in the subtask's own thread. */
export async function answerChildApproval(
  source: Pick<BosunDataSource, "thread" | "approve">,
  task: SubtaskItem,
  decision: "approve_once" | "decline",
): Promise<void> {
  const child = task.childThreadId;
  const item = child
    ? source.thread(child)?.items.find((i): i is ApprovalItem => i.kind === "approval" && i.state === "pending")
    : undefined;
  if (!child || !item) throw new Error(child ? "请打开子任务，在那里批准。" : rejectionText("stale_request"));
  await source.approve(child, item.id, decision);
}
