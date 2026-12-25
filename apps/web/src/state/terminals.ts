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

/** The terminals of each thread. They outlive the panel that shows them. */
export class Terminals {
  private readonly byThread = new Map<ThreadId, TerminalTabs>();

  constructor(private readonly source: BosunDataSource) {}

  machine(thread: ThreadSummary): Machine | undefined {
    return this.source.machines().find(({ id }) => id === thread.location.machineId);
  }

  /** Whether the thread has a place for terminals, although its machine may not offer them now. */
  offered(thread: ThreadSummary): boolean {
    const { projectId, workspaceMode, machineRemoved } = thread.location;
    return Boolean(this.source.terminals && projectId) && workspaceMode !== "scratch" && !machineRemoved && !isThreadHandedOver(thread) &&
      this.machine(thread) !== undefined;
  }

  of(thread: ThreadSummary): TerminalTabs | undefined {
    const { id } = thread;
    const known = this.byThread.get(id);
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
