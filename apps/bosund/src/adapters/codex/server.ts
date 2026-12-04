import { codexLaunch } from "./launch.ts";
import type { CodexOptions } from "./index.ts";
import { AppServer, CodexAdapterError, isId, object, type JsonObject, type RequestId, type RpcEvent } from "./rpc.ts";
import { codexShellPath, codexShellPathArgs } from "./shell-path.ts";
import { approvalMethods } from "./approvals.ts";

export interface CodexSession {
  thread?: string;
  fault?: CodexAdapterError;
  onEvent(event: RpcEvent): void;
  onFailure(): void;
  onDisconnect(): void;
  ownsChildRoot?(root: string): boolean;
}

type ChildListener = { receive(event: RpcEvent): boolean; close(): void; hasTurn(): boolean };
type ChildObserver = { root: string; open(): ChildListener | undefined };
type ChildFeed = {
  owner: CodexSession;
  pending: RpcEvent[];
  bytes: number;
  root?: string;
  next?: ChildObserver;
  listener?: ChildListener;
};
const childNotifications = new Set([
  "turn/started", "turn/completed", "item/started", "item/completed",
  "item/agentMessage/delta", "item/fileChange/patchUpdated", "serverRequest/resolved",
]);

type Launch = ReturnType<typeof codexLaunch>;
const servers = new Map<string, SharedCodexServer>();
const pendingShellPaths = new Map<string, Promise<string>>();
const launchEnvKeys = [
  "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
  "CODEX_API_KEY", "CODEX_CA_CERTIFICATE", "CODEX_SQLITE_HOME",
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE",
];

export const sessionFailure = {
  class: "unknown",
  retryable: false,
  message: "Bosun could not process a Codex thread event",
  native: {},
} as const;

export class SharedCodexServer {
  readonly rpc: AppServer;
  readonly ready: Promise<void>;
  private readonly sessions = new Set<CodexSession>();
  private readonly threads = new Map<string, CodexSession>();
  private readonly requests = new Map<RequestId, { session: CodexSession; thread: string }>();
  private readonly children = new Map<string, ChildFeed>();
  private closing?: Promise<void>;

  private constructor(private readonly launch: Launch, readonly shellPath?: string) {
    const argv = shellPath ? [...launch.argv, ...codexShellPathArgs(shellPath)] : launch.argv;
    this.rpc = new AppServer(argv, launch.cwd, launch.env,
      event => this.route(event), () => this.disconnect());
    this.ready = this.rpc.initialize();
    void this.ready.catch(() => {});
  }

  static async acquire(options: CodexOptions, session: CodexSession) {
    const launch = codexLaunch({
      ...options, ...(options.developmentPorts && { developmentThread: options.thread }),
    });
    let shellPath: string | undefined;
    while (true) {
      const existing = servers.get(launch.key);
      if (existing?.closing) {
        await existing.closing;
        continue;
      }
      if (!existing && !options.argv && shellPath === undefined) {
        // Resolve once per app-server launch. Concurrent threads share the probe,
        // and later acquires compare only the base launch settings.
        let pending = pendingShellPaths.get(launch.key);
        if (!pending) {
          pending = codexShellPath(launch.env).finally(() => pendingShellPaths.delete(launch.key));
          pendingShellPaths.set(launch.key, pending);
        }
        shellPath = await pending;
        continue;
      }
      const server = existing ?? new SharedCodexServer(launch, shellPath);
      if (existing && options.developmentPorts && existing.sessions.size) {
        throw new CodexAdapterError("thread_already_open", {
          class: "permission_error", retryable: true, message: "This Bosun development thread already has a Codex process.",
        });
      }
      if (existing && !existing.matches(launch)) {
        throw new CodexAdapterError("codex_launch_conflict", {
          class: "runtime_unavailable", retryable: true,
          message: "This Codex home is already in use with different launch settings. Close its Bosun threads before changing settings.",
        });
      }
      servers.set(launch.key, server);
      server.sessions.add(session);
      return server;
    }
  }

  get hasPeers() {
    return this.sessions.size > 1;
  }

  claim(thread: string, session: CodexSession) {
    const owner = this.threads.get(thread);
    if (owner && owner !== session) {
      throw new CodexAdapterError("thread_already_open", {
        class: "permission_error", retryable: true,
        message: "This Codex thread is already open in Bosun. Close it there, then try again.",
      });
    }
    this.dropChild(thread);
    this.threads.set(thread, session);
    session.thread = thread;
  }

  async release(session: CodexSession) {
    this.rejectRequests(session);
    this.clearChildren(session);
    this.sessions.delete(session);
    if (session.thread) this.threads.delete(session.thread);
    if (this.sessions.size === 0) await this.stop();
  }

  clearChildren(owner: CodexSession, unboundOnly = false) {
    for (const [id, child] of this.children) {
      if (child.owner === owner && (!unboundOnly || !child.root || (child.listener && !child.listener.hasTurn()))) {
        this.dropChild(id);
      }
    }
  }

  async observeChild(owner: CodexSession, id: string, root: string, open: ChildObserver["open"]) {
    const parent = owner.thread;
    if (!parent || owner.fault || this.threads.get(parent) !== owner || this.threads.has(id)) return;
    if (!this.children.has(id) && this.children.size >= 32) {
      // A confirmed spawn takes precedence over speculative turn notifications.
      const candidate = [...this.children.entries()].find(([, child]) => !child.root);
      if (candidate) this.dropChild(candidate[0]);
    }
    const feed = this.children.get(id) ?? this.newChildFeed(id, owner);
    if (!feed || feed.owner !== owner) return;
    if (feed.root) {
      // The new parent can address a worker before its previous turn has finished.
      if (owner.ownsChildRoot?.(root)) feed.next = { root, open };
      return;
    }
    feed.root = root;
    try {
      const response = await this.rpc.request("thread/read", { threadId: id, includeTurns: false }, undefined, false);
      const thread = object(response.thread);
      if (thread?.id !== id || thread?.parentThreadId !== parent ||
          this.children.get(id) !== feed || this.threads.get(parent) !== owner || owner.fault) return;
      const listener = open();
      if (!listener) return;
      feed.listener = listener;
      while (feed.pending.length) {
        const event = feed.pending.shift()!;
        // A completion can hand off the feed before the buffered tail is delivered.
        if (event.id === undefined || this.ownsRequest(event.id, owner, id)) this.childEvent(id, event);
      }
    } catch {
      // Child history is optional. A failed read or projection cannot fail the parent turn.
      if (this.children.get(id) === feed) this.dropChild(id);
    } finally {
      if (!feed.listener && this.children.get(id) === feed) this.dropChild(id);
    }
  }

  private newChildFeed(id: string, owner: CodexSession) {
    if (this.children.size >= 32) return;
    const feed: ChildFeed = { owner, pending: [], bytes: 0 };
    this.children.set(id, feed);
    return feed;
  }

  private dropChild(id: string, handoff?: RpcEvent) {
    const feed = this.children.get(id);
    this.children.delete(id);
    if (!feed) return;
    const next = handoff && feed.next && feed.owner.ownsChildRoot?.(feed.next.root) ? feed.next : undefined;
    const nextRequests = new Set<RequestId>();
    if (handoff && next) {
      // Requests after the successor's start still need its ownership check and
      // client signature. Requests already delivered to the old turn end here.
      const start = handoff.method === "turn/started" ? handoff : undefined;
      const retiringTurn = start ? undefined : object(handoff.params.turn)?.id;
      const startIndex = start ? -1 : feed.pending.findIndex(event => {
        const turn = object(event.params.turn);
        return event.method === "turn/started" && turn?.rootTurnId === next.root &&
          typeof turn.id === "string" && turn.id.length > 0 && turn.id !== retiringTurn;
      });
      const nextTurn = object((start ?? feed.pending[startIndex])?.params.turn)?.id;
      if (typeof nextTurn === "string" && nextTurn) {
        for (const event of feed.pending.slice(startIndex + 1)) {
          if (event.id !== undefined && event.params.turnId === nextTurn) nextRequests.add(event.id);
        }
      }
    }
    this.rejectRequests(feed.owner, id, nextRequests);
    try {
      feed.listener?.close();
    } catch {
      // Child cleanup must not stop dispatch for other native threads.
    }
    if (next) {
      void this.observeChild(feed.owner, id, next.root, next.open);
      if (!this.children.has(id)) this.rejectRequests(feed.owner, id);
    }
  }

  private deliverChild(id: string, feed: ChildFeed, event: RpcEvent) {
    try {
      if (!feed.owner.fault && !feed.listener?.receive(event)) return;
    } catch {
      // Keep the shared reader and other sessions alive if the child writer is unavailable.
      this.dropChild(id);
      return;
    }
    this.dropChild(id, event);
  }

  private childEvent(id: string, event: RpcEvent) {
    if (event.id === undefined && !childNotifications.has(event.method)) return;
    let feed = this.children.get(id);
    const root = event.method === "turn/started" ? object(event.params.turn)?.rootTurnId : undefined;
    if (typeof root === "string" && feed?.listener && feed.root !== root &&
        feed.next?.root === root && feed.owner.ownsChildRoot?.(root)) {
      this.dropChild(id, event);
      feed = this.children.get(id);
    }
    if (!feed && typeof root === "string") {
      // The child can start before its parent emits the spawn item. Retain only a
      // bounded candidate rooted in a current turn, and never publish it on this evidence alone.
      const owners = [...this.sessions].filter(session => !session.fault && session.ownsChildRoot?.(root));
      if (owners.length === 1) feed = this.newChildFeed(id, owners[0]!);
    }
    if (!feed) return;
    if (feed.listener) {
      this.deliverChild(id, feed, event);
    } else {
      const bytes = JSON.stringify(event).length;
      if (feed.pending.length < 256 && feed.bytes + bytes <= 512 * 1024) {
        feed.pending.push(event);
        feed.bytes += bytes;
      } else if (event.id !== undefined) {
        this.reject(event.id);
      }
    }
  }

  reply(id: RequestId, result: JsonObject) {
    this.rpc.reply(id, result);
    this.requests.delete(id);
  }

  ownsRequest(id: RequestId, session: CodexSession, thread = session.thread): boolean {
    const owner = this.requests.get(id);
    return owner?.session === session && owner.thread === thread;
  }

  reject(id: RequestId) {
    this.rpc.reject(id);
    this.requests.delete(id);
  }

  fail(session: CodexSession) {
    if (!session.fault) {
      session.fault = new CodexAdapterError("runtime_session_failed", sessionFailure);
      this.rejectRequests(session);
      this.clearChildren(session);
      try {
        session.onFailure();
      } catch {
        // Session cleanup must stay outside the shared reader's failure path.
      }
    }
    return session.fault;
  }

  private rejectRequests(session: CodexSession, thread?: string, except?: Set<RequestId>) {
    for (const [id, owner] of this.requests) {
      if (owner.session !== session || (thread !== undefined && owner.thread !== thread) || except?.has(id)) continue;
      this.requests.delete(id);
      try {
        this.rpc.reject(id);
      } catch {
        // The transport may already be closed. Keep releasing this session.
      }
    }
  }

  stop(force = false) {
    return this.closing ??= this.rpc.close(force).finally(() => servers.delete(this.launch.key));
  }

  private matches(launch: Launch) {
    const running = this.launch.env;
    const requested = launch.env;
    // CODEX_HOME already matched after canonicalization. PATH is used for the first launch.
    return Bun.deepEquals(this.launch.argv, launch.argv)
      && launchEnvKeys.every(key => running[key] === requested[key]);
  }

  private route(event: RpcEvent) {
    const thread = typeof event.params.threadId === "string" ? event.params.threadId : undefined;
    const session = thread ? this.threads.get(thread) : undefined;
    const child = thread && !session ? this.children.get(thread) : undefined;
    if (event.id !== undefined) {
      const target = session ?? (child && approvalMethods.has(event.method) ? child.owner : undefined);
      const owner = this.requests.get(event.id);
      if (!thread || !target || target.fault || (owner && (owner.session !== target || owner.thread !== thread))) {
        this.reject(event.id);
        return;
      }
      this.requests.set(event.id, { session: target, thread });
    } else if (event.method === "serverRequest/resolved" && isId(event.params.requestId)
      && this.requests.get(event.params.requestId)?.thread === thread) {
      this.requests.delete(event.params.requestId);
    }

    if (session) {
      this.deliver(session, event);
    } else if (thread) {
      this.childEvent(thread, event);
    } else if (!thread && (event.method === "account/rateLimits/updated" || event.method === "account/updated")) {
      for (const target of this.sessions) this.deliver(target, event);
    } else if (!thread && (event.method === "configWarning" || event.method === "deprecationNotice" || event.method === "warning")) {
      const target = [...this.sessions].find(candidate => !candidate.fault);
      if (target) this.deliver(target, event);
    }
  }

  private deliver(session: CodexSession, event: RpcEvent) {
    if (session.fault) return;
    try {
      session.onEvent(event);
    } catch {
      this.fail(session);
    }
  }

  private disconnect() {
    for (const id of this.children.keys()) this.dropChild(id);
    // Retain the pool entry until the native process exits.
    void this.stop().catch(() => {});
    for (const session of this.sessions) {
      try {
        session.onDisconnect();
      } catch {
        // A failing sink must not prevent other threads from seeing the disconnect.
      }
    }
  }
}
