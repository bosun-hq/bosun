import { DirectQueueBudget, directRelayOffer, LiveRelayConnection, relayCloseDiagnostic, RELAY_TRANSPORT_VERSION, hasThreadDeleteWelcome, parseThreadDeleted, parseThreadDeletionsPage, type CutoffItem, type ThreadDeleted } from "@bosun/identity";
import { b64u, EMPTY_META_CURSOR, isRelayLoopback, isSnapshotFallback, type DirectLanEndpoint, type MetaStreamCursor } from "@bosun/protocol";
import type { RevokedHistoryStage } from "../data/record-projection";
import type { DataSource } from "../data/source";
import type { ConnectionState, DataEvent } from "../data/types";
import type { ClientIdentityPort, FetchDeviceList } from "../identity";
import { PrivateDirectRoutes, type OpenPrivateSocket } from "./private-direct";
import { relayRetryDelay } from "./relay-backoff";
import { MetaPages, readMetaReceipt, readMetaRejection, type MetaReceipt, type MetaRejection, type VerifiedMetaPage } from "./meta-pages";
import {
  devicePageEnd, isFrame, isId, isObject, isRecord, isSequence, MAX_PAGE, readMessage, RelayIssue, ThreadPages,
  ZERO_HASH, type RelayCursor, type RelayFrame, type RelayIssueCode, type RelayMessage, type RelayRecord,
} from "./relay-pages";

export type { RelayCheckpoint, RelayCursor, RelayFrame, RelayMessage, RelayRecord } from "./relay-pages";

type Awaitable<T> = T | Promise<T>;
type RelayReads = Pick<DataSource, "threads" | "thread" | "subscribe">;

/** Part B owns the verification, persistence and readiness of the signed device list. */
export type RelayIdentity = Pick<ClientIdentityPort,
  "account" | "deviceId" | "signRelayChallenge" | "signLiveRelayChallenge" | "checkpoint" | "pause" | "syncDeviceList" | "applyDeviceEntry" | "rememberRelayRevocation">;

/** Adapt Part C by supplying its verified list and thread keyring to each apply call. */
export interface RelayProjection extends RelayReads {
  /** Verified history includes non-chat streams such as the task inbox. */
  recoveryThreadIds?(): Promise<string[]>;
  cursor(thread: string): Awaitable<RelayCursor>;
  /** Verify an envelope against the signed device list and thread key without committing it. */
  verifyRecord(record: RelayRecord): Awaitable<void>;
  /** Authenticate, apply and return the committed cursor. Reject if the record cannot be applied. */
  applyRecord(record: RelayRecord): Awaitable<RelayCursor>;
  /** Optional batched catch-up apply returning one committed cursor per record in order. */
  applyRecords?(records: readonly RelayRecord[]): Awaitable<RelayCursor[]>;
  applyFrame(frame: RelayFrame): Awaitable<void>;
  applyMeta?(message: RelayMessage & { thread: string }): Awaitable<void>;
  clearFrames(): Awaitable<void>;
  writerRevocation?(thread: string): { cutoff: CutoffItem | undefined } | undefined;
  beginRevokedHistory?(thread: string): Awaitable<RevokedHistoryStage>;
  refreshRevocations?(): Awaitable<void>;
}

export interface RelayConnectionOptions {
  url: string;
  liveRelayUrl?: string;
  /** Development shared token (protocol §11.6). */
  token?: string;
  /** Enable plain ws:// for a loopback development relay. */
  allowInsecureLoopback?: boolean;
  identity: RelayIdentity;
  projection: RelayProjection;
  /** Scheduling hint only. The thread must already have a verified subscription grant. */
  activeThread?: () => string | null;
  /** Mailbox, presence, grants and other relay traffic after identity sync, in wire order.
   * Verify authenticated envelopes at the consumer. Complete without waiting for another relay message.
   */
  onMessage?: (message: RelayMessage) => Awaitable<void>;
  onDirectChange?: (machine?: string) => void;
  isDirectPeer?: (device: string, presenceOnly?: boolean | "inbound") => boolean;
  openPrivateSocket?: OpenPrivateSocket;
  initiallyUnconfirmedPrivatePermission?: () => boolean;
  hasPrivateInventory?: (machine: string) => boolean;
  /** Resolve a matching blob RPC while the ordered projection awaits the download. */
  onTransferReply?: (message: RelayMessage) => boolean;
  /** Revalidate readers after full list sync or an incremental entry, even if verification failed. */
  onDeviceListChange?: () => void;
  /** A thread has completed catch-up or finished committing all received records. */
  onThreadLive?: (thread: string) => void;
  onIssue?: (issue: { code: RelayIssueCode; thread?: string; closeCode?: number; closeReason?: "revoked" }) => void;
  /** Store only the account's recovery requirement, without the record or its metadata. */
  recovery?: { required: boolean; remember: () => Promise<void>; complete?: () => Promise<void> };
  openSocket?: (url: string) => WebSocket;
  /** Called when the local socket closes with 4409 (instance_fenced) so caller can re-probe the new daemonInstanceId before reconnect. */
  onInstanceFenced?: () => Awaitable<void>;
  log?: (line: string) => void;
  minRetryMs?: number;
  maxRetryMs?: number;
  random?: () => number;
  /** Opt in to whole-history catch-up on a development relay with a bounded metadata history. */
  requestMetaHistory?: boolean;
  metaSync?: {
    cursor(thread: string): Awaitable<MetaStreamCursor>;
    apply(thread: string, page: VerifiedMetaPage, epoch: number, live: boolean): Awaitable<void>;
    receipt(thread: string, receipt: MetaReceipt): Awaitable<void>;
    reject(thread: string, rejection: MetaRejection): Awaitable<void>;
    ready(thread: string): Awaitable<void>;
    reset?(thread: string, checkpoint: unknown, epoch: number): Awaitable<void>;
  };
  deletions?: {
    cursor(): Awaitable<number>;
    apply(after: number, next: number, markers: readonly ThreadDeleted[]): Awaitable<void>;
    isDeleted(thread: string): boolean;
  };
  /** Use only with a projection store that preserves snapshot seed ordering. */
  bootstrapSnapshots?: boolean;
  /** Max queued inbound text (UTF-16 code units) while awaiting identity or projection work. */
  maxPendingChars?: number;
}

type DeviceListResult = Awaited<ReturnType<FetchDeviceList>>;
type DeviceFetch = {
  after: number;
  count: number;
  entries: RelayMessage[];
  resolve: (value: DeviceListResult) => void;
  reject: (issue: RelayIssue) => void;
};
type StagedCutoff = {
  cutoff: CutoffItem;
  fromEpoch: number;
  stage: RevokedHistoryStage;
  cursor: RelayCursor;
  pendingChars: number;
};
type CutoffRead = {
  history: StagedCutoff;
  pages: ThreadPages;
  fallback: boolean;
};

type Session = {
  socket: WebSocket;
  phase: "hello" | "auth" | "identity" | "deletions" | "ready";
  threadDelete?: true;
  deletions?: { id: string; after: number; head: number; live: boolean };
  deadline?: ReturnType<typeof setTimeout>;
  deviceFetch?: DeviceFetch;
  subs: Map<string, ThreadPages>;
  catchupBatches: Map<string, { records: RelayRecord[]; chars: number }>;
  cutoffReads: Map<string, CutoffRead>;
  cutoffAttempted: Set<string>;
  drainingForReplay: boolean;
  pendingSnapshotOpeners: number;
  metaPages: Map<string, MetaPages>;
  metaResume?: true;
  metaReject?: true;
  metaCompact?: true;
  push?: true;
  pushFcm?: true;
  metaCatchup?: string;
  deferred: RelayMessage[];
  deferredChars: number;
  pendingChars: number;
  pendingRecords: Map<string, number>;
  readyAt?: number;
  directMode?: "split";
  directIssue?: "relay_upgrade_required" | "relay_origin_mismatch";
  direct?: LiveRelayConnection;
  privateDirect?: PrivateDirectRoutes;
  tokenRequestedAt?: number;
  directPeers?: Map<string, { online: boolean }>;
  relayRoutedPeers?: Set<string>;
  mailboxDrained?: true;
};

const DEFAULT_MAX_PENDING = 32 * 1024 * 1024;
const STAGING_CHUNK_CHARS = 4 * 1024 * 1024;
const MAX_OUTBOUND_BUFFER = 256 * 1024;
const MAX_PENDING_DIRECT = 32;
const MAX_META_PUBLICATIONS_PER_SUBSCRIPTION = 256;
const SYNC_TIMEOUT_MS = 30_000;
const STABLE_SESSION_MS = 30_000;

/**
 * The transport and read/event facet of the live DataSource. Start and stop it with the app session.
 * Follow a thread once its projection context is available. Part D supplies commands and Part E composes the source.
 */
export class RelayConnection implements Pick<DataSource, "connection" | "threads" | "thread" | "subscribe"> {
  private readonly url: string;
  private readonly followed = new Set<string>();
  private readonly cutoffStages = new Map<string, StagedCutoff>();
  private readonly cutoffFallbacks = new Map<string, number>();
  private readonly blockedMeta = new Set<string>();
  private readonly fallbackEpochs = new Map<string, number>();
  private readonly listeners = new Set<(event: DataEvent) => void>();
  private readonly privatePinMismatches = new Map<string, Map<string, number>>();
  private state: ConnectionState = "offline";
  private session: Session | undefined;
  private running = false;
  private foreground = true;
  private reprobingFence = false;
  private retry?: ReturnType<typeof setTimeout>;
  private attempt = 0;
  private chainBreaks = 0;
  private recovery: "none" | "saving" | "required";
  private recoveryCheck: Set<string> | undefined;
  private recoveryCommit: Set<string> | undefined;
  // Serialize projection and identity writes across sockets as well as within one session.
  private work = Promise.resolve();

  constructor(private readonly opts: RelayConnectionOptions) {
    const url = new URL(opts.url);
    if (url.protocol !== "wss:" && !(url.protocol === "ws:" && isRelayLoopback(url.hostname) && opts.allowInsecureLoopback)) {
      throw new TypeError("Relay requires wss:// or an explicitly enabled loopback ws:// URL");
    }
    if (url.pathname === "/") url.pathname = "/ws";
    this.url = url.toString();
    this.recovery = opts.recovery?.required ? "required" : "none";
  }

  connection(): ConnectionState { return this.state; }
  /** Also true while saving or verifying history, when the UI can say connecting or offline. */
  recoveryPending(): boolean {
    return this.recovery !== "none" || this.recoveryCheck !== undefined || this.state === "needs_recovery";
  }
  threadLive(thread: string): boolean {
    const session = this.session;
    return session?.subs.get(thread)?.live === true && !session.drainingForReplay && !session.pendingRecords.has(thread);
  }
  threads(): ReturnType<DataSource["threads"]> { return this.opts.projection.threads(); }
  thread(id: string): ReturnType<DataSource["thread"]> { return this.opts.projection.thread(id); }

  subscribe(listener: (event: DataEvent) => void): () => void {
    const notify = (event: DataEvent) => {
      try { listener(event); } catch { /* A UI listener must not interrupt sync. */ }
    };
    const unsubscribe = this.opts.projection.subscribe(notify);
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); unsubscribe(); };
  }

  start(): void {
    if (this.running || this.recoveryCheck || this.recovery === "saving") return;
    if (this.recovery === "required") {
      this.setState("needs_recovery");
      return;
    }
    this.running = true;
    this.attempt = 0;
    this.chainBreaks = 0;
    if (this.foreground) {
      this.setState("connecting");
      this.connect();
    }
  }

  /** Suspend the socket and its retries. Keep the verified cursors and subscriptions for replay. */
  setForeground(foreground: boolean): void {
    if (foreground === this.foreground) return;
    this.foreground = foreground;
    if (foreground) {
      if (this.running) {
        this.setState("connecting");
        this.connect();
      }
      return;
    }
    if (this.recoveryCheck && !this.recoveryCommit) this.abandonRecoveryCheck();
    clearTimeout(this.retry);
    if (this.session) this.disconnect(this.session, 1000);
    if (this.state !== "needs_recovery") this.setState("offline");
  }

  /** Retry after an operator restores the relay's original writer history. */
  async retryRecovery(): Promise<void> {
    if (!this.foreground || this.state !== "needs_recovery" || this.running ||
        this.recoveryCheck || !this.opts.recovery?.complete) return;
    const pending = new Set<string>();
    this.recoveryCheck = pending;
    this.recovery = "required";
    this.setState("connecting");
    try {
      // Also repairs a previous failure to persist the freeze before opening a socket.
      await this.opts.recovery.remember();
      const ids = await this.opts.projection.recoveryThreadIds?.() ?? (await this.opts.projection.threads()).map(t => t.id);
      for (const id of ids) {
        if ((await this.opts.projection.cursor(id)).seq > 0) pending.add(id);
      }
      if (this.recoveryCheck !== pending) return;
      if (!pending.size) throw new RelayIssue("record_gap");
      for (const id of pending) this.followed.add(id);
      this.running = true;
      this.attempt = 0;
      this.connect();
    } catch (error) {
      if (this.recoveryCheck === pending) {
        this.abandonRecoveryCheck();
        this.report({ code: this.applyIssue(error).code });
      }
    }
  }

  private abandonRecoveryCheck(): void {
    this.recoveryCheck = undefined;
    this.running = false;
    this.setState("needs_recovery");
  }

  private async finishRecoveryCheck(session: Session): Promise<void> {
    const pending = this.recoveryCheck;
    if (!pending || pending.size || session.readyAt === undefined || this.session !== session) return;
    // All anchors were authenticated and every applied page committed before clearing the flag.
    this.recoveryCommit = pending;
    try {
      await this.opts.recovery?.complete?.();
    } catch (error) {
      if (this.recoveryCheck === pending) {
        this.abandonRecoveryCheck();
        this.disconnect(session, 4000);
        this.report({ code: this.applyIssue(error).code });
      }
      return;
    } finally {
      if (this.recoveryCommit === pending) this.recoveryCommit = undefined;
    }
    if (this.recoveryCheck !== pending) return;
    this.recoveryCheck = undefined;
    this.recovery = "none";
    this.chainBreaks = 0;
    clearTimeout(session.deadline);
    if (this.session !== session) {
      if (this.foreground) {
        this.setState("connecting");
        this.connect();
      }
      return;
    }
    // Recovery sockets replay only records. Start a regular subscription once the freeze is durably cleared.
    if (session.threadDelete || (session.metaResume && this.opts.metaSync) || (this.opts.requestMetaHistory && this.opts.projection.applyMeta)) {
      this.disconnect(session, 4000);
      return;
    }
    this.setState("connected");
    if (session.mailboxDrained) session.direct?.start();
  }

  stop(): void {
    this.recoveryCheck = undefined;
    this.running = false;
    clearTimeout(this.retry);
    if (this.session) this.disconnect(this.session, 1000);
    this.setState("offline");
    // Let earlier admitted commands settle before discarding their private rows.
    this.work = this.work.then(async () => {
      for (const [thread, history] of this.cutoffStages) await this.discardCutoff(thread, history);
      this.cutoffFallbacks.clear();
    });
  }

  follow(thread: string): void {
    if (!isId(thread)) throw new TypeError("Invalid thread id");
    if (this.followed.has(thread) || this.opts.deletions?.isDeleted(thread)) return;
    this.followed.add(thread);
    const session = this.session;
    if (session?.phase === "ready") this.enqueue(session, async () => {
      const active = this.opts.activeThread?.();
      if (active && thread !== active && this.followed.has(active) && !session.metaCatchup) {
        await this.subscribeThread(session, active);
      }
      if (this.session === session) await this.subscribeThread(session, thread);
    });
  }

  /** A historical key grant may make a previously unavailable cutoff readable. */
  retryRevokedHistory(thread: string): void {
    const session = this.session;
    if (session?.phase !== "ready" || !this.followed.has(thread) || session.cutoffReads.has(thread) ||
        !this.opts.projection.writerRevocation?.(thread)?.cutoff) return;
    session.cutoffAttempted.delete(thread);
    this.enqueue(session, () => this.subscribeThread(session, thread));
  }

  /** Send one v0 message. False means the caller still owns delivery/retry. */
  retryTransport(): void {
    if (this.session?.push || this.session?.pushFcm) this.disconnect(this.session, 4000);
  }

  supportsThreadDeletion(): boolean {
    const session = this.session;
    return this.state === "connected" && session?.deletions?.live === true && !this.recoveryCheck;
  }

  supportsPush(): boolean {
    return !!this.session?.push && this.state === "connected" && !this.recoveryCheck;
  }

  supportsFcm(): boolean {
    return !!this.session?.pushFcm && this.state === "connected" && !this.recoveryCheck;
  }

  send(message: { v: 0; t: string } & Record<string, unknown>, expiresAt?: number, admitted?: () => void): boolean {
    const session = this.session;
    // The startup replay shares the same barrier as device-list verification.
    if (session?.phase !== "ready") return false;
    if (this.recoveryCheck &&
        (message.t === "cmd" || message.t === "meta" || message.t === "device_direct")) return false;
    if (message.t === "device_direct" && session?.directMode === "split") {
      const text = JSON.stringify(message);
      if (session.privateDirect && isObject(message.cmd) && typeof message.cmd.to === "string" && typeof message.cmd.id === "string") {
        return session.privateDirect.send(message.cmd.to, message.cmd.id, text, expiresAt, admitted);
      }
      return this.sendThroughLiveRelay(session, text, expiresAt, admitted);
    }
    const sent = this.write(session, message);
    if (sent && admitted) queueMicrotask(admitted);
    return sent;
  }

  directAvailable(device: string): boolean {
    const session = this.session;
    if (session?.phase !== "ready" || this.recoveryCheck) return false;
    if (session.directMode !== "split") return true;
    const relay = session.direct?.connected === true && session.directPeers?.get(device)?.online !== false;
    return session.privateDirect?.available(device, relay) ?? relay;
  }

  cancelDirect(machine: string, ids: ReadonlySet<string>): void {
    this.session?.direct?.cancel(ids);
    this.session?.privateDirect?.cancel(machine, ids);
  }

  private sendThroughLiveRelay(session: Session, text: string, expiresAt?: number, admitted?: () => void): boolean {
    if (!session.direct?.send(text, expiresAt, admitted)) return false;
    const message = JSON.parse(text) as RelayMessage;
    if (isObject(message.cmd) && typeof message.cmd.to === "string") session.relayRoutedPeers?.add(message.cmd.to);
    return true;
  }

  privateInventory(machine: string, seq: number, endpoints: readonly DirectLanEndpoint[]): void {
    this.session?.privateDirect?.inventory(machine, seq, endpoints);
  }

  revalidatePrivateRoutes(): void { this.session?.privateDirect?.revalidate(); }

  directIssue(): Session["directIssue"] {
    return this.session?.directIssue;
  }

  metadataSubscription(thread: string): string | undefined {
    const session = this.session;
    const meta = session?.metaPages.get(thread);
    if (!this.recoveryCheck && session?.phase === "ready" && meta?.live && session.subs.get(thread)?.live) return meta.id;
  }

  metadataCompactionSubscription(thread: string): string | undefined {
    return this.session?.metaPages.get(thread)?.compact ? this.metadataSubscription(thread) : undefined;
  }

  /** Replay before sending the same durable proofs on a fresh subscription. */
  refreshMetadataSubscription(thread: string): void {
    const session = this.session;
    if (session && this.metadataCompactionSubscription(thread)) this.disconnect(session, 4000);
  }

  /** Keep the exact bytes in the durable outbox while this subscription awaits an outcome. */
  sendMetadata(thread: string, id: string, proof: { digest: string; text: string; since?: MetaStreamCursor }): boolean {
    const session = this.session;
    const meta = session?.metaPages.get(thread);
    if (!session || !meta || this.metadataSubscription(thread) !== id) return false;
    if (meta.publications.has(proof.digest)) return true;
    // Rotate the subscription before forgetting any exact receipt from this subscription.
    if (meta.publications.size >= MAX_META_PUBLICATIONS_PER_SUBSCRIPTION) {
      this.disconnect(session, 4000);
      return false;
    }
    const text = meta.compact
      ? JSON.stringify({ v: 0, t: "meta_publish", thread, id, since: proof.since ?? EMPTY_META_CURSOR, envelope: proof.text })
      : proof.text;
    if (!this.writeText(session, text)) {
      this.fail(session, new RelayIssue("backpressure", thread));
      return false;
    }
    meta.publications.set(proof.digest, "sent");
    return true;
  }

  private setState(state: ConnectionState): void {
    if (this.state === state) return;
    this.state = state;
    for (const notify of this.listeners) notify({ type: "connection", state });
  }

  private connect(): void {
    if (!this.foreground || !this.running || this.session || this.recoveryCommit) return;
    let socket: WebSocket;
    try {
      socket = this.opts.openSocket ? this.opts.openSocket(this.url) : new WebSocket(this.url);
    } catch {
      this.schedule(1006);
      return;
    }
    const session: Session = {
      socket, phase: "hello", subs: new Map(), catchupBatches: new Map(), metaPages: new Map(), deferred: [], deferredChars: 0, pendingChars: 0, pendingRecords: new Map(),
      cutoffReads: new Map(), cutoffAttempted: new Set(), drainingForReplay: false, pendingSnapshotOpeners: 0,
    };
    this.session = session;
    this.armDeadline(session);
    socket.onopen = () => {
      const { identity, token } = this.opts;
      const auth = token ? { token } : { account: identity.account, mode: "device",
        ...(this.opts.liveRelayUrl && identity.signLiveRelayChallenge && { relayTransportVersion: RELAY_TRANSPORT_VERSION }) };
      this.sendRequired(session, { v: 0, t: "hello", device: identity.deviceId, ...auth });
    };
    socket.onmessage = ({ data }) => {
      if (this.session !== session) return;
      if (typeof data !== "string") {
        this.fail(session, new RelayIssue("invalid_message"));
        return;
      }
      const limit = this.opts.maxPendingChars ?? DEFAULT_MAX_PENDING;
      const chars = data.length;
      if (chars > limit) {
        this.fail(session, new RelayIssue("backpressure"));
        return;
      }
      let message: RelayMessage | undefined;
      let invalidMessage: unknown;
      try { message = readMessage(data); } catch (error) { invalidMessage = error; }
      if (message && session.phase === "ready" && this.opts.onTransferReply?.(message)) return;
      if (session.drainingForReplay) return;
      if (message?.t === "rec" && typeof message.thread === "string" && session.cutoffReads.get(message.thread)?.fallback) return;
      if (session.pendingChars + session.deferredChars + chars > limit) {
        if (session.cutoffReads.size || session.pendingSnapshotOpeners) {
          // Finish the admitted prefix so cutoff staging can keep its cursor and an
          // unavailable snapshot can select its earlier epoch before we reconnect.
          session.drainingForReplay = true;
          this.enqueue(session, () => this.fail(session, new RelayIssue("backpressure")));
        } else this.fail(session, new RelayIssue("backpressure"));
        return;
      }
      const thread = message?.t === "rec" && isId(message.thread) ? message.thread : undefined;
      const snapshotOpener = thread && session.subs.has(thread) && message && isRecord(message) &&
        message.epoch > 0 && message.seq === 1;
      if (snapshotOpener) session.pendingSnapshotOpeners++;
      if (thread) session.pendingRecords.set(thread, (session.pendingRecords.get(thread) ?? 0) + 1);
      session.pendingChars += chars;
      this.enqueue(session, () => {
        if (!message) throw invalidMessage;
        return this.receive(session, message, chars);
      }, () => {
        session.pendingChars -= chars;
        if (snapshotOpener) session.pendingSnapshotOpeners--;
        if (!thread) return;
        const remaining = (session.pendingRecords.get(thread) ?? 1) - 1;
        if (remaining) session.pendingRecords.set(thread, remaining);
        else {
          session.pendingRecords.delete(thread);
          if (this.session === session && this.threadLive(thread)) this.opts.onThreadLive?.(thread);
        }
      });
    };
    socket.onclose = ({ code, reason }) => {
      if (this.session !== session) return;
      if (session.phase === "ready") this.opts.log?.(`account relay disconnected source=socket ${relayCloseDiagnostic(code, reason)}`);
      if (code === 1009) this.report({ code: "invalid_message", closeCode: code });
      if (code === 1013) this.report({ code: "backpressure", closeCode: code });
      if (code === 4401 || code === 4403) {
        this.report({ code: "unauthorized", closeCode: code, ...(code === 4403 && reason === "revoked" && { closeReason: "revoked" as const }) });
      }
      if (code === 4403 && reason === "revoked") {
        void this.opts.identity.rememberRelayRevocation?.().catch(() => this.report({ code: "apply_failed" }));
      }
      if (code === 4409 && this.opts.onInstanceFenced) {
        this.disconnect(session, code, false, true);
        if (!this.reprobingFence && this.running && this.foreground && !this.recoveryCheck) {
          this.reprobingFence = true;
          this.setState("reconnecting");
          void Promise.resolve(this.opts.onInstanceFenced())
            .then(
              () => {
                this.reprobingFence = false;
                if (this.running && this.foreground && !this.session && !this.recoveryCheck) {
                  this.attempt = 0;
                  this.connect();
                }
              },
              () => {
                this.reprobingFence = false;
                if (this.running && this.foreground && !this.session && !this.recoveryCheck) {
                  this.schedule(code);
                }
              },
            );
        }
        return;
      }
      this.disconnect(session, code, false);
    };
  }

  private enqueue(session: Session, run: () => Awaitable<void>, done?: () => void): void {
    this.work = this.work.then(async () => {
      if (this.session === session) await run();
    }).catch((error: unknown) => {
      this.fail(session, this.applyIssue(error));
    }).finally(done);
  }

  private armDeadline(session: Session): void {
    clearTimeout(session.deadline);
    session.deadline = setTimeout(() => this.fail(session, new RelayIssue("sync_timeout")), SYNC_TIMEOUT_MS);
  }

  private write(session: Session, message: RelayMessage): boolean {
    try { return this.writeText(session, JSON.stringify(message)); } catch { return false; }
  }

  private writeText(session: Session, text: string): boolean {
    const { socket } = session;
    if (this.session !== session || socket.readyState !== WebSocket.OPEN) return false;
    try {
      // Permit one large envelope when idle. Never pile it on top of pending writes.
      const buffered = socket.bufferedAmount;
      if (buffered > 0 && buffered + text.length > MAX_OUTBOUND_BUFFER) return false;
      socket.send(text);
    } catch { return false; }
    return true;
  }

  private sendRequired(session: Session, message: RelayMessage): void {
    if (this.session === session && !this.write(session, message)) this.fail(session, new RelayIssue("backpressure"));
  }

  private async receive(session: Session, message: RelayMessage, chars: number): Promise<void> {
    if (session.phase === "hello" || session.phase === "auth") {
      if (message.t === "error" && message.code === "unauthorized") {
        this.fail(session, new RelayIssue("unauthorized"));
        return;
      }
      if (message.t === "challenge" && session.phase === "hello" && !this.opts.token) {
        let response;
        try { response = this.opts.identity.signRelayChallenge(message, this.url); }
        catch { throw new RelayIssue("invalid_message"); }
        session.phase = "auth";
        this.armDeadline(session);
        this.sendRequired(session, response);
        return;
      }
      if ((!this.opts.token && session.phase !== "auth") || message.t !== "welcome" || message.device !== this.opts.identity.deviceId ||
          !Array.isArray(message.online) || !message.online.every(isId)) throw new RelayIssue("invalid_message");
      if (!this.opts.token && message.metaResume === true) {
        session.metaResume = true;
        if (message.metaReject === true) session.metaReject = true;
        if (session.metaReject && message.metaCompact === true && this.opts.metaSync?.reset) session.metaCompact = true;
        if (message.push === true && this.opts.token === undefined) session.push = true;
      }
      if (hasThreadDeleteWelcome(message, this.opts.token === undefined ? "device" : undefined)) session.threadDelete = true;
      if (!this.opts.token) this.configureDirect(session, message);
      if (this.opts.token === undefined && message.pushFcm === true) session.pushFcm = true;
      session.phase = "identity";
      session.deferred.push(message);
      session.deferredChars += chars;
      // Identity awaits this fetch while the wire queue continues receiving each requested page.
      void this.updateDeviceList(() => this.opts.identity.syncDeviceList((account, after) => this.fetchDevices(session, account, after)))
        .then(() => this.enqueue(session, () => this.finishIdentitySync(session)))
        .catch((error: unknown) => this.fail(session, this.applyIssue(error)));
      return;
    }

    if (message.t === "dev") {
      if (message.account !== this.opts.identity.account) throw new RelayIssue("invalid_message");
      const fetch = session.deviceFetch;
      if (fetch) {
        if (fetch.count >= MAX_PAGE || message.seq !== fetch.after + fetch.count + 1) {
          throw new RelayIssue("invalid_message");
        }
        fetch.entries.push(message);
        fetch.count++;
        session.deferredChars += chars;
        return;
      }
      if (session.phase === "ready" || session.phase === "deletions") {
        await this.updateDeviceList(() => this.opts.identity.applyDeviceEntry(message));
        await this.opts.projection.refreshRevocations?.();
        let releasedMetadataSlot = false;
        for (const thread of session.subs.keys()) {
          const revoke = this.opts.projection.writerRevocation?.(thread);
          if (!revoke) continue;
          session.subs.delete(thread);
          this.dropCatchupBatch(session, thread);
          session.metaPages.delete(thread);
          if (session.metaCatchup === thread) {
            delete session.metaCatchup;
            releasedMetadataSlot = true;
          }
          if (!revoke.cutoff || this.atCutoff(await this.opts.projection.cursor(thread), revoke.cutoff)) continue;
          // A fresh signed socket prevents queued pages of the old live subscription
          // from being confused with a new bounded recovery range.
          this.disconnect(session, 4000);
          break;
        }
        if (releasedMetadataSlot) await this.followNextMetadataThread(session);
        return;
      }
    }
    if (message.t === "devs_end") {
      this.finishDevicePage(session, message);
      return;
    }
    if (message.t === "thread_deletions_page" || message.t === "thread_deleted") {
      if (session.deletions) await this.receiveDeletion(session, message);
      return;
    }
    if (session.phase === "deletions" && message.t === "error" && !message.thread && !message.id) {
      throw new RelayIssue("deletion_recovery");
    }
    if (session.phase === "identity" || session.phase === "deletions") {
      // These require our subscription, which can only be sent after sync.
      if (message.t === "rec" || message.t === "frm" || message.t === "page_end" || message.t === "meta") return;
      session.deferred.push(message);
      session.deferredChars += chars;
      return;
    }

    if (typeof message.thread === "string" && this.opts.deletions?.isDeleted(message.thread)) return;
    if (message.t === "rec") {
      if (!isRecord(message)) throw new RelayIssue("invalid_message");
      const cutoffRead = session.cutoffReads.get(message.thread);
      if (cutoffRead) {
        await this.receiveCutoffRecord(session, cutoffRead, message, chars);
        return;
      }
      if (this.opts.projection.writerRevocation?.(message.thread)) return;
      if (session.metaPages.get(message.thread)?.hasRows) throw new RelayIssue("invalid_message", message.thread);
      const page = session.subs.get(message.thread);
      if (page) await this.receiveRecord(session, page, message, chars);
    } else if (message.t === "page_end") {
      if (!isId(message.thread)) throw new RelayIssue("invalid_message");
      const cutoffRead = session.cutoffReads.get(message.thread);
      if (cutoffRead) {
        await this.finishCutoffPage(session, message.thread, cutoffRead, message);
        return;
      }
      if (this.opts.projection.writerRevocation?.(message.thread)) return;
      if (session.metaPages.get(message.thread)?.hasRows) throw new RelayIssue("invalid_message", message.thread);
      const page = session.subs.get(message.thread);
      if (page) {
        await this.flushCatchupBatch(session, message.thread, page);
      }
      const wasLive = page?.live;
      page?.end(message);
      if (page?.live) {
        this.fallbackEpochs.delete(message.thread);
        if (this.recoveryCheck?.delete(message.thread)) await this.finishRecoveryCheck(session);
      }
      if (!wasLive && this.threadLive(message.thread)) this.opts.onThreadLive?.(message.thread);
      if (this.chainBreaks && page?.live && [...session.subs.values()].every(sub => sub.live)) {
        this.chainBreaks = 0;
      }
    } else if (message.t === "meta") {
      if (this.recoveryCheck) return;
      if (!isId(message.thread)) throw new RelayIssue("invalid_message");
      if (this.opts.projection.writerRevocation?.(message.thread)) return;
      const meta = session.metaPages.get(message.thread);
      const records = session.subs.get(message.thread);
      if (records && session.catchupBatches.has(message.thread)) {
        await this.flushCatchupBatch(session, message.thread, records);
        if (this.session !== session) return;
      }
      if (meta) {
        if (!records?.recordsComplete) throw new RelayIssue("invalid_message", message.thread);
        meta.push(message);
      } else if (records?.live) {
        await this.opts.projection.applyMeta?.({ ...message, thread: message.thread });
      }
    } else if (message.t === "meta_page_end" || message.t === "meta_live" || message.t === "meta_stored" ||
        message.t === "meta_reset_required" || message.t === "meta_rejected") {
      if (isId(message.thread) && session.catchupBatches.has(message.thread)) {
        const sub = session.subs.get(message.thread);
        if (sub) {
          await this.flushCatchupBatch(session, message.thread, sub);
          if (this.session !== session) return;
        }
      }
      if (!this.recoveryCheck) await this.receiveMetadataControl(session, message);
    } else if (message.t === "error" && isId(message.thread) && session.metaCatchup === message.thread &&
        (message.code === "wrong_account" || (message.code === "subscription_limit" && message.request === "sub"))) {
      // The outstanding sub is the only operation that can get this refusal on this thread before handoff.
      throw new RelayIssue("meta_recovery", message.thread);
    } else if (message.t === "frm") {
      if (!isFrame(message)) throw new RelayIssue("invalid_message");
      if (!this.opts.projection.writerRevocation?.(message.thread) && session.subs.get(message.thread)?.live) await this.opts.projection.applyFrame(message);
    } else await this.receiveAccountControl(session, message);
  }

  private configureDirect(session: Session, welcome: RelayMessage): void {
    const { identity } = this.opts;
    const offer = directRelayOffer(welcome, this.url, this.opts.liveRelayUrl, this.opts.allowInsecureLoopback);
    if (offer.kind === "legacy") return;
    session.directMode = "split";
    if (offer.kind === "unavailable" || !identity.signLiveRelayChallenge) {
      session.directIssue = offer.kind === "unavailable" ? offer.code : "relay_upgrade_required";
      this.report({ code: session.directIssue });
      return;
    }
    const peers = session.directPeers = new Map();
    const relayRoutes = session.relayRoutedPeers = new Set();
    let routeGeneration = 0;
    let pendingDirect = 0;
    let pendingPrivateBytes = 0;
    const peerGeneration = new Map<string, symbol>();
    const queueBudget = new DirectQueueBudget();
    const ready = () => this.session === session && session.phase === "ready" && !this.recoveryCheck;
    const requestToken = () => {
      if (!ready() || !session.mailboxDrained) return false;
      const at = Date.now();
      if (session.tokenRequestedAt !== undefined && at - session.tokenRequestedAt < 10_000) return true;
      if (!this.write(session, { v: 0, t: "relay_token_request" })) return false;
      session.tokenRequestedAt = at;
      return true;
    };
    if (this.opts.openPrivateSocket) {
      session.privateDirect = new PrivateDirectRoutes({
        account: identity.account, device: identity.deviceId, sign: digest => identity.signLiveRelayChallenge!(digest),
        ready: machine => ready() && session.mailboxDrained === true && this.opts.isDirectPeer?.(machine, "inbound") === true,
        hasInventory: machine => this.opts.hasPrivateInventory?.(machine) === true,
        openSocket: this.opts.openPrivateSocket, initiallyUnconfirmedPermission: this.opts.initiallyUnconfirmedPrivatePermission?.() === true,
        budget: queueBudget, pinMismatches: this.privatePinMismatches,
        requestToken, sendRelay: (text, deadline, admitted) => this.sendThroughLiveRelay(session, text, deadline, admitted),
        routeChanged: machine => {
          peerGeneration.set(machine, Symbol());
          relayRoutes.delete(machine);
          session.direct?.dropPeer(machine);
          this.opts.onDirectChange?.(machine);
        },
        onUnavailable: id => {
          this.enqueue(session, () => this.opts.onMessage?.({ v: 0, t: "error", code: "direct_unavailable", id }));
        },
        onFrame: (machine, message, bytes) => {
          if (pendingDirect >= MAX_PENDING_DIRECT || pendingPrivateBytes + bytes > 64 * 1024) return false;
          const isCurrent = session.privateDirect?.currentRoute(machine);
          pendingDirect++;
          pendingPrivateBytes += bytes;
          this.enqueue(session, () => {
            if (isCurrent?.() && this.opts.isDirectPeer?.(machine, "inbound")) return this.opts.onMessage?.(message);
          }, () => { pendingDirect--; pendingPrivateBytes -= bytes; });
          return true;
        },
      });
    }
    session.direct = new LiveRelayConnection({
      origin: offer.origin, account: identity.account, device: identity.deviceId,
      sign: digest => identity.signLiveRelayChallenge!(digest),
      ready, requestToken, queueBudget,
      ...(this.opts.log && { log: this.opts.log }),
      onState: () => {
        routeGeneration++;
        peers.clear();
        if (!session.direct?.connected) {
          const lost = [...relayRoutes];
          relayRoutes.clear();
          for (const machine of lost) {
            if (session.privateDirect?.usesRelay(machine) !== false) this.opts.onDirectChange?.(machine);
          }
        }
        this.opts.onDirectChange?.();
      },
      onPeer: (device, online) => {
        if (!this.opts.isDirectPeer?.(device, true)) return;
        peers.set(device, { online });
        if (!online && relayRoutes.delete(device) && session.privateDirect?.usesRelay(device) !== false) {
          peerGeneration.set(device, Symbol());
          this.opts.onDirectChange?.(device);
        } else this.opts.onDirectChange?.();
      },
      onMessage: message => {
        const from = isObject(message.cmd) && typeof message.cmd.from === "string" ? message.cmd.from : undefined;
        if (message.t === "device_direct" && (!from || !this.opts.isDirectPeer?.(from, "inbound") || session.privateDirect?.usesRelay(from) === false)) return;
        if (pendingDirect >= MAX_PENDING_DIRECT) return session.direct?.reset();
        const generation = from && peers.get(from);
        const peerRoute = from && peerGeneration.get(from);
        const route = routeGeneration;
        pendingDirect++;
        this.enqueue(session, () => {
          if (route === routeGeneration && session.direct?.connected &&
              (!from || (this.opts.isDirectPeer?.(from, "inbound") && generation === peers.get(from) && peerRoute === peerGeneration.get(from) &&
                session.privateDirect?.usesRelay(from) !== false))) {
            return this.opts.onMessage?.(message);
          }
        }, () => { pendingDirect--; });
      },
      ...(this.opts.openSocket && { openSocket: this.opts.openSocket }),
    });
  }

  private async receiveAccountControl(session: Session, message: RelayMessage): Promise<void> {
    if (message.t === "relay_token") {
      delete session.tokenRequestedAt;
      session.privateDirect?.receiveToken(message.token);
      session.direct?.receiveToken(message);
      return;
    }
    if (session.directMode === "split" && message.t === "device_direct") return;
    if (message.t === "error" && message.code === "direct_unavailable") {
      if (message.reason === "upgrade_required") {
        session.directIssue = "relay_upgrade_required";
        this.report({ code: session.directIssue });
      } else if (session.directMode === "split") return;
    }
    await this.opts.onMessage?.(message);
    if (message.t === "mailbox_end" && this.session === session) {
      session.mailboxDrained = true;
      session.direct?.start();
    }
  }

  private atCutoff(cursor: RelayCursor, cutoff: CutoffItem): boolean {
    return cursor.epoch === cutoff.epoch && cursor.seq === cutoff.seq && cursor.headHash === cutoff.hash;
  }

  private async startCutoffRead(session: Session, thread: string, cutoff: CutoffItem, fromEpoch: number): Promise<void> {
    let history = this.cutoffStages.get(thread);
    if (history && (history.fromEpoch !== fromEpoch || history.cutoff.hash !== cutoff.hash)) {
      await this.discardCutoff(thread, history);
      history = undefined;
    }
    if (!history) {
      history = {
        cutoff, fromEpoch, stage: await this.opts.projection.beginRevokedHistory!(thread),
        cursor: { epoch: 0, seq: 0, headHash: ZERO_HASH }, pendingChars: 0,
      };
      this.cutoffStages.set(thread, history);
    }
    if (this.session !== session) return;
    const { cursor } = history;
    const epoch = cursor.seq ? cursor.epoch : fromEpoch;
    session.cutoffReads.set(thread, {
      history, pages: new ThreadPages(thread, cursor, cursor.seq ? undefined : epoch), fallback: false,
    });
    this.sendRequired(session, { v: 0, t: "sub", thread, epoch, after: cursor.seq });
  }

  private async discardCutoff(thread: string, history: StagedCutoff): Promise<void> {
    this.cutoffStages.delete(thread);
    try { await history.stage.discard(); } catch { this.report({ code: "apply_failed", thread }); }
  }

  private async receiveCutoffRecord(session: Session, read: CutoffRead, record: RelayRecord, chars: number): Promise<void> {
    if (read.fallback) return;
    const { history, pages } = read;
    try {
      if (!pages.accept(record)) return;
      history.cursor = await history.stage.append(record);
      pages.applied(record, history.cursor);
      history.pendingChars += chars;
      if (history.pendingChars >= STAGING_CHUNK_CHARS) {
        await history.stage.flush();
        history.pendingChars = 0;
      }
    } catch (error) {
      await this.discardCutoff(record.thread, history);
      if (pages.bootstrapping && history.fromEpoch > 0 && isSnapshotFallback(error)) {
        this.cutoffFallbacks.set(record.thread, history.fromEpoch - 1);
        read.fallback = true;
      } else {
        session.cutoffReads.delete(record.thread);
        this.report({ code: this.applyIssue(error).code, thread: record.thread });
      }
    }
  }

  private async finishCutoffPage(session: Session, thread: string, read: CutoffRead, message: RelayMessage): Promise<void> {
    const { history } = read;
    if (read.fallback) {
      // The failed subscription still pushes its remaining pages. Its final marker
      // only allows a retry, and never installs staged data.
      if (message.more === false && this.session === session) {
        await this.startCutoffRead(session, thread, history.cutoff, history.fromEpoch - 1);
      }
      return;
    }
    try {
      read.pages.end(message);
      if (!read.pages.live) {
        await history.stage.flush();
        history.pendingChars = 0;
        return;
      }
      if (!this.atCutoff(history.cursor, history.cutoff)) throw new RelayIssue("record_gap", thread);
      await history.stage.install();
      this.cutoffStages.delete(thread);
      this.cutoffFallbacks.delete(thread);
      session.cutoffReads.delete(thread);
    } catch (error) {
      await this.discardCutoff(thread, history);
      session.cutoffReads.delete(thread);
      this.report({ code: this.applyIssue(error).code, thread });
      return;
    }
    if (this.recoveryCheck?.delete(thread)) await this.finishRecoveryCheck(session);
  }

  private async receiveMetadataControl(session: Session, message: RelayMessage): Promise<void> {
    const { thread } = message;
    if (!isId(thread)) throw new RelayIssue("invalid_message");
    if (this.blockedMeta.has(thread) || this.opts.projection.writerRevocation?.(thread)) return;
    const meta = session.metaPages.get(thread);
    const records = session.subs.get(thread);
    const sync = this.opts.metaSync;
    if (message.t === "meta_rejected" && (!meta?.acceptsRejection || !meta.live || message.id !== meta.id)) return;
    if (!meta || !records || !sync) throw new RelayIssue("invalid_message", thread);
    try {
      if (message.t === "meta_reset_required") {
        if (message.id !== meta.id || meta.live) throw new RelayIssue("invalid_message", thread);
        if (Object.hasOwn(message, "checkpoint")) {
          if (!meta.compact || !sync.reset || meta.hasRows || !records.recordsComplete || Object.keys(message).length !== 5) {
            throw new RelayIssue("invalid_message", thread);
          }
          await sync.reset(thread, message.checkpoint, records.committedEpoch);
          this.disconnect(session, 4000);
          return;
        }
        if (Object.keys(message).length !== 4) throw new RelayIssue("invalid_message", thread);
        throw new RelayIssue("meta_recovery", thread);
      }
      if (!records.recordsComplete) throw new RelayIssue("invalid_message", thread);
      if (message.t === "meta_live") {
        meta.handoff(message);
        records.metadataHandoff(message.records);
        await sync.ready(thread);
        this.fallbackEpochs.delete(thread);
        if (this.threadLive(thread)) this.opts.onThreadLive?.(thread);
        if (this.chainBreaks && [...session.subs.values()].every(sub => sub.live)) this.chainBreaks = 0;
        if (session.metaCatchup === thread) delete session.metaCatchup;
        await this.followNextMetadataThread(session);
      } else if (message.t === "meta_stored") {
        if (!meta.live || meta.hasRows) throw new RelayIssue("invalid_message", thread);
        const receipt = readMetaReceipt(message);
        await sync.receipt(thread, receipt);
        if (meta.acceptsRejection && meta.publications.has(receipt.digest)) meta.publications.set(receipt.digest, "stored");
        else meta.publications.delete(receipt.digest);
      } else if (message.t === "meta_rejected") {
        const rejection = readMetaRejection(message);
        if (rejection.reason === "outcome_unknown" && !meta.compact) throw new RelayIssue("invalid_message", thread);
        const publication = meta.publications.get(rejection.digest);
        if (!publication) return;
        if (meta.hasRows) throw new RelayIssue("invalid_message", thread);
        if (publication === "stored") throw new RelayIssue("meta_recovery", thread);
        await sync.reject(thread, rejection);
      } else {
        const page = meta.end(message);
        await sync.apply(thread, page, records.committedEpoch, meta.live);
        meta.applied(page);
        if (!meta.live) this.sendRequired(session, { v: 0, t: "meta_page_ack", thread, id: meta.id, next: page.next });
      }
    } catch (error) {
      throw this.applyIssue(error, thread);
    }
  }

  // Metadata catch-up is deliberately serial. Give the visible conversation
  // the next free slot without interrupting or duplicating an in-flight page.
  private *subscriptionOrder(): Iterable<string> {
    const active = this.opts.activeThread?.();
    if (active && this.followed.has(active)) yield active;
    for (const id of this.followed) if (id !== active) yield id;
  }

  private async followNextMetadataThread(session: Session): Promise<void> {
    if (this.session !== session || session.metaCatchup) return;
    for (const thread of this.subscriptionOrder()) {
      if (session.subs.has(thread) || session.cutoffAttempted.has(thread) || this.blockedMeta.has(thread)) continue;
      await this.subscribeThread(session, thread);
      if (this.session !== session || session.metaCatchup) return;
    }
  }

  private dropCatchupBatch(session: Session, thread: string): void {
    const entry = session.catchupBatches.get(thread);
    if (!entry) return;
    session.deferredChars -= entry.chars;
    session.catchupBatches.delete(thread);
  }

  private async flushCatchupBatch(session: Session, thread: string, page: ThreadPages): Promise<void> {
    const entry = session.catchupBatches.get(thread);
    if (!entry?.records.length) return;
    session.catchupBatches.delete(thread);
    session.deferredChars -= entry.chars;
    if (this.session !== session) return;
    const batch = entry.records;
    if (batch.length === 1 || !this.opts.projection.applyRecords) {
      for (const rec of batch) {
        if (this.session !== session) return;
        await this.receiveRecordSingle(session, page, rec);
      }
      return;
    }
    let cursors: RelayCursor[];
    try {
      cursors = await this.opts.projection.applyRecords(batch);
    } catch (error) {
      // Only fall back to per-record replay if the batch transaction rolled back (cursor unchanged).
      const current = await this.opts.projection.cursor(thread);
      if (this.session !== session) return;
      if (current && current.epoch === batch[0]!.epoch && current.seq >= batch[0]!.seq) {
        throw this.applyIssue(error, thread);
      }
      for (const rec of batch) {
        if (this.session !== session) return;
        await this.receiveRecordSingle(session, page, rec);
      }
      return;
    }
    if (this.session !== session) return;
    if (cursors.length !== batch.length) throw new RelayIssue("apply_failed", thread);
    for (let i = 0; i < batch.length; i++) {
      const rec = batch[i]!;
      const cursor = cursors[i]!;
      if (!page.accept(rec)) continue;
      page.applied(rec, cursor);
    }
    this.fallbackEpochs.delete(thread);
  }

  private async receiveRecord(session: Session, page: ThreadPages, record: RelayRecord, chars: number): Promise<void> {
    const hasBatchApply = Boolean(this.opts.projection.applyRecords);
    const existing = session.catchupBatches.get(record.thread);
    if (hasBatchApply) {
      if (!existing) {
        if (page.canBatchNext(record, 0, page.committedSeq + 1)) {
          session.catchupBatches.set(record.thread, { records: [record], chars });
          session.deferredChars += chars;
          return;
        }
      } else {
        const last = existing.records[existing.records.length - 1]!;
        if (existing.records.length < 64 && page.canBatchNext(record, existing.records.length, last.seq + 1)) {
          existing.records.push(record);
          existing.chars += chars;
          session.deferredChars += chars;
          return;
        }
        await this.flushCatchupBatch(session, record.thread, page);
        if (this.session !== session) return;
        if (page.canBatchNext(record, 0, page.committedSeq + 1)) {
          session.catchupBatches.set(record.thread, { records: [record], chars });
          session.deferredChars += chars;
          return;
        }
      }
    } else if (existing) {
      await this.flushCatchupBatch(session, record.thread, page);
      if (this.session !== session) return;
    }
    await this.receiveRecordSingle(session, page, record);
  }

  private async receiveRecordSingle(session: Session, page: ThreadPages, record: RelayRecord): Promise<void> {
    const repeatedHead = !page.awaitingRecoveryAnchor && page.atHead(record);
    try {
      if (!repeatedHead && !page.accept(record)) return;
    } catch (error) {
      // A changed wire header alone is not evidence of a writer chain break.
      if (error instanceof RelayIssue && error.code === "chain_break") {
        try { await this.opts.projection.verifyRecord(record); } catch (cause) {
          throw this.applyIssue(cause, record.thread);
        }
        throw new RelayIssue("chain_break", record.thread, true);
      }
      throw error;
    }

    let cursor: RelayCursor;
    try { cursor = await this.opts.projection.applyRecord(record); } catch (error) {
      if (page.bootstrapping && record.epoch > 0 && record.seq === 1 && isSnapshotFallback(error)) {
        // Reconnect so queued records from the abandoned subscription cannot enter the new page.
        if (this.session === session) {
          this.fallbackEpochs.set(record.thread, record.epoch - 1);
          this.disconnect(session, 4000);
        }
        return;
      }
      const issue = this.applyIssue(error, record.thread);
      // The projection opens the signed record before comparing it to its committed head.
      if (issue.code === "chain_break") throw new RelayIssue("chain_break", record.thread, true);
      throw issue;
    }
    page.applied(record, cursor);
    if (this.session === session) this.fallbackEpochs.delete(record.thread);
    if (repeatedHead && !page.live) throw new RelayIssue("record_gap", record.thread);
  }

  private fetchDevices(session: Session, account: string, after: number): Promise<DeviceListResult> {
    if (this.session !== session || session.phase !== "identity" || session.deviceFetch ||
        account !== this.opts.identity.account || !isSequence(after)) {
      return Promise.reject(new RelayIssue("apply_failed"));
    }
    return new Promise((resolve, reject) => {
      const fetch: DeviceFetch = { after, count: 0, entries: [], resolve, reject };
      session.deviceFetch = fetch;
      this.requestDevices(session, fetch);
    });
  }

  private requestDevices(session: Session, fetch: DeviceFetch): void {
    this.armDeadline(session);
    this.sendRequired(session, { v: 0, t: "devs", account: this.opts.identity.account, after: fetch.after });
  }

  private finishDevicePage(session: Session, message: RelayMessage): void {
    const fetch = session.deviceFetch;
    if (!fetch || message.account !== this.opts.identity.account) throw new RelayIssue("invalid_message");
    const { next, more, head } = devicePageEnd(message, fetch.after, fetch.count);
    if (more) {
      fetch.after = next;
      fetch.count = 0;
      this.requestDevices(session, fetch);
      return;
    }
    delete session.deviceFetch;
    fetch.resolve({ entries: fetch.entries, head });
  }

  private async updateDeviceList(update: () => Promise<void>): Promise<void> {
    try {
      await update();
    } finally {
      this.opts.onDeviceListChange?.();
    }
  }

  private async finishIdentitySync(session: Session): Promise<void> {
    if (this.opts.deletions) {
      const after = await this.opts.deletions.cursor();
      if (this.session !== session) return;
      for (const thread of this.followed) if (this.opts.deletions.isDeleted(thread)) this.followed.delete(thread);
      if (session.threadDelete) {
        session.phase = "deletions";
        session.deletions = { id: b64u(crypto.getRandomValues(new Uint8Array(16))), after, head: after, live: false };
        this.requestDeletions(session, session.deletions);
        return;
      }
    }
    await this.finishStartup(session);
  }

  private requestDeletions(session: Session, { id, after }: NonNullable<Session["deletions"]>): void {
    this.armDeadline(session);
    this.sendRequired(session, { v: 0, t: "thread_deletions", id, after });
  }

  private async receiveDeletion(session: Session, message: RelayMessage): Promise<void> {
    const replay = session.deletions!;
    const reader = this.opts.deletions!;
    try {
      if (message.t === "thread_deleted") {
        if (!replay.live || session.phase !== "ready") return;
        const marker = parseThreadDeleted(message);
        if (!session.subs.has(marker.thread) && !session.cutoffReads.has(marker.thread) && !reader.isDeleted(marker.thread)) return;
        await reader.apply(replay.after, replay.after, [marker]);
        await this.retireSubscriptions(session, [marker]);
        return;
      }
      const page = parseThreadDeletionsPage(message, replay);
      if (page.head < replay.head || (replay.live && (page.entries.length !== 1 || page.next !== page.head))) {
        throw new RelayIssue("deletion_recovery");
      }
      await reader.apply(page.after, page.next, page.entries);
      await this.retireSubscriptions(session, page.entries);
      if (this.session !== session) return;
      replay.after = page.next;
      replay.head = page.head;
      if (page.next < page.head) {
        this.requestDeletions(session, replay);
      } else if (!replay.live) {
        replay.live = true;
        await this.finishStartup(session);
      }
    } catch (error) {
      if (isObject(error) && (error.code === "fork" || error.code === "list_behind")) throw error;
      throw new RelayIssue("deletion_recovery");
    }
  }

  private async retireSubscriptions(session: Session, markers: readonly ThreadDeleted[]): Promise<void> {
    let releasedMetadataSlot = false;
    for (const { thread } of markers) {
      this.followed.delete(thread);
      this.blockedMeta.delete(thread);
      this.fallbackEpochs.delete(thread);
      this.cutoffFallbacks.delete(thread);
      session.subs.delete(thread);
      this.dropCatchupBatch(session, thread);
      session.cutoffReads.delete(thread);
      this.cutoffStages.delete(thread); // The durable retirement transaction removed its staged data.
      session.metaPages.delete(thread);
      this.recoveryCheck?.delete(thread);
      if (session.metaCatchup === thread) {
        delete session.metaCatchup;
        releasedMetadataSlot = true;
      }
    }
    if (this.session !== session || session.phase !== "ready") return;
    if (releasedMetadataSlot) await this.followNextMetadataThread(session);
    if (this.recoveryCheck) await this.finishRecoveryCheck(session);
  }

  private async finishStartup(session: Session): Promise<void> {
    clearTimeout(session.deadline);
    session.phase = "ready";
    for (const deferred of session.deferred) {
      if (this.session !== session) return;
      if (deferred.t === "dev") {
        await this.updateDeviceList(() => this.opts.identity.applyDeviceEntry(deferred));
      } else await this.receiveAccountControl(session, deferred);
    }
    session.deferred = [];
    session.deferredChars = 0;
    await this.opts.projection.refreshRevocations?.();
    for (const thread of this.subscriptionOrder()) {
      if (this.session !== session) return;
      await this.subscribeThread(session, thread);
    }
    if (this.session !== session) return;
    if (session.subs.size === 0) this.chainBreaks = 0;
    session.readyAt = Date.now();
    if (this.recoveryCheck) {
      this.armDeadline(session);
      await this.finishRecoveryCheck(session);
    } else this.setState("connected");
  }

  private async subscribeThread(session: Session, thread: string): Promise<void> {
    if (session.subs.has(thread) || session.cutoffAttempted.has(thread) || this.opts.deletions?.isDeleted(thread)) return;
    const revoked = this.opts.projection.writerRevocation?.(thread);
    const recovering = this.recoveryCheck !== undefined;
    const negotiate = !recovering && session.metaResume && !this.opts.requestMetaHistory ? this.opts.metaSync : undefined;
    // Only ordinary catch-up is subject to the metadata slot and metadata recovery state.
    if (!recovering && !revoked && (this.blockedMeta.has(thread) || (negotiate && session.metaCatchup))) return;
    let cursor: RelayCursor;
    let metaResume: { id: string; after: MetaStreamCursor; reject?: true; compact?: true } | undefined;
    try {
      cursor = await this.opts.projection.cursor(thread);
      if (!revoked && negotiate) {
        metaResume = {
          id: b64u(crypto.getRandomValues(new Uint8Array(16))), after: await negotiate.cursor(thread),
          ...(session.metaReject && { reject: true as const }),
          ...(session.metaCompact && { compact: true as const }),
        };
        if (!cursor.seq && metaResume.after.seq) throw new RelayIssue("meta_recovery", thread);
      }
    } catch (error) {
      throw this.applyIssue(error, thread);
    }
    if (this.session !== session) return;
    if (revoked) {
      const cutoff = revoked.cutoff;
      session.cutoffAttempted.add(thread);
      if (cutoff && this.atCutoff(cursor, cutoff)) this.recoveryCheck?.delete(thread);
      else if (cutoff && this.opts.projection.beginRevokedHistory) {
        await this.startCutoffRead(session, thread, cutoff, this.cutoffFallbacks.get(thread) ?? cutoff.epoch);
      }
      return;
    }
    const confirmHead = this.recoveryCheck?.has(thread) ?? false;
    const bootstrapFrom = this.opts.bootstrapSnapshots && !cursor.seq ? this.fallbackEpochs.get(thread) ?? "latest" : undefined;
    session.subs.set(thread, new ThreadPages(thread, cursor, bootstrapFrom, confirmHead, !!metaResume));
    if (metaResume) {
      session.metaCatchup = thread;
      session.metaPages.set(thread, new MetaPages(metaResume.id, this.opts.identity.account, thread, metaResume.after, metaResume.reject === true, metaResume.compact === true));
    }
    this.sendRequired(session, {
      v: 0, t: "sub", thread,
      ...(bootstrapFrom === "latest" ? {} : { epoch: bootstrapFrom ?? cursor.epoch, after: cursor.seq - Number(confirmHead) }),
      ...(metaResume ? { metaResume } : !recovering && this.opts.requestMetaHistory && this.opts.projection.applyMeta ? { meta: true } : {}),
    });
  }

  private report(issue: Parameters<NonNullable<RelayConnectionOptions["onIssue"]>>[0]): void {
    try { this.opts.onIssue?.(issue); } catch { /* A diagnostic listener must not interrupt reconnect. */ }
  }

  private applyIssue(error: unknown, thread?: string): RelayIssue {
    if (error instanceof RelayIssue) return error;
    if (isObject(error)) {
      if (error.code === "fork" || error.code === "rollback" || error.code === "chain_break") {
        return new RelayIssue("chain_break", thread);
      }
      if (error.code === "record_gap") return new RelayIssue("record_gap", thread);
      if (error.code === "deletion_recovery") return new RelayIssue("deletion_recovery", thread);
      if (error.code === "meta_recovery") return new RelayIssue("meta_recovery", thread);
    }
    return new RelayIssue("apply_failed", thread);
  }

  private fail(session: Session, issue: RelayIssue): void {
    const code = issue.code === "unauthorized" ? 4401 : issue.code === "backpressure" ? 1013 : 4000;
    if (this.recoveryCheck) {
      if (this.session !== session) return;
      this.disconnect(session, code);
      this.report({ code: issue.code, closeCode: code, ...(issue.thread ? { thread: issue.thread } : {}) });
      return;
    }
    // Verified evidence still applies if the socket closed while its projection read was in flight.
    if (issue.authenticated) {
      void this.requireVerifiedRecovery(issue, code);
      return;
    }
    if (this.session !== session) return;
    if (issue.code === "meta_recovery" && issue.thread) {
      this.blockedMeta.add(issue.thread);
      session.subs.delete(issue.thread);
      this.dropCatchupBatch(session, issue.thread);
      session.metaPages.delete(issue.thread);
      this.report({ code: issue.code, thread: issue.thread });
      if (session.metaCatchup === issue.thread) delete session.metaCatchup;
      this.enqueue(session, () => this.followNextMetadataThread(session));
      return;
    }
    // Contradictory relay head hints get one fresh session.
    const needsRecovery = issue.code === "chain_break" && ++this.chainBreaks > 1;
    if (needsRecovery) this.running = false;
    this.disconnect(session, code);
    if (needsRecovery) this.setState("needs_recovery");
    this.report({ code: issue.code, closeCode: code, ...(issue.thread ? { thread: issue.thread } : {}) });
  }

  private async requireVerifiedRecovery(issue: RelayIssue, closeCode: number): Promise<void> {
    if (this.recovery !== "none") return;
    this.recovery = "saving";
    this.running = false;
    clearTimeout(this.retry);
    if (this.session) this.disconnect(this.session, closeCode);
    this.setState("offline");
    try {
      await this.opts.recovery?.remember();
    } catch {
      this.report({ code: "apply_failed" });
    }
    this.recovery = "required";
    this.setState("needs_recovery");
    this.report({ code: issue.code, closeCode, ...(issue.thread ? { thread: issue.thread } : {}) });
  }

  private disconnect(session: Session, code: number, closeSocket = true, skipSchedule = false): void {
    if (this.session !== session) return;
    this.session = undefined;
    session.privateDirect?.stop();
    session.direct?.stop();
    clearTimeout(session.deadline);
    session.deferred = [];
    this.opts.identity.pause();
    session.deviceFetch?.reject(new RelayIssue("apply_failed"));
    delete session.deviceFetch;
    if (closeSocket) {
      const closeCode = code === 1013 ? 4000 : code;
      if (session.phase === "ready") this.opts.log?.(`account relay disconnected source=local code=${closeCode}`);
      session.socket.close(closeCode);
    }
    if (session.phase === "ready") {
      this.work = this.work.then(() => this.opts.projection.clearFrames()).catch(() => this.report({ code: "apply_failed" }));
    }
    if (session.readyAt !== undefined && Date.now() - session.readyAt >= STABLE_SESSION_MS) this.attempt = 0;
    if (!skipSchedule) this.schedule(code);
  }

  private schedule(code: number): void {
    if (this.recoveryCheck) {
      if (!this.recoveryCommit) this.abandonRecoveryCheck();
      return;
    }
    if (!this.foreground || !this.running) return;
    const delay = relayRetryDelay(this.attempt++, code, (this.opts.random ?? Math.random)(),
      this.opts.minRetryMs, this.opts.maxRetryMs);
    this.retry = setTimeout(() => this.connect(), delay);
    this.setState("reconnecting");
  }
}
