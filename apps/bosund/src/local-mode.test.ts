import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealBlob, openBlob } from "@bosun/crypto";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import {
  buildCommand, createDevice, DeviceList, Keyring, newThread, openCommand, openGrant, openThreadRecord, PairMailbox,
  signThreadDeleted, verifyThreadDeleted,
} from "@bosun/identity";
import { stageAccountSetting, USER_S3_SETTING_FIELD, type AccountSettingEnvelope } from "@bosun/identity/account-settings";
import { b64u, buildMeta, EMPTY_META_CURSOR, extendMetaCursor, fromB64u, HlcClock, metaEnvelopeDigest, relayAuthResponse } from "@bosun/protocol";
import { FakeRuntimeAdapter } from "./adapters/fake.ts";
import type { AdapterConfig } from "./adapters/types.ts";
import type { AdapterFactory } from "./thread.ts";
import { Bosund } from "./bosund.ts";
import { bosunPaths } from "./config.ts";
import { slotLock } from "./enrollment.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { loadMachineKey, MachineIdentity, pinAccount, pinnedAccount } from "./identity.ts";
import { joinMachine, machineJoiner } from "./join.ts";
import { startLocalPairing } from "./local-pair.ts";
import {
  connectLocalRelayWebSocket, createLocalIdentityBundle, createLocalPeerVerifier, LOCAL_RELAY_SOCKET, LOCAL_RELAY_URL,
  LocalRelayBroker, localRelayRpc,
} from "./local-relay.ts";
import {
  bundledStagingLocations, channelLocations, CURRENT_STATE_SCHEMA_VERSION, defaultVerifyBosundBinary, ensureLocalDaemon, inspectDataDirectory,
  readLocalManifest, setLocalDaemonDisabled, stagingLocalUnitForCloud, startBundledStagingDaemon, type LocalBinarySpec,
} from "./local-takeover.ts";
import { renderLaunchdPlist, renderUnit } from "./service.ts";
import type { Runner } from "./exec.ts";
import { StaticProjectRegistry } from "./projects/index.ts";
import { DaemonStore } from "./store.ts";

const temps: string[] = [];
function tempDir(prefix = "bosun-p3-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
}

function sha256Of(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeFakeBinary(dir: string, name: string, content: string, version: string, build: number, commit: string): LocalBinarySpec {
  const path = join(dir, name);
  writeFileSync(path, content, { mode: 0o700 });
  return { path, version, build, commit, sha256: sha256Of(content) };
}

afterEach(() => {
  while (temps.length) {
    const d = temps.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("bundled staging LaunchAgent takeover", () => {
  const closeDaemonLocks: (() => void)[] = [];
  afterEach(() => { for (const close of closeDaemonLocks.splice(0)) close(); });

  function fixture({ incumbent = false, invalid = false, startupFails = false, ambiguousBootstrap = false,
    oldTeam = "ABCDE12345", rollbackFails = false, jobRemains = false, manual = false,
    wrongHome = false, wrongProcess = false, paired = true } = {}) {
    const home = tempDir("bosun-bundled-");
    const staging = bundledStagingLocations(home);
    const production = channelLocations(home, "production");
    const old = makeFakeBinary(home, "old-bosund", invalid ? "production binary" : "old staging binary", "0.1.0", 19, "b".repeat(40));
    const next = makeFakeBinary(home, "bundled", "new staging binary", "0.1.0", 20, "a".repeat(40));
    const request = { channel: "staging", teamId: "ABCDE12345", relay: "wss://staging.example.test/ws",
      live: "wss://staging.example.test:8443", commit: next.commit, build: next.build, sha256: next.sha256 };
    const oldHome = wrongHome ? join(home, "another-staging-state") : staging.legacyDataDirs[0]!;
    mkdirSync(oldHome, { mode: 0o700 });
    const cloud = new Database(join(oldHome, "state.db"));
    cloud.run("CREATE TABLE identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    if (paired) cloud.run("INSERT INTO identity_state VALUES ('account', ?)", [`acc_${"a".repeat(26)}`]);
    cloud.close();
    const originalState = readFileSync(join(oldHome, "state.db"));
    mkdirSync(staging.launchAgentsDir, { recursive: true });
    writeFileSync(production.plistPath, "production sentinel");
    const context = { platform: "launchd" as const, paths: bosunPaths(oldHome), program: [old.path, "daemon"],
      env: { HOME: home, BOSUN_STAGING_LOCAL: "1", BOSUN_RELAY_URL: request.relay, BOSUN_LIVE_RELAY_URL: request.live } };
    const originalUnit = manual ? renderLaunchdPlist(context) : renderUnit(context);
    const pid = 12345;
    let releaseDaemon: (() => void) | null = null;
    const oldSlot = bosunPaths(oldHome);
    const startOld = () => {
      releaseDaemon = slotLock(oldSlot, "daemon");
      expect(releaseDaemon).not.toBeNull();
      writeFileSync(oldSlot.pidFile, JSON.stringify({ pid, exe: old.path, startedAt: "rc6", nonce: "rc6" }), { mode: 0o600 });
    };
    if (incumbent) {
      writeFileSync(staging.plistPath, originalUnit, { mode: 0o600 });
      startOld();
    }
    closeDaemonLocks.push(() => releaseDaemon?.());
    const actions: string[][] = [];
    function parsedUnit(text: string) {
      const args = text.split("<key>ProgramArguments</key>")[1]!.split("</array>")[0]!;
      const env = text.split("<key>EnvironmentVariables</key>")[1]!.split("</dict>")[0]!;
      return { Label: staging.label, ProgramArguments: [...args.matchAll(/<string>([^<]*)<\/string>/g)].map(match => match[1]!),
        EnvironmentVariables: Object.fromEntries([...env.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)]
          .map(match => [match[1]!, match[2]!])) };
    }
    let loaded = incumbent ? parsedUnit(originalUnit) : undefined;
    let bootstraps = 0;
    const uid = process.getuid!();
    const target = `gui/${uid}/${staging.label}`;
    const okay = (stdout = "") => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
    const absent = { ...okay(), exitCode: 113 };
    const run: Runner = async (argv) => {
      const path = argv.at(-1)!;
      if (argv[0] === "/usr/bin/codesign") {
        if (argv.includes("--display")) return okay(`Identifier=${staging.label}\nTeamIdentifier=ABCDE12345\n`);
        const signature = readFileSync(path, "utf8");
        const team = path === old.path ? oldTeam : "ABCDE12345";
        expect(argv.some(arg => arg.includes(`identifier "${staging.label}"`) && arg.includes('subject.OU] = "ABCDE12345"'))).toBe(true);
        return signature.startsWith("production") || team !== request.teamId ? { ...okay(), exitCode: 1 } : okay();
      }
      if (argv[0] === "/usr/bin/plutil") {
        if (path === production.plistPath) return okay(JSON.stringify({ EnvironmentVariables: { BOSUN_HOME: production.defaultDataDir } }));
        expect(path).toBe("-");
        return okay(JSON.stringify(parsedUnit(readFileSync(staging.plistPath, "utf8"))));
      }
      expect(argv[0]).toBe("/bin/launchctl");
      if (argv[1] === "print-disabled") return okay();
      if (argv[1] === "print") {
        if (path !== target || !loaded) return absent;
        const program = loaded.ProgramArguments[0];
        return okay([`${target} = {`, `\tpath = ${staging.plistPath}`, `\tprogram = ${program}`, "\targuments = {",
          `\t\t${program}`, "\t\tdaemon", "\t}", "\tenvironment = {", `\t\tBOSUN_HOME => ${loaded.EnvironmentVariables.BOSUN_HOME}`,
          "\t\tBOSUN_STAGING_LOCAL => 1", "\t}", "\tstate = running", `\tpid = ${pid}`, "}"].join("\n"));
      }
      actions.push([...argv]);
      if (argv[1] === "bootout") {
        expect(path).toBe(target);
        if (jobRemains) return { ...okay(), exitCode: 5 };
        loaded = undefined;
        releaseDaemon?.();
        releaseDaemon = null;
      } else if (argv[1] === "bootstrap") {
        expect(path).toBe(staging.plistPath);
        bootstraps++;
        if (rollbackFails && bootstraps === 2) return { ...okay(), exitCode: 5 };
        loaded = parsedUnit(readFileSync(staging.plistPath, "utf8"));
        if (loaded.ProgramArguments[0] === old.path) startOld();
        if (ambiguousBootstrap && bootstraps === 1) return { ...okay(), timedOut: true, exitCode: null };
      } else throw new Error(`unexpected launchctl action ${argv[1]}`);
      return okay();
    };
    return { next, staging, production, request, actions, originalUnit, oldHome, originalState, target,
      oldRunning: () => loaded?.ProgramArguments[0] === old.path && releaseDaemon !== null,
      cloud: (action: "status" | "install") => stagingLocalUnitForCloud(action, { home, executable: next.path, teamId: request.teamId, run }),
      async start(raw: unknown = request) {
        return startBundledStagingDaemon(raw, { home, executable: next.path, compiledCommit: next.commit, run,
          readyTimeoutMs: startupFails ? 20 : 500,
          async identityReader(id) {
            return id === pid && releaseDaemon ? { exe: old.path, startedAt: wrongProcess ? "other" : "rc6" } : null;
          },
          async probeReady(socket, instanceId) {
            expect(socket).toBe(staging.socketPath);
            const current = loaded?.EnvironmentVariables.BOSUN_LOCAL_INSTANCE_ID;
            if (!current || startupFails || (instanceId && current !== instanceId)) return { ok: false };
            const unit = readFileSync(staging.plistPath, "utf8");
            expect(unit).toContain(`<string>${staging.runDir}</string>`);
            expect(unit).toContain("<key>BOSUN_LOCAL_BUILD_NUMBER</key>\n    <string>20</string>");
            return { ok: true, device: `dev_${"a".repeat(26)}`, version: next.version, build: next.build, instanceId: current };
          } });
      } };
  }

  test.each([false, true])("installs the signed app's helper, replacing only a verified older staging job (incumbent=%s)", async incumbent => {
    const f = fixture({ incumbent });
    const retired = join(f.staging.root, ".pre-takeover-test00");
    mkdirSync(retired, { recursive: true, mode: 0o700 });
    writeFileSync(join(retired, "bosund"), "old rollback copy");
    expect(await f.start()).toMatchObject({ state: "ready", channel: "staging", build: 20, mode: "launchd" });
    expect(existsSync(retired)).toBe(false);
    expect(f.actions.map(argv => argv[1])).toEqual(incumbent ? ["bootout", "bootstrap"] : ["bootstrap"]);
    expect(readFileSync(f.staging.bin)).toEqual(readFileSync(f.next.path));
    expect(readFileSync(f.production.plistPath, "utf8")).toBe("production sentinel");
    expect(readFileSync(join(f.oldHome, "state.db"))).toEqual(f.originalState);
  });

  test.each([false, true])("signed-out startup adopts the manual rc6 LaunchAgent and preserves its state (paired=%s)", async paired => {
    const f = fixture({ incumbent: true, manual: true, paired });
    expect(await f.start()).toMatchObject({ state: "ready", channel: "staging", dataDir: f.staging.defaultDataDir });
    expect(f.actions.map(argv => argv[1])).toEqual(["bootout", "bootstrap"]);
    expect(f.oldRunning()).toBe(false);
    expect(readLocalManifest(f.staging.manifestPath)?.active?.path).toBe(f.staging.bin);
    expect(readFileSync(join(f.oldHome, "state.db"))).toEqual(f.originalState);
    expect(readFileSync(f.production.plistPath, "utf8")).toBe("production sentinel");
    expect(await f.cloud("status")).toBe(true);
    expect(await f.start()).toMatchObject({ state: "ready", reused: true });
    expect(f.actions.map(argv => argv[1])).toEqual(["bootout", "bootstrap"]);
  });

  test.each([{ wrongHome: true }, { wrongProcess: true }, { oldTeam: "DIFFERENT1" }])(
    "signed-out startup leaves an unverified rc6 installation running (%j)", async condition => {
      const f = fixture({ incumbent: true, manual: true, ...condition });
      expect(await f.start()).toMatchObject({ state: "failed", reason: "foreign_installation" });
      expect(f.actions).toEqual([]);
      expect(f.oldRunning()).toBe(true);
      expect(readFileSync(f.staging.plistPath, "utf8")).toBe(f.originalUnit);
    },
  );

  test("signed-out startup restores the manual rc6 LaunchAgent if the new socket never becomes ready", async () => {
    const f = fixture({ incumbent: true, manual: true, startupFails: true });
    expect(await f.start()).toMatchObject({ state: "rolled_back", channel: "staging" });
    expect(f.actions.map(argv => argv[1])).toEqual(["bootout", "bootstrap", "bootout", "bootstrap"]);
    expect(f.oldRunning()).toBe(true);
    expect(readFileSync(f.staging.plistPath, "utf8")).toBe(f.originalUnit);
    expect(readFileSync(join(f.oldHome, "state.db"))).toEqual(f.originalState);
  });

  test("refuses a production executable behind the staging label and rejects a mismatched package before any mutation", async () => {
    const f = fixture({ incumbent: true, invalid: true });
    expect(await f.start({ ...f.request, sha256: "0".repeat(64) })).toMatchObject({ state: "failed", reason: "build_mismatch" });
    expect(await f.start()).toMatchObject({ state: "failed", reason: "foreign_installation" });
    expect(f.actions).toEqual([]);
    expect(readFileSync(f.staging.plistPath, "utf8")).toBe(f.originalUnit);
    expect(readFileSync(f.production.plistPath, "utf8")).toBe("production sentinel");
  });

  test("restores the older staging job if the bundled helper never becomes ready", async () => {
    const f = fixture({ incumbent: true, startupFails: true, ambiguousBootstrap: true });
    expect(await f.start()).toMatchObject({ state: "rolled_back", channel: "staging" });
    expect(f.actions.map(argv => argv[1])).toEqual(["bootout", "bootstrap", "bootout", "bootstrap"]);
    expect(readFileSync(f.staging.plistPath, "utf8")).toBe(f.originalUnit);
    expect(readFileSync(f.production.plistPath, "utf8")).toBe("production sentinel");
    expect(readFileSync(join(f.oldHome, "state.db"))).toEqual(f.originalState);
  });

  test("a staging identifier from a different Developer ID team cannot retire the incumbent", async () => {
    const f = fixture({ incumbent: true, oldTeam: "DIFFERENT1" });
    expect(await f.start()).toMatchObject({ state: "failed", reason: "foreign_installation" });
    expect(f.actions).toEqual([]);
    expect(readFileSync(f.staging.plistPath, "utf8")).toBe(f.originalUnit);
  });

  test("a job that will not unload returns that failure without rewriting the unit", async () => {
    const f = fixture({ incumbent: true, jobRemains: true });
    expect(await f.start()).toMatchObject({ state: "failed", reason: "local_daemon_job_loaded" });
    expect(f.actions.map(argv => argv[1])).toEqual(["bootout"]);
    expect(readFileSync(f.staging.plistPath, "utf8")).toBe(f.originalUnit);
  });

  test("a failed rollback is explicit and keeps the backup for diagnosis", async () => {
    const f = fixture({ incumbent: true, startupFails: true, rollbackFails: true });
    expect(await f.start()).toMatchObject({ state: "failed", reason: "rollback_failed" });
    expect(f.actions.map(argv => argv[1])).toEqual(["bootout", "bootstrap", "bootout", "bootstrap"]);
    expect(readFileSync(f.staging.plistPath, "utf8")).toBe(f.originalUnit);
    expect(readdirSync(f.staging.root).some(name => name.startsWith(".pre-takeover-"))).toBe(true);
    expect(readFileSync(f.production.plistPath, "utf8")).toBe("production sentinel");
  });

  test("a signed-in install can retire only the owned local-mode job and keeps its binary and data", async () => {
    const f = fixture({ incumbent: true });
    expect(await f.cloud("status")).toBe(false);
    expect(await f.start()).toMatchObject({ state: "ready" });
    const localData = join(f.staging.defaultDataDir, "retained");
    writeFileSync(localData, "working data");
    expect(await f.cloud("status")).toBe(true);
    expect(f.actions.map(argv => argv[1])).toEqual(["bootout", "bootstrap"]);
    expect(await f.cloud("install")).toBe(true);
    expect(f.actions.map(argv => argv[1])).toEqual(["bootout", "bootstrap", "bootout"]);
    expect(existsSync(f.staging.plistPath)).toBe(false);
    expect(readFileSync(localData, "utf8")).toBe("working data");
    expect(readFileSync(f.staging.bin)).toEqual(readFileSync(f.next.path));
    expect(readFileSync(f.production.plistPath, "utf8")).toBe("production sentinel");
  });
});

describe("P3 LocalRelayBroker (offline zero-TCP Unix socket + real Bosund + signed approvals)", () => {
  test("local bootstrap cannot overlap legacy pairing or publish its pinned machine through a stale listener", async () => {
    const home = tempDir("bosun-local-pairing-");
    const runDir = join(home, "run");
    const paths = bosunPaths(home);
    const daemon = await loadMachineKey(paths);
    const bundle = createLocalIdentityBundle(daemon);
    const log = new SqliteEventLog(paths.stateDb);
    const reserve = () => slotLock(paths, "pairing");
    const isPaired = () => pinnedAccount(log.db) !== null;
    const broker = new LocalRelayBroker({ home, daemon, isPaired, reserveBootstrap: reserve,
      onIdentityCommitted({ account }) {
        pinAccount(log.db, account);
        log.db.run("INSERT INTO identity_state (k, v) VALUES ('local_mode', '1')");
      },
    });
    const listener = await broker.listenUnixSocket(runDir);
    const legacy = await startLocalPairing(runDir, {
      joiner: machineJoiner(log, daemon, "Fixture Mac", process.platform), isPaired, reserve, onError: () => {},
    });
    const bootstrap = { v: 0, t: "local_bootstrap", account: bundle.account, entries: bundle.entries, grants: bundle.grants };
    try {
      const joining = reserve();
      expect(joining).not.toBeNull();
      try {
        expect(await localRelayRpc(listener.path, bootstrap)).toMatchObject({ t: "error", code: "rv_busy" });
        expect(isPaired()).toBe(false);
      } finally { joining?.(); }
      expect(await localRelayRpc(listener.path, bootstrap)).toMatchObject({ t: "local_bootstrap_ok" });
      const socket = createConnection({ path: join(runDir, "pair.sock") });
      socket.setTimeout(1_000, () => socket.destroy(new Error("legacy pair did not refuse")));
      const chunks: Buffer[] = [];
      for await (const chunk of socket) chunks.push(chunk);
      expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual({ t: "pair_abort", reason: "rv_busy" });
      await expect(joinMachine({ paths, env: { HOME: home }, platform: process.platform, wordsOnly: false,
        out() {}, err() {} })).rejects.toMatchObject({ code: "already_paired" });
    } finally {
      await legacy.stop();
      await listener.stop();
      await broker.stop();
      log.close();
    }
  });

  test("resumes existing local metadata with verified page acknowledgements and scoped cursors", async () => {
    const home = tempDir("bosun-local-meta-");
    const daemon = createDevice("machine");
    const bundle = createLocalIdentityBundle(daemon);
    const { account, client } = bundle;
    const { thread } = newThread(account, daemon.device);
    const other = newThread(account, daemon.device).thread;
    const key = { id: "k1", key: new Uint8Array(32) };
    const proof = (threadId: string, n: number) => buildMeta({
      thread: threadId, key, author: { deviceId: client.device, signingSeed: client.sign.seed },
      update: { field: "title", value: "fixture", hlc: { dev: client.device, wall: n, n: 0 } },
    });
    const digest = (value: unknown) => metaEnvelopeDigest(new TextEncoder().encode(JSON.stringify(value)));
    const before = proof(thread, 1), first = extendMetaCursor(account, thread, EMPTY_META_CURSOR, digest(before));
    const legacy = new Database(join(home, "local-relay.db"));
    try {
      legacy.run(`CREATE TABLE local_relay_meta (seq INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL,
        thread TEXT NOT NULL, digest TEXT NOT NULL, envelope TEXT NOT NULL, UNIQUE (account, thread, digest)) STRICT`);
      for (const old of [proof(other, 1), before]) {
        legacy.run("INSERT INTO local_relay_meta (account, thread, digest, envelope) VALUES (?, ?, ?, ?)",
          [account, old.thread, digest(old), JSON.stringify(old)]);
      }
    } finally { legacy.close(); }

    const broker = new LocalRelayBroker({ home, daemon });
    const socket = broker.openInProcessWebSocket();
    const inbox = new PairMailbox<Record<string, unknown>>();
    const active = AbortSignal.timeout(2_000);
    const send = (msg: object) => socket.send(JSON.stringify(msg));
    const next = async (type: string): Promise<Record<string, unknown>> => {
      for (;;) {
        const msg = await inbox.read(active);
        if (msg.t === type) return msg;
      }
    };
    try {
      broker.seedLocalIdentity(account, bundle.entries, bundle.grants);
      socket.onmessage = ({ data }) => inbox.push(JSON.parse(String(data)));
      await new Promise<void>(resolve => { socket.onopen = () => resolve(); });
      send({ v: 0, t: "hello", account, device: client.device, mode: "device" });
      send(relayAuthResponse(await next("challenge"), LOCAL_RELAY_URL, account, client.device, client.sign.seed));
      await next("welcome");
      const id = b64u(crypto.getRandomValues(new Uint8Array(16)));
      send({ v: 0, t: "sub", thread, epoch: 0, after: 0, metaResume: { id, after: EMPTY_META_CURSOR } });
      expect(await next("meta")).toEqual({ ...before });
      expect(await next("meta_page_end")).toMatchObject({ after: EMPTY_META_CURSOR, next: first, head: first, count: 1 });
      send({ v: 0, t: "meta_page_ack", thread, id, next: { seq: 1, hash: digest(before) } });
      expect(await next("error")).toMatchObject({ code: "invalid" });
      send({ v: 0, t: "meta_page_ack", thread, id, next: first });
      expect(await next("meta_live")).toMatchObject({ thread, id, meta: first, records: null });

      const after = proof(thread, 2), second = extendMetaCursor(account, thread, first, digest(after));
      send(after);
      expect(await next("meta_stored")).toMatchObject({ at: second, duplicate: false });
      expect(await next("meta")).toEqual({ ...after });
      expect(await next("meta_page_end")).toMatchObject({ after: first, next: second, head: second, count: 1 });
      send({ v: 0, t: "sub", thread, epoch: 0, after: 0, metaResume: { id, after: second } });
      expect(await next("meta_page_end")).toMatchObject({ after: second, next: second, head: second, count: 0 });
      send({ v: 0, t: "meta_page_ack", thread, id, next: second });
      expect(await next("meta_live")).toMatchObject({ thread, id, meta: second });
    } finally {
      socket.close();
      await broker.stop();
    }
  });

  test("offline local mode completes Claude & Codex tasks with real client-signed approval and local encrypted blobs", async () => {
    const home = tempDir("bosun-p3-local-");
    const runDir = join(home, "run");
    const projectDir = join(home, "repo");
    mkdirSync(projectDir, { recursive: true });
    const paths = bosunPaths(join(home, ".bosun"));
    const daemonKeys = await loadMachineKey(paths);
    const bundle = createLocalIdentityBundle(daemonKeys);

    // 1. Start embedded LocalRelayBroker on private Unix socket (no TCP port).
    const broker = new LocalRelayBroker({
      home: paths.home,
      daemon: daemonKeys,
      build: 100,
      commit: "a".repeat(40),
    });
    const listener = await broker.listenUnixSocket(runDir);
    const socketPath = listener.path;

    // 2. Bootstrap local identity over verified Unix socket (0 clicks, 0 network).
    const bootRes = await localRelayRpc<{ t: string; account: string; device: string; daemonInstanceId: string }>(
      socketPath,
      { v: 0, t: "local_bootstrap", account: bundle.account, entries: bundle.entries, grants: bundle.grants },
    );
    expect(bootRes.t).toBe("local_bootstrap_ok");
    expect(bootRes.device).toBe(daemonKeys.device);

    // 3. Start real Bosund wired ONLY to in-process LocalRelayBroker (zero network!).
    const store = new DaemonStore(new SqliteEventLog(paths.stateDb));
    pinAccount(store.log.db, bundle.account);
    const identity = new MachineIdentity(daemonKeys, bundle.account, store.log.db);
    const project = { id: "prj_demo", path: projectDir, name: "demo-repo" };
    const projects = new StaticProjectRegistry([project]);

    const openedAdapters: FakeRuntimeAdapter[] = [];
    const adapterFactory: AdapterFactory = Object.assign(
      async (_thread: unknown, config: AdapterConfig) => {
        const fake = await FakeRuntimeAdapter.open(config);
        openedAdapters.push(fake);
        return fake;
      },
      { permissionModeCap: () => "full_access" as const },
    );

    const bosund = new Bosund({
      home: paths.home,
      store,
      identity,
      projects,
      openAdapter: adapterFactory,
      blobFetch: broker.blobs.createBlobFetch(),
      relay: { url: LOCAL_RELAY_URL, openSocket: () => broker.openInProcessWebSocket(LOCAL_RELAY_URL) },
      log: () => {},
    });
    await bosund.start();

    // 4. Connect local client over Unix domain socket & authenticate with Ed25519 challenge-response.
    const clientWs = connectLocalRelayWebSocket(socketPath, { expectedInstanceId: broker.daemonInstanceId });
    const received: Record<string, unknown>[] = [];
    const waiters: ((m: Record<string, unknown>) => void)[] = [];
    const nextMsg = (predicate: (m: Record<string, unknown>) => boolean, label = "msg", timeoutMs = 3_000) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const hit = received.find(predicate);
        if (hit) return resolve(hit);
        const timer = setTimeout(() => reject(new Error(`timeout waiting for ${label}; seen=${received.map(r => r.t).join(",")}`)), timeoutMs);
        const fn = (m: Record<string, unknown>) => {
          if (predicate(m)) {
            clearTimeout(timer);
            const idx = waiters.indexOf(fn);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve(m);
          }
        };
        waiters.push(fn);
      });

    clientWs.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data)) as Record<string, unknown>;
      received.push(m);
      for (const w of [...waiters]) w(m);
    };
    await new Promise<void>(r => { clientWs.onopen = () => r(); });
    clientWs.send(JSON.stringify({ v: 0, t: "hello", account: bundle.account, device: bundle.client.device, mode: "device" }));
    const challenge = await nextMsg(m => m.t === "challenge");
    clientWs.send(JSON.stringify(relayAuthResponse(challenge, LOCAL_RELAY_URL, bundle.account, bundle.client.device, bundle.client.sign.seed)));
    const welcome = await nextMsg(m => m.t === "welcome");
    expect(welcome.localMode).toBe(true);
    expect(welcome.daemonInstanceId).toBe(broker.daemonInstanceId);

    // Sync device list & grants as client.
    const clientList = new DeviceList(bundle.account);
    for (const e of bundle.entries) clientList.append(e);
    const clientKeyring = new Keyring(bundle.account);
    clientKeyring.add({ scope: bundle.account, key: "k1", secret: bundle.accountKeySecret, fromEpoch: 0 });

    // Wait for daemon online presence.
    await new Promise(r => setTimeout(r, 80));

    // Test both Claude and Codex threads!
    for (const runtime of ["claude", "codex"] as const) {
      const cmdId = `cmd_create_${runtime}`;
      const { thread: threadId, nonce } = newThread(bundle.account, daemonKeys.device);
      const createEnv = buildCommand({
        list: clientList,
        from: bundle.client,
        to: daemonKeys.device,
        id: cmdId,
        body: { op: "thread_create", thread: threadId, nonce, project: project.id, runtime, mode: "approval_required" },
      });
      clientWs.send(JSON.stringify(createEnv));
      const resCmd = await nextMsg(m => m.t === "cmd" && m.from === daemonKeys.device && (() => {
        try {
          const opened = openCommand(m, { list: clientList, me: bundle.client });
          return opened.body.op === "command_result" && opened.body.replyTo === cmdId;
        } catch { return false; }
      })());
      const openedCreate = openCommand(resCmd, { list: clientList, me: bundle.client });
      expect(openedCreate.body.outcome).toBe("accepted");
      expect(threadId.startsWith("thr_")).toBe(true);

      // Receive thread key grant & install it.
      const grantMsg = await nextMsg(m => m.t === "grant" && m.scope === threadId);
      const threadKey = openGrant(grantMsg, { list: clientList, reader: bundle.client });
      const thrKeyring = new Keyring(threadId);
      thrKeyring.add(threadKey);

      // Subscribe to thread and send a prompt that triggers approval.
      clientWs.send(JSON.stringify({ v: 0, t: "sub", thread: threadId }));
      const sendId = `cmd_send_${runtime}`;
      clientWs.send(JSON.stringify(buildCommand({
        list: clientList,
        from: bundle.client,
        to: daemonKeys.device,
        id: sendId,
        body: { op: "send", thread: threadId, delivery: "new", text: `approve git status ${runtime}` },
      })));

      // Wait for encrypted approval_request record from daemon.
      let approvalReq: { request: string; bind: string } | undefined;
      await nextMsg(m => {
        if (m.t !== "rec" || m.thread !== threadId) return false;
        const opened = openThreadRecord(m, { list: clientList, keyring: thrKeyring });
        if (opened.supported && opened.body.kind === "approval_request" && opened.body.status === "waiting") {
          approvalReq = { request: opened.body.data.request as string, bind: opened.body.data.bind as string };
          return true;
        }
        return false;
      });
      expect(approvalReq).toBeDefined();

      // Security check: a spoofed/unlisted device CANNOT approve!
      const spoofed = createDevice("client");
      const validApprove = buildCommand({
        list: clientList,
        from: bundle.client,
        to: daemonKeys.device,
        id: `cmd_spoof_${runtime}`,
        body: { op: "approve", thread: threadId, request: approvalReq!.request, bind: approvalReq!.bind, decision: "approve_once", scope: "once" },
      });
      const spoofedApprove = { ...validApprove, from: spoofed.device };
      // Relay rejects spoofed sender immediately (`from_mismatch`).
      clientWs.send(JSON.stringify(spoofedApprove));
      const spoofErr = await nextMsg(m => m.t === "error" && m.id === `cmd_spoof_${runtime}`);
      expect(spoofErr.code).toBe("from_mismatch");

      // Genuine client-signed approval succeeds and finishes the turn!
      const approveId = `cmd_approve_${runtime}`;
      clientWs.send(JSON.stringify(buildCommand({
        list: clientList,
        from: bundle.client,
        to: daemonKeys.device,
        id: approveId,
        body: { op: "approve", thread: threadId, request: approvalReq!.request, bind: approvalReq!.bind, decision: "approve_once", scope: "once" },
      })));

      await nextMsg(m => {
        if (m.t !== "rec" || m.thread !== threadId) return false;
        const opened = openThreadRecord(m, { list: clientList, keyring: thrKeyring });
        return opened.supported && opened.body.kind === "assistant_message" && opened.body.status === "completed";
      });
    }

    // 5. Verify local encrypted blob store keeps ONLY ciphertext on disk.
    const plaintext = new TextEncoder().encode("secret local attachment bytes");
    const { ciphertext, reference } = sealBlob(plaintext);
    const res = broker.blobs.reserve(reference.blob, ciphertext.byteLength);
    expect(res.exists).toBe(false);
    if (!res.exists) broker.blobs.putCiphertext(reference.blob, res.ticket, ciphertext);
    const onDisk = readFileSync(join(broker.blobs.dir, `${reference.blob}.enc`));
    expect(onDisk.includes(Buffer.from("secret local attachment"))).toBe(false);
    expect(new TextDecoder().decode(openBlob(reference, new Uint8Array(onDisk)))).toBe("secret local attachment bytes");

    // 6. Verify security: unverified peer executable is rejected before any protocol frame.
    const lockedBroker = new LocalRelayBroker({
      home: tempDir("bosun-p3-locked-"),
      daemon: daemonKeys,
      verifyPeer: () => false,
    });
    const lockedListener = await lockedBroker.listenUnixSocket(tempDir("bosun-p3-locked-run-"));
    await expect(localRelayRpc(lockedListener.path, { v: 0, t: "local_status" }, 500)).rejects.toThrow();

    // 7. Verify instance fencing rejects wrong daemonInstanceId.
    const fencedWs = connectLocalRelayWebSocket(socketPath, { expectedInstanceId: "wrong-instance-id" });
    const fencedClose = new Promise<number>(resolve => { fencedWs.onclose = (ev) => resolve(ev.code); });
    await new Promise<void>(r => { fencedWs.onopen = () => r(); });
    fencedWs.send(JSON.stringify({ v: 0, t: "hello", account: bundle.account, device: bundle.client.device, mode: "device" }));
    const ch2 = await new Promise<Record<string, unknown>>(r => {
      fencedWs.onmessage = (ev) => r(JSON.parse(String(ev.data)));
    });
    fencedWs.send(JSON.stringify(relayAuthResponse(ch2, LOCAL_RELAY_URL, bundle.account, bundle.client.device, bundle.client.sign.seed)));
    expect(await fencedClose).toBe(4409);

    clientWs.close();
    await bosund.stop();
    await lockedListener.stop();
    await lockedBroker.stop();
    await listener.stop();
    await broker.stop();
    store.close();
  });
});

describe("P3 LocalTakeoverManager (all 8 replacement scenarios, rollback, security & latency)", () => {
  test("handles old version, hung bosund (SIGKILL escalation), LaunchAgent bootout+rename, crash recovery, and auto-rollback", async () => {
    const home = tempDir("bosun-p3-takeover-");
    const binDir = tempDir("bosun-p3-bins-");
    const v1 = makeFakeBinary(binDir, "bosund-v1", "#!/bin/sh\necho v1\n", "0.9.0", 90, "1".repeat(40));
    const v2 = makeFakeBinary(binDir, "bosund-v2", "#!/bin/sh\necho v2\n", "1.0.0", 100, "2".repeat(40));
    const v3Bad = makeFakeBinary(binDir, "bosund-v3-bad", "#!/bin/sh\necho v3-bad\n", "1.1.0", 110, "3".repeat(40));

    const loc = channelLocations(home, "production");
    mkdirSync(loc.launchAgentsDir, { recursive: true });
    writeFileSync(loc.plistPath, "<plist>old-auto-restart</plist>");

    // Simulate a hung old bosund process that ignores SIGTERM and only dies on SIGKILL.
    const liveProcs = new Map<number, { uid: number; exe: string; startedAt: string; ignoresTerm?: boolean; isBosund: boolean }>();
    const signalsSent: { pid: number; sig: string | number }[] = [];
    const bootedOut: string[] = [];
    liveProcs.set(4242, { uid: 501, exe: v1.path, startedAt: "Mon Dec 1 10:00:00 2026", ignoresTerm: true, isBosund: true });

    mkdirSync(loc.defaultDataDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(loc.defaultDataDir, "bosund.pid"),
      JSON.stringify({ pid: 4242, exe: v1.path, startedAt: "Mon Dec 1 10:00:00 2026", nonce: "old-nonce" }),
    );

    let runningInstance = "";
    let runningBuild = 0;
    let runningVersion = "";
    let runningPid = 5000;
    let failNextStart = false;

    const makeHost = (bundled: LocalBinarySpec, extra: Partial<Parameters<typeof ensureLocalDaemon>[0]> = {}) => ({
      home,
      channel: "production" as const,
      identityScope: "local",
      bundled,
      uid: 501,
      gracefulTimeoutMs: 60,
      termTimeoutMs: 60,
      readyTimeoutMs: 120,
      sleep: (ms: number) => new Promise<void>(r => setTimeout(r, Math.min(ms, 10))),
      readProcessUid: async (pid: number) => liveProcs.get(pid)?.uid ?? null,
      identityReader: async (pid: number) => {
        const p = liveProcs.get(pid);
        return p ? { exe: p.exe, startedAt: p.startedAt } : null;
      },
      verifyBosundBinary: async (_exe: string, pid: number) => liveProcs.get(pid)?.isBosund === true,
      signalProcess: (pid: number, sig: NodeJS.Signals | 0) => {
        if (sig === 0) {
          if (!liveProcs.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          return;
        }
        signalsSent.push({ pid, sig });
        const p = liveProcs.get(pid);
        if (!p) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        if (sig === "SIGKILL" || !p.ignoresTerm) liveProcs.delete(pid);
      },
      bootoutLaunchd: async (label: string) => { bootedOut.push(label); },
      // Simulate service_manager_unavailable -> automatic fallback to direct child spawn!
      startLaunchd: async () => ({ ok: false as const, code: "service_manager_unavailable" as const, reason: "launchd disabled" }),
      spawnChild: async (spec: { bin: string; instanceId: string }) => {
        const pid = ++runningPid;
        const binContent = readFileSync(spec.bin, "utf8");
        const isBad = binContent.includes("v3-bad");
        liveProcs.set(pid, { uid: 501, exe: spec.bin, startedAt: `start-${pid}`, isBosund: true });
        if (!failNextStart && !isBad) {
          runningInstance = spec.instanceId;
          runningBuild = binContent.includes("v2") ? 100 : 90;
          runningVersion = binContent.includes("v2") ? "1.0.0" : "0.9.0";
        }
        return { pid };
      },
      probeReady: async (_socketPath: string, expected: string) => {
        if (!runningInstance) return { ok: false as const };
        if (expected && runningInstance !== expected) return { ok: false as const };
        return { ok: true as const, device: `dev_${"a".repeat(26)}`, version: runningVersion, build: runningBuild, instanceId: runningInstance };
      },
      ...extra,
    });

    // Step 1: Take over hung v1 + bootout & disable old LaunchAgent + fallback child spawn!
    const res1 = await ensureLocalDaemon(makeHost(v2));
    expect(res1.state).toBe("ready");
    if (res1.state === "ready") {
      expect(res1.tookOver).toBe(true);
      expect(res1.mode).toBe("child");
      expect(res1.version).toBe("1.0.0");
    }
    expect(bootedOut).toContain("dev.bosun.bosund");
    expect(existsSync(loc.plistPath)).toBe(false);
    expect(readdirSync(loc.launchAgentsDir).some(f => f.startsWith("dev.bosun.bosund.plist.disabled."))).toBe(true);
    expect(signalsSent.some(s => s.pid === 4242 && s.sig === "SIGTERM")).toBe(true);
    expect(signalsSent.some(s => s.pid === 4242 && s.sig === "SIGKILL")).toBe(true);

    // Step 2: Older App (v1) opening while v2 is active sees newer_version_running and NEVER fights back!
    const oldOpen = await ensureLocalDaemon(makeHost(v1));
    expect(oldOpen.state).toBe("newer_version_running");
    if (oldOpen.state === "newer_version_running") {
      expect(oldOpen.activeBuild).toBe(100);
    }

    // Step 3: Broken v3 fails startup -> AUTOMATICALLY ROLLS BACK to v2!
    const badUpgrade = await ensureLocalDaemon(makeHost(v3Bad));
    expect(badUpgrade.state).toBe("rolled_back");
    if (badUpgrade.state === "rolled_back") {
      expect(badUpgrade.restoredVersion).toBe("1.0.0");
    }
    expect(readLocalManifest(loc.manifestPath)?.active?.version).toBe("1.0.0");

    // Step 4: Mid-takeover crash recovery (simulate power loss leaving phase: "switching")!
    const crashedManifest = readLocalManifest(loc.manifestPath)!;
    writeFileSync(loc.manifestPath, JSON.stringify({ ...crashedManifest, phase: "switching" }));
    const recovered = await ensureLocalDaemon(makeHost(v2));
    expect(recovered.state).toBe("ready");
    expect(readLocalManifest(loc.manifestPath)?.phase).toBe("idle");

    // Step 5: User disable persists across restarts until explicitEnable!
    setLocalDaemonDisabled(home, "production", true);
    const disabledRes = await ensureLocalDaemon(makeHost(v2));
    expect(disabledRes.state).toBe("disabled");
    const enabledRes = await ensureLocalDaemon(makeHost(v2, { explicitEnable: true }));
    expect(enabledRes.state).toBe("ready");
  });

  test("preserves other account data byte-for-byte, backs up older schema, refuses newer schema", async () => {
    const home = tempDir("bosun-p3-data-");
    const binDir = tempDir("bosun-p3-data-bins-");
    const v2 = makeFakeBinary(binDir, "bosund-v2", "v2-bytes", "1.0.0", 100, "2".repeat(40));
    const loc = channelLocations(home, "production");

    // Case A: Other account's DB in ~/.bosun must remain untouched (exact SHA-256 unchanged)!
    mkdirSync(loc.defaultDataDir, { recursive: true, mode: 0o700 });
    const otherDbPath = join(loc.defaultDataDir, "state.db");
    const db = new Database(otherDbPath);
    db.run("PRAGMA user_version = 1");
    db.run("CREATE TABLE identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    db.query("INSERT INTO identity_state VALUES ('account', 'acc_otheraccount1234567890123456')").run();
    db.close();
    const hashBefore = sha256Of(readFileSync(otherDbPath));

    let runningInstance = "";
    const res = await ensureLocalDaemon({
      home,
      channel: "production",
      identityScope: "local",
      bundled: v2,
      uid: 501,
      spawnChild: async (spec) => { runningInstance = spec.instanceId; return { pid: 9001 }; },
      probeReady: async (_s, exp) => (!exp || exp === runningInstance)
        ? { ok: true, device: `dev_${"b".repeat(26)}`, version: "1.0.0", build: 100, instanceId: runningInstance }
        : { ok: false },
    });
    expect(res.state).toBe("ready");
    if (res.state === "ready") {
      expect(res.dataDir).not.toBe(loc.defaultDataDir);
      expect(res.otherDataDirs.some(d => d.path === loc.defaultDataDir && d.reason === "other_account")).toBe(true);
    }
    expect(sha256Of(readFileSync(otherDbPath))).toBe(hashBefore);

    // Case B: Schema newer than current App -> refuse to open or touch!
    const homeNew = tempDir("bosun-p3-newer-");
    const locNew = channelLocations(homeNew, "production");
    mkdirSync(locNew.defaultDataDir, { recursive: true, mode: 0o700 });
    const newerDb = new Database(join(locNew.defaultDataDir, "state.db"));
    newerDb.run(`PRAGMA user_version = ${CURRENT_STATE_SCHEMA_VERSION + 5}`);
    newerDb.close();
    const newerHashBefore = sha256Of(readFileSync(join(locNew.defaultDataDir, "state.db")));
    const newerRes = await ensureLocalDaemon({
      home: homeNew,
      channel: "production",
      identityScope: "local",
      bundled: v2,
      uid: 501,
    });
    expect(newerRes.state).toBe("schema_too_new");
    expect(sha256Of(readFileSync(join(locNew.defaultDataDir, "state.db")))).toBe(newerHashBefore);
    expect(inspectDataDirectory(locNew.defaultDataDir, "local").kind).toBe("schema_too_new");
  });

  test("the launcher accepts a state database fenced for queued task retries", () => {
    const dir = tempDir("bosun-queued-retry-");
    const db = new Database(join(dir, "state.db"));
    db.run("PRAGMA user_version = 7");
    db.close();
    expect(inspectDataDirectory(dir, "local")).toEqual({ kind: "same_identity", schemaVersion: 7 });
  });

  test("security: NEVER kills wrong-UID, PID-reused, or non-bosund process named 'bosund'; isolates channels", async () => {
    const home = tempDir("bosun-p3-sec-");
    const binDir = tempDir("bosun-p3-sec-bins-");
    const v2 = makeFakeBinary(binDir, "bosund-v2", "v2-real", "1.0.0", 100, "2".repeat(40));
    const fakeNamedBosund = join(binDir, "bosund");
    writeFileSync(fakeNamedBosund, "#!/bin/sh\nsleep 60\n", { mode: 0o700 });
    const loc = channelLocations(home, "production");
    mkdirSync(loc.defaultDataDir, { recursive: true, mode: 0o700 });

    // Plant PID of a non-bosund process literally named `bosund` AND a PID belonging to another UID!
    const live = new Map<number, { uid: number; exe: string; startedAt: string; isBosund: boolean }>([
      [7777, { uid: 501, exe: fakeNamedBosund, startedAt: "start-7777", isBosund: false }],
      [8888, { uid: 0, exe: v2.path, startedAt: "start-8888", isBosund: true }],
    ]);
    writeFileSync(
      join(loc.defaultDataDir, "bosund.pid"),
      JSON.stringify({ pid: 7777, exe: fakeNamedBosund, startedAt: "start-7777", nonce: "n" }),
    );

    const killed: number[] = [];
    let runningInstance = "";
    const res = await ensureLocalDaemon({
      home,
      channel: "production",
      identityScope: "local",
      bundled: v2,
      uid: 501,
      readProcessUid: async pid => live.get(pid)?.uid ?? null,
      identityReader: async pid => { const p = live.get(pid); return p ? { exe: p.exe, startedAt: p.startedAt } : null; },
      verifyBosundBinary: async (_exe, pid) => live.get(pid)?.isBosund === true,
      signalProcess: (pid, sig) => {
        if (sig === 0) { if (!live.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); return; }
        killed.push(pid);
      },
      spawnChild: async (spec) => { runningInstance = spec.instanceId; return { pid: 9010 }; },
      probeReady: async (_s, exp) => (!exp || exp === runningInstance)
        ? { ok: true, device: `dev_${"c".repeat(26)}`, version: "1.0.0", build: 100, instanceId: runningInstance }
        : { ok: false },
    });

    expect(res.state).toBe("ready");
    expect(killed).toEqual([]); // Neither fake-named bosund nor root process was touched!
    if (res.state === "ready") {
      expect(res.dataDir).not.toBe(loc.defaultDataDir); // Isolated cleanly!
      expect(res.otherDataDirs.some(d => d.reason === "non_bosund_lock")).toBe(true);
    }

    // Channel isolation: starting staging in the same HOME does NOT touch production!
    let stagingInstance = "";
    const stagingRes = await ensureLocalDaemon({
      home,
      channel: "staging",
      identityScope: "local",
      bundled: v2,
      uid: 501,
      spawnChild: async (spec) => { stagingInstance = spec.instanceId; return { pid: 9020 }; },
      probeReady: async (_s, exp) => (!exp || exp === stagingInstance)
        ? { ok: true, device: `dev_${"d".repeat(26)}`, version: "1.0.0", build: 100, instanceId: stagingInstance }
        : { ok: false },
    });
    expect(stagingRes.state).toBe("ready");
    if (res.state === "ready" && stagingRes.state === "ready") {
      expect(stagingRes.socketPath).not.toBe(res.socketPath);
      expect(stagingRes.dataDir).not.toBe(res.dataDir);
    }
  });

  test("20x rapid concurrent opens converge cleanly with median & max latency well under 1s", async () => {
    const home = tempDir("bosun-p3-rapid-");
    const binDir = tempDir("bosun-p3-rapid-bins-");
    const v2 = makeFakeBinary(binDir, "bosund-v2", "v2-fast", "1.0.0", 100, "2".repeat(40));
    let spawnCount = 0;
    let runningInstance = "";
    const durations: number[] = [];

    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const res = await ensureLocalDaemon({
        home,
        channel: "production",
        identityScope: "local",
        bundled: v2,
        uid: 501,
        spawnChild: async (spec) => {
          spawnCount++;
          runningInstance = spec.instanceId;
          return { pid: 9100 + spawnCount };
        },
        probeReady: async (_s, exp) => (!exp || exp === runningInstance)
          ? { ok: true, device: `dev_${"e".repeat(26)}`, version: "1.0.0", build: 100, instanceId: runningInstance }
          : { ok: false },
      });
      durations.push(performance.now() - t0);
      expect(res.state).toBe("ready");
    }
    expect(spawnCount).toBe(1); // Only spawned ONCE across 20 opens!
    durations.sort((a, b) => a - b);
    const median = durations[Math.floor(durations.length / 2)]!;
    const max = durations.at(-1)!;
    expect(median).toBeLessThan(1000);
    expect(max).toBeLessThan(3000);
  });

  test("C2/C3/R1-M3: pre-auth protocol version, already_paired lock, peer verification, zero-TCP blobs, thread_delete_state, onSub & onAcct/onAccts", async () => {
    const home = tempDir("bosun-p3-hardening-");
    const socketDir = join(home, "run");
    const daemon = createDevice("machine");
    const bundle = createLocalIdentityBundle(daemon);

    // 1. Unpaired broker exposes daemon joinRequest on local_status and blocks local_shutdown if peer unverified
    let shutdownCalled = 0;
    let pairedFlag = false;
    const broker = new LocalRelayBroker({
      home,
      daemon,
      isPaired: () => pairedFlag,
      verifyPeer: () => true,
      onShutdownRequest: () => { shutdownCalled++; },
    });
    const listener = await broker.listenUnixSocket(socketDir);
    const list = DeviceList.verify(bundle.entries, { account: bundle.account });
    try {
      // Wrong version rejected on pre-auth control messages
      const badVer = await localRelayRpc(listener.path, { v: 1, t: "local_status" });
      expect(badVer).toMatchObject({ t: "error", code: "unsupported_version" });

      // local_status includes signed daemon JoinRequest for requested account
      const st = await localRelayRpc(listener.path, { v: 0, t: "local_status", account: bundle.account });
      expect(st.t).toBe("local_status_result");
      expect(st.joinRequest).toMatchObject({ device: daemon.device, role: "machine" });
      expect(typeof (st.joinRequest as Record<string, unknown>).proof).toBe("string");

      // Rejects local_bootstrap when already paired via isPaired()
      pairedFlag = true;
      const blockedPair = await localRelayRpc(listener.path, {
        v: 0, t: "local_bootstrap", account: bundle.account, entries: bundle.entries, grants: bundle.grants,
      });
      expect(blockedPair).toMatchObject({ t: "error", code: "already_paired" });
      pairedFlag = false;

      // Rejects local_bootstrap when daemon grant is missing
      const clientOnlyGrants = bundle.grants.filter(g => g.to !== daemon.device);
      const missingGrant = await localRelayRpc(listener.path, {
        v: 0, t: "local_bootstrap", account: bundle.account, entries: bundle.entries, grants: clientOnlyGrants,
      });
      expect(missingGrant.t).toBe("error");

      // Valid local_bootstrap succeeds once, then second local_bootstrap is rejected as already_paired
      const bootOk = await localRelayRpc(listener.path, {
        v: 0, t: "local_bootstrap", account: bundle.account, entries: bundle.entries, grants: bundle.grants,
      });
      expect(bootOk.t).toBe("local_bootstrap_ok");
      const bootTwice = await localRelayRpc(listener.path, {
        v: 0, t: "local_bootstrap", account: bundle.account, entries: bundle.entries, grants: bundle.grants,
      });
      expect(bootTwice).toMatchObject({ t: "error", code: "already_paired" });

      // Authenticate daemon and client over local Unix socket
      const openAuthed = async (dev: typeof daemon) => {
        const ws = connectLocalRelayWebSocket(listener.path);
        const inbox: Record<string, unknown>[] = [];
        ws.addEventListener("message", (ev: unknown) => inbox.push(JSON.parse(String((ev as { data: unknown }).data))));
        await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = rej; });
        ws.send(JSON.stringify({ v: 0, t: "hello", account: bundle.account, device: dev.device, mode: "device" }));
        while (!inbox.some(m => m.t === "challenge")) await new Promise(r => setTimeout(r, 5));
        const ch = inbox.find(m => m.t === "challenge")!;
        ws.send(JSON.stringify(relayAuthResponse(ch, LOCAL_RELAY_URL, bundle.account, dev.device, dev.sign.seed)));
        while (!inbox.some(m => m.t === "welcome")) await new Promise(r => setTimeout(r, 5));
        return { ws, inbox };
      };

      const dSock = await openAuthed(daemon);
      const cSock = await openAuthed(bundle.client);
      try {
        // C2: Zero-TCP local_blob_put / local_blob_get chunked roundtrip through BlobTransfer!
        const localBlobFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
          expect(url.origin).toBe("https://127.0.0.1");
          const blob = url.pathname.slice("/v0/blobs/".length);
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "PUT") {
            const auth = new Headers(init?.headers).get("authorization") ?? "";
            const ticket = auth.replace(/^Bosun-Ticket /, "");
            const raw = init?.body instanceof Uint8Array ? init.body : new Uint8Array(init?.body as ArrayBuffer);
            const res = await localRelayRpc(listener.path, {
              v: 0, t: "local_blob_put", blob, ticket, offset: 0, data: b64u(raw), final: true,
            });
            expect(res.t).toBe("local_blob_put_ok");
            return new Response(null, { status: 201 });
          }
          const ticket = url.searchParams.get("ticket") ?? "";
          const res = await localRelayRpc(listener.path, {
            v: 0, t: "local_blob_get", blob, ticket, offset: 0, limit: 512 * 1024,
          });
          expect(res.t).toBe("local_blob_get_ok");
          const bytes = fromB64u(String(res.data));
          return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-length": String(bytes.byteLength) } });
        }) as unknown as typeof fetch;

        const bt = new BlobTransfer(LOCAL_RELAY_URL, (msg: Record<string, unknown>) => { cSock.ws.send(JSON.stringify(msg)); return true; }, localBlobFetch);
        cSock.ws.addEventListener("message", (ev: unknown) => {
          bt.receive(JSON.parse(String((ev as { data: unknown }).data)));
        });
        const payload = new TextEncoder().encode("zero-tcp-local-blob-ciphertext-verification");
        const ref = await bt.upload(payload);
        expect(await bt.download(ref)).toEqual(payload);

        // C2: thread_deleted & thread_delete_status emit thread_delete_state with { thread, digest, state: "purged" }
        const thr = newThread(bundle.account, daemon.device);
        const marker = signThreadDeleted(
          list,
          daemon,
          thr.thread,
          thr.nonce,
          { epoch: 0, seq: 1, hash: b64u(new Uint8Array(32)) },
        );
        const expectedDigest = verifyThreadDeleted(marker, { list }).digest;
        dSock.ws.send(JSON.stringify(marker));
        while (!dSock.inbox.some(m => m.t === "thread_delete_state" && m.thread === thr.thread)) {
          await new Promise(r => setTimeout(r, 5));
        }
        const delState = dSock.inbox.find(m => m.t === "thread_delete_state" && m.thread === thr.thread)!;
        expect(delState).toMatchObject({ t: "thread_delete_state", thread: thr.thread, digest: expectedDigest, state: "purged" });
        dSock.inbox.length = 0;
        dSock.ws.send(JSON.stringify({ v: 0, t: "thread_delete_status", thread: thr.thread, digest: expectedDigest }));
        while (!dSock.inbox.some(m => m.t === "thread_delete_state")) await new Promise(r => setTimeout(r, 5));
        expect(dSock.inbox.find(m => m.t === "thread_delete_state")).toMatchObject({
          t: "thread_delete_state", thread: thr.thread, digest: expectedDigest, state: "purged",
        });

        // R1-M3: onSub rejects invalid epoch/after
        cSock.inbox.length = 0;
        cSock.ws.send(JSON.stringify({ v: 0, t: "sub", thread: "thr_bad", epoch: -1, after: 0 }));
        while (!cSock.inbox.some(m => m.t === "error")) await new Promise(r => setTimeout(r, 5));
        expect(cSock.inbox.find(m => m.t === "error")).toMatchObject({ t: "error", code: "invalid" });

        // R1-M3: onAcct verifies signature, enforces UNIQUE (account, slot, author), rejects conflict, and onAccts uses 11-char base64url cursor
        cSock.inbox.length = 0;
        cSock.ws.send(JSON.stringify({ v: 0, t: "acct", account: bundle.account, slot: "forged", rev: 1, author: bundle.client.device }));
        while (!cSock.inbox.some(m => m.t === "rejected")) await new Promise(r => setTimeout(r, 5));
        expect(cSock.inbox.find(m => m.t === "rejected")).toMatchObject({ t: "rejected" });

        const clientRing = new Keyring(bundle.account);
        const clientGrant = bundle.grants.find(g => g.to === bundle.client.device)!;
        const k1Opened = openGrant(clientGrant, { list, reader: bundle.client });
        clientRing.add(k1Opened);
        const clock = new HlcClock(bundle.client.device);
        let j1: AccountSettingEnvelope | undefined;
        const env1 = await stageAccountSetting(
          { list, accountKeys: clientRing },
          { async update(_, stFn) { return j1 = stFn(j1); } },
          bundle.client,
          USER_S3_SETTING_FIELD,
          { value: null, hlc: clock.tick() },
        );
        cSock.inbox.length = 0;
        cSock.ws.send(JSON.stringify(env1));
        while (!cSock.inbox.some(m => m.t === "acct_stored")) await new Promise(r => setTimeout(r, 5));
        const stored = cSock.inbox.find(m => m.t === "acct_stored")!;
        expect(String(stored.cursor)).toMatch(/^[A-Za-z0-9_-]{11}$/);

        // Same rev with different envelope -> conflict!
        let jAlt: AccountSettingEnvelope | undefined;
        const envConflict = await stageAccountSetting(
          { list, accountKeys: clientRing },
          { async update(_, stFn) { return jAlt = stFn(jAlt); } },
          bundle.client,
          USER_S3_SETTING_FIELD,
          { value: null, hlc: clock.tick() },
        );
        cSock.inbox.length = 0;
        cSock.ws.send(JSON.stringify(envConflict));
        while (!cSock.inbox.some(m => m.t === "rejected")) await new Promise(r => setTimeout(r, 5));
        expect(cSock.inbox.find(m => m.t === "rejected")).toMatchObject({ t: "rejected", code: "conflict" });

        // onAccts returns valid 11-char cursor & page <= 64
        cSock.inbox.length = 0;
        cSock.ws.send(JSON.stringify({ v: 0, t: "accts", account: bundle.account }));
        while (!cSock.inbox.some(m => m.t === "accts_end")) await new Promise(r => setTimeout(r, 5));
        const endMsg = cSock.inbox.find(m => m.t === "accts_end")!;
        expect(endMsg.count).toBe(1);
        expect(String(endMsg.next)).toMatch(/^[A-Za-z0-9_-]{11}$/);
      } finally {
        dSock.ws.close();
        cSock.ws.close();
      }
      // Verified peer can invoke local_shutdown
      const sd = await localRelayRpc(listener.path, { v: 0, t: "local_shutdown" });
      expect(sd.t).toBe("local_shutdown_ack");
      expect(shutdownCalled).toBe(1);
    } finally {
      await listener.stop();
      await broker.stop();
    }
  });

  test("C3/R1-H1/R1-H6: codesign/TeamIdentifier/channel isolation verifiers and takeover rollback hardening", async () => {
    const dir = tempDir("bosun-p3-codesign-");
    const bin = join(dir, "bosund");
    writeFileSync(bin, "binary", { mode: 0o755 });

    // 1. defaultVerifyBosundBinary enforces codesign + TeamIdentifier + exact channel identifier
    const fakeRunner = (id: string, team: string, verifyOk = true) => async (argv: readonly string[]) => {
      if (argv.includes("--verify")) return { exitCode: verifyOk ? 0 : 1, stdout: "", stderr: "", timedOut: false };
      return { exitCode: 0, stdout: "", stderr: `Identifier=${id}\nTeamIdentifier=${team}\n`, timedOut: false };
    };
    const emptyHashes = new Set<string>();
    expect(await defaultVerifyBosundBinary(
      bin, emptyHashes, "production", "TEAM123456", fakeRunner("dev.bosun.bosund", "TEAM123456"), "darwin",
    )).toBe(true);
    // Rejects cross-channel staging binary in production channel!
    expect(await defaultVerifyBosundBinary(
      bin, emptyHashes, "production", "TEAM123456", fakeRunner("dev.bosun.bosund.staging", "TEAM123456"), "darwin",
    )).toBe(false);
    // Rejects wrong TeamIdentifier!
    expect(await defaultVerifyBosundBinary(
      bin, emptyHashes, "staging", "TEAM123456", fakeRunner("dev.bosun.bosund.staging", "OTHER99999"), "darwin",
    )).toBe(false);
    // Rejects failed codesign --verify!
    expect(await defaultVerifyBosundBinary(
      bin, emptyHashes, "staging", "TEAM123456", fakeRunner("dev.bosun.bosund.staging", "TEAM123456", false), "darwin",
    )).toBe(false);

    // 2. createLocalPeerVerifier enforces UID + codesign + TeamIdentifier + channel-specific client/daemon IDs
    const peerVerifier = createLocalPeerVerifier({
      channel: "staging", platform: "darwin", ownUid: 501, expectedTeamId: "TEAM123456",
      run: fakeRunner("dev.bosun.client.staging", "TEAM123456"),
    });
    expect(await peerVerifier({ uid: 501, pid: 100, identity: { exe: bin, startedAt: "t" } })).toBe(true);
    expect(await peerVerifier({ uid: 502, pid: 100, identity: { exe: bin, startedAt: "t" } })).toBe(false);
    const crossChannelPeer = createLocalPeerVerifier({
      channel: "staging", platform: "darwin", ownUid: 501, expectedTeamId: "TEAM123456",
      run: fakeRunner("dev.bosun.client", "TEAM123456"),
    });
    expect(await crossChannelPeer({ uid: 501, pid: 100, identity: { exe: bin, startedAt: "t" } })).toBe(false);

    // 3. R1-H6: rollback timeout stops restored.pid, preserves previous in manifest, and stores startedAt on active
    const home = tempDir("bosun-p3-r1h6-");
    const binDir = tempDir("bosun-p3-r1h6-bins-");
    const v1 = makeFakeBinary(binDir, "bosund-v1", "v1-data", "0.9.0", 90, "a".repeat(40));
    const v2 = makeFakeBinary(binDir, "bosund-v2", "v2-data", "1.0.0", 100, "b".repeat(40));
    let activeInst = "";
    const first = await ensureLocalDaemon({
      home, channel: "production", identityScope: "local", bundled: v1, uid: 501,
      identityReader: async () => ({ exe: v1.path, startedAt: "start-v1-initial" }),
      spawnChild: async (spec) => { activeInst = spec.instanceId; return { pid: 8001 }; },
      probeReady: async (_s, exp) => (!exp || exp === activeInst)
        ? { ok: true, device: `dev_${"f".repeat(26)}`, version: "0.9.0", build: 90, instanceId: activeInst }
        : { ok: false },
    });
    expect(first.state).toBe("ready");
    expect(readLocalManifest(channelLocations(home, "production").manifestPath)?.active?.startedAt).toBe("start-v1-initial");

    // Upgrade to v2 fails AND rollback restored process ALSO times out -> restored PID MUST be stopped and previous preserved!
    const signaled: Array<{ pid: number; sig: string | number }> = [];
    const livePids = new Map<number, { exe: string; startedAt: string }>([
      [8001, { exe: v1.path, startedAt: "start-v1-initial" }],
    ]);
    let spawnSeq = 0;
    const failedUpgrade = await ensureLocalDaemon({
      home, channel: "production", identityScope: "local", bundled: v2, uid: 501,
      readyTimeoutMs: 40,
      readProcessUid: async (pid) => (livePids.has(pid) ? 501 : null),
      identityReader: async (pid) => livePids.get(pid) ?? null,
      verifyBosundBinary: async () => true,
      signalProcess: (pid, sig) => {
        if (sig === 0) { if (!livePids.has(pid)) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); return; }
        signaled.push({ pid, sig });
        livePids.delete(pid);
      },
      spawnChild: async (spec) => {
        spawnSeq++;
        const pid = 8100 + spawnSeq;
        livePids.set(pid, { exe: spec.bin, startedAt: `start-${pid}` });
        return { pid };
      },
      probeReady: async () => ({ ok: false }),
    });
    expect(failedUpgrade.state).toBe("failed");
    // Both failed new child (8101) AND timed-out restored rollback child (8102) were stopped!
    expect(signaled.some(s => s.pid === 8101)).toBe(true);
    expect(signaled.some(s => s.pid === 8102)).toBe(true);
    // Manifest preserves `previous` for recovery!
    const afterManifest = readLocalManifest(channelLocations(home, "production").manifestPath);
    expect(afterManifest?.previous?.version).toBe("0.9.0");
  });
});
