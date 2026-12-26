/**
 * A further connection of this device that only follows threads. A relay takes a limited number of them on one
 * connection, so an account with more threads needs several.
 */
export interface ThreadLaneOptions {
  hello: Record<string, unknown>;
  answer(challenge: Record<string, unknown>): object;
  /** Ready for threads, with the number the relay named for it. */
  opened(limit: unknown): void;
  /** It ended before it was ready. */
  failed(): void;
  /** It was ready and has ended. */
  closed(code: number | undefined): void;
  /** A message about a thread. */
  message(message: Record<string, unknown>, raw: string): void;
}

const CONNECT_TIMEOUT_MS = 10_000;
/** The relay sends the commands and lists of the account to each connection. The first one handles them. */
const THREAD_MESSAGE = /^(rec|frm|page_end|sub_end|error|meta(_\w+)?|thread_\w+)$/;

export class ThreadLane {
  private ready = false;
  private ended = false;
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(private readonly socket: WebSocket, private readonly options: ThreadLaneOptions) {
    this.timer = setTimeout(() => {
      this.end();
      this.socket.close();
    }, CONNECT_TIMEOUT_MS);
    socket.onopen = () => socket.send(JSON.stringify(options.hello));
    socket.onmessage = event => this.receive(String(event.data));
    socket.onclose = event => this.end((event as { code?: number } | undefined)?.code);
    socket.onerror = () => {
      // Handled by onclose.
    };
  }

  get readyState(): number {
    return this.socket.readyState;
  }

  send(text: string): void {
    if (this.ready && this.socket.readyState === WebSocket.OPEN) this.socket.send(text);
  }

  close(): void {
    this.ended = true;
    clearTimeout(this.timer);
    try {
      this.socket.close(1000, "client_closed");
    } catch {
      // A socket that never opened can refuse to close.
    }
  }

  private end(code?: number): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.timer);
    if (this.ready) this.options.closed(code);
    else this.options.failed();
  }

  private receive(raw: string): void {
    if (this.ended) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.t === "challenge") {
      this.socket.send(JSON.stringify(this.options.answer(message)));
    } else if (message.t === "welcome") {
      this.ready = true;
      clearTimeout(this.timer);
      this.options.opened(message.maxSubscriptions);
    } else if (typeof message.thread === "string" && typeof message.t === "string" && THREAD_MESSAGE.test(message.t)) {
      this.options.message(message, raw);
    }
  }
}
