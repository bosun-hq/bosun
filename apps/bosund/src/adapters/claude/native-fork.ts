import { forkSession, type SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { canonicalize } from "@bosun/crypto";
import { constants } from "node:fs";
import { link, lstat, open, opendir, realpath, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Env } from "../../config.ts";
import { runArgv } from "../../exec.ts";
import { claudeStateHome } from "./launch.ts";

export const MAX_CLAUDE_FORK_FILES = 50;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_AGE = 30 * 24 * 60 * 60_000;
const QUIET = 10 * 60_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

export type NativePrefix = { highWater: number; prefixDigest: string };

type Snapshot = { rows: SessionStoreEntry[]; digest: string };
type File = { session: string; path: string; mtime: number };
type Scan = { directory: string; files: Map<string, File> };

export interface ClaudeNativeFork {
  state: string;
  account(): Promise<string | null>;
  scan(cwd: string, now: number): Promise<Scan>;
  idle(): Promise<boolean>;
  source(file: File, session: string, cwd: string, pin: NativePrefix): Promise<Snapshot>;
  matches(file: File, source: Snapshot, session: string, marker: string): Promise<boolean>;
  fork(source: Snapshot, session: string, cwd: string, directory: string, marker: string,
    verifySource: () => Promise<void>): Promise<string>;
}

function unavailable(): never { throw new Error("Claude native fork unavailable"); }

function isId(value: unknown): value is string { return typeof value === "string" && UUID.test(value); }

function dict(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function closed(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function timestamp(value: unknown): boolean { return typeof value === "string" && Number.isFinite(Date.parse(value)); }

function projectKey(cwd: string, env: Env): string {
  const override = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CODE_PROJECT_DIR_NAME;
  if (override && /^[A-Za-z0-9_-]{1,64}$/u.test(override) && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/iu.test(override)) return override;
  // Match the project's on-disk key in the pinned SDK, including UTF-16 length and hashing.
  const path = process.platform === "darwin" ? cwd.normalize("NFC") : cwd;
  const sanitized = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (sanitized.length <= 200) return sanitized;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = (Math.imul(hash, 31) + path.charCodeAt(i)) | 0;
  return `${sanitized.slice(0, 200)}-${Math.abs(hash).toString(36)}`;
}

function normalize(rows: SessionStoreEntry[], session: string, source?: { rows: SessionStoreEntry[]; session: string }): string {
  const ordinals = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    if ((row.type !== "user" && row.type !== "assistant") || row.sessionId !== session || !isId(row.uuid) ||
        ordinals.has(row.uuid) || !dict(row.message) || row.message.role !== row.type || !timestamp(row.timestamp)) unavailable();
    ordinals.set(row.uuid, index + 1);
  }
  return canonicalize(rows.map((row, index) => {
    const { sessionId: _session, forkedFrom, timestamp: at, isSidechain, requestSessionId, ...copy } = row;
    if (row.type !== "assistant" && Object.hasOwn(row, "requestSessionId")) unavailable();
    if (source) {
      const prior = source.rows[index]!;
      if (isSidechain !== false || !dict(forkedFrom) || !closed(forkedFrom, ["sessionId", "messageUuid"]) ||
          forkedFrom.sessionId !== source.session || forkedFrom.messageUuid !== prior.uuid) unavailable();
      if (row.type === "assistant" && requestSessionId !== (prior.requestSessionId ?? source.session)) unavailable();
    } else {
      if (Object.hasOwn(row, "forkedFrom") || (Object.hasOwn(row, "isSidechain") && isSidechain !== false) ||
          (Object.hasOwn(row, "requestSessionId") && !isId(requestSessionId))) unavailable();
    }
    const normalized: Record<string, unknown> = { ...copy, uuid: index + 1 };
    if (index < rows.length - 1) normalized.timestamp = at;
    for (const key of ["parentUuid", "logicalParentUuid"] as const) {
      if (!Object.hasOwn(row, key) || row[key] === null) continue;
      const ordinal = typeof row[key] === "string" ? ordinals.get(row[key]) : undefined;
      if (ordinal === undefined) unavailable();
      normalized[key] = ordinal;
    }
    return normalized;
  }));
}

function equivalent(rows: SessionStoreEntry[], source: Snapshot, session: string, destination: string, marker: string): boolean {
  if (!isId(destination) || destination === session || rows.length !== source.rows.length + 1) return false;
  const title = rows.at(-1)!;
  if (!closed(title, ["type", "sessionId", "customTitle", "uuid", "timestamp"]) || title.type !== "custom-title" ||
      title.sessionId !== destination || title.customTitle !== marker || !isId(title.uuid) || !timestamp(title.timestamp)) return false;
  try { return normalize(rows.slice(0, -1), destination, { rows: source.rows, session }) === normalize(source.rows, session); }
  catch { return false; }
}

async function read(file: File): Promise<Snapshot> {
  // A descriptor bounds and pins the read. Bun.file has no O_NOFOLLOW option.
  const fd = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.size > MAX_BYTES || before.mtimeMs !== file.mtime) unavailable();
    const bytes = await Bun.file(fd.fd).slice(0, before.size).arrayBuffer();
    const [after, current] = await Promise.all([fd.stat(), lstat(file.path)]);
    const unchanged = (other: typeof before) => before.dev === other.dev && before.ino === other.ino &&
      before.size === other.size && before.mtimeMs === other.mtimeMs && before.ctimeMs === other.ctimeMs;
    if (before.size !== bytes.byteLength || !unchanged(after) || !unchanged(current)) unavailable();
    const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n").filter(line => line.trim());
    const hash = new Bun.CryptoHasher("sha256");
    const rows = lines.map(line => {
      hash.update(line).update("\n");
      const row: unknown = JSON.parse(line);
      if (!dict(row) || typeof row.type !== "string") unavailable();
      return row as SessionStoreEntry;
    });
    return { rows, digest: hash.digest("hex") };
  } finally { await fd.close(); }
}

async function dirIdentity(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o022) !== 0) unavailable();
  return `${stat.dev}:${stat.ino}`;
}

async function publish(directory: string, session: string, rows: SessionStoreEntry[], verifySource: () => Promise<void>): Promise<void> {
  const text = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  if (Buffer.byteLength(text) > MAX_BYTES) unavailable();
  const directoryId = await dirIdentity(directory);
  const staging = join(directory, `.bosun-fork-${crypto.randomUUID()}`);
  const fd = await open(staging, "wx", 0o600);
  try {
    await fd.writeFile(text);
    await fd.sync();
    await verifySource();
    if (await dirIdentity(directory) !== directoryId) unavailable();
    // POSIX link publishes the complete file without replacing any existing session.
    await link(staging, join(directory, `${session}.jsonl`));
    const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await parent.sync(); } finally { await parent.close(); }
  } finally {
    await fd.close();
    await unlink(staging).catch(() => {});
  }
}

/** Comparison v2 for the pinned Claude SDK 0.3.332. The SDK only reads and copies local rows here. */
export function claudeNativeFork(env: Env, executable: string, account: ClaudeNativeFork["account"],
  idle?: ClaudeNativeFork["idle"]): ClaudeNativeFork {
  const state = claudeStateHome(env);
  return {
    state,
    account,
    idle: idle ?? (async () => {
      // CLI session IDs need not appear in argv (e.g. picker resumes). Without
      // an exact idle signal, fail closed while this Claude executable is running.
      const canonical = await realpath(executable).catch(() => null);
      if (!canonical) return false;
      const names = new Set([basename(executable), basename(canonical)]);
      const result = await runArgv(["/bin/ps", "-axo", "comm="], { env: { PATH: "/bin:/usr/bin", LC_ALL: "C" }, timeoutMs: 1_000 });
      return result.exitCode === 0 && result.stdout.endsWith("\n") &&
        !result.stdout.split("\n").some(line => names.has(basename(line.trim())));
    }),
    async scan(cwd, now) {
      if (await realpath(cwd) !== cwd) unavailable();
      const projects = join(await realpath(state), "projects");
      await dirIdentity(projects);
      const directory = join(projects, projectKey(cwd, env));
      const identity = await dirIdentity(directory);
      const files = new Map<string, File>();
      for await (const entry of await opendir(directory)) {
        if (!entry.name.endsWith(".jsonl")) continue;
        const session = entry.name.slice(0, -6);
        const path = join(directory, entry.name);
        const stat = await lstat(path);
        if (!isId(session) || !stat.isFile()) unavailable();
        if (stat.mtimeMs < now - MAX_AGE) continue;
        if (files.size >= MAX_CLAUDE_FORK_FILES || stat.mtimeMs > now + 60_000 || stat.size > MAX_BYTES) unavailable();
        files.set(session, { session, path, mtime: stat.mtimeMs });
      }
      if (await dirIdentity(directory) !== identity) unavailable();
      return { directory, files };
    },
    async source(file, session, cwd, pin) {
      const snapshot = await read(file);
      if (file.session !== session || snapshot.rows.length !== pin.highWater || snapshot.digest !== pin.prefixDigest ||
          !snapshot.rows.length || snapshot.rows.some(row => row.cwd !== cwd)) unavailable();
      normalize(snapshot.rows, session);
      return snapshot;
    },
    async matches(file, source, session, marker) {
      const candidate = await read(file);
      return equivalent(candidate.rows, source, session, file.session, marker);
    },
    async fork(source, session, cwd, directory, marker, verifySource) {
      // Supply only the pinned source rows to the no-turn SDK operation.
      // Keep an unverified SDK result in memory and publish only after equivalence.
      let captured: { session: string; rows: SessionStoreEntry[] } | undefined;
      const result = await forkSession(session, { dir: cwd, title: marker, sessionStore: {
        load: async key => key.sessionId === session && !key.subpath ? structuredClone(source.rows) : null,
        append: async (key, rows) => {
          if (captured || key.subpath || key.sessionId === session) unavailable();
          // The SDK represents omitted JSONL fields as undefined before serialization.
          captured = { session: key.sessionId, rows: JSON.parse(JSON.stringify(rows)) as SessionStoreEntry[] };
        },
      } });
      if (!captured || result.sessionId !== captured.session || !equivalent(captured.rows, source, session, captured.session, marker)) unavailable();
      await publish(directory, captured.session, captured.rows, verifySource);
      return captured.session;
    },
  };
}

export function canForkSource(file: File, now: number): boolean { return file.mtime <= now - QUIET; }
