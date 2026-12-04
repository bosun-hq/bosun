// Local channel messages are UTF-8 JSON objects terminated by a single LF.
import { dlopen } from "bun:ffi";
import { chmodSync, lstatSync, mkdirSync, readlinkSync, type Stats, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { type JoinerOptions, type PairLink, PAIR_MAX_BYTES, PAIR_MAX_MESSAGES, PairMailbox, runPairJoiner } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { type Env, userHome } from "./config.ts";

function unsafeSocket(): never {
  throw new ProtocolError("local_peer", "local pairing requires a private socket and the same kernel peer UID");
}

function requireSafeParents(path: string, createMissing = false): void {
  const uid = process.getuid?.();
  if (uid === undefined) unsafeSocket();
  const parts = resolve(dirname(path)).split(sep).filter(Boolean);
  let current: string = sep;
  let links = 0;
  while (parts.length) {
    const part = parts.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const candidate = join(current, part);
    let stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat) {
      if (!createMissing) unsafeSocket();
      try { mkdirSync(candidate, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      stat = lstatSync(candidate);
    }
    if (stat.uid !== 0 && stat.uid !== uid) unsafeSocket();
    if (stat.isSymbolicLink() && ++links <= 40) {
      // Follow only root- or self-owned ancestor aliases (e.g. Darwin's /var -> private/var, /tmp -> private/tmp).
      const target = readlinkSync(candidate);
      if (isAbsolute(target)) current = sep;
      parts.unshift(...target.split(sep).filter(Boolean));
      continue;
    }
    if (!stat.isDirectory()) unsafeSocket();
    // Sticky directories like /private/tmp allow safe traversal without allowing other users to rename our entries.
    if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) unsafeSocket();
    current = candidate;
  }
}

function privateDirectory(path: string): void {
  if (!isAbsolute(path) || resolve(path) !== path) return unsafeSocket();
  requireSafeParents(path);
  const stat = lstatSync(path);
  if (!stat.isDirectory() || (stat.mode & 0o7777) !== 0o700 || stat.uid !== process.getuid?.()) unsafeSocket();
}

function socketFile(path: string, checkMode = true): Stats {
  privateDirectory(dirname(path));
  const stat = lstatSync(path);
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (checkMode && (stat.mode & 0o7777) !== 0o600)) return unsafeSocket();
  return stat;
}

export function localPairDirectory(env: Env = process.env, create = false): string {
  const mac = process.platform === "darwin";
  const base = mac ? userHome(env) : process.platform === "linux" ? env.XDG_RUNTIME_DIR : undefined;
  if (!base || !isAbsolute(base)) return unsafeSocket();
  const parts = mac ? ["Library", "Application Support", "Bosun", "run"] : ["bosun"];
  let dir = resolve(base);
  for (const part of parts) {
    dir = join(dir, part);
    if (!create) continue;
    requireSafeParents(dir);
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  privateDirectory(dir);
  return dir;
}

function requireSameSocket(path: string, pinned: Stats): void {
  const latest = socketFile(path);
  if (pinned.dev !== latest.dev || pinned.ino !== latest.ino) unsafeSocket();
}

function macPeerCredentials() {
  const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
    getpeereid: { args: ["i32", "ptr", "ptr"], returns: "i32" },
    getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
  });
  return (fd: number) => {
    const uid = new Uint32Array(1);
    const gid = new Uint32Array(1);
    if (symbols.getpeereid(fd, uid, gid) !== 0) return unsafeSocket();
    // macOS <sys/un.h>: SOL_LOCAL = 0, LOCAL_PEERPID = 0x002.
    const pid = new Int32Array(1);
    const len = new Uint32Array([pid.byteLength]);
    if (symbols.getsockopt(fd, 0, 0x002, pid, len) !== 0 || len[0] !== pid.byteLength || pid[0]! <= 0) {
      return unsafeSocket();
    }
    return { uid: uid[0]!, pid: pid[0]! };
  };
}

function linuxPeerCredentials() {
  const { symbols } = dlopen("libc.so.6", {
    getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
  });
  // Linux UAPI: SOL_SOCKET = 1, SO_PEERCRED = 17, struct ucred = { pid, uid, gid }.
  return (fd: number) => {
    const credentials = new Uint32Array(3);
    const length = new Uint32Array([credentials.byteLength]);
    if (symbols.getsockopt(fd, 1, 17, credentials, length) !== 0 || length[0] !== credentials.byteLength) return unsafeSocket();
    const pid = credentials[0]!;
    if (pid <= 0) return unsafeSocket();
    return { uid: credentials[1]!, pid };
  };
}

let readPeerCredentials: ((fd: number) => { uid: number; pid: number }) | undefined;

export function readLocalPeerCredentials(socket: Socket, ownUid = process.getuid?.()): { uid: number; pid: number } {
  // Bun 1.4.3 exposes the connected descriptor through its node:net handle.
  // If the runtime changes this, fail closed before sending any protocol data.
  const fd = (socket as Socket & { _handle?: { fd?: number } })._handle?.fd;
  if (fd === undefined || !Number.isInteger(fd) || fd < 0 || ownUid === undefined) return unsafeSocket();
  readPeerCredentials ??= process.platform === "darwin"
    ? macPeerCredentials()
    : process.platform === "linux"
      ? linuxPeerCredentials()
      : unsafeSocket();
  const creds = readPeerCredentials(fd);
  if (creds.uid !== ownUid) unsafeSocket();
  return creds;
}

export function requireLocalPeer(socket: Socket, ownUid = process.getuid?.()): void {
  readLocalPeerCredentials(socket, ownUid);
}

export function ensurePrivateSocketDirectory(path: string): void {
  if (!isAbsolute(path) || resolve(path) !== path) unsafeSocket();
  requireSafeParents(path, true);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  privateDirectory(path);
}

export function verifyPrivateSocketFile(path: string, checkMode = true): Stats {
  return socketFile(path, checkMode);
}

export function verifySameSocketInode(path: string, pinned: Stats): void {
  requireSameSocket(path, pinned);
}

async function dial(path: string, signal?: AbortSignal): Promise<Socket> {
  signal?.throwIfAborted();
  const socket = createConnection({ path, allowHalfOpen: true });
  return new Promise<Socket>((resolveDial, reject) => {
    const abort = () => {
      socket.destroy();
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    socket.once("error", (error) => {
      signal?.removeEventListener("abort", abort);
      reject(error);
    });
    socket.once("connect", () => {
      signal?.removeEventListener("abort", abort);
      resolveDial(socket);
    });
  });
}

async function removeStaleSocket(path: string): Promise<void> {
  let pinned: Stats;
  try { pinned = socketFile(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const socket = await dial(path);
    socket.destroy();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code !== "ECONNREFUSED") throw error;
    // Bun removes its own socket at listener shutdown. Only remove the stale
    // inode we actually probed, so a racing listener keeps its own socket.
    requireSameSocket(path, pinned);
    unlinkSync(path);
    return;
  }
  throw new Error("local pairing socket is already listening");
}

type LocalSocketName = "pair.sock" | "native-history.sock" | "project-add.sock";
type FrameLimits = { bytes: number; inbound: number; outbound: number };
const PAIR_LIMITS: FrameLimits = { bytes: PAIR_MAX_BYTES, inbound: PAIR_MAX_MESSAGES, outbound: PAIR_MAX_MESSAGES };

function pairSocket(socket: Socket, path: string, pinned: Stats, limits = PAIR_LIMITS): PairLink {
  const inbox = new PairMailbox<Uint8Array>();
  let buffer = Buffer.alloc(0);
  let sent = 0, received = 0;
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const newline = buffer.indexOf(10);
      if ((newline < 0 ? buffer.length : newline) > limits.bytes ||
          (received === limits.inbound && buffer.length !== 0)) {
        inbox.close(new ProtocolError("pair_limit", "local pairing message limit exceeded"));
        socket.destroy();
        return;
      }
      if (newline < 0) return;
      received++;
      inbox.push(buffer.subarray(0, newline));
      buffer = buffer.subarray(newline + 1);
    }
  });
  socket.on("error", () => inbox.close());
  socket.on("end", () => inbox.close());
  socket.on("close", () => inbox.close());
  const requireLive = () => {
    if (socket.destroyed || socket.readableEnded || socket.writableEnded) {
      throw new ProtocolError("pair_closed", "local pairing socket closed");
    }
    requireSameSocket(path, pinned);
  };
  return {
    requireLive,
    send(data) {
      requireLive();
      if (data.length > limits.bytes || ++sent > limits.outbound) {
        throw new ProtocolError("pair_limit", "local pairing message limit exceeded");
      }
      socket.write(data);
      socket.write("\n");
    },
    receive: (signal) => inbox.read(signal),
    close: () => socket.destroySoon(),
  };
}

/** Local clients check the kernel peer and pin the exact socket before exchanging requests. */
export async function connectLocalPairing(dir: string, signal: AbortSignal,
  socketName: LocalSocketName = "pair.sock",
): Promise<PairLink> {
  privateDirectory(dir);
  const path = join(dir, socketName);
  const pinned = socketFile(path);
  const socket = await dial(path, signal);
  try {
    requireLocalPeer(socket);
    requireSameSocket(path, pinned);
    return pairSocket(socket, path, pinned);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function serveLocalPairSocket(dir: string, options: {
  handle(link: PairLink, signal: AbortSignal): Promise<unknown>;
  socketName?: LocalSocketName;
  busyReply?: string | null;
  limits?: FrameLimits;
  maxConnections?: number;
  busy?(): boolean;
  onError(error: unknown): void;
}): Promise<{ stop(): Promise<void> }> {
  privateDirectory(dir);
  const path = join(dir, options.socketName ?? "pair.sock");
  await removeStaleSocket(path);
  const active = new Set<Socket>();
  let pinned: Stats;
  const lifetime = new AbortController();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    try {
      requireLocalPeer(socket);
      requireSameSocket(path, pinned);
    } catch (error) {
      socket.destroy();
      options.onError(error);
      return;
    }
    if (active.size >= (options.maxConnections ?? 1) || options.busy?.()) {
      if (options.busyReply === null) return socket.destroy();
      socket.on("error", () => socket.destroy());
      socket.end((options.busyReply ?? '{"t":"pair_abort","reason":"rv_busy"}') + "\n", () => socket.destroySoon());
      return;
    }
    active.add(socket);
    const link = pairSocket(socket, path, pinned, options.limits);
    void options.handle(link, lifetime.signal).catch(options.onError).finally(() => {
      link.close();
      active.delete(socket);
    });
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolveListen(); });
  });
  server.on("error", options.onError);
  try {
    pinned = socketFile(path, false);
    chmodSync(path, 0o600);
    requireSameSocket(path, pinned);
  } catch (error) {
    server.close();
    throw error;
  }
  let stopping: Promise<void> | undefined;
  return {
    stop: () => stopping ??= new Promise<void>((resolveStop) => {
      lifetime.abort();
      for (const socket of active) socket.destroy();
      server.close(() => resolveStop());
    }),
  };
}

export function startLocalPairing(dir: string, options: {
  joiner: Omit<JoinerOptions, "link" | "mode">; isPaired(): boolean; onError(error: unknown): void;
  reserve?(): (() => void) | null;
  expected?: { account: string; relay: string };
}): Promise<{ stop(): Promise<void> }> {
  const { joiner } = options;
  return serveLocalPairSocket(dir, {
    busy: options.isPaired,
    onError: options.onError,
    async handle(link, lifetime) {
      const release = options.reserve?.();
      if (options.reserve && !release) throw new ProtocolError("rv_busy", "another local enrollment is in progress");
      try {
        if (options.isPaired()) throw new ProtocolError("already_paired", "machine identity is already pinned");
        await runPairJoiner({
          ...joiner, mode: { kind: "local", ...options.expected }, link,
          signal: joiner.signal ? AbortSignal.any([joiner.signal, lifetime]) : lifetime,
        });
      } finally { release?.(); }
    },
  });
}
