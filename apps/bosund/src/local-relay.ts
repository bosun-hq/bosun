// Local-only relay broker over a private Unix domain socket (protocol §11.15).
// Speaks the exact v0 relay protocol without opening any TCP port or touching the network.
// Enforces 0700 dir, 0600 socket, inode pinning, same-UID peer credentials, peer PID executable
// verification (or inherited dev socketpair), Ed25519 challenge-response against the signed
// DeviceList, and daemonInstanceId fencing.
import { Database } from "bun:sqlite";
import {
  chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync,
  rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { blobCiphertextBytes, canonicalize, ed25519Verify, isBlobId, recordHash } from "@bosun/crypto";
import {
  addEntry, buildGrant, committedAccountKey, createAccount, createDevice, deviceSigner, DeviceList, entryHash, genesisEntry,
  isAccountId, isDeviceId, joinRequest, keyActiveEntry, keyCommit, keyEntry, newKey, openGrant, parseCommandEnvelope,
  parseCheckpoint, parseDeviceEntry, parseDiscovery, parseGrant, parseThreadDeleted, parseThreadDeletions, parseThreadDeleteStatus,
  THREAD_DELETION_PAGE_BYTES, THREAD_DELETION_PAGE_ROWS, verifyDiscovery, verifyGrant, verifyThreadDeleted,
  type AccountKeys, type DeviceEntry, type DeviceIdentity, type GrantEnvelope,
} from "@bosun/identity";
import { requireAccountSettingsWriteKey, verifyAccountSetting } from "@bosun/identity/account-settings";
import {
  b64u, checkAppend, EMPTY_META_CURSOR, envelopeBytes, equalMetaCursor, extendMetaCursor, fromB64u, genesisHash, headerOf,
  isDirectId, isMetaSubscriptionId, isTerminalEnvelopeId, MAX_DIRECT_BYTES, MAX_ENVELOPE_BYTES, META_PAGE_BYTES, META_PAGE_ROWS,
  metaEnvelopeDigest, type MetaStreamCursor, parseFrameEnvelope, parseMetaEnvelope, parseMetaStreamCursor, parseRecordEnvelope,
  ProtocolError, relayAuthDigest,
} from "@bosun/protocol";
import { runArgv, type Runner } from "./exec.ts";
import {
  ensurePrivateSocketDirectory, readLocalPeerCredentials, verifyPrivateSocketFile, verifySameSocketInode,
} from "./local-pair.ts";
import { localUpgradeRelay, type LocalAccountUpgrade, type LocalAccountUpgradeResult } from "./local-account-upgrade.ts";
import { processIdentity, type ProcessIdentity } from "./pidfile.ts";
import { VERSION } from "./version.ts";

/** Synthetic relay URL bound to local-mode Ed25519 challenge-response (never dialed over TCP). */
export const LOCAL_RELAY_URL = "ws://127.0.0.1/ws";
export const LOCAL_RELAY_SOCKET = "local-relay.sock";
const MAX_LOCAL_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_LOCAL_BLOB_CHUNK_BYTES = 768 * 1024;
const PAGE_SIZE = 200;
const ACCTS_PAGE_SIZE = 64;
const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
export const PEER_CODESIGN_CACHE_TTL_MS = 60_000;
export const PEER_CODESIGN_CACHE_MAX = 128;
export const BLOB_TICKET_TTL_MS = 5 * 60_000;
const BLOB_TICKET_SWEEP_MS = 60_000;
const SQLITE_WAL_CHECKPOINT_MS = 5 * 60_000;

function encodeAcctCursor(cursor: number): string {
  const data = new Uint8Array(8);
  new DataView(data.buffer).setBigUint64(0, BigInt(cursor));
  return b64u(data);
}

function decodeAcctCursor(raw: unknown): number {
  if (raw === undefined) return 0;
  if (typeof raw === "string" && raw.length === 11) {
    try {
      const data = fromB64u(raw);
      const n = Number(new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(0));
      if (Number.isSafeInteger(n) && n > 0) return n;
    } catch { /* malformed cursor */ }
  }
  throw new ProtocolError("invalid", "invalid account settings cursor");
}

export interface LocalPeerInfo {
  uid: number;
  pid: number;
  identity: ProcessIdentity | null;
}

export interface LocalPeerVerifierOptions {
  channel: "production" | "staging";
  ownUid?: number;
  ownExe?: string;
  expectedTeamId?: string | null;
  allowUnsignedDev?: boolean;
  platform?: NodeJS.Platform;
  run?: Runner;
  /** macOS codesign cache TTL in ms. Defaults to 60_000 (60 s). */
  cacheTtlMs?: number;
  /** Max entries kept in the macOS codesign cache. Defaults to 128. */
  cacheMaxEntries?: number;
  now?: () => number;
}

async function readCodesignInfo(
  exe: string,
  run: Runner,
): Promise<{ info: { identifier: string | null; teamId: string | null } | null; cacheable: boolean }> {
  const display = await run(["/usr/bin/codesign", "--display", "--verbose=4", "--", exe], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    timeoutMs: 3_000,
  });
  if (display.timedOut || display.exitCode === null) return { info: null, cacheable: false };
  if (display.exitCode !== 0) return { info: null, cacheable: true };
  const out = `${display.stdout}\n${display.stderr}`;
  const idMatch = /^Identifier=(.+)$/m.exec(out);
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(out);
  const team = teamMatch?.[1]?.trim() ?? null;
  return {
    info: {
      identifier: idMatch?.[1]?.trim() ?? null,
      teamId: team && TEAM_ID_RE.test(team) ? team : null,
    },
    cacheable: true,
  };
}

/**
 * Verifies a connecting Unix-socket peer by UID + executable path + (on macOS) strict Apple
 * codesign verification, TeamIdentifier match, and exact channel-specific bundle/binary identifier.
 */
export function createLocalPeerVerifier(opts: LocalPeerVerifierOptions): (peer: LocalPeerInfo) => Promise<boolean> {
  const platform = opts.platform ?? process.platform;
  const ownUid = opts.ownUid ?? process.getuid?.();
  const run = opts.run ?? runArgv;
  const ownExe = opts.ownExe ?? process.execPath;
  const cacheTtlMs = opts.cacheTtlMs ?? PEER_CODESIGN_CACHE_TTL_MS;
  const cacheMaxEntries = opts.cacheMaxEntries ?? PEER_CODESIGN_CACHE_MAX;
  const now = opts.now ?? Date.now;
  const allowedIds = opts.channel === "staging"
    ? new Set(["dev.bosun.client.staging", "dev.bosun.bosund.staging"])
    : new Set(["dev.bosun.client", "dev.bosun.bosund"]);
  let cachedTeamId: string | null | undefined = opts.expectedTeamId;
  // Keyed strictly by (pid, startedAt, canonicalExe) — never by bare PID alone — to prevent PID reuse spoofing.
  const verifiedCache = new Map<string, { allowed: boolean; expiresAt: number }>();

  const putCache = (key: string, allowed: boolean, at: number) => {
    if (cacheTtlMs <= 0 || cacheMaxEntries <= 0) return;
    verifiedCache.delete(key);
    for (const [existingKey, entry] of verifiedCache) {
      if (entry.expiresAt <= at) verifiedCache.delete(existingKey);
    }
    while (verifiedCache.size >= cacheMaxEntries) {
      const oldest = verifiedCache.keys().next().value;
      if (oldest === undefined) break;
      verifiedCache.delete(oldest);
    }
    verifiedCache.set(key, { allowed, expiresAt: at + cacheTtlMs });
  };

  return async (peer: LocalPeerInfo): Promise<boolean> => {
    if (ownUid === undefined || peer.uid !== ownUid || !Number.isSafeInteger(peer.pid) || peer.pid <= 0) {
      return false;
    }
    const exe = peer.identity?.exe;
    if (!exe || !existsSync(exe)) return false;

    if (platform === "darwin") {
      if (cachedTeamId === undefined) {
        const selfRes = ownExe && existsSync(ownExe) ? await readCodesignInfo(ownExe, run).catch(() => null) : null;
        cachedTeamId = selfRes?.info?.teamId ?? null;
      }
      if (!cachedTeamId) {
        if (!opts.allowUnsignedDev) return false;
        const st = lstatSync(exe, { throwIfNoEntry: false });
        return !!st && st.isFile() && (st.uid === ownUid || st.uid === 0) && (st.mode & 0o022) === 0;
      }
      const canonical = resolve(exe);
      const startedAt = peer.identity?.startedAt;
      const cacheKey = cacheTtlMs > 0 && cacheMaxEntries > 0 && typeof startedAt === "string" && startedAt.length > 0
        ? JSON.stringify([peer.pid, startedAt, canonical])
        : undefined;
      if (cacheKey !== undefined) {
        const hit = verifiedCache.get(cacheKey);
        if (hit) {
          if (hit.expiresAt > now()) {
            // Refresh LRU order.
            verifiedCache.delete(cacheKey);
            verifiedCache.set(cacheKey, hit);
            return hit.allowed;
          }
          verifiedCache.delete(cacheKey);
        }
      }
      const verifyRes = await run(["/usr/bin/codesign", "--verify", "--strict", "--", canonical], {
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
        timeoutMs: 3_000,
      }).catch(() => null);
      if (!verifyRes || verifyRes.timedOut || verifyRes.exitCode === null) return false;
      if (verifyRes.exitCode !== 0) {
        if (cacheKey !== undefined) putCache(cacheKey, false, now());
        return false;
      }
      const displayRes = await readCodesignInfo(canonical, run).catch(() => null);
      if (!displayRes || !displayRes.cacheable) return false;
      const peerInfo = displayRes.info;
      const allowed = !!peerInfo && !!peerInfo.teamId && peerInfo.teamId === cachedTeamId &&
        !!peerInfo.identifier && allowedIds.has(peerInfo.identifier);
      if (cacheKey !== undefined) putCache(cacheKey, allowed, now());
      return allowed;
    }

    if (platform === "linux") {
      const st = lstatSync(exe, { throwIfNoEntry: false });
      return !!st && st.isFile() && (st.uid === ownUid || st.uid === 0) && (st.mode & 0o022) === 0;
    }

    return false;
  };
}

export interface LocalRelayOptions {
  /** Directory storing local-relay.db (0600) and encrypted blobs/ (0700). */
  home: string;
  /** Daemon device identity (for local_status and local_bootstrap). */
  daemon: DeviceIdentity;
  /** Unique random UUID per daemon start for instance fencing (§11.15.2). */
  daemonInstanceId?: string;
  /** Monotonic takeover generation from local-daemon.json. */
  generation?: number;
  build?: number;
  commit?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** Returns true when state.db is already pinned or paired to an account (blocks local_bootstrap). */
  isPaired?: () => boolean;
  /** Returns verified paired account & relay URL from state.db when cloud-paired (never mutates state). */
  pairedInfo?: () => { account: string | null; relay: string | null };
  /** Serialize a fresh local identity with any legacy pairing for this same machine key. */
  reserveBootstrap?(): (() => void) | null;
  /**
   * Peer binary verification gate (same-app bundle codesign in release builds, or explicit policy).
   * Return false to fail closed before any protocol message is accepted.
   */
  verifyPeer?: (peer: LocalPeerInfo) => boolean | Promise<boolean>;
  /** Called when a verified same-UID local peer requests graceful shutdown (takeover). */
  onShutdownRequest?: () => void;
  /** Called when local_bootstrap commits the local identity. */
  onIdentityCommitted?: (info: { account: string; localMode: boolean }) => void;
  onUpgradeAccount?(request: LocalAccountUpgrade, signal: AbortSignal): Promise<LocalAccountUpgradeResult>;
}

interface MetaResume {
  id: string;
  cursor: MetaStreamCursor;
  awaiting?: MetaStreamCursor;
}

interface LocalSubscription {
  epoch: number;
  after: number;
  live: boolean;
  meta: boolean;
  resume?: MetaResume;
}

interface PeerConn {
  id: number;
  peerVerified: boolean;
  external?: boolean;
  upgrade?: AbortController;
  preparedAccount?: { account: string; relay: string };
  sendRaw(text: string): void;
  close(code?: number, reason?: string): void;
  closed: boolean;
  account?: string;
  device?: string;
  mode?: "device";
  challenge?: { account: string; device: string; value: { nonce: string; relay: string; at: number } };
  mailboxReady: boolean;
  subs: Map<string, LocalSubscription>;
  watches: Set<"devs" | "discs" | "accts">;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS local_relay_devs (
  account TEXT NOT NULL,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  envelope TEXT NOT NULL,
  PRIMARY KEY (account, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_grants (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  scope TEXT NOT NULL,
  key_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  author TEXT NOT NULL,
  envelope TEXT NOT NULL,
  UNIQUE (account, scope, key_id, recipient)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_discs (
  account TEXT NOT NULL,
  author TEXT NOT NULL,
  seq INTEGER NOT NULL,
  envelope TEXT NOT NULL,
  PRIMARY KEY (account, author)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_records (
  account TEXT NOT NULL,
  thread TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  hash TEXT NOT NULL,
  writer TEXT NOT NULL,
  envelope TEXT NOT NULL,
  PRIMARY KEY (account, thread, epoch, seq)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_mailbox (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  sender TEXT NOT NULL,
  envelope TEXT NOT NULL,
  acked INTEGER NOT NULL DEFAULT 0,
  UNIQUE (account, recipient, sender, id)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_meta (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  thread TEXT NOT NULL,
  digest TEXT NOT NULL,
  envelope TEXT NOT NULL,
  cursor_seq INTEGER,
  cursor_hash TEXT,
  UNIQUE (account, thread, digest)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_accts (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  key TEXT NOT NULL,
  author TEXT NOT NULL,
  slot TEXT NOT NULL,
  rev INTEGER NOT NULL,
  envelope TEXT NOT NULL,
  UNIQUE (account, slot, author)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_deleted (
  position INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL,
  thread TEXT NOT NULL,
  digest TEXT NOT NULL,
  marker TEXT NOT NULL,
  UNIQUE (account, thread)
) STRICT;
CREATE TABLE IF NOT EXISTS local_relay_state (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
) STRICT;
`;

/**
 * Create a standard local-only identity (§11.15.1):
 *   1. genesis(localClient)
 *   2. key(k1)
 *   3. add(localDaemon)
 *   4. key_active(k1)
 * plus the account key grant sealed for localDaemon and localClient.
 * Never touches the network and never uploads keys.
 */
export function createLocalIdentityBundle(
  daemon: DeviceIdentity,
  client: DeviceIdentity = createDevice("client"),
  at = Date.now(),
): {
  accountKeys: AccountKeys;
  account: string;
  client: DeviceIdentity;
  daemon: DeviceIdentity;
  entries: DeviceEntry[];
  accountKeySecret: Uint8Array;
  grants: GrantEnvelope[];
} {
  const { keys: accountKeys } = createAccount();
  const account = accountKeys.account;
  const list = new DeviceList(account);
  const e1 = genesisEntry(accountKeys, joinRequest(client, account), at);
  list.append(e1);
  const material = newKey(account, { key: "k1", fromEpoch: 0 });
  const k1Secret = material.secret;
  const e2 = keyEntry(list, deviceSigner(client), material.key, keyCommit(k1Secret), at + 1);
  list.append(e2);
  const e3 = addEntry(list, deviceSigner(client), joinRequest(daemon, account), at + 2);
  list.append(e3);
  const e4 = keyActiveEntry(list, deviceSigner(client), material.key, at + 3);
  list.append(e4);
  const committed = committedAccountKey(account, material);
  const grantToDaemon = buildGrant(committed, { id: daemon.device, box: daemon.box.publicKey }, client, list);
  const grantToClient = buildGrant(committed, { id: client.device, box: client.box.publicKey }, client, list);
  return {
    accountKeys,
    account,
    client,
    daemon,
    entries: [e1, e2, e3, e4],
    accountKeySecret: k1Secret,
    grants: [grantToDaemon, grantToClient],
  };
}

/**
 * In-process WebSocket shim matching the subset of WHATWG WebSocket used by
 * RelayClient (apps/bosund) and RelayConnection (apps/client).
 */
export class VirtualWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState: number = VirtualWebSocket.CONNECTING;
  bufferedAmount = 0;
  protocol = "";
  extensions = "";
  binaryType: BinaryType = "arraybuffer";
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(
    readonly url: string,
    private readonly hooks: {
      onSend(text: string): void;
      onClose(code: number, reason: string): void;
    },
  ) {}

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  private emit(type: "open" | "message" | "close" | "error", ev: unknown): void {
    const handler = this[`on${type}` as const] as ((e: unknown) => void) | null;
    if (handler) handler(ev);
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
  }

  _open(): void {
    if (this.readyState !== VirtualWebSocket.CONNECTING) return;
    this.readyState = VirtualWebSocket.OPEN;
    this.emit("open", { type: "open" });
  }

  _deliver(text: string): void {
    if (this.readyState !== VirtualWebSocket.OPEN) return;
    this.emit("message", { type: "message", data: text });
  }

  _closed(code = 1000, reason = ""): void {
    if (this.readyState === VirtualWebSocket.CLOSED) return;
    this.readyState = VirtualWebSocket.CLOSED;
    this.emit("close", { type: "close", code, reason, wasClean: code === 1000 });
  }

  send(data: string | Uint8Array): void {
    if (this.readyState !== VirtualWebSocket.OPEN) throw new Error("socket is not open");
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    this.hooks.onSend(text);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === VirtualWebSocket.CLOSED || this.readyState === VirtualWebSocket.CLOSING) return;
    this.readyState = VirtualWebSocket.CLOSING;
    this.hooks.onClose(code, reason);
    queueMicrotask(() => this._closed(code, reason));
  }
}

/** Local encrypted blob directory (0700) for signed-out local mode (§11.15 / P3.C.5). */
export class LocalEncryptedBlobStore {
  readonly dir: string;
  private readonly tickets = new Map<string, { blob: string; bytes: number; expiresAt: number; received: number; chunks: Uint8Array[] }>();
  private readonly readTickets = new Map<string, { blob: string; expiresAt: number }>();
  private readonly ticketTtlMs: number;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    home: string,
    private readonly now: () => number = Date.now,
    options: { ticketTtlMs?: number; sweepIntervalMs?: number } = {},
  ) {
    this.dir = join(home, "blobs");
    this.ticketTtlMs = options.ticketTtlMs ?? BLOB_TICKET_TTL_MS;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try { chmodSync(this.dir, 0o700); } catch { /* ignore on tmpfs */ }
    const sweepMs = options.sweepIntervalMs ?? BLOB_TICKET_SWEEP_MS;
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => this.sweepExpired(), sweepMs);
      this.sweepTimer.unref?.();
    }
  }

  get pendingUploadTickets(): number { return this.tickets.size; }
  get pendingReadTickets(): number { return this.readTickets.size; }

  /** Evict expired upload (potentially multi-MiB partial buffers) and read tickets. */
  sweepExpired(at = this.now()): number {
    let swept = 0;
    for (const [ticket, entry] of this.tickets) {
      if (entry.expiresAt < at) {
        entry.chunks.length = 0;
        this.tickets.delete(ticket);
        swept++;
      }
    }
    for (const [ticket, entry] of this.readTickets) {
      if (entry.expiresAt < at) {
        this.readTickets.delete(ticket);
        swept++;
      }
    }
    return swept;
  }

  close(): void {
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const entry of this.tickets.values()) entry.chunks.length = 0;
    this.tickets.clear();
    this.readTickets.clear();
  }

  private pathFor(blob: string): string {
    if (!isBlobId(blob)) throw new ProtocolError("invalid", "invalid blob id");
    return join(this.dir, `${blob}.enc`);
  }

  has(blob: string): boolean {
    if (!isBlobId(blob)) return false;
    return existsSync(this.pathFor(blob));
  }

  reserve(blob: string, bytes: number): { exists: true } | { exists: false; ticket: string; expiresAt: number } {
    this.sweepExpired();
    if (!isBlobId(blob) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 64 * 1024 * 1024) {
      throw new ProtocolError("invalid", "invalid blob reservation");
    }
    if (this.has(blob)) return { exists: true };
    // 32 random bytes -> 43-char base64url ticket matching BlobTransfer's isBlobId(ticket) check.
    const ticket = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const expiresAt = this.now() + this.ticketTtlMs;
    this.tickets.set(ticket, { blob, bytes, expiresAt, received: 0, chunks: [] });
    return { exists: false, ticket, expiresAt };
  }

  issueReadTicket(blob: string): { ticket: string; expiresAt: number } | null {
    this.sweepExpired();
    if (!this.has(blob)) return null;
    const ticket = b64u(crypto.getRandomValues(new Uint8Array(32)));
    const expiresAt = this.now() + this.ticketTtlMs;
    this.readTickets.set(ticket, { blob, expiresAt });
    return { ticket, expiresAt };
  }

  putCiphertext(blob: string, ticket: string, bytes: Uint8Array): void {
    const now = this.now();
    this.sweepExpired(now);
    const entry = this.tickets.get(ticket);
    if (!entry || entry.blob !== blob || entry.expiresAt < now || bytes.byteLength !== entry.bytes) {
      if (entry && entry.expiresAt < now) {
        entry.chunks.length = 0;
        this.tickets.delete(ticket);
      }
      throw new ProtocolError("invalid", "invalid blob upload ticket");
    }
    this.tickets.delete(ticket);
    this.writeAtomic(blob, bytes);
  }

  putChunk(blob: string, ticket: string, offset: number, chunk: Uint8Array, final: boolean): void {
    const now = this.now();
    this.sweepExpired(now);
    const entry = this.tickets.get(ticket);
    if (!entry || entry.blob !== blob || entry.expiresAt < now) {
      if (entry && entry.expiresAt < now) {
        entry.chunks.length = 0;
        this.tickets.delete(ticket);
      }
      throw new ProtocolError("unauthorized", "invalid blob upload ticket");
    }
    if (!Number.isSafeInteger(offset) || offset !== entry.received || offset + chunk.byteLength > entry.bytes) {
      entry.chunks.length = 0;
      this.tickets.delete(ticket);
      throw new ProtocolError("invalid", "invalid blob chunk offset or length");
    }
    if (chunk.byteLength > 0) {
      entry.chunks.push(chunk);
      entry.received += chunk.byteLength;
    }
    if (!final) return;
    this.tickets.delete(ticket);
    if (entry.received !== entry.bytes) {
      entry.chunks.length = 0;
      throw new ProtocolError("invalid", "incomplete blob ciphertext upload");
    }
    const assembled = new Uint8Array(entry.bytes);
    let pos = 0;
    for (const part of entry.chunks) {
      assembled.set(part, pos);
      pos += part.byteLength;
    }
    entry.chunks.length = 0;
    this.writeAtomic(blob, assembled);
  }

  getChunk(blob: string, ticket: string, offset: number, limit: number): { totalBytes: number; chunk: Uint8Array; done: boolean } {
    const now = this.now();
    this.sweepExpired(now);
    const entry = this.readTickets.get(ticket);
    if (!entry || entry.blob !== blob || entry.expiresAt < now) {
      this.readTickets.delete(ticket);
      throw new ProtocolError("unauthorized", "invalid blob read ticket");
    }
    const path = this.pathFor(blob);
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.readTickets.delete(ticket);
        throw new ProtocolError("not_found", "blob not found");
      }
      throw error;
    }
    try {
      const totalBytes = fstatSync(fd).size;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > totalBytes ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LOCAL_BLOB_CHUNK_BYTES) {
        throw new ProtocolError("invalid", "invalid blob chunk range");
      }
      const toRead = Math.min(totalBytes - offset, limit);
      const buf = new Uint8Array(toRead);
      let pos = 0;
      while (pos < toRead) {
        const count = readSync(fd, buf, pos, toRead - pos, offset + pos);
        if (count === 0) break;
        pos += count;
      }
      const chunk = pos === toRead ? buf : buf.subarray(0, pos);
      const done = offset + chunk.byteLength >= totalBytes;
      if (done) this.readTickets.delete(ticket);
      return { totalBytes, chunk, done };
    } finally {
      closeSync(fd);
    }
  }

  private writeAtomic(blob: string, bytes: Uint8Array): void {
    const target = this.pathFor(blob);
    const tmp = `${target}.${crypto.randomUUID()}.tmp`;
    writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600 });
    try {
      renameSync(tmp, target);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  getCiphertext(blob: string): Uint8Array | null {
    const path = this.pathFor(blob);
    if (!existsSync(path)) return null;
    return new Uint8Array(readFileSync(path));
  }

  delete(blob: string): boolean {
    const path = this.pathFor(blob);
    if (!existsSync(path)) return false;
    rmSync(path, { force: true });
    return true;
  }

  /** Fetch-compatible local transport for BlobTransfer (zero TCP, zero network). */
  createBlobFetch(): typeof fetch {
    const store = this;
    const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const match = /^\/v0\/blobs\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (!match) return new Response(null, { status: 404 });
      const blob = match[1]!;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT") {
        const auth = new Headers(init?.headers).get("Authorization") ?? "";
        const ticket = auth.startsWith("Bosun-Ticket ") ? auth.slice("Bosun-Ticket ".length) : "";
        const body = init?.body instanceof Uint8Array
          ? init.body
          : init?.body instanceof ArrayBuffer
            ? new Uint8Array(init.body)
            : null;
        if (!body) return new Response(null, { status: 400 });
        try {
          store.putCiphertext(blob, ticket, body);
          return new Response(null, { status: 201 });
        } catch {
          return new Response(null, { status: 403 });
        }
      }
      if (method === "GET") {
        const data = store.getCiphertext(blob);
        if (!data) return new Response(null, { status: 404 });
        return new Response(data as Uint8Array<ArrayBuffer>, {
          status: 200,
          headers: { "content-length": String(data.byteLength), "content-type": "application/octet-stream" },
        });
      }
      return new Response(null, { status: 405 });
    };
    return fn as typeof fetch;
  }
}

/**
 * Embedded relay broker serving local-mode and dual-path same-host sessions over Unix socket
 * and in-process virtual WebSockets.
 */
export class LocalRelayBroker {
  readonly daemonInstanceId: string;
  readonly generation: number;
  readonly blobs: LocalEncryptedBlobStore;
  private readonly db: Database;
  private readonly now: () => number;
  private readonly conns = new Set<PeerConn>();
  private readonly lists = new Map<string, DeviceList>();
  private readonly unixServers: Server[] = [];
  private readonly activeUnixSockets = new Set<Socket>();
  private checkpointTimer: ReturnType<typeof setInterval> | undefined;
  private nextConnId = 1;
  private closed = false;

  constructor(private readonly opts: LocalRelayOptions) {
    mkdirSync(opts.home, { recursive: true, mode: 0o700 });
    this.daemonInstanceId = opts.daemonInstanceId ?? crypto.randomUUID();
    this.generation = opts.generation ?? 1;
    this.now = opts.now ?? Date.now;
    this.blobs = new LocalEncryptedBlobStore(opts.home, this.now);
    const dbPath = join(opts.home, "local-relay.db");
    this.db = new Database(dbPath);
    try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA cache_size = -8000");
    this.db.run("PRAGMA journal_size_limit = 33554432");
    this.db.run("PRAGMA temp_store = MEMORY");
    this.db.run(SCHEMA);
    this.migrateSchema();
    this.checkpointTimer = setInterval(() => {
      if (this.closed) return;
      try { this.db.run("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* busy or closing */ }
    }, SQLITE_WAL_CHECKPOINT_MS);
    this.checkpointTimer.unref?.();
  }

  private migrateSchema(): void {
    const metaCols = this.db.query<{ name: string }, []>("PRAGMA table_info(local_relay_meta)").all();
    if (!metaCols.some(c => c.name === "cursor_seq")) {
      this.db.transaction(() => {
        this.db.run("ALTER TABLE local_relay_meta ADD COLUMN cursor_seq INTEGER");
        this.db.run("ALTER TABLE local_relay_meta ADD COLUMN cursor_hash TEXT");
      })();
    }
    this.db.run("CREATE UNIQUE INDEX IF NOT EXISTS local_relay_meta_stream ON local_relay_meta(account, thread, cursor_seq)");
    const acctCols = this.db.query<{ name: string }, []>("PRAGMA table_info(local_relay_accts)").all();
    if (acctCols.length > 0 && !acctCols.some(c => c.name === "key")) {
      this.db.transaction(() => {
        this.db.run("DROP TABLE local_relay_accts");
        this.db.run(`CREATE TABLE local_relay_accts (
          cursor INTEGER PRIMARY KEY AUTOINCREMENT,
          account TEXT NOT NULL,
          key TEXT NOT NULL,
          author TEXT NOT NULL,
          slot TEXT NOT NULL,
          rev INTEGER NOT NULL,
          envelope TEXT NOT NULL,
          UNIQUE (account, slot, author)
        ) STRICT`);
      })();
    }
    const delCols = this.db.query<{ name: string }, []>("PRAGMA table_info(local_relay_deleted)").all();
    if (delCols.length > 0 && !delCols.some(c => c.name === "digest")) {
      this.db.run("ALTER TABLE local_relay_deleted ADD COLUMN digest TEXT NOT NULL DEFAULT ''");
    }
  }

  /** Pre-seed a verified signed device list + initial grants (used by local-mode zero-click startup). */
  seedLocalIdentity(account: string, entries: readonly DeviceEntry[], grants: readonly GrantEnvelope[]): void {
    if (!isAccountId(account)) throw new ProtocolError("invalid", "invalid account id");
    const list = new DeviceList(account);
    this.db.transaction(() => {
      for (const entry of entries) {
        list.append(entry);
        const text = canonicalize(entry);
        const hash = b64u(entryHash(entry));
        this.db.query("INSERT OR IGNORE INTO local_relay_devs (account, seq, hash, envelope) VALUES (?, ?, ?, ?)")
          .run(account, entry.seq, hash, text);
      }
      // Require this daemon to be an active machine in the submitted DeviceList.
      list.requireActive(this.opts.daemon.device, "machine");
      let daemonGranted = false;
      for (const grant of grants) {
        verifyGrant(list, grant, { activeSealer: true });
        if (grant.account === account && grant.scope === account && grant.to === this.opts.daemon.device) {
          const opened = openGrant(grant, { list, reader: this.opts.daemon });
          opened.secret.fill(0);
          daemonGranted = true;
        }
        const text = canonicalize(grant);
        this.db.query(
          "INSERT OR IGNORE INTO local_relay_grants (account, scope, key_id, recipient, author, envelope) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(grant.account, grant.scope, grant.key, grant.to, grant.author, text);
      }
      if (!daemonGranted) {
        throw new ProtocolError("missing_key", "local bootstrap requires a valid account key grant for this daemon");
      }
      this.db.query("INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('account', ?)").run(account);
      this.db.query("INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('local_mode', '1')").run();
    })();
    this.lists.set(account, list);
  }

  /** Seed an account's verified device list when signed-in dual-path mode attaches locally. */
  syncAccountDeviceList(account: string, entries: readonly DeviceEntry[]): void {
    if (!isAccountId(account)) throw new ProtocolError("invalid", "invalid account id");
    const list = new DeviceList(account);
    this.db.transaction(() => {
      for (const entry of entries) {
        list.append(entry);
        const text = canonicalize(entry);
        const hash = b64u(entryHash(entry));
        this.db.query("INSERT OR IGNORE INTO local_relay_devs (account, seq, hash, envelope) VALUES (?, ?, ?, ?)")
          .run(account, entry.seq, hash, text);
      }
      this.db.query("INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('account', ?)").run(account);
      this.db.query("INSERT OR REPLACE INTO local_relay_state (k, v) VALUES ('local_mode', '0')").run();
    })();
    this.lists.set(account, list);
  }

  activeAccount(): string | null {
    return this.db.query<{ v: string }, []>("SELECT v FROM local_relay_state WHERE k = 'account'").get()?.v ?? null;
  }

  isLocalMode(): boolean {
    return this.db.query<{ v: string }, []>("SELECT v FROM local_relay_state WHERE k = 'local_mode'").get()?.v === "1";
  }

  private listOf(account: string): DeviceList | null {
    const cached = this.lists.get(account);
    if (cached) return cached;
    const rows = this.db.query<{ envelope: string }, [string]>(
      "SELECT envelope FROM local_relay_devs WHERE account = ? ORDER BY seq ASC",
    ).all(account);
    if (!rows.length) return null;
    const list = new DeviceList(account);
    for (const row of rows) list.append(JSON.parse(row.envelope));
    this.lists.set(account, list);
    return list;
  }

  /** In-process WebSocket for bosund (zero TCP, zero network). */
  openInProcessWebSocket(url = LOCAL_RELAY_URL): WebSocket {
    let conn!: PeerConn;
    const ws = new VirtualWebSocket(url, {
      onSend: (text) => {
        queueMicrotask(() => {
          if (!this.closed && !conn.closed) void this.handleRaw(conn, text);
        });
      },
      onClose: () => { this.detach(conn); },
    });
    conn = {
      id: this.nextConnId++,
      peerVerified: true,
      sendRaw: (text) => {
        queueMicrotask(() => {
          if (!conn.closed) ws._deliver(text);
        });
      },
      close: (code, reason) => {
        this.detach(conn);
        queueMicrotask(() => ws._closed(code, reason));
      },
      closed: false,
      mailboxReady: false,
      subs: new Map(),
      watches: new Set(),
    };
    this.conns.add(conn);
    queueMicrotask(() => { if (!this.closed && !conn.closed) ws._open(); });
    return ws as unknown as WebSocket;
  }

  /**
   * Serve the local relay protocol over `<socketDir>/<socketName>` (0700 dir, 0600 socket).
   * Enforces same-UID + inode pinning + peer PID/executable verification.
   */
  async listenUnixSocket(socketDir: string, socketName = LOCAL_RELAY_SOCKET): Promise<{ path: string; stop(): Promise<void> }> {
    ensurePrivateSocketDirectory(socketDir);
    const socketPath = join(socketDir, socketName);
    await this.removeStaleUnixSocket(socketPath);

    let pinned: ReturnType<typeof verifyPrivateSocketFile>;
    const server = createServer({ allowHalfOpen: false }, (socket) => {
      void this.admitUnixSocket(socket, socketPath, () => pinned);
    });
    await new Promise<void>((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => { server.off("error", reject); resolveListen(); });
    });
    try {
      pinned = verifyPrivateSocketFile(socketPath, false);
      chmodSync(socketPath, 0o600);
      verifySameSocketInode(socketPath, pinned);
    } catch (error) {
      server.close();
      throw error;
    }
    this.unixServers.push(server);
    return {
      path: socketPath,
      stop: () => new Promise<void>((resolveStop) => {
        for (const s of [...this.activeUnixSockets]) s.destroy();
        server.close(() => {
          try {
            if (existsSync(socketPath)) {
              verifySameSocketInode(socketPath, pinned);
              unlinkSync(socketPath);
            }
          } catch { /* socket already gone or replaced by a newer daemon */ }
          resolveStop();
        });
      }),
    };
  }

  /** Attach an already-verified inherited Unix socket (unsigned dev builds, §11.15.2). */
  attachInheritedSocket(socket: Socket): void {
    this.wireUnixSocket(socket, true);
  }

  private async removeStaleUnixSocket(socketPath: string): Promise<void> {
    let pinned: ReturnType<typeof verifyPrivateSocketFile>;
    try { pinned = verifyPrivateSocketFile(socketPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      await new Promise<void>((resolveDial, rejectDial) => {
        const probe = createConnection({ path: socketPath });
        probe.once("connect", () => { probe.destroy(); resolveDial(); });
        probe.once("error", rejectDial);
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      if (code !== "ECONNREFUSED") throw error;
      verifySameSocketInode(socketPath, pinned);
      unlinkSync(socketPath);
      return;
    }
    throw new Error("local relay socket is already listening");
  }

  private async admitUnixSocket(
    socket: Socket,
    socketPath: string,
    getPinned: () => ReturnType<typeof verifyPrivateSocketFile>,
  ): Promise<void> {
    try {
      const creds = readLocalPeerCredentials(socket);
      verifySameSocketInode(socketPath, getPinned());
      let peerVerified = false;
      if (this.opts.verifyPeer) {
        const identity = await processIdentity(creds.pid).catch(() => null);
        const allowed = await this.opts.verifyPeer({ uid: creds.uid, pid: creds.pid, identity });
        if (!allowed) {
          this.opts.log?.(`local relay rejected unverified peer pid=${creds.pid}`);
          socket.destroy();
          return;
        }
        peerVerified = true;
      }
      if (this.closed || socket.destroyed) { socket.destroy(); return; }
      this.wireUnixSocket(socket, peerVerified);
    } catch {
      socket.destroy();
    }
  }

  private wireUnixSocket(socket: Socket, peerVerified: boolean): void {
    this.activeUnixSockets.add(socket);
    let buffer = Buffer.alloc(0);
    const conn: PeerConn = {
      id: this.nextConnId++,
      peerVerified,
      external: true,
      sendRaw: (text) => {
        if (!socket.destroyed && socket.writable) socket.write(`${text}\n`);
      },
      close: () => {
        this.detach(conn);
        socket.destroy();
      },
      closed: false,
      mailboxReady: false,
      subs: new Map(),
      watches: new Set(),
    };
    this.conns.add(conn);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const nl = buffer.indexOf(10);
        if ((nl < 0 ? buffer.length : nl) > MAX_LOCAL_FRAME_BYTES) {
          conn.close(1009, "message too large");
          return;
        }
        if (nl < 0) return;
        const line = buffer.subarray(0, nl).toString("utf8");
        buffer = buffer.subarray(nl + 1);
        void this.handleRaw(conn, line);
      }
    });
    const cleanup = () => {
      this.activeUnixSockets.delete(socket);
      this.detach(conn);
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  private send(conn: PeerConn, msg: Record<string, unknown>): void {
    if (conn.closed) return;
    conn.sendRaw(JSON.stringify(msg));
  }

  private detach(conn: PeerConn): void {
    if (conn.closed) return;
    conn.closed = true;
    conn.upgrade?.abort();
    this.conns.delete(conn);
    if (conn.account && conn.device) {
      const stillOnline = [...this.conns].some(c => !c.closed && c.account === conn.account && c.device === conn.device);
      if (!stillOnline) this.broadcastPresence(conn.account, conn.device, false, conn);
    }
  }

  private broadcastPresence(account: string, device: string, online: boolean, skip?: PeerConn): void {
    const raw = JSON.stringify({ v: 0, t: "presence", device, online });
    for (const c of this.conns) {
      if (c !== skip && !c.closed && c.account === account && c.mode === "device") c.sendRaw(raw);
    }
  }

  private async upgradeAccount(conn: PeerConn, msg: Record<string, unknown>): Promise<void> {
    const report = (code: string) => this.send(conn, { v: 0, t: "error", code });
    if (!conn.external || !conn.peerVerified || conn.mode || conn.challenge) return report("unauthorized");
    const localAccount = this.activeAccount();
    if (!this.opts.onUpgradeAccount || !localAccount || !this.isLocalMode()) return report("local_unavailable");
    if (conn.upgrade) return report("busy");
    const { action, account, daemonInstanceId } = msg;
    if ((action !== "prepare" && action !== "commit" && action !== "detach") || !isAccountId(account) ||
        typeof msg.relay !== "string" || msg.relay.length > 2_048 || typeof daemonInstanceId !== "string" ||
        (action !== "commit" && msg.checkpoint !== undefined)) return report("invalid");
    if (daemonInstanceId !== this.daemonInstanceId) return report("wrong_instance");
    if (account === localAccount) return report("wrong_account");
    const abort = new AbortController();
    conn.upgrade = abort;
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]);
    try {
      const relay = localUpgradeRelay(msg.relay);
      const binding = { account, relay, daemonInstanceId };
      let request: LocalAccountUpgrade;
      if (action === "commit") {
        if (conn.preparedAccount?.account !== account || conn.preparedAccount.relay !== relay) return report("unauthorized");
        const checkpoint = parseCheckpoint(msg.checkpoint);
        if (checkpoint.account !== account) return report("wrong_account");
        // Bind the source to the local relay and its machine, never to fields supplied by the client.
        request = { ...binding, action, checkpoint, local: { account: localAccount, device: this.opts.daemon.device } };
      } else {
        request = { ...binding, action };
      }
      const result = await this.opts.onUpgradeAccount(request, signal);
      signal.throwIfAborted();
      if (action === "prepare") conn.preparedAccount = { account, relay };
      this.send(conn, { v: 0, t: "local_upgrade_account_result", action, account, daemonInstanceId, ...result });
    } catch (error) {
      report(error instanceof ProtocolError ? error.code : signal.aborted ? "timeout" : "local_unavailable");
    } finally {
      delete conn.upgrade;
    }
  }

  private async handleRaw(conn: PeerConn, raw: string): Promise<void> {
    if (conn.closed || this.closed) return;
    if (Buffer.byteLength(raw) > MAX_LOCAL_FRAME_BYTES) return conn.close(1009, "message too large");
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(raw); } catch {
      this.send(conn, { v: 0, t: "error", code: "invalid_json" });
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      this.send(conn, { v: 0, t: "error", code: "invalid" });
      return;
    }

    if (msg.v !== 0) {
      this.send(conn, { v: 0, t: "error", code: "unsupported_version" });
      return;
    }

    // Local-only control operations (only on verified same-UID + peer-checked local socket).
    if (msg.t === "local_upgrade_account") return this.upgradeAccount(conn, msg);
    if (msg.t === "local_status") {
      const existing = this.activeAccount();
      const paired = this.opts.isPaired?.() === true;
      const info = paired ? this.opts.pairedInfo?.() : undefined;
      const pairedAccount = info?.account ?? null;
      const pairedRelay = info?.relay ?? null;
      const statusAccount = existing ?? pairedAccount;
      const requestedAccount = typeof msg.account === "string" && isAccountId(msg.account) ? msg.account : null;
      let daemonJoinRequest: ReturnType<typeof joinRequest> | undefined;
      if (requestedAccount && !paired && (existing === null || existing === requestedAccount)) {
        daemonJoinRequest = joinRequest(this.opts.daemon, requestedAccount);
      } else if (existing && (requestedAccount === null || requestedAccount === existing)) {
        daemonJoinRequest = joinRequest(this.opts.daemon, existing);
      }
      this.send(conn, {
        v: 0, t: "local_status_result",
        daemonInstanceId: this.daemonInstanceId,
        generation: this.generation,
        version: VERSION,
        build: this.opts.build ?? 0,
        commit: this.opts.commit ?? "",
        device: this.opts.daemon.device,
        account: statusAccount,
        localMode: this.isLocalMode(),
        paired,
        ...(pairedAccount ? { pairedAccount } : {}),
        ...(pairedRelay ? { pairedRelay } : {}),
        ...(daemonJoinRequest ? { joinRequest: daemonJoinRequest } : {}),
      });
      return;
    }
    if (msg.t === "local_shutdown") {
      if (!conn.peerVerified) {
        this.send(conn, { v: 0, t: "error", code: "unauthorized" });
        return;
      }
      this.send(conn, { v: 0, t: "local_shutdown_ack", daemonInstanceId: this.daemonInstanceId });
      this.opts.onShutdownRequest?.();
      return;
    }
    if (msg.t === "local_bootstrap") {
      let release: (() => void) | null | undefined;
      try {
        release = this.opts.reserveBootstrap?.();
        if (this.opts.reserveBootstrap && !release) throw new ProtocolError("rv_busy", "another local enrollment is in progress");
        if (this.opts.isPaired?.() === true || this.activeAccount() !== null) {
          this.send(conn, { v: 0, t: "error", code: "already_paired" });
          return;
        }
        const account = msg.account;
        const entries = msg.entries as DeviceEntry[];
        const grants = msg.grants as GrantEnvelope[];
        if (!isAccountId(account) || !Array.isArray(entries) || !Array.isArray(grants)) {
          throw new ProtocolError("invalid", "invalid local bootstrap payload");
        }
        this.seedLocalIdentity(account, entries, grants);
        this.opts.onIdentityCommitted?.({ account, localMode: true });
        this.send(conn, {
          v: 0, t: "local_bootstrap_ok", account, device: this.opts.daemon.device,
          daemonInstanceId: this.daemonInstanceId, generation: this.generation,
        });
      } catch (error) {
        const code = error instanceof ProtocolError ? error.code : "invalid";
        this.send(conn, { v: 0, t: "error", code });
      } finally { release?.(); }
      return;
    }
    if (msg.t === "local_blob_put") {
      try {
        const blob = msg.blob;
        const ticket = msg.ticket;
        const offset = msg.offset;
        const data = msg.data;
        const final = msg.final === true;
        if (typeof blob !== "string" || typeof ticket !== "string" || typeof offset !== "number" ||
            typeof data !== "string") {
          throw new ProtocolError("invalid", "invalid local_blob_put");
        }
        const bytes = data.length > 0 ? fromB64u(data) : new Uint8Array(0);
        if (bytes.byteLength > MAX_LOCAL_BLOB_CHUNK_BYTES) {
          throw new ProtocolError("too_large", "local blob chunk too large");
        }
        this.blobs.putChunk(blob, ticket, offset, bytes, final);
        this.send(conn, { v: 0, t: "local_blob_put_ok", blob, offset, final });
      } catch (error) {
        const code = error instanceof ProtocolError ? error.code : "invalid";
        this.send(conn, { v: 0, t: "error", code });
      }
      return;
    }
    if (msg.t === "local_blob_get") {
      try {
        const blob = msg.blob;
        const ticket = msg.ticket;
        const offset = typeof msg.offset === "number" ? msg.offset : 0;
        const limit = typeof msg.limit === "number" ? msg.limit : MAX_LOCAL_BLOB_CHUNK_BYTES;
        if (typeof blob !== "string" || typeof ticket !== "string") {
          throw new ProtocolError("invalid", "invalid local_blob_get");
        }
        const res = this.blobs.getChunk(blob, ticket, offset, limit);
        this.send(conn, {
          v: 0, t: "local_blob_get_ok", blob,
          totalBytes: res.totalBytes, offset, data: b64u(res.chunk), done: res.done,
        });
      } catch (error) {
        const code = error instanceof ProtocolError ? error.code : "invalid";
        this.send(conn, { v: 0, t: "error", code });
      }
      return;
    }

    if (!conn.mode) {
      this.handleAuth(conn, msg);
      return;
    }

    switch (msg.t) {
      case "devs": return this.onDevs(conn, msg);
      case "dev": return this.onDev(conn, msg, raw);
      case "grants": return this.onGrants(conn, msg);
      case "grant": return this.onGrant(conn, msg, raw);
      case "discs": return this.onDiscs(conn, msg);
      case "disc": return this.onDisc(conn, msg, raw);
      case "sub": return this.onSub(conn, msg);
      case "rec": return this.onRec(conn, msg, raw);
      case "frm": return this.onFrm(conn, msg, raw);
      case "cmd": return this.onCmd(conn, msg, raw);
      case "ack": return this.onAck(conn, msg);
      case "device_direct": return this.onDeviceDirect(conn, msg, raw);
      case "meta":
      case "meta_publish": return this.onMeta(conn, msg, raw);
      case "meta_page_ack": return this.onMetaPageAck(conn, msg);
      case "acct": return this.onAcct(conn, msg, raw);
      case "accts": return this.onAccts(conn, msg);
      case "blob_put": return this.onBlobPut(conn, msg);
      case "blob_commit": return this.onBlobCommit(conn, msg);
      case "blob_get": return this.onBlobGet(conn, msg);
      case "blob_touch": return this.onBlobTouch(conn, msg);
      case "thread_deleted":
      case "thread_delete_status":
      case "thread_deletions": return this.onThreadDeletion(conn, msg, raw);
      default:
        this.send(conn, { v: 0, t: "error", code: "unknown_type" });
    }
  }

  private handleAuth(conn: PeerConn, msg: Record<string, unknown>): void {
    const unauthorized = (code = "unauthorized") => {
      this.send(conn, { v: 0, t: "error", code });
      conn.close(4401, code);
    };
    if (conn.challenge) {
      if (msg.t !== "auth" || typeof msg.sig !== "string" || msg.sig.length !== 86) return unauthorized();
      const { account, device, value } = conn.challenge;
      delete conn.challenge;
      const list = this.listOf(account);
      if (!list) return unauthorized();
      try {
        const member = list.requireKnown(device);
        if (member.revokedSeq !== undefined) {
          this.send(conn, { v: 0, t: "error", code: "revoked" });
          return conn.close(4403, "revoked");
        }
        const digest = relayAuthDigest(account, device, value, "device");
        if (!ed25519Verify(member.sign, digest, fromB64u(msg.sig))) return unauthorized();
      } catch {
        return unauthorized();
      }
      conn.account = account;
      conn.device = device;
      conn.mode = "device";
      const online = new Set<string>();
      for (const peer of this.conns) {
        if (!peer.closed && peer.account === account && peer.device) online.add(peer.device);
      }
      this.send(conn, {
        v: 0, t: "welcome", device, online: [...online],
        metaResume: true, threadDelete: true,
        localMode: this.isLocalMode(),
        daemonInstanceId: this.daemonInstanceId,
        generation: this.generation,
      });
      this.broadcastPresence(account, device, true, conn);
      // Drain undelivered mailbox items for this device.
      const pending = this.db.query<{ envelope: string }, [string, string]>(
        "SELECT envelope FROM local_relay_mailbox WHERE account = ? AND recipient = ? AND acked = 0 ORDER BY n ASC",
      ).all(account, device);
      for (const item of pending) conn.sendRaw(item.envelope);
      this.send(conn, { v: 0, t: "mailbox_end", count: pending.length });
      conn.mailboxReady = true;
      return;
    }

    if (msg.t !== "hello" || msg.mode !== "device" || !isAccountId(msg.account) || !isDeviceId(msg.device)) {
      return unauthorized();
    }
    const relayOrigin = new URL(LOCAL_RELAY_URL).origin;
    const value = { nonce: b64u(crypto.getRandomValues(new Uint8Array(32))), relay: relayOrigin, at: this.now() };
    conn.challenge = { account: msg.account, device: msg.device, value };
    this.send(conn, { v: 0, t: "challenge", ...value });
  }

  private onDevs(conn: PeerConn, msg: Record<string, unknown>): void {
    const account = msg.account;
    const after = typeof msg.after === "number" && Number.isSafeInteger(msg.after) && msg.after >= 0 ? msg.after : 0;
    if (typeof account !== "string" || account !== conn.account) return this.send(conn, { v: 0, t: "error", code: "wrong_account" });
    const rows = this.db.query<{ seq: number; hash: string; envelope: string }, [string, number, number]>(
      "SELECT seq, hash, envelope FROM local_relay_devs WHERE account = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
    ).all(account, after, PAGE_SIZE + 1);
    const more = rows.length > PAGE_SIZE;
    const page = more ? rows.slice(0, PAGE_SIZE) : rows;
    for (const row of page) conn.sendRaw(row.envelope);
    if (!more) conn.watches.add("devs");
    const last = this.db.query<{ seq: number; hash: string }, [string]>(
      "SELECT seq, hash FROM local_relay_devs WHERE account = ? ORDER BY seq DESC LIMIT 1",
    ).get(account);
    const next = page.at(-1)?.seq ?? after;
    this.send(conn, {
      v: 0, t: "devs_end", account, after, count: page.length, next, more,
      head: last ? { seq: last.seq, hash: last.hash } : null,
    });
  }

  private onDev(conn: PeerConn, msg: Record<string, unknown>, raw: string): void {
    let entry: DeviceEntry;
    try { entry = parseDeviceEntry(msg); } catch (e) {
      return this.send(conn, { v: 0, t: "rejected", code: e instanceof ProtocolError ? e.code : "invalid" });
    }
    if (entry.account !== conn.account) return this.send(conn, { v: 0, t: "rejected", account: entry.account, seq: entry.seq, code: "wrong_account" });
    if (entry.author !== conn.device) return this.send(conn, { v: 0, t: "rejected", account: entry.account, seq: entry.seq, code: "author_mismatch" });
    const current = this.listOf(entry.account);
    const nextList = new DeviceList(entry.account);
    for (const existing of current?.entries ?? []) nextList.append(existing);
    try { nextList.append(entry); } catch (e) {
      const h = nextList.head;
      return this.send(conn, {
        v: 0, t: "rejected", account: entry.account, seq: entry.seq,
        code: e instanceof ProtocolError ? e.code : "invalid",
        head: h ? { seq: h.seq, hash: b64u(h.hash) } : null,
      });
    }
    const text = canonicalize(entry);
    this.db.query("INSERT INTO local_relay_devs (account, seq, hash, envelope) VALUES (?, ?, ?, ?)")
      .run(entry.account, entry.seq, b64u(entryHash(entry)), text);
    this.lists.set(entry.account, nextList);
    this.send(conn, { v: 0, t: "dev_appended", account: entry.account, seq: entry.seq });
    for (const peer of this.conns) {
      if (peer !== conn && !peer.closed && peer.account === entry.account && peer.watches.has("devs")) peer.sendRaw(raw);
    }
  }

  private onGrants(conn: PeerConn, msg: Record<string, unknown>): void {
    const to = msg.to ?? conn.device;
    const after = typeof msg.after === "number" && Number.isSafeInteger(msg.after) && msg.after >= 0 ? msg.after : 0;
    if (typeof to !== "string" || to !== conn.device || !conn.account) return this.send(conn, { v: 0, t: "error", code: "invalid" });
    const scope = typeof msg.scope === "string" ? msg.scope : undefined;
    const rows = scope
      ? this.db.query<{ n: number; envelope: string }, [string, string, string, number, number]>(
          "SELECT n, envelope FROM local_relay_grants WHERE account = ? AND recipient = ? AND scope = ? AND n > ? ORDER BY n ASC LIMIT ?",
        ).all(conn.account, to, scope, after, PAGE_SIZE + 1)
      : this.db.query<{ n: number; envelope: string }, [string, string, number, number]>(
          "SELECT n, envelope FROM local_relay_grants WHERE account = ? AND recipient = ? AND n > ? ORDER BY n ASC LIMIT ?",
        ).all(conn.account, to, after, PAGE_SIZE + 1);
    const more = rows.length > PAGE_SIZE;
    const page = more ? rows.slice(0, PAGE_SIZE) : rows;
    for (const row of page) conn.sendRaw(row.envelope);
    this.send(conn, {
      v: 0, t: "grants_end", to, ...(scope !== undefined && { scope }),
      count: page.length, next: page.at(-1)?.n ?? after, more,
    });
  }

  private onGrant(conn: PeerConn, msg: Record<string, unknown>, raw: string): void {
    let grant: GrantEnvelope;
    try { grant = parseGrant(msg); } catch (e) {
      return this.send(conn, { v: 0, t: "rejected", code: e instanceof ProtocolError ? e.code : "invalid" });
    }
    const ref = { scope: grant.scope, key: grant.key, to: grant.to };
    if (grant.account !== conn.account) return this.send(conn, { v: 0, t: "rejected", ...ref, code: "wrong_account" });
    if (grant.author !== conn.device) return this.send(conn, { v: 0, t: "rejected", ...ref, code: "author_mismatch" });
    const list = this.listOf(grant.account);
    if (!list) return this.send(conn, { v: 0, t: "rejected", ...ref, code: "wrong_account" });
    try { verifyGrant(list, grant, { activeSealer: true }); } catch (e) {
      return this.send(conn, { v: 0, t: "rejected", ...ref, code: e instanceof ProtocolError ? e.code : "invalid" });
    }
    const existing = this.db.query<{ envelope: string }, [string, string, string, string]>(
      "SELECT envelope FROM local_relay_grants WHERE account = ? AND scope = ? AND key_id = ? AND recipient = ?",
    ).get(grant.account, grant.scope, grant.key, grant.to);
    if (existing) {
      this.send(conn, { v: 0, t: "granted", ...ref, duplicate: true });
      return;
    }
    this.db.query(
      "INSERT INTO local_relay_grants (account, scope, key_id, recipient, author, envelope) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(grant.account, grant.scope, grant.key, grant.to, grant.author, raw);
    this.send(conn, { v: 0, t: "granted", ...ref, duplicate: false });
    for (const peer of this.conns) {
      if (peer !== conn && !peer.closed && peer.account === grant.account && peer.device === grant.to) peer.sendRaw(raw);
    }
  }

  private onDiscs(conn: PeerConn, msg: Record<string, unknown>): void {
    const account = msg.account;
    const after = typeof msg.after === "string" ? msg.after : "";
    if (typeof account !== "string" || account !== conn.account) return this.send(conn, { v: 0, t: "error", code: "wrong_account" });
    conn.watches.add("discs");
    const rows = this.db.query<{ author: string; envelope: string }, [string, string, number]>(
      "SELECT author, envelope FROM local_relay_discs WHERE account = ? AND author > ? ORDER BY author ASC LIMIT ?",
    ).all(account, after, PAGE_SIZE + 1);
    const more = rows.length > PAGE_SIZE;
    const page = more ? rows.slice(0, PAGE_SIZE) : rows;
    for (const row of page) conn.sendRaw(row.envelope);
    this.send(conn, { v: 0, t: "discs_end", account, count: page.length, next: page.at(-1)?.author ?? after, more });
  }

  private onDisc(conn: PeerConn, msg: Record<string, unknown>, raw: string): void {
    let disc: ReturnType<typeof parseDiscovery>;
    try { disc = parseDiscovery(msg); } catch (e) {
      return this.send(conn, { v: 0, t: "rejected", code: e instanceof ProtocolError ? e.code : "invalid" });
    }
    if (disc.account !== conn.account) return this.send(conn, { v: 0, t: "rejected", account: disc.account, author: disc.author, seq: disc.seq, code: "wrong_account" });
    if (disc.author !== conn.device) return this.send(conn, { v: 0, t: "rejected", account: disc.account, author: disc.author, seq: disc.seq, code: "author_mismatch" });
    const list = this.listOf(disc.account);
    if (!list) return this.send(conn, { v: 0, t: "rejected", account: disc.account, author: disc.author, seq: disc.seq, code: "wrong_account" });
    try { verifyDiscovery(list, disc); } catch (e) {
      return this.send(conn, { v: 0, t: "rejected", account: disc.account, author: disc.author, seq: disc.seq, code: e instanceof ProtocolError ? e.code : "invalid" });
    }
    const prev = this.db.query<{ seq: number }, [string, string]>(
      "SELECT seq FROM local_relay_discs WHERE account = ? AND author = ?",
    ).get(disc.account, disc.author);
    if (prev && disc.seq <= prev.seq) {
      return this.send(conn, { v: 0, t: "rejected", account: disc.account, author: disc.author, seq: disc.seq, code: "stale" });
    }
    this.db.query("INSERT OR REPLACE INTO local_relay_discs (account, author, seq, envelope) VALUES (?, ?, ?, ?)")
      .run(disc.account, disc.author, disc.seq, raw);
    this.send(conn, { v: 0, t: "disc_stored", account: disc.account, author: disc.author, seq: disc.seq });
    for (const peer of this.conns) {
      if (peer !== conn && !peer.closed && peer.account === disc.account && peer.watches.has("discs")) peer.sendRaw(raw);
    }
  }

  private threadHead(account: string, thread: string): { epoch: number; seq: number; hash: string; writer: string } | null {
    return this.db.query<{ epoch: number; seq: number; hash: string; writer: string }, [string, string]>(
      "SELECT epoch, seq, hash, writer FROM local_relay_records WHERE account = ? AND thread = ? ORDER BY epoch DESC, seq DESC LIMIT 1",
    ).get(account, thread) ?? null;
  }

  private onRec(conn: PeerConn, msg: Record<string, unknown>, raw: string): void {
    let rec: ReturnType<typeof parseRecordEnvelope>;
    try { rec = parseRecordEnvelope(msg); } catch (e) {
      return this.send(conn, { v: 0, t: "rejected", code: e instanceof ProtocolError ? e.code : "invalid" });
    }
    const account = conn.account!;
    if (rec.author !== conn.device) {
      return this.send(conn, { v: 0, t: "rejected", thread: rec.thread, epoch: rec.epoch, seq: rec.seq, code: "author_mismatch" });
    }
    const head = this.threadHead(account, rec.thread);
    const headInfo = head ? { epoch: head.epoch, seq: head.seq, hash: head.hash } : null;
    const reject = (code: string) => this.send(conn, { v: 0, t: "rejected", thread: rec.thread, epoch: rec.epoch, seq: rec.seq, code, head: headInfo });
    if (!head) {
      if (rec.epoch !== 0) return reject("epoch_mismatch");
      const check = checkAppend({ seq: 0, hash: genesisHash() }, rec);
      if (!check.ok) return reject(check.code);
    } else {
      if (rec.author !== head.writer) return reject("not_writer");
      if (rec.epoch === head.epoch) {
        const check = checkAppend({ seq: head.seq, hash: fromB64u(head.hash) }, rec);
        if (!check.ok) return reject(check.code);
      } else if (rec.epoch === head.epoch + 1) {
        const check = checkAppend({ seq: 0, hash: fromB64u(head.hash) }, rec);
        if (!check.ok) return reject(check.code);
      } else {
        return reject(rec.epoch < head.epoch ? "epoch_closed" : "epoch_mismatch");
      }
    }
    const hash = b64u(recordHash(headerOf(rec), fromB64u(rec.ct), fromB64u(rec.sig)));
    this.db.query(
      "INSERT INTO local_relay_records (account, thread, epoch, seq, hash, writer, envelope) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(account, rec.thread, rec.epoch, rec.seq, hash, rec.author, raw);
    this.send(conn, { v: 0, t: "appended", thread: rec.thread, epoch: rec.epoch, seq: rec.seq });
    for (const peer of this.conns) {
      if (peer === conn || peer.closed || peer.account !== account) continue;
      const sub = peer.subs.get(rec.thread);
      if (sub?.live) peer.sendRaw(raw);
    }
  }

  private onSub(conn: PeerConn, msg: Record<string, unknown>): void {
    const account = conn.account!;
    const thread = msg.thread;
    if (typeof thread !== "string" || !thread) return this.send(conn, { v: 0, t: "error", code: "invalid" });
    const deleted = this.db.query<{ marker: string }, [string, string]>(
      "SELECT marker FROM local_relay_deleted WHERE account = ? AND thread = ?",
    ).get(account, thread);
    if (deleted) {
      conn.sendRaw(deleted.marker);
      return;
    }
    const head = this.threadHead(account, thread);
    if (msg.epoch !== undefined && (typeof msg.epoch !== "number" || !Number.isSafeInteger(msg.epoch) || msg.epoch < 0)) {
      return this.send(conn, { v: 0, t: "error", code: "invalid" });
    }
    if (msg.after !== undefined && (typeof msg.after !== "number" || !Number.isSafeInteger(msg.after) || msg.after < 0)) {
      return this.send(conn, { v: 0, t: "error", code: "invalid" });
    }
    let resume: MetaResume | undefined;
    if (msg.metaResume !== undefined) {
      const request = msg.metaResume as Record<string, unknown> | null;
      if (!request || typeof request !== "object" || !isMetaSubscriptionId(request.id) || msg.meta !== undefined) {
        return this.send(conn, { v: 0, t: "error", code: "invalid", thread });
      }
      let cursor: MetaStreamCursor;
      try { cursor = parseMetaStreamCursor(request.after); }
      catch { return this.send(conn, { v: 0, t: "error", code: "invalid", thread }); }
      this.metaHead(account, thread);
      const pinned = cursor.seq === 0 ? EMPTY_META_CURSOR : this.db.query<MetaStreamCursor, [string, string, number]>(
        "SELECT cursor_seq AS seq, cursor_hash AS hash FROM local_relay_meta WHERE account = ? AND thread = ? AND cursor_seq = ?",
      ).get(account, thread, cursor.seq);
      if (!pinned || !equalMetaCursor(pinned, cursor)) {
        conn.subs.delete(thread);
        return this.send(conn, { v: 0, t: "meta_reset_required", thread, id: request.id });
      }
      resume = { id: request.id, cursor };
    }
    const sub: LocalSubscription = {
      epoch: msg.epoch !== undefined ? (msg.epoch as number) : (head?.epoch ?? 0),
      after: msg.after !== undefined ? (msg.after as number) : 0,
      live: false, meta: msg.meta === true, ...(resume && { resume }),
    };
    conn.subs.set(thread, sub);
    this.sendRecordPages(conn, thread, sub, head);
    if (resume) this.sendMetaPage(conn, thread, resume);
    else {
      sub.live = true;
      if (sub.meta) {
        const metaRows = this.db.query<{ envelope: string }, [string, string]>(
          "SELECT envelope FROM local_relay_meta WHERE account = ? AND thread = ? ORDER BY seq ASC",
        ).all(account, thread);
        for (const r of metaRows) conn.sendRaw(r.envelope);
      }
    }
  }

  private sendRecordPages(conn: PeerConn, thread: string, sub: LocalSubscription, head: ReturnType<LocalRelayBroker["threadHead"]>): void {
    const { account } = conn;
    const headInfo = head ? { epoch: head.epoch, seq: head.seq, hash: head.hash } : null;
    if (!head) {
      this.send(conn, { v: 0, t: "page_end", thread, epoch: sub.epoch, after: sub.after, count: 0, more: false, head: null });
      return;
    }
    for (;;) {
      const { epoch, after } = sub;
      const rows = this.db.query<{ seq: number; envelope: string }, [string, string, number, number, number]>(
        "SELECT seq, envelope FROM local_relay_records WHERE account = ? AND thread = ? AND epoch = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      ).all(account!, thread, epoch, after, PAGE_SIZE);
      for (const r of rows) conn.sendRaw(r.envelope);
      sub.after = rows.at(-1)?.seq ?? after;
      const atHead = epoch > head.epoch || (epoch === head.epoch && sub.after >= head.seq);
      this.send(conn, { v: 0, t: "page_end", thread, epoch, after, count: rows.length, more: !atHead, head: headInfo });
      if (atHead) return;
      if (rows.length < PAGE_SIZE) { sub.epoch += 1; sub.after = 0; }
    }
  }

  private metaHead(account: string, thread: string): MetaStreamCursor {
    const head = this.db.query<{ seq: number | null; hash: string | null }, [string, string]>(
      "SELECT cursor_seq AS seq, cursor_hash AS hash FROM local_relay_meta WHERE account = ? AND thread = ? ORDER BY cursor_seq DESC LIMIT 1",
    ).get(account, thread);
    if (!head) return EMPTY_META_CURSOR;
    if (head.seq !== null && head.hash !== null) return { seq: head.seq, hash: head.hash };
    // Existing rows stored the global row ID and digest only. Backfill on first access
    // to this thread so a daemon restart never has to scan every thread's metadata.
    return this.db.transaction(() => {
      let cursor = EMPTY_META_CURSOR;
      const rows = this.db.query<{ seq: number; digest: string }, [string, string]>(
        "SELECT seq, digest FROM local_relay_meta WHERE account = ? AND thread = ? ORDER BY seq ASC",
      ).all(account, thread);
      const write = this.db.query("UPDATE local_relay_meta SET cursor_seq = ?, cursor_hash = ? WHERE seq = ?");
      for (const row of rows) {
        cursor = extendMetaCursor(account, thread, cursor, row.digest);
        write.run(cursor.seq, cursor.hash, row.seq);
      }
      return cursor;
    })();
  }

  private sendMetaPage(conn: PeerConn, thread: string, resume: MetaResume): void {
    const account = conn.account!;
    const head = this.metaHead(account, thread);
    const after = resume.cursor;
    const rows = this.db.query<MetaStreamCursor & { envelope: string }, [string, string, number, number]>(
      "SELECT cursor_seq AS seq, cursor_hash AS hash, envelope FROM local_relay_meta " +
      "WHERE account = ? AND thread = ? AND cursor_seq > ? ORDER BY cursor_seq ASC LIMIT ?",
    ).all(account, thread, after.seq, META_PAGE_ROWS);
    let next = after, count = 0, bytes = 0;
    for (const row of rows) {
      bytes += Buffer.byteLength(row.envelope);
      if (bytes > META_PAGE_BYTES) break;
      conn.sendRaw(row.envelope);
      next = { seq: row.seq, hash: row.hash };
      count++;
    }
    resume.awaiting = next;
    this.send(conn, { v: 0, t: "meta_page_end", thread, id: resume.id, after, next, head, count });
  }

  private onMetaPageAck(conn: PeerConn, msg: Record<string, unknown>): void {
    const { thread, id } = msg;
    const invalid = () => this.send(conn, { v: 0, t: "error", code: "invalid" });
    if (typeof thread !== "string" || !isMetaSubscriptionId(id)) return invalid();
    const sub = conn.subs.get(thread);
    const resume = sub?.resume;
    if (!sub || sub.live || !resume?.awaiting || resume.id !== id) return invalid();
    let next: MetaStreamCursor;
    try { next = parseMetaStreamCursor(msg.next); } catch { return invalid(); }
    if (!equalMetaCursor(resume.awaiting, next)) return invalid();
    delete resume.awaiting;
    resume.cursor = next;
    const account = conn.account!;
    const head = this.threadHead(account, thread);
    if (head && (head.epoch !== sub.epoch || head.seq !== sub.after)) {
      this.sendRecordPages(conn, thread, sub, head);
      return this.sendMetaPage(conn, thread, resume);
    }
    if (!equalMetaCursor(next, this.metaHead(account, thread))) return this.sendMetaPage(conn, thread, resume);
    const records = head ? { epoch: head.epoch, seq: head.seq, hash: head.hash } : null;
    this.send(conn, { v: 0, t: "meta_live", thread, id, records, meta: next });
    sub.live = true;
  }

  private onMeta(conn: PeerConn, msg: Record<string, unknown>, raw: string): void {
    const account = conn.account!;
    const text = msg.t === "meta_publish" && typeof msg.envelope === "string" ? msg.envelope : raw;
    let env: ReturnType<typeof parseMetaEnvelope>;
    try { env = parseMetaEnvelope(JSON.parse(text)); } catch (e) {
      return this.send(conn, { v: 0, t: "error", code: e instanceof ProtocolError ? e.code : "invalid" });
    }
    const { thread } = env;
    const digest = metaEnvelopeDigest(new TextEncoder().encode(text));
    const head = this.metaHead(account, thread);
    const sub = conn.subs.get(thread);
    const reply = (at: MetaStreamCursor, duplicate: boolean) => {
      if (sub?.resume && sub.live) this.send(conn, { v: 0, t: "meta_stored", thread, digest, at, duplicate });
    };
    const existing = this.db.query<MetaStreamCursor, [string, string, string]>(
      "SELECT cursor_seq AS seq, cursor_hash AS hash FROM local_relay_meta WHERE account = ? AND thread = ? AND digest = ?",
    ).get(account, thread, digest);
    if (existing) return reply(existing, true);
    const at = extendMetaCursor(account, thread, head, digest);
    this.db.query(
      "INSERT INTO local_relay_meta (account, thread, digest, envelope, cursor_seq, cursor_hash) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(account, thread, digest, text, at.seq, at.hash);
    reply(at, false);
    for (const peer of this.conns) {
      const watch = peer.subs.get(thread);
      if (peer.closed || peer.account !== account || !watch?.live) continue;
      if (!watch.resume) {
        if (peer !== conn) peer.sendRaw(text);
        continue;
      }
      peer.sendRaw(text);
      this.send(peer, { v: 0, t: "meta_page_end", thread, id: watch.resume.id, after: watch.resume.cursor, next: at, head: at, count: 1 });
      watch.resume.cursor = at;
    }
  }

  private onFrm(conn: PeerConn, msg: Record<string, unknown>, raw: string): void {
    let env: ReturnType<typeof parseFrameEnvelope>;
    try { env = parseFrameEnvelope(msg); } catch (e) {
      return this.send(conn, { v: 0, t: "error", code: e instanceof ProtocolError ? e.code : "invalid" });
    }
    if (env.author !== conn.device) return this.send(conn, { v: 0, t: "error", code: "author_mismatch", thread: env.thread });
    for (const peer of this.conns) {
      if (peer !== conn && !peer.closed && peer.account === conn.account && peer.subs.get(env.thread)?.live) peer.sendRaw(raw);
    }
  }

  private onCmd(conn: PeerConn, msg: Record<string, unknown>, raw: string): void {
    let cmd: ReturnType<typeof parseCommandEnvelope>;
    try { cmd = parseCommandEnvelope(msg); } catch (e) {
      return this.send(conn, { v: 0, t: "error", code: e instanceof ProtocolError ? e.code : "invalid", id: msg.id });
    }
    const account = conn.account!;
    if (cmd.from !== conn.device) return this.send(conn, { v: 0, t: "error", code: "from_mismatch", id: cmd.id });
    const existing = this.db.query<{ n: number }, [string, string, string, string]>(
      "SELECT n FROM local_relay_mailbox WHERE account = ? AND recipient = ? AND sender = ? AND id = ?",
    ).get(account, cmd.to, cmd.from, cmd.id);
    if (existing) {
      this.send(conn, { v: 0, t: "queued", id: cmd.id, to: cmd.to, duplicate: true });
      return;
    }
    this.db.query(
      "INSERT INTO local_relay_mailbox (account, id, recipient, sender, envelope) VALUES (?, ?, ?, ?, ?)",
    ).run(account, cmd.id, cmd.to, cmd.from, raw);
    this.send(conn, { v: 0, t: "queued", id: cmd.id, to: cmd.to, duplicate: false });
    for (const peer of this.conns) {
      if (!peer.closed && peer.account === account && peer.device === cmd.to && peer.mailboxReady) peer.sendRaw(raw);
    }
  }

  private onAck(conn: PeerConn, msg: Record<string, unknown>): void {
    const id = String(msg.id ?? "");
    const from = String(msg.from ?? "");
    const res = this.db.query(
      "UPDATE local_relay_mailbox SET acked = 1 WHERE account = ? AND recipient = ? AND sender = ? AND id = ? AND acked = 0",
    ).run(conn.account!, conn.device!, from, id);
    this.send(conn, { v: 0, t: "acked", id, from, ok: res.changes > 0 });
  }

  private onDeviceDirect(conn: PeerConn, msg: Record<string, unknown>, raw: string): void {
    let cmd: ReturnType<typeof parseCommandEnvelope>;
    try {
      if (Buffer.byteLength(raw) > MAX_DIRECT_BYTES) throw new ProtocolError("too_large", "direct frame too large");
      cmd = parseCommandEnvelope(msg.cmd);
      if (!isDirectId(cmd.id) && !isTerminalEnvelopeId(cmd.id)) throw new ProtocolError("invalid", "invalid direct id");
    } catch (e) {
      return this.send(conn, { v: 0, t: "error", code: e instanceof ProtocolError ? e.code : "invalid" });
    }
    if (cmd.from !== conn.device) return this.send(conn, { v: 0, t: "error", code: "from_mismatch", id: cmd.id });
    const target = [...this.conns].find(c => !c.closed && c.account === conn.account && c.device === cmd.to && c.mailboxReady);
    if (!target) return this.send(conn, { v: 0, t: "error", code: "direct_unavailable", id: cmd.id });
    target.sendRaw(raw);
  }

  private onAcct(conn: PeerConn, _msg: Record<string, unknown>, raw: string): void {
    const account = conn.account!;
    const list = this.listOf(account);
    if (!list) return this.send(conn, { v: 0, t: "rejected", account, code: "wrong_account" });
    let envelope: ReturnType<typeof verifyAccountSetting>;
    try {
      list.requireActive(conn.device!);
      envelope = verifyAccountSetting(list, raw);
      if (envelope.author !== conn.device) {
        throw new ProtocolError("wrong_author", "settings author is outside the socket identity");
      }
      if (envelope.key !== requireAccountSettingsWriteKey(list)) {
        throw new ProtocolError("stale_key", "account settings writes need the current key");
      }
    } catch (error) {
      const code = error instanceof ProtocolError ? error.code : "invalid";
      return this.send(conn, { v: 0, t: "rejected", account, code });
    }
    const { key, slot, author, rev } = envelope;
    const ref = { account, author, key, slot, rev };
    const existing = this.db.query<{ cursor: number; rev: number; key: string; envelope: string }, [string, string, string]>(
      "SELECT cursor, rev, key, envelope FROM local_relay_accts WHERE account = ? AND slot = ? AND author = ?",
    ).get(account, slot, author);
    if (existing) {
      if (rev < existing.rev) {
        return this.send(conn, { v: 0, t: "rejected", ...ref, code: "stale" });
      }
      if (existing.key !== key) {
        return this.send(conn, { v: 0, t: "rejected", ...ref, code: "conflict" });
      }
      if (rev === existing.rev) {
        if (existing.envelope !== raw) {
          return this.send(conn, { v: 0, t: "rejected", ...ref, code: "conflict" });
        }
        this.send(conn, { v: 0, t: "acct_stored", ...ref, cursor: encodeAcctCursor(existing.cursor), duplicate: true });
        return;
      }
    }
    const res = this.db.query(
      "INSERT OR REPLACE INTO local_relay_accts (account, key, author, slot, rev, envelope) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(account, key, author, slot, rev, raw);
    const cursor = Number(res.lastInsertRowid);
    this.send(conn, { v: 0, t: "acct_stored", ...ref, cursor: encodeAcctCursor(cursor), duplicate: false });
    for (const peer of this.conns) {
      if (peer !== conn && !peer.closed && peer.account === account && peer.watches.has("accts")) peer.sendRaw(raw);
    }
  }

  private onAccts(conn: PeerConn, msg: Record<string, unknown>): void {
    const account = conn.account!;
    if (msg.account !== undefined && msg.account !== account) {
      return this.send(conn, { v: 0, t: "error", code: "wrong_account" });
    }
    let after: number;
    try {
      after = decodeAcctCursor(msg.after);
    } catch {
      return this.send(conn, { v: 0, t: "error", code: "invalid" });
    }
    conn.watches.add("accts");
    const rows = this.db.query<{ cursor: number; envelope: string }, [string, number, number]>(
      "SELECT cursor, envelope FROM local_relay_accts WHERE account = ? AND cursor > ? ORDER BY cursor ASC LIMIT ?",
    ).all(account, after, ACCTS_PAGE_SIZE + 1);
    const more = rows.length > ACCTS_PAGE_SIZE;
    const page = more ? rows.slice(0, ACCTS_PAGE_SIZE) : rows;
    for (const r of page) conn.sendRaw(r.envelope);
    const next = page.length ? encodeAcctCursor(page.at(-1)!.cursor) : (after > 0 ? encodeAcctCursor(after) : null);
    this.send(conn, { v: 0, t: "accts_end", account, count: page.length, next, more });
  }

  private onBlobPut(conn: PeerConn, msg: Record<string, unknown>): void {
    const id = msg.id;
    const blob = msg.blob;
    const bytes = msg.bytes;
    try {
      if (typeof blob !== "string" || typeof bytes !== "number") throw new ProtocolError("invalid", "invalid blob_put");
      const res = this.blobs.reserve(blob, bytes);
      if (res.exists) {
        this.send(conn, { v: 0, t: "blob_exists", id, blob });
      } else {
        this.send(conn, {
          v: 0, t: "blob_put_ticket", id, blob, ticket: res.ticket,
          url: `https://127.0.0.1/v0/blobs/${blob}`, expiresAt: res.expiresAt,
        });
      }
    } catch {
      this.send(conn, { v: 0, t: "rejected", id, code: "invalid" });
    }
  }

  private onBlobCommit(conn: PeerConn, msg: Record<string, unknown>): void {
    const id = msg.id;
    const blob = msg.blob;
    if (typeof blob === "string" && this.blobs.has(blob)) {
      this.send(conn, { v: 0, t: "blob_committed", id, blob });
    } else {
      this.send(conn, { v: 0, t: "rejected", id, code: "not_found" });
    }
  }

  private onBlobGet(conn: PeerConn, msg: Record<string, unknown>): void {
    const id = msg.id;
    const blob = msg.blob;
    const readTicket = typeof blob === "string" ? this.blobs.issueReadTicket(blob) : null;
    if (typeof blob === "string" && readTicket) {
      this.send(conn, {
        v: 0, t: "blob_get_url", id, blob,
        url: `https://127.0.0.1/v0/blobs/${blob}?ticket=${readTicket.ticket}`,
        expiresAt: readTicket.expiresAt,
      });
    } else {
      this.send(conn, { v: 0, t: "rejected", id, code: "not_found" });
    }
  }

  private onBlobTouch(conn: PeerConn, msg: Record<string, unknown>): void {
    this.send(conn, { v: 0, t: "blob_touched", id: msg.id });
  }

  private onThreadDeletion(conn: PeerConn, msg: Record<string, unknown>, raw: string): void {
    const account = conn.account!;
    const list = this.listOf(account);
    if (!list) return this.send(conn, { v: 0, t: "error", code: "wrong_account" });
    if (msg.t === "thread_deleted") {
      try {
        const parsed = parseThreadDeleted(msg);
        if (parsed.account !== account) throw new ProtocolError("wrong_account", "thread deletion is for another account");
        if (parsed.writer !== conn.device) throw new ProtocolError("not_writer", "thread deletion sender is not its writer");
        const { marker, digest } = verifyThreadDeleted(parsed, { list });
        const existing = this.db.query<{ digest: string; marker: string }, [string, string]>(
          "SELECT digest, marker FROM local_relay_deleted WHERE account = ? AND thread = ?",
        ).get(account, marker.thread);
        if (existing) {
          const existingDigest = existing.digest || verifyThreadDeleted(JSON.parse(existing.marker), { list }).digest;
          if (existingDigest !== digest) {
            return this.send(conn, { v: 0, t: "error", code: "thread_deleted", thread: marker.thread });
          }
          this.send(conn, { v: 0, t: "thread_delete_state", thread: marker.thread, digest: existingDigest, state: "purged" });
          return;
        }
        this.db.transaction(() => {
          this.db.query("INSERT INTO local_relay_deleted (account, thread, digest, marker) VALUES (?, ?, ?, ?)")
            .run(account, marker.thread, digest, raw);
          this.db.query("DELETE FROM local_relay_records WHERE account = ? AND thread = ?").run(account, marker.thread);
          this.db.query("DELETE FROM local_relay_meta WHERE account = ? AND thread = ?").run(account, marker.thread);
        })();
        this.send(conn, { v: 0, t: "thread_delete_state", thread: marker.thread, digest, state: "purged" });
        for (const peer of this.conns) {
          if (peer !== conn && !peer.closed && peer.account === account && peer.mode === "device") {
            peer.sendRaw(raw);
          }
        }
      } catch (error) {
        const code = error instanceof ProtocolError ? error.code : "invalid";
        this.send(conn, { v: 0, t: "error", code, ...(typeof msg.thread === "string" ? { thread: msg.thread } : {}) });
      }
      return;
    }
    if (msg.t === "thread_delete_status") {
      try {
        const query = parseThreadDeleteStatus(msg);
        const row = this.db.query<{ digest: string; marker: string }, [string, string]>(
          "SELECT digest, marker FROM local_relay_deleted WHERE account = ? AND thread = ?",
        ).get(account, query.thread);
        if (!row) {
          return this.send(conn, { v: 0, t: "error", code: "unknown_thread", thread: query.thread });
        }
        const rowDigest = row.digest || verifyThreadDeleted(JSON.parse(row.marker), { list }).digest;
        if (rowDigest !== query.digest) {
          return this.send(conn, { v: 0, t: "error", code: "thread_deleted", thread: query.thread });
        }
        this.send(conn, { v: 0, t: "thread_delete_state", thread: query.thread, digest: rowDigest, state: "purged" });
      } catch (error) {
        const code = error instanceof ProtocolError ? error.code : "invalid";
        this.send(conn, { v: 0, t: "error", code, ...(typeof msg.thread === "string" ? { thread: msg.thread } : {}) });
      }
      return;
    }
    if (msg.t === "thread_deletions") {
      try {
        const query = parseThreadDeletions(msg);
        const rows = this.db.query<{ position: number; marker: string }, [string, number, number]>(
          "SELECT position, marker FROM local_relay_deleted WHERE account = ? AND position > ? ORDER BY position ASC LIMIT ?",
        ).all(account, query.after, THREAD_DELETION_PAGE_ROWS);
        const head = this.db.query<{ position: number }, [string]>(
          "SELECT COALESCE(MAX(position), 0) AS position FROM local_relay_deleted WHERE account = ?",
        ).get(account)?.position ?? 0;
        const entries: unknown[] = [];
        let next = query.after;
        const page: Record<string, unknown> = {
          v: 0, t: "thread_deletions_page", id: query.id, after: query.after, next, head, entries,
        };
        let bytes = envelopeBytes(page);
        for (const r of rows) {
          const parsed = JSON.parse(r.marker);
          const nextBytes = bytes + Buffer.byteLength(r.marker) + Number(entries.length > 0)
            + String(r.position).length - String(next).length;
          if (nextBytes > THREAD_DELETION_PAGE_BYTES || entries.length >= THREAD_DELETION_PAGE_ROWS) break;
          entries.push(parsed);
          next = r.position;
          bytes = nextBytes;
        }
        page.next = next;
        this.send(conn, page);
      } catch (error) {
        const code = error instanceof ProtocolError ? error.code : "invalid";
        this.send(conn, { v: 0, t: "error", code });
      }
    }
  }

  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.checkpointTimer);
    this.checkpointTimer = undefined;
    this.blobs.close();
    for (const c of [...this.conns]) c.close(1000, "shutdown");
    for (const s of [...this.activeUnixSockets]) s.destroy();
    await Promise.all(this.unixServers.map(srv => new Promise<void>(resolve => srv.close(() => resolve()))));
    try {
      this.db.run("PRAGMA busy_timeout = 0");
      this.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch { /* ignore on shutdown */ }
    this.db.close();
  }
}

/**
 * Connect a client (LiveSession / RelayConnection) directly to `local-relay.sock` as a standard
 * WebSocket-compatible transport, verifying 0700/0600 permissions, socket inode, same-UID peer,
 * and optional daemonInstanceId fencing.
 */
export function connectLocalRelayWebSocket(
  socketPath: string,
  options: { expectedInstanceId?: string; verifyPeer?: (peer: LocalPeerInfo) => boolean | Promise<boolean> } = {},
): WebSocket {
  let rawSocket: Socket | null = null;
  let closed = false;
  const ws = new VirtualWebSocket(LOCAL_RELAY_URL, {
    onSend: (text) => {
      if (rawSocket && !rawSocket.destroyed && rawSocket.writable) rawSocket.write(`${text}\n`);
    },
    onClose: () => {
      closed = true;
      rawSocket?.destroy();
    },
  });

  void (async () => {
    try {
      const pinned = verifyPrivateSocketFile(socketPath);
      const socket = await new Promise<Socket>((resolveDial, rejectDial) => {
        const s = createConnection({ path: socketPath });
        s.once("connect", () => resolveDial(s));
        s.once("error", rejectDial);
      });
      try {
        const creds = readLocalPeerCredentials(socket);
        verifySameSocketInode(socketPath, pinned);
        if (options.verifyPeer) {
          const id = await processIdentity(creds.pid).catch(() => null);
          if (!(await options.verifyPeer({ uid: creds.uid, pid: creds.pid, identity: id }))) {
            throw new ProtocolError("local_peer", "unverified local daemon peer");
          }
        }
      } catch (error) {
        socket.destroy();
        throw error;
      }
      if (closed) { socket.destroy(); return; }
      rawSocket = socket;
      let buffer = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          const nl = buffer.indexOf(10);
          if ((nl < 0 ? buffer.length : nl) > MAX_LOCAL_FRAME_BYTES) {
            socket.destroy();
            ws._closed(1009, "message too large");
            return;
          }
          if (nl < 0) return;
          const line = buffer.subarray(0, nl).toString("utf8");
          buffer = buffer.subarray(nl + 1);
          if (options.expectedInstanceId) {
            try {
              const parsed = JSON.parse(line) as { t?: unknown; daemonInstanceId?: unknown };
              if (parsed.t === "welcome" && parsed.daemonInstanceId !== options.expectedInstanceId) {
                socket.destroy();
                ws._closed(4409, "instance_fenced");
                return;
              }
            } catch { /* let protocol layer handle malformed JSON */ }
          }
          ws._deliver(line);
        }
      });
      socket.on("close", () => ws._closed(1006, "closed"));
      socket.on("error", () => ws._closed(1006, "error"));
      ws._open();
    } catch {
      ws._closed(1006, "connect_failed");
    }
  })();

  return ws as unknown as WebSocket;
}

export interface LocalRelayRpcOptions {
  timeoutMs?: number;
  expectedPid?: number;
  verifyPeer?: (peer: LocalPeerInfo) => boolean | Promise<boolean>;
}

/** One-shot JSON RPC over a verified local-relay.sock (status, bootstrap, graceful shutdown). */
export async function localRelayRpc<T extends Record<string, unknown>>(
  socketPath: string,
  request: Record<string, unknown>,
  timeoutOrOpts: number | LocalRelayRpcOptions = 3_000,
): Promise<T> {
  const opts: LocalRelayRpcOptions = typeof timeoutOrOpts === "number" ? { timeoutMs: timeoutOrOpts } : timeoutOrOpts;
  const timeoutMs = opts.timeoutMs ?? 3_000;
  const pinned = verifyPrivateSocketFile(socketPath);
  const socket = await new Promise<Socket>((resolveDial, rejectDial) => {
    const timer = setTimeout(() => rejectDial(new Error("timeout")), timeoutMs);
    const s = createConnection({ path: socketPath });
    s.once("connect", () => { clearTimeout(timer); resolveDial(s); });
    s.once("error", (err) => { clearTimeout(timer); rejectDial(err); });
  });
  try {
    const creds = readLocalPeerCredentials(socket);
    verifySameSocketInode(socketPath, pinned);
    if (opts.expectedPid !== undefined && creds.pid !== opts.expectedPid) {
      throw new ProtocolError("local_peer", "local relay peer pid mismatch");
    }
    if (opts.verifyPeer) {
      const identity = await processIdentity(creds.pid).catch(() => null);
      if (!(await opts.verifyPeer({ uid: creds.uid, pid: creds.pid, identity }))) {
        throw new ProtocolError("local_peer", "unverified local daemon peer");
      }
    }
    return await new Promise<T>((resolveResp, rejectResp) => {
      const timer = setTimeout(() => { socket.destroy(); rejectResp(new Error("timeout")); }, timeoutMs);
      let buf = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        const nl = buf.indexOf(10);
        if (nl < 0) return;
        clearTimeout(timer);
        try { resolveResp(JSON.parse(buf.subarray(0, nl).toString("utf8")) as T); }
        catch (e) { rejectResp(e); }
      });
      socket.once("error", (err) => { clearTimeout(timer); rejectResp(err); });
      socket.once("close", () => { clearTimeout(timer); rejectResp(new Error("closed")); });
      socket.write(`${JSON.stringify(request)}\n`);
    });
  } finally {
    socket.destroy();
  }
}

export { MAX_ENVELOPE_BYTES, blobCiphertextBytes };
