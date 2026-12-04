import type { ProgressState, RunProgress } from "../data/progress";
import type { DataSource } from "../data/source";
import type { ThreadSummary } from "../data/types";
import { machineName } from "../data/machine-name";
import { threadDisplayTitle } from "../data/threadTitle";
import { nestedPendingByRoot } from "../data/pending-approvals";
import { projectActivityCounts, type ActivityCounts } from "./live-activity";

export type ActivityState = "running" | "waiting" | "approval" | "failed" | "completed" | "idle";
type Segment = { id: string; state: ProgressState };
type ActivityRunID = { thread: string; run: string };
type ActivityThread = {
  id: string;
  title: string;
  machine?: string;
  /** The runtime this turn ran on, from the records; left out when none is recorded (never the thread's current one). */
  runtime?: string;
  state: Exclude<ActivityState, "idle">;
  currentStep?: string;
  startedAt: number;
  endedAt?: number;
  updatedAt: number;
  progress: Segment[];
  approvalItem?: string;
};
export type ActivitySnapshot = {
  counts: ActivityCounts & { failed: number; backgroundTasks: number; subagents: number };
  state: ActivityState;
  threads: ActivityThread[];
  overflow: number;
  recentCompletions: ActivityThread[];
  onlineMachines: { id: string; name: string }[];
  lastSync: number;
  activeRuns?: ActivityRunID[];
  terminalRun?: ActivityRunID;
  partial?: boolean;
};

// Match the existing thread URL alphabet. Cap display strings in UTF-8 before handing them to ActivityKit.
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TERMINAL_WINDOW = 4 * 60 * 60_000;
const priority = { approval: 0, failed: 1, running: 2, waiting: 2, completed: 3 };

function display(value: string, limit: number): string {
  const clean = value.replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, " ").trim();
  const bytes = new TextEncoder().encode(clean);
  if (bytes.length <= limit) return clean;
  let end = limit;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end)).trimEnd();
}

function row(summary: ThreadSummary, run: RunProgress, state: ActivityThread["state"], machine?: string): ActivityThread {
  const children = [...(run.background ?? []), ...(run.subagents ?? [])];
  const step = children.filter(item => item.state === "running")
    .sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
  return {
    id: summary.id, title: display(threadDisplayTitle({ title: summary.promptTitled ? undefined : summary.title, id: summary.id }), 80),
    ...(run.runtime && { runtime: display(run.runtime, 24) }),
    ...(machine && { machine }), state, ...(step && { currentStep: display(step.title, 80) }),
    startedAt: run.startedAt, ...(run.endedAt !== undefined && { endedAt: run.endedAt }), updatedAt: summary.updatedAt,
    progress: children.filter(item => ID.test(item.id)).slice(0, 8).map(({ id, state }) => ({ id, state })),
  };
}

export async function readVerifiedActivitySnapshot(
  source: Pick<DataSource, "threads" | "thread" | "machines" | "timeline">,
  now = Date.now(),
  legacyReads = new Set<string>(),
): Promise<ActivitySnapshot> {
  const [index, machines] = await Promise.all([source.threads(), source.machines()]);
  const names = new Map(machines.map(machine => [machine.id, display(machineName(machine), 64)]));
  const rows: ActivityThread[] = [];
  const finished: ActivityThread[] = [];
  const live: RunProgress[] = [];
  let backgroundTasks = 0, subagents = 0;
  const activeRuns: ActivityRunID[] = [];
  let lastTerminal: { progress: RunProgress; thread: string } | undefined;
  let partial = false;
  const seen = new Set<string>();
  const considerTerminal = (summary: ThreadSummary, lastRun: RunProgress | null | undefined) => {
    if (lastRun?.endedAt === undefined || lastRun.endedAt < now - TERMINAL_WINDOW) return;
    if (lastRun.endedAt > (lastTerminal?.progress.endedAt ?? 0)) lastTerminal = { progress: lastRun, thread: summary.id };
    if (lastRun.status === "completed" || lastRun.status === "failed") {
      finished.push(row(summary, lastRun, lastRun.status, names.get(summary.location.machineId)));
    }
  };
  for (const entry of index) {
    if (entry.parentThreadId || entry.writerRevoked || entry.historyUnavailable || entry.archived || !ID.test(entry.id) || seen.has(entry.id)) continue;
    const active = entry.badge === "running" || entry.badge === "waiting_approval";
    if (!active && entry.updatedAt < now - TERMINAL_WINDOW) continue;
    seen.add(entry.id);
    if (!active) {
      if (entry.activityLastRun !== undefined) {
        considerTerminal(entry, entry.activityLastRun);
        continue;
      }
      // Old local headers have no terminal index. Bound the initial timeline reads.
      if (!legacyReads.has(entry.id) && legacyReads.size >= 12) { partial = true; continue; }
      legacyReads.add(entry.id);
    }
    const thread = await source.thread(entry.id);
    const { summary, progress, lastRun } = thread;
    if (summary.id !== entry.id || summary.parentThreadId || summary.writerRevoked || summary.historyUnavailable || summary.archived) continue;
    const machine = names.get(summary.location.machineId);
    if (progress?.runId && thread.run === progress.runId && progress.endedAt === undefined &&
        Number.isSafeInteger(progress.startedAt) && progress.startedAt > 0 &&
        (progress.status === "running" || progress.status === "waiting")) {
      const state = progress.status === "running" ? "running" : progress.waitingFor === "approval" ? "approval" : "waiting";
      const next = row(summary, progress, state, machine);
      if (state === "approval") {
        const records = await source.timeline(entry.id, 32);
        const approval = records.find(({ threadId, item, tentative }) => !tentative && threadId === entry.id &&
          item.kind === "approval" && item.state === "pending" && ID.test(item.id));
        if (approval) next.approvalItem = approval.item.id;
      }
      rows.push(next);
      live.push(progress);
      if (ID.test(progress.runId)) activeRuns.push({ thread: summary.id, run: progress.runId });
      backgroundTasks += progress.background?.length ?? 0;
      subagents += progress.subagents?.length ?? 0;
    } else if (!thread.run) considerTerminal(summary, lastRun);
  }

  finished.sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0) || a.id.localeCompare(b.id));
  const failures = finished.filter(thread => thread.state === "failed");
  const counts = { ...projectActivityCounts(live), failed: failures.length, backgroundTasks, subagents };
  // An approval below a thread (a subtask's, or its child thread's own) waits for the person while the root's own run may still
  // run: each counts once (the task and its verified child are one request), under the root thread whose row opens it.
  for (const { root, entries } of nestedPendingByRoot(index)) {
    if (!ID.test(root.id)) continue;
    counts.waiting += entries.length;
    counts.approvals += entries.length;
    // The item is revealed in the root thread: a deeper subtask's card is not in it.
    const item = entries.find(entry => entry.threadId === root.id && entry.subtaskItemId !== undefined && ID.test(entry.subtaskItemId))?.subtaskItemId;
    const existing = rows.find(candidate => candidate.id === root.id);
    if (existing) {
      existing.state = "approval";
      if (item && !existing.approvalItem) existing.approvalItem = item;
      continue;
    }
    const since = Math.max(1, ...entries.map(entry => entry.since));
    rows.push({ ...row(root, { startedAt: since }, "approval", names.get(root.location.machineId)), ...(item && { approvalItem: item }) });
  }
  rows.push(...failures);
  rows.sort((a, b) => priority[a.state] - priority[b.state] || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const terminalStatus = lastTerminal?.progress.status;
  const finalState = terminalStatus === "completed" || terminalStatus === "failed" ? terminalStatus : "idle";
  const state = counts.approvals ? "approval" : counts.running ? "running" : counts.waiting ? "waiting" : finalState;
  const terminalRun = lastTerminal?.progress.runId;
  let omitted = 0;
  if (state === "completed" && finished[0]?.state === "completed") {
    // Keep the final completed turn available even when there were earlier failures.
    if (rows.length >= 4) { rows[3] = finished[0]; omitted++; }
    else rows.push(finished[0]);
  }
  return {
    counts, state, threads: rows.slice(0, 4), overflow: omitted + Math.max(0, rows.length - 4),
    recentCompletions: finished.filter(thread => thread.state === "completed").slice(0, 3),
    onlineMachines: machines.filter(machine => machine.online && !machine.presenceUnknown && ID.test(machine.id))
      .map(machine => ({ id: machine.id, name: names.get(machine.id)! })),
    lastSync: now, ...(partial && { partial }), ...(activeRuns.length > 0 && { activeRuns }),
    ...(lastTerminal && terminalRun && ID.test(terminalRun) && (state === "completed" || state === "failed") &&
      { terminalRun: { thread: lastTerminal.thread, run: terminalRun } }),
  };
}
