// Zero-prompt atomic local daemon takeover, lifecycle & data preservation (P3.B / §11.15).
// Automatically replaces any older/manual/hung same-channel same-UID bosund without prompting,
// preserves other accounts' data untouched, backs up older schemas, refuses newer schemas,
// isolates prod vs staging channels, and rolls back automatically on startup failure.
import {
  chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { stagingRelayEndpoints } from "@bosun/identity";
import { bosunPaths, type BosunPaths, type Env, prepareSlot, validateSlotState } from "./config.ts";
import { existingFileLockHeld, slotLock } from "./enrollment.ts";
import { EVENT_LOG_SCHEMA_VERSION, MAX_SCHEMA_VERSION } from "./eventlog.ts";
import { inspectSnapshot, withLocalStateInspection, type PresentFence, refusalFields, supportedSchemaVersion } from "./local-fences.ts";
import { runArgv, type Runner } from "./exec.ts";
import { ensurePrivateSocketDirectory, verifyPrivateSocketFile, verifySameSocketInode } from "./local-pair.ts";
import { LOCAL_RELAY_SOCKET, localRelayRpc } from "./local-relay.ts";
import { parsePidRecord, processIdentity, type IdentityReader, type PidRecord, type ProcessIdentity } from "./pidfile.ts";
import { LaunchdInspectionError, StagingLocalOperationError, UnitOperationInProgress, withStagingLocalLaunchd, type ServiceContext } from "./service.ts";
import { VERSION } from "./version.ts";

export type LocalChannel = "production" | "staging";

export const CURRENT_STATE_SCHEMA_VERSION = MAX_SCHEMA_VERSION;

export interface LocalBinarySpec {
  path: string;
  version: string;
  build: number;
  commit: string;
  sha256: string;
}

export interface OtherDataDirectory {
  path: string;
  reason: "other_account" | "unrecognized" | "non_bosund_lock";
}

export interface LocalDaemonManifest {
  v: 1;
  channel: LocalChannel;
  generation: number;
  instanceId: string;
  phase: "idle" | "switching" | "rolling_back";
  disabled?: boolean;
  active?: LocalBinarySpec & { dataDir: string; socketDir: string; pid?: number; startedAt?: string; mode: "launchd" | "child" };
  pending?: LocalBinarySpec & { dataDir: string; socketDir: string };
  previous?: LocalBinarySpec & { dataDir: string; socketDir: string; pid?: number; startedAt?: string; mode: "launchd" | "child" };
  otherDataDirs?: OtherDataDirectory[];
}

export type LocalTakeoverResult =
  | {
      state: "ready";
      channel: LocalChannel;
      instanceId: string;
      generation: number;
      version: string;
      build: number;
      device: string;
      dataDir: string;
      socketPath: string;
      mode: "launchd" | "child";
      reused: boolean;
      tookOver: boolean;
      otherDataDirs: OtherDataDirectory[];
    }
  | { state: "disabled"; channel: LocalChannel; otherDataDirs: OtherDataDirectory[] }
  | { state: "newer_version_running"; channel: LocalChannel; activeVersion: string; activeBuild: number; activeInstanceId: string }
  | {
      state: "schema_too_new"; channel: LocalChannel; dataDir: string; foundSchemaVersion: number; supportedSchemaVersion: number;
      /** Local fence names this build does not know, each with the release that set it (provenance). */
      unknownFeatures?: PresentFence[];
      /** Numbered state hidden by version 9 that this build does not open. */
      requiredSchemaVersion?: number;
      /** The store's version and names disagree; it needs `bosun local-state repair`. */
      inconsistent?: string;
    }
  | { state: "rolled_back"; channel: LocalChannel; reason: string; restoredVersion?: string; otherDataDirs: OtherDataDirectory[] }
  | { state: "failed"; channel: LocalChannel; reason: string; otherDataDirs: OtherDataDirectory[] };

export interface TakeoverHost {
  home: string;
  channel: LocalChannel;
  /** Target identity scope ("local" when signed out, or account ID "acc_..." when signed in). */
  identityScope: string;
  /** Bundled bosund binary to activate. */
  bundled: LocalBinarySpec;
  /** If true, clears disabled flag and starts even if previously disabled. */
  explicitEnable?: boolean;
  /** Force restart even when the exact same version is already healthy. */
  forceRestart?: boolean;
  /** Override timings (shorter in unit tests; production defaults: 10s graceful, 5s SIGTERM). */
  gracefulTimeoutMs?: number;
  termTimeoutMs?: number;
  readyTimeoutMs?: number;
  lockWaitMs?: number;
  /** Injectable OS primitives for hermetic tests (never touch live ~/Library/LaunchAgents in tests). */
  uid?: number;
  expectedTeamId?: string | null;
  run?: Runner;
  identityReader?: IdentityReader;
  readProcessUid?: (pid: number) => Promise<number | null>;
  verifyBosundBinary?: (exe: string, pid: number) => Promise<boolean>;
  signalProcess?: (pid: number, sig: NodeJS.Signals | 0) => void;
  startLaunchd?: (spec: { label: string; bin: string; dataDir: string; socketDir: string; instanceId: string; generation: number; env: Env }) => Promise<{ ok: true; pid?: number } | { ok: false; code: "service_manager_unavailable" | "bootstrap_failed"; reason: string }>;
  bootoutLaunchd?: (label: string, plistPath: string) => Promise<void>;
  /** Packaged staging uses a locked LaunchAgent transaction and its fixed native socket. */
  stopManagedLaunchd?: () => Promise<void>;
  spawnChild?: (spec: { bin: string; dataDir: string; socketDir: string; instanceId: string; generation: number; env: Env }) => Promise<{ pid: number }>;
  probeReady?: (socketPath: string, expectedInstanceId: string) => Promise<{ ok: true; device: string; version: string; build: number; instanceId: string } | { ok: false }>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function channelLocations(home: string, channel: LocalChannel) {
  const staging = channel === "staging";
  const root = join(home, "Library", "Application Support", staging ? "Bosun Staging" : "Bosun");
  const runDir = join(root, "run");
  const defaultDataDir = join(home, staging ? ".bosun-staging-app" : ".bosun");
  const legacyDataDirs = staging ? [join(home, ".bosun-staging")] : [];
  const label = staging ? "dev.bosun.bosund.staging" : "dev.bosun.bosund";
  const launchAgentsDir = join(home, "Library", "LaunchAgents");
  const plistPath = join(launchAgentsDir, `${label}.plist`);
  const legacyLabels = staging ? [] : ["com.bosun.bosund", "dev.bosun.daemon"];
  return {
    root,
    runDir,
    socketPath: join(runDir, LOCAL_RELAY_SOCKET),
    bin: join(root, "bosund"),
    manifestPath: join(root, "local-daemon.json"),
    defaultDataDir,
    legacyDataDirs,
    label,
    launchAgentsDir,
    plistPath,
    legacyLabels,
  };
}

export function bundledStagingLocations(home: string): ReturnType<typeof channelLocations> {
  const staging = channelLocations(home, "staging");
  const root = join(staging.root, "Local Mode");
  return { ...staging, root, bin: join(root, "bosund"), manifestPath: join(root, "local-daemon.json"),
    defaultDataDir: join(root, "state"), legacyDataDirs: [...staging.legacyDataDirs, staging.defaultDataDir] };
}

function bundledLocalHome(loc: ReturnType<typeof channelLocations>, home: string): boolean {
  return home === loc.defaultDataDir || home === join(loc.root, "identities", "local");
}

// Only a verified ready job makes abandoned rollback artifacts obsolete.
function pruneStagingBackups(root: string, uid: number): void {
  for (const name of readdirSync(root)) {
    if (!/^\.pre-takeover-[A-Za-z0-9]{6}$/.test(name)) continue;
    const dir = join(root, name);
    try {
      const meta = lstatSync(dir);
      if (!meta.isDirectory() || meta.uid !== uid || (meta.mode & 0o777) !== 0o700) continue;
      const files = readdirSync(dir).map(file => ({ file, meta: lstatSync(join(dir, file)) }));
      if (files.some(({ file, meta }) => !["bosund", "LaunchAgent.plist"].includes(file) || !meta.isFile() || meta.uid !== uid || meta.nlink !== 1)) continue;
      for (const { file } of files) unlinkSync(join(dir, file));
      rmdirSync(dir);
    } catch { /* Another startup may have already retired this backup. */ }
  }
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

function atomicWriteJson(path: string, data: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function readLocalManifest(path: string): LocalDaemonManifest | null {
  try {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > 32_768) return null;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LocalDaemonManifest>;
    if (!raw || raw.v !== 1 || (raw.channel !== "production" && raw.channel !== "staging")) return null;
    if (typeof raw.generation !== "number" || !Number.isSafeInteger(raw.generation) || raw.generation < 0) return null;
    if (typeof raw.instanceId !== "string" || !raw.instanceId) return null;
    return raw as LocalDaemonManifest;
  } catch {
    return null;
  }
}

export function setLocalDaemonDisabled(home: string, channel: LocalChannel, disabled: boolean): void {
  const loc = channelLocations(home, channel);
  mkdirSync(loc.root, { recursive: true, mode: 0o700 });
  const existing = readLocalManifest(loc.manifestPath);
  const next: LocalDaemonManifest = existing
    ? { ...existing, disabled }
    : { v: 1, channel, generation: 0, instanceId: crypto.randomUUID(), phase: "idle", disabled };
  atomicWriteJson(loc.manifestPath, next);
}

export type DataDirectoryInspection = {
  kind: "empty" | "same_identity" | "other_account" | "unrecognized" | "schema_too_new" | "unreadable"; schemaVersion?: number; account?: string;
} & ReturnType<typeof refusalFields>;

/**
 * Inspect an existing data directory's ownership & local state WITHOUT modifying any byte. The version, the local fence
 * names, the numbered rows and the identity are read in one snapshot.
 */
export function inspectDataDirectory(
  dir: string,
  expectedIdentityScope: string,
): DataDirectoryInspection {
  const stateDb = join(dir, "state.db");
  const st = lstatSync(stateDb, { throwIfNoEntry: false });
  if (!st) {
    // Check if directory contains unknown/foreign non-empty data files.
    const dirSt = lstatSync(dir, { throwIfNoEntry: false });
    if (!dirSt) return { kind: "empty" };
    if (!dirSt.isDirectory()) return { kind: "unrecognized" };
    const files = readdirSync(dir).filter(f => !f.startsWith(".") && f !== "logs" && f !== "bosund.pid");
    return files.length === 0 ? { kind: "empty" } : { kind: "same_identity", schemaVersion: 0 };
  }
  if (!st.isFile()) return { kind: "unreadable" };
  try {
    return withLocalStateInspection(stateDb, db => {
      const { found: uv, refusal } = inspectSnapshot(db);
      if (refusal?.kind === "unreadable") return { kind: "unreadable" };
      if (refusal) return { kind: "schema_too_new", schemaVersion: refusal.found, ...refusalFields(refusal) };
      const hasIdentity = !!db.query("SELECT 1 FROM sqlite_master WHERE name = 'identity_state' AND type = 'table'").get();
      const account = hasIdentity
        ? (db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'account'").get()?.v ?? null)
        : null;
      const isLocalMode = hasIdentity
        ? (db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'local_mode'").get()?.v === "1")
        : false;
      if (expectedIdentityScope === "local") {
        if (!account || isLocalMode) return { kind: "same_identity", schemaVersion: uv, ...(account && { account }) };
        return { kind: "other_account", schemaVersion: uv, account };
      }
      if (!account || account === expectedIdentityScope) {
        return { kind: "same_identity", schemaVersion: uv, ...(account && { account }) };
      }
      return { kind: "other_account", schemaVersion: uv, account };
    });
  } catch {
    return { kind: "unreadable" };
  }
}

/** Atomically back up an older schema DB before opening/migrating. */
export function backupOlderSchemaIfNeeded(dir: string, schemaVersion: number | undefined, now: () => number): string | null {
  if (!schemaVersion || schemaVersion <= 0 || schemaVersion >= EVENT_LOG_SCHEMA_VERSION) return null;
  const stateDb = join(dir, "state.db");
  if (!existsSync(stateDb)) return null;
  const backupPath = join(dir, `state.db.bak.v${schemaVersion}.${now()}`);
  const tmp = `${backupPath}.${crypto.randomUUID()}.tmp`;
  try {
    copyFileSync(stateDb, tmp, constants.COPYFILE_EXCL);
    chmodSync(tmp, 0o600);
    renameSync(tmp, backupPath);
    return backupPath;
  } finally {
    rmSync(tmp, { force: true });
  }
}

async function defaultReadProcessUid(pid: number, run: Runner): Promise<number | null> {
  const res = await run(["/bin/ps", "-o", "uid=", "-p", String(pid)], {
    env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
    timeoutMs: 3_000,
  });
  if (res.exitCode !== 0) return null;
  const n = Number(res.stdout.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function defaultSignalProcess(pid: number, sig: NodeJS.Signals | 0): void {
  process.kill(pid, sig);
}

function isAlive(pid: number, sigFn: (pid: number, sig: NodeJS.Signals | 0) => void): boolean {
  try { sigFn(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
}

const TEAM_ID_RE = /^[A-Z0-9]{10}$/;

async function readBinaryCodesign(
  exe: string,
  run: Runner,
): Promise<{ identifier: string | null; teamId: string | null } | null> {
  const res = await run(["/usr/bin/codesign", "--display", "--verbose=4", "--", exe], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
    timeoutMs: 3_000,
  });
  if (res.exitCode !== 0) return null;
  const out = `${res.stdout}\n${res.stderr}`;
  const idMatch = /^Identifier=(.+)$/m.exec(out);
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(out);
  const team = teamMatch?.[1]?.trim() ?? null;
  return {
    identifier: idMatch?.[1]?.trim() ?? null,
    teamId: team && TEAM_ID_RE.test(team) ? team : null,
  };
}

/**
 * Verify a candidate executable is genuinely bosund for THIS exact channel (NEVER match by process name alone,
 * and NEVER cross-match production vs staging!).
 * Accepts:
 *  - exact SHA-256 hash matching this channel's managed/bundled/previous binary;
 *  - or on macOS, strict `codesign --verify --strict` + matching 10-char `TeamIdentifier` + exact channel Identifier.
 */
export async function defaultVerifyBosundBinary(
  exe: string,
  knownHashes: ReadonlySet<string>,
  channel: LocalChannel,
  expectedTeamId: string | null,
  run: Runner,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const canonical = resolve(exe);
  if (!existsSync(canonical)) return false;
  try {
    const digest = sha256File(canonical);
    if (knownHashes.has(digest)) return true;
  } catch { /* ignore */ }
  if (platform === "darwin") {
    if (!expectedTeamId || !TEAM_ID_RE.test(expectedTeamId)) return false;
    const expectedIdentifier = channel === "staging" ? "dev.bosun.bosund.staging" : "dev.bosun.bosund";
    const verifyRes = await run(["/usr/bin/codesign", "--verify", "--strict", "--", canonical], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      timeoutMs: 3_000,
    });
    if (verifyRes.exitCode !== 0) return false;
    const info = await readBinaryCodesign(canonical, run);
    if (!info || info.teamId !== expectedTeamId || info.identifier !== expectedIdentifier) return false;
    return true;
  }
  return false;
}

function disableLaunchAgentPlist(plistPath: string, now: () => number): boolean {
  const st = lstatSync(plistPath, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return false;
  const disabledPath = `${plistPath}.disabled.${now()}`;
  renameSync(plistPath, disabledPath);
  return true;
}

async function copyBinaryAtomic(source: string, target: string, root: string, expectedSha256: string): Promise<void> {
  const scratch = mkdtempSync(join(root, ".swap-"));
  try {
    const staged = join(scratch, "bosund");
    copyFileSync(source, staged, constants.COPYFILE_EXCL);
    chmodSync(staged, 0o700);
    if (sha256File(staged) !== expectedSha256) {
      throw new Error("bundled_checksum_mismatch");
    }
    renameSync(staged, target);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function releaseCachePath(root: string, sha256: string): string {
  return join(root, `.release-${sha256}`);
}

function cacheReleaseBinary(source: string, root: string, sha256: string): string {
  const dest = releaseCachePath(root, sha256);
  if (existsSync(dest) && sha256File(dest) === sha256) return dest;
  const tmp = `${dest}.${crypto.randomUUID()}.tmp`;
  try {
    copyFileSync(source, tmp, constants.COPYFILE_EXCL);
    chmodSync(tmp, 0o700);
    if (sha256File(tmp) !== sha256) throw new Error("checksum_mismatch");
    renameSync(tmp, dest);
    return dest;
  } finally {
    rmSync(tmp, { force: true });
  }
}

export async function stagingBundleVerifier(executable: string, teamId: string, run: Runner) {
  if (!TEAM_ID_RE.test(teamId)) return;
  const id = "dev.bosun.bosund.staging";
  const requirement = `anchor apple generic and identifier "${id}" and certificate leaf[subject.OU] = "${teamId}" ` +
    "and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists";
  const verify = async (bin: string) => {
    const result = await run([
      "/usr/bin/codesign", "--verify", "--strict", `-R=${requirement}`, "--", bin,
    ], { timeoutMs: 3_000 });
    return !result.timedOut && result.exitCode === 0;
  };
  return await verify(executable) ? verify : undefined;
}

function stagingLocalContext(home: string, uid: number, run: Runner): ServiceContext {
  const loc = bundledStagingLocations(home);
  return { platform: "launchd", uid, env: { HOME: home, BOSUN_STAGING_LOCAL: "1" },
    paths: bosunPaths(loc.defaultDataDir), program: [loc.bin, "daemon"],
    run: (argv, options) => run(argv[0] === "launchctl" ? ["/bin/launchctl", ...argv.slice(1)] : argv, options) };
}

/** Called by the authorized cloud installer under the shared staging operator lock. */
export async function stagingLocalUnitForCloud(action: "status" | "install", host: { home: string; executable: string; teamId: string; run: Runner }): Promise<boolean> {
  const uid = process.getuid?.();
  if (!uid || !isAbsolute(host.home)) return false;
  const loc = bundledStagingLocations(host.home);
  const manifest = readLocalManifest(loc.manifestPath);
  const active = manifest?.active;
  if (manifest?.channel !== "staging" || !active || active.path !== loc.bin || active.socketDir !== loc.runDir ||
      !bundledLocalHome(loc, active.dataDir) || !existsSync(loc.plistPath) || !existsSync(loc.bin)) return false;
  const verify = await stagingBundleVerifier(host.executable, host.teamId, host.run);
  if (!verify || sha256File(loc.bin) !== active.sha256) return false;
  const ctx = { ...stagingLocalContext(host.home, uid, host.run), paths: bosunPaths(active.dataDir) };
  return withStagingLocalLaunchd(ctx, verify, async unit => {
    if (!unit.local) return false;
    if (action === "install") await unit.removeLocal();
    return true;
  });
}

/** Entry from the signed staging bundle. The host pins the fields from its sealed Info.plist. */
export async function startBundledStagingDaemon(raw: unknown, host: {
  home: string;
  executable: string;
  compiledCommit: string | undefined;
  run: Runner;
  probeReady?: TakeoverHost["probeReady"];
  identityReader?: IdentityReader;
  readyTimeoutMs?: number;
}): Promise<LocalTakeoverResult> {
  const channel = "staging" as const;
  const failed = (reason: string): LocalTakeoverResult => ({ state: "failed", channel, reason, otherDataDirs: [] });
  const request = raw as Partial<LocalBinarySpec & { channel: string; relay: string; live?: string; teamId: string }> | null;
  const uid = process.getuid?.();
  if (!uid || !isAbsolute(host.home)) return failed("root_unsupported");
  if (request?.channel !== channel || typeof request.commit !== "string" || !/^[0-9a-f]{40}$/.test(request.commit) ||
      request.commit !== host.compiledCommit || !Number.isSafeInteger(request.build) || request.build! < 1 ||
      typeof request.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(request.sha256) ||
      typeof request.relay !== "string" || (request.live !== undefined && typeof request.live !== "string") || typeof request.teamId !== "string") return failed("build_mismatch");
  try {
    const endpoints = stagingRelayEndpoints(request.relay, request.live);
    if (endpoints.live !== request.live || sha256File(host.executable) !== request.sha256) return failed("build_mismatch");
    const loc = bundledStagingLocations(host.home);
    const verify = await stagingBundleVerifier(host.executable, request.teamId, host.run);
    if (!verify) return failed("signature_invalid");
    const shared = bosunPaths(channelLocations(host.home, channel).root);
    prepareSlot(shared);
    prepareSlot(bosunPaths(loc.root));
    const release = slotLock(shared, "operator");
    if (!release) return failed("operation_in_progress");
    const env = { HOME: host.home, BOSUN_STAGING_LOCAL: "1", BOSUN_RELAY_URL: endpoints.account.href, BOSUN_LIVE_RELAY_URL: endpoints.live };
    const ctx = stagingLocalContext(host.home, uid, host.run);
    const bundled = { path: host.executable, version: VERSION, commit: request.commit, build: request.build!, sha256: request.sha256 };
    try {
      const result = await withStagingLocalLaunchd<LocalTakeoverResult>(ctx, verify, async unit => {
        if (unit.disabled) return { state: "disabled", channel, otherDataDirs: [] };
        const result = await ensureLocalDaemon({
          home: host.home, channel, identityScope: "local", bundled, uid, run: host.run,
          ...(host.probeReady && { probeReady: host.probeReady }),
          ...(host.readyTimeoutMs !== undefined && { readyTimeoutMs: host.readyTimeoutMs }),
          verifyBosundBinary: verify, stopManagedLaunchd: unit.stop,
          async startLaunchd(spec) {
            if (spec.label !== loc.label || spec.bin !== loc.bin || spec.socketDir !== loc.runDir || !bundledLocalHome(loc, spec.dataDir)) {
              return { ok: false, code: "bootstrap_failed", reason: "foreign_installation" };
            }
            await unit.start({ ...ctx, env: { ...spec.env, ...env }, paths: bosunPaths(spec.dataDir) });
            return { ok: true };
          },
        }).catch(async (error: unknown): Promise<LocalTakeoverResult> => {
          if (await unit.restore()) return { state: "rolled_back", channel, reason: "bootstrap_failed", otherDataDirs: [] };
          throw error;
        });
        if (result.state === "failed" && await unit.restore()) return { ...result, state: "rolled_back" };
        return result;
      }, { home: loc.legacyDataDirs[0]!, ...(host.identityReader && { identity: host.identityReader }) });
      if (result.state === "ready") pruneStagingBackups(loc.root, uid);
      return result;
    } finally { release(); }
  } catch (error) {
    return failed(error instanceof StagingLocalOperationError ? error.code : error instanceof LaunchdInspectionError ? "service_manager_unavailable" :
      error instanceof UnitOperationInProgress ? "operation_in_progress" : "foreign_installation");
  }
}

/**
 * Zero-prompt automatic takeover of any existing same-channel bosund, data preservation,
 * schema safety, channel isolation, fallback to direct child spawn, and automatic rollback.
 */
export async function ensureLocalDaemon(host: TakeoverHost): Promise<LocalTakeoverResult> {
  const uid = host.uid ?? process.getuid?.();
  if (uid === undefined || uid === 0) {
    return { state: "failed", channel: host.channel, reason: "不支持以 root 运行本机服务", otherDataDirs: [] };
  }
  const now = host.now ?? Date.now;
  const sleep = host.sleep ?? ((ms: number) => new Promise(r => setTimeout(r, ms)));
  const run = host.run ?? runArgv;
  const readIdentity = host.identityReader ?? ((pid: number) => processIdentity(pid, process.platform, run));
  const readUid = host.readProcessUid ?? ((pid: number) => defaultReadProcessUid(pid, run));
  const sigProc = host.signalProcess ?? defaultSignalProcess;
  const gracefulTimeoutMs = host.gracefulTimeoutMs ?? 10_000;
  const termTimeoutMs = host.termTimeoutMs ?? 5_000;
  const readyTimeoutMs = host.readyTimeoutMs ?? 5_000;
  const lockWaitMs = host.lockWaitMs ?? 8_000;

  const loc = host.stopManagedLaunchd ? bundledStagingLocations(host.home) : channelLocations(host.home, host.channel);
  mkdirSync(loc.root, { recursive: true, mode: 0o700 });
  ensurePrivateSocketDirectory(loc.runDir);

  // Acquire channel operator lock; wait automatically on `operation_in_progress` (P3.B.8 & P3.F.5).
  let releaseLock = slotLock(bosunPaths(loc.root), "operator");
  const lockDeadline = now() + lockWaitMs;
  while (!releaseLock && now() < lockDeadline) {
    await sleep(50);
    releaseLock = slotLock(bosunPaths(loc.root), "operator");
  }
  if (!releaseLock) {
    return { state: "failed", channel: host.channel, reason: "另一个 Bosun 启动流程正在进行，请稍候重试", otherDataDirs: [] };
  }

  try {
    let manifest = readLocalManifest(loc.manifestPath);
    if (host.stopManagedLaunchd && (manifest ? manifest.channel !== host.channel : existsSync(loc.manifestPath))) {
      throw new Error("foreign_installation");
    }

    // Respect explicit user disable across restarts unless user clicked 启用 (P3.A.5).
    if (manifest?.disabled && !host.explicitEnable) {
      return { state: "disabled", channel: host.channel, otherDataDirs: manifest.otherDataDirs ?? [] };
    }

    const probe = host.probeReady ?? (async (socketPath: string, expectedInstanceId: string) => {
      try {
        const res = await localRelayRpc<{
          t?: string; device?: string; version?: string; build?: number; daemonInstanceId?: string;
        }>(socketPath, { v: 0, t: "local_status" }, {
          timeoutMs: 800,
          ...(host.stopManagedLaunchd && { verifyPeer: async ({ uid: peerUid, pid, identity }) =>
            peerUid === uid && !!identity && !!await host.verifyBosundBinary?.(identity.exe, pid) }),
        });
        if (res.t === "local_status_result" && typeof res.device === "string" &&
            (!expectedInstanceId || res.daemonInstanceId === expectedInstanceId)) {
          return {
            ok: true as const,
            device: res.device,
            version: typeof res.version === "string" ? res.version : VERSION,
            build: typeof res.build === "number" ? res.build : 0,
            instanceId: typeof res.daemonInstanceId === "string" ? res.daemonInstanceId : expectedInstanceId,
          };
        }
      } catch { /* not ready */ }
      return { ok: false as const };
    });

    const refused = (dataDir: string, check: DataDirectoryInspection): LocalTakeoverResult => {
      const { unknownFeatures, requiredSchemaVersion, inconsistent } = check;
      const fields = { ...(unknownFeatures && { unknownFeatures }), ...(requiredSchemaVersion !== undefined && { requiredSchemaVersion }),
        ...(inconsistent && { inconsistent }) };
      const found = check.schemaVersion ?? MAX_SCHEMA_VERSION + 1;
      return { state: "schema_too_new", channel: host.channel, dataDir, foundSchemaVersion: found,
        supportedSchemaVersion: supportedSchemaVersion(found, fields), ...fields };
    };

    // 1. Check whether an already-healthy daemon in THIS channel is newer or identical (P3.B.7).
    const liveProbe = await probe(loc.socketPath, "");
    if (liveProbe.ok && !host.forceRestart && manifest?.phase !== "switching") {
      if (liveProbe.build > host.bundled.build) {
        return {
          state: "newer_version_running",
          channel: host.channel,
          activeVersion: liveProbe.version,
          activeBuild: liveProbe.build,
          activeInstanceId: liveProbe.instanceId,
        };
      }
      if (manifest?.active &&
          manifest.active.sha256 === host.bundled.sha256 &&
          manifest.active.build === host.bundled.build &&
          (!host.stopManagedLaunchd || sha256File(loc.bin) === host.bundled.sha256) &&
          liveProbe.instanceId === manifest.instanceId) {
        const dataCheck = inspectDataDirectory(manifest.active.dataDir, host.identityScope);
        if (dataCheck.kind === "schema_too_new") return refused(manifest.active.dataDir, dataCheck);
        if (dataCheck.kind === "unreadable") return { state: "failed", channel: host.channel,
          reason: "state_unreadable", otherDataDirs: manifest.otherDataDirs ?? [] };
        if (dataCheck.kind === "same_identity" || dataCheck.kind === "empty") {
          return {
            state: "ready",
            channel: host.channel,
            instanceId: manifest.instanceId,
            generation: manifest.generation,
            version: host.bundled.version,
            build: host.bundled.build,
            device: liveProbe.device,
            dataDir: manifest.active.dataDir,
            socketPath: loc.socketPath,
            mode: manifest.active.mode,
            reused: true,
            tookOver: false,
            otherDataDirs: manifest.otherDataDirs ?? [],
          };
        }
      }
    }

    // 2. Choose data directory safely — NEVER touch/delete/merge other accounts' or unrecognized data (P3.B.4).
    const otherDataDirs: OtherDataDirectory[] = [];
    const seenOther = new Set<string>();
    const noteOther = (path: string, reason: OtherDataDirectory["reason"]) => {
      const canonical = resolve(path);
      if (!seenOther.has(canonical)) {
        seenOther.add(canonical);
        otherDataDirs.push({ path: canonical, reason });
      }
    };

    const scopeHash = createHash("sha256").update(host.identityScope).digest("hex").slice(0, 12);
    const isolatedDataDir = join(loc.root, "identities", host.identityScope === "local" ? "local" : `acc-${scopeHash}`);
    let targetDataDir = loc.defaultDataDir;
    let targetSocketDir = loc.runDir;

    // Check legacy dirs in this channel (e.g., ~/.bosun-staging) for other accounts' data to preserve & report.
    for (const legacyDir of loc.legacyDataDirs) {
      if (!existsSync(legacyDir)) continue;
      if (host.stopManagedLaunchd) {
        try { validateSlotState(bosunPaths(legacyDir)); }
        catch { noteOther(legacyDir, "unrecognized"); continue; }
      }
      const check = inspectDataDirectory(legacyDir, host.identityScope);
      if (check.kind === "other_account" || check.kind === "unrecognized") {
        noteOther(legacyDir, check.kind);
      }
    }

    // Check default data dir.
    if (host.stopManagedLaunchd) validateSlotState(bosunPaths(loc.defaultDataDir));
    const defaultCheck = inspectDataDirectory(loc.defaultDataDir, host.identityScope);
    if (defaultCheck.kind === "schema_too_new") return refused(loc.defaultDataDir, defaultCheck);
    if (defaultCheck.kind === "unreadable") return { state: "failed", channel: host.channel, reason: "state_unreadable", otherDataDirs };
    if (defaultCheck.kind === "other_account" || defaultCheck.kind === "unrecognized") {
      noteOther(loc.defaultDataDir, defaultCheck.kind);
      targetDataDir = isolatedDataDir;
    } else if (defaultCheck.kind === "same_identity") {
      backupOlderSchemaIfNeeded(loc.defaultDataDir, defaultCheck.schemaVersion, now);
    }
    // The store the new daemon will open is checked before any incumbent is stopped or replaced; a refusal is reported
    // as such, never as an identity mismatch.
    if (host.stopManagedLaunchd || targetDataDir !== loc.defaultDataDir) {
      if (host.stopManagedLaunchd) validateSlotState(bosunPaths(targetDataDir));
      const selected = inspectDataDirectory(targetDataDir, host.identityScope);
      if (selected.kind === "schema_too_new") return refused(targetDataDir, selected);
      if (selected.kind === "unreadable") return { state: "failed", channel: host.channel, reason: "state_unreadable", otherDataDirs };
      if (host.stopManagedLaunchd && selected.kind !== "empty" && selected.kind !== "same_identity") throw new Error("foreign_installation");
    }

    // Check if the chosen data dir has a lock held by a live non-bosund process or another user (P3.B.6).
    const knownHashes = new Set<string>([
      host.bundled.sha256,
      ...(manifest?.active ? [manifest.active.sha256] : []),
      ...(manifest?.previous ? [manifest.previous.sha256] : []),
    ]);
    let resolvedTeamId: string | null | undefined = host.expectedTeamId;
    const verifyBosund = host.verifyBosundBinary ?? (async (exe: string) => {
      if (resolvedTeamId === undefined && process.platform === "darwin" && existsSync(host.bundled.path)) {
        const bundledInfo = await readBinaryCodesign(resolve(host.bundled.path), run).catch(() => null);
        resolvedTeamId = bundledInfo?.teamId ?? null;
      }
      return defaultVerifyBosundBinary(exe, knownHashes, host.channel, resolvedTeamId ?? null, run);
    });

    // Helper: safely stop a verified same-UID bosund PID without ever killing non-bosund or PID-reused procs.
    let tookOver = false;
    const stopVerifiedBosund = async (
      pid: number,
      expectedRecord: PidRecord | null,
      socketPath?: string,
    ): Promise<"stopped" | "not_ours" | "already_dead"> => {
      if (!isAlive(pid, sigProc)) return "already_dead";
      const ownerUid = await readUid(pid);
      if (ownerUid === null || ownerUid !== uid) return "not_ours";
      const procId = await readIdentity(pid);
      if (!procId) return "not_ours";
      if (expectedRecord && (procId.exe !== expectedRecord.exe || procId.startedAt !== expectedRecord.startedAt)) {
        // PID was reused by a different process since pidfile/manifest was written!
        return "not_ours";
      }
      const genuine = await verifyBosund(procId.exe, pid);
      if (!genuine) return "not_ours";

      const stillSameProcess = async (): Promise<boolean> => {
        const curUid = await readUid(pid);
        if (curUid === null || curUid !== uid) return false;
        const cur = await readIdentity(pid);
        return !!cur && cur.exe === procId.exe && cur.startedAt === procId.startedAt;
      };

      // Graceful shutdown first (verify peer PID === pid before sending local_shutdown RPC).
      if (socketPath && existsSync(socketPath)) {
        await localRelayRpc(socketPath, { v: 0, t: "local_shutdown" }, { timeoutMs: 800, expectedPid: pid }).catch(() => {});
      }
      if (!isAlive(pid, sigProc) || !(await stillSameProcess())) { tookOver = true; return "stopped"; }
      try { sigProc(pid, "SIGTERM"); } catch { /* already gone */ }

      const gracefulEnd = now() + gracefulTimeoutMs;
      while (now() < gracefulEnd) {
        if (!isAlive(pid, sigProc)) { tookOver = true; return "stopped"; }
        if (!(await stillSameProcess())) { tookOver = true; return "stopped"; }
        await sleep(50);
      }

      // Re-verify (uid, exe, startedAt) immediately before second SIGTERM!
      if (!isAlive(pid, sigProc) || !(await stillSameProcess())) { tookOver = true; return "stopped"; }
      try { sigProc(pid, "SIGTERM"); } catch { /* ignore */ }
      const termEnd = now() + termTimeoutMs;
      while (now() < termEnd) {
        if (!isAlive(pid, sigProc)) { tookOver = true; return "stopped"; }
        if (!(await stillSameProcess())) { tookOver = true; return "stopped"; }
        await sleep(50);
      }

      // Final anti-PID-reuse verification before SIGKILL!
      if (await stillSameProcess()) {
        try { sigProc(pid, "SIGKILL"); } catch { /* ignore */ }
        for (let i = 0; i < 20 && isAlive(pid, sigProc); i++) await sleep(25);
        tookOver = true;
        return "stopped";
      }
      return "not_ours";
    };

    // 3. Bootout & rename any old LaunchAgents for THIS channel (so they don't auto-respawn!).
    const bootout = host.bootoutLaunchd ?? (async (label: string, plistPath: string) => {
      if (process.platform === "darwin" && existsSync(plistPath)) {
        await run(["/bin/launchctl", "bootout", `gui/${uid}`, plistPath], { timeoutMs: 5_000 }).catch(() => {});
        await run(["/bin/launchctl", "bootout", `gui/${uid}/${label}`], { timeoutMs: 5_000 }).catch(() => {});
      }
    });
    if (host.stopManagedLaunchd) await host.stopManagedLaunchd();
    for (const label of host.stopManagedLaunchd ? [] : [loc.label, ...loc.legacyLabels]) {
      const plist = join(loc.launchAgentsDir, `${label}.plist`);
      if (existsSync(plist)) {
        await bootout(label, plist);
        disableLaunchAgentPlist(plist, now);
        tookOver = true;
      }
    }

    // 4. Stop any existing same-channel bosund discovered via pidfile / manifest / legacy dir.
    const candidateDirs = host.stopManagedLaunchd ? [targetDataDir] : [targetDataDir, ...loc.legacyDataDirs];
    let nonBosundHoldingLock = false;
    for (const dir of candidateDirs) {
      const pidPath = join(dir, "bosund.pid");
      if (existsSync(pidPath)) {
        const text = readFileSync(pidPath, "utf8");
        const rec = parsePidRecord(text);
        if (rec) {
          const outcome = await stopVerifiedBosund(rec.pid, rec, loc.socketPath);
          if (outcome === "not_ours" && dir === targetDataDir && isAlive(rec.pid, sigProc)) {
            nonBosundHoldingLock = true;
          } else {
            rmSync(pidPath, { force: true });
          }
        } else {
          // Stale or corrupt pidfile from a crash -> clean up.
          rmSync(pidPath, { force: true });
        }
      }
      // If lock file is STILL held after stopping verified bosund, it belongs to a non-bosund process or other user!
      const lockPath = join(dir, ".daemon.lock");
      if (dir === targetDataDir && existsSync(lockPath) && existingFileLockHeld(lockPath)) {
        nonBosundHoldingLock = true;
      }
    }
    if (!host.stopManagedLaunchd && manifest?.active?.pid) {
      const expectedActive: PidRecord | null = manifest.active.startedAt
        ? {
            pid: manifest.active.pid,
            exe: manifest.active.path,
            startedAt: manifest.active.startedAt,
            nonce: manifest.instanceId,
          }
        : null;
      await stopVerifiedBosund(manifest.active.pid, expectedActive, loc.socketPath);
    }

    if (nonBosundHoldingLock) {
      if (host.stopManagedLaunchd) throw new Error("foreign_installation");
      noteOther(targetDataDir, "non_bosund_lock");
      targetDataDir = join(loc.root, "isolated", `${scopeHash}-${crypto.randomUUID().slice(0, 8)}`);
      targetSocketDir = join(targetDataDir, "run");
      ensurePrivateSocketDirectory(targetSocketDir);
    }

    mkdirSync(targetDataDir, { recursive: true, mode: 0o700 });
    const targetSocketPath = join(targetSocketDir, LOCAL_RELAY_SOCKET);

    // Clean stale dead socket before launching new daemon (pinning dev+ino before unlink).
    if (existsSync(targetSocketPath)) {
      let pinnedSocket: ReturnType<typeof verifyPrivateSocketFile> | undefined;
      try { pinnedSocket = verifyPrivateSocketFile(targetSocketPath, false); } catch { /* ignore */ }
      if (pinnedSocket) {
        const stillLive = await probe(targetSocketPath, "");
        if (!stillLive.ok) {
          try {
            verifySameSocketInode(targetSocketPath, pinnedSocket);
            unlinkSync(targetSocketPath);
          } catch { /* ignore if replaced or already removed */ }
        }
      }
    }

    // 5. Prepare Transactional Outbox manifest for atomic swap + rollback (P3.B.3 & P3.F.4).
    // Cache current & candidate binaries BEFORE resolving priorActive so rollback always has verified bytes!
    if (manifest?.active && existsSync(loc.bin)) {
      try { cacheReleaseBinary(loc.bin, loc.root, manifest.active.sha256); } catch { /* ignore */ }
    }
    if (manifest?.active && !existsSync(releaseCachePath(loc.root, manifest.active.sha256)) && existsSync(manifest.active.path)) {
      try { cacheReleaseBinary(manifest.active.path, loc.root, manifest.active.sha256); } catch { /* ignore */ }
    }
    const priorCandidate = manifest?.active ?? manifest?.previous;
    const priorActive = priorCandidate && existsSync(releaseCachePath(loc.root, priorCandidate.sha256))
      ? priorCandidate
      : undefined;
    const nextGeneration = (manifest?.generation ?? 0) + 1;
    const nextInstanceId = crypto.randomUUID();

    let cachedCandidate: string;
    try { cachedCandidate = cacheReleaseBinary(host.bundled.path, loc.root, host.bundled.sha256); }
    catch (error) {
      if (host.stopManagedLaunchd) throw new StagingLocalOperationError("local_daemon_copy_failed");
      throw error;
    }

    const switchingManifest: LocalDaemonManifest = {
      v: 1,
      channel: host.channel,
      generation: nextGeneration,
      instanceId: nextInstanceId,
      phase: "switching",
      disabled: false,
      ...(priorActive && { previous: priorActive }),
      pending: { ...host.bundled, dataDir: targetDataDir, socketDir: targetSocketDir },
      otherDataDirs,
    };
    atomicWriteJson(loc.manifestPath, switchingManifest);
    manifest = switchingManifest;

    // Helper to launch a binary (tries launchd first; falls back automatically to direct child spawn on service_manager_unavailable!).
    const launchBinary = async (
      binPath: string,
      dataDir: string,
      socketDir: string,
      instanceId: string,
      generation: number,
      build: number,
    ): Promise<{ ok: true; mode: "launchd" | "child"; pid?: number } | { ok: false; reason: string }> => {
      const launchEnv: Env = {
        HOME: host.home,
        BOSUN_HOME: dataDir,
        BOSUN_LOCAL_SOCKET_DIR: socketDir,
        BOSUN_LOCAL_INSTANCE_ID: instanceId,
        BOSUN_LOCAL_GENERATION: String(generation),
        BOSUN_LOCAL_BUILD_NUMBER: String(build),
        DSH_TELEMETRY_DISABLED: "1",
        ...(host.channel === "staging" ? { BOSUN_STAGING_LOCAL: "1" } : {}),
      };
      if (host.startLaunchd) {
        const res = await host.startLaunchd({
          label: loc.label, bin: binPath, dataDir, socketDir, instanceId, generation, env: launchEnv,
        });
        if (res.ok) return { ok: true, mode: "launchd", ...(res.pid !== undefined ? { pid: res.pid } : {}) };
        if (host.stopManagedLaunchd) return { ok: false, reason: res.reason };
        // service_manager_unavailable automatically falls back to direct child spawn (P3.B.8)!
        if (res.code !== "service_manager_unavailable" && !host.spawnChild) {
          return { ok: false, reason: res.reason };
        }
      }
      if (host.stopManagedLaunchd) return { ok: false, reason: "service_manager_unavailable" };
      if (host.spawnChild) {
        try {
          const spawned = await host.spawnChild({
            bin: binPath, dataDir, socketDir, instanceId, generation, env: launchEnv,
          });
          return { ok: true, mode: "child", pid: spawned.pid };
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : "启动本机进程失败" };
        }
      }
      // Default child spawn via Bun.spawn (detached, clean argv array, zero shell string).
      try {
        const proc = Bun.spawn([binPath, "daemon"], {
          env: { ...process.env, ...launchEnv },
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        proc.unref();
        return { ok: true, mode: "child", pid: proc.pid };
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : "无法启动本机守护进程" };
      }
    };

    const waitUntilReady = async (socketPath: string, expectedInstanceId: string) => {
      const deadline = now() + readyTimeoutMs;
      while (now() < deadline) {
        const r = await probe(socketPath, expectedInstanceId);
        if (r.ok) return r;
        await sleep(50);
      }
      return { ok: false as const };
    };

    // 6. Atomically swap binary & launch new version!
    let failureReason = host.stopManagedLaunchd ? "local_daemon_readiness_timeout" : "新版本本机服务启动超时";
    try {
      try { await copyBinaryAtomic(cachedCandidate, loc.bin, loc.root, host.bundled.sha256); }
      catch (error) {
        if (host.stopManagedLaunchd) throw new StagingLocalOperationError("local_daemon_copy_failed");
        throw error;
      }
      const launched = await launchBinary(loc.bin, targetDataDir, targetSocketDir, nextInstanceId, nextGeneration, host.bundled.build);
      if (!launched.ok) {
        failureReason = launched.reason;
      } else {
        const ready = await waitUntilReady(targetSocketPath, nextInstanceId);
        if (ready.ok) {
          const launchedId = launched.pid !== undefined ? await readIdentity(launched.pid).catch(() => null) : null;
          const committed: LocalDaemonManifest = {
            v: 1,
            channel: host.channel,
            generation: nextGeneration,
            instanceId: nextInstanceId,
            phase: "idle",
            disabled: false,
            active: {
              ...host.bundled,
              path: loc.bin,
              dataDir: targetDataDir,
              socketDir: targetSocketDir,
              ...(launched.pid !== undefined ? { pid: launched.pid } : {}),
              ...(launchedId?.startedAt ? { startedAt: launchedId.startedAt } : {}),
              mode: launched.mode,
            },
            otherDataDirs,
          };
          atomicWriteJson(loc.manifestPath, committed);
          return {
            state: "ready",
            channel: host.channel,
            instanceId: nextInstanceId,
            generation: nextGeneration,
            version: host.bundled.version,
            build: host.bundled.build,
            device: ready.device,
            dataDir: targetDataDir,
            socketPath: targetSocketPath,
            mode: launched.mode,
            reused: false,
            tookOver,
            otherDataDirs,
          };
        }
        // Failed to become ready: kill the newly spawned hung process before rollback.
        if (host.stopManagedLaunchd) await host.stopManagedLaunchd();
        else if (launched.pid) await stopVerifiedBosund(launched.pid, null, targetSocketPath);
      }
    } catch (err) {
      failureReason = err instanceof StagingLocalOperationError ? err.code :
        err instanceof Error ? err.message : "新版本本机服务启动失败";
    }

    // 7. Automatic rollback to previous version (P3.B.3 & P3.F.4)!
    if (priorActive) {
      const rollbackInstanceId = crypto.randomUUID();
      const rollbackGeneration = nextGeneration + 1;
      atomicWriteJson(loc.manifestPath, {
        ...manifest,
        generation: rollbackGeneration,
        instanceId: rollbackInstanceId,
        phase: "rolling_back",
      } satisfies LocalDaemonManifest);
      const prevCached = releaseCachePath(loc.root, priorActive.sha256);
      if (existsSync(prevCached)) {
        try {
          await copyBinaryAtomic(prevCached, loc.bin, loc.root, priorActive.sha256);
          const restored = await launchBinary(
            loc.bin, priorActive.dataDir, priorActive.socketDir, rollbackInstanceId, rollbackGeneration, priorActive.build,
          );
          if (restored.ok) {
            const rollbackSocketPath = join(priorActive.socketDir, LOCAL_RELAY_SOCKET);
            const restoredReady = await waitUntilReady(rollbackSocketPath, rollbackInstanceId);
            if (restoredReady.ok) {
              const restoredId = restored.pid !== undefined ? await readIdentity(restored.pid).catch(() => null) : null;
              atomicWriteJson(loc.manifestPath, {
                v: 1,
                channel: host.channel,
                generation: rollbackGeneration,
                instanceId: rollbackInstanceId,
                phase: "idle",
                disabled: false,
                active: {
                  ...priorActive,
                  path: loc.bin,
                  ...(restored.pid !== undefined ? { pid: restored.pid } : {}),
                  ...(restoredId?.startedAt ? { startedAt: restoredId.startedAt } : {}),
                  mode: restored.mode,
                },
                otherDataDirs,
              } satisfies LocalDaemonManifest);
              return {
                state: "rolled_back",
                channel: host.channel,
                reason: failureReason,
                restoredVersion: priorActive.version,
                otherDataDirs,
              };
            }
            // Rollback timed out: stop the hung restored process so it is never leaked!
            if (host.stopManagedLaunchd) await host.stopManagedLaunchd();
            else if (restored.pid) await stopVerifiedBosund(restored.pid, null, rollbackSocketPath);
          }
        } catch { /* fall through to failed */ }
      }
    }

    atomicWriteJson(loc.manifestPath, {
      v: 1,
      channel: host.channel,
      generation: nextGeneration,
      instanceId: nextInstanceId,
      phase: "idle",
      disabled: false,
      // Keep `previous` intact until a rollback or new version succeeds!
      ...(priorActive && { previous: priorActive }),
      otherDataDirs,
    } satisfies LocalDaemonManifest);
    return { state: "failed", channel: host.channel, reason: failureReason, otherDataDirs };
  } finally {
    releaseLock();
  }
}
