import { canonicalize, ed25519Verify, issueRelayAccessToken, recordHash, sha256 } from "@bosun/crypto";
import { DeviceList, entryHash, isAccountId, isDeviceId, isWebPushP256dh, parseCommandEnvelope, parseRecoveryRotationAbort,
  parseThreadDeleteStatus, parseThreadDeletions, parseRecoveryRotationSupport, recoveryAuthV1Digest,
  verifyRecoveryRotationAbort, verifyRecoveryRotationSupport, verifyRecoveryRotationSupportRequest,
  verifyDiscovery, verifyGrant, type ThreadDeletionsPage } from "@bosun/identity";
import {
  authenticateMeta, b64u, checkAppend, type CommandEnvelope, equalMetaCursor, fromB64u, genesisHash, headerOf, isDirectId, isMetaSubscriptionId, isTerminalEnvelopeId,
  isRelayLoopback, MAX_DIRECT_BYTES, META_PAGE_BYTES, metaEnvelopeDigest, parseMetaStreamCursor, ProtocolError, relayAuthDigest,
  parseMetaCheckpoint, verifyMetaCheckpointSignature, MessageBudget, RateWindow, type MetaCheckpoint, type MetaStreamCursor, type RelayAuthMode, type RelayChallenge,
} from "@bosun/protocol";
import { isIP } from "node:net";
import { CoordinationError, type AccountView, type BusEvent, type BusHandler, type Cluster, type Entry } from "@bosun/cluster";
import type { ServerWebSocket } from "bun";
import { InProcessActorHost, type ActorHost } from "./actor.ts";
import { LOGIN_METHODS_PATH, parseBootstrapEmail, relayAccount, relayAccounts, type AccountOptions } from "./accounts.ts";
import { AccountSettingsRelay, PgAccountSettingsRelay } from "./account-settings.ts";
import { applyCorsHeaders, corsPreflightResponse, normalizeWebOrigins } from "./cors.ts";
import { LoadMeter, serverLoad } from "./load.ts";
import { localJoinAnnouncements, sharedJoinAnnouncements, type JoinAnnouncement } from "./join-announcements.ts";
import { Pairings, type PairHooks } from "./pair.ts";
import { SharedPairings } from "./shared-pair.ts";
import {
  BETTER_UPLOAD_COMMIT_PATH, BETTER_UPLOAD_DOWNLOAD_PATH, BETTER_UPLOAD_PATH,
  BLOB_OPERATIONS, BLOB_UPLOAD_PATH, MAX_BLOB_UPLOAD_BYTES, BlobService,
  type BlobOptions, type DeviceHttpAuthenticator,
} from "./blobs.ts";
import { DeviceHttpAuthNonceCache, verifyDeviceHttpAuth } from "./better-upload.ts";
import { META_LIMITS, pgOperation, type MetaLimits, type Operation } from "./meta-retention.ts";
import { PgStore } from "./pg-store.ts";
import { PUSH_OPERATIONS, RelayPush, type PushService } from "./push.ts";
import { RelayPublicKeys } from "./relay-public-keys.ts";
import { MAX_RECOVERY_SUPPORT, readRecoveryAbortBody, readRecoveryBody, RECOVERY_ROTATE_ABORT_PATH,
  RECOVERY_ROTATE_PATH, recoveryError, RecoveryRateLimits, RecoverySupportCollections } from "./recovery-admission.ts";
import { RotationPersistence } from "./recovery-checkpoints.ts";
import { Store } from "./store.ts";
import { stagingDeletionFixtureEmail, stagingEmailHeader, stagingOtpHeader, stagingTestersHeader } from "./staging-otp.ts";
import { isNotServing } from "./serving.ts";
import { ThreadPurge } from "./thread-purge.ts";
import { deletionReply, readDeletionMarker, type DeletionRow } from "./thread-deletion-journal.ts";
import { CloudMachines, CLOUD_MACHINES_PATH, type CloudMachineOptions } from "./cloud-machines.ts";
import { cloudMachineStore } from "./cloud-machine-store.ts";
import { Websites, WEBSITES_PATH, WEBSITES_FINALIZE_PATH, WEBSITES_DELETE_PATH, type WebsiteOptions } from "./websites.ts";
import { errorCode, forwardDirect, isId, parseCommand, parseDevice, parseDisc, parseFrame, parseGrantEnv, parseMeta, parseRecord, validated } from "./wire.ts";

export const VAPID_PUBLIC_KEY_PATH = "/v1/push/vapid-public-key";

export interface RelayOptions {
  port?: number;
  hostname?: string;
  dbPath: string;
  /** Test observer of decoded WebSocket frames before dispatch or transmission. */
  observeFrame?: (direction: "received" | "sent", text: string) => void;
  /** Legacy transport, only explicitly enabled in development. */
  devToken?: string;
  /** Public WebSocket origin, for deployments behind a proxy. */
  origin?: string;
  /** Additional browser origins allowed for CORS HTTP routes and WebSocket upgrades. */
  webOrigins?: readonly string[];
  accountAuth?: AccountOptions;
  /** Normalized peer IP from a trusted deployment ingress, if configured. */
  pairIpHeader?: string;
  mailboxTtlMs?: number;
  pageSize?: number;
  now?: () => number;
  actors?: ActorHost;
  /** Test hook: awaited before every catch-up page after the first, outside the thread actor. */
  catchUpPause?: (thread: string) => void | Promise<void>;
  /** Bun's per-socket send buffer limit in bytes (default 4 MiB). */
  backpressureLimit?: number;
  maxConnections?: number;
  maxTokenConnections?: number;
  messagesPerSecond?: number;
  messageBurst?: number;
  accountMessagesPerSecond?: number;
  accountMessageBurst?: number;
  maxPendingMessages?: number;
  maxPendingBytes?: number;
  maxSubscriptions?: number;
  helloTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  checkpointIntervalMs?: number;
  /** How long `stop` keeps serving after readiness fails, so that load balancers can move new work elsewhere. */
  shutdownDelayMs?: number;
  blobs?: Omit<BlobOptions, "now" | "active" | "managed">;
  /** Puts the pages of agents on here.now with the key of this service. */
  websites?: WebsiteOptions;
  /** Rents machines from Berth for the accounts that its settings allow. */
  cloudMachines?: CloudMachineOptions;
  /** Accounts explicitly enabled after the service, writer and clients are compatible. */
  threadDeletionAccounts?: ReadonlySet<string>;
  /** Independent owner-only recovery rotation checkpoint witness. */
  recoveryCheckpointPath?: string;
  /** Opt-in after upgrading the account's metadata readers and writers. */
  metaPrune?: boolean;
  metaLimits?: Partial<MetaLimits>;
  push?: PushService;
  /** Test-only override allowing loopback Web Push subscription endpoints. */
  allowLoopbackWebPush?: boolean;
  metrics?: boolean;
  relayTransport?: {
    issuer: string; origin: string; kid: string; signingKey: Uint8Array;
    publicKeys?: ReadonlyMap<string, Uint8Array>;
  };
}

/** One subscription of one socket to one thread. `epoch`/`after` = last record sent to it. */
interface MetaResume { id: string; cursor: MetaStreamCursor; reject: boolean; compact: boolean; awaiting?: MetaStreamCursor; acked?: true }
interface Sub { epoch: number; after: number; live: boolean; meta: boolean; resume?: MetaResume }
interface Authentication {
  account: string;
  device: string;
  mode: RelayAuthMode;
  value: RelayChallenge;
  relayTransportVersion?: number;
  recoveryGeneration?: number;
  verifying?: true;
}
/** Connects this process to the other replicas. `attach` starts the delivery of their events. */
export interface RelayCluster {
  cluster: Cluster;
  attach(target: BusHandler & { peer(from: string, body: string): void; membership(held: boolean): void }): void;
}

/** What replicas know about each other's sockets. */
interface SocketEntry { device: string; mode: "device" | "recovery"; ready: boolean }

/** Changes that the replica which made them has already delivered to its own sockets. The others deliver them to theirs. */
type RemoteEvent =
  | { t: "live"; thread: string; text: string; rec?: { epoch: number; seq: number } }
  | { t: "meta"; thread: string; text: string; at?: MetaStreamCursor; compacted: boolean }
  | { t: "meta_upgrade"; thread: string }
  | { t: "command"; to: string; n: number; text: string }
  | { t: "deletion"; row: DeletionRow }
  | { t: "device"; text: string; revoked?: string; revokedMachine: boolean }
  | { t: "discovery" | "setting"; text: string }
  | { t: "grant"; to: string; text: string }
  | { t: "rotated"; envelope: string }
  | { t: "join"; notice: JoinAnnouncement }
  | { t: "disabled" }
  | { t: "push_targets" }
  | { t: "push_superseded"; device: string; ordinal: number }
  | { t: "expired"; items: { id: string; sender: string; recipient: string }[] }
  | { t: "support_request"; text: string; devices: string[] }
  | { t: "support_response"; text: string };
type DirectMessage =
  | { p: "direct"; id: string; account: string; connection: string; raw: string }
  | { p: "direct_result"; id: string; ok: boolean };

interface ThreadHead { epoch: number; seq: number; hash: Uint8Array; writer: string }

interface MailboxAdmission {
  readonly account: string | undefined;
  readonly device: string;
  readonly relayTransportVersion: number | undefined;
  ready: boolean;
}
interface Conn {
  device?: string;
  account?: string;
  mode?: "dev" | "device" | "recovery" | "pair";
  deviceOrdinal?: number;
  /** Registration with the other replicas. */
  registration?: { connection: string; gen: number };
  pushWriterSuperseded?: boolean;
  challenge?: Authentication;
  openingRecovery?: true;
  recoveryGeneration?: number;
  mailbox?: MailboxAdmission;
  ip: string;
  relay: string;
  subs: Map<string, Sub>;
  /** The last record or frame of each thread that this socket sent and that is still being handled. */
  threadWork: Map<string, Promise<unknown>>;
  accounts: Map<string, { devs?: true; discs?: true; accts?: true }>;
  deletionReplay?: { id: string; next: number; live: boolean };
  closing: boolean;
  pendingMessages: number;
  pendingBytes: number;
  helloBy: number;
  nextPing: number;
  pongBy?: number;
  sendBuffer?: { bytes: number; deadline: number };
  drainWaiters?: Array<() => void>;
}
type WS = ServerWebSocket<Conn>;

/** Read the account set by relay device authentication. Shared-token, recovery and pair sessions
 * never confer blob authority. The request body is never a source of account identity. */
function blobMember(ws: WS) {
  const { mode, account, device } = ws.data;
  if (mode === "device" && account && device) return { account, device };
}

const PAGE = 200;
const DATABASE_ANSWER_MS = 5_000;
/** What a health check or a browser asks for on its own is not work, so it must not make a waiting API take over. */
const isWork = (req: Request, path: string) => req.method !== "OPTIONS" && path !== "/v0/capabilities" && path !== VAPID_PUBLIC_KEY_PATH &&
  (path === "/ws" || path === "/admin" || /^\/(api|v0|v1|m|admin)\//.test(path));
const SEVEN_DAYS = 7 * 24 * 3600 * 1000;
const MAILBOX_CHUNK = 8;
const MIB = 1024 * 1024;
const CHALLENGE_TTL_MS = 30_000;
const DIRECT_ANSWER_MS = 5_000;

const nonNegInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function startRelay(opts: RelayOptions) {
  const store = new Store(opts.dbPath);
  try {
    return { ...serveRelay(opts, store), store };
  } catch (error) {
    store.close();
    throw error;
  }
}

/** Decides which of several APIs on one database works. Without it, this is the only one. */
export interface RelayServing {
  /** Runs until the database can be used. Nothing else is asked before it ends. */
  prepare(stopped: () => boolean): Promise<void>;
  claim(options?: { vacant?: boolean }): Promise<boolean>;
  check(): Promise<"serving" | "restarted" | "lost">;
  release(): Promise<void>;
  /** Replaces the connections if new ones work and these do not. */
  renew(): Promise<void>;
  /** True once the API that took over has stopped in an orderly way. */
  vacant(): Promise<boolean>;
  onChange?(serving: boolean): void;
  checkIntervalMs?: number;
  /** How long an API that was replaced leaves the work to the other one, even if requests still reach it. */
  yieldMs?: number;
}

export function serveRelay(
  opts: RelayOptions, store: Store | PgStore,
  ownership?: RelayServing,
  // The fixture can enable disposable accounts that are allocated after startup.
  pendingDeletionFixture?: "loopback-fixture",
  shared?: RelayCluster,
) {
  const cluster = shared?.cluster;
  if (cluster && (opts.devToken || !(store instanceof PgStore))) {
    throw new Error("Several replicas require PostgreSQL and cannot use the development token");
  }
  if (opts.origin !== undefined) {
    const origin = new URL(opts.origin);
    const secure = origin.protocol === "wss:" || (origin.protocol === "ws:" && isRelayLoopback(origin.hostname));
    if (!secure || origin.origin !== opts.origin) throw new Error("relay origin must be WSS or loopback WS");
  }
  const pushCaps = opts.push?.capabilities;
  const pushAnyEnabled = Boolean(pushCaps && (pushCaps.apns || pushCaps.fcm || pushCaps.web));
  const webPushPublicKey = pushCaps?.web && pushCaps.webPushPublicKey ? pushCaps.webPushPublicKey : undefined;
  if (webPushPublicKey !== undefined && !isWebPushP256dh(webPushPublicKey)) {
    throw new Error("Invalid web push VAPID public key");
  }
  const parsedAccountOrigin = opts.accountAuth ? URL.parse(opts.accountAuth.origin) : null;
  if (opts.accountAuth?.bootstrapEmail !== undefined) {
    parseBootstrapEmail(opts.accountAuth.bootstrapEmail);
  }
  const parsedRelayOrigin = opts.origin ? URL.parse(opts.origin) : null;
  const allowLoopbackHttp = parsedAccountOrigin
    ? isRelayLoopback(parsedAccountOrigin.hostname)
    : parsedRelayOrigin
      ? isRelayLoopback(parsedRelayOrigin.hostname)
      : opts.hostname === undefined || isRelayLoopback(opts.hostname);
  const webOrigins = normalizeWebOrigins(
    [...(opts.webOrigins ?? []), ...(opts.accountAuth?.webOrigins ?? [])],
    { allowLoopbackHttp },
  );
  const corsEnabled = webOrigins.length > 0;
  const allowedCorsOrigins = new Set<string>([
    ...webOrigins,
    ...(opts.accountAuth ? [opts.accountAuth.origin] : []),
  ]);
  const allowedWsOrigins = new Set<string>([
    ...allowedCorsOrigins,
    ...(opts.origin ? [opts.origin.replace(/^ws/, "http")] : []),
  ]);
  const deletionFixture = pendingDeletionFixture === "loopback-fixture";
  if (deletionFixture && (opts.hostname !== "127.0.0.1" || opts.accountAuth || opts.origin)) {
    throw new Error("Thread deletion fixtures require a loopback server without production authentication");
  }
  if (opts.recoveryCheckpointPath !== undefined && (store instanceof PgStore ? !ownership : opts.hostname !== "127.0.0.1")) {
    throw new Error("Recovery rotation requires a single account writer or an isolated loopback fixture");
  }
  const deletionAccounts = new Set(opts.threadDeletionAccounts);
  const threadDeletion = (account: string) => deletionFixture || deletionAccounts.has(account);
  const stagingDeletion = opts.accountAuth?.stagingFixedOtp === true;
  const deletionEvidence = `SELECT 1 FROM thread_deletion_journal WHERE account = ?
    UNION ALL SELECT 1 FROM relay_blobs WHERE account = ? AND thread IS NOT NULL
    ${stagingDeletion ? `UNION ALL SELECT 1 FROM relay_accounts AS a JOIN "user" AS u ON u.id = a."userId"
      WHERE a."accountId" = ? AND a.disabled = 0 AND u.email = ? AND u."emailVerified" = TRUE` : ""}
    LIMIT 1`;
  async function retainThreadDeletion(account: string) {
    if (threadDeletion(account)) return;
    const values = stagingDeletion ? [account, account, account, stagingDeletionFixtureEmail] : [account, account];
    const enabled = store instanceof Store ? store.db.query(deletionEvidence).get(...values)
      : await pgOperation(store.db, function* (): Operation<boolean> {
        return (yield [deletionEvidence, ...values]).length > 0;
      }());
    // Keep scoped reads and replay available after first use. Fixed-OTP staging also opts its deletion fixture in.
    if (enabled) deletionAccounts.add(account);
  }
  const settings = store instanceof PgStore ? new PgAccountSettingsRelay(store.db)
    : new AccountSettingsRelay(store.db, sqliteListOf);
  const localActors = new InProcessActorHost();
  const actors: ActorHost = opts.actors ?? (cluster ? {
    run: (key, fn) => key.startsWith("acc:") ? cluster.actors.run(key.slice(4), fn) : localActors.run(key, fn),
  } : localActors);
  const yieldMs = ownership?.yieldMs ?? 15_000;
  const now = opts.now ?? Date.now;
  const rotation = new RotationPersistence(store, opts.recoveryCheckpointPath, cluster !== undefined);
  const recoveryLimits = new RecoveryRateLimits(now, cluster);
  const recoverySupport = new RecoverySupportCollections<WS>();
  const direct = opts.relayTransport;
  const relayKeys = direct && new RelayPublicKeys(direct.kid, direct.signingKey, direct.publicKeys);
  /** Admits `limit` events a minute for each key, counted over all replicas. */
  const requestWindow = (name: string, limit: number): (key: string) => boolean | Promise<boolean> => {
    if (cluster) {
      const window = cluster.window(name, limit);
      return async key => await window.take(key) === 0;
    }
    const window = new RateWindow(limit);
    return key => window.take(key, performance.now());
  };
  const tokenDeviceBudget = requestWindow("relay-token-device", 6);
  const tokenIpBudget = requestWindow("relay-token-ip", 240);
  // A daemon polls every 30 s. Leave room for reconnects and arrival jitter.
  const keyDeviceBudget = requestWindow("relay-key-device", 4);
  const keyIpBudget = requestWindow("relay-key-ip", 240);
  const ttl = opts.mailboxTtlMs ?? SEVEN_DAYS;
  const pageSize = opts.pageSize ?? PAGE;
  const metaLimits = { ...META_LIMITS, ...opts.metaLimits };
  if (Object.values(metaLimits).some(limit => !Number.isSafeInteger(limit) || limit < 1)) {
    throw new Error("invalid metadata retention limits");
  }
  const maxConnections = opts.maxConnections ?? 10_000;
  const maxTokenConnections = opts.maxTokenConnections ?? 64;
  const messageBudget = new MessageBudget(
    { perSecond: opts.messagesPerSecond ?? 30_000, burst: opts.messageBurst ?? 60_000 },
    { perSecond: opts.accountMessagesPerSecond ?? 250, burst: opts.accountMessageBurst ?? 500 },
  );
  // A machine that reconnects sends its whole outbox at once. Below its size the machine would never get past this.
  const maxPendingMessages = opts.maxPendingMessages ?? 256;
  const maxPendingBytes = opts.maxPendingBytes ?? 4 * MIB;
  const maxSubscriptions = opts.maxSubscriptions ?? 4096;
  const helloTimeoutMs = opts.helloTimeoutMs ?? 5000;
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 20_000;
  const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? 10_000;
  // Constant-time token check: compare fixed-length digests so neither content nor length leaks through timing.
  const tokenDigest = opts.devToken ? sha256(new TextEncoder().encode(opts.devToken)) : undefined;
  const tokenMatches = (candidate: string): boolean => {
    if (!tokenDigest) return false;
    const d = sha256(new TextEncoder().encode(candidate));
    let diff = 0;
    for (let i = 0; i < d.length; i++) diff |= d[i]! ^ tokenDigest[i]!;
    return diff === 0;
  };
  const devices = new Map<string, Set<WS>>(); // (account, device) -> sockets
  const accountSockets = new Map<string, Set<WS>>(); // account (or "" for dev) -> authenticated sockets
  const subscribers = new Map<string, Map<WS, Sub>>(); // account/thread -> socket -> subscription
  const deviceListSubscribers = new Map<string, Set<WS>>();
  const discoverySubscribers = new Map<string, Set<WS>>();
  const settingsSubs = new Map<string, Set<WS>>(); // account -> signed devices that requested account settings
  const lists = new Map<string, DeviceList>(); // cache of recently used verified device lists
  /**
   * What the last turns of an account with sockets here read from the store, so that a streamed reply does not wait for
   * queries. Everything that changes it runs in a turn of the account and calls `forget`, here and on other replicas.
   */
  interface Known { enabled?: true; list?: DeviceList; heads: Map<string, ThreadHead> }
  const known = new Map<string, Known>();
  const connections = new Set<WS>();
  const writes = new Set<Promise<unknown>>();
  const directAnswers = new Map<string, (ok: boolean) => void>();
  let accepting = true;
  let draining = false;
  /** False while another API works on this database, and until this one has caught up with it. */
  let serving = false;
  let activation: Promise<boolean> | undefined;
  let yieldUntil = 0;
  let databaseAnswers = true;
  /** True after this API failed to start working. It is not ready until it could, or until another API works. */
  let broken = false;
  let failures = 0;
  let retryAt = 0;
  let closingStore = false;
  let authenticated = 0;
  let devConnections = 0;
  let deviceOrdinal = 0;
  const deviceKey = (account: string | undefined, device: string) => `${account ?? ""}/${device}`;
  const socketsFor = (account: string | undefined, device: string) => devices.get(deviceKey(account, device)) ?? [];
  const socketsForAccount = (account: string | undefined) => accountSockets.get(account ?? "") ?? [];
  /** Nothing outside a turn: only there have the events of other replicas been handled. */
  const knownIn = (account: string): Known | undefined => {
    if (!accountSockets.has(account) || (cluster && !cluster.actors.holds(account))) return;
    let state = known.get(account);
    if (!state) known.set(account, state = { heads: new Map() });
    return state;
  };
  const forget = (account: string) => { known.delete(account); };
  const rememberHead = (state: Known | undefined, thread: string, head: ThreadHead) => {
    if (!state) return;
    state.heads.delete(thread);
    state.heads.set(thread, head);
    if (state.heads.size > 256) state.heads.delete(state.heads.keys().next().value!);
  };
  const flushDrainWaiters = (ws: WS) => {
    const waiters = ws.data.drainWaiters;
    if (!waiters?.length) return;
    delete ws.data.drainWaiters;
    for (const wake of waiters) wake();
  };
  const socketMatches = (ws: WS, account: string) => ws.data.mode === "dev" || ws.data.account === account;
  const threadKey = (ws: WS, thread: string) => `thr:${ws.data.account ? ws.data.account + "/" : ""}${thread}`;
  const stats = {
    connections_total: 0,
    connection_limit_total: 0,
    messages_total: 0,
    rate_limit_total: 0,
    subscription_limit_total: 0,
    websocket_overload_total: 0,
    hello_timeout_total: 0,
    heartbeat_timeout_total: 0,
    handler_errors_total: 0,
    checkpoints_total: 0,
    checkpoint_busy_total: 0,
    checkpoint_errors_total: 0,
  };

  const meter = new LoadMeter();
  const load = serverLoad(meter, () => ({ connections: connections.size, authenticated }), cluster);

  function trackWrite<T>(work: Promise<T>): Promise<T> {
    writes.add(work);
    const finish = () => { writes.delete(work); };
    void work.then(finish, finish);
    return work;
  }

  const mailboxActor = (account: string | undefined, device: string) =>
    account ? `acc:${account}` : `mbx:${deviceKey(account, device)}`;
  const threadActor = (ws: WS, thread: string) => ws.data.account ? `acc:${ws.data.account}` : threadKey(ws, thread);

  function runWrite<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    return trackWrite(actors.run(key, fn));
  }

  const isOpen = (ws: WS) => ws.readyState === 1 && !ws.data.closing;
  const canRead = (ws: WS) => accepting && serving && isOpen(ws);
  const blobs = opts.blobs && new BlobService(store.db, {
    ...opts.blobs, now, managed: threadDeletion, // Also without Redis two processes overlap during a deployment, and the new one must not reset an upload of the old one.
    replicated: cluster !== undefined || ownership !== undefined,
    async active({ account, device }) {
      return accepting && (await relayAccount(store, account))?.disabled === 0 && (await listOf(account)).isActive(device);
    },
  });
  const uploadNonces = new DeviceHttpAuthNonceCache(undefined, undefined, cluster);
  const uploadDeviceBudget = requestWindow("upload-device", 120);
  const uploadIpBudget = requestWindow("upload-ip", 600);
  const authenticateDevice = (origin: string | undefined, ip: string): DeviceHttpAuthenticator => async (req, rawBody, path) => {
    if (!origin || !accepting) return { ok: false, status: 401, code: "unauthorized" };
    if (!await uploadIpBudget(ip)) return { ok: false, status: 429, code: "rate_limited" };
    return verifyDeviceHttpAuth({
      header: req.headers.get("authorization"),
      method: req.method,
      path,
      origin,
      rawBody,
      now: now(),
      nonces: uploadNonces,
      async lookup(account, device) {
        return actors.run(`acc:${account}`, async () => {
          const registered = await relayAccount(store, account);
          if (!registered) return { ok: false, status: 401, code: "unauthorized" } as const;
          if (registered.disabled) return { ok: false, status: 403, code: "disabled" } as const;
          const list = await listOf(account);
          let member;
          try {
            member = list.requireKnown(device);
          } catch {
            return { ok: false, status: 401, code: "unauthorized" } as const;
          }
          if (member.revokedSeq !== undefined) return { ok: false, status: 403, code: "revoked" } as const;
          return {
            ok: true,
            publicKey: member.sign,
            onVerified: async () => {
              if (!await uploadDeviceBudget(deviceKey(account, device))) {
                return { ok: false, status: 429, code: "rate_limited" } as const;
              }
              await retainThreadDeletion(account);
            },
          } as const;
        });
      },
    });
  };
  const authenticateUploadDevice = (ip: string) => authenticateDevice(blobs?.uploadOrigin, ip);
  // The clients prove who they are for the origin of the uploads, so there is none without storage.
  const websites = blobs && opts.websites && new Websites(opts.websites, requestWindow("websites", 20));
  const purge = new ThreadPurge(store.db, now, blobs && opts.blobs && {
    hasLease: (account, blob) => blobs.hasLease(account, blob),
    delete: (key, signal) => opts.blobs!.objects.delete(key, signal, true),
  });
  function schedulePurge() {
    void trackWrite(purge.collect()).catch(() => { stats.handler_errors_total++; });
  }

  function closeSocket(ws: WS, code: number, reason: string, finalText?: string) {
    if (!isOpen(ws)) return;
    ws.data.closing = true;
    flushDrainWaiters(ws);
    try {
      if (finalText !== undefined) sendText(ws, finalText);
    } finally {
      ws.close(code, reason);
    }
  }
  function overload(ws: WS, reason: string) {
    stats.websocket_overload_total++;
    closeSocket(ws, 1013, reason);
  }

  function deferHeartbeat(ws: WS, at = performance.now()) {
    delete ws.data.pongBy;
    ws.data.nextPing = at + heartbeatIntervalMs;
  }

  function observeSendBuffer(ws: WS, at = performance.now()) {
    const bytes = ws.getBufferedAmount();
    const previous = ws.data.sendBuffer;
    if (bytes === 0) {
      if (previous) {
        delete ws.data.sendBuffer;
        // Data can still be in the kernel's send queue after Bun drains.
        deferHeartbeat(ws, at);
      }
      return;
    }
    delete ws.data.pongBy;
    if (!previous || bytes < previous.bytes) {
      ws.data.sendBuffer = { bytes, deadline: at + heartbeatTimeoutMs };
    } else {
      previous.bytes = bytes;
    }
  }

  function sendText(ws: WS, text: string) {
    // Observe any bytes drained before adding more. A refill between heartbeat ticks
    // can otherwise hide progress, and new queued bytes must not extend the deadline.
    if (ws.data.sendBuffer) observeSendBuffer(ws);
    opts.observeFrame?.("sent", text);
    const status = ws.send(text);
    if (status === -1 || ws.data.sendBuffer) observeSendBuffer(ws);
    return status;
  }

  const send = (ws: WS, msg: unknown): void => { must(ws, JSON.stringify(msg)); };
  const saveLastSeen = (account: string, device: string, at: number) => {
    void trackWrite(Promise.resolve(store.setLastSeen(account, device, at))).catch(() => { stats.handler_errors_total++; });
  };
  const presence = (account: string | undefined, device: string, online: boolean, at = now()) => {
    if (account) saveLastSeen(account, device, at);
    const text = JSON.stringify({ v: 0, t: "presence", device, online, lastSeen: at });
    for (const ws of socketsForAccount(account)) {
      if (!isOpen(ws)) continue;
      // Signed peers use presence changes to discard live direct capabilities.
      if (ws.data.mode === "device") must(ws, text);
      else if (ws.data.mode === "dev") sendText(ws, text);
    }
  };
  const headInfo = (h: { epoch: number; seq: number; hash: Uint8Array } | undefined) =>
    h ? { epoch: h.epoch, seq: h.seq, hash: Buffer.from(h.hash).toString("base64url") } : null;

  /**
   * Sends a message the client must not miss (records, page_end, meta, commands, mailbox_end) and reports
   * Bun's send status: -1 = queued under backpressure (the caller stops and waits for drain), 0 = dropped.
   * A drop would leave a gap or a falsely complete batch, so the socket is closed (1013, try again later);
   * the client reconnects and resumes from its own cursor, and unacked commands are redelivered.
   */
  const must = (ws: WS, text: string): "ok" | "pressure" | "dropped" => {
    if (!isOpen(ws)) return "dropped";
    const status = sendText(ws, text);
    if (status === 0) { overload(ws, "backpressure"); return "dropped"; }
    return status === -1 ? "pressure" : "ok";
  };
  /** Event-driven backpressure wait woken immediately by Bun's WebSocket `drain` callback. */
  async function waitDrain(ws: WS) {
    while (canRead(ws) && ws.getBufferedAmount() > 0) {
      await new Promise<void>(resolve => {
        const list = ws.data.drainWaiters ??= [];
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          const i = list.indexOf(finish);
          if (i >= 0) list.splice(i, 1);
          finish();
        }, 25);
        list.push(finish);
      });
    }
  }
  // ---- other replicas ----

  /** True when another replica has a socket of the account, or when this one cannot tell. */
  function hasRemoteSockets(account: string): boolean {
    const view = cluster!.bus.view(account);
    if (!view) return true;
    for (const { instance } of view.values()) if (instance !== cluster!.instance) return true;
    return false;
  }

  /** Lets the other replicas deliver a change to their sockets. Call it inside the account turn, after the commit. */
  function publish(account: string | undefined, event: RemoteEvent) {
    if (cluster && account && hasRemoteSockets(account)) void cluster.bus.publish(account, JSON.stringify(event));
  }

  const socketEntry = ({ meta }: Entry) => JSON.parse(meta) as SocketEntry;

  /** Sockets of one device on all replicas. */
  function registered(view: AccountView, device: string) {
    return [...view].flatMap(([connection, entry]) => {
      const socket = socketEntry(entry);
      return socket.device === device && socket.mode === "device" ? [{ ...socket, connection, instance: entry.instance }] : [];
    });
  }
  const accountView = async (account: string) => cluster!.bus.view(account) ?? await cluster!.bus.read(account);

  /**
   * Registers a socket before it is admitted, so that events which follow its first read reach it. Runs in the account
   * turn. False if the socket closed in the meantime.
   */
  async function register(ws: WS, account: string, device: string, mode: "device" | "recovery"): Promise<boolean> {
    if (!cluster) return true;
    const connection = crypto.randomUUID();
    await cluster.bus.join(account);
    let claimed: { gen: number } | undefined;
    try {
      const entry: SocketEntry = { device, mode, ready: false };
      claimed = await cluster.bus.claim(account, connection, JSON.stringify(entry));
    } finally {
      if (!claimed) cluster.bus.leave(account);
    }
    if (!claimed) return false;
    ws.data.registration = { connection, gen: claimed.gen };
    if (isOpen(ws) && connections.has(ws)) return true;
    // The close handler can have run before there was anything to remove.
    if (!connections.has(ws)) unregister(ws, account);
    return false;
  }

  function unregister(ws: WS, account: string) {
    const { registration } = ws.data;
    if (!cluster || !registration) return;
    delete ws.data.registration;
    void trackWrite(cluster.bus.release(account, registration.connection, registration.gen)
      .finally(() => cluster.bus.leave(account)));
  }

  /** A record or metadata event that does not follow the socket's position means that this replica missed something. */
  const missed = (ws: WS) => closeSocket(ws, 1012, "resync");

  async function onRemoteEvent(account: string, event: RemoteEvent): Promise<void> {
    const scope = (thread: string) => `thr:${account}/${thread}`;
    switch (event.t) {
      case "live":
        if (event.rec) known.get(account)?.heads.delete(event.thread);
        for (const [socket, state] of subscribers.get(scope(event.thread)) ?? []) {
          if (!state.live) continue;
          const { rec } = event;
          if (rec) {
            if (rec.epoch < state.epoch || (rec.epoch === state.epoch && rec.seq <= state.after)) continue;
            if (rec.epoch === state.epoch ? rec.seq !== state.after + 1 : rec.epoch !== state.epoch + 1 || rec.seq !== 1) {
              missed(socket);
              continue;
            }
          }
          if (must(socket, event.text) === "dropped") continue;
          if (rec) { state.epoch = rec.epoch; state.after = rec.seq; }
        }
        return;
      case "meta": return deliverMeta(scope(event.thread), event.thread, event.text, event.at, event.compacted);
      case "meta_upgrade": return requireMetadataUpgrades(scope(event.thread), event.thread);
      case "command": return deliverCommand(account, event.to, event.n, event.text);
      case "deletion": return deliverDeletion(account, event.row, await listOf(account));
      case "device": return deliverDevice(account, event);
      case "discovery": return broadcastAccount(account, event.text, undefined, "discs");
      case "setting":
        for (const socket of settingsSubs.get(account) ?? []) must(socket, event.text);
        return;
      case "grant":
        for (const socket of socketsFor(account, event.to)) must(socket, event.text);
        return;
      case "rotated": return deliverRotation(account, event.envelope);
      case "join":
        for (const socket of await sponsorSockets(account, event.notice.device)) must(socket, JSON.stringify(event.notice));
        return;
      case "disabled": return closeAccount(account);
      case "push_targets": return announcePushTargets(account, await listOf(account));
      case "push_superseded": return supersedePushWriters(account, event.device, event.ordinal);
      case "expired": return deliverExpired(account, event.items);
      case "support_request": return deliverSupportRequest(account, event.text, event.devices);
      case "support_response": return deliverSupportResponse(account, event.text);
    }
  }

  function onBusEvent(account: string, event: BusEvent, view: AccountView): void | Promise<void> {
    if (event.kind === "message") {
      if (event.from !== cluster!.instance) return onRemoteEvent(account, JSON.parse(event.body) as RemoteEvent);
      return;
    }
    const { device, mode } = socketEntry(event.entry);
    if (mode !== "device" || event.kind === "set") return;
    if (event.kind === "up") presence(account, device, true);
    else if (!registered(view, device).length) presence(account, device, false);
  }

  function onPeerMessage(from: string, body: string) {
    const message = JSON.parse(body) as DirectMessage | { p: "pair" };
    if (message.p === "pair") return void sharedPair?.receive(from, body);
    if (message.p === "direct_result") {
      directAnswers.get(message.id)?.(message.ok);
      return;
    }
    const { id, account, connection, raw } = message;
    const socket = [...socketsForAccount(account)].find(item => item.data.registration?.connection === connection);
    const ok = socket?.data.mailbox?.ready === true && isOpen(socket) &&
      forwardDirect(socket.getBufferedAmount(), raw.length, () => must(socket, raw));
    void cluster!.send(from, JSON.stringify({ p: "direct_result", id, ok } satisfies DirectMessage)).catch(() => {});
  }

  shared?.attach({
    event: onBusEvent,
    // The device resumes from its own cursors on a new connection, which reads PostgreSQL.
    resync(account) {
      forget(account);
      for (const ws of [...socketsForAccount(account)]) closeSocket(ws, 1012, "resync");
    },
    peer: onPeerMessage,
    membership(held) {
      // Other replicas may already treat these devices as offline, and would not tell this one about new data.
      if (held) return;
      known.clear();
      for (const ws of connections) closeSocket(ws, 1012, "coordination lost");
    },
  });

  /** Live fanout: only to subscribers that finished catch-up, so nobody sees a record before earlier ones. */
  const live = (thread: string, except: WS, text: string, rec?: { epoch: number; seq: number }) => {
    for (const [sub, state] of subscribers.get(threadKey(except, thread)) ?? []) {
      if (sub === except || !state.live) continue;
      if (must(sub, text) === "dropped") continue;
      if (rec) { state.epoch = rec.epoch; state.after = rec.seq; }
    }
    publish(except.data.account, { t: "live", thread, text, ...(rec && { rec: { epoch: rec.epoch, seq: rec.seq } }) });
  };

  function metaPageEnd(thread: string, id: string, after: MetaStreamCursor, next: MetaStreamCursor, head: MetaStreamCursor, count: number) {
    return JSON.stringify({ v: 0, t: "meta_page_end", thread, id, after, next, head, count });
  }

  function resetMetadata(ws: WS, thread: string, id: string, checkpoint?: MetaCheckpoint) {
    unwatchThread(ws, thread);
    send(ws, { v: 0, t: "meta_reset_required", thread, id, ...(checkpoint && { checkpoint }) });
  }

  function requireMetadataUpgrade(ws: WS, thread: string) {
    unwatchThread(ws, thread);
    send(ws, { v: 0, t: "error", code: "meta_upgrade_required", thread });
  }

  function resetBehindBase(ws: WS, thread: string, resume: MetaResume, checkpoint: MetaCheckpoint | null | undefined) {
    if (!checkpoint || resume.cursor.seq >= checkpoint.base.seq) return false;
    if (resume.compact) resetMetadata(ws, thread, resume.id, checkpoint);
    else requireMetadataUpgrade(ws, thread);
    return true;
  }

  /**
   * Sends the next metadata page, or makes the subscription live if the client has acknowledged everything. `records` is
   * the head up to which this turn sent the records. A thread that is being written to would never catch up if records
   * that came during the acknowledgement needed another one.
   */
  async function sendMetaPage(ws: WS, account: string, thread: string, sub: Sub, resume: MetaResume,
    records: { epoch: number; seq: number; hash: Uint8Array } | undefined): Promise<void> {
    const after = resume.cursor;
    const [checkpoint, head, page] = await Promise.all([store.metadata.checkpoint(account, thread),
      store.metadata.head(account, thread), store.metadata.page(account, thread, after.seq)]);
    if (resetBehindBase(ws, thread, resume, checkpoint)) return;
    if (resume.acked && equalMetaCursor(after, head)) {
      const marker = { v: 0, t: "meta_live", thread, id: resume.id, records: headInfo(records), meta: after };
      if (must(ws, JSON.stringify(marker)) !== "dropped") sub.live = true;
      return;
    }
    delete resume.acked;
    let next = after, bytes = 0, count = 0;
    for (const row of page) {
      bytes += Buffer.byteLength(row.envelope, "utf8");
      if (bytes > META_PAGE_BYTES) break;
      const sent = must(ws, row.envelope);
      if (sent === "dropped") return;
      next = { seq: row.seq, hash: row.hash };
      count++;
      if (sent === "pressure") break;
    }
    if (must(ws, metaPageEnd(thread, resume.id, after, next, head, count)) !== "dropped") resume.awaiting = next;
  }

  function requireMetadataUpgrades(scope: string, thread: string) {
    for (const [reader, sub] of subscribers.get(scope) ?? []) {
      if (sub.meta || (sub.resume && !sub.resume.compact)) requireMetadataUpgrade(reader, thread);
    }
  }

  function fanoutMeta(publisher: WS, thread: string, text: string, at: MetaStreamCursor | undefined, compacted: boolean): void {
    deliverMeta(threadKey(publisher, thread), thread, text, at, compacted, publisher);
    publish(publisher.data.account, { t: "meta", thread, text, ...(at && { at }), compacted });
  }

  function deliverMeta(scope: string, thread: string, text: string, at: MetaStreamCursor | undefined, compacted: boolean, publisher?: WS): void {
    for (const [peer, sub] of subscribers.get(scope) ?? []) {
      if (!sub.live) continue;
      const { resume } = sub;
      if (!publisher && resume && at) {
        if (at.seq <= resume.cursor.seq) continue;
        if (at.seq !== resume.cursor.seq + 1) { missed(peer); continue; }
      }
      if (!resume) {
        if (!compacted && peer !== publisher) must(peer, text);
      } else if (at && must(peer, text) !== "dropped" &&
          must(peer, metaPageEnd(thread, resume.id, resume.cursor, at, at, 1)) !== "dropped") {
        resume.cursor = at;
      }
    }
  }

  // ---- mailbox (§9) ----

  /**
   * Initial drain on connect, in FIFO (enqueue) order, then `mailbox_end` so the target knows it has every
   * queued command (in particular every `task_cancel`) before it starts any attempt (§8.1a). Delivery
   * markers are committed before anything is sent: they are the proof that `revoke` relies on (a chunk is
   * marked as a whole, so a command marked but not yet sent when the socket dies answers `already_delivered`,
   * which is the safe direction). Under backpressure the drain pauses until Bun's buffer drains; live
   * arrivals skip this socket until `drained`, so they cannot overtake the drain. `mailbox_end` is sent only
   * if every command before it was accepted by Bun; any drop closes the socket instead.
   */
  async function drain(ws: WS) {
    const mailbox = ws.data.mailbox;
    if (!mailbox) return;
    const { device, account } = mailbox;
    const key = mailboxActor(account, device);
    const current = () => canRead(ws) && ws.data.mailbox === mailbox;
    let cursor = 0, count = 0;
    for (;;) {
      const step = await actors.run(key, async () => {
        if (!current()) return "closed";
        const items = await store.pending(device, now(), account, cursor, MAILBOX_CHUNK);
        if (!current()) return "closed";
        const delivered = await store.markDelivered(items.map((i) => i.n), now());
        if (!current()) return "closed";
        for (const item of items) {
          cursor = item.n;
          if (delivered && !delivered.has(item.n)) continue;
          const st = must(ws, item.envelope);
          if (st === "dropped") return "closed";
          count++;
          if (st === "pressure") return "wait";
        }
        if (items.length === MAILBOX_CHUNK) return "more";
        if (must(ws, JSON.stringify({ v: 0, t: "mailbox_end", count })) === "dropped") return "closed";
        mailbox.ready = true;
        const { registration } = ws.data;
        if (cluster && account && registration) {
          const entry: SocketEntry = { device, mode: "device", ready: true };
          await cluster.bus.update(account, registration.connection, registration.gen, JSON.stringify(entry));
        }
        return "done";
      });
      if (step === "closed" || step === "done") return;
      if (step === "wait") await waitDrain(ws);
      else await Bun.sleep(0);
    }
  }

  async function onCommand(ws: WS, msg: Record<string, unknown>, raw: string) {
    let v;
    try { v = validated(raw, msg, parseCommand); } catch (e) { return send(ws, { v: 0, t: "error", code: errorCode(e), id: msg.id }); }
    const { env: cmd, text } = v;
    if (isDirectId(cmd.id) || isTerminalEnvelopeId(cmd.id)) return send(ws, { v: 0, t: "error", code: "invalid", id: cmd.id });
    if (cmd.from !== ws.data.device) return send(ws, { v: 0, t: "error", code: "from_mismatch", id: cmd.id });
    const { account } = ws.data;
    await runWrite(mailboxActor(account, cmd.to), async () => {
      if (!await canWrite(ws)) return;
      if (account) {
        try { (await listOf(account)).requireActive(cmd.to); } catch (error) {
          return send(ws, { v: 0, t: "error", id: cmd.id, to: cmd.to, code: errorCode(error) });
        }
      }
      const { result, n } = await store.enqueue(account ?? "", cmd.id, cmd.to, cmd.from, text, now(), ttl);
      if (result === "mailbox_full") return send(ws, { v: 0, t: "error", code: "mailbox_full", id: cmd.id, to: cmd.to });
      send(ws, { v: 0, t: "queued", id: cmd.id, ...(account ? { to: cmd.to } : {}), duplicate: result !== "queued", ...(result === "revoked" ? { revoked: true } : {}) });
      if (n === undefined) return;
      publish(account, { t: "command", to: cmd.to, n, text });
      await deliverCommand(account, cmd.to, n, text);
    });
  }

  async function deliverCommand(account: string | undefined, to: string, n: number, text: string) {
    // A socket still draining gets this command in FIFO order.
    const targets = [...socketsFor(account, to)].filter(s => s.data.mailbox?.ready && isOpen(s));
    if (!targets.length) return;
    // Not marked: revoked or acknowledged since then, possibly through another replica.
    const delivered = await store.markDelivered([n], now());
    if (delivered && !delivered.has(n)) return;
    for (const s of targets) must(s, text);
  }

  async function onDeviceDirect(ws: WS, msg: Record<string, unknown>, raw: string) {
    const { account, device, mode } = ws.data;
    if (mode !== "device" || !account) return send(ws, { v: 0, t: "error", code: "device_required" });
    let cmd: CommandEnvelope;
    try {
      if (Object.keys(msg).length !== 3 || Buffer.byteLength(raw) > MAX_DIRECT_BYTES) throw new ProtocolError("invalid", "invalid direct message");
      cmd = parseCommandEnvelope(msg.cmd);
      if ((!isDirectId(cmd.id) && !isTerminalEnvelopeId(cmd.id)) || JSON.stringify(msg) !== raw) throw new ProtocolError("invalid", "invalid direct message");
    } catch (error) {
      return send(ws, { v: 0, t: "error", code: errorCode(error) });
    }
    if (opts.relayTransport) {
      return send(ws, { v: 0, t: "error", code: "direct_unavailable", id: cmd.id,
        ...((ws.data.mailbox?.relayTransportVersion ?? 0) < 1 && { reason: "upgrade_required", minRelayTransportVersion: 1 }) });
    }
    if (cmd.from !== device) return send(ws, { v: 0, t: "error", code: "from_mismatch", id: cmd.id });
    const unavailable = () => send(ws, { v: 0, t: "error", code: "direct_unavailable", id: cmd.id });
    try {
      const list = await listOf(account);
      const from = list.requireActive(cmd.from);
      list.requireActive(cmd.to, from.role === "client" ? "machine" : "client");
    } catch {
      return unavailable();
    }
    const view = cluster?.bus.view(account);
    const remote = view && registered(view, cmd.to).filter(socket => socket.instance !== cluster!.instance);
    const recipients = [...socketsFor(account, cmd.to)].filter(socket => socket.data.mode === "device" && isOpen(socket));
    if (remote?.length) {
      const target = remote[0]!;
      if (recipients.length || remote.length !== 1 || !target.ready) return unavailable();
      return forwardRemoteDirect(ws, target, { account, raw }, unavailable);
    }
    const recipient = recipients[0];
    if (recipients.length !== 1 || !recipient?.data.mailbox?.ready ||
        !forwardDirect(recipient.getBufferedAmount(), raw.length, () => must(recipient, raw))) unavailable();
  }

  /** The other replica answers after it has put the frame in the recipient's bounded queue, or refused it. */
  function forwardRemoteDirect(ws: WS, target: { instance: string; connection: string }, frame: { account: string; raw: string }, unavailable: () => void) {
    if (directAnswers.size >= 1024) return unavailable();
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      directAnswers.delete(id);
      // The frame may have arrived. A disconnect tells the sender that the outcome is unknown; an error would invite a retry.
      closeSocket(ws, 1013, "direct outcome unknown");
    }, DIRECT_ANSWER_MS);
    const settle = (ok: boolean) => {
      clearTimeout(timer);
      if (directAnswers.delete(id) && !ok && isOpen(ws)) unavailable();
    };
    directAnswers.set(id, settle);
    cluster!.send(target.instance, JSON.stringify({ p: "direct", id, connection: target.connection, ...frame } satisfies DirectMessage))
      .then(listening => { if (!listening) settle(false); }, () => { /* Unknown: the timer decides. */ });
  }

  // ---- terminal thread deletion (§7.1) ----

  function sendDeletedThread(ws: WS, row: DeletionRow, list: DeviceList) {
    const member = list.get(ws.data.device!);
    const writer = readDeletionMarker(row.marker).writer;
    if (threadDeletion(list.account) && ws.data.mode === "device" && member && member.revokedSeq === undefined &&
        (member.device === writer || (member.role === "client" && ws.data.deletionReplay))) {
      must(ws, row.marker);
      return;
    }
    must(ws, JSON.stringify({ v: 0, t: "error", code: "thread_deleted" }));
  }

  function publishDeletion(account: string, row: DeletionRow, list: DeviceList) {
    deliverDeletion(account, row, list);
    publish(account, { t: "deletion", row: { position: row.position, digest: row.digest, marker: row.marker, state: row.state } });
  }

  function deliverDeletion(account: string, row: DeletionRow, list: DeviceList) {
    const entry = readDeletionMarker(row.marker);
    forget(account);
    for (const peer of socketsForAccount(account)) {
      const sub = peer.data.deletionReplay;
      if (!sub?.live || !canRead(peer) ||
          !list.isActive(peer.data.device!)) continue;
      if (sub.next + 1 !== row.position) {
        closeSocket(peer, 1012, "deletion journal changed");
        continue;
      }
      const page: ThreadDeletionsPage = {
        v: 0, t: "thread_deletions_page", id: sub.id, after: sub.next,
        next: row.position, head: row.position, entries: [entry],
      };
      if (must(peer, JSON.stringify(page)) !== "dropped") sub.next = row.position;
    }
    for (const peer of subscribers.get(`thr:${account}/${entry.thread}`)?.keys() ?? []) {
      unwatchThread(peer, entry.thread);
      sendDeletedThread(peer, row, list);
    }
  }

  async function onThreadDeletion(ws: WS, msg: Record<string, unknown>, raw: string) {
    const { account, device, mode } = ws.data;
    const reject = (code: string) => send(ws, { v: 0, t: "error", code });
    if (mode !== "device" || !account || !device) return reject("device_required");
    if (!threadDeletion(account)) return reject("unknown_type");
    await runWrite(`acc:${account}`, async () => {
      if (!await canWrite(ws) || !canRead(ws)) return;
      try {
        if (msg.t === "thread_deleted") {
          const install = () => store.deletions.install(account, device, msg, raw);
          const { row, inserted } = await (blobs ? blobs.serialize(account, install) : install());
          const marker = readDeletionMarker(row.marker);
          // Before any awaits or replay checks.
          forget(account);
          // Stop old readers and publish the committed marker in the account actor, even if the writer disconnected.
          if (inserted) publishDeletion(account, row, await listOf(account));
          must(ws, JSON.stringify(deletionReply(marker.thread, row)));
          if (inserted) schedulePurge();
        } else if (msg.t === "thread_delete_status") {
          const { env: query } = validated(raw, msg, parseThreadDeleteStatus);
          must(ws, JSON.stringify(await store.deletions.status(account, device, query)));
        } else {
          const { env: query } = validated(raw, msg, parseThreadDeletions);
          (await listOf(account)).requireActive(device, "client");
          const prior = ws.data.deletionReplay;
          if (prior?.id === query.id && (prior.live || prior.next !== query.after)) return reject("invalid");
          const page = await store.deletions.page(account, query);
          if (must(ws, JSON.stringify(page)) !== "dropped") {
            ws.data.deletionReplay = { id: page.id, next: page.next, live: page.next === page.head };
          }
        }
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        reject(error.code);
      }
    });
  }

  // ---- thread log (§3, §7) ----

  /** The thread's head, or its deletion. Reads that do not depend on each other share a round trip to the database. */
  async function readThread(account: string | undefined, thread: string) {
    const state = account ? knownIn(account) : undefined;
    const cached = state?.heads.get(thread);
    if (cached) return { head: cached };
    const [deleted, head] = await Promise.all([account ? store.deletions.lookup(account, thread) : undefined, store.head(thread, account)]);
    if (deleted) return { deleted };
    if (head) rememberHead(state, thread, head);
    return { head: head ?? undefined };
  }

  async function onRecord(ws: WS, msg: Record<string, unknown>, raw: string) {
    let v;
    try { v = validated(raw, msg, parseRecord); } catch (e) { return send(ws, { v: 0, t: "rejected", code: errorCode(e) }); }
    const { env: rec, text } = v;
    if (rec.author !== ws.data.device) return send(ws, { v: 0, t: "rejected", thread: rec.thread, epoch: rec.epoch, seq: rec.seq, code: "author_mismatch" });
    const account = ws.data.account;
    await followThread(ws, rec.thread, runWrite(threadActor(ws, rec.thread), async () => {
      if (!await canWrite(ws)) return;
      const { deleted, head } = await readThread(account, rec.thread);
      if (deleted) return send(ws, { v: 0, t: "rejected", thread: rec.thread, epoch: rec.epoch, seq: rec.seq, code: "thread_deleted" });
      const state = account ? knownIn(account) : undefined;
      const reject = (code: string) => {
        state?.heads.delete(rec.thread);
        send(ws, { v: 0, t: "rejected", thread: rec.thread, epoch: rec.epoch, seq: rec.seq, code, head: headInfo(head) });
      };
      if (!head) {
        if (account) {
          const pin = await store.genesisGrant(account, rec.thread);
          if (!pin) return reject("unknown_thread");
          const list = await listOf(account);
          try {
            const grant = verifyGrant(list, JSON.parse(pin), { activeSealer: true });
            if (rec.author !== grant.writer) return reject("not_writer");
            if (rec.key !== grant.key) return reject("unknown_key");
          } catch (e) { return reject(errorCode(e)); }
        }
        // Genesis: epoch 0, seq 1, prev = 32 zero bytes. Development sockets retain their legacy admission.
        if (rec.epoch !== 0) return reject("epoch_mismatch");
        const r = checkAppend({ seq: 0, hash: genesisHash() }, rec);
        if (!r.ok) return reject(r.code);
      } else {
        // Writer pinning (§1, §3.1): a thread has exactly one writer, the author of its genesis record.
        // Every later append, epoch switches included, must come from that device. The relay cannot
        // decrypt, so it relies on the cleartext `author` plus the socket binding above; changing a
        // thread's writer needs the signed device list (BOS-203) and is not possible in v0.
        if (rec.author !== head.writer) return reject("not_writer");
        if (rec.epoch === head.epoch) {
          const r = checkAppend(head, rec);
          if (!r.ok) return reject(r.code);
        } else if (rec.epoch === head.epoch + 1) {
          // Epoch switch (§7): seq 1 of e+1 must chain to the head of e; e is closed afterwards.
          const r = checkAppend({ seq: 0, hash: head.hash }, rec);
          if (!r.ok) return reject(r.code);
        } else {
          return reject(rec.epoch < head.epoch ? "epoch_closed" : "epoch_mismatch");
        }
      }
      const hash = recordHash(headerOf(rec), fromB64u(rec.ct), fromB64u(rec.sig));
      // Forgotten first, because a failed append can still have been committed.
      state?.heads.delete(rec.thread);
      await store.append(rec.thread, rec.epoch, rec.seq, hash, rec.author, text, now(), account);
      rememberHead(state, rec.thread, { epoch: rec.epoch, seq: rec.seq, hash, writer: rec.author });
      send(ws, { v: 0, t: "appended", thread: rec.thread, epoch: rec.epoch, seq: rec.seq });
      live(rec.thread, ws, text, rec);
    }));
  }

  /**
   * Catch-up (§7). The relay sends every page itself, from (epoch, after) through closed epochs to the head,
   * each followed by `page_end`. The subscriber is not live while it catches up: records appended meanwhile
   * are already persisted and are read by a later page. Each page is read and sent inside the thread actor,
   * so the page that reaches the head and the switch to live happen with no append in between. Result: the
   * subscriber sees strictly increasing seqs with no gaps and no duplicates across the handoff.
   * Backpressure: the cursor advances only past records Bun accepted. On -1 the page is cut short (its
   * `page_end` says how many records it carried) and paging resumes after the buffer drains; a drop (0)
   * closes the socket, and the client re-subscribes from its last applied seq.
   *
   * `start` belongs to the same turn as the first page. Every turn waits for the other turns of the account.
   */
  async function catchUp(ws: WS, thread: string, start: () => Promise<Sub | void>) {
    const key = threadActor(ws, thread);
    const account = ws.data.account;
    let sub: Sub | undefined;
    for (;;) {
      if (sub) {
        await Bun.sleep(0);
        if (!canRead(ws) || ws.data.subs.get(thread) !== sub) return;
        await opts.catchUpPause?.(thread);
        await waitDrain(ws);
      }
      const done = await actors.run(key, async () => {
        sub ??= await start() || undefined;
        if (!sub) return true;
        return sendRecordPage(sub);
      });
      if (done) return;
    }

    async function sendRecordPage(sub: Sub): Promise<boolean> {
      const current = () => canRead(ws) && ws.data.subs.get(thread) === sub;
      if (!current()) return true;
      const { deleted, head: stored } = await readThread(account, thread);
      if (deleted && account) {
        unwatchThread(ws, thread);
        sendDeletedThread(ws, deleted, await listOf(account));
        return true;
      }
      // A client may follow a verified thread grant before the writer commits genesis.
      const writer = stored?.writer ?? (account ? await store.threadGrantWriter(account, thread) : undefined);
      if (account && !writer) {
        unwatchThread(ws, thread);
        send(ws, { v: 0, t: "error", code: "wrong_account", thread });
        return true;
      }
      const list = account && writer ? await listOf(account) : undefined;
      const revokedWriter = writer !== undefined && list?.get(writer)?.revokedSeq !== undefined;
      let head: { epoch: number; seq: number; hash: Uint8Array } | undefined = stored;
      if (revokedWriter && stored) {
        const cutoff = list?.cutoff(stored.writer, thread);
        const hash = cutoff && account ? await store.recordHashAt(thread, cutoff.epoch, cutoff.seq, account) : undefined;
        head = cutoff && hash && b64u(hash) === cutoff.hash ? { ...cutoff, hash } : undefined;
      }
      const { epoch, after } = sub;
      const limit = head && epoch === head.epoch ? Math.min(pageSize, Math.max(0, head.seq - after)) : pageSize;
      const page = head && epoch <= head.epoch && limit ? await store.page(thread, epoch, after, limit, account) : [];
      let sent = 0, pressure = false;
      for (const r of page) {
        const st = must(ws, r.envelope);
        if (st === "dropped") return true;
        sub.after = r.seq; sent++;
        if (st === "pressure") { pressure = true; break; }
      }
      const atHead = !head || sub.epoch > head.epoch || (sub.epoch === head.epoch && sub.after >= head.seq);
      // A short page that was sent completely means the epoch is closed: continue in e+1 from 0.
      if (!atHead && !pressure && sent < pageSize) { sub.epoch += 1; sub.after = 0; }
      const end = { v: 0, t: "page_end", thread, epoch, after, count: sent, more: !atHead, head: headInfo(head) };
      if (must(ws, JSON.stringify(end)) === "dropped") return true;
      if (!atHead) return false;
      if (revokedWriter) {
        unwatchThread(ws, thread);
        return true;
      }
      if (sub.resume && account) await sendMetaPage(ws, account, thread, sub, sub.resume, head);
      else {
        sub.live = true;
        if (sub.meta) for (const m of await store.metaFor(thread, ws.data.account ?? null)) if (must(ws, m) === "dropped") return true;
      }
      return true;
    }
  }

  async function onSub(ws: WS, msg: Record<string, unknown>) {
    const { thread } = msg;
    if (!isId(thread)) return send(ws, { v: 0, t: "error", code: "invalid" });
    if ((msg.epoch !== undefined && !nonNegInt(msg.epoch)) || (msg.after !== undefined && !nonNegInt(msg.after))) {
      return send(ws, { v: 0, t: "error", code: "invalid", thread });
    }
    if (!canSubscribe(ws, { request: "sub", thread })) return;
    return catchUp(ws, thread, () => prepareSub(ws, msg, thread));
  }

  async function prepareSub(ws: WS, msg: Record<string, unknown>, thread: string) {
    if (!canRead(ws)) return;
    const { account, device, mode } = ws.data;
    const [{ deleted, head }, checkpoint] = await Promise.all([
      readThread(account, thread), account ? store.metadata.checkpoint(account, thread) : undefined,
    ]);
    if (deleted && account) {
      unwatchThread(ws, thread);
      return sendDeletedThread(ws, deleted, await listOf(account));
    }
    let resume: MetaResume | undefined;
    if (msg.metaResume !== undefined) {
      const request = msg.metaResume as Record<string, unknown> | null;
      if (mode !== "device" || !account || !device || msg.meta !== undefined || !request ||
          typeof request !== "object" || !isMetaSubscriptionId(request.id) || !Object.hasOwn(request, "after") ||
          Object.keys(request).length !== 2 + Number(request.reject === true) + Number(request.compact === true) ||
          (Object.hasOwn(request, "reject") && request.reject !== true) ||
          (Object.hasOwn(request, "compact") && request.compact !== true)) {
        return send(ws, { v: 0, t: "error", code: "invalid", thread });
      }
      if (!await store.hasThreadGrant(account, thread, device)) return send(ws, { v: 0, t: "error", code: "wrong_account", thread });
      let cursor;
      try { cursor = parseMetaStreamCursor(request.after); }
      catch { return send(ws, { v: 0, t: "error", code: "invalid", thread }); }
      const compact = !!blobs && request.compact === true && request.reject === true;
      if (checkpoint && !compact) return requireMetadataUpgrade(ws, thread);
      // Deliver the record prefix before a recoverable reset. A fresh client must have a
      // verified thread and record epoch before it can install the checkpoint's proofs.
      const behindBase = checkpoint && cursor.seq < checkpoint.base.seq;
      if (!behindBase && !await store.metadata.matches(account, thread, cursor)) return resetMetadata(ws, thread, request.id);
      resume = { id: request.id, cursor, reject: request.reject === true, compact };
    } else if (checkpoint && msg.meta === true) {
      return requireMetadataUpgrade(ws, thread);
    }
    // An explicit cursor always keeps its original catch-up semantics.
    let epoch = (msg.epoch as number | undefined) ?? 0;
    if (msg.epoch === undefined && msg.after === undefined) {
      const list = head && ws.data.account ? await listOf(ws.data.account) : undefined;
      epoch = head && list?.get(head.writer)?.revokedSeq !== undefined
        ? list.cutoff(head.writer, thread)?.epoch ?? 0 : head?.epoch ?? 0;
    }
    if (!canRead(ws) || !canSubscribe(ws, { request: "sub", thread })) return;
    const sub: Sub = { epoch, after: (msg.after as number | undefined) ?? 0, live: false, meta: msg.meta === true, ...(resume && { resume }) };
    const key = threadKey(ws, thread);
    if (!subscribers.has(key)) subscribers.set(key, new Map());
    subscribers.get(key)!.set(ws, sub); // a re-sub replaces (and stops) an earlier catch-up
    ws.data.subs.set(thread, sub);
    return sub;
  }

  async function onMetaPageAck(ws: WS, msg: Record<string, unknown>) {
    const { thread, id } = msg;
    const { account, mode } = ws.data;
    if (mode !== "device" || !account || !isId(thread) || !isMetaSubscriptionId(id) || Object.keys(msg).length !== 5) {
      return send(ws, { v: 0, t: "error", code: "invalid" });
    }
    let next;
    try { next = parseMetaStreamCursor(msg.next); }
    catch { return send(ws, { v: 0, t: "error", code: "invalid", thread }); }
    await catchUp(ws, thread, async () => {
      if (!canRead(ws)) return;
      const { deleted, head } = await readThread(account, thread);
      if (deleted) return send(ws, { v: 0, t: "error", code: "thread_deleted", thread });
      const sub = ws.data.subs.get(thread);
      const resume = sub?.resume;
      if (!sub || sub.live || !resume?.awaiting || resume.id !== id || !equalMetaCursor(resume.awaiting, next)) {
        send(ws, { v: 0, t: "error", code: "invalid", thread });
        return;
      }
      delete resume.awaiting;
      resume.cursor = next;
      resume.acked = true;
      if (head && (await listOf(account)).get(head.writer)?.revokedSeq !== undefined) {
        unwatchThread(ws, thread);
        return;
      }
      if (head && (head.epoch !== sub.epoch || head.seq !== sub.after)) return sub;
      await sendMetaPage(ws, account, thread, sub, resume, head);
    });
  }

  async function onMeta(ws: WS, msg: Record<string, unknown>, raw: string) {
    const wrapped = msg.t === "meta_publish";
    let proof;
    let publication: { id: string; since: MetaStreamCursor } | undefined;
    try {
      if (wrapped) {
        const { thread, id, since, envelope } = msg;
        if (Object.keys(msg).length !== 6 || JSON.stringify(msg) !== raw || !isId(thread) ||
            !isMetaSubscriptionId(id) || typeof envelope !== "string" || Buffer.byteLength(envelope) > MIB) {
          return send(ws, { v: 0, t: "error", code: "invalid" });
        }
        proof = validated(envelope, JSON.parse(envelope), parseMeta);
        if (proof.env.thread !== thread) return send(ws, { v: 0, t: "error", code: "invalid", thread });
        publication = { id, since: parseMetaStreamCursor(since) };
      } else {
        proof = validated(raw, msg, parseMeta);
      }
    } catch (e) { return send(ws, { v: 0, t: "error", code: errorCode(e) }); }
    const { env: meta, text } = proof;
    const { thread } = meta;
    await runWrite(threadActor(ws, thread), async () => {
      const { account } = ws.data;
      const sub = ws.data.subs.get(thread);
      const resume = sub?.resume;
      const reject = (code: string) => send(ws, { v: 0, t: "error", code, thread });
      if (!await canWrite(ws)) return;
      if (meta.author !== ws.data.device) return reject("author_mismatch");
      if (account && await store.deletions.lookup(account, thread)) return reject("thread_deleted");
      if (publication) {
        if (!account || !resume?.compact) return reject("meta_upgrade_required");
        if (resume.id !== publication.id || !sub?.live) return reject("invalid");
      }
      const digest = metaEnvelopeDigest(new TextEncoder().encode(text));
      const checkpoint = account && await store.metadata.checkpoint(account, thread);
      if (checkpoint && !publication) return reject("meta_upgrade_required");
      if (account) {
        const list = await listOf(account);
        try {
          authenticateMeta(meta, { thread, activeClientKey: author => list.requireActive(author, "client").sign });
        } catch (error) { return reject(errorCode(error)); }
        const head = await store.head(thread, account);
        if (!head || (resume && (!sub.live || !isOpen(ws) || !await store.hasThreadGrant(account, thread, meta.author)))) {
          return reject("wrong_account");
        }
        try { list.requireActive(head.writer, "machine"); }
        catch (error) { return reject(errorCode(error)); }
        const stored = resume && await store.metadata.receipt(account, thread, digest);
        if (stored) return send(ws, { v: 0, t: "meta_stored", thread, digest, at: stored, duplicate: true });
        if (publication) {
          const { since, id } = publication;
          if (checkpoint && since.seq < checkpoint.base.seq) {
            return send(ws, { v: 0, t: "meta_rejected", thread, id, digest, reason: "outcome_unknown" });
          }
          if (!await store.metadata.matches(account, thread, since)) return reject("invalid");
        }
        const key = await store.recordKey(account, thread, head.epoch, head.seq);
        if (!key) return reject("invalid");
        if (meta.key !== key) {
          if (resume?.reject && await store.wasThreadKeyApplied(account, thread, meta.author, meta.key, head.epoch)) {
            return send(ws, { v: 0, t: "meta_rejected", thread, id: resume.id, digest, reason: "stale_key" });
          }
          return reject("stale_key");
        }
      }
      const at = await store.addMeta(thread, text, now(), account ?? null, digest, metaLimits);
      if (at === "quota") return reject("quota");
      if (resume && at) send(ws, { v: 0, t: "meta_stored", thread, digest, at, duplicate: false });
      fanoutMeta(ws, thread, text, at, !!checkpoint);
    });
  }

  async function onMetaCheckpoint(ws: WS, msg: Record<string, unknown>, raw: string) {
    let checkpoint: MetaCheckpoint;
    try {
      if (JSON.stringify(msg) !== raw || (msg.t !== "meta_checkpoint" && Object.keys(msg).length !== 3)) {
        return send(ws, { v: 0, t: "error", code: "invalid" });
      }
      checkpoint = parseMetaCheckpoint(msg.t === "meta_checkpoint" ? msg : msg.checkpoint);
    } catch (error) { return send(ws, { v: 0, t: "error", code: errorCode(error) }); }

    const { thread, account, author, key, base, ckpt } = checkpoint;
    const reject = (code: string) => send(ws, { v: 0, t: "error", code, thread });
    const member = blobMember(ws);
    if (!blobs || member?.account !== account || member.device !== author) return reject("wrong_account");
    await runWrite(threadActor(ws, thread), async () => {
      if (!await canWrite(ws)) return;
      const list = await listOf(account);
      try { verifyMetaCheckpointSignature(checkpoint, list.requireActive(author, "client").sign); }
      catch (error) { return reject(errorCode(error)); }
      if (await store.deletions.lookup(account, thread)) return reject("thread_deleted");
      if (!await store.hasThreadGrant(account, thread, author)) return reject("wrong_account");
      if (msg.t === "meta_checkpoint_cancel") {
        if (!await blobs.cancelMetadataCheckpoint(checkpoint)) return reject("invalid");
        void trackWrite(blobs.collect()).catch(() => { stats.handler_errors_total++; });
        return send(ws, { v: 0, t: "meta_checkpoint_cancelled", thread, base });
      }
      const installed = await store.metadata.checkpoint(account, thread);
      if (msg.t === "meta_checkpoint" && installed?.sig === checkpoint.sig) {
        return send(ws, { v: 0, t: "meta_checkpoint_stored", thread, base });
      }
      if (!opts.metaPrune) return reject("meta_prune_disabled");
      const current = list.checkpoint();
      if (ckpt.account !== current.account || !equalMetaCursor(ckpt, current)) return reject("invalid");
      const head = await store.head(thread, account);
      if (!head || key !== await store.recordKey(account, thread, head.epoch, head.seq)) return reject("stale_key");
      if (msg.t === "meta_checkpoint_reserve") {
        const result = await blobs.reserveMetadataCheckpoint(checkpoint);
        if (typeof result === "string") {
          if (result === "busy") void trackWrite(blobs.collect()).catch(() => { stats.handler_errors_total++; });
          return reject(result);
        }
        return send(ws, { v: 0, t: "meta_checkpoint_reserved", thread, base, ...result });
      }

      const result = await blobs.installMetadataCheckpoint(checkpoint, metaLimits.checkpointAccountBytes);
      if (result !== "stored" && result !== "duplicate") return reject(result);
      if (result === "stored") {
        requireMetadataUpgrades(threadKey(ws, thread), thread);
        publish(account, { t: "meta_upgrade", thread });
        void trackWrite(blobs.collect()).catch(() => { stats.handler_errors_total++; });
      }
      send(ws, { v: 0, t: "meta_checkpoint_stored", thread, base });
    });
  }

  async function onFrame(ws: WS, msg: Record<string, unknown>, raw: string) {
    let v;
    try { v = validated(raw, msg, parseFrame); } catch (e) { return send(ws, { v: 0, t: "error", code: errorCode(e) }); }
    const { env, text } = v;
    if (env.author !== ws.data.device) return send(ws, { v: 0, t: "error", code: "author_mismatch", thread: env.thread });
    const { account } = ws.data;
    if (account && store instanceof PgStore) {
      // Most frames need nothing from the store. They only wait for what this socket sent before in the thread: behind
      // every other turn of the account a streamed reply would come in jerks. A deletion or revocation has emptied
      // `known`, or closed the readers' subscriptions, before a later frame could reach them.
      const { threadWork } = ws.data;
      if (threadWork.has(env.thread)) {
        const prior = threadWork.get(env.thread)!;
        const turn = prior.then(() => { if (!passFrame(ws, account, env, text)) return frameTurn(ws, env, text); });
        return followThread(ws, env.thread, turn);
      }
      if (passFrame(ws, account, env, text)) return;
    }
    await followThread(ws, env.thread, frameTurn(ws, env, text));
  }

  /** Lets later frames of this socket wait for `work`. */
  async function followThread(ws: WS, thread: string, work: Promise<unknown>): Promise<void> {
    const { threadWork } = ws.data;
    const settled = work.catch(() => {});
    threadWork.set(thread, settled);
    try { await work; } finally { if (threadWork.get(thread) === settled) threadWork.delete(thread); }
  }

  /** Sends a frame at once if the last turns showed that its author may write. */
  function passFrame(ws: WS, account: string, env: { thread: string; author: string }, text: string): boolean {
    if (!canRead(ws)) return true;
    const state = known.get(account);
    const writer = state?.heads.get(env.thread)?.writer;
    const list = store instanceof PgStore && !cluster ? lists.get(account) : state?.list;
    if (!state?.enabled || !list || !writer || ws.data.mode !== "device" || (cluster && !cluster.held())) return false;
    if (!list.isActive(writer) || !list.isActive(env.author)) return false;
    if (env.author !== writer && list.get(env.author)?.role === "machine") return false;
    live(env.thread, ws, text);
    return true;
  }

  function frameTurn(ws: WS, env: { thread: string; author: string }, text: string): Promise<void> {
    const { account } = ws.data;
    // Serialize ephemeral fanout with terminal admission, just like durable record/meta fanout.
    return actors.run(threadActor(ws, env.thread), async () => {
      if (!canRead(ws)) return;
      if (account) {
        const reject = (code: string) => send(ws, { v: 0, t: "error", code, thread: env.thread });
        if (!await canWrite(ws)) return;
        const { deleted, head } = await readThread(account, env.thread);
        if (deleted) return reject("thread_deleted");
        if (!head) return reject("wrong_account");
        const { writer } = head;
        const list = await listOf(account);
        if (!list.isActive(writer)) return reject("revoked_device");
        const author = list.requireActive(env.author);
        // Only the writer can send machine frames. Readers still verify the encrypted frame kind.
        if (author.role === "machine" && env.author !== writer) return reject("not_writer");
      }
      live(env.thread, ws, text); // ephemeral: subscribers still catching up do not get frames
    });
  }

  // ---- identity (§11): device list, discovery, key grants ----

  /**
   * The account's verified list. The relay checks the same chain rules as clients (it holds no secret to do so), which
   * keeps garbage out of the store; clients still verify everything themselves and never trust the relay's check.
   */
  function sqliteListOf(account: string): DeviceList {
    if (!(store instanceof Store)) throw new Error("SQLite store required");
    return cacheList(account, lists.get(account) ?? buildList(account, store.devEntries(account)));
  }

  function buildList(account: string, entries: Iterable<{ envelope: string }>): DeviceList {
    const list = new DeviceList(account);
    for (const row of entries) list.append(JSON.parse(row.envelope));
    return list;
  }

  async function listOf(account: string): Promise<DeviceList> {
    if (store instanceof Store) return sqliteListOf(account);
    if (cluster) {
      const state = knownIn(account);
      if (state?.list) return cacheList(account, state.list);
      const list = await currentListOf(account, store);
      if (state) state.list = list;
      return list;
    }
    const cached = lists.get(account);
    if (cached) return cacheList(account, cached);
    const entries = await store.devEntries(account);
    return cacheList(account, lists.get(account) ?? buildList(account, entries));
  }

  /** Another replica can append at any time. The cached prefix is verified already, so only the rows after it are checked. */
  async function currentListOf(account: string, store: PgStore): Promise<DeviceList> {
    const cached = lists.get(account);
    const { head } = cached ?? {};
    if (cached && head) {
      const [last, ...added] = await store.devEntries(account, head.seq - 1);
      if (last?.seq === head.seq && b64u(entryHash(JSON.parse(last.envelope))) === b64u(head.hash)) {
        if (!added.length) return cacheList(account, cached);
        const list = cached.clone();
        for (const row of added) list.append(JSON.parse(row.envelope));
        return cacheList(account, list);
      }
    }
    return cacheList(account, buildList(account, await store.devEntries(account)));
  }

  function cacheList(account: string, list: DeviceList): DeviceList {
    lists.delete(account);
    lists.set(account, list);
    if (lists.size > 4096) lists.delete(lists.keys().next().value!);
    return list;
  }
  // An admitted write may outlive its socket. Recheck authority at commit after any actor wait.
  async function canWrite(ws: WS): Promise<boolean> {
    const { account, device, mode } = ws.data;
    if (mode === "dev") return true;
    if (!account) return false;
    const state = knownIn(account);
    if (!state?.enabled) {
      if ((await relayAccount(store, account))?.disabled !== 0) return false;
      if (state) state.enabled = true;
    }
    const list = await listOf(account);
    if (mode === "recovery") {
      if (ws.data.recoveryGeneration === list.recoveryGeneration) return true;
      send(ws, { v: 0, t: "error", code: "stale_recovery_generation" });
      closeSocket(ws, 4401, "stale recovery generation");
      return false;
    }
    return mode === "device" && list.isActive(device!);
  }

  const devHead = (h: { seq: number; hash: Uint8Array } | null) => {
    return h ? { seq: h.seq, hash: Buffer.from(h.hash).toString("base64url") } : null;
  };
  function broadcastAccount(account: string, text: string, writer: WS | undefined, kind: "devs" | "discs") {
    const subscribers = kind === "devs" ? deviceListSubscribers : discoverySubscribers;
    for (const socket of subscribers.get(account) ?? []) {
      if (socket !== writer && (writer?.data.mode === "dev" ? socket.data.mode === "dev" : socket.data.mode !== "dev") &&
          (kind !== "discs" || socket.data.mode !== "recovery")) must(socket, text);
    }
  }
  function unwatchThread(ws: WS, thread: string) {
    ws.data.subs.delete(thread);
    const key = threadKey(ws, thread);
    const subscriptions = subscribers.get(key);
    subscriptions?.delete(ws);
    if (subscriptions?.size === 0) subscribers.delete(key);
  }
  async function releaseRevokedLiveSubscriptions(account: string, writer: string) {
    const prefix = `thr:${account}/`;
    for (const [scope, subscriptions] of subscribers) {
      if (!scope.startsWith(prefix)) continue;
      const thread = scope.slice(prefix.length);
      const authority = (await store.head(thread, account))?.writer ?? await store.threadGrantWriter(account, thread);
      if (authority !== writer) continue;
      for (const [reader, sub] of subscriptions) {
        // Catch-up will independently re-read the signed cutoff and end at that anchor.
        if (sub.live) unwatchThread(reader, thread);
      }
    }
  }
  function canSubscribe(ws: WS, target: { request: "sub"; thread: string } | { request: "devs" | "discs" | "accts"; account: string }): boolean {
    const exists = target.request === "sub" ? ws.data.subs.has(target.thread) : ws.data.accounts.has(target.account);
    if (exists || ws.data.subs.size + ws.data.accounts.size < maxSubscriptions) return true;
    stats.subscription_limit_total++;
    send(ws, { v: 0, t: "error", code: "subscription_limit", ...target });
    return false;
  }
  function watch(ws: WS, account: string, kind: "devs" | "discs" | "accts") {
    const subscribers = { devs: deviceListSubscribers, discs: discoverySubscribers, accts: settingsSubs }[kind];
    if (!subscribers.has(account)) subscribers.set(account, new Set());
    subscribers.get(account)!.add(ws);
    const watched = ws.data.accounts.get(account) ?? {};
    watched[kind] = true;
    ws.data.accounts.set(account, watched);
  }

  function unwatch(ws: WS, subscribers: Map<string, Set<WS>>, account: string) {
    const sockets = subscribers.get(account);
    sockets?.delete(ws);
    if (sockets?.size === 0) subscribers.delete(account);
  }
  /**
   * Sends one page of stored texts and reports how far it got. Like catch-up (§7), a page stops early when Bun reports
   * backpressure (`more: true`, the client asks again from `next`); a dropped send closes the socket (1013).
   */
  function sendPage<T extends { envelope: string }>(ws: WS, rows: Iterable<T>) {
    let count = 0;
    let last: T | undefined;
    for (const r of rows) {
      if (count === pageSize) return { count, last, more: true };
      const st = must(ws, r.envelope);
      if (st === "dropped") return;
      last = r;
      count++;
      if (st === "pressure") return { count, last, more: true };
    }
    return { count, last, more: false };
  }
  const reqInt = (v: unknown) => v === undefined || nonNegInt(v);

  async function onDevice(ws: WS, msg: Record<string, unknown>, raw: string) {
    let v;
    try { v = validated(raw, msg, parseDevice); } catch (e) { return send(ws, { v: 0, t: "rejected", code: errorCode(e) }); }
    const { env, text } = v;
    const reject = (code: string) => send(ws, { v: 0, t: "rejected", account: env.account, seq: env.seq, code });
    if (!socketMatches(ws, env.account)) return reject("wrong_account");
    if (env.op === "recovery_rotate") return reject("recovery_rotate_only");
    if (ws.data.mode !== "dev") {
      if (env.author !== ws.data.device) return reject("author_mismatch");
      if (ws.data.mode === "recovery" && env.op === "revoke") return reject("recovery_only");
      if (env.seq === 1) return reject("registration_required");
    } else if (await relayAccount(store, env.account)) {
      return reject("wrong_account");
    }
    await runWrite(`acc:${env.account}`, async () => {
      if (!await canWrite(ws)) return;
      // Registration can claim a legacy account while an actor write is pending.
      if (ws.data.mode === "dev" && await relayAccount(store, env.account)) return reject("wrong_account");
      const previous = await listOf(env.account);
      const list = previous.clone();
      try {
        const recipients = env.op === "key_active" ? await store.accountGrantRecipients(env.account, env.key) : undefined;
        list.append(env, { checkKeyActivation() {
          if (!recipients || !recipients.has(env.account) || list.active().some(device => !recipients.has(device.device))) {
            throw new ProtocolError("missing_grants", "activation requires grants to every active device and the escrow");
          }
        } });
      } catch (e) {
        return send(ws, { v: 0, t: "rejected", account: env.account, seq: env.seq, code: errorCode(e), head: devHead(list.head) });
      }
      const revoked = env.op === "revoke" && ws.data.account ? env.device : undefined;
      let expired;
      try {
        expired = store instanceof PgStore
          ? await store.devAppendAndExpire(env.account, env.seq, entryHash(env), text, now(), revoked)
          : store.db.transaction(() => {
            store.devAppend(env.account, env.seq, entryHash(env), text, now());
            return revoked ? store.expireDevice(env.account, revoked, now()) : [];
          })();
      } catch (e) { lists.delete(env.account); forget(env.account); throw e; }
      cacheList(env.account, list);
      recoverySupport.clearAccount(env.account);
      send(ws, { v: 0, t: "dev_appended", account: env.account, seq: env.seq });
      const revokedMachine = revoked !== undefined && list.get(revoked)?.role === "machine";
      const change = { t: "device" as const, text, ...(revoked && { revoked }), revokedMachine };
      if (ws.data.mode !== "dev") publish(env.account, change);
      await deliverDevice(env.account, change, ws);
      if (ws.data.mode === "recovery" && env.op === "add" && push) {
        await push.notifyAccountClients(env.account, list, "account_recovery", env.device).catch(() => { stats.handler_errors_total++; });
      }
      if (revoked) {
        if (push) await push.revoke(env.account, revoked).catch(() => { stats.handler_errors_total++; });
        if (expired.length) publish(env.account, { t: "expired", items: expired.map(({ id, sender, recipient }) => ({ id, sender, recipient })) });
        deliverExpired(env.account, expired);
      }
    });
  }

  async function deliverDevice(account: string, { text, revoked, revokedMachine }: Extract<RemoteEvent, { t: "device" }>, writer?: WS) {
    forget(account);
    if (!writer) recoverySupport.clearAccount(account);
    if (revoked) {
      for (const socket of socketsFor(account, revoked)) {
        closeSocket(socket, 4403, "revoked", revokedMachine ? text : undefined);
      }
    }
    broadcastAccount(account, text, writer, "devs");
    if (revoked && revokedMachine) await releaseRevokedLiveSubscriptions(account, revoked);
  }

  function deliverExpired(account: string | undefined, items: readonly { id: string; sender: string; recipient: string }[]) {
    for (const { id, sender, recipient } of items) {
      for (const socket of socketsFor(account, sender)) send(socket, { v: 0, t: "expired", id, ...(account ? { to: recipient } : {}) });
    }
  }

  /** `devs {account, after}`: one page of entries after `after`, then `devs_end {more, head}`. Watching starts at the last page. */
  async function onDevices(ws: WS, msg: Record<string, unknown>) {
    const { account } = msg;
    if (!isAccountId(account) || !reqInt(msg.after)) return send(ws, { v: 0, t: "error", code: "invalid" });
    if (!socketMatches(ws, account) || (ws.data.mode === "dev" && await relayAccount(store, account))) {
      return send(ws, { v: 0, t: "error", code: "wrong_account", account });
    }
    const after = (msg.after as number | undefined) ?? 0;
    await actors.run(`acc:${account}`, async () => {
      if (!canRead(ws) || (ws.data.mode === "dev" && await relayAccount(store, account)) ||
          !canSubscribe(ws, { request: "devs", account })) return;
      if (ws.data.mode === "recovery" && !await canWrite(ws)) return;
      const p = sendPage(ws, await store.devEntries(account, after, pageSize + 1));
      if (!p) return;
      // A previously subscribed socket may page again from an older cursor.
      // Stop the live feed until it has reached the end of the ordered list.
      if (p.more) {
        unwatch(ws, deviceListSubscribers, account);
        const watched = ws.data.accounts.get(account);
        if (watched) delete watched.devs;
      } else {
        watch(ws, account, "devs");
      }
      const next = p.last?.seq ?? after;
      send(ws, { v: 0, t: "devs_end", account, after, count: p.count, next, more: p.more, head: devHead(await store.devHead(account)) });
    });
  }

  async function onDiscovery(ws: WS, msg: Record<string, unknown>, raw: string) {
    let v;
    try { v = validated(raw, msg, parseDisc); } catch (e) { return send(ws, { v: 0, t: "rejected", code: errorCode(e) }); }
    const { env, text } = v;
    const reject = (code: string) => send(ws, { v: 0, t: "rejected", account: env.account, author: env.author, seq: env.seq, code });
    if (!socketMatches(ws, env.account)) return reject("wrong_account");
    if (env.author !== ws.data.device) return reject("author_mismatch");
    await runWrite(`acc:${env.account}`, async () => {
      if (!await canWrite(ws)) return;
      if (ws.data.mode === "dev" && await relayAccount(store, env.account)) return reject("wrong_account");
      const list = await listOf(env.account);
      try { verifyDiscovery(list, env); } catch (e) { return reject(errorCode(e)); }
      if (env.key !== list.accountKeyForPublication(ws.data.mode === "dev")) return reject("stale_key");
      if (env.seq <= await store.discSeq(env.account, env.author)) return reject("stale");
      if (await store.discPut(env.account, env.author, env.seq, text, now()) === false) return reject("stale");
      send(ws, { v: 0, t: "disc_stored", account: env.account, author: env.author, seq: env.seq });
      broadcastAccount(env.account, text, ws, "discs");
      publish(ws.data.account, { t: "discovery", text });
    });
  }

  /**
   * `discs {account, after?}` (`after` = last author seen): one page, then `discs_end {count, next, more}`. Records are
   * updated in place, so an author already paged could change before the next page; the socket therefore watches the
   * account from the first page on (inside the same actor step, so no update falls between) and receives such updates
   * live. Readers keep the highest seq per author and drop the rest.
   */
  async function onDiscoveries(ws: WS, msg: Record<string, unknown>) {
    const { account } = msg;
    if (!isAccountId(account) || (msg.after !== undefined && !isId(msg.after))) return send(ws, { v: 0, t: "error", code: "invalid" });
    if (!socketMatches(ws, account) || (ws.data.mode === "dev" && await relayAccount(store, account))) {
      return send(ws, { v: 0, t: "error", code: "wrong_account", account });
    }
    const after = (msg.after as string | undefined) ?? "";
    await actors.run(`acc:${account}`, async () => {
      if (!canRead(ws) || (ws.data.mode === "dev" && await relayAccount(store, account)) ||
          !canSubscribe(ws, { request: "discs", account })) return;
      watch(ws, account, "discs");
      const p = sendPage(ws, await store.discAll(account, after, pageSize + 1));
      if (!p) return;
      const next = p.last?.author ?? after;
      send(ws, { v: 0, t: "discs_end", account, count: p.count, next, more: p.more });
    });
  }

  async function onAccountSetting(ws: WS, msg: Record<string, unknown>, text: string) {
    const { account } = msg;
    if (!isAccountId(account)) return send(ws, { v: 0, t: "rejected", code: "invalid" });
    const reject = (code: string) => send(ws, { v: 0, t: "rejected", account, code });
    if (ws.data.mode !== "device" || ws.data.account !== account) return reject("wrong_account");
    await runWrite(`acc:${account}`, async () => {
      if (!await canWrite(ws)) return;
      let result;
      try { result = await settings.append({ account, device: ws.data.device! }, text); } catch (e) {
        if (!(e instanceof ProtocolError)) throw e;
        return reject(e.code);
      }
      const { envelope: { author, key, slot, rev }, cursor, status } = result;
      send(ws, { v: 0, t: "acct_stored", account, author, key, slot, rev, cursor, duplicate: status === "duplicate" });
      if (status !== "stored") return;
      for (const socket of settingsSubs.get(account) ?? []) if (socket !== ws) must(socket, result.text);
      publish(account, { t: "setting", text: result.text });
    });
  }

  /** Join live updates in the same actor step as the first page so no replacement falls between. */
  async function onAccountSettings(ws: WS, msg: Record<string, unknown>) {
    const { account, after } = msg;
    if (!isAccountId(account) || Object.keys(msg).some((key) => !["v", "t", "account", "after"].includes(key))) {
      return send(ws, { v: 0, t: "error", code: "invalid" });
    }
    if (ws.data.mode !== "device" || ws.data.account !== account) {
      return send(ws, { v: 0, t: "error", code: "wrong_account", account });
    }
    await actors.run(`acc:${account}`, async () => {
      if (!canRead(ws) || !await canWrite(ws) || !canSubscribe(ws, { request: "accts", account })) return;
      let page;
      try { page = await settings.page({ account, device: ws.data.device! }, after); } catch (e) {
        if (!(e instanceof ProtocolError)) throw e;
        return send(ws, { v: 0, t: "error", account, code: e.code });
      }
      watch(ws, account, "accts");
      const sent = sendPage(ws, page.rows);
      if (!sent) return;
      send(ws, { v: 0, t: "accts_end", account, count: sent.count, next: sent.last?.cursor ?? page.next, more: sent.more || page.more });
    });
  }

  async function onGrant(ws: WS, msg: Record<string, unknown>, raw: string) {
    let v;
    try { v = validated(raw, msg, parseGrantEnv); } catch (e) { return send(ws, { v: 0, t: "rejected", code: errorCode(e) }); }
    const { env, text } = v;
    const ref = { scope: env.scope, key: env.key, to: env.to };
    if (env.author !== ws.data.device) return send(ws, { v: 0, t: "rejected", ...ref, code: "author_mismatch" });
    await runWrite(`acc:${env.account}`, async () => {
      if (!await canWrite(ws)) return;
      if (!socketMatches(ws, env.account) || (ws.data.mode === "dev" && await relayAccount(store, env.account))) {
        return send(ws, { v: 0, t: "rejected", ...ref, code: "wrong_account" });
      }
      // Sealer signature by an active device, and the key's authority (writer commitment within any cutoff, or the
      // list's account key entry), before anything is stored.
      try {
        const list = await listOf(env.account);
        verifyGrant(list, env, { activeSealer: true });
        if (ws.data.account && env.to !== env.account) list.requireActive(env.to);
      } catch (e) { return send(ws, { v: 0, t: "rejected", ...ref, code: errorCode(e) }); }
      const threadKey = !isAccountId(env.scope);
      const selfPin = ws.data.account && threadKey && env.key === "k1" && env.author === env.writer && env.to === env.writer;
      if (selfPin && env.fromEpoch !== 0) return send(ws, { v: 0, t: "rejected", ...ref, code: "invalid" });
      let result;
      try {
        result = await store.grantWithCommit(env.account, env.scope, env.key, env.to, env.author, text, now(),
          threadKey ? env.commit : undefined,
          selfPin ? { writer: env.writer, tnonce: env.tnonce, commit: env.commit } : undefined,
          env.recoveryGeneration);
      } catch (error) {
        if (error instanceof ProtocolError) return send(ws, { v: 0, t: "rejected", ...ref, code: error.code });
        throw error;
      }
      if (result === "key_conflict" || result === "stale_recovery_generation") {
        return send(ws, { v: 0, t: "rejected", ...ref, code: result });
      }
      send(ws, { v: 0, t: "granted", ...ref, duplicate: result === "duplicate" });
      if (result === "stored" && (ws.data.account || !isAccountId(env.to))) {
        for (const socket of socketsFor(ws.data.account, env.to)) if (socket !== ws) must(socket, text);
        publish(ws.data.account, { t: "grant", to: env.to, text });
      }
    });
  }

  /** `grants {to?, scope?, after?}`: one page of grants after row `after`, then `grants_end {count, next, more}`. */
  async function onGrants(ws: WS, msg: Record<string, unknown>) {
    const to = msg.to ?? ws.data.device;
    if (to !== ws.data.device || (isAccountId(to) && ws.data.mode !== "recovery") ||
        (msg.scope !== undefined && !isId(msg.scope)) || !reqInt(msg.after)) {
      return send(ws, { v: 0, t: "error", code: "invalid" });
    }
    const after = (msg.after as number | undefined) ?? 0;
    const sendGrants = async () => {
      if (!canRead(ws) || !await canWrite(ws)) return;
      const rows = ws.data.mode === "dev" ? await publicDevGrants(to as string, msg.scope as string | undefined, after)
        : await store.grantsFor(to as string, {
          ...(ws.data.account ? { account: ws.data.account } : {}),
          ...(msg.scope !== undefined ? { scope: msg.scope as string } : {}), after, limit: pageSize + 1,
        });
      const p = sendPage(ws, rows);
      if (!p) return;
      send(ws, { v: 0, t: "grants_end", to, ...(msg.scope !== undefined && { scope: msg.scope }), count: p.count, next: p.last?.n ?? after, more: p.more });
    };
    if (ws.data.account) return actors.run(`acc:${ws.data.account}`, sendGrants);
    return sendGrants();
  }

  async function publicDevGrants(to: string, scope: string | undefined, after: number) {
    const rows = [];
    for (const row of await store.grantsFor(to, { ...(scope !== undefined ? { scope } : {}), after })) {
      if (!await relayAccount(store, row.account)) rows.push(row);
      if (rows.length > pageSize) break;
    }
    return rows;
  }

  function rateLimited(ws: WS) {
    stats.rate_limit_total++;
    closeSocket(ws, 1013, "message rate limit");
  }

  const pairLimit = Math.max(2, Math.floor(maxConnections / 4));
  const pairHooks: PairHooks<WS> = {
    send, forward: must, close: closeSocket,
    ended(rv) { void trackWrite(Promise.resolve(announcements.dropByRv(rv))).catch(() => { stats.handler_errors_total++; }); },
  };
  const sharedPair = cluster && new SharedPairings<WS>(cluster, store, now, pairLimit, helloTimeoutMs, pairHooks);
  const pair = sharedPair ?? new Pairings<WS>(store, now, pairLimit, helloTimeoutMs, send, must, closeSocket, rv => { void announcements.dropByRv(rv); });
  const announcements = cluster
    ? sharedJoinAnnouncements(cluster, now, (rv, expiresAt) => pair.announcementStatus(rv, expiresAt))
    : localJoinAnnouncements(now, (rv, expiresAt) => pair.announcementStatus(rv, expiresAt));

  const sponsorSockets = async (account: string, except?: string) => (await listOf(account)).active("client").flatMap(member =>
    member.device === except ? [] : [...socketsFor(account, member.device)]
      .filter(ws => ws.data.mode === "device" && isOpen(ws)));
  async function sponsorOnline(account: string, except?: string): Promise<boolean> {
    if (!cluster) return (await sponsorSockets(account, except)).length > 0;
    const [list, view] = [await listOf(account), await accountView(account)];
    return list.active("client").some(member => member.device !== except && registered(view, member.device).length > 0);
  }

  function deliverRotation(account: string, envelope: string) {
    forget(account);
    recoverySupport.clearAccount(account);
    for (const peer of socketsFor(account, account)) {
      send(peer, { v: 0, t: "error", code: "stale_recovery_generation" });
      closeSocket(peer, 4401, "stale recovery generation");
    }
    for (const peer of deviceListSubscribers.get(account) ?? []) {
      if (peer.data.mode === "device") must(peer, envelope);
    }
  }

  async function rotateRecovery(req: Request, ip: string, webSession: () => Promise<{ userId: string; createdAt: number } | null>) {
    const ipRetry = await recoveryLimits.take("rotate", "ip", ip);
    if (ipRetry !== undefined) return recoveryError("rate_limited", 429, ipRetry, now());
    const body = await readRecoveryBody(req);
    if (body instanceof Response) return body;

    let entry;
    try {
      entry = parseDevice(body.entry);
      if (entry.op !== "recovery_rotate") return recoveryError("invalid", 400);
    } catch (error) { return recoveryError(errorCode(error), 400); }
    const { account } = entry;
    if (!await relayAccount(store, account)) return recoveryError("unauthorized", 401);
    const retry = await recoveryLimits.take("rotate", "account", account);
    if (retry !== undefined) return recoveryError("rate_limited", 429, retry, now());
    const envelope = canonicalize(entry);
    const hash = entryHash(entry);
    const head = { seq: entry.seq, hash: b64u(hash) };
    const receipt = (duplicate: boolean) => Response.json({ head, duplicate }, { headers: { "Cache-Control": "no-store" } });
    return runWrite(`acc:${account}`, async () => {
      if (!accepting) return recoveryError("unavailable", 503);
      if (await store.isRecoveryAborted(account, entry.seq, hash)) return recoveryError("aborted", 409);
      const prior = await store.devEntry(account, entry.seq);
      if (prior && canonicalize(JSON.parse(prior.envelope)) === envelope) return receipt(true);
      const session = await webSession();
      const registration = await relayAccount(store, account);
      if (!session || registration?.userId !== session.userId) return recoveryError("unauthorized", 401);
      if (registration.disabled) return recoveryError("disabled", 403);
      const at = now();
      if (!Number.isSafeInteger(session.createdAt) || session.createdAt > at || at - session.createdAt > 300_000) {
        return recoveryError("reauth_required", 401);
      }
      const current = await listOf(account);
      if (prior || !current.head || entry.seq !== current.head.seq + 1 || entry.prev !== b64u(current.head.hash)) {
        return recoveryError("seq_conflict", 409);
      }
      if (current.recoveryGeneration >= 64) return recoveryError("rotation_limit", 409);
      const devices = current.active().map(device => device.device).sort();
      if (devices.length > MAX_RECOVERY_SUPPORT) return recoveryError("support_limit", 400);
      if (devices.length !== body.support.length) return recoveryError("invalid_support", 400);
      try {
        const first = parseRecoveryRotationSupport(body.support[0]);
        if (first.expiresAt <= at) return recoveryError("support_expired", 400);
        const expected = { client: entry.author, nonce: first.nonce,
          ckpt: { account, seq: current.head.seq, hash: b64u(current.head.hash) }, expiresAt: first.expiresAt };
        for (const [index, raw] of body.support.entries()) {
          const support = verifyRecoveryRotationSupport(current, raw, expected, at);
          if (support.device !== devices[index]) return recoveryError("invalid_support", 400);
        }
      } catch { return recoveryError("invalid_support", 400); }
      const updated = current.clone();
      try { updated.append(entry); } catch (error) { return recoveryError(errorCode(error), 400); }
      let outcome;
      try { outcome = await rotation.commit(entry, hash, envelope, at); }
      catch (error) {
        if (isNotServing(error)) throw error;
        // The independent witness can be ahead after an ambiguous database commit.
        // Prevent further operations until both copies are verified again.
        // With several replicas the witness itself refuses any other rotation of this account.
        if (!cluster) pauseForRecovery();
        return recoveryError("unavailable", 503);
      }
      if (outcome !== "stored") return recoveryError(outcome, outcome === "disabled" ? 403 : 409);
      cacheList(account, updated);
      await accounts?.pruneVaults(account, updated.recoveryGeneration).catch(() => { stats.handler_errors_total++; });
      deliverRotation(account, envelope);
      publish(account, { t: "rotated", envelope });
      return receipt(false);
    });
  }

  async function abortRecovery(req: Request, ip: string) {
    const ipRetry = await recoveryLimits.take("abort", "ip", ip);
    if (ipRetry !== undefined) return recoveryError("rate_limited", 429, ipRetry, now());
    const body = await readRecoveryAbortBody(req);
    if (body instanceof Response) return body;

    let abort;
    try {
      abort = parseRecoveryRotationAbort(body);
    } catch (error) { return recoveryError(errorCode(error), 400); }
    const { entry } = abort;
    const { account } = entry;
    if (!await relayAccount(store, account)) return recoveryError("unauthorized", 401);
    const retry = await recoveryLimits.take("abort", "account", account);
    if (retry !== undefined) return recoveryError("rate_limited", 429, retry, now());
    const envelope = canonicalize(entry);
    const hash = entryHash(entry);
    return runWrite(`acc:${account}`, async () => {
      if (closingStore || !rotation.available) return recoveryError("unavailable", 503);
      const current = await listOf(account);
      try {
        verifyRecoveryRotationAbort(current, abort);
      } catch {
        return recoveryError("unauthorized", 401);
      }
      let outcome;
      try { outcome = await rotation.abort(entry, hash, envelope, now()); }
      catch (error) {
        if (isNotServing(error)) throw error;
        // The independent witness can be ahead after an ambiguous database write.
        // Prevent further operations until both copies are verified again.
        // With several replicas the witness itself refuses any other rotation of this account.
        if (!cluster) pauseForRecovery();
        return recoveryError("unavailable", 503);
      }
      return Response.json(outcome, { headers: { "Cache-Control": "no-store" } });
    });
  }

  const createAccounts = () => opts.accountAuth ? relayAccounts(store, {
    ...opts.accountAuth,
    ...(webOrigins.length > 0 && { webOrigins }),
  }, {
    listOf, now, load: load.read,
    ...(cluster && { cluster }),
    ...(webPushPublicKey && { webPushPublicKey }),
    redeemCloudTicket: async (ticket, device) => cloud?.redeem(ticket, device),
    withAccount: (account, fn) => runWrite(`acc:${account}`, fn),
    recovery: {
      configured: () => rotation.configured,
      available: () => rotation.available,
      rotate: rotateRecovery,
      abort: abortRecovery,
    },
    sponsorOnline: account => sponsorOnline(account),
    sponsorReachable: async account => {
      if (await sponsorOnline(account)) return true;
      if (!push) return false;
      const list = await listOf(account);
      return push.hasNotificationTargets(account, list);
    },
    async announce(account, notice, claim) {
      const room = await pair.announcementStatus(notice.rv, notice.expiresAt);
      if (room) return room;
      const online = await sponsorOnline(account, notice.device);
      const list = await listOf(account);
      const hasPushTargets = push ? await push.hasNotificationTargets(account, list, notice.device) : false;
      if (!online && !hasPushTargets) return "no_sponsor";
      const rejected = await claim();
      if (rejected) return rejected;
      if (await pair.announcementStatus(notice.rv, notice.expiresAt) !== undefined) return "expired";
      await announcements.enqueue(account, notice);
      for (const ws of await sponsorSockets(account, notice.device)) must(ws, JSON.stringify(notice));
      publish(account, { t: "join", notice });
      if (push && hasPushTargets) {
        const activePush = push;
        await withPushAccount(account, ({ enabled, list: currentList }) => {
          if (enabled) return activePush.notifyAccountClients(account, currentList, "device_join", notice.device);
        });
      }
    },
    async notifyReset(account) {
      try { await push?.notifyAccountClients(account, await listOf(account), "account_recovery"); }
      catch { stats.handler_errors_total++; }
    },
    async disable(account) {
      // Close the sockets first. They must not depend on the shared state being reachable.
      publish(account, { t: "disabled" });
      closeAccount(account);
      await announcements.clear(account);
    },
  }) : undefined;
  function closeAccount(account: string) {
    recoverySupport.clearAccount(account);
    forget(account);
    for (const ws of [...socketsForAccount(account)]) closeSocket(ws, 4403, "disabled");
  }
  function withPushAccount<T>(account: string, fn: (state: { enabled: boolean; list: DeviceList }) => T | Promise<T>) {
    return runWrite(`acc:${account}`, async () => {
      const registered = await relayAccount(store, account);
      const list = await listOf(account);
      return fn({ enabled: accepting && registered?.disabled === 0, list });
    });
  }
  let accounts: ReturnType<typeof createAccounts>;
  let push: RelayPush | undefined;
  let cloud: CloudMachines | undefined;
  let initialized = false;

  async function initialize() {
    if (accounts) await accounts.prepareAgain();
    else {
      accounts = createAccounts();
      await accounts?.ready;
    }
    if (opts.cloudMachines && opts.accountAuth) {
      cloud ??= new CloudMachines(opts.cloudMachines, cloudMachineStore(store), {
        relay: opts.accountAuth.origin.replace(/^http/, "ws"), now,
        budget: requestWindow("cloud-machines", 120),
        isClient: async (account, device) => {
          const member = (await listOf(account)).get(device);
          return member?.role === "client" && member.revokedSeq === undefined;
        },
        enabled: async account => (await relayAccount(store, account))?.disabled === 0,
        background: work => { void trackWrite(work).catch(() => { stats.handler_errors_total++; }); },
      });
    }
    await rotation.verify();
    await purge.reconcile();
    // A request can be waiting for this. The object store is slower than the database, and nothing depends on it.
    if (ownership) void trackWrite(blobs?.collect() ?? Promise.resolve()).catch(() => { stats.handler_errors_total++; });
    else await blobs?.collect();
    if (push) return;
    if (opts.push && pushAnyEnabled) {
      const next = new RelayPush(store, opts.push, now, withPushAccount, work => {
        void trackWrite(work).catch(() => { stats.handler_errors_total++; });
      }, opts.allowLoopbackWebPush ?? false, cluster);
      await next.ready;
      push = next;
    }
  }

  function welcome(ws: WS, device: string, mode: "dev" | "device" | "recovery", account?: string, relayTransportVersion?: number,
    recoveryGeneration?: number, role?: "client" | "machine") {
    if (ws.data.mode || !canRead(ws)) return false;
    delete ws.data.challenge;
    ws.data.device = device;
    if (account) ws.data.account = account;
    ws.data.mode = mode;
    if (mode === "recovery") ws.data.recoveryGeneration = recoveryGeneration ?? 0;
    if (mode !== "recovery") ws.data.mailbox = { account, device, relayTransportVersion, ready: false };
    if (mode === "device") ws.data.deviceOrdinal = ws.data.registration?.gen ?? ++deviceOrdinal;
    deferHeartbeat(ws);
    authenticated++;
    if (mode === "dev") devConnections++;
    const key = deviceKey(account, device);
    if (!devices.has(key)) devices.set(key, new Set());
    devices.get(key)!.add(ws);
    const accKey = account ?? "";
    if (!accountSockets.has(accKey)) accountSockets.set(accKey, new Set());
    accountSockets.get(accKey)!.add(ws);
    const online = new Set<string>();
    if (mode !== "recovery") for (const socket of socketsForAccount(account)) {
      if (socket.data.mode === mode && isOpen(socket)) online.add(socket.data.device!);
    }
    const view = mode === "device" && account ? cluster?.bus.view(account) : undefined;
    for (const entry of view?.values() ?? []) {
      const socket = socketEntry(entry);
      if (socket.mode === "device") online.add(socket.device);
    }
    const direct = opts.relayTransport;
    const advertisePush = role === "machine" ? pushAnyEnabled : Boolean(pushCaps?.apns);
    send(ws, { v: 0, t: "welcome", device, online: [...online], ...(mode === "device" && {
      metaResume: true, metaReject: true, maxSubscriptions,
      ...(push && pushCaps && {
        ...(advertisePush && { push: true }),
        ...(pushCaps.fcm && { pushFcm: true }),
        ...(pushCaps.web && {
          pushWeb: true,
          ...(webPushPublicKey && { webPushPublicKey }),
        }),
      }),
      ...(blobs && { metaCompact: true }),
      attachments: blobs !== undefined,
      ...(account && threadDeletion(account) && { threadDelete: true }),
      ...(direct && { relayTransport: true, relayOrigin: direct.origin, minRelayTransportVersion: 1 }),
    }) });
    // Registration has told every socket but this one, which was not admitted yet.
    if (cluster && mode === "device") send(ws, { v: 0, t: "presence", device, online: true, lastSeen: now() });
    else if (mode !== "recovery") presence(account, device, true);
    if (mode === "device" && account) {
      void listOf(account).then(async list => {
        if (!isOpen(ws) || !list.isActive(device) || list.get(device)?.role !== "client") return;
        for (const notice of await announcements.live(account)) {
          if (notice.device !== device) must(ws, JSON.stringify(notice));
        }
      }).catch(() => {});
    }
    return true;
  }

  function recoveryRateError(ws: WS, retryAt: number, handshake: boolean) {
    send(ws, { v: 0, t: "error", code: "rate_limited", retryAt });
    if (handshake) closeSocket(ws, 1013, "recovery admission limited");
  }

  const validGeneration = (value: unknown): value is number => nonNegInt(value) && value >= 1 && value <= 64;

  async function openRecoveryChallenge(ws: WS, msg: Record<string, unknown>, invalid: (code: string) => void) {
    const { account, device } = msg;
    const ipRetry = await recoveryLimits.take("handshake", "ip", ws.data.ip);
    if (ipRetry !== undefined) {
      const accountRetry = isAccountId(account) ? await recoveryLimits.check("handshake", "account", account) : undefined;
      return recoveryRateError(ws, Math.max(ipRetry, accountRetry ?? 0), true);
    }
    const hasCapability = Object.hasOwn(msg, "recoveryRotationV1");
    const versioned = msg.recoveryRotationV1 === true;
    if (!isAccountId(account) || account !== device || (hasCapability && !versioned) ||
        Object.keys(msg).length !== (versioned ? 6 : 5)) return invalid("recovery_upgrade_required");
    if (versioned && !rotation.available) return invalid("recovery_upgrade_required");
    if (ws.data.openingRecovery) return invalid("unauthorized");
    ws.data.openingRecovery = true;
    await actors.run(`acc:${account}`, async () => {
      if (!canRead(ws) || ws.data.challenge || !ws.data.openingRecovery) return;
      const registered = await relayAccount(store, account);
      if (registered) {
        const retry = await recoveryLimits.take("handshake", "account", account);
        if (retry !== undefined) return recoveryRateError(ws, retry, true);
      }
      if (!registered && (versioned || rotation.available)) return invalid("recovery_upgrade_required");
      const generation = registered ? (await listOf(account)).recoveryGeneration : 0;
      if (versioned !== (generation !== 0)) return invalid("recovery_upgrade_required");
      if (!canRead(ws) || performance.now() >= ws.data.helloBy) return invalid("unauthorized");
      const value = { nonce: b64u(crypto.getRandomValues(new Uint8Array(32))), relay: ws.data.relay, at: now() };
      ws.data.challenge = { account, device, mode: "recovery", value, recoveryGeneration: generation };
      ws.data.helloBy = performance.now() + CHALLENGE_TTL_MS;
      send(ws, { v: 0, t: "challenge", ...value, ...(versioned && { generation }) });
    });
  }

  async function authenticate(ws: WS, msg: Record<string, unknown>, invalid: (code: string) => void) {
    const challenge = ws.data.challenge;
    if (challenge) {
      const { account, device, mode, value, recoveryGeneration } = challenge;
      const rotated = mode === "recovery" && recoveryGeneration !== undefined && recoveryGeneration > 0;
      if (mode === "recovery") {
        const ipRetry = await recoveryLimits.take("handshake", "ip", ws.data.ip);
        if (ipRetry !== undefined) {
          return recoveryRateError(ws, Math.max(ipRetry, (await recoveryLimits.check("handshake", "account", account)) ?? 0), true);
        }
      }
      // Not a failed sign-in: older web clients can send a command while their signature is still being checked.
      if (challenge.verifying && msg.t !== "auth") return closeSocket(ws, 1013, "not ready");
      if (challenge.verifying || performance.now() >= ws.data.helloBy) return invalid("unauthorized");
      // Claim the socket before awaiting its account actor or database. The challenge
      // still identifies the only handshake that can admit this connection.
      challenge.verifying = true;
      const signature = msg.sig;
      const current = () => canRead(ws) && ws.data.challenge === challenge;
      const enrolled = await actors.run(`acc:${account}`, async () => {
        if (!current()) return;
        const registered = await relayAccount(store, account);
        if (!registered) return invalid("unauthorized");
        if (mode === "recovery") {
          const retry = await recoveryLimits.take("handshake", "account", account);
          if (retry !== undefined) return recoveryRateError(ws, retry, true);
          if (rotated ? !validGeneration(msg.generation) || Object.keys(msg).length !== 4
            : Object.hasOwn(msg, "generation") || Object.keys(msg).length !== 3) return invalid("recovery_upgrade_required");
        } else if (Object.keys(msg).length !== 3) return invalid("unauthorized");
        if (msg.t !== "auth" || typeof signature !== "string" || signature.length !== 86) return invalid("unauthorized");
        const list = await listOf(account);
        if (mode === "recovery" && list.recoveryGeneration !== recoveryGeneration) return invalid("stale_recovery_generation");
        if (rotated && msg.generation !== recoveryGeneration) return invalid("unauthorized");
        let role: "client" | "machine" | undefined;
        try {
          const member = mode === "device" ? list.requireKnown(device) : undefined;
          role = member?.role;
          const key = member?.sign ?? list.accountKeys.root;
          const digest = rotated ? recoveryAuthV1Digest({ ...value, account, generation: recoveryGeneration })
            : relayAuthDigest(account, device, value, mode);
          if (!ed25519Verify(key, digest, fromB64u(signature))) return invalid("unauthorized");
          if (registered.disabled) return closeSocket(ws, 4403, "disabled");
          if (member?.revokedSeq !== undefined) return closeSocket(ws, 4403, "revoked");
        } catch {
          return invalid("unauthorized");
        }
        if (mode === "device" && current()) await retainThreadDeletion(account);
        if (!current()) return;
        if (performance.now() >= ws.data.helloBy) return invalid("unauthorized");
        if (!await register(ws, account, device, mode === "recovery" ? mode : "device") || !current()) return;
        return welcome(ws, device, mode, account, challenge.relayTransportVersion, recoveryGeneration, role);
      });
      if (enrolled && mode === "device") return drain(ws);
      return;
    }

    if (msg.t !== "hello" || performance.now() >= ws.data.helloBy) return invalid("unauthorized");
    if (ws.data.openingRecovery) return invalid("unauthorized");
    if (msg.mode === "recovery") return openRecoveryChallenge(ws, msg, invalid);
    if (msg.mode === "pair" && Object.keys(msg).length === 3) {
      if (!pair.admit(ws)) return closeSocket(ws, 1013, "pair connection limit");
      ws.data.mode = "pair";
      deferHeartbeat(ws);
      return;
    }
    if (typeof msg.token === "string" && tokenMatches(msg.token) && isId(msg.device) && Object.keys(msg).length === 4) {
      if (devConnections >= maxTokenConnections) {
        stats.connection_limit_total++;
        return closeSocket(ws, 1013, "token connection limit");
      }
      if (!messageBudget.take(undefined, performance.now())) return rateLimited(ws);
      if (welcome(ws, msg.device, "dev")) return drain(ws);
      return;
    }
    const { account, device, mode, relayTransportVersion } = msg;
    const versioned = nonNegInt(relayTransportVersion) && relayTransportVersion > 0;
    if (!isAccountId(account) || typeof device !== "string" || Object.keys(msg).length !== (versioned ? 6 : 5) ||
        mode !== "device" || !isDeviceId(device)) return invalid("unauthorized");
    const value = { nonce: b64u(crypto.getRandomValues(new Uint8Array(32))), relay: ws.data.relay, at: now() };
    ws.data.challenge = { account, device, mode, value, ...(versioned && { relayTransportVersion }) };
    ws.data.helloBy = performance.now() + CHALLENGE_TTL_MS;
    send(ws, { v: 0, t: "challenge", ...value });
  }

  async function onRelayCredentialRequest(ws: WS, msg: Record<string, unknown>, raw: string) {
    const { mailbox, mode, ip } = ws.data;
    const error = (code: string) => send(ws, { v: 0, t: "error", code });
    if (Object.keys(msg).length !== 2 || JSON.stringify(msg) !== raw) return error("invalid");
    if (mode !== "device" || !mailbox?.account) return error("device_required");
    const { account, device, relayTransportVersion } = mailbox;
    if (!mailbox.ready) return error("not_ready");
    if (!direct || !relayKeys) return error("direct_unavailable");
    if ((relayTransportVersion ?? 0) < 1) {
      return send(ws, { v: 0, t: "error", code: "direct_unavailable", reason: "upgrade_required", minRelayTransportVersion: 1 });
    }
    const keyRequest = msg.t === "relay_keys_request";
    const deviceBudget = keyRequest ? keyDeviceBudget : tokenDeviceBudget;
    const ipBudget = keyRequest ? keyIpBudget : tokenIpBudget;
    if (!await deviceBudget(deviceKey(account, device)) || !await ipBudget(ip)) return error("rate_limited");
    const current = () => canRead(ws) && ws.data.mailbox === mailbox && mailbox.ready;
    await actors.run(`acc:${account}`, async () => {
      if (!current()) return;
      if ((await relayAccount(store, account))?.disabled !== 0) return closeSocket(ws, 4403, "disabled");
      const member = (await listOf(account)).get(device);
      if (!member || member.revokedSeq !== undefined) return closeSocket(ws, 4403, "revoked");
      if (!current()) return;
      if (keyRequest) {
        if (member.role !== "machine") return error("not_machine");
        return send(ws, { v: 0, t: "relay_keys", keys: relayKeys.published });
      }
      if (!relayKeys.canSign) return error("direct_unavailable");
      const iat = Math.floor(now() / 1000);
      const token = issueRelayAccessToken({ iss: direct.issuer, aud: direct.origin, account, device,
        role: member.role, pub: b64u(member.sign), iat, exp: iat + 120 }, direct.kid, direct.signingKey);
      send(ws, { v: 0, t: "relay_token", token });
    });
  }

  async function onRecoverySupport(ws: WS, msg: Record<string, unknown>, text: string, bytes: number) {
    const { account, device, mode, ip } = ws.data;
    const kind = msg.t === "recovery_rotation_support_request" ? "request" : "response";
    const fail = (code: string) => send(ws, { v: 0, t: "error", code });
    const limit = await recoveryLimits.take(kind, "ip", ip);
    if (limit !== undefined) {
      const accountRetry = account === undefined ? undefined : await recoveryLimits.check(kind, "account", account);
      return recoveryRateError(ws, Math.max(limit, accountRetry ?? 0), false);
    }
    if (bytes > 2048) return fail("too_large");
    if (!rotation.available) return fail("recovery_upgrade_required");
    if (mode !== "device" || !account || !device) return fail("unauthorized");
    const retry = await recoveryLimits.take(kind, "account", account);
    if (retry !== undefined) return recoveryRateError(ws, retry, false);
    if (JSON.stringify(msg) !== text) return fail("invalid");
    await actors.run(`acc:${account}`, async () => {
      if (!canRead(ws) || !await canWrite(ws)) return;
      const list = await listOf(account);
      const at = now();
      try {
        if (kind === "request") {
          const request = verifyRecoveryRotationSupportRequest(list, msg, at);
          if (request.client !== device) return fail("unauthorized");
          const active = list.active();
          if (active.length > MAX_RECOVERY_SUPPORT) return fail("support_limit");
          const identities = active.map(member => member.device);
          if (!recoverySupport.start(request, ws, identities, at)) return;
          const elsewhere: string[] = [];
          for (const id of identities) {
            const target = id === device ? ws : supportSocket(account, id);
            if (target) must(target, text);
            else elsewhere.push(id);
          }
          if (elsewhere.length) publish(account, { t: "support_request", text, devices: elsewhere });
          return;
        }
        if (Object.keys(msg).length !== 3) return fail("invalid");
        const support = parseRecoveryRotationSupport(msg.support);
        if (support.account !== account || support.device !== device) return fail("unauthorized");
        const collection = recoverySupport.get(account, support.client, support.nonce, at);
        if (!collection) return publish(account, { t: "support_response", text });
        if (!canRead(collection.requester) || !collection.waiting.has(device)) return;
        verifyRecoveryRotationSupport(list, support, collection.request, at);
        collection.waiting.delete(device);
        must(collection.requester, text);
      } catch (error) { fail(errorCode(error)); }
    });
  }

  function supportSocket(account: string, device: string) {
    const peers = [...socketsFor(account, device)].filter(peer => peer.data.mode === "device" && isOpen(peer));
    return peers.find(peer => peer.data.mailbox?.ready) ?? peers[0];
  }

  function deliverSupportRequest(account: string, text: string, devices: string[]) {
    const view = cluster!.bus.view(account)!;
    for (const id of devices) {
      // A device can have sockets on several replicas. All of them pick the same one.
      const sockets = registered(view, id);
      if ((sockets.find(socket => socket.ready) ?? sockets[0])?.instance !== cluster!.instance) continue;
      const target = supportSocket(account, id);
      if (target) must(target, text);
    }
  }

  async function deliverSupportResponse(account: string, text: string) {
    const support = parseRecoveryRotationSupport((JSON.parse(text) as { support: unknown }).support);
    const at = now();
    const collection = recoverySupport.get(account, support.client, support.nonce, at);
    if (!collection || !canRead(collection.requester) || !collection.waiting.has(support.device)) return;
    // The other replica checked the sender. The signature is checked where the request is known.
    try { verifyRecoveryRotationSupport(await listOf(account), support, collection.request, at); } catch { return; }
    if (collection.waiting.delete(support.device)) must(collection.requester, text);
  }

  /** Only a successful registration supersedes older signed sockets of the same device. They may still use other operations. */
  function supersedePushWriters(account: string, device: string, ordinal: number) {
    for (const socket of socketsFor(account, device)) {
      if (socket.data.deviceOrdinal !== undefined && socket.data.deviceOrdinal < ordinal) socket.data.pushWriterSuperseded = true;
    }
  }

  function announcePushTargets(account: string, list: DeviceList) {
    for (const machine of list.active("machine")) {
      for (const socket of socketsFor(account, machine.device)) send(socket, { v: 0, t: "push_targets_changed" });
    }
  }

  async function dispatch(ws: WS, text: string, bytes: number): Promise<void> {
    const invalid = (code: string) => {
      send(ws, { v: 0, t: "error", code });
      if (!ws.data.mode) {
        delete ws.data.challenge;
        closeSocket(ws, 4401, "unauthorized");
      }
    };

    if (!ws.data.mode && bytes > 1024 &&
        (opts.devToken === undefined || ws.data.challenge || /"mode"\s*:\s*"recovery"/.test(text))) {
      return invalid("too_large");
    }
    if (bytes > 2048 && /"t"\s*:\s*"recovery_rotation_support_(?:request|response)"/.test(text)) return invalid("too_large");
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(text); } catch { return invalid("invalid_json"); }
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return invalid("invalid");
    if (bytes > MIB && (ws.data.mode !== "device" || msg.t !== "meta_publish")) {
      return closeSocket(ws, 1009, "message too large");
    }
    if (msg.v !== 0) return invalid("unsupported_version");
    if (!ws.data.mode) return authenticate(ws, msg, invalid);
    if (msg.t === "relay_token_request" || msg.t === "relay_keys_request") return onRelayCredentialRequest(ws, msg, text);
    if (ws.data.mode === "pair") return trackWrite(pair.message(ws, msg, text));
    if (ws.data.mode === "recovery" && msg.t !== "dev" && msg.t !== "devs" && msg.t !== "grants") return invalid("recovery_only");
    if (msg.t === "recovery_rotation_support_request" || msg.t === "recovery_rotation_support_response") {
      return onRecoverySupport(ws, msg, text, bytes);
    }
    if (typeof msg.t === "string" && BLOB_OPERATIONS.has(msg.t)) {
      if (!blobs) {
        const known = typeof msg.id === "string" && msg.id.length >= 1 && msg.id.length <= 128;
        return known ? void send(ws, { v: 0, t: "rejected", id: msg.id, code: "storage_unavailable" }) : invalid("unknown_type");
      }
      const member = blobMember(ws);
      const handle = async () => {
        const reply = await blobs.handle(member, msg);
        if (canRead(ws)) send(ws, reply);
      };
      // Keep GET URL delivery and short reservation/touch requests ordered with the marker.
      // Commit can copy outside the account actor after its destination has been durably claimed.
      return member && msg.t !== "blob_commit"
        ? runWrite(`acc:${member.account}`, handle) : trackWrite(handle());
    }
    const { account, device } = ws.data;
    if (typeof msg.t === "string" && PUSH_OPERATIONS.has(msg.t)) {
      const activePush = push;
      if (!activePush) return invalid("unknown_type");
      if (!account || !device || ws.data.mode !== "device") return invalid("unauthorized");
      if (JSON.stringify(msg) !== text) return invalid("invalid");
      return withPushAccount(account, async state => {
        if (!canRead(ws)) return;
        if ((msg.t === "push_register" || msg.t === "push_register_fcm" || msg.t === "push_register_web") && ws.data.pushWriterSuperseded) {
          return invalid("stale_push_key");
        }
        const reply = await activePush.handle(device, state, msg);
        if (!reply) return;
        if (reply.t === "push_registered" && "changed" in reply) {
          supersedePushWriters(account, device, ws.data.deviceOrdinal!);
          publish(account, { t: "push_superseded", device, ordinal: ws.data.deviceOrdinal! });
          send(ws, { v: 0, t: "push_registered" });
          if (reply.changed) {
            announcePushTargets(account, state.list);
            publish(account, { t: "push_targets" });
          }
        } else send(ws, reply);
      });
    }
    switch (msg.t) {
      case "thread_deleted":
      case "thread_delete_status":
      case "thread_deletions": return onThreadDeletion(ws, msg, text);
      case "rec": return onRecord(ws, msg, text);
      case "sub": return onSub(ws, msg);
      case "meta_page_ack": return onMetaPageAck(ws, msg);
      case "frm": return onFrame(ws, msg, text);
      case "meta":
      case "meta_publish": return onMeta(ws, msg, text);
      case "meta_checkpoint":
      case "meta_checkpoint_reserve":
      case "meta_checkpoint_cancel": return onMetaCheckpoint(ws, msg, text);
      case "cmd": return onCommand(ws, msg, text);
      case "device_direct": return onDeviceDirect(ws, msg, text);
      case "dev": return onDevice(ws, msg, text);
      case "devs": return onDevices(ws, msg);
      case "disc": return onDiscovery(ws, msg, text);
      case "discs": return onDiscoveries(ws, msg);
      case "acct": return onAccountSetting(ws, msg, text);
      case "accts": return onAccountSettings(ws, msg);
      case "grant": return onGrant(ws, msg, text);
      case "grants": return onGrants(ws, msg);
      case "ack": {
        if (!isId(msg.id) || (account && !isDeviceId(msg.from))) return invalid("invalid");
        const from = isId(msg.from) ? msg.from : null;
        const id = msg.id;
        return runWrite(mailboxActor(account, device!), async () => {
          if (!await canWrite(ws)) return;
          send(ws, { v: 0, t: "acked", id, ...(account ? { from } : {}),
            ok: await store.ack(account ?? "", id, device!, from, now()) });
        });
      }
      case "revoke": {
        if (!isId(msg.id) || (account && !isDeviceId(msg.to))) return invalid("invalid");
        const to = isId(msg.to) ? msg.to : null;
        const id = msg.id;
        return runWrite(mailboxActor(account, to ?? device!), async () => {
          if (!await canWrite(ws)) return;
          send(ws, { v: 0, t: "revoke_result", id, ...(account ? { to } : {}),
            result: await store.revoke(account ?? "", id, device!, to, now(), ttl) });
        });
      }
      default: return invalid("unknown_type");
    }
  }

  const unavailable = () => new Response("unavailable", { status: 503 });
  const retryLater = () => new Response("unavailable", { status: 503, headers: { "Retry-After": "2", "Cache-Control": "no-store" } });
  const failure = (error: unknown) => {
    stats.handler_errors_total++;
    if (isNotServing(error)) {
      suspend();
      return retryLater();
    }
    return error instanceof CoordinationError ? retryLater() : new Response("relay operation failed", { status: 500 });
  };
  const coordinated = () => !cluster || cluster.held();
  function health(path: string) {
    // Liveness only says that the process answers. A restart does not help while a dependency is down.
    if (path === "/health/live") return new Response("ok", { headers: { "Cache-Control": "no-store" } });
    // An API that has not taken over yet is ready: requests make it take over. See `activate`.
    if (!initialized || !accepting || draining || !coordinated() || !databaseAnswers || broken || performance.now() < yieldUntil) return unavailable();
    return new Response("ok", opts.accountAuth?.stagingFixedOtp ? {
      headers: { [stagingOtpHeader]: "1", "Cache-Control": "no-store",
        ...(opts.accountAuth.testerOtp && { [stagingTestersHeader]: "2" }),
        ...(opts.accountAuth.sendEmail && { [stagingEmailHeader]: "resend" }) },
    } : undefined);
  }
  function handle(req: Request, srv: Bun.Server<Conn>, url: URL): Response | Promise<Response> | undefined {
    const clientIp = () => {
      const forwarded = opts.pairIpHeader ? req.headers.get(opts.pairIpHeader) : null;
      return forwarded && isIP(forwarded) ? forwarded : srv.requestIP(req)?.address ?? "";
    };
    if (url.pathname === "/ws") {
      if (!accepting || !coordinated()) return unavailable();
      if (corsEnabled) {
        const reqOrigin = req.headers.get("Origin");
        if (reqOrigin !== null && !allowedWsOrigins.has(reqOrigin) && reqOrigin !== url.origin) {
          return Response.json({ error: "forbidden" }, { status: 403, headers: { "Cache-Control": "no-store" } });
        }
      }
      if (connections.size >= maxConnections) {
        stats.connection_limit_total++;
        return unavailable();
      }
      const data: Conn = {
        ip: clientIp(),
        relay: opts.origin ?? url.origin.replace(/^http/, "ws"),
        subs: new Map(), threadWork: new Map(), accounts: new Map(), closing: false,
        pendingMessages: 0, pendingBytes: 0, helloBy: performance.now() + helloTimeoutMs, nextPing: 0,
      };
      if (srv.upgrade(req, { data })) return;
      return new Response("upgrade failed", { status: 400 });
    }
    const isAdminRoute = url.pathname === "/admin" || url.pathname.startsWith("/admin/");
    const reqOrigin = req.headers.get("Origin");
    if (corsEnabled && !isAdminRoute && req.method === "OPTIONS" && reqOrigin !== null) {
      return corsPreflightResponse(reqOrigin, allowedCorsOrigins);
    }
    const routeHttp = (): Response | Promise<Response> => {
      if (url.pathname === "/v1/push" || url.pathname === "/v1/push/") {
        return Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
      }
      if (url.pathname === VAPID_PUBLIC_KEY_PATH) {
        if (!accepting) return unavailable();
        if (!webPushPublicKey) {
          return Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
        }
        if (req.method !== "GET") {
          return Response.json(
            { error: "method_not_allowed" },
            { status: 405, headers: { Allow: "GET", "Cache-Control": "no-store" } },
          );
        }
        return Response.json({ publicKey: webPushPublicKey }, { headers: { "Cache-Control": "no-store" } });
      }
      if (url.pathname.startsWith(BLOB_UPLOAD_PATH) || url.pathname === BETTER_UPLOAD_PATH ||
          url.pathname === BETTER_UPLOAD_COMMIT_PATH || url.pathname === BETTER_UPLOAD_DOWNLOAD_PATH) {
        if (!accepting) return unavailable();
        if (!blobs) {
          return Response.json({ code: "storage_unavailable" }, { status: 404, headers: { "Cache-Control": "no-store" } });
        }
        if (url.pathname.startsWith(BLOB_UPLOAD_PATH)) return trackWrite(blobs.upload(req));
        if (url.pathname === BETTER_UPLOAD_PATH) {
          return trackWrite(blobs.handleBetterUpload(req, authenticateUploadDevice(clientIp())));
        }
        if (url.pathname === BETTER_UPLOAD_COMMIT_PATH) {
          return trackWrite(blobs.handleBetterUploadCommit(req, authenticateUploadDevice(clientIp())));
        }
        return trackWrite(blobs.handleBetterUploadDownload(req, authenticateUploadDevice(clientIp())));
      }
      if (url.pathname === WEBSITES_PATH || url.pathname === WEBSITES_FINALIZE_PATH || url.pathname === WEBSITES_DELETE_PATH) {
        if (!accepting) return unavailable();
        if (!websites) return Response.json({ code: "not_configured" }, { status: 404, headers: { "Cache-Control": "no-store" } });
        return trackWrite(websites.handleRequest(req, url.pathname, authenticateUploadDevice(clientIp())));
      }
      if (url.pathname === CLOUD_MACHINES_PATH) {
        if (!accepting) return unavailable();
        if (!cloud) return Response.json({ code: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
        return trackWrite(cloud.handleRequest(req, authenticateDevice(opts.accountAuth?.origin, clientIp())));
      }
      if (url.pathname === "/health") return health(url.pathname);
      // What this deployment can do, for whoever set it up. It says nothing about how it is configured.
      if (url.pathname === "/v0/capabilities" && req.method === "GET") {
        return Response.json({ attachments: blobs !== undefined, ...(websites && { websites: true }) }, { headers: { "Cache-Control": "no-store" } });
      }
      if (url.pathname === "/metrics") {
        if (opts.metrics === false) return new Response(null, { status: 404 });
        const metrics = { websocket_connections: connections.size, authenticated_connections: authenticated, ...stats };
        const body = Object.entries(metrics).map(([name, value]) => `bosun_relay_${name} ${value}\n`).join("");
        return new Response(body, { headers: { "Content-Type": "text/plain; version=0.0.4", "Cache-Control": "no-store" } });
      }
      if ((url.pathname === "/v0/join-announcements" ||
          url.pathname === LOGIN_METHODS_PATH || url.pathname.startsWith(LOGIN_METHODS_PATH + "/")) && !accounts) {
        return new Response(null, { status: 404 });
      }
      if (accounts && url.pathname === RECOVERY_ROTATE_ABORT_PATH) {
        if (closingStore) return unavailable();
        return trackWrite(accounts.fetch(req, url.pathname, clientIp())).catch(failure);
      }
      if (accounts && (url.pathname.startsWith("/api/auth/") || url.pathname === "/v0/accounts" || url.pathname === "/v0/accounts/reset" ||
          url.pathname === "/v0/accounts/vault" || url.pathname.startsWith("/v0/accounts/vault/") ||
          url.pathname.startsWith("/v0/auth/") ||
          url.pathname === "/m/pair" ||
          url.pathname === LOGIN_METHODS_PATH || url.pathname.startsWith(LOGIN_METHODS_PATH + "/") ||
          url.pathname === "/admin" || url.pathname.startsWith("/admin/") ||
          url.pathname === "/v0/join-announcements" || url.pathname.startsWith("/v0/machine-sign-in/") ||
          url.pathname === RECOVERY_ROTATE_PATH)) {
        if (!accepting) return unavailable();
        return accounts.fetch(req, url.pathname, clientIp()).catch(failure);
      }
      return new Response("bosun-api\n");
    };
    const result = routeHttp();
    if (!corsEnabled || isAdminRoute) return result;
    return result instanceof Promise
      ? result.then(response => applyCorsHeaders(response, reqOrigin, allowedCorsOrigins))
      : applyCorsHeaders(result, reqOrigin, allowedCorsOrigins);
  }

  const server = Bun.serve<Conn, never>({
    port: opts.port ?? 0,
    ...(opts.hostname !== undefined && { hostname: opts.hostname }),
    ...(blobs && { maxRequestBodySize: MAX_BLOB_UPLOAD_BYTES }),
    error: failure,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/health/live" || url.pathname === "/health/ready") return health(url.pathname);
      // What only watches the server is not its load.
      if (url.pathname !== "/health" && url.pathname !== "/metrics" && url.pathname !== "/admin/load") meter.count("http");
      if (!initialized) return unavailable();
      if (!serving && isWork(req, url.pathname)) return activate().then(active => active ? handle(req, srv, url) : retryLater(), failure);
      return handle(req, srv, url);
    },
    websocket: {
      idleTimeout: 960, // Native fallback; the relay's timers send an explicit close much sooner.
      sendPings: false, // Use control-frame pings with our own pong deadline and close reason.
      maxPayloadLength: 2 * MIB,
      backpressureLimit: opts.backpressureLimit ?? 4 * MIB,
      open(ws) {
        stats.connections_total++;
        connections.add(ws);
        if (connections.size > maxConnections) {
          stats.connection_limit_total++;
          closeSocket(ws, 1013, "relay connection limit");
        }
      },
      ping(ws) { deferHeartbeat(ws); },
      pong(ws) { deferHeartbeat(ws); },
      drain(ws) {
        observeSendBuffer(ws);
        if (ws.getBufferedAmount() === 0) flushDrainWaiters(ws);
      },
      async message(ws, raw) {
        if (!canRead(ws)) return;
        stats.messages_total++;
        meter.count("messages");
        if (ws.data.mode) {
          deferHeartbeat(ws);
          const admitted = ws.data.mode === "pair"
            ? pair.takeMessage(ws)
            : messageBudget.take(ws.data.account, performance.now());
          if (!admitted) return rateLimited(ws);
        }

        const bytes = typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
        if (ws.data.pendingMessages >= maxPendingMessages || ws.data.pendingBytes + bytes > maxPendingBytes) {
          return overload(ws, "pending message limit");
        }
        ws.data.pendingMessages++;
        ws.data.pendingBytes += bytes;
        try {
          const text = String(raw);
          opts.observeFrame?.("received", text);
          await trackWrite(dispatch(ws, text, bytes));
        } catch (error) {
          stats.handler_errors_total++;
          if (isNotServing(error)) suspend();
          else if (error instanceof CoordinationError) closeSocket(ws, 1013, "coordination unavailable");
          else closeSocket(ws, 1011, "relay operation failed");
        } finally {
          ws.data.pendingMessages--;
          ws.data.pendingBytes -= bytes;
        }
      },
      close(ws) {
        connections.delete(ws);
        flushDrainWaiters(ws);
        if (ws.data.mode === "pair") {
          pair.disconnect(ws);
          return;
        }
        for (const thread of ws.data.subs.keys()) unwatchThread(ws, thread);
        for (const [account, kinds] of ws.data.accounts) {
          if (kinds.devs) unwatch(ws, deviceListSubscribers, account);
          if (kinds.discs) unwatch(ws, discoverySubscribers, account);
          if (kinds.accts) unwatch(ws, settingsSubs, account);
        }
        ws.data.accounts.clear();
        const { device, account, mode } = ws.data;
        if (account && mode === "device") recoverySupport.disconnected(account, ws);
        const registeredAccount = account ?? ws.data.challenge?.account;
        if (registeredAccount) unregister(ws, registeredAccount);
        if (!device) return;
        authenticated--;
        if (mode === "dev") devConnections--;
        const accKey = account ?? "";
        const accSet = accountSockets.get(accKey);
        accSet?.delete(ws);
        if (accSet?.size === 0) {
          accountSockets.delete(accKey);
          forget(accKey);
        }
        const key = deviceKey(account, device);
        const set = devices.get(key);
        set?.delete(ws);
        if (!set?.size) {
          devices.delete(key);
          // With several replicas the registry decides, because the device can have a socket elsewhere.
          if (cluster && account && mode === "device") saveLastSeen(account, device, now());
          else if (mode !== "recovery") presence(account, device, false);
        }

      },
    },
  });

  // Binding can fail independently of storage. Do it before guarded startup,
  // and expose neither HTTP work nor WebSocket upgrades until it completes.
  const ready = start().then(() => { initialized = true; });
  void ready.catch(() => {});

  async function start() {
    if (!ownership) {
      serving = true;
      await initialize();
      if (accepting) schedulePurge();
      return;
    }
    await ownership.prepare(() => !accepting);
    if (await activate(true)) return;
    // Another API works, or one crashed. A blue-green deployment sends requests here once this reports ready, so find
    // out now what would keep it from working.
    await rehearse();
  }

  /** The API that works can still change what is compared here, so taking over repeats it. */
  async function rehearse() {
    try { await rotation.verify(); } catch (error) { if (!isNotServing(error)) throw error; } finally { rotation.close(); }
  }

  /**
   * Takes the work over from another API, which then refuses every write. The first request does it, not the start: a
   * deployment that fails its health checks never gets one, and after a rollback requests reach the previous API again.
   */
  function activate(starting = false): Promise<boolean> {
    if (serving) return Promise.resolve(true);
    if (!ownership || !accepting) return Promise.resolve(false);
    if (performance.now() < retryAt) return Promise.resolve(false);
    return activation ??= (async () => {
      // One that has just failed must not take the work from an API that can do it.
      const vacant = starting || broken || performance.now() < yieldUntil;
      const claimed = await ownership.claim({ vacant }).catch(error => {
        // The connections can be what is broken. The next request finds new ones.
        void ownership.renew().catch(() => {});
        throw error;
      });
      if (!claimed) return false;
      // The other API may have changed everything since this one last worked.
      forgetAll();
      rotation.close();
      try {
        await initialize();
        // Also learns which PostgreSQL process answers.
        if (await ownership.check() === "lost") return false;
      } catch (error) {
        if (!isNotServing(error)) {
          failed();
          await ownership.release().catch(() => {});
        }
        throw error;
      }
      yieldUntil = 0;
      broken = false;
      failures = 0;
      serving = true;
      ownership.onChange?.(true);
      if (accepting) schedulePurge();
      return true;
    })().finally(() => { activation = undefined; });
  }

  function failed() {
    broken = true;
    retryAt = performance.now() + Math.min(30_000, 500 * 2 ** failures++);
  }

  function forgetAll() {
    known.clear();
    lists.clear();
  }

  /** Another API took over. Clients reconnect, reach that one and resume from their cursors in the database. */
  function suspend(yieldFor = yieldMs) {
    if (!serving || !ownership) return;
    serving = false;
    databaseAnswers = true;
    unanswered = false;
    yieldUntil = performance.now() + yieldFor;
    forgetAll();
    for (const ws of connections) closeSocket(ws, 1012, "another instance took over");
    ownership.onChange?.(false);
  }

  function pauseForRecovery() {
    if (ownership) {
      broken = true;
      suspend(0);
    } else void stop().catch(() => {});
  }

  let checking = false;
  let unanswered = false;
  const servingCheck = ownership && setInterval(async () => {
    if (checking) return;
    if (!serving) {
      // After a rollback this one is needed at once, not when it has waited long enough.
      if (performance.now() < yieldUntil && await ownership.vacant().catch(() => false)) yieldUntil = 0;
      if (broken && initialized && accepting && performance.now() >= retryAt) await recover().catch(() => {});
      return;
    }
    checking = true;
    try {
      // A pooled connection can have ended while it was idle. Only a second failure in a row says something.
      const result = await answered().catch(() => answered());
      if (!serving) return;
      databaseAnswers = true;
      if (result === "lost") return suspend();
      if (result === "restarted" || unanswered) {
        // Work whose outcome is unknown, or a standby that is behind: what is remembered here may be wrong.
        forgetAll();
        for (const ws of connections) closeSocket(ws, 1012, "database restarted");
      }
      unanswered = false;
    } catch {
      if (!serving) return;
      databaseAnswers = false;
      unanswered = true;
      // Not only without an answer: Bun 1.4.3 can keep a pool whose connections were cut, and then every query fails at once.
      await ownership.renew();
    } finally {
      checking = false;
    }
  }, ownership.checkIntervalMs ?? 2_000);

  async function answered() {
    const check = ownership!.check();
    check.catch(() => {});
    let timer: Timer | undefined;
    try {
      return await Promise.race([check, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("PostgreSQL does not answer")), DATABASE_ANSWER_MS);
      })]);
    } finally { clearTimeout(timer); }
  }

  /** Nothing sends requests to an API that is not ready, so it finds out itself when it can work again. */
  async function recover() {
    if (await activate() || !broken || activation) return;
    // Takes the place of an activation, because the two must not use the witness at the same time.
    activation = rehearse().then(() => { broken = false; return false; }, () => { failed(); return false; })
      .finally(() => { activation = undefined; });
    await activation;
  }

  const heartbeat = setInterval(() => {
    const at = performance.now();
    messageBudget.prune(at);
    recoverySupport.prune(now());
    for (const ws of connections) {
      if (!isOpen(ws)) continue;
      if (!ws.data.mode) {
        if (at >= ws.data.helloBy) {
          stats.hello_timeout_total++;
          if (ws.data.challenge) closeSocket(ws, 4401, "unauthorized");
          else closeSocket(ws, 1008, "hello timeout");
        }
        continue;
      }
      if (ws.data.mode === "pair") pair.expire(ws);
      if (!isOpen(ws)) continue;
      observeSendBuffer(ws, at);
      const deadline = ws.data.sendBuffer?.deadline ?? ws.data.pongBy;
      if (deadline !== undefined) {
        if (at >= deadline) {
          stats.heartbeat_timeout_total++;
          closeSocket(ws, 1001, "heartbeat timeout");
        }
      } else if (at >= ws.data.nextPing) {
        const status = ws.ping("heartbeat");
        if (status === 0) overload(ws, "backpressure");
        else if (status === -1) observeSendBuffer(ws, at);
        else ws.data.pongBy = at + heartbeatTimeoutMs;
      }
    }
  }, Math.min(1000, helloTimeoutMs, heartbeatIntervalMs, heartbeatTimeoutMs));

  const sweeper = setInterval(() => {
    if (initialized && serving && accepting) void trackWrite(sweep());
  }, 60_000);

  const pushSweeps = new Set<string>();
  const pushSweeper = pushAnyEnabled ? setInterval(() => {
    const activePush = push;
    if (!activePush || !initialized || !serving || !accepting) return;
    void trackWrite((async () => {
      for (const account of await activePush.accounts()) {
        if (pushSweeps.has(account)) continue;
        pushSweeps.add(account);
        void withPushAccount(account, state => activePush.sweep(state))
          .catch(() => { stats.handler_errors_total++; })
          .finally(() => { pushSweeps.delete(account); });
      }
    })()).catch(() => { stats.handler_errors_total++; });
  }, 5_000) : undefined;

  async function sweep() {
    // One replica is enough. If it stops halfway, the next period continues.
    if (cluster && !await cluster.turn("sweep", 60_000).catch(() => false)) return;
    schedulePurge();
    if (cloud) void trackWrite(cloud.sweep()).catch(() => { stats.handler_errors_total++; });
    if (push && initialized) void trackWrite(push.prune()).catch(() => { stats.handler_errors_total++; });
    if (blobs) {
      void trackWrite(blobs.collect()).catch(() => { stats.handler_errors_total++; });
    }
    try {
      const at = now();
      await pair.prune(at);
      await announcements.sweep();
      for (const { account, id, sender, recipient } of await store.expired(at)) {
        const items = [{ id, sender, recipient }];
        deliverExpired(account || undefined, items);
        publish(account || undefined, { t: "expired", items });
      }
    } catch {
      stats.handler_errors_total++;
    }
  }

  function checkpoint(mode: "PASSIVE" | "TRUNCATE") {
    if (!(store instanceof Store)) return;
    try {
      const result = store.checkpoint(mode);
      stats.checkpoints_total++;
      if (result.busy || result.checkpointed < result.log) stats.checkpoint_busy_total++;
    } catch (error) {
      stats.checkpoint_errors_total++;
      if (mode === "TRUNCATE") throw error;
    }
  }
  const checkpointer = setInterval(() => checkpoint("PASSIVE"), opts.checkpointIntervalMs ?? 30_000);

  let stopping: Promise<void> | undefined;
  function stop(): Promise<void> {
    if (stopping) return stopping;
    draining = true;
    const shutDown = () => {
      accepting = false;
      blobs?.stop();
      purge.stop();
      cloud?.close();
      clearInterval(heartbeat);
      clearInterval(sweeper);
      clearInterval(pushSweeper);
      clearInterval(checkpointer);
      clearInterval(servingCheck);
      load.stop();
    };
    const delay = initialized && serving ? opts.shutdownDelayMs ?? 0 : 0;
    if (!delay) shutDown();
    stopping = (async () => {
      if (delay) {
        // Readiness already fails. Requests that still arrive through a load balancer are served as usual.
        await Bun.sleep(delay);
        shutDown();
      }
      // All actor writes are registered synchronously on admission. Catch-up and mailbox replay
      // check accepting before each batch, so they can stop and resume from the client cursor.
      while (writes.size) await Promise.allSettled(writes);
      const stopped = server.stop();
      for (const ws of connections) closeSocket(ws, 1012, "service restart");
      const deadline = setTimeout(() => { void server.stop(true); }, 2000);
      try {
        await stopped;
        await ready.catch(() => {});
        await activation?.catch(() => {});
        while (writes.size) await Promise.allSettled(writes);
        checkpoint("TRUNCATE");
      } finally {
        clearTimeout(deadline);
        closingStore = true;
        try {
          rotation.close();
          await ownership?.release().catch(() => {});
        } finally { await store.close(); }
      }
    })();
    return stopping;
  }

  return { server, port: server.port, stop, store, ready,
    collectBlobs: () => blobs?.collect() ?? Promise.resolve(),
    replaceRelayKeys: (updated: ReadonlyMap<string, Uint8Array>) => relayKeys?.replace(updated) ?? false };
}
