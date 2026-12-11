import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"; // exclusive fixture directories and files
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bosunPaths } from "./config.ts";
import type { Runner } from "./exec.ts";
import { slotLock } from "./enrollment.ts";
import { THREAD_DELETE_SCHEMA_VERSION } from "./eventlog.ts";
import { manageStagingAppService, stagingAppLocations } from "./staging-app-service.ts";
import { renderLaunchdPlist } from "./service.ts";

const account = `acc_${"a".repeat(26)}`;
const device = `dev_${"b".repeat(26)}`;
const base = { account, relay: "wss://relay-staging.example.test/ws", live: "wss://relay-staging.example.test:8443",
  commit: "a".repeat(40), build: 14, restart: false, downgrade: false, sha256: "" };
const next = { commit: "c".repeat(40), build: 15 };
const sha = (bytes: string) => Bun.CryptoHasher.hash("sha256", bytes, "hex");

function fixture(legacy?: "signed" | "foreign" | "wrong-home" | "wrong-channel") {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-app-service-")));
  const locations = { ...stagingAppLocations(home), ...(legacy && { state: bosunPaths(join(home, ".bosun-staging")) }) };
  const bundled = join(home, "bundled");
  const plist = join(home, "Library", "LaunchAgents", "dev.bosun.bosund.staging.plist");
  const legacyHome = legacy === "wrong-home" ? join(home, "foreign") : locations.state.home;
  const stagingFlag = legacy === "wrong-channel" ? "0" : "1";
  const legacyEnvironment = { HOME: home, BOSUN_STAGING_LOCAL: stagingFlag, BOSUN_HOME: legacyHome };
  const original = legacy && renderLaunchdPlist({
    env: { ...legacyEnvironment, BOSUN_STAGING_LOCAL: "1", BOSUN_RELAY_URL: base.relay, BOSUN_LIVE_RELAY_URL: base.live },
    paths: bosunPaths(legacyHome), program: [locations.bin, "daemon"],
  });
  const mutations: string[] = [];
  const response = (exitCode: number, stdout = "") => ({ exitCode, stdout, stderr: "", timedOut: false });
  let running = false;
  let managerAvailable = true;
  let commit = base.commit;
  let disabled = false;
  let bootstrapFails: string | boolean = false;
  let legacyInstaller = false;
  let busyProcessList = false;
  let unready: string | true | undefined;
  let foreign: "program" | "home" | "user-domain" | "duplicate-home" | undefined;
  let leaveSlotOccupied: boolean | number = false;
  let livePid: number | undefined;
  let delayedRemoval = 0;
  let postBootoutPrints = 0;
  let inspectErrorAfterBootout = false;
  let exitingPid: number | undefined;
  let legacyLoaded = !!legacy;
  let releaseDaemon: (() => void) | null = null;
  if (legacy) {
    mkdirSync(join(home, "Library", "LaunchAgents"), { recursive: true });
    mkdirSync(locations.root, { mode: 0o700, recursive: true });
    writeFileSync(locations.bin, base.commit, { mode: 0o700 });
    writeFileSync(plist, original!, { mode: 0o600 });
    releaseDaemon = slotLock(locations.state, "daemon");
    expect(releaseDaemon).not.toBeNull();
    running = true;
    livePid = 101;
    writeFileSync(locations.state.pidFile, JSON.stringify({ pid: 101, nonce: "legacy", exe: locations.bin, startedAt: "fixture" }), { mode: 0o600 });
    const db = new Database(locations.state.stateDb, { create: true });
    db.run(`PRAGMA user_version = ${THREAD_DELETE_SCHEMA_VERSION}`);
    db.run("CREATE TABLE identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    db.run("INSERT INTO identity_state VALUES ('account', ?), ('pair_relay', ?)", [account, base.relay]);
    db.close();
  }
  const stop = () => {
    running = false;
    if (leaveSlotOccupied === true || leaveSlotOccupied === mutations.filter(action => action === "bootout").length) return;
    livePid = undefined;
    releaseDaemon?.();
    releaseDaemon = null;
  };
  const run: Runner = async ([exe, action, target, ...args]) => {
    if (legacy && exe === "/usr/bin/codesign") {
      expect([action, target, ...args].join(" ")).toContain('identifier "dev.bosun.bosund.staging"');
      expect([action, target, ...args].join(" ")).toContain('subject.OU] = "ABCDE12345"');
      return response(legacy === "foreign" && args.at(-1) === locations.bin ? 1 : 0);
    }
    if (legacy && exe === "/usr/bin/plutil") {
      return response(0, JSON.stringify({ Label: "dev.bosun.bosund.staging",
        ProgramArguments: [locations.bin, "daemon"], EnvironmentVariables: legacyEnvironment }));
    }
    if (exe === "/bin/ps") {
      const listing = busyProcessList ? "103 /fixture/other-process argument\n".repeat(10_000).slice(0, 256 * 1024) : "";
      return response(0, legacyInstaller ? "102 /fixture/standalone service install --staging\n" : listing);
    }
    if (exe === "/usr/bin/pgrep") {
      expect([action, target, ...args]).toEqual(["-q", "-U", String(process.getuid!()), "-f", "--",
        "(^|[[:space:]])service([[:space:]]|$)"]);
      return response(legacyInstaller ? 0 : 1);
    }
    expect(exe).toBe("/bin/launchctl");
    if (action === "print") {
      if (!managerAvailable) return response(3);
      if (target?.startsWith("user/") && foreign !== "user-domain") return response(113);
      if (postBootoutPrints && inspectErrorAfterBootout) {
        inspectErrorAfterBootout = false;
        return response(5);
      }
      const exiting = postBootoutPrints > 0;
      if (exiting) postBootoutPrints--;
      if (!running && !exiting) return response(113);
      const executable = foreign === "program" ? join(home, "other-bosund") : locations.bin;
      const stateHome = foreign === "home" ? join(home, "other-state") : legacyLoaded ? legacyHome : locations.state.home;
      const duplicate = foreign === "duplicate-home" ? `\n\t\tBOSUN_HOME => ${stateHome}` : "";
      return response(0, `${target} = {\n\tpath = ${plist}\n\tstate = ${exiting ? "SIGTERMed" : "running"}\n\tpid = ${exiting ? exitingPid : livePid}\n` +
        `\tprogram = ${executable}\n\targuments = {\n\t\t${locations.bin}\n\t\tdaemon\n\t}\n` +
        `\tenvironment = {\n\t\tBOSUN_HOME => ${stateHome}${duplicate}\n\t\tBOSUN_STAGING_LOCAL => 1\n` +
        (legacyLoaded ? "" : "\t\tBOSUN_STAGING_APP_MANAGED => 1\n") + "\t}\n}\n");
    }
    if (action === "print-disabled") return response(0, disabled ? '"dev.bosun.bosund.staging" => disabled\n' : "");
    mutations.push(action!);
    if (action === "bootout") {
      expect(postBootoutPrints).toBe(0);
      exitingPid = livePid;
      postBootoutPrints = delayedRemoval;
      stop();
    } else if (action === "bootstrap") {
      expect(postBootoutPrints).toBe(0);
      const started = readFileSync(locations.bin, "utf8");
      if (bootstrapFails === true || bootstrapFails === started) return response(5);
      releaseDaemon = slotLock(locations.state, "daemon");
      if (!releaseDaemon) return response(5);
      running = true;
      legacyLoaded = !!legacy && readFileSync(plist, "utf8") === original;
      livePid = 102;
      const nonce = crypto.randomUUID();
      writeFileSync(locations.state.pidFile, JSON.stringify({ pid: 102, nonce, exe: locations.bin, startedAt: "fixture" }), { mode: 0o600 });
      if (!legacyLoaded && unready !== true && unready !== started) writeFileSync(join(locations.state.home, "app-ready.json"), JSON.stringify({ nonce, commit: started, device }), { mode: 0o600 });
    } else throw new Error("unexpected service operation");
    return response(0);
  };
  const identity = async (pid: number) => pid === livePid ? { exe: locations.bin, startedAt: "fixture" } : null;
  return {
    home, bundled, locations, plist, mutations, run, identity, original, running: () => running,
    disable: () => { disabled = true; }, failBootstrap: (build: string | boolean = true) => { bootstrapFails = build; },
    setLegacyInstaller: (active: boolean) => { legacyInstaller = active; },
    withBusyProcessList: () => { busyProcessList = true; },
    withoutGuiDomain: () => { managerAvailable = false; },
    withoutReady: (build: string | true = true) => { unready = build; },
    withReady: () => { unready = undefined; },
    delayedBootout(prints: number, inspectionFailure = false) {
      delayedRemoval = prints;
      inspectErrorAfterBootout = inspectionFailure;
    },
    foreignJob: (kind: typeof foreign) => { foreign = kind; },
    removeManagedJob() { stop(); rmSync(plist); },
    manualDaemon() { stop(); releaseDaemon = slotLock(locations.state, "daemon"); expect(releaseDaemon).not.toBeNull(); },
    delayedRelease: (bootout?: number) => { leaveSlotOccupied = bootout ?? true; },
    releaseDraining() { leaveSlotOccupied = false; stop(); },
    interrupt(phase: "bootout" | "rename") {
      stop();
      const manifest = JSON.parse(readFileSync(locations.manifest, "utf8"));
      manifest.activation = { loaded: true, installed: true, hadBinary: true };
      writeFileSync(locations.manifest, JSON.stringify(manifest), { mode: 0o600 });
      writeFileSync(locations.bin, phase === "rename" ? next.commit : base.commit, { mode: 0o700 });
    },
    async request(action: string, options: Partial<typeof base> = {}, actualCommit?: string,
      localUnit?: (action: "status" | "install") => Promise<boolean>) {
      const input = { ...base, ...options, action };
      commit = actualCommit ?? input.commit;
      writeFileSync(bundled, commit);
      return await manageStagingAppService({ ...input, sha256: input.sha256 || sha(input.commit) }, {
        home, bundled, commit, run, wait: async () => {},
        identity, ...(legacy && { teamId: "ABCDE12345" }), ...(localUnit && { localUnit }),
      });
    },
    close() { releaseDaemon?.(); rmSync(home, { recursive: true, force: true }); },
  };
}

test("signed-in staging adopts a running rc6 LaunchAgent in the same state directory", async () => {
  const f = fixture("signed");
  try {
    const data = readFileSync(f.locations.state.stateDb);
    expect(await f.request("status", next)).toEqual({ state: "not_installed" });
    expect(f.mutations).toEqual([]);
    expect(existsSync(f.locations.manifest)).toBeFalse();
    expect(await f.request("install", { ...next, restart: true })).toEqual({ state: "ready", device, paired: true });
    expect(f.mutations).toEqual(["bootout", "bootstrap"]);
    expect(JSON.parse(readFileSync(f.locations.manifest, "utf8"))).toMatchObject({ legacy: true, current: next });
    expect(readFileSync(f.plist, "utf8")).toContain("<key>BOSUN_STAGING_APP_MANAGED</key>");
    expect(readFileSync(f.locations.state.stateDb)).toEqual(data);
    expect(existsSync(stagingAppLocations(f.home).state.home)).toBeFalse();
    expect(await f.request("status", next)).toEqual({ state: "ready", device, paired: true });
    expect(await f.request("update", { ...next, restart: true })).toEqual({ state: "ready", device, paired: true });
    expect(readFileSync(f.locations.state.stateDb)).toEqual(data);
  } finally { f.close(); }
});

test("an unpaired rc6 daemon becomes ready for enrollment in its existing slot", async () => {
  const f = fixture("signed");
  try {
    const db = new Database(f.locations.state.stateDb);
    try { db.run("DELETE FROM identity_state"); } finally { db.close(); }
    expect(await f.request("install", { ...next, restart: true })).toEqual({ state: "ready", device, paired: false });
    expect(f.mutations).toEqual(["bootout", "bootstrap"]);
    expect(existsSync(stagingAppLocations(f.home).state.home)).toBeFalse();
  } finally { f.close(); }
});

test.each(["foreign", "wrong-home", "wrong-channel"] as const)("does not adopt an rc6 LaunchAgent with %s", async kind => {
  const f = fixture(kind);
  try {
    await expect(f.request("status", next)).rejects.toMatchObject({ code: "foreign_installation" });
    await expect(f.request("install", { ...next, restart: true })).rejects.toMatchObject({ code: "foreign_installation" });
    expect(f.mutations).toEqual([]);
    expect(f.running()).toBeTrue();
    expect(readFileSync(f.plist, "utf8")).toBe(f.original!);
    expect(readFileSync(f.locations.bin, "utf8")).toBe(base.commit);
    expect(existsSync(f.locations.manifest)).toBeFalse();
  } finally { f.close(); }
});

test.each(["startup_timeout", "bootstrap_failed"])("rc6 adoption rolls back after %s", async code => {
  const f = fixture("signed");
  try {
    const data = readFileSync(f.locations.state.stateDb);
    f.delayedBootout(2);
    if (code === "startup_timeout") f.withoutReady(next.commit);
    else f.failBootstrap(next.commit);
    await expect(f.request("install", { ...next, restart: true })).rejects.toMatchObject({ code });
    expect(f.mutations).toEqual(code === "startup_timeout"
      ? ["bootout", "bootstrap", "bootout", "bootstrap"] : ["bootout", "bootstrap", "bootstrap"]);
    expect(f.running()).toBeTrue();
    expect(readFileSync(f.plist, "utf8")).toBe(f.original!);
    expect(readFileSync(f.locations.bin, "utf8")).toBe(base.commit);
    expect(readFileSync(f.locations.state.stateDb)).toEqual(data);
    expect(existsSync(f.locations.manifest)).toBeFalse();
    f.withReady();
    f.failBootstrap(false);
    expect(await f.request("install", { ...next, restart: true })).toEqual({ state: "ready", device, paired: true });
  } finally { f.close(); }
});

test("rc6 adoption waits for launchd to unregister a SIGTERMed job after bootout succeeds", async () => {
  const f = fixture("signed");
  try {
    f.delayedBootout(2);
    expect(await f.request("install", { ...next, restart: true })).toMatchObject({ state: "ready" });
    expect(f.mutations).toEqual(["bootout", "bootstrap"]);
  } finally { f.close(); }
});

test("rc6 adoption restores the old running job when the first post-bootout inspection fails", async () => {
  const f = fixture("signed");
  try {
    f.delayedBootout(2, true);
    await expect(f.request("install", { ...next, restart: true })).rejects.toMatchObject({ code: "service_manager_unavailable" });
    expect(f.mutations).toEqual(["bootout", "bootstrap"]);
    expect(f.running()).toBeTrue();
    expect(readFileSync(f.plist, "utf8")).toBe(f.original!);
    expect(readFileSync(f.locations.bin, "utf8")).toBe(base.commit);
    expect(existsSync(f.locations.manifest)).toBeFalse();
  } finally { f.close(); }
});

test("sign-in can install over the verified local-only job while preserving both data sets", async () => {
  const f = fixture();
  try {
    expect(await f.request("install")).toEqual({ state: "ready", device, paired: false });
    const db = new Database(f.locations.state.stateDb, { create: true });
    db.run("CREATE TABLE identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    db.run("INSERT INTO identity_state VALUES ('account', ?), ('pair_relay', ?)", [account, base.relay]);
    db.close();
    const pairedBytes = readFileSync(f.locations.state.stateDb);
    f.removeManagedJob();

    const localHome = join(f.locations.root, "local");
    mkdirSync(localHome, { mode: 0o700 });
    const localState = join(localHome, "state.db");
    writeFileSync(localState, "local-only history", { mode: 0o600 });
    writeFileSync(f.plist, "local-only LaunchAgent", { mode: 0o600 });
    const actions: string[] = [];
    const localUnit = async (action: "status" | "install") => {
      actions.push(action);
      if (action === "install") {
        const anotherOperator = slotLock(bosunPaths(f.locations.root), "operator");
        expect(anotherOperator).toBeNull();
        f.removeManagedJob();
      }
      return true;
    };

    expect(await f.request("status", {}, undefined, localUnit)).toEqual({ state: "not_installed" });
    await expect(f.request("install", { account: `acc_${"z".repeat(26)}` }, undefined, localUnit))
      .rejects.toMatchObject({ code: "account_mismatch" });
    expect(existsSync(f.plist)).toBeTrue();
    expect(actions).toEqual(["status"]);

    expect(await f.request("install", next, undefined, localUnit)).toEqual({ state: "ready", device, paired: true });
    expect(actions).toEqual(["status", "status", "install"]);
    expect(f.mutations).toEqual(["bootstrap", "bootstrap"]);
    expect(readFileSync(f.locations.state.stateDb)).toEqual(pairedBytes);
    expect(readFileSync(localState, "utf8")).toBe("local-only history");
  } finally { f.close(); }
});

test("installs only on request, upgrades an owned daemon automatically, and keeps same-build launches idle", async () => {
  const f = fixture();
  try {
    expect(await f.request("update")).toEqual({ state: "not_installed" });
    expect(f.mutations).toEqual([]);
    expect(await f.request("install")).toEqual({ state: "ready", device, paired: false });
    const db = new Database(f.locations.state.stateDb, { create: true });
    db.run("CREATE TABLE identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    db.run("INSERT INTO identity_state VALUES ('account', ?), ('pair_relay', ?)", [account, base.relay]);
    db.close();
    expect(await f.request("status")).toEqual({ state: "ready", device, paired: true });
    f.delayedBootout(2);
    expect(await f.request("update", next)).toEqual({ state: "ready", device, paired: true });
    expect(await Bun.file(f.locations.bin).text()).toBe(next.commit);
    expect(JSON.parse(await Bun.file(f.locations.manifest).text())).toEqual({
      account, relay: base.relay, live: base.live, current: { ...next, sha256: sha(next.commit) },
    });
    expect(await f.request("update", next)).toEqual({ state: "ready", device, paired: true });
    await expect(f.request("update")).rejects.toMatchObject({ code: "downgrade_refused" });
    expect(f.mutations).toEqual(["bootstrap", "bootout", "bootstrap"]);
    expect(await f.request("uninstall", next)).toEqual({ state: "not_installed" });
    expect(await f.request("uninstall", next)).toEqual({ state: "not_installed" });
    await expect(f.request("install")).rejects.toMatchObject({ code: "downgrade_refused" });
    expect(await Bun.file(f.locations.state.stateDb).exists()).toBeTrue();
    expect(await Bun.file(f.locations.bin).exists()).toBeFalse();
    await expect(f.request("install", { ...next, account: `acc_${"z".repeat(26)}` })).rejects.toMatchObject({ code: "account_mismatch" });
    expect(await f.request("install", next)).toEqual({ state: "ready", device, paired: true });
  } finally { f.close(); }
});

test.each(["program", "home", "user-domain", "duplicate-home"] as const)("refuses an ambiguous or foreign loaded job (%s)", async kind => {
  const f = fixture();
  try {
    await f.request("install");
    f.foreignJob(kind);
    await expect(f.request("uninstall")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(f.mutations).toEqual(["bootstrap"]);
    expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
  } finally { f.close(); }
});

test("refuses update and uninstall while an unloaded slot is owned by a manual daemon", async () => {
  const f = fixture();
  try {
    await f.request("install");
    f.manualDaemon();
    await expect(f.request("update", next)).rejects.toMatchObject({ code: "foreign_installation" });
    await expect(f.request("uninstall")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(f.mutations).toEqual(["bootstrap"]);
    expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
  } finally { f.close(); }
});

test("uninstall waits for the identified daemon to release the state slot before removing files", async () => {
  const f = fixture();
  try {
    await f.request("install");
    f.delayedRelease();
    await expect(f.request("uninstall")).rejects.toMatchObject({ code: "operation_in_progress" });
    expect(f.mutations).toEqual(["bootstrap", "bootout"]);
    expect(existsSync(f.plist)).toBeTrue();
    expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
  } finally { f.close(); }
});

test("a foreground staging profile in the legacy home is left untouched", async () => {
  const f = fixture();
  const legacy = bosunPaths(join(f.home, ".bosun-staging"));
  const release = slotLock(legacy, "daemon");
  try {
    expect(release).not.toBeNull();
    await expect(f.request("status")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(await f.request("update")).toEqual({ state: "not_installed" });
    await expect(f.request("install")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(f.mutations).toEqual([]);
    expect(existsSync(f.locations.bin)).toBeFalse();
  } finally { release?.(); f.close(); }
});

test.each(["stale", "unrecognized"])("a legacy state directory with a %s PID record stays untouched", async kind => {
  const f = fixture();
  try {
    const legacy = bosunPaths(join(f.home, ".bosun-staging"));
    slotLock(legacy, "daemon")!();
    const original = kind === "stale" ? JSON.stringify({ pid: 102, nonce: "old", exe: "/fixture/old", startedAt: "old" }) : "102\n";
    writeFileSync(legacy.pidFile, original, { mode: 0o600 });
    expect(await f.request("status")).toEqual({ state: "not_installed" });
    expect(await f.request("update")).toEqual({ state: "not_installed" });
    expect(await f.request("install")).toEqual({ state: "ready", device, paired: false });
    expect(readFileSync(legacy.pidFile, "utf8")).toBe(original);
  } finally { f.close(); }
});

test("a v13 LaunchAgent stays untouched on v14 launch and on an explicit install", async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.home, "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(f.plist, "fixture manual staging unit", { mode: 0o600 });
    await Bun.write(f.locations.bin, "fixture manual staging binary");
    await expect(f.request("status")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(await f.request("update")).toEqual({ state: "not_installed" });
    await expect(f.request("install")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(f.mutations).toEqual([]);
    expect(await Bun.file(f.locations.bin).text()).toBe("fixture manual staging binary");
    expect(readFileSync(f.plist, "utf8")).toBe("fixture manual staging unit");
  } finally { f.close(); }
});

test("status detects a live manual service when a stale managed manifest remains", async () => {
  const f = fixture();
  await f.request("install");
  f.removeManagedJob();
  const legacy = bosunPaths(join(f.home, ".bosun-staging"));
  const manual = slotLock(legacy, "daemon");
  try {
    expect(manual).not.toBeNull();
    expect(existsSync(f.locations.manifest)).toBeTrue();
    await expect(f.request("status")).rejects.toMatchObject({ code: "foreign_installation" });
    await expect(f.request("install")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(f.mutations).toEqual(["bootstrap"]);
    expect(slotLock(legacy, "daemon")).toBeNull();
  } finally { manual?.(); f.close(); }
});

test("a separate live manual daemon does not block startup or removal of the app service", async () => {
  const f = fixture();
  await f.request("install");
  const manual = slotLock(bosunPaths(join(f.home, ".bosun-staging")), "daemon");
  try {
    expect(manual).not.toBeNull();
    expect((await f.request("status")).state).toBe("ready");
    expect((await f.request("update")).state).toBe("ready");
    expect(await f.request("uninstall")).toEqual({ state: "not_installed" });
    expect(f.mutations).toEqual(["bootstrap", "bootout"]);
    expect(slotLock(bosunPaths(join(f.home, ".bosun-staging")), "daemon")).toBeNull();
  } finally { manual?.(); f.close(); }
});

test("startup reports a manual LaunchAgent installed after app uninstall without touching it", async () => {
  const f = fixture();
  try {
    await f.request("install");
    await f.request("uninstall");
    writeFileSync(f.plist, "manual staging unit", { mode: 0o600 });
    await Bun.write(f.locations.bin, "manual staging binary");
    await expect(f.request("status")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(await f.request("update")).toEqual({ state: "not_installed" });
    await expect(f.request("install")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(f.mutations).toEqual(["bootstrap", "bootout"]);
    expect(readFileSync(f.plist, "utf8")).toBe("manual staging unit");
    expect(await Bun.file(f.locations.bin).text()).toBe("manual staging binary");
  } finally { f.close(); }
});

test.each(["install", "update", "uninstall"])("retires an empty stale staging lock during %s", async action => {
  const f = fixture();
  try {
    if (action !== "install") await f.request("install");
    const stale = `${f.plist}.bosun-lock`;
    mkdirSync(join(f.home, "Library", "LaunchAgents"), { recursive: true });
    mkdirSync(stale, { mode: 0o700 });
    const operator = slotLock(bosunPaths(f.locations.root), "operator");
    try {
      await expect(f.request(action)).rejects.toMatchObject({ code: "operation_in_progress" });
      expect(existsSync(stale)).toBeTrue();
    } finally { operator?.(); }
    expect((await f.request(action)).state).toBe(action === "uninstall" ? "not_installed" : "ready");
    expect(existsSync(stale)).toBeFalse();
  } finally { f.close(); }
});

test.each(["nonempty", "symlink"])("leaves an unsafe old staging lock intact (%s)", async kind => {
  const f = fixture();
  try {
    await f.request("install");
    const stale = `${f.plist}.bosun-lock`;
    if (kind === "symlink") symlinkSync(f.locations.root, stale);
    else {
      mkdirSync(stale, { mode: 0o700 });
      writeFileSync(join(stale, "fixture"), "do not remove");
    }
    await expect(f.request("uninstall")).rejects.toMatchObject({ code: "operation_in_progress" });
    expect(existsSync(stale)).toBeTrue();
    expect(f.mutations).toEqual(["bootstrap"]);
  } finally { f.close(); }
});

test("leaves an empty old lock intact while a standalone service command could own it", async () => {
  const f = fixture();
  try {
    const stale = `${f.plist}.bosun-lock`;
    mkdirSync(stale, { recursive: true, mode: 0o700 });
    f.setLegacyInstaller(true);
    await expect(f.request("install")).rejects.toMatchObject({ code: "operation_in_progress" });
    expect(existsSync(stale)).toBeTrue();
    expect(f.mutations).toEqual([]);
    f.setLegacyInstaller(false);
    expect((await f.request("install")).state).toBe("ready");
    expect(existsSync(stale)).toBeFalse();
  } finally { f.close(); }
});

test("retires a stale lock even when an unfiltered process listing would be truncated", async () => {
  const f = fixture();
  try {
    const stale = `${f.plist}.bosun-lock`;
    mkdirSync(stale, { recursive: true, mode: 0o700 });
    f.withBusyProcessList();
    expect((await f.request("install")).state).toBe("ready");
    expect(existsSync(stale)).toBeFalse();
  } finally { f.close(); }
});

test("a replacement that fails readiness restores the last known-good binary and job", async () => {
  const f = fixture();
  try {
    await f.request("install");
    f.withoutReady(next.commit);
    await expect(f.request("update", next)).rejects.toMatchObject({ code: "startup_timeout" });
    expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
    expect(await f.request("status", next)).toEqual({ state: "ready", device, paired: false });
    expect(f.mutations).toEqual(["bootstrap", "bootout", "bootstrap", "bootout", "bootstrap"]);
  } finally { f.close(); }
});

test.each(["install", "uninstall"])("failed rollback is terminal and permits %s without another restore", async action => {
  const f = fixture();
  try {
    await f.request("install");
    f.withoutReady();
    expect(await f.request("update", { ...next, restart: true })).toEqual({ state: "broken" });
    expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
    expect(existsSync(f.plist)).toBeFalse();
    const stopped = [...f.mutations];
    expect(stopped).toEqual(["bootstrap", "bootout", "bootstrap", "bootout", "bootstrap", "bootout"]);
    expect(await f.request("status", next)).toEqual({ state: "broken" });
    expect(await f.request("update", next)).toEqual({ state: "broken" });
    expect(f.mutations).toEqual(stopped);
    f.withReady();
    const result = await f.request(action, next);
    expect(result.state).toBe(action === "install" ? "ready" : "not_installed");
    expect(f.mutations).toEqual(action === "install" ? [...stopped, "bootstrap"] : stopped);
  } finally { f.close(); }
});

test("retries a slow bootout without restarting the previous release", async () => {
  const f = fixture();
  try {
    await f.request("install");
    f.delayedRelease();
    await expect(f.request("update", { ...next, restart: true })).rejects.toMatchObject({ code: "operation_in_progress" });
    expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
    expect(f.mutations).toEqual(["bootstrap", "bootout"]);
    f.releaseDraining();
    expect(await f.request("update", { ...next, restart: true })).toEqual({ state: "ready", device, paired: false });
    expect(f.mutations).toEqual(["bootstrap", "bootout", "bootstrap"]);
    expect(await Bun.file(f.locations.bin).text()).toBe(next.commit);
  } finally { f.close(); }
});

test.each(["update", "uninstall"])("a slow exit during rollback permits %s without another bootout", async action => {
  const f = fixture();
  try {
    await f.request("install");
    f.withoutReady(next.commit);
    f.delayedRelease(2);
    await expect(f.request("update", { ...next, restart: true })).rejects.toMatchObject({ code: "operation_in_progress" });
    const stopped = ["bootstrap", "bootout", "bootstrap", "bootout"];
    expect(f.mutations).toEqual(stopped);
    f.releaseDraining();
    if (action === "update") {
      f.withReady();
      expect((await f.request(action, next)).state).toBe("ready");
      expect(f.mutations).toEqual([...stopped, "bootstrap"]);
    } else {
      expect((await f.request(action, next)).state).toBe("not_installed");
      expect(f.mutations).toEqual(stopped);
    }
  } finally { f.close(); }
});

test.each(["journal", "stopping", "bootout", "rename", "bootstrap", "restoring", "rollback", "failed rollback", "unit removal", "completion"] as const)(
  "a killed restart helper reconciles the %s checkpoint", async checkpoint => {
    const f = fixture();
    try {
      await f.request("install");
      await f.request("install", next);
      if (["bootstrap", "restoring", "rollback"].includes(checkpoint)) f.withoutReady(next.commit);
      if (["failed rollback", "unit removal"].includes(checkpoint)) f.withoutReady();
      const input = { ...base, ...next, action: "update", restart: true, sha256: sha(next.commit) };
      const fixtureCode = `
        if (${JSON.stringify(checkpoint)} === "unit removal") {
          const { mock } = await import("bun:test");
          const fs = { ...await import("node:fs") };
          mock.module("node:fs", () => ({ ...fs, writeFileSync(path, contents, options) {
            if (path.startsWith(${JSON.stringify(f.locations.manifest + ".")}) && JSON.parse(contents).broken) {
              if (fs.existsSync(${JSON.stringify(f.plist)})) throw new Error("unit removal did not happen");
              process.kill(process.pid, "SIGKILL");
            }
            fs.writeFileSync(path, contents, options);
          } }));
        }
        const { manageStagingAppService } = await import(${JSON.stringify(join(import.meta.dir, "staging-app-service.ts"))});
        const input = ${JSON.stringify(input)};
        const pending = new Map();
        let sequence = 0;
        process.on("message", ({ id, result }) => { pending.get(id)(result); pending.delete(id); });
        const ask = (kind, data) => new Promise(resolve => {
          const id = ++sequence;
          pending.set(id, resolve);
          process.send({ id, kind, data });
        });
        await manageStagingAppService(input, { home: process.argv[1], bundled: process.argv[2], commit: input.commit,
          run: argv => ask("run", argv), identity: pid => ask("identity", pid), wait: async () => {} });
        process.exit(0);
      `;
      let killed = false;
      let readinessChecks = 0;
      const child = Bun.spawn([process.execPath, "-e", fixtureCode, "--", f.home, f.bundled], {
        stdout: "ignore", stderr: "ignore", stdin: "ignore",
        async ipc(message, sender) {
          if (killed) return;
          const { id, kind, data } = message;
          const action = kind === "run" ? data[1] : undefined;
          const journal = JSON.parse(readFileSync(f.locations.manifest, "utf8"));
          const bytes = readFileSync(f.locations.bin, "utf8");
          if (checkpoint === "stopping" && action === "bootout" && journal.activation?.stopping) {
            killed = true;
            sender.kill("SIGKILL");
            return;
          }
          const result = kind === "run" ? await f.run(data, { timeoutMs: 5_000 }) : await f.identity(data);
          if (killed) return;
          if (kind === "identity" && bytes === next.commit && f.mutations.length === 3) readinessChecks++;
          const reached = checkpoint === "journal" ? action === "print" && journal.activation && f.mutations.length === 1
            : checkpoint === "bootout" ? action === "bootout"
            : checkpoint === "rename" ? action === "print" && bytes === next.commit && f.mutations.length === 2
            : checkpoint === "bootstrap" ? action === "bootstrap" && bytes === next.commit
            : checkpoint === "restoring" ? action === "print" && journal.activation?.restoring && f.mutations.length === 4
            : checkpoint === "rollback" ? action === "bootstrap" && bytes === base.commit
            : checkpoint === "failed rollback" ? action === "bootout" && f.mutations.length === 6
            : readinessChecks === 2;
          if (reached) {
            killed = true;
            sender.kill("SIGKILL");
            return;
          }
          sender.send({ id, result });
        },
      });
      try {
        await Promise.race([child.exited, Bun.sleep(2_000).then(() => { throw new Error("helper did not reach checkpoint"); })]);
        if (checkpoint === "unit removal") expect(child.signalCode).toBe("SIGKILL");
        else expect(killed).toBeTrue();
      } finally {
        if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
        await child.exited;
      }

      if (checkpoint === "failed rollback" || checkpoint === "unit removal") {
        expect(await f.request("update", next)).toEqual({ state: "broken" });
        expect(existsSync(f.plist)).toBeFalse();
        expect(f.mutations).toEqual(["bootstrap", "bootout", "bootstrap", "bootout", "bootstrap", "bootout"]);
        return;
      }
      f.withReady();
      const result = await f.request("update", next);
      expect(result.state).toBe("ready");
      expect(await Bun.file(f.locations.bin).text()).toBe(next.commit);
      expect(f.mutations).toEqual(["bootstrap", "restoring", "rollback"].includes(checkpoint)
        ? ["bootstrap", "bootout", "bootstrap", "bootout", "bootstrap", "bootout", "bootstrap"]
        : ["bootstrap", "bootout", "bootstrap"]);
    } finally { f.close(); }
  },
);

test.each(["bootout", "rename"] as const)("a retry recovers an interrupted activation after %s", async phase => {
  const f = fixture();
  try {
    await f.request("install");
    await f.request("install", next);
    f.interrupt(phase);
    expect(await f.request("update", next)).toEqual({ state: "ready", device, paired: false });
    expect(await Bun.file(f.locations.bin).text()).toBe(next.commit);
  } finally { f.close(); }
});

async function killAfterCheckpoint(child: Bun.Subprocess<"ignore", "pipe", "ignore">, checkpoint: string) {
  try {
    const stdout = child.stdout.getReader();
    const ready = await Promise.race([stdout.read(), Bun.sleep(2_000).then(() => { throw new Error("helper did not reach checkpoint"); })]);
    expect(new TextDecoder().decode(ready.value)).toContain(checkpoint);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    await child.exited;
  }
}

test("a killed staging CLI releases the unit lock and the app can install", async () => {
  const f = fixture();
  const fixtureCode = `
    import { bosunPaths } from ${JSON.stringify(join(import.meta.dir, "config.ts"))};
    import { installService } from ${JSON.stringify(join(import.meta.dir, "service.ts"))};
    const home = process.argv[1];
    await installService({ platform: "launchd", uid: process.getuid(), paths: bosunPaths(process.argv[2]),
      program: [process.argv[3], "daemon"], env: { HOME: home, BOSUN_STAGING_LOCAL: "1" },
      async run() {
        process.stdout.write("unit lock held\\n");
        await Bun.sleep(30_000);
        throw new Error("test did not interrupt the holder");
      },
    });
  `;
  const child = Bun.spawn([process.execPath, "-e", fixtureCode, "--", f.home, f.locations.state.home, f.locations.bin],
    { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  try {
    await killAfterCheckpoint(child, "unit lock held");
    expect(await f.request("install")).toEqual({ state: "ready", device, paired: false });
    expect(f.mutations).toEqual(["bootstrap"]);
  } finally { f.close(); }
});

test("a killed management helper recovers a first install interrupted after the executable rename", async () => {
  const f = fixture();
  try {
    writeFileSync(f.bundled, base.commit);
    const fixtureCode = `
      import { manageStagingAppService } from ${JSON.stringify(join(import.meta.dir, "staging-app-service.ts"))};
      const input = ${JSON.stringify({ ...base, action: "install", sha256: sha(base.commit) })};
      await manageStagingAppService(input, {
        home: process.argv[1], bundled: process.argv[2], commit: input.commit,
        async run([, action]) {
          if (action === "bootstrap") {
            process.stdout.write("before bootstrap\\n");
            await Bun.sleep(30_000);
            throw new Error("test did not interrupt the helper");
          }
          return { exitCode: action === "print" ? 113 : 0, stdout: "", stderr: "", timedOut: false };
        },
      });
    `;
    const child = Bun.spawn([process.execPath, "-e", fixtureCode, "--", f.home, f.bundled],
      { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    await killAfterCheckpoint(child, "before bootstrap");
    expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
    expect(await f.request("install")).toEqual({ state: "ready", device, paired: false });
    expect(f.mutations).toEqual(["bootstrap"]);
  } finally { f.close(); }
});

test.each([
  ["disable", "background_items_disabled"], ["failBootstrap", "bootstrap_failed"], ["withoutReady", "startup_timeout"],
  ["withoutGuiDomain", "service_manager_unavailable"],
] as const)("reports %s as %s", async (setup, code) => {
  const f = fixture();
  try {
    f[setup]();
    await expect(f.request("install")).rejects.toMatchObject({ code });
    if (setup === "disable" || setup === "withoutGuiDomain") expect(f.mutations).toEqual([]);
  } finally { f.close(); }
});

test("rejects an existing binary of unknown ownership and a mismatched bundle commit", async () => {
  const f = fixture();
  try {
    await expect(f.request("install", {}, "d".repeat(40))).rejects.toMatchObject({ code: "build_mismatch" });
    await expect(f.request("install", { sha256: "0".repeat(64) })).rejects.toMatchObject({ code: "build_mismatch" });
    await Bun.write(f.locations.bin, "manually provisioned");
    await expect(f.request("install")).rejects.toMatchObject({ code: "foreign_installation" });
    expect(await Bun.file(f.locations.bin).text()).toBe("manually provisioned");
    expect(f.mutations).toEqual([]);
  } finally { f.close(); }
});

/** A store holding a local fence name this build does not know (protocol §8.8). */
function fenceUnknown(stateDb: string) {
  const db = new Database(stateDb, { create: true });
  try {
    db.run("CREATE TABLE IF NOT EXISTS required_feature (name TEXT NOT NULL PRIMARY KEY, release TEXT NOT NULL, since INTEGER NOT NULL)");
    db.run("INSERT INTO required_feature VALUES ('test_gamma', '9.9.0', 1)");
    db.run("PRAGMA user_version = 9");
  } finally { db.close(); }
}

test("adoption refuses a legacy store this build cannot open before stopping the running job", async () => {
  const f = fixture("signed");
  try {
    fenceUnknown(f.locations.state.stateDb);
    const data = readFileSync(f.locations.state.stateDb);
    await expect(f.request("install", { ...next, restart: true })).rejects.toMatchObject({ code: "schema_too_new",
      detail: { foundSchemaVersion: 9, supportedSchemaVersion: 9, unknownFeatures: [{ name: "test_gamma", release: "9.9.0" }] } });
    expect(f.mutations).toEqual([]);
    expect(existsSync(f.locations.manifest)).toBeFalse();
    expect(readFileSync(f.locations.state.stateDb)).toEqual(data);
  } finally { f.close(); }
});

test("activation refuses a store the new build cannot open before stopping the installed daemon", async () => {
  const f = fixture();
  try {
    expect(await f.request("install")).toEqual({ state: "ready", device, paired: false });
    fenceUnknown(f.locations.state.stateDb);
    await expect(f.request("update", { ...next, restart: true })).rejects.toMatchObject({ code: "schema_too_new" });
    expect(f.mutations).toEqual(["bootstrap"]);
    expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
  } finally { f.close(); }
});

test("activation fails closed when the target store cannot be inspected without changing it", async () => {
  const f = fixture();
  try {
    expect(await f.request("install")).toEqual({ state: "ready", device, paired: false });
    fenceUnknown(f.locations.state.stateDb);
    writeFileSync(`${f.locations.state.stateDb}-wal`, ""); // a detached -wal without its -shm
    await expect(f.request("update", { ...next, restart: true })).rejects.toMatchObject({ code: "state_unreadable" });
    expect(f.mutations).toEqual(["bootstrap"]);
    expect(existsSync(`${f.locations.state.stateDb}-shm`)).toBeFalse();
    expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
  } finally { f.close(); }
});

test("a resumed activation returns the store refusal before any rollback", async () => {
  const f = fixture();
  try {
    await f.request("install");
    await f.request("install", next);
    f.interrupt("bootout");
    const manifest = readFileSync(f.locations.manifest, "utf8");
    const mutations = [...f.mutations];
    fenceUnknown(f.locations.state.stateDb);
    for (const options of [next, { ...next, commit: "d".repeat(40), build: 16 }]) {
      await expect(f.request("update", { ...options, restart: true })).rejects.toMatchObject({ code: "schema_too_new" });
      expect(f.mutations).toEqual(mutations);
      expect(readFileSync(f.locations.manifest, "utf8")).toBe(manifest);
      expect(await Bun.file(f.locations.bin).text()).toBe(base.commit);
    }
  } finally { f.close(); }
});

test("staging status and update read pinned account from a cleanly closed WAL store without sidecars", async () => {
  const f = fixture();
  try {
    expect(await f.request("install")).toEqual({ state: "ready", device, paired: false });
    const db = new Database(f.locations.state.stateDb, { create: true });
    try {
      db.run("PRAGMA journal_mode = WAL");
      db.run("CREATE TABLE identity_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
      db.run("INSERT INTO identity_state VALUES ('account', ?), ('pair_relay', ?)", [account, base.relay]);
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { db.close(); }
    rmSync(`${f.locations.state.stateDb}-wal`, { force: true });
    rmSync(`${f.locations.state.stateDb}-shm`, { force: true });
    expect(await f.request("status")).toEqual({ state: "ready", device, paired: true });
    expect(existsSync(`${f.locations.state.stateDb}-wal`)).toBeFalse();
    expect(existsSync(`${f.locations.state.stateDb}-shm`)).toBeFalse();
    expect(await f.request("update", next)).toEqual({ state: "ready", device, paired: true });
  } finally { f.close(); }
});
