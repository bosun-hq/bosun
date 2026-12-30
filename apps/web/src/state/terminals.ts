import {
  createTerminalTabs,
  isThreadHandedOver,
  type BosunDataSource,
  type Machine,
  type TerminalTabs,
  type ThreadId,
  type ThreadSummary,
} from "@bosun/client-core";

/** The threads whose terminals stay ready to show again. */
const MAX_THREADS = 10;

const isOpen = (tabs: TerminalTabs) => tabs.getSnapshot().tabs.some(({ state }) => state !== "exited" && state !== "closed");

/** A thread without a project, such as one in a scratch folder. By the protocol it never has an interactive terminal. */
export function withoutProject(thread: Pick<ThreadSummary, "location">): boolean {
  return !thread.location.projectId || thread.location.workspaceMode === "scratch";
}

/** Whether where the thread works can have terminals at all: a project folder of a machine that the thread still is on. */
function placed(thread: ThreadSummary): boolean {
  return !withoutProject(thread) && !thread.location.machineRemoved && !isThreadHandedOver(thread);
}

/** Why a thread without a project has no terminal. It only shows what the agent ran. */
export const NO_PROJECT_TERMINAL = "没有项目的会话不能打开交互终端，这里只能查看智能体运行过的命令。需要终端时，请在项目中新建会话。";

/** The terminals of each thread. They outlive the panel that shows them. */
export class Terminals {
  private readonly byThread = new Map<ThreadId, TerminalTabs>();

  constructor(private readonly source: BosunDataSource) {}

  machine(thread: ThreadSummary): Machine | undefined {
    return this.source.machines().find(({ id }) => id === thread.location.machineId);
  }

  /** Whether the thread has a place for terminals, although its machine may not offer them now. */
  offered(thread: ThreadSummary): boolean {
    return Boolean(this.source.terminals) && placed(thread) && this.machine(thread) !== undefined;
  }

  /**
   * The terminals of the thread, made when the machine offers them. A thread that no longer has a place for terminals, such as
   * one that is now without a project, has none, and those it had end. While only the machine is missing for a moment they
   * are kept, to show again when it is back.
   */
  of(thread: ThreadSummary): TerminalTabs | undefined {
    const { id } = thread;
    const known = this.byThread.get(id);
    if (known && !placed(thread)) {
      this.byThread.delete(id);
      // Not while the panel that showed them is drawn.
      queueMicrotask(() => known.dispose());
      return undefined;
    }
    if (known && !this.offered(thread)) return undefined;
    if (known) {
      // The threads used last stay longest.
      this.byThread.delete(id);
      this.byThread.set(id, known);
      return known;
    }
    if (!this.source.terminals || !this.offered(thread) || !this.machine(thread)?.terminalInstance) return undefined;
    const tabs = createTerminalTabs({
      threadId: id,
      transport: this.source.terminals,
      machine: () => this.machine(thread),
      connection: () => this.source.connection(),
    });
    this.byThread.set(id, tabs);
    this.prune(id);
    return tabs;
  }

  dispose(): void {
    for (const tabs of this.byThread.values()) tabs.dispose();
    this.byThread.clear();
  }

  private prune(current: ThreadId): void {
    const idle = [...this.byThread].filter(([id]) => id !== current).sort(([, a], [, b]) => Number(isOpen(a)) - Number(isOpen(b)));
    for (const [id, tabs] of idle.slice(0, Math.max(0, this.byThread.size - MAX_THREADS))) {
      tabs.dispose();
      this.byThread.delete(id);
    }
  }
}
