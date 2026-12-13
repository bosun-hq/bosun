import { loadTerminalAccess, readLocalTerminalPolicy } from "./terminal/policy.ts";
import { serveTerminalAccess } from "./terminal/local-access.ts";
import { readMcpRegistrations } from "./mcp/registrations.ts";
import { readFileSync } from "node:fs"; // GitHub resolves its token synchronously at process launch.
import { hostname } from "node:os";
import { join } from "node:path";
import { stagingRelayEndpoints } from "@bosun/identity";
import { ProtocolError } from "@bosun/protocol";
import { runtimeAdapterFactory } from "./adapters/factory.ts";
import { daemonActivation } from "./activation.ts";
import { Bosund, type BosundOptions } from "./bosund.ts";
import { type BosunPaths, type Env, loadOrCreateConfig, stagingLocalDaemon, userHome } from "./config.ts";
import { persistWipe, resumeWipe, slotLock, wipePending } from "./enrollment.ts";
import { serveEditor } from "./editor.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { loadMachineKey, MachineIdentity, pairedRelay, pinAccount, pinnedAccount } from "./identity.ts";
import { InventoryService, inventoryPaths } from "./inventory/index.ts";
import { machineJoiner } from "./join.ts";
import { LocalAccountAttachment, localUpgradeRelay } from "./local-account-upgrade.ts";
import { localPairDirectory, startLocalPairing } from "./local-pair.ts";
import { createLocalPeerVerifier, LOCAL_RELAY_URL, LocalRelayBroker } from "./local-relay.ts";
import { channelLocations } from "./local-takeover.ts";
import { buildCommit, markStagingAppReady, stagingAppBinding, stagingAppLocations } from "./staging-app-service.ts";
import { NativeHistoryConsent, serveNativeHistoryConsent } from "./native-history/local-consent.ts";
import { withLoginShellPath } from "./login-shell-path.ts";
import { startEventLoopWatchdog } from "./event-loop-watchdog.ts";
import { inventoryFailureCode, startupFailureCode } from "./log-fields.ts";
import type { RelaySettings } from "./relay-client.ts";
import { FileProjectRegistry, projectsPath } from "./projects/index.ts";
import { serveLocalProjectAdd } from "./projects/local-add.ts";
import { daemonPid, removeOwnPidFile, writePidFile } from "./pidfile.ts";
import { type RuntimeStatus, discoverRuntimes, runtimeEnv } from "./runtimes.ts";
import { openAgyState, type AgyState } from "./adapters/agy/state.ts";
import { closeManagedAcpStates, openManagedAcpStates, type ManagedAcpStates } from "./runtimes/managed-acp-states.ts";
import { resetSecretDirectory } from "./secrets/delivery.ts";
import { DaemonStore } from "./store.ts";
import { VERSION } from "./version.ts";

export { daemonPid } from "./pidfile.ts";

export interface Inventory {
  updatedAt: number;
  bosunVersion: string;
  runtimes: RuntimeStatus[];
  /** Routable DNS name or SSH alias, for the encrypted discovery body. */
  sshHost: string;
  homeDirectory: string;
}

/** Log line without content, paths or secrets (AGENTS.md: log ids and lengths only). */
export function logLine(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`);
}

export async function refreshInventory(paths: BosunPaths, nativeEnv: Env = process.env): Promise<Inventory> {
  const runtimes = await discoverRuntimes({ nativeEnv });
  const inventory: Inventory = {
    updatedAt: Date.now(), bosunVersion: VERSION, runtimes,
    sshHost: process.env.BOSUN_SSH_HOST || hostname(), homeDirectory: userHome(),
  };
  await Bun.write(paths.inventory, `${JSON.stringify(inventory, null, 2)}\n`);
  const summary = runtimes
    .map((r) => `${r.id}=${r.installed ? `${r.version ?? "?"}/${r.login.state}` : "absent"}`)
    .join(" ");
  logLine(`inventory ${summary}`);
  return inventory;
}

export async function readInventory(paths: BosunPaths): Promise<Inventory | null> {
  const file = Bun.file(paths.inventory);
  if (!(await file.exists())) return null;
  try {
    return (await file.json()) as Inventory;
  } catch {
    return null;
  }
}

const INVENTORY_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Legacy development relay settings. Paired machines use the trusted relay saved alongside their account.
 * URL from `BOSUN_RELAY_URL` (else config.json `relay`), token from `BOSUN_RELAY_TOKEN`
 * (else the `relay-token` file in BOSUN_HOME, so a service unit never carries it). Never logged.
 */
export async function relaySettings(paths: BosunPaths, env: Env, configured: string | null): Promise<RelaySettings | null> {
  const url = env.BOSUN_ACCOUNT_URL || env.BOSUN_RELAY_URL || configured;
  if (!url) return null;
  if (env.BOSUN_SHARED_TOKEN_RELAY !== "1") {
    throw new Error("an unpaired relay requires BOSUN_SHARED_TOKEN_RELAY=1 for development, or use `bosun join`");
  }
  let token = env.BOSUN_RELAY_TOKEN;
  if (!token) {
    const file = Bun.file(join(paths.home, "relay-token"));
    if (await file.exists()) token = (await file.text()).trim();
  }
  if (!token) throw new Error("relay token missing: set BOSUN_RELAY_TOKEN or write BOSUN_HOME/relay-token");
  return { url, token };
}

/**
 * Foreground daemon, started by launchd/systemd. Owns the state database, keeps the runtime inventory
 * fresh, and runs the threads this machine writes: relay session, signed command dispatch, runtime
 * adapters, and the sealed event log that is mirrored to the relay.
 */
export async function runDaemon(paths: BosunPaths, env: Env = process.env): Promise<never> {
  if (stagingLocalDaemon(env) && paths.home === join(userHome(env), ".bosun")) {
    throw new Error("Staging bosund requires a staging state directory");
  }
  const releaseOperator = slotLock(paths, "operator");
  if (!releaseOperator) {
    const pid = await daemonPid(paths);
    if (pid !== null) throw new Error(`bosund already running (pid ${pid})`);
    throw new Error("another Bosun operation is using this enrollment");
  }
  let releaseDaemon: (() => void) | null = null;
  let starting = true;
  const ready = () => {
    if (starting) {
      starting = false;
      releaseOperator();
    }
  };
  try {
    releaseDaemon = slotLock(paths, "daemon");
    const existing = await daemonPid(paths);
    if (existing !== null && existing !== process.pid) throw new Error(`bosund already running (pid ${existing})`);
    if (!releaseDaemon) throw new Error("bosund already running");
    resumeWipe(paths);
    return await runLockedDaemon(paths, env, ready);
  } finally {
    ready();
    releaseDaemon?.();
  }
}

async function runLockedDaemon(paths: BosunPaths, env: Env, ready: () => void): Promise<never> {
  const staging = stagingLocalDaemon(env);
  const appManaged = staging && process.platform === "darwin" && env.BOSUN_STAGING_APP_MANAGED === "1";
  const managed = appManaged ? stagingAppBinding(userHome(env)) : undefined;
  if (appManaged && (!managed || paths.home !== stagingAppLocations(userHome(env), managed.legacy === true).state.home ||
      env.BOSUN_RELAY_URL !== managed.relay || env.BOSUN_LIVE_RELAY_URL !== managed.live)) {
    throw new Error("invalid app-managed staging service binding");
  }
  const fixedStaging = staging && process.platform === "linux" ? stagingRelayEndpoints() : undefined;
  const config = await loadOrCreateConfig(paths);
  const machine = await loadMachineKey(paths);
  const store = new DaemonStore(new SqliteEventLog(paths.stateDb));
  const account = pinnedAccount(store.log.db);
  const savedRelay = pairedRelay(store.log.db);
  const persistedLocalMode = !savedRelay &&
    store.log.db.query<{ v: string }, []>("SELECT v FROM identity_state WHERE k = 'local_mode'").get()?.v === "1";
  if (managed && account && (account !== managed.account || savedRelay !== managed.relay)) {
    throw new Error("app-managed staging state belongs to another account or relay");
  }
  const liveRelayUrl = managed ? managed.live : fixedStaging?.live ?? (env.BOSUN_LIVE_RELAY_URL || config.liveRelay);
  const pairedSettings = (url: string) => {
    if (fixedStaging && url !== fixedStaging.account.href) throw new Error("Linux staging requires a staging pairing");
    return { url, ...(liveRelayUrl && { liveRelayUrl }) };
  };
  if (fixedStaging && account && !savedRelay) throw new Error("Linux staging requires a staging pairing");
  const relay = savedRelay ? pairedSettings(savedRelay) :
    account && !persistedLocalMode ? await relaySettings(paths, env, config.relay) : null;
  if (!account) resetSecretDirectory(join(paths.home, "secrets"));
  let accountAttachment: LocalAccountAttachment | undefined;
  let localPairing: Awaited<ReturnType<typeof startLocalPairing>> | undefined;
  let localRelay: LocalRelayBroker | undefined;
  let localRelayListener: { path: string; stop(): Promise<void> } | undefined;
  let localNativeHistoryConsent: Awaited<ReturnType<typeof serveNativeHistoryConsent>> | undefined;
  let localProjectAdd: Awaited<ReturnType<typeof serveLocalProjectAdd>> | undefined;
  const activation = daemonActivation(async () => {
    if (!bosund && !await activate()) return false;
    if (managed && !stopping) markStagingAppReady(paths, nonce, machine.device);
    return true;
  }, error => logLine(`local daemon activation failed code=${startupFailureCode(error)}`));
  let stopping = false;
  let editor: ReturnType<typeof serveEditor> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let bosund: Bosund | null = null;
  let inventoryService: InventoryService | undefined;
  let agyState: AgyState | undefined;
  let managedAcpStates: ManagedAcpStates | undefined;
  const stopWatchdog = startEventLoopWatchdog();
  const nonce = crypto.randomUUID();
  const daemonInstanceId = env.BOSUN_LOCAL_INSTANCE_ID || nonce;
  const daemonGeneration = Number.isSafeInteger(Number(env.BOSUN_LOCAL_GENERATION)) && Number(env.BOSUN_LOCAL_GENERATION) > 0
    ? Number(env.BOSUN_LOCAL_GENERATION) : 1;
  // Install the handlers before the pid file exists, so a stop during startup
  // (e.g. `systemctl restart` right after `enable --now`) still cleans it up.
  let wipeWatch: ReturnType<typeof setInterval> | undefined;
  const stop = async (signal: string, revoked?: { account: string; device: string; verified: boolean }) => {
    if (stopping) return;
    stopping = true;
    clearInterval(wipeWatch);
    clearInterval(timer);
    await activation.stop();
    const signingOut = wipePending(paths);
    const drain = signingOut || revoked ? bosund?.stop(true, !!revoked).then(
      () => true,
      () => { logLine("stop failed"); return false; },
    ) : undefined;
    await Promise.all([
      localPairing?.stop(),
      accountAttachment?.close(signingOut).catch(() => logLine("attached account shutdown failed")),
      localRelayListener?.stop(),
      localRelay?.stop(),
      localNativeHistoryConsent?.stop(),
      localProjectAdd?.stop(),
    ]);
    await editor?.stop(true);
    logLine(`bosund stopping (${signal})`);
    // Regular shutdown allows a brief uplink flush. Sign-out has already closed the relay.
    const drained = signingOut || revoked ? (await drain) !== false : true;
    if (!signingOut && !revoked) await bosund?.stop().catch(() => logLine("stop failed"));
    inventoryService?.close();
    agyState?.close();
    closeManagedAcpStates(managedAcpStates);
    store.close();
    await removeOwnPidFile(paths, nonce);
    if (revoked?.verified && drained) {
      const release = slotLock(paths, "operator");
      if (release) {
        try {
          if (!wipePending(paths)) persistWipe(paths, { account: revoked.account, device: revoked.device });
          resumeWipe(paths);
        } catch { logLine("enrollment cleanup pending"); }
        finally { release(); }
      }
    }
    stopWatchdog();
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop("SIGTERM"));
  process.on("SIGINT", () => void stop("SIGINT"));

  const loginShell = withLoginShellPath(env);
  await writePidFile(paths, nonce);
  try {
    editor = serveEditor(paths.home, machine.device, env, process.platform, config.device.id,
      (cwd, launch) => bosund ? bosund.openWorkspaceEditor(cwd, launch) : launch(false));
  } catch {
    logLine("local editor service unavailable");
  }
  if (env.BOSUN_DISABLE_LOCAL_RELAY !== "1" && (process.platform === "darwin" || process.platform === "linux")) {
    try {
      const channel = staging ? "staging" : "production";
      const socketDir = env.BOSUN_LOCAL_SOCKET_DIR || (
        staging
          ? (process.platform === "darwin"
            ? channelLocations(userHome(env), "staging").runDir
            : join(env.XDG_RUNTIME_DIR ?? paths.home, "bosun-staging"))
          : localPairDirectory(env, true)
      );
      accountAttachment = new LocalAccountAttachment({
        home: paths.home,
        db: store.log.db,
        settings(url) {
          if (staging) {
            const expected = stagingRelayEndpoints(env.BOSUN_ACCOUNT_URL || env.BOSUN_RELAY_URL, env.BOSUN_LIVE_RELAY_URL);
            if (url !== expected.account.href) throw new ProtocolError("wrong_account", "account relay does not match staging");
            return { url, ...(expected.live && { liveRelayUrl: expected.live }) };
          }
          const expected = env.BOSUN_ACCOUNT_URL || env.BOSUN_RELAY_URL || config.relay;
          if (expected && url !== localUpgradeRelay(expected)) {
            throw new ProtocolError("wrong_account", "account relay does not match the local service endpoint");
          }
          return pairedSettings(url);
        },
        async start({ paths: accountPaths, store: accountStore, identity, relay, onRevoked }) {
          const nativeEnv = await loginShell;
          const projects = new FileProjectRegistry(projectsPath(accountPaths), { env, log: logLine });
          const started = createCore(accountPaths, accountStore, identity, projects, relay, nativeEnv, {
            terminalSupported: true,
            onEnrollmentRevoked: onRevoked,
          });
          try { await started.core.start(); }
          catch (error) {
            try { await started.core.stop(true); } finally { started.inventory?.close(); }
            throw error;
          }
          return {
            async stop(signingOut, revoked) {
              try { await started.core.stop(signingOut, revoked); }
              finally { started.inventory?.close(); }
            },
          };
        },
        onError: () => logLine("attached account operation failed"),
      });
      localRelay = new LocalRelayBroker({
        home: paths.home,
        daemon: machine,
        daemonInstanceId,
        generation: daemonGeneration,
        ...(staging && buildCommit && Number.isSafeInteger(Number(env.BOSUN_LOCAL_BUILD_NUMBER)) && Number(env.BOSUN_LOCAL_BUILD_NUMBER) > 0 && {
          build: Number(env.BOSUN_LOCAL_BUILD_NUMBER), commit: buildCommit,
        }),
        log: logLine,
        isPaired: () => pinnedAccount(store.log.db) !== null || pairedRelay(store.log.db) !== null,
        reserveBootstrap: () => slotLock(paths, "pairing"),
        verifyPeer: createLocalPeerVerifier({
          channel,
          allowUnsignedDev: env.BOSUN_ALLOW_UNSIGNED_LOCAL_PEER === "1",
        }),
        onShutdownRequest: () => void stop("local_shutdown"),
        onUpgradeAccount: (request, signal) => accountAttachment!.upgrade(request, signal),
        onIdentityCommitted: ({ account: committedAccount, localMode }) => {
          if (localMode && !pinnedAccount(store.log.db)) {
            pinAccount(store.log.db, committedAccount);
            store.log.db.query("INSERT OR REPLACE INTO identity_state (k, v) VALUES ('local_mode', '1')").run();
          }
          void activation.identityCommitted();
        },
      });
      localRelayListener = await localRelay.listenUnixSocket(socketDir);
    } catch {
      logLine("local relay socket unavailable");
    }
  }
  if (!pinnedAccount(store.log.db) && (!staging || managed)) {
    try {
      const pairing = await startLocalPairing(managed ? paths.home : localPairDirectory(env, true), {
        joiner: machineJoiner(store.log, machine, config.machineName, process.platform),
        isPaired: () => pinnedAccount(store.log.db) !== null,
        reserve: () => slotLock(paths, "pairing"),
        onError: () => logLine("local pairing did not complete"),
        ...(managed && { expected: { account: managed.account, relay: managed.relay } }),
      });
      if (stopping || (pinnedAccount(store.log.db) && !pairedRelay(store.log.db))) await pairing.stop();
      else localPairing = pairing;
    } catch {
      logLine("local pairing socket unavailable");
    }
  }
  const stats = store.log.stats();
  logLine(
    `bosund ${VERSION} started pid=${process.pid} device=${machine.device} account=${account ?? "none"} threads=${stats.threads} records=${stats.records} relay=${relay ? "on" : "off"}`,
  );
  const reportInventoryError = (error: unknown) => logLine(`local inventory refresh failed code=${inventoryFailureCode(error)}`);
  const nativeEnv = await loginShell;
  // Shared by every Antigravity CLI process, the inventory and the writer gate, so a quarantine reaches all at once.
  const runtimeCache = join(paths.home, "runtime-cache");
  agyState = openAgyState({ cacheDirectory: runtimeCache, log: logLine, questions: config.agyQuestions });
  managedAcpStates = openManagedAcpStates({ cacheDirectory: runtimeCache, log: logLine });
  const startLocalInventory = () => {
    if (timer || stopping) return;
    timer = setInterval(() => void refreshInventory(paths, nativeEnv).catch(reportInventoryError), INVENTORY_INTERVAL_MS);
    void refreshInventory(paths, nativeEnv).catch(reportInventoryError);
  };
  if (!relay) startLocalInventory();

  function createCore(
    scopePaths: BosunPaths,
    scopeStore: DaemonStore,
    identity: MachineIdentity,
    projects: FileProjectRegistry,
    activeRelay: RelaySettings | null,
    nativeEnv: Env,
    options: Pick<BosundOptions, "blobFetch" | "developmentPorts" | "nativeHistoryEnv" | "nativeHistoryEnabled" |
      "onRelayReady" | "onEnrollmentRevoked"> & { terminalSupported: boolean },
  ) {
    const { terminalSupported, developmentPorts = false, ...coreOptions } = options;
    const sameHost = activeRelay?.url === LOCAL_RELAY_URL && !!activeRelay.openSocket;
    let inventory: InventoryService | undefined;
    if (activeRelay) {
      try {
        inventory = new InventoryService({
          paths: inventoryPaths(scopePaths.home), env,
          probe: { nativeEnv, ...(agyState && { agy: agyState }), ...(managedAcpStates && { managedAcp: managedAcpStates }) },
          onPersistenceError: code => logLine(`runtime inventory cache write failed code=${code}`),
          onCodexCatalogProblem: (code, cached) => logLine(`Codex model catalog unavailable code=${code} cached=${cached}`),
        });
      } catch (error) {
        if (sameHost) throw error;
        logLine(`runtime inventory initialization failed code=${inventoryFailureCode(error)}`);
      }
    }
    const githubToken = join(scopePaths.home, "github-token");
    try {
      const core = new Bosund({
        ...coreOptions, home: scopePaths.home, store: scopeStore, identity, developmentPorts,
        ...(config.taskApprovalCap && { taskApprovalCap: config.taskApprovalCap }),
        ...(config.nativeProfiles !== undefined && { nativeProfiles: config.nativeProfiles }),
        enrollmentFenced: identity.enrollmentFenced,
        ...(terminalSupported && { terminalAccess: () => {
          try {
            loadTerminalAccess(join(scopePaths.home, "terminal-access.json"));
            return readLocalTerminalPolicy(join(scopePaths.home, "terminal-policy.json"));
          } catch { return undefined; }
        } }),
        openAdapter: runtimeAdapterFactory({
          discover: only => discoverRuntimes({ nativeEnv, only }),
          codex: { developmentPorts, env: runtimeEnv(nativeEnv) },
          claude: { developmentPorts, env: nativeEnv }, dsh: { developmentPorts, log: logLine },
          ...(agyState && { agy: { state: agyState, env: nativeEnv, log: logLine } }),
          ...(managedAcpStates && {
            managedAcp: Object.fromEntries(Object.entries(managedAcpStates).map(([id, state]) => [id, { state, env: nativeEnv, log: logLine }])),
          }),
          opencode: { env: nativeEnv, log: logLine },
          pi: { env: nativeEnv, log: logLine },
        }), projects,
        mcpRegistrations: () => readMcpRegistrations(join(scopePaths.home, "mcp-registrations.json")),
        relay: activeRelay, log: logLine,
        taskOrchestration: config,
        ...(inventory && { discovery: {
          // Verified rows can be published to paired clients while a slower CLI is still probing.
          // Reading external history is a separate capability restricted to the local client.
          name: config.machineName, inventory, publishInitialRuntimes: true, allowUsageImport: sameHost,
          sshHost: env.BOSUN_SSH_HOST || hostname(), homeDirectory: userHome(env),
        } }),
        ...(inventory && { runtimeUpdates: {
          env: nativeEnv, daemonEnv: env,
          localOff: config.runtimeUpdateChecks !== undefined && config.runtimeUpdateChecks !== true,
          ...(agyState && { quarantine: (version: string) => agyState!.quarantine.state(version) }),
        } }),
        github: {
          env,
          ...(env.BOSUN_GH_EXECUTABLE && { executable: env.BOSUN_GH_EXECUTABLE }),
          token: () => {
            try {
              return readFileSync(githubToken, "utf8").trim();
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              return undefined;
            }
          },
        },
      });
      return { core, inventory };
    } catch (error) {
      inventory?.close();
      throw error;
    }
  }

  async function activate() {
    if (stopping) return true;
    const paired = pairedRelay(store.log.db);
    let pinned = pinnedAccount(store.log.db);
    const localAccount = !paired ? localRelay?.activeAccount() ?? null : null;
    if (!pinned && localAccount) {
      pinAccount(store.log.db, localAccount);
      store.log.db.query("INSERT OR REPLACE INTO identity_state (k, v) VALUES ('local_mode', '1')").run();
      pinned = localAccount;
    }
    if (!pinned) return false;
    if (fixedStaging && !paired) throw new Error("Linux staging requires a staging pairing");
    const localOnly = !paired && !relay && !!localRelay && localRelay.activeAccount() === pinned;
    if ((paired || localOnly) && localPairing) {
      await localPairing.stop();
      localPairing = undefined;
      if (stopping) return true;
    }
    const identity = new MachineIdentity(machine, pinned, store.log.db);
    const activeRelay: RelaySettings | null = paired
      ? pairedSettings(paired)
      : localOnly
        ? { url: LOCAL_RELAY_URL, openSocket: () => localRelay!.openInProcessWebSocket(LOCAL_RELAY_URL) }
        : relay;
    const consent = paired ? new NativeHistoryConsent(store, { account: pinned, device: machine.device },
      env.BOSUN_IMPORT_NATIVE_HISTORY === "1") : undefined;
    const developmentPorts = !!paired && env.BOSUN_DEV_PORTS === "1" &&
      (process.platform === "linux" || process.platform === "darwin");
    const projects = new FileProjectRegistry(projectsPath(paths), { env, log: logLine });
    const terminalSupported = (!!paired || localOnly) && (process.platform === "darwin" || process.platform === "linux");
    const created = createCore(paths, store, identity, projects, activeRelay, nativeEnv, {
      developmentPorts, terminalSupported,
      ...(localOnly && localRelay && { blobFetch: localRelay.blobs.createBlobFetch() }),
      ...(consent && { nativeHistoryEnv: env, nativeHistoryEnabled: consent.enabled }),
      onRelayReady: startLocalInventory,
      onEnrollmentRevoked: verified => {
        const scope = { account: identity.account, device: machine.device };
        try {
          if (verified) {
            const release = slotLock(paths, "operator");
            if (release) {
              try { if (!wipePending(paths)) persistWipe(paths, scope); }
              finally { release(); }
            }
          } else identity.fenceEnrollment();
        } catch { logLine("enrollment fence persistence failed"); }
        void stop("enrollment revoked", { ...scope, verified });
      },
    });
    try { await created.core.start(); }
    catch (error) {
      try { await created.core.stop(true); }
      finally { created.inventory?.close(); }
      throw error;
    }
    bosund = created.core;
    inventoryService = created.inventory;
    if (paired && !staging && !stopping && !identity.enrollmentFenced) {
      try {
        const socket = await serveTerminalAccess(localPairDirectory(env, true), paths, store.log.db, identity,
          projects, () => logLine("local terminal access request rejected"));
        if (stopping) await socket.stop();
        else localPairing = socket;
      } catch {
        logLine("local terminal access socket unavailable");
      }
    }
    if (terminalSupported && !stopping && !identity.enrollmentFenced) {
      try {
        const dir = staging ? paths.home : localPairDirectory(env, true);
        const socket = await serveLocalProjectAdd(dir, paths, store.log.db, identity,
          projects, () => bosund?.projectsChanged());
        if (stopping) await socket.stop();
        else localProjectAdd = socket;
      } catch (error) {
        logLine(`local project registration socket unavailable code=${startupFailureCode(error)}`);
      }
    }
    if (consent && !staging && !stopping && !identity.enrollmentFenced) {
      try {
        const socket = await serveNativeHistoryConsent(localPairDirectory(env, true), paths, consent,
          enabled => bosund?.setNativeHistoryConsent(enabled), () => logLine("local native history request rejected"));
        if (stopping) await socket.stop();
        else localNativeHistoryConsent = socket;
      } catch {
        logLine("local native history consent socket unavailable");
      }
    }
    if (!stopping && account && localRelay?.isLocalMode() && !savedRelay) accountAttachment?.resumeAfterRestart();
    return true;
  }

  // Only now are the login-shell environment, runtime state and inventory callbacks usable.
  await activation.start();
  if (!stopping) {
    wipeWatch = setInterval(() => {
      if (wipePending(paths)) void stop("local sign-out");
    }, 250);
    wipeWatch.unref();
  }
  if (managed && !stopping && localPairing && !bosund) markStagingAppReady(paths, nonce, machine.device);
  ready();
  return new Promise<never>(() => {});
}
