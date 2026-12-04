import { sha256 } from "@bosun/crypto";
import { b64u } from "@bosun/protocol";
import { timelineItem } from "../src/data/record-view";
import type { TimelineItem } from "../src/data/types";

export function wirePlanItem(subagent?: string) {
  const markdown = "# Verified rollout\n\nRetain the old image through acceptance.\n\n- Check the final event.";
  const plan = timelineItem({
    item: "rel-pr1", kind: "plan_review", status: "waiting", ts: 1,
    data: {
      markdown, request: "pln_fixture", bind: "fixture_binding", currentMode: "approval_required",
      modes: ["read_only", "approval_required", "auto_edit"], ...(subagent && { subagent }),
      planHash: b64u(sha256(new TextEncoder().encode(markdown))),
    },
  }, { writer: "mac-mini", runtime: "Claude Code" });
  if (plan?.kind !== "plan_review") throw new Error("The wire plan did not project");
  return plan;
}

export function wirePlan(thread: string, items: TimelineItem[]): TimelineItem[] {
  if (thread !== "t-release") return items;
  const plan = wirePlanItem();
  return items.map(item => item.id === plan.id ? plan : item);
}
