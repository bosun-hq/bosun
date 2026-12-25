// Terminals and development servers in the desktop app. The app's core signs, sends and verifies the live messages
// (protocol §5.8 and §5.12), and the page has what is in them.
import { isTerminalEnvelopeId, parsePortBody, parseTerminalBody, ProtocolError, type PortBody, type TerminalBody } from "@bosun/protocol";
import { DevelopmentPorts } from "./development-ports.ts";
import { LiveTerminalTransport, type TerminalRouteState, type TerminalTarget } from "./live-terminal.ts";
import { isThreadHandedOver } from "./models/thread-chain.ts";
import type { ConnectionState, Machine, MachineId, ThreadId, ThreadSummary } from "./types.ts";

/** What the host passes on from machines. */
export type DesktopDirectEvent = { id: string; sender: string; body: unknown } | { undelivered: string };

export interface DesktopDirectOptions {
  dispatch(action: Record<string, unknown>): Promise<Record<string, unknown>>;
  connection(): ConnectionState;
  machine(id: MachineId): Machine | undefined;
  thread(id: ThreadId): ThreadSummary | undefined;
}

interface Waiting {
  to: MachineId;
  id: string;
  body: PortBody | TerminalBody;
  admitted?: (() => void) | undefined;
}

export class DesktopDirect {
  private waiting: Waiting[] = [];
  private isSending = false;
  private wasConnected = false;
  /** Read from the state for every message, so each is looked up once per state. */
  private readonly machines = new Map<MachineId, Machine | undefined>();

  readonly ports = new DevelopmentPorts((to, id, body) => this.send({ to, id, body }));
  readonly terminals = new LiveTerminalTransport({
    resolve: ({ threadId, machineId, instance }) => {
      const target = this.target(threadId, instance);
      return target?.machine === machineId && this.route(target) !== "stale" ? target : undefined;
    },
    current: target => this.route(target),
    send: (to, id, body, admitted) => this.send({ to, id, body, admitted }),
    cancel: (_, ids) => { this.waiting = this.waiting.filter(({ id }) => !ids.has(id)); },
    open: async message => {
      const { cmd: { id, from }, body } = message as { cmd: { id: string; from: string }; body: unknown };
      return { id, sender: from, body: parseTerminalBody(body) };
    },
  });

  constructor(private readonly options: DesktopDirectOptions) {}

  receive(events: readonly DesktopDirectEvent[]): void {
    for (const event of events) {
      if ("undelivered" in event) {
        this.undelivered(event.undelivered);
      } else if (isTerminalEnvelopeId(event.id)) {
        void this.terminals.receive({ cmd: { id: event.id, from: event.sender }, body: event.body });
      } else {
        try {
          this.ports.receive({ sender: event.sender, body: parsePortBody(event.body) });
        } catch {
          // Not a message that this version knows.
        }
      }
    }
  }

  /** The page shows a newer state of the app. */
  stateChanged(): void {
    const isConnected = this.options.connection() === "connected";
    if (this.wasConnected && !isConnected) this.disconnected();
    this.wasConnected = isConnected;
    this.machines.clear();
    this.terminals.recheck(true);
  }

  disconnected(): void {
    this.waiting = [];
    this.ports.disconnected();
    this.terminals.disconnect();
  }

  stop(): void {
    this.waiting = [];
    this.ports.disconnected();
    this.terminals.stop();
  }

  /** The machine that a thread's servers run on. */
  serversOf(threadId: ThreadId): { machineId: MachineId; threadId: ThreadId } {
    const machineId = this.options.thread(threadId)?.location.machineId;
    if (!machineId) throw new ProtocolError("unknown_thread", "找不到这个线程");
    return { machineId, threadId };
  }

  private send(message: Waiting): boolean {
    if (this.options.connection() !== "connected") return false;
    this.waiting.push(message);
    if (!this.isSending) void this.sendWaiting();
    return true;
  }

  /** One request after the other, because the messages of a stream have an order. */
  private async sendWaiting(): Promise<void> {
    this.isSending = true;
    // What is written in one go travels together.
    await Promise.resolve();
    while (this.waiting.length > 0) {
      const batch = this.waiting.splice(0, 32);
      let lost: unknown;
      try {
        lost = (await this.options.dispatch({ kind: "sendDirect", messages: batch.map(({ to, id, body }) => ({ to, id, body })) })).undelivered;
      } catch {
        lost = batch.map(({ id }) => id);
      }
      for (const { id, admitted } of batch) {
        if (Array.isArray(lost) && lost.includes(id)) this.undelivered(id);
        else admitted?.();
      }
    }
    this.isSending = false;
  }

  private undelivered(id: string): void {
    this.ports.undelivered(id);
    this.terminals.unavailable(id);
  }

  private machine(id: MachineId): Machine | undefined {
    if (!this.machines.has(id)) this.machines.set(id, this.options.machine(id));
    return this.machines.get(id);
  }

  private target(threadId: ThreadId, instance: string): TerminalTarget | undefined {
    const thread = this.options.thread(threadId);
    const project = thread?.location.projectId;
    if (!thread || !project || thread.location.machineRemoved || isThreadHandedOver(thread)) return undefined;
    // Both ends only compare the epoch with the one that the terminal was opened with, and the host reports none.
    return { thread: threadId, machine: thread.location.machineId, project, epoch: 0, instance };
  }

  private route(terminal: TerminalTarget): TerminalRouteState {
    const target = this.target(terminal.thread, terminal.instance);
    const machine = this.machine(terminal.machine);
    if (!target || target.machine !== terminal.machine || target.project !== terminal.project ||
        !machine || machine.terminalInstance !== terminal.instance || !machine.projects.some(({ id }) => id === terminal.project)) return "stale";
    if (this.options.connection() !== "connected") return { offline: "relay" };
    return machine.online ? "current" : { offline: "presence" };
  }
}
