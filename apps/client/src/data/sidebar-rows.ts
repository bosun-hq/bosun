// What the sidebar's rows say, as data (Main.png): the activity dot of a thread, the words of its accessibility label,
// and the machine label of a nested or waiting subtask. Pure and free of UI imports, so the root `bun test` covers it
// (tests/client-scratch/sidebar-machines.test.ts).
import type { SubtaskState, ThreadSummary } from "./types";

export type ThreadActivity = "waiting" | "running" | "new" | null;

/** The dot on a thread's tile. A thread that waits for something is drawn waiting, as 等你处理 lists it (`attention()`
 * keys on `waiting`), also when its badge is not `waiting_approval`, and when an approval of a subtask below it waits (`subtaskWaits`, from
 * data/pending-approvals); the badge alone says running and new result. */
export function threadActivity(t: Pick<ThreadSummary, "badge" | "waiting">, subtaskWaits = false): ThreadActivity {
  // A request of a subtask below the thread (at any depth) reaches the thread's own row, so it is not missed under a collapsed tree.
  if (t.waiting.length > 0 || t.badge === "waiting_approval" || subtaskWaits) return "waiting";
  if (t.badge === "running") return "running";
  if (t.badge === "new_result") return "new";
  return null;
}

export const ACTIVITY_TEXT: Record<NonNullable<ThreadActivity>, string> = { waiting: "等你处理", running: "运行中", new: "新结果" };

/** The accessibility label of a row: the title, what the dot says and the hint on the right, so none of them is visual only. */
export function rowLabel(title: string, activity: ThreadActivity, hint?: string): string {
  return [title, activity && ACTIVITY_TEXT[activity], hint].filter(Boolean).join("，");
}

/** The machine label of a subtask (Main.png: `dev-vm`): only when it runs elsewhere than its parent thread. */
export function subtaskMachineLabel(parentMachineId: string, subtaskMachine: string, label: (id: string) => string): string | undefined {
  return subtaskMachine === parentMachineId ? undefined : label(subtaskMachine);
}

/** The right-hand hint of a nested subtask row: its machine when that is not its parent's, and the words of a state the dot
 * cannot say. A queued subtask has no dot (it is not running), so the row says 排队中; a state this build does not know says so. */
export function subtaskRowDetail(parentMachineId: string, subtask: { machine: string; state: SubtaskState }, label: (id: string) => string): string | undefined {
  const word = subtask.state === "queued" ? "排队中" : subtask.state === "unknown" ? "状态未知" : undefined;
  return [subtaskMachineLabel(parentMachineId, subtask.machine, label), word].filter(Boolean).join(" · ") || undefined;
}

/** The right-hand hint of a waiting subtask in 等你处理: `dev-vm · 批准` when it runs on another machine, `批准` when on its parent's. */
export function waitingSubtaskDetail(parentMachineId: string, subtaskMachine: string, what: string, label: (id: string) => string): string {
  return [subtaskMachineLabel(parentMachineId, subtaskMachine, label), what].filter(Boolean).join(" · ");
}
