// A run of tool calls as one line (Orca's work run, in Bosun's words): the sentence that counts the calls by what they did
// in first-use order ("读取 3 个文件、运行 2 个命令"), whether the run is live, and the marks of calls that failed or were cut
// short. Pure and derived from the rows only: a call's state, a duration or an exit code that the record does not carry is
// never made up, and a call that says "running" while its turn is over is not shown as running. Nothing here is logged.
import { BUILTIN_SERVER } from "./tool-labels";
import { stepApp } from "./tool-steps";
import type { TimelineItem, ToolCall, ToolKind } from "./types";

const builtinKinds: Record<string, ToolKind> = {
  Read: "read",
  Edit: "edit", MultiEdit: "edit", Write: "edit", NotebookEdit: "edit",
  Bash: "shell",
  Grep: "search", Glob: "search",
  LS: "list",
  WebFetch: "web", WebSearch: "web",
  Task: "agent", Agent: "agent",
  TodoWrite: "todo",
};

/** What a call does: a built-in tool by its name, any other server's tool as `mcp`. */
export function toolKind(server: string, name: string): ToolKind {
  if (server === BUILTIN_SERVER) return builtinKinds[name] ?? "other";
  if (stepApp(server, name)) return "step";
  return server ? "mcp" : "other";
}

const clip = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;

/** "40ms", "0.4s", "12s", "2m 3s" (the board's); empty when the record carries no duration. */
export function formatDuration(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 100) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

const clauses: Record<ToolKind, (count: number) => string> = {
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
export function runClauses(calls: readonly Pick<ToolCall, "kind">[]): { kind: ToolKind; count: number }[] {
  const counts = new Map<ToolKind, number>();
  for (const call of calls) counts.set(call.kind ?? "other", (counts.get(call.kind ?? "other") ?? 0) + 1);
  return [...counts].map(([kind, count]) => ({ kind, count }));
}

/** A call's state as the row draws it. A call still `running` once its turn is over is `unknown`: the record never settled. */
export type CallState = "running" | "ok" | "failed" | "interrupted" | "unknown";

export function callState(call: Pick<ToolCall, "status">, live: boolean, streaming = false): CallState {
  if (streaming) return "running";
  if (call.status === "running") return live ? "running" : "unknown";
  return call.status;
}

/** One call as the live header names it: "读取 sign.py", "运行 pytest …", "berth.deploy". */
export function callLabel(call: ToolCall): string {
  const text = call.description ?? call.title ?? (call.verb ? `${call.verb} ${call.target ?? ""}` : `${call.summary}${call.code ?? ""}`);
  return clip(text.replace(/\s+/g, " ").trim(), 60);
}

export type RunHeader = {
  /** The run's line: counts by kind, in present tense while live; a lone settled command is the command itself. */
  sentence: string;
  /** Calls that are not thoughts. */
  count: number;
  failed: number;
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
 * so unsettled commands in the run are waiting for approval rather than actively executing. `streaming` is asked only for thoughts.
 */
export function runHeader(calls: readonly ToolCall[], context: { live: boolean; turn?: boolean; waiting?: boolean; streaming?: (id: string) => boolean }): RunHeader {
  const turn = context.turn ?? context.live;
  const work = calls.filter(call => !call.thought);
  const waitingApproval = Boolean(context.waiting) && work.some(call => call.status === "running");
  const states = work.map(call => callState(call, waitingApproval ? false : turn));
  const live = !waitingApproval && (context.live || states.includes("running") || calls.some(call => call.thought && context.streaming?.(call.id)));
  const failed = states.filter(state => state === "failed").length;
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
    sentence, count: work.length, failed, interrupted, waiting, live,
    succeeded: !live && !waitingApproval && work.length > 0 && states.every(state => state === "ok"),
    latest: live && last ? callLabel(last) : null,
  };
}

/** "1 个失败、2 个已中断", for the header's marks. */
export function runMarks(header: Pick<RunHeader, "failed" | "interrupted"> & { waiting?: number }): string {
  return [
    header.failed ? `${header.failed} 个失败` : "",
    header.interrupted ? `${header.interrupted} 个已中断` : "",
    header.waiting ? `${header.waiting} 条待审批` : "",
  ].filter(Boolean).join("、");
}

/** The runs of the current turn: the trailing one is what the agent is working in, any of them may hold a call that really runs. */
export type LiveRuns = {
  trailing: string | null;
  ids: ReadonlySet<string>;
  /** The records of the current turn's file changes (a folded line's members too): a change still "running" there may be. */
  files: ReadonlySet<string>;
};
export const NO_LIVE_RUNS: LiveRuns = { trailing: null, ids: new Set(), files: new Set() };

/**
 * Liveness comes from the turn: while the thread is working, the tool runs after the last message that started a turn are the
 * current turn's (a steering message is part of the turn; prose and file changes do not end it). A run before that message,
 * or any run once the thread is idle, can only be a record that never settled. Rows are read from the end, so the work is
 * the turn's, not the thread's.
 */
export function liveRuns(items: readonly TimelineItem[], working: boolean): LiveRuns {
  if (!working) return NO_LIVE_RUNS;
  const ids = new Set<string>();
  const files = new Set<string>();
  let trailing: string | null = null;
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (((item.kind === "user" || item.kind === "task_result") && !item.steer) || item.kind === "brief") break;
    if (item.kind === "tools" || (item.kind === "worklog" && item.calls)) {
      trailing ??= item.id;
      ids.add(item.id);
    } else if (item.kind === "worklog" && item.files) {
      files.add(item.id);
      for (const member of item.members ?? []) files.add(member);
    }
  }
  return ids.size || files.size ? { trailing, ids, files } : NO_LIVE_RUNS;
}

/** True while the runs are the same, so a memo can keep its value and not wake readers on every frame of a stream. */
export function sameLiveRuns(a: LiveRuns, b: LiveRuns): boolean {
  const same = (x: ReadonlySet<string>, y: ReadonlySet<string>) => x.size === y.size && [...x].every(id => y.has(id));
  return a === b || (a.trailing === b.trailing && same(a.ids, b.ids) && same(a.files, b.files));
}
