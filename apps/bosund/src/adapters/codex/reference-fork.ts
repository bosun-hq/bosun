import { dlopen } from "bun:ffi";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Env } from "../../config.ts";
import { activeCodexAccount } from "../../inventory/runtimes-probe.ts";
import { NativeImportUnavailable } from "../types.ts";
import { codexLaunch, codexStateHome } from "./launch.ts";
import { AppServer, object, type JsonObject } from "./rpc.ts";

const MAX_FILES = 50;
const MAX_DISCOVERED_FILES = 4096;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const VERSION = "0.172.0";
const PROVIDER = "openai";
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const LOCK_SHARED = 1;
const LOCK_EXCLUSIVE = 2;
const LOCK_NONBLOCKING = 4;
let flock: ((fd: number, operation: number) => number) | undefined;

export interface CodexReferencePin {
  highWater: number;
  prefixDigest: string;
}

export interface CodexReferenceRequest {
  executable: string;
  version: string;
  env?: Env;
  cwd: string;
  source: string;
  model: string;
  pin: CodexReferencePin;
}

export type CodexForkRuntime = Pick<CodexReferenceRequest, "executable" | "version" | "env">;

export interface CodexImportedFork extends Pick<CodexReferenceRequest, "source" | "model" | "pin"> {
  path: string;
  digest: string;
}

export interface CodexForkIdentity {
  state: string;
  account: string | null;
}

export interface CodexForkAttempt {
  marker: string;
  source: string;
  candidates: string[];
  reply?: { marker: string; source: string; destination: string; path: string };
  unavailable?: true;
}

interface Rollout {
  path: string;
  rolloutId: string;
  rows: Record<string, unknown>[];
  metadata: Record<string, unknown>;
  byteLength: number;
  digest: string;
}

interface FileEntry {
  path: string;
  id: string;
}

interface SessionScan {
  files: FileEntry[];
  rolloutPaths: Map<string, string[]>;
}

function unavailable(): never {
  throw new NativeImportUnavailable();
}

function inDirectory(root: string, path: string): boolean {
  const child = relative(root, path);
  return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function exact(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function openRegular(path: string, flags = constants.O_RDONLY): number {
  // Bun has no descriptor API for O_NOFOLLOW or flock.
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    const current = lstatSync(path);
    if (stat.isFile() && current.dev === stat.dev && current.ino === stat.ino) return fd;
    return unavailable();
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function rolloutId(path: string): string {
  const id = basename(path).slice(-42, -6);
  if (!UUID.test(id)) return unavailable();
  return id;
}

function sessionMetadata(row: Record<string, unknown> | undefined) {
  const metadata = object(row?.payload);
  if (row?.type !== "session_meta" || !metadata || typeof metadata.id !== "string" || !UUID.test(metadata.id) ||
      typeof metadata.cwd !== "string" || !isAbsolute(metadata.cwd)) return unavailable();
  return { metadata, id: metadata.id, cwd: metadata.cwd };
}

function unchanged(fd: number, path: string, before: ReturnType<typeof fstatSync>): void {
  const after = fstatSync(fd);
  const current = lstatSync(path);
  if (before.dev !== current.dev || before.ino !== current.ino || before.size !== current.size ||
      before.mtimeMs !== current.mtimeMs || before.ctimeMs !== current.ctimeMs || before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) unavailable();
}

async function parseRollout(path: string): Promise<Rollout> {
  const fd = openRegular(path);
  try {
    const before = fstatSync(fd);
    if (!before.size || before.size > MAX_BYTES) return unavailable();
    const bytes = new Uint8Array(await Bun.file(fd).slice(0, before.size).arrayBuffer());
    unchanged(fd, path, before);
    if (before.size !== bytes.length) return unavailable();
    // The import digest joins nonblank decoded lines with LF. Requiring the canonical physical
    // layout here gives those same records an unambiguous byte and ordinal boundary.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (bytes[bytes.length - 1] !== 10 || text.startsWith("\uFEFF")) return unavailable();
    const lines = text.slice(0, -1).split("\n");
    const rows = lines.map(line => {
      const row = object(JSON.parse(line));
      if (!row || typeof row.type !== "string" || !object(row.payload)) return unavailable();
      return row;
    });
    return { path, rolloutId: rolloutId(path), rows, metadata: sessionMetadata(rows[0]).metadata,
      byteLength: bytes.length, digest: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
  } finally {
    closeSync(fd);
  }
}

async function inspectMetadata(path: string) {
  const fd = openRegular(path);
  try {
    const before = fstatSync(fd);
    const bytes = new Uint8Array(await Bun.file(fd).slice(0, Math.min(before.size, MAX_METADATA_BYTES)).arrayBuffer());
    unchanged(fd, path, before);
    const newline = bytes.indexOf(10);
    if (newline <= 0) return unavailable();
    const head = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, newline));
    return { ...sessionMetadata(object(JSON.parse(head))), size: before.size };
  } finally {
    closeSync(fd);
  }
}

async function scan(codexHome: string, cwd: string, now: number, limit = MAX_FILES): Promise<SessionScan> {
  const files: FileEntry[] = [];
  const rolloutPaths = new Map<string, string[]>();
  let discovered = 0;
  for (const name of ["sessions", "archived_sessions"]) {
    const root = join(codexHome, name);
    if (!lstatSync(root, { throwIfNoEntry: false }) && name === "archived_sessions") continue;
    if (realpathSync(root) !== root) return unavailable();
    for await (const entry of new Bun.Glob("**/rollout-*.jsonl").scan({ cwd: root, onlyFiles: false, followSymlinks: false })) {
      const path = join(root, entry);
      if (++discovered > MAX_DISCOVERED_FILES || !inDirectory(root, path)) return unavailable();
      const id = rolloutId(path);
      // The provider's lineage lookup can fall back to archived or older rollouts.
      const paths = rolloutPaths.get(id) ?? [];
      paths.push(path);
      rolloutPaths.set(id, paths);
      const stat = lstatSync(path);
      if (stat.mtimeMs < now - MAX_AGE_MS) continue;
      if (!stat.isFile() || realpathSync(path) !== path) return unavailable();
      const metadata = await inspectMetadata(path);
      if (metadata.cwd !== cwd) continue;
      if (files.length >= limit || metadata.size > MAX_BYTES) return unavailable();
      files.push({ path, id: metadata.id });
    }
  }
  return { files, rolloutPaths };
}

function unique(scan: SessionScan, id: string, path: unknown): string {
  const candidates = scan.files.filter(file => file.id === id);
  if (candidates.length !== 1) return unavailable();
  const found = candidates[0]!.path;
  const paths = scan.rolloutPaths.get(id);
  // On a paginated root the physical rollout ID must match the logical session ID.
  // Validate it independently of the provider's SQLite path and fallback selection.
  if (paths?.length !== 1 || paths[0] !== found || path !== found) return unavailable();
  return found;
}

function pinnedSource(rollout: Rollout, pin: CodexReferencePin, source: string): void {
  if (rollout.metadata.id !== source || rollout.metadata.history_mode !== "paginated" ||
      rollout.metadata.history_base != null || rollout.metadata.forked_from_id != null ||
      rollout.rows.length !== pin.highWater || rollout.digest !== pin.prefixDigest ||
      rollout.rows.some((row, ordinal) => row.ordinal !== ordinal || (ordinal > 0 && row.type === "session_meta"))) unavailable();
}

function routeRow(row: Record<string, unknown>, request: CodexReferenceRequest, destination: unknown): boolean {
  const { model, cwd, pin } = request;
  const timestamp = row.timestamp;
  if (typeof timestamp !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/u.test(timestamp)) return false;
  const parsed = new Date(timestamp);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== timestamp.slice(0, 19)) return false;
  return isDeepStrictEqual(row, {
    timestamp, ordinal: pin.highWater + 1, type: "event_msg", payload: {
      type: "thread_settings_applied", thread_id: destination, thread_settings: {
        model, model_provider_id: PROVIDER, approval_policy: "never", approvals_reviewer: "user",
        requested_approvals_reviewer: "user", cwd, runtime_workspace_roots: [cwd], disabled_plugin_ids: [],
        permission_profile: {
          type: "managed", file_system: {
            type: "restricted", entries: [{ path: { type: "special", value: { kind: "root" } }, access: "read" }],
          }, network: "restricted",
        },
        active_permission_profile: { id: ":read-only" },
        collaboration_mode: { mode: "default", settings: { model, reasoning_effort: null, developer_instructions: null } },
      },
    },
  });
}

function verifiedReference(destination: Rollout, source: Rollout, request: CodexReferenceRequest): void {
  const { metadata, rows } = destination;
  const reference = object(metadata.history_base);
  if (!reference || !exact(reference, ["thread_id", "end_ordinal_exclusive", "end_byte_offset"]) ||
      reference.thread_id !== source.rolloutId || reference.end_ordinal_exclusive !== source.rows.length ||
      reference.end_byte_offset !== source.byteLength || metadata.forked_from_id !== source.metadata.id ||
      metadata.history_mode !== "paginated" || (metadata.attached_thread != null && metadata.attached_thread !== false) ||
      metadata.id === source.metadata.id || rows.length > 2 || rows[0]?.ordinal !== source.rows.length ||
      (rows[1] && !routeRow(rows[1], request, metadata.id))) unavailable();
}

function lock(path: string, operation: number, flags?: number): number {
  flock ??= dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
  }).symbols.flock;
  const fd = openRegular(path, flags);
  if (flock(fd, operation | LOCK_NONBLOCKING) === 0) return fd;
  closeSync(fd);
  return unavailable();
}

function holdWriter(codexHome: string, id: string): () => void {
  const dir = join(codexHome, "thread-writer-locks");
  if (!UUID.test(id) || realpathSync(dir) !== dir) return unavailable();
  const coordination = lock(join(dir, ".coordination.lock"), LOCK_SHARED);
  try {
    // Codex removes idle lock files. Creating its lock file under the shared directory
    // coordination lock prevents removal and lets native writers observe our guard.
    const fd = lock(join(dir, `${id}.lock`), LOCK_EXCLUSIVE, constants.O_RDWR | constants.O_CREAT);
    return () => { closeSync(fd); closeSync(coordination); };
  } catch {
    closeSync(coordination);
    return unavailable();
  }
}

/** Unsubscribe can reply before a shared app-server drops its live recorder. */
export async function waitForCodexWriterRelease(codexHome: string, id: string): Promise<void> {
  const deadline = performance.now() + 2_000;
  for (;;) {
    try {
      holdWriter(codexHome, id)();
      return;
    } catch {
      if (performance.now() >= deadline) return unavailable();
      await Bun.sleep(25);
    }
  }
}

function homeFor(request: CodexReferenceRequest): string {
  if ((process.platform !== "darwin" && process.platform !== "linux") || request.version !== VERSION ||
      !isAbsolute(request.executable) || realpathSync(request.cwd) !== request.cwd || !UUID.test(request.source) ||
      !/^[a-z0-9][a-z0-9_.:-]{0,255}$/iu.test(request.model)) return unavailable();
  return realpathSync(codexStateHome(request.env ?? process.env));
}

function localServer(request: CodexReferenceRequest, home: string): AppServer {
  const launch = codexLaunch({ cwd: request.cwd, env: { ...(request.env ?? process.env), CODEX_HOME: home }, executable: request.executable });
  // Read goal state even when the user's interactive server has the feature disabled.
  // Fork deferral alone can preserve a goal that would start after the first signed turn.
  const server = new AppServer([...launch.argv, "-c", "features.goals=true"], launch.cwd, launch.env, event => {
    if (event.id !== undefined) server.reject(event.id);
  }, () => {});
  return server;
}

async function initialize(rpc: AppServer, home: string): Promise<void> {
  await rpc.initialize(hello => verifyServer(hello, home));
}

function verifyServer(hello: AppServer["handshake"], home: string): void {
  if (typeof hello?.userAgent !== "string" || !hello.userAgent.startsWith(`Bosun/${VERSION} `) || hello.codexHome !== home) unavailable();
}

async function readPath(rpc: AppServer, request: CodexReferenceRequest, id: string, status = "notLoaded"): Promise<string> {
  const thread = object((await rpc.request("thread/read", { threadId: id, includeTurns: false }, undefined, false)).thread);
  if (thread?.id !== id || thread.cliVersion !== VERSION || typeof thread.path !== "string" ||
      thread.cwd !== request.cwd || object(thread.status)?.type !== status ||
      (id !== request.source && (thread.forkedFromId !== request.source || thread.attachedToThreadId != null))) return unavailable();
  return thread.path;
}

async function account(rpc: AppServer): Promise<string | null> {
  return activeCodexAccount(await rpc.request("account/read", { refreshToken: false }));
}

async function requireNoGoal(rpc: AppServer, id: string): Promise<void> {
  if ((await rpc.request("thread/goal/get", { threadId: id })).goal !== null) unavailable();
}

export const CODEX_FORK_ROUTE = { modelProvider: PROVIDER, permissions: ":read-only",
  approvalPolicy: "never", approvalsReviewer: "user" } as const;

function verifyReadOnlyRoute(result: JsonObject, { model, cwd }: CodexReferenceRequest): void {
  if (result.model !== model || result.modelProvider !== PROVIDER || result.cwd !== cwd ||
      result.approvalPolicy !== "never" || result.approvalsReviewer !== "user" ||
      !isDeepStrictEqual(result.activePermissionProfile, { id: ":read-only", extends: null }) ||
      !isDeepStrictEqual(result.sandbox, { type: "readOnly", networkAccess: false }) ||
      !isDeepStrictEqual(result.runtimeWorkspaceRoots, [cwd])) unavailable();
}

/** The pinned provider's live recorder takes the destination writer lock before loading history. */
export async function resumeCodexReference(
  runtime: Pick<CodexReferenceRequest, "executable" | "env" | "cwd">,
  expectedState: string | null,
  binding: CodexImportedFork,
  destinationId: string,
  server: AppServer,
  resume: () => Promise<JsonObject>,
  now = Date.now(),
): Promise<void> {
  const request = { ...runtime, ...binding, version: VERSION };
  let releaseSource: (() => void) | undefined;
  let goalProbe: AppServer | undefined;
  try {
    const home = homeFor(request);
    if (home !== expectedState || destinationId === binding.source || !UUID.test(destinationId)) unavailable();
    verifyServer(server.handshake, home);
    releaseSource = holdWriter(home, binding.source);
    const sourcePath = await readPath(server, request, binding.source);
    const files = await scan(home, request.cwd, now);
    unique(files, binding.source, sourcePath);
    const path = unique(files, destinationId, await readPath(server, request, destinationId));
    if (path !== binding.path) unavailable();
    const verifyHistory = async () => {
      const source = await parseRollout(sourcePath);
      pinnedSource(source, binding.pin, binding.source);
      const destination = await parseRollout(path);
      if (destination.metadata.id !== destinationId || destination.metadata.cwd !== request.cwd ||
          destination.digest !== binding.digest) unavailable();
      verifiedReference(destination, source, request);
    };
    goalProbe = localServer(request, home);
    await initialize(goalProbe, home);
    await requireNoGoal(goalProbe, destinationId);
    await verifyHistory();
    verifyReadOnlyRoute(await resume(), request);
    // Idle on this connection means the provider has loaded the thread and its live
    // recorder now owns the destination. The source is still held by Bosun.
    if (await readPath(server, request, destinationId, "idle") !== path ||
        await readPath(server, request, binding.source) !== sourcePath) unavailable();
    await requireNoGoal(goalProbe, destinationId);
    await verifyHistory();
  } catch {
    return unavailable();
  } finally {
    releaseSource?.();
    await goalProbe?.close().catch(() => {});
  }
}

export async function verifyCodexReferenceSource(request: CodexReferenceRequest, now = Date.now()): Promise<CodexForkIdentity | undefined> {
  let rpc: AppServer | undefined;
  let release: (() => void) | undefined;
  try {
    const home = homeFor(request);
    rpc = localServer(request, home);
    await initialize(rpc, home);
    release = holdWriter(home, request.source);
    const path = await readPath(rpc, request, request.source);
    const files = await scan(home, request.cwd, now, MAX_FILES - 1);
    pinnedSource(await parseRollout(unique(files, request.source, path)), request.pin, request.source);
    await requireNoGoal(rpc, request.source);
    return { state: home, account: await account(rpc) };
  } catch { return; }
  finally {
    release?.();
    await rpc?.close();
  }
}

/** The caller seals each saved value and retains the terminal result before binding the native session. */
export async function runCodexReferenceFork(
  request: CodexReferenceRequest,
  expected: CodexForkIdentity,
  previous: CodexForkAttempt | undefined,
  save: (attempt: CodexForkAttempt) => void,
  canFork: () => boolean,
  now = Date.now(),
): Promise<{ session: string; digest: string } | undefined> {
  if (previous?.unavailable) return;
  let attempt = previous;
  let releaseSource: (() => void) | undefined;
  let rpc: AppServer | undefined;
  try {
    const home = homeFor(request);
    if (home !== expected.state || !canFork()) return unavailable();
    rpc = localServer(request, home);
    await initialize(rpc, home);
    if (await account(rpc) !== expected.account) return unavailable();
    releaseSource = holdWriter(home, request.source);
    const sourcePath = await readPath(rpc, request, request.source);
    // Leave one file of headroom for the destination this fork will persist.
    const files = await scan(home, request.cwd, now, previous ? MAX_FILES : MAX_FILES - 1);
    unique(files, request.source, sourcePath);
    pinnedSource(await parseRollout(sourcePath), request.pin, request.source);
    if (!previous) {
      await requireNoGoal(rpc, request.source);
      const freshSource = await parseRollout(sourcePath);
      pinnedSource(freshSource, request.pin, request.source);
      if (!canFork()) return unavailable();
      const start = { marker: crypto.randomUUID(), source: request.source,
        candidates: [...new Set(files.files.map(file => file.id))] };
      save(start);
      attempt = start;
      await rpc.request("thread/fork", {
        threadId: request.source, cwd: request.cwd, ephemeral: false, excludeTurns: true,
        deferGoalContinuation: true, attachToSource: false, model: request.model, ...CODEX_FORK_ROUTE,
      }, result => {
        const destination = object(result.thread);
        if (typeof destination?.id !== "string" || !UUID.test(destination.id) || destination.id === request.source ||
            start.candidates.includes(destination.id) || destination.forkedFromId !== request.source ||
            destination.cliVersion !== VERSION || destination.ephemeral !== false || destination.cwd !== request.cwd ||
            destination.attachedToThreadId != null || typeof destination.path !== "string") unavailable();
        verifyReadOnlyRoute(result, request);
        const reply = { marker: start.marker, source: request.source, destination: destination.id, path: destination.path };
        const saved = { ...start, reply };
        save(saved);
        attempt = saved;
      });
      await rpc.close();
      rpc = localServer(request, home);
      await initialize(rpc, home);
    }
    const reply = attempt?.reply;
    if (!reply || reply.marker !== attempt?.marker || attempt.source !== request.source || reply.source !== request.source ||
        reply.destination === request.source || attempt.candidates.includes(reply.destination)) return unavailable();
    const releaseDestination = holdWriter(home, reply.destination);
    try {
      if (await account(rpc) !== expected.account || await readPath(rpc, request, request.source) !== sourcePath ||
          await readPath(rpc, request, reply.destination) !== reply.path) return unavailable();
      await requireNoGoal(rpc, reply.destination);
      const finalFiles = previous ? files : await scan(home, request.cwd, now);
      unique(finalFiles, request.source, sourcePath);
      const destinationPath = unique(finalFiles, reply.destination, reply.path);
      const finalSource = await parseRollout(sourcePath);
      pinnedSource(finalSource, request.pin, request.source);
      const finalDestination = await parseRollout(destinationPath);
      if (finalDestination.metadata.id !== reply.destination || finalDestination.metadata.cwd !== request.cwd) return unavailable();
      verifiedReference(finalDestination, finalSource, request);
      if (!canFork()) return unavailable();
      return { session: reply.destination, digest: finalDestination.digest };
    } finally { releaseDestination(); }
  } catch {
    if (attempt) save({ ...attempt, unavailable: true });
  } finally {
    await rpc?.close().catch(() => {});
    releaseSource?.();
  }
}
