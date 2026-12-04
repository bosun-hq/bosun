// The thread list's sections (Mobile-Home), as a pure function of the threads and the clock. Nothing here reads
// message content: a row's text is built from counts and names the summary already holds.
import { isImported } from "../../data/t3";
import { topLevelThreads } from "../../data/thread-tree";
import type { Machine, ThreadSummary } from "../../data/types";
import { waitingLabel } from "../../store";
import { threadCounts } from "../Sidebar";

const DAY = 24 * 60 * 60 * 1000;

export type ThreadFilter = { machineId: string | null; project: string | null; query: string };
export const noFilter: ThreadFilter = { machineId: null, project: null, query: "" };

export type ThreadSections = {
  /** Waiting for you, then new results and recent threads: the unlabelled top group of the board. */
  recent: ThreadSummary[];
  running: ThreadSummary[];
  ended: ThreadSummary[];
};

/** The rows of the list: not archived, not a Codex worker's thread (the parent's card shows those), matching the filter. A subtask's thread is its parent's row (its dot, its pill, the 子任务
 * tab) and is listed on its own only when its parent is not in this list (archived, filtered out, not loaded) or does not
 * verifiably point at it (data/thread-tree). */
export function filterThreads(threads: readonly ThreadSummary[], filter: ThreadFilter, machineName: (id: string) => string): ThreadSummary[] {
  const q = filter.query.trim().toLowerCase();
  return topLevelThreads(threads.filter((t) => !t.archived && !t.relationshipHeader?.codexChild
    && (!filter.machineId || t.location.machineId === filter.machineId)
    && (!filter.project || t.location.project === filter.project)
    && (!q || [t.title, t.location.project, machineName(t.location.machineId)].some((text) => text.toLowerCase().includes(q)))));
}

export function threadSections(threads: readonly ThreadSummary[], now: number): ThreadSections {
  const byTime = [...threads].sort((a, b) => b.updatedAt - a.updatedAt);
  const waiting = (t: ThreadSummary) => t.badge === "waiting_approval" || t.waiting.length > 0 ||
    t.subtasks.some((s) => s.state === "waiting_approval" || s.state === "waiting_input" || s.state === "pending_policy");
  const running = byTime.filter((t) => !waiting(t) && t.badge === "running");
  const rest = byTime.filter((t) => !waiting(t) && t.badge !== "running");
  const recent = [
    ...byTime.filter(waiting),
    ...rest.filter((t) => t.badge === "new_result" || now - t.updatedAt < DAY),
  ];
  const ended = rest.filter((t) => t.badge !== "new_result" && now - t.updatedAt >= DAY);
  return { recent, running, ended };
}

/** The pill of a row waiting for you: "等你批准", "等你回答", "等你允许", "等你确认计划", "等你填写密钥". */
export function waitingBadge(t: ThreadSummary): string | null {
  const kind = t.waiting[0];
  if (kind) return `等你${waitingLabel[kind]}`;
  if (t.badge === "waiting_approval" || t.subtasks.some((s) => s.state === "waiting_approval")) return "等你批准";
  if (t.subtasks.some((s) => s.state === "waiting_input")) return "等你回答";
  if (t.subtasks.some((s) => s.state === "pending_policy")) return "等你允许";
  return null;
}

/** The second line of a waiting row: how many things wait, never what they say. */
export function waitingDetail(t: ThreadSummary): string {
  const base = threadCounts(t);
  if (base) return base;
  const pending = t.subtasks.filter((s) => s.state === "pending_policy").length;
  return pending ? `${pending} 个接单请求等你允许` : "";
}

/** "2 台机器在线 · MacBook Pro 离线": the header's status line. */
export function machineStatus(machines: readonly Machine[]): { text: string; online: boolean } | null {
  if (machines.length === 0) return null;
  const on = machines.filter((m) => m.online);
  const off = machines.filter((m) => !m.online);
  const parts = [on.length ? `${on.length} 台机器在线` : "", off.length ? `${off.map((m) => m.name).join("、")} 离线` : ""].filter(Boolean);
  return { text: parts.join(" · "), online: on.length > 0 };
}

export { isImported };
