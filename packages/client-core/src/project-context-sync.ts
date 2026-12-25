import { CONTEXT_EDITS_MAX_BYTES, editDevice, ProtocolError, type ContextEdit } from "@bosun/protocol";
import { applyContextEdits, diffContext, editId, pendingEdits, type ContextOrigin } from "./models/context-edits.ts";
import { EMPTY_PROJECT_CONTEXT, type ProjectContext } from "./models/project-context.ts";
import type { ThreadChains } from "./models/thread-chain.ts";
import type { Machine, MachineId, ThreadId, ThreadSummary } from "./types.ts";

const RETRY_MS = 30_000;

export interface ProjectContextPort {
  deviceId(): string;
  connected(): boolean;
  chains(): ThreadChains;
  /** The thread itself, without what its chain adds. */
  thread(id: ThreadId): ThreadSummary | undefined;
  machine(id: MachineId): Machine | undefined;
  command(machineId: MachineId, body: { op: string; [k: string]: unknown }, threadId: ThreadId): Promise<unknown>;
  /** Publishes this device's edits as metadata of the main chat. */
  publish(chatId: ThreadId, edits: ContextEdit[] | null): Promise<void>;
}

/**
 * Keeps a project's shared context going while the machine of its main chat is away (§5.18). Edits wait in the main
 * chat's metadata, where every device sees them, and any device hands them over once the machine is back.
 */
export class ProjectContextSync {
  /** Two tabs are one device, but each counts its own edits. */
  private readonly session = crypto.randomUUID().slice(0, 8);
  /** This session's edits, in case another tab published the device's list without them. */
  private readonly mine = new Map<ThreadId, ContextEdit[]>();
  private readonly sent = new Map<ThreadId, { key: string; at: number }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly port: ProjectContextPort, private readonly delayMs = 1_000) {}

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private head(chatId: ThreadId): ThreadSummary | undefined {
    const chains = this.port.chains();
    const id = chains.current(chatId);
    return chains.heads.find(t => t.id === id && t.role === "project");
  }

  private ownEdits(chat: ThreadSummary): ContextEdit[] {
    const published = (this.port.thread(chat.id)?.contextEdits ?? []).filter(e => editDevice(e) === this.port.deviceId());
    return pendingEdits(chat.projectContext ?? EMPTY_PROJECT_CONTEXT, [...published, ...(this.mine.get(chat.id) ?? [])]);
  }

  private pending(chat: ThreadSummary): ContextEdit[] {
    return pendingEdits(chat.projectContext ?? EMPTY_PROJECT_CONTEXT, [...(chat.contextEdits ?? []), ...(this.mine.get(chat.id) ?? [])]);
  }

  async edit(chatId: ThreadId, before: ProjectContext, after: ProjectContext, resolves: readonly string[]): Promise<void> {
    const chat = this.head(chatId);
    if (!chat) throw new ProtocolError("unknown_thread", "未找到对应线程");
    const machine = this.port.machine(chat.location.machineId);
    if (!machine?.supportsContextEdits) throw new ProtocolError("unsupported", "这台机器上的 Bosun 版本还不支持离线修改。");
    const changes = diffContext(before, after);
    if (Object.keys(changes).length === 0 && resolves.length === 0) return;
    const pending = this.pending(chat);
    // Later than every edit this device knows, whatever the clocks say.
    const known = [...pending.map(e => e.at), ...Object.values(chat.projectContext?.settled ?? {})];
    const edit: ContextEdit = {
      dev: `${this.port.deviceId()}/${this.session}`,
      at: Math.max(Date.now(), ...known.map(at => at + 1)),
      ...changes,
      ...(resolves.length > 0 ? { resolves: [...resolves] } : {}),
    };
    const own = [...this.ownEdits(chat), edit];
    if (new TextEncoder().encode(JSON.stringify(own)).length > CONTEXT_EDITS_MAX_BYTES) {
      throw new ProtocolError("too_large", `等待保存的修改太多，请等 ${machine.name} 上线后再改。`);
    }
    this.mine.set(chat.id, [...(this.mine.get(chat.id) ?? []), edit]);
    await this.port.publish(chat.id, own);
    const delivered = this.deliver(chat.id);
    if (machine.online) await delivered;
  }

  /** Hands the waiting edits to the machine, or to its mailbox while it is offline. */
  private async deliver(chatId: ThreadId): Promise<void> {
    const chat = this.head(chatId);
    const machine = chat && this.port.machine(chat.location.machineId);
    if (!chat || !machine?.supportsContextEdits || !this.port.connected()) return;
    const edits: ContextEdit[] = [];
    let size = 0;
    for (const edit of this.pending(chat)) {
      size += new TextEncoder().encode(JSON.stringify(edit)).length;
      // The rest follows once these are saved.
      if (edits.length > 0 && size > CONTEXT_EDITS_MAX_BYTES) break;
      edits.push(edit);
    }
    // While the machine is offline, each device only passes on what it wrote itself.
    const relevant = machine.online ? edits : edits.filter(e => editDevice(e) === this.port.deviceId());
    if (relevant.length === 0) return;
    const key = JSON.stringify([machine.online, chat.id, relevant.map(editId)]);
    const last = this.sent.get(chat.id);
    if (last?.key === key && (!machine.online || Date.now() - last.at < RETRY_MS)) return;
    this.sent.set(chat.id, { key, at: Date.now() });
    try {
      await this.port.command(machine.id, { op: "project_context_edit", thread: chat.id, edits }, chat.id);
    } catch {
      // The edits are kept, and shown as waiting.
      if (machine.online) this.schedule(RETRY_MS);
    }
  }

  /** Call when threads, machines or the connection changed. */
  schedule(delayMs = this.delayMs): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.recover().catch(() => {});
    }, delayMs);
  }

  private async recover(): Promise<void> {
    if (this.closed || !this.port.connected()) return;
    for (const chat of this.port.chains().heads) {
      if (chat.role !== "project" || !(chat.contextEdits?.length || this.mine.has(chat.id))) continue;
      const published = this.port.thread(chat.id)?.contextEdits?.filter(e => editDevice(e) === this.port.deviceId()) ?? [];
      const own = this.ownEdits(chat);
      if (own.some(e => !published.some(p => editId(p) === editId(e)))) await this.port.publish(chat.id, own);
      else if (published.length > 0 && own.length === 0) await this.port.publish(chat.id, null);
      if (own.length === 0) this.mine.delete(chat.id);
      await this.deliver(chat.id);
    }
  }

  /** The newest version this device has, for a machine that cannot ask the main chat's machine for it. */
  copyOf(chat: ThreadSummary): ProjectContext & { from: ContextOrigin; edits: ContextEdit[] } {
    const { conflicts: _, ...context } = chat.projectContext ?? EMPTY_PROJECT_CONTEXT;
    // A main chat that just moved still shows the version of the thread before it.
    const members = this.port.chains().members(chat.id);
    const holder = Math.max(0, members.findLastIndex(id => this.port.thread(id)?.projectContext));
    const rev = this.port.thread(members[holder]!)?.projectContext?.rev ?? 0;
    return {
      ...context,
      from: { chat: members[holder] ?? chat.id, earlier: members.slice(0, holder).slice(-32), rev },
      edits: this.pending(chat),
    };
  }

  /** What to send along with a message, when the Thread's machine may work with something older. */
  forMessage(threadId: ThreadId): { context?: ProjectContext } {
    const thread = this.port.thread(threadId);
    const home = thread?.homeThreadId ?? thread?.parentThreadId;
    const chat = home ? this.head(home) : undefined;
    if (!thread || !chat || chat.location.machineId === thread.location.machineId) return {};
    if (!chat.projectContext && !chat.contextEdits?.length) return {};
    if (!this.port.machine(thread.location.machineId)?.supportsContextEdits) return {};
    const context = this.copyOf(chat);
    const there = thread.projectContext;
    const known = new Set(there?.edits?.map(editId));
    if (there?.from?.chat === context.from.chat && there.from.rev >= context.from.rev && context.edits.every(e => known.has(editId(e)))) {
      return {};
    }
    return { context };
  }
}

/** What the project's Threads work with: the saved version with the edits that still wait. */
export function shownContext(chat: Pick<ThreadSummary, "projectContext" | "contextEdits">): { context: ProjectContext; waiting: number } {
  const saved = chat.projectContext ?? EMPTY_PROJECT_CONTEXT;
  return { context: applyContextEdits(saved, chat.contextEdits), waiting: pendingEdits(saved, chat.contextEdits).length };
}
