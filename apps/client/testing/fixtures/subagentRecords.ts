// Synthetic Claude subagent records in the order a daemon emits them.
import type { RecordBody } from "@bosun/protocol";
import { timelineItem } from "../../src/data/record-view";
import type { TimelineItem } from "../../src/data/types";

export const FIRST = "itm_demo_child_first";
export const SECOND = "itm_demo_child_second";
export const FIRST_APPROVAL = "itm_demo_approval_first";
export const SECOND_APPROVAL = "itm_demo_approval_second";
export const START = Date.UTC(2026, 0, 1);
const run = "run_demo_parallel";

function spawn(item: string, tool: string, startedAt: number, title: string): RecordBody {
  return {
    item, run, ts: startedAt, kind: "subagent", status: "running",
    native: { provider: "claude", item: tool },
    data: { origin: "native", title, subagentType: "Explore", prompt: "Inspect the sample project.", startedAt, lastActivity: "Reading the fixture" },
  };
}

function approvedSpawn(item: string, tool: string, ts: number, status: "waiting" | "completed"): RecordBody {
  return {
    item, run, ts, kind: "approval_request", status,
    native: { provider: "claude", item: tool },
    data: {
      type: "tool", tool: "Agent", action: { server: "claude", name: "Agent", input: { description: "Review the sample" } },
      request: item, choices: ["accept", "decline"],
      ...(status === "completed" && { resolution: { by: "demo_device", decision: "accept", at: ts } }),
    },
  };
}

function finish(child: RecordBody, duration: number, tokens: number): RecordBody {
  return {
    ...child, ts: child.ts + duration, status: "completed",
    data: { ...child.data, endedAt: child.ts + 130, result: "The fixture is consistent.", usage: { duration_ms: duration, total_tokens: tokens } },
  };
}

const first = spawn(FIRST, "toolu_demo_first", START, "检查签名规则");
const second = spawn(SECOND, "toolu_demo_second", START + 1_711, "检查重试队列");

export const subagentRecords: readonly RecordBody[] = [
  { item: "msg_demo", run, ts: START - 100, kind: "user_message", status: "completed", data: { text: "请用两个子智能体检查示例项目。" } },
  first,
  approvedSpawn(FIRST_APPROVAL, "toolu_demo_first", START + 10, "waiting"),
  approvedSpawn(FIRST_APPROVAL, "toolu_demo_first", START + 120, "completed"),
  second,
  approvedSpawn(SECOND_APPROVAL, "toolu_demo_second", START + 1_721, "waiting"),
  approvedSpawn(SECOND_APPROVAL, "toolu_demo_second", START + 1_900, "completed"),
  finish(first, 3_932, 18_400),
  finish(second, 3_604, 17_300),
  { item: "itm_demo_done", run, ts: START + 5_400, kind: "assistant_message", status: "completed", data: { text: "两个子智能体已完成检查。" } },
];

/** The first occurrence gives an item its place and the last gives it its state. */
export function subagentItems(bodies: readonly RecordBody[] = subagentRecords): TimelineItem[] {
  const last = new Map<string, RecordBody>();
  for (const body of bodies) last.set(body.item, body);
  return [...last.values()].flatMap((body) => timelineItem(body) ?? []);
}
