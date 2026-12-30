// A run of commands and tools as one line: the sentence that counts them by what they did in first-use order ("读取 3 个文件、
// 运行 2 个命令"), whether the run is live, and how many failed or were cut short. A call that says "running" while its turn is
// over never said how it ended, so it is not shown as running.
import type { ToolCallKind, ToolCallText, ToolStep } from "@bosun/client-core";
import type { ThoughtPart } from "./work.ts";

export type ToolCall = ToolCallText & Pick<ToolStep, "id" | "status" | "duration" | "code" | "exitCode" | "output" | "outputTruncated" | "attachments"> & {
  /** When it began, as far as that is known. */
  startedAt?: number;
  /** The row of the runtime's thinking. */
  thought?: ThoughtPart[];
};

const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

const clauses: Record<ToolCallKind, (count: number) => string> = {
  read: n => `读取 ${n} 个文件`,
  search: n => `搜索 ${n} 次`,
  list: n => `列出 ${n} 个目录`,
  shell: n => `运行 ${n} 个命令`,
  edit: n => `修改 ${n} 个文件`,
  web: n => `访问网络 ${n} 次`,
  mcp: n => `调用 ${n} 个 MCP 工具`,
  agent: n => `委派 ${n} 个任务`,
  todo: n => `更新计划 ${n} 次`,
  step: n => `执行 ${n} 个步骤`,
  other: n => `使用 ${n} 个工具`,
};

/** How many calls of each kind, in the order the kinds first appear (the sentence follows the work, not the counts). */
export function runClauses(calls: readonly Pick<ToolCall, "kind">[]): { kind: ToolCallKind; count: number }[] {
  const counts = new Map<ToolCallKind, number>();
  for (const call of calls) counts.set(call.kind, (counts.get(call.kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => ({ kind, count }));
}

/** A call's state as the row draws it. A call still `running` once its turn is over is `unknown`: the record never settled. */
export type CallState = "running" | "ok" | "failed" | "declined" | "interrupted" | "unknown";

export function callState(call: Pick<ToolCall, "status">, live: boolean, streaming = false): CallState {
  if (streaming) return "running";
  if (call.status === "running") return live ? "running" : "unknown";
  return call.status;
}

/** A command as one line: the first that says something, marked when more follows. */
export function commandLine(code: string): string {
  const lines = code.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const first = clip(lines[0] ?? "", 120);
  return lines.length > 1 && !first.endsWith("…") ? `${first} …` : first;
}

/** One call as the live header names it: "读取 sign.py", "运行 pytest …", "berth.deploy". */
export function callLabel(call: ToolCall): string {
  const text = call.description ?? (call.verb ? `${call.verb} ${call.target ?? ""}` : call.kind === "shell" ? `运行 ${commandLine(call.code ?? "")}` : call.summary);
  return clip(text.replace(/\s+/g, " ").trim(), 60);
}

export type RunHeader = {
  /** The run's line: counts by kind, in present tense while live; a lone settled command is the command itself. */
  sentence: string;
  /** Calls that are not thoughts. */
  count: number;
  failed: number;
  declined: number;
  interrupted: number;
  /** Calls paused waiting on user approval (not actively executing). */
  waiting: number;
  live: boolean;
  /** Every call settled well: a quiet ✓ on the settled header, never while live or when anything failed or never settled. */
  succeeded: boolean;
  /** The newest call, named while the run is live. */
  latest: string | null;
};

/**
 * `live`: this is the run the agent is working in now (the trailing run of a working turn): present tense, its newest call
 * named, no check. `turn`: the run belongs to the current turn, so a call that says "running" may really be running (a
 * background command outliving a prose block); default is `live`. `waiting`: the thread is paused awaiting user approval,
 * so unsettled commands in the run are waiting for approval rather than actively executing. `thinking`: a thought in it still streams.
 */
export function runHeader(calls: readonly ToolCall[], context: { live: boolean; turn?: boolean; waiting?: boolean; thinking?: boolean }): RunHeader {
  const turn = context.turn ?? context.live;
  const work = calls.filter(call => !call.thought);
  const waitingApproval = Boolean(context.waiting) && work.some(call => call.status === "running");
  const states = work.map(call => callState(call, waitingApproval ? false : turn));
  const live = !waitingApproval && (context.live || states.includes("running") || !!context.thinking);
  const failed = states.filter(state => state === "failed").length;
  const declined = states.filter(state => state === "declined").length;
  const interrupted = states.filter(state => state === "interrupted").length;
  const waiting = waitingApproval ? work.filter(call => call.status === "running").length : 0;
  const displayWork = waitingApproval ? work.filter(call => call.status !== "running") : work;
  const only = displayWork.length === 1 ? displayWork[0]! : undefined;
  let sentence = "";
  if (waitingApproval && displayWork.length === 0) {
    const kinds = runClauses(work);
    const sole = kinds.length === 1 ? kinds[0]! : undefined;
    sentence = sole?.kind === "shell" ? `${waiting} 条命令待审批` : `${waiting} 项操作待审批`;
  } else if (only?.kind === "shell" && only.code && !live) sentence = `运行 ${clip(only.code.replace(/\s+/g, " ").trim(), 80)}`;
  else {
    const kinds = runClauses(displayWork);
    // A run of one kind reads as the thing itself (the screenshot's "已运行 7 条命令", "12 个步骤"); a mixed run counts by kind.
    const sole = kinds.length === 1 ? kinds[0]! : undefined;
    if (sole?.kind === "shell") sentence = `${live ? "正在运行" : "已运行"} ${sole.count} 条命令`;
    else if (sole?.kind === "step") sentence = live ? `正在执行 ${sole.count} 个步骤` : `${sole.count} 个步骤`;
    else sentence = kinds.map(({ kind, count }, index) => {
      const clause = clauses[kind](count);
      return live && index === 0 ? `正在${clause}` : clause;
    }).join("、");
  }
  const last = work.at(-1);
  return {
    sentence, count: work.length, failed, declined, interrupted, waiting, live,
    succeeded: !live && !waitingApproval && work.length > 0 && states.every(state => state === "ok"),
    latest: live && last ? callLabel(last) : null,
  };
}

/** "1 个失败、2 个已中断", for the header's marks. */
export function runMarks(header: Pick<RunHeader, "failed" | "declined" | "interrupted"> & { waiting?: number }): string {
  return [
    header.failed ? `${header.failed} 个失败` : "",
    header.declined ? `${header.declined} 个已拒绝` : "",
    header.interrupted ? `${header.interrupted} 个已中断` : "",
    header.waiting ? `${header.waiting} 条待审批` : "",
  ].filter(Boolean).join("、");
}
