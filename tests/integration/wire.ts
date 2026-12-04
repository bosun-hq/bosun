export interface TextFrame {
  readonly from: string;
  readonly to: string;
  readonly text: string;
}

interface Connection {
  receive(text: string, from: string): void;
}

interface QueuedFrame {
  readonly frame: TextFrame;
  readonly sender: Connection;
  readonly receiver: Connection;
}

/** An in-process text transport with explicit delivery and no wall-clock timers. */
export class InProcessWire {
  private readonly connections = new Map<string, Connection>();
  private readonly queued: (QueuedFrame | (() => void))[] = [];
  readonly traffic: TextFrame[] = [];

  constructor(private readonly onDisconnect: (id: string) => void = () => {}) {}

  defer(work: () => void): void {
    this.queued.push(work);
  }

  connect(id: string, receive: Connection["receive"]) {
    if (this.connections.has(id)) throw new Error(`Endpoint already connected: ${id}`);
    const connection: Connection = { receive };
    this.connections.set(id, connection);

    return {
      send: (to: string, text: string): boolean => {
        const receiver = this.connections.get(to);
        if (this.connections.get(id) !== connection || !receiver) return false;
        const frame = { from: id, to, text };
        this.traffic.push(frame);
        this.queued.push({ frame, sender: connection, receiver });
        return true;
      },
      close: () => {
        if (this.connections.get(id) !== connection) return;
        this.connections.delete(id);
        this.onDisconnect(id);
      },
    };
  }

  /** Consume one frame. A rewrite may change the text or drop it by returning null. */
  deliverNext(rewrite: (frame: TextFrame) => string | null = frame => frame.text): boolean {
    const delivery = this.queued.shift();
    if (!delivery) return false;
    if (typeof delivery === "function") {
      delivery();
      return true;
    }
    const { frame, sender, receiver } = delivery;
    if (this.connections.get(frame.from) !== sender || this.connections.get(frame.to) !== receiver) {
      return true;
    }
    const text = rewrite(frame);
    if (text !== null) receiver.receive(text, frame.from);
    return true;
  }
}
