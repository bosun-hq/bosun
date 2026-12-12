// Bun has no exclusive copy, atomic rename, or no-follow stat primitives.
import { chmodSync, constants, copyFileSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isAccountId, isDeviceId, stagingRelayEndpoints } from "@bosun/identity";
import { bosunPaths, prepareSlot, validateSlotState, type BosunPaths } from "./config.ts";
import { existingFileLockHeld, slotLock, wipePending } from "./enrollment.ts";
import { runArgv, type Runner } from "./exec.ts";
import { freshStore, inspectLocalStateFile, refusalFields, supportedSchemaVersion, withLocalStateInspection } from "./local-fences.ts";
import { stagingBundleVerifier } from "./local-takeover.ts";
import { parsePidRecord, processIdentity, type PidRecord } from "./pidfile.ts";
import {
  LaunchdInspectionError, legacyStagingLaunchd, StagingLocalOperationError, stagingAppUnit, UnitOperationInProgress,
  verifyLegacyStagingOwner, withStagingAppUnit, withStagingLocalLaunchd, type ServiceContext,
} from "./service.ts";

declare const BOSUN_BUILD_COMMIT: string | undefined;
export const buildCommit = typeof BOSUN_BUILD_COMMIT === "string" ? BOSUN_BUILD_COMMIT : undefined;

type Release = { commit: string; build: number };
type Binding = { account: string; relay: string; live?: string; legacy?: true };
type Installed = Release & { sha256: string };
type Activation = { loaded: boolean; installed: boolean; hadBinary: boolean; stopping?: PidRecord; restoring?: true; breaking?: true };
type Manifest = Binding & { current?: Installed; pending?: Installed; activation?: Activation; uninstalling?: true; uninstalled?: true; broken?: true };
type Readiness = { commit: string; nonce: string; device: string };
type Request = Installed & Binding & { action: "status" | "install" | "update" | "uninstall"; restart: boolean; downgrade: boolean };
export type StagingServiceStatus =
  | { state: "not_installed" | "starting" | "restart_pending" | "broken" }
  | { state: "ready"; device: string; paired: boolean };

export class StagingServiceError extends Error {
  constructor(readonly code: string, readonly detail?: Record<string, unknown>) { super(code); }
}

function fail(code: string): never { throw new StagingServiceError(code); }

export function stagingAppLocations(home: string, legacy = false) {
  const root = join(home, "Library", "Application Support", "Bosun Staging");
  return { root, bin: join(root, "bosund"), manifest: join(root, "installation.json"),
    state: bosunPaths(join(home, legacy ? ".bosun-staging" : ".bosun-staging-app")) };
}

function readPrivate(path: string): string | undefined {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid?.() || (st.mode & 0o777) !== 0o600 || st.size > 8192) {
    fail("foreign_installation");
  }
  return readFileSync(path, "utf8");
}

function writePrivate(path: string, value: Manifest | Readiness): void {
  const tmp = `${path}.${crypto.randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

function release(value: Partial<Installed> | undefined): value is Installed {
  return !!value && typeof value.commit === "string" && /^[a-f0-9]{40}$/.test(value.commit) &&
    Number.isSafeInteger(value.build) && value.build! > 0 && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256);
}

export function stagingAppBinding(home: string): Manifest | undefined {
  const { root, manifest } = stagingAppLocations(home);
  try {
    validateSlotState(bosunPaths(root));
    const text = readPrivate(manifest);
    if (!text) return;
    const value = JSON.parse(text) as Manifest;
    if (value && isAccountId(value.account) && typeof value.relay === "string" &&
        (value.legacy === undefined || value.legacy === true) &&
        stagingRelayEndpoints(value.relay, value.live).live === value.live &&
        (value.current === undefined || release(value.current)) && (value.pending === undefined || release(value.pending)) &&
        (value.uninstalling === undefined || value.uninstalling === true) &&
        (value.uninstalled === undefined || (value.uninstalled === true && !value.uninstalling && !value.activation && !value.pending && !value.broken)) &&
        (value.broken === undefined || (value.broken === true && value.current && !value.activation))) {
      const activation = value.activation;
      if (activation === undefined || (activation && value.pending && typeof activation.loaded === "boolean" &&
          typeof activation.installed === "boolean" && typeof activation.hadBinary === "boolean" &&
          (!activation.loaded || (activation.installed && activation.hadBinary)) && (!activation.hadBinary || value.current) &&
          (activation.stopping === undefined || parsePidRecord(JSON.stringify(activation.stopping))) &&
          (activation.breaking === undefined || (activation.breaking === true && activation.restoring)) &&
          (activation.restoring === undefined || (activation.restoring === true && activation.loaded)))) return value;
    }
  } catch { /* Unsafe or unreadable metadata is never an adoption opportunity. */ }
  return fail("foreign_installation");
}

export function markStagingAppReady(paths: BosunPaths, nonce: string, device: string): void {
  if (buildCommit) writePrivate(join(paths.home, "app-ready.json"), { commit: buildCommit, nonce, device });
}

/** Failures of the target-store check: never a reason to roll back or touch the service. */
const STORE_REFUSALS = new Set(["schema_too_new", "state_unreadable"]);

/**
 * The full local state check on the store a new binary would open (protocol §8.8), in one snapshot and without changing
 * any file. It runs before an incumbent is stopped, replaced or rolled back. This process is the candidate build, so its
 * registry is the one that would open the store. It fails closed: a store it cannot inspect safely is refused too.
 */
function refuseUnopenableStore(paths: BosunPaths): void {
  let inspection;
  try { inspection = inspectLocalStateFile(paths.stateDb); } catch (error) {
    throw new StagingServiceError("state_unreadable", { detail: error instanceof Error ? error.message : String(error) });
  }
  const refusal = inspection?.refusal;
  if (refusal?.kind === "unreadable") throw new StagingServiceError("state_unreadable", { detail: refusal.detail });
  if (refusal) {
    const fields = refusalFields(refusal);
    throw new StagingServiceError("schema_too_new", { foundSchemaVersion: refusal.found,
      supportedSchemaVersion: supportedSchemaVersion(refusal.found, fields), ...fields });
  }
}

/**
 * Reads only the pinned identity, for the account check and status. It does not check local fences: a refused store
 * still reports its account. Adoption and activation also call `refuseUnopenableStore`.
 */
function pinned(paths: BosunPaths): { account?: string; relay?: string } {
  if (!lstatSync(paths.stateDb, { throwIfNoEntry: false })) return {};
  validateSlotState(paths);
  if (freshStore(paths.stateDb)) return {};
  return withLocalStateInspection(paths.stateDb, db => {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'identity_state' AND type = 'table'").get()) return {};
    const read = db.query<{ v: string }, [string]>("SELECT v FROM identity_state WHERE k = ?");
    const account = read.get("account")?.v;
    const relay = read.get("pair_relay")?.v;
    return { ...(account && { account }), ...(relay && { relay }) };
  });
}

async function sha256(path: string): Promise<string> {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const bytes of Bun.file(path).stream()) hash.update(bytes);
  return hash.digest("hex");
}

async function digestAt(path: string): Promise<string | undefined> {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o700) fail("foreign_installation");
  return sha256(path);
}

async function copyRelease(source: string, target: string, root: string, digest: string): Promise<void> {
  const scratch = mkdtempSync(join(root, ".install-"));
  try {
    const copied = join(scratch, "bosund");
    copyFileSync(source, copied, constants.COPYFILE_EXCL);
    chmodSync(copied, 0o700);
    if (await sha256(copied) !== digest) fail("build_mismatch");
    renameSync(copied, target);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

function decodeRequest(raw: unknown, commit: string | undefined): Request {
  const r = raw as Request | null;
  if (!r || !["status", "install", "update", "uninstall"].includes(r.action) || !isAccountId(r.account) ||
      typeof r.relay !== "string" || (r.live !== undefined && typeof r.live !== "string") ||
      typeof r.restart !== "boolean" || typeof r.downgrade !== "boolean") fail("invalid_request");
  if (!release(r)) fail("build_mismatch");
  if (!commit || !/^[a-f0-9]{40}$/.test(commit) || r.commit !== commit) fail("build_mismatch");
  try { stagingRelayEndpoints(r.relay, r.live); } catch { fail("build_mismatch"); }
  return r;
}

interface Host {
  home: string;
  bundled: string;
  run?: Runner;
  commit?: string;
  teamId?: string;
  identity?: typeof processIdentity;
  wait?: (ms: number) => Promise<unknown>;
  /** Inspect or retire this bundle's separate local-only LaunchAgent before cloud activation. */
  localUnit?: (action: "status" | "install") => Promise<boolean>;
}

export async function manageStagingAppService(raw: unknown, host: Host): Promise<StagingServiceStatus> {
  const uid = process.getuid?.();
  if (!uid) fail("unsupported");
  const request = decodeRequest(raw, host.commit ?? buildCommit);
  const { account, relay, live, commit, build } = request;
  const isThere = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  const where = stagingAppLocations(host.home);
  const savedBinding = isThere(where.manifest) ? stagingAppBinding(host.home) : undefined;
  const legacyPaths = stagingAppLocations(host.home, true).state;
  if (savedBinding?.legacy) where.state = legacyPaths;
  const running = host.run ?? runArgv;
  const ctx: ServiceContext = { platform: "launchd", uid, paths: where.state, program: [where.bin, "daemon"],
    run: (argv, options) => running(argv[0] === "launchctl" ? ["/bin/launchctl", ...argv.slice(1)] : argv, options),
    env: { HOME: host.home, BOSUN_STAGING_LOCAL: "1", BOSUN_STAGING_APP_MANAGED: "1", BOSUN_RELAY_URL: relay, ...(live && { BOSUN_LIVE_RELAY_URL: live }) } };
  const inspect = () => stagingAppUnit(ctx).catch(error => fail(error instanceof LaunchdInspectionError
    ? "service_manager_unavailable" : "foreign_installation"));
  const wait = host.wait ?? Bun.sleep;
  const identity = (pid: number) => (host.identity ?? processIdentity)(pid, "darwin", running);
  const binding: Binding = { account, relay, ...(live && { live }), ...(savedBinding?.legacy && { legacy: true }) };
  const releasePath = (value: Installed) => join(where.root, `.release-${value.sha256}`);
  function checkAccount(paths = where.state) {
    const enrollment = pinned(paths);
    if (enrollment.account ? enrollment.account !== account || enrollment.relay !== relay : enrollment.relay !== undefined) {
      fail("account_mismatch");
    }
    return enrollment;
  }

  async function liveRecord(paths = where.state, allowLegacyFormat = false) {
    const raw = readPrivate(paths.pidFile);
    if (!raw) return;
    const record = parsePidRecord(raw);
    if (!record) {
      if (allowLegacyFormat) return;
      fail("foreign_installation");
    }
    const found = await identity(record.pid);
    if (found?.exe === record.exe && found.startedAt === record.startedAt) return record;
    if (!found && !host.identity) {
      try { process.kill(record.pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return; }
      fail("foreign_installation");
    }
  }

  async function status(expected: Installed | undefined): Promise<StagingServiceStatus> {
    const service = await inspect();
    if (!service.installed) return { state: "not_installed" };
    if (service.disabled && !service.running) fail("background_items_disabled");
    const ready = readPrivate(join(where.state.home, "app-ready.json"));
    if (!ready || !service.running) return { state: "starting" };
    const value = JSON.parse(ready) as Readiness;
    const pid = await liveRecord();
    if (!pid || pid.pid !== service.pid || pid.nonce !== value?.nonce || pid.exe !== where.bin || !isDeviceId(value?.device)) {
      return { state: "starting" };
    }
    if (value.commit !== expected?.commit) return { state: "restart_pending" };
    return { state: "ready", device: value.device, paired: checkAccount().account === account };
  }

  async function awaitReady(expected: Installed): Promise<StagingServiceStatus> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const result = await status(expected);
      if (result.state === "ready") return result;
      await wait(250);
    }
    return fail("startup_timeout");
  }

  async function refuseLiveLegacy() {
    if (binding.legacy) return;
    const oldHome = lstatSync(legacyPaths.home, { throwIfNoEntry: false });
    if (oldHome && (!oldHome.isDirectory() || existingFileLockHeld(join(legacyPaths.home, ".daemon.lock")) || await liveRecord(legacyPaths, true))) {
      fail("foreign_installation");
    }
  }

  async function legacyInstall(action: "status" | "install"): Promise<StagingServiceStatus | undefined> {
    if (!host.teamId || isThere(where.manifest)) return;
    const legacyContext = { ...ctx, paths: legacyPaths };
    try {
      const verify = await stagingBundleVerifier(host.bundled, host.teamId, running);
      if (!verify) fail("signature_invalid");
      const legacy = await legacyStagingLaunchd(legacyContext, verify);
      if (!legacy) return;
      if ((isThere(where.bin) && legacy.bin !== where.bin) || isThere(where.state.home)) fail("foreign_installation");
      if (action === "install") refuseUnopenableStore(legacyPaths);
      checkAccount(legacyPaths);
      await verifyLegacyStagingOwner(legacyPaths, legacy.bin, legacy.pid, identity);
      if (legacy.disabled) fail("background_items_disabled");
      if (action === "status") return { state: "not_installed" };

      const candidate = { commit, build, sha256: request.sha256 };
      where.state = legacyPaths;
      ctx.paths = legacyPaths;
      binding.legacy = true;
      return await withStagingLocalLaunchd(legacyContext, verify, async unit => {
        if (unit.disabled) fail("background_items_disabled");
        if (unit.incumbent?.bin !== legacy.bin) fail("foreign_installation");
        let manifestWritten = false;
        try {
          await withStateSlot(async slot => {
            if (await sha256(host.bundled) !== candidate.sha256) fail("build_mismatch");
            await unit.stop();
            await copyRelease(host.bundled, where.bin, where.root, candidate.sha256);
            if (!await verify(where.bin)) fail("signature_invalid");
            writePrivate(where.manifest, { ...binding, current: candidate });
            manifestWritten = true;
            await unit.start(ctx, slot.release);
          });
          const result = await awaitReady(candidate);
          if (await digestAt(where.bin) !== candidate.sha256) fail("build_mismatch");
          return result;
        } catch (error) {
          try {
            await unit.restore();
            if (manifestWritten) rmSync(where.manifest);
          } catch { fail("rollback_pending"); }
          throw error;
        }
      }, { home: legacyPaths.home, required: true, identity });
    } catch (error) {
      if (error instanceof StagingServiceError) throw error;
      if (error instanceof UnitOperationInProgress) fail("operation_in_progress");
      if (error instanceof LaunchdInspectionError) fail("service_manager_unavailable");
      if (error instanceof StagingLocalOperationError) fail(error.code === "bootstrap_failed" ? error.code : "operation_in_progress");
      fail("foreign_installation");
    }
  }

  function requireBindingAccount(saved: Manifest | undefined) {
    if (saved && (saved.account !== account || saved.relay !== relay || saved.live !== live)) fail("account_mismatch");
    if (saved?.legacy !== savedBinding?.legacy) fail("operation_in_progress");
  }

  function refuseDowngrade(saved: Manifest | undefined) {
    if (!request.downgrade && [saved?.pending, saved?.current].some(value => value &&
        (build < value.build || (build === value.build && commit !== value.commit)))) fail("downgrade_refused");
  }

  function readBinding(service: Awaited<ReturnType<typeof inspect>>) {
    const saved = stagingAppBinding(host.home);
    if (!saved && (service.installed || service.loaded || isThere(where.bin) || isThere(where.state.home))) fail("foreign_installation");
    requireBindingAccount(saved);
    return saved;
  }

  async function verifyBinary(saved: Manifest, service: Awaited<ReturnType<typeof inspect>>) {
    const digest = await digestAt(where.bin);
    const known = [saved.current, saved.activation ? saved.pending : undefined].find(value => value?.sha256 === digest);
    if ((digest && !known) || (service.loaded && !known)) fail("foreign_installation");
    return known;
  }

  async function withStateSlot<T>(operation: (slot: { reserve(): boolean; release(): void }) => Promise<T>, waitForStartup = false): Promise<T> {
    let releaseOperator = slotLock(where.state, "operator");
    for (let attempt = 0; !releaseOperator && waitForStartup && attempt < 40; attempt++) {
      await wait(250);
      releaseOperator = slotLock(where.state, "operator");
    }
    if (!releaseOperator) fail("operation_in_progress");
    let releaseDaemon: (() => void) | null = null;
    const slot = {
      reserve() { releaseDaemon ??= slotLock(where.state, "daemon"); return releaseDaemon !== null; },
      release() {
        releaseDaemon?.();
        releaseDaemon = null;
        releaseOperator?.();
        releaseOperator = null;
      },
    };
    try {
      if (wipePending(where.state)) fail("operation_in_progress");
      if (request.action === "install" || request.action === "update") refuseUnopenableStore(where.state);
      checkAccount();
      return await operation(slot);
    } finally { slot.release(); }
  }

  if ((request.action === "status" || request.action === "update") && host.localUnit) {
    requireBindingAccount(stagingAppBinding(host.home));
    if (await host.localUnit("status")) {
      checkAccount();
      return { state: "not_installed" };
    }
  }
  if (request.action !== "install") {
    const uninstall = request.action === "uninstall";
    const hasManifest = isThere(where.manifest);
    const saved = hasManifest ? stagingAppBinding(host.home) : undefined;
    if (saved?.uninstalled || (!hasManifest && !uninstall)) {
      if (request.action === "status") {
        // First use needs to distinguish an empty slot from another service. These checks never change either service.
        const legacy = await legacyInstall("status");
        if (legacy) return legacy;
        await refuseLiveLegacy();
        const service = await inspect();
        if (service.installed || service.loaded || (!saved && (isThere(where.bin) || isThere(where.state.home)))) {
          fail("foreign_installation");
        }
      }
      return { state: "not_installed" };
    }
  }
  const initial = request.action === "install" && (host.localUnit || host.teamId) ? null : await inspect();
  const existing = initial && readBinding(initial);
  if (!existing && request.action !== "install") return { state: "not_installed" };
  if (request.action === "status" && initial) {
    // A prior installation can leave a manifest after its managed job was removed elsewhere.
    if (!initial.installed && !initial.loaded) await refuseLiveLegacy();
    const actual = await verifyBinary(existing!, initial);
    if (existing!.uninstalling) return { state: "starting" };
    checkAccount();
    if (existing!.broken) return { state: "broken" };
    const result = await status(actual);
    if (result.state === "ready" && existing!.pending && !existing!.activation) return { state: "restart_pending" };
    return result;
  }

  const lock = slotLock(bosunPaths(where.root), "operator");
  if (!lock) fail("operation_in_progress");
  try {
    if (request.action === "install") {
      const saved = stagingAppBinding(host.home);
      requireBindingAccount(saved);
      if (host.localUnit && await host.localUnit("status")) {
        // The same channel operator lock spans retirement and the cloud install. Check the
        // separate cloud slot before asking the native launcher to release its local-only job.
        refuseUnopenableStore(where.state);
        checkAccount();
        if (wipePending(where.state)) fail("operation_in_progress");
        if (!saved && (isThere(where.bin) || isThere(where.state.home))) fail("foreign_installation");
        await refuseLiveLegacy();
        refuseDowngrade(saved);
        if (await sha256(host.bundled) !== request.sha256) fail("build_mismatch");
        if (!await host.localUnit("install")) fail("operation_in_progress");
      } else {
        const legacy = await legacyInstall("install");
        if (legacy) return legacy;
        const service = initial ?? await inspect();
        if (!saved || saved.uninstalled || !service.installed && !service.loaded) await refuseLiveLegacy();
      }
    }
    return await withStagingAppUnit(ctx, async unit => {
      // A store the candidate would refuse is reported before any removal, rollback, unload or replacement below.
      if (request.action !== "uninstall") refuseUnopenableStore(where.state);
      let currentUnit = await inspect();
      let saved: Manifest = readBinding(currentUnit) ?? binding;
      const save = (value: Manifest) => { writePrivate(where.manifest, value); saved = value; };

      // The daemon holds its own lease while running. The operator lease prevents a fresh
      // startup or pairing from taking the slot while we verify, stop, or move the bytes.
      async function verifyOwner(service: Awaited<ReturnType<typeof inspect>>, slot: { reserve(): boolean }) {
        const record = await liveRecord();
        const free = slot.reserve();
        if (service.pid === null) {
          if (!free || record) fail("foreign_installation");
        } else if (!service.running || free || record?.pid !== service.pid || record.exe !== where.bin) fail("foreign_installation");
        return record;
      }

      async function unload(service: Awaited<ReturnType<typeof inspect>>, slot: { reserve(): boolean }) {
        let draining = saved.activation?.stopping;
        if (service.loaded || !draining) {
          const record = await verifyOwner(service, slot);
          if (service.loaded) await unit.stop(service, async observed => {
            const latest = await verifyOwner(observed, slot);
            if (latest?.nonce !== record?.nonce || latest?.startedAt !== record?.startedAt) fail("foreign_installation");
            if (saved.activation && latest) save({ ...saved, activation: { ...saved.activation, stopping: latest } });
            draining = latest;
          });
        }
        for (let attempt = 0; attempt < 40; attempt++) {
          const record = await liveRecord();
          if (record && (record.pid !== draining?.pid || record.nonce !== draining.nonce || record.startedAt !== draining.startedAt ||
              record.exe !== draining.exe)) fail("foreign_installation");
          if (!record && slot.reserve() && !(await inspect()).loaded) return;
          await wait(250);
        }
        return fail("operation_in_progress");
      }

      async function keep(value: Installed, source: string) {
        const target = releasePath(value);
        const present = await digestAt(target);
        if (present && present !== value.sha256) fail("foreign_installation");
        if (!present) await copyRelease(source, target, where.root, value.sha256);
      }

      function clearPending(outcome: Pick<Manifest, "broken" | "uninstalled"> = {}) {
        const old = saved.pending;
        const current = saved.current;
        save({ ...binding, ...(current && { current }), ...outcome });
        if (old && old.sha256 !== current?.sha256) rmSync(releasePath(old), { force: true });
      }

      async function breakService(): Promise<StagingServiceStatus> {
        await withStateSlot(async slot => {
          const service = await inspect();
          await verifyBinary(saved, service);
          // Distinguish an interrupted restore launch from interrupted failed-restore cleanup.
          if (!saved.activation!.breaking) save({ ...saved, activation: { ...saved.activation!, breaking: true } });
          await unload(service, slot);
          await unit.remove();
          clearPending({ broken: true });
        }, true);
        return { state: "broken" };
      }

      async function finishRestore(prior: Installed): Promise<StagingServiceStatus | undefined> {
        try { await awaitReady(prior); }
        catch (error) {
          if (error instanceof StagingServiceError && error.code === "startup_timeout") return breakService();
          throw error;
        }
        clearPending();
      }

      async function rollback(): Promise<StagingServiceStatus | undefined> {
        const activation = saved.activation!;
        if (activation.breaking) return breakService();
        const prior = activation.hadBinary ? saved.current : undefined;
        const service = await inspect();
        const actual = await verifyBinary(saved, service);
        if (prior && actual?.sha256 === prior.sha256 && service.loaded && (await status(prior)).state === "ready") {
          // The old process never stopped, or rollback already finished starting it before the helper died.
          await withStateSlot(async slot => {
            await verifyOwner(await inspect(), slot);
            clearPending();
          }, true);
          return;
        }
        if (activation.restoring && service.loaded) return finishRestore(prior!);
        try {
          await withStateSlot(async slot => {
            const service = await inspect();
            const actual = await verifyBinary(saved, service);
            if (prior && await digestAt(releasePath(prior)) !== prior.sha256) fail("foreign_installation");
            await unload(service, slot);
            if (prior && actual?.sha256 !== prior.sha256) await copyRelease(releasePath(prior), where.bin, where.root, prior.sha256);
            else if (!prior && actual) rmSync(where.bin);
            if (!activation.installed) await unit.remove();
            if (activation.loaded) {
              save({ ...saved, activation: { ...saved.activation!, restoring: true } });
              await unit.start(slot.release);
            }
          }, true);
        } catch (error) {
          if (saved.activation?.restoring) return breakService();
          throw error;
        }
        if (activation.loaded) return finishRestore(prior!);
        clearPending();
      }

      async function completeActivation(pending: Installed) {
        return withStateSlot(async slot => {
          const service = await inspect();
          await verifyOwner(service, slot);
          if ((await verifyBinary(saved, service))?.sha256 !== pending.sha256) fail("foreign_installation");
          const ready = await status(pending);
          if (ready.state !== "ready") fail("startup_timeout");
          const prior = saved.current;
          save({ ...binding, current: pending });
          if (prior && prior.sha256 !== pending.sha256) rmSync(releasePath(prior), { force: true });
          return ready;
        }, true);
      }

      async function remove() {
        await withStateSlot(async slot => {
          const service = await inspect();
          const actual = await verifyBinary(saved, service);
          if (service.loaded || !saved.activation?.stopping) await verifyOwner(service, slot);
          if (!saved.uninstalling) save({ ...saved, uninstalling: true });
          await unload(service, slot);
          await unit.remove();
          if (actual) rmSync(where.bin);
          clearPending({ uninstalled: true });
          if (saved.current) rmSync(releasePath(saved.current), { force: true });
        });
      }

      if (saved.uninstalling || request.action === "uninstall" || (saved.broken && request.action === "install")) {
        await remove();
        if (request.action !== "install") return { state: "not_installed" };
        currentUnit = await inspect();
      }
      if (saved.broken) return { state: "broken" };
      const candidate = { commit, build, sha256: request.sha256 };
      // A signed, newer bundle can replace this app's own installed service on
      // launch. Keep same-build updates idempotent and downgrades explicit.
      const upgradesCurrent = () => request.action === "update" && saved.current !== undefined && build > saved.current.build;
      const sameCandidate = saved.pending?.sha256 === candidate.sha256 && saved.pending.commit === commit && saved.pending.build === build;
      const resumeActivation = saved.activation && !saved.activation.restoring && sameCandidate && !currentUnit.loaded &&
        (upgradesCurrent() || request.restart || request.action === "install");
      if (saved.activation && !resumeActivation) {
        const actual = await verifyBinary(saved, currentUnit);
        const pending = saved.pending!;
        if (actual?.sha256 === pending.sha256 && !saved.activation.restoring && (await status(pending)).state === "ready") {
          const ready = await completeActivation(pending);
          if (sameCandidate) return ready;
        } else {
          const broken = await rollback();
          if (broken) return broken;
        }
        currentUnit = await inspect();
      }
      if (request.action === "update" && !currentUnit.installed) return { state: "not_installed" };
      if (currentUnit.disabled) fail("background_items_disabled");
      refuseDowngrade(saved);

      if (!isThere(where.manifest)) {
        await keep(candidate, host.bundled);
        save({ ...binding, pending: candidate });
      }

      let deferred: StagingServiceStatus | undefined;
      try {
        await withStateSlot(async slot => {
          const service = await inspect();
          const actual = await verifyBinary(saved, service);
          if (!resumeActivation) await verifyOwner(service, slot);
          if (service.disabled) fail("background_items_disabled");
          const needsRelease = candidate.sha256 !== actual?.sha256;
          if (resumeActivation) {
            if (service.loaded) fail("foreign_installation");
            refuseUnopenableStore(where.state);
            await unload(service, slot);
            if (needsRelease) await copyRelease(releasePath(candidate), where.bin, where.root, candidate.sha256);
            await unit.start(slot.release).catch(error => {
              if (error instanceof LaunchdInspectionError) fail("service_manager_unavailable");
              fail("bootstrap_failed");
            });
            return;
          }
          if (needsRelease) {
            await keep(candidate, host.bundled);
            const { pending: old, uninstalled: _uninstalled, ...installed } = saved;
            save({ ...installed, pending: candidate });
            if (old && old.sha256 !== candidate.sha256 && old.sha256 !== saved.current?.sha256) rmSync(releasePath(old), { force: true });
          } else if (actual.commit !== candidate.commit) fail("build_mismatch");
          else if (actual.build !== candidate.build || saved.pending) {
            const old = saved.pending;
            save({ ...binding, current: candidate });
            if (old && old.sha256 !== candidate.sha256) rmSync(releasePath(old), { force: true });
          }
          if (service.loaded && !request.restart && !(upgradesCurrent() && needsRelease)) {
            deferred = needsRelease || saved.pending ? { state: "restart_pending" } : await status(actual);
            return;
          }
          refuseUnopenableStore(where.state);
          if (actual) await keep(actual, where.bin);
          save({ ...saved, pending: candidate, activation: { loaded: service.loaded, installed: service.installed, hadBinary: actual !== undefined } });
          await unload(service, slot);
          if (needsRelease) await copyRelease(releasePath(candidate), where.bin, where.root, candidate.sha256);
          await unit.start(slot.release).catch(error => {
            if (error instanceof LaunchdInspectionError) fail("service_manager_unavailable");
            fail("bootstrap_failed");
          });
        });
        if (deferred) return deferred;
        await awaitReady(candidate);
        return await completeActivation(candidate);
      } catch (error) {
        if (error instanceof StagingServiceError && (error.code === "operation_in_progress" || STORE_REFUSALS.has(error.code))) throw error;
        if (saved.activation) {
          try {
            const broken = await rollback();
            if (broken) return broken;
          } catch (failure) {
            if (failure instanceof StagingServiceError && ["foreign_installation", "operation_in_progress"].includes(failure.code)) throw failure;
            fail("rollback_pending");
          }
        }
        throw error;
      }
    });
  } catch (error) {
    if (error instanceof UnitOperationInProgress) fail("operation_in_progress");
    throw error;
  } finally { lock(); }
}
