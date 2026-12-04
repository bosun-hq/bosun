// Turns data events into notification signals (BOS-408): an item that starts waiting for the user,
// a subtask that ends, and usage-limit changes. Only transitions count: an item seen again in the
// state it had says nothing new.
//
// Items are read by shape, not by the client's item union, so the question, plan review and
// secret request cards (#99) notify as soon as a source sends them.
import type { DataEvent, ThreadId } from "../data/types";
import type { NotifyKind, Signal } from "./policy";
import { subtaskTitle } from "../data/subtask-title";
import { targetParts } from "../data/subtask-target";
import { isOpaqueId, UNTITLED_THREAD } from "../data/threadTitle";

/** A thread's usage-limit state changed (Desktop-Usage-Limit; the thread `limit` record of the
 * protocol follow-up). Sources emit it next to their `DataEvent`s. */
export type LimitEvent = {
  type: "limit";
  threadId: ThreadId;
  state: "paused" | "resumed" | "stopped";
  resetAt?: string;
};

export type NotifyInput = DataEvent | LimitEvent;

/** How a notification names what it is about. The store supplies them (the names its screens show); the tracker never prints an id
 * it was not given a name for. */
export type SignalNames = {
  titleOf: (threadId: ThreadId) => string | undefined;
  /** A machine by its id: its name, else 另一台机器. */
  machine: (machineId: string) => string;
  /** The place of a subtask's target by name (a project's name, never its `prj_…` id or an absolute path). */
  place: (item: { target: string; machineId?: string }) => string;
};

type Loose = { kind: string; id: string; state?: string; [field: string]: unknown };

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** The name a subtask notification carries: a name, never a task id, and never the placeholder (the plain 子任务 words then). */
const subtaskSubject = (item: Loose) => {
  const name = subtaskTitle({ title: item.title, task: item.task, attempt: item.attempt });
  return name === UNTITLED_THREAD ? undefined : name;
};

/** A line of " · "-joined facts with its ids named or dropped: a machine id becomes the machine's name, any other id (a project,
 * a thread, an account) goes. Text that is not an id stays as the source wrote it. */
const readable = (names: SignalNames, text: string | undefined) => {
  const parts = (text ?? "").split(" · ").map(part => part.trim()).flatMap(part =>
    !isOpaqueId(part) ? [part] : part.startsWith("dev_") ? [names.machine(part)] : []);
  return parts.filter(Boolean).join(" · ") || undefined;
};

/** What a subtask's target line says, by name: the machine, the runtime and the project (the same three the card's header shows). */
function subtaskTarget(names: SignalNames, item: Loose): string | undefined {
  const target = str(item.target);
  if (!target) return undefined;
  const machineId = str(item.machineId);
  const { machine, runtime } = targetParts(target);
  const where = machineId ? names.machine(machineId) : readable(names, machine);
  return [where, runtime, names.place({ target, ...(machineId && { machineId }) })].filter(Boolean).join(" · ") || undefined;
}

/** The signal an item in `state` gives, if any. */
function classify(item: Loose, names: SignalNames): { kind: NotifyKind; subject?: string } | null {
  const pair = (a: unknown, b: unknown) => readable(names, [str(a), str(b)].filter(Boolean).join(" · "));
  switch (item.kind) {
    case "approval":
      return item.state === "pending" ? { kind: "approval", subject: readable(names, str(item.who)) } : null;
    case "plan_review":
      return item.state === "waiting" ? { kind: "approval", subject: pair(item.machine, item.runtime) } : null;
    case "question":
      return item.state === "waiting" ? { kind: "question", subject: pair(item.machine, item.runtime) } : null;
    case "secret":
      return item.state === "waiting" ? { kind: "secret", subject: pair(item.machine, item.runtime) } : null;
    case "subtask":
      switch (item.state) {
        case "waiting_approval":
          return { kind: "approval", subject: subtaskTarget(names, item) };
        case "waiting_input":
          return { kind: "question", subject: subtaskTarget(names, item) };
        case "done":
          return { kind: "subtask_done", subject: subtaskSubject(item) };
        case "failed":
          return { kind: "subtask_failed", subject: subtaskSubject(item) };
        default:
          return null;
      }
    default:
      return null;
  }
}

/** Only the kind of an item is asked for, which prints nothing. */
const NO_NAMES: SignalNames = { titleOf: () => undefined, machine: () => "", place: () => "" };

export function itemNotificationKind(item: unknown): NotifyKind | undefined {
  return classify(item as Loose, NO_NAMES)?.kind;
}

const LIMIT_KIND: Record<LimitEvent["state"], NotifyKind> = {
  paused: "limit_paused",
  resumed: "auto_resumed",
  stopped: "auto_resume_stopped",
};

export class SignalTracker {
  /** Last state seen per `thread/item`. */
  private states = new Map<string, string | undefined>();
  private readonly deleted = new Set<ThreadId>();

  constructor(private readonly names: SignalNames) {}

  retireThread(thread: ThreadId): void {
    this.deleted.add(thread);
    for (const key of this.states.keys()) if (key.startsWith(`${thread}/`)) this.states.delete(key);
  }

  take(e: NotifyInput): Signal[] {
    if ("threadId" in e && this.deleted.has(e.threadId)) return [];
    if (e.type === "limit") {
      return [{ kind: LIMIT_KIND[e.state], threadId: e.threadId, title: this.names.titleOf(e.threadId), ...(e.resetAt ? { resetAt: e.resetAt } : {}) }];
    }
    if (e.type !== "item") return [];
    const item = e.item as unknown as Loose;
    const key = `${e.threadId}/${item.id}`;
    const had = this.states.has(key);
    const before = this.states.get(key);
    this.states.set(key, item.state);
    if (had && before === item.state) return [];
    const c = classify(item, this.names);
    if (!c) return [];
    return [{ kind: c.kind, threadId: e.threadId, itemId: item.id, title: this.names.titleOf(e.threadId), ...(c.subject ? { subject: c.subject } : {}) }];
  }
}
