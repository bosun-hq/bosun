import { b64u } from "@bosun/protocol";
import { createAccount, deviceSigner, exportDevice, openDiscovery, revokeEntry } from "@bosun/identity";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BosunPaths, bosunPaths, readConfig } from "./config.ts";
import { daemonPid } from "./daemon.ts";
import { SqliteEventLog } from "./eventlog.ts";
import { loadMachineKey, persistMachinePair, pinAccount } from "./identity.ts";
import { fixture, relayUrl, until } from "./testing/e2e.ts";
import { parsePidRecord, processIdentity } from "./pidfile.ts";

let root: string;
let paths: BosunPaths;
const children: Bun.Subprocess[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bosun-daemon-"));
  paths = bosunPaths(join(root, "bosun"));
  mkdirSync(paths.home, { mode: 0o700 });
  mkdirSync(paths.logsDir, { mode: 0o700 });
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  rmSync(root, { recursive: true, force: true });
});

/** Start `bun src/cli.ts daemon` against the temp home, the way the service does. */
function startDaemon(env: Record<string, string> = {}): Bun.Subprocess<"ignore", "ignore", "pipe"> {
  const child = Bun.spawn({
    cmd: process.env.BOSUN_TEST_DAEMON ? [process.env.BOSUN_TEST_DAEMON, "daemon"] : [process.execPath, join(import.meta.dir, "cli.ts"), "daemon"],
    env: { BOSUN_HOME: paths.home, HOME: root, PATH: "/usr/bin:/bin", ...env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  children.push(child);
  return child;
}

async function waitForPidFile(pid: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    try {
      if (parsePidRecord(await Bun.file(paths.pidFile).text())?.pid === pid) return;
    } catch (error) {
      // Startup removes a stale record before installing the new one.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await Bun.sleep(50);
  }
  throw new Error("daemon did not write its pid file");
}

/** An unrelated process running our executable with an argv ending in `daemon` (Codex's #101 fixture). */
function lookalike(): Bun.Subprocess {
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", "await Bun.sleep(30000)", "daemon"],
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  children.push(child);
  return child;
}

async function runsToCompletion(stalePidFile: string): Promise<void> {
  writeFileSync(paths.pidFile, stalePidFile);
  const daemon = startDaemon();
  await waitForPidFile(daemon.pid);
  expect(await daemonPid(paths)).toBe(daemon.pid);

  // A second daemon still refuses while the first one runs.
  const second = startDaemon();
  expect(await second.exited).toBe(1);
  expect(await new Response(second.stderr).text()).toContain(`already running (pid ${daemon.pid})`);

  daemon.kill("SIGTERM");
  expect(await daemon.exited).toBe(0);
  expect(existsSync(paths.pidFile)).toBe(false);
}

test("daemon starts over an old-format pid file naming a live lookalike `bun … daemon`", async () => {
  await runsToCompletion(`${lookalike().pid}\n`);
}, 30_000);

test("advertises the signed writer ID to the desktop and keeps legacy editor requests working", async () => {
  // The editor socket requires a private state directory even if it already exists.
  chmodSync(paths.home, 0o700);
  await Bun.write(join(paths.home, "editor-command.json"), JSON.stringify(["/usr/bin/true", "--", "{path}"]));
  const daemon = startDaemon();
  await waitForPidFile(daemon.pid);
  const signed = (await loadMachineKey(paths)).device;
  const legacy = (await readConfig(paths))!.device.id;
  expect(signed).not.toBe(legacy);
  expect(Object.keys(JSON.parse(await Bun.file(paths.pidFile).text())).sort()).toEqual(["exe", "nonce", "pid", "startedAt"]);
  expect(await Bun.file(join(paths.home, "editor-machine-id")).text()).toBe(signed);
  const identity = (machineId: string, legacyMachineId: string) => fetch(
    `http://localhost/identity?${new URLSearchParams({ machineId, legacyMachineId })}`,
    { unix: join(paths.home, `editor-${daemon.pid}.sock`) },
  );
  expect((await identity(signed, legacy)).status).toBe(204);
  expect((await identity(legacy, signed)).status).toBe(403);
  expect((await identity(signed, "other-machine")).status).toBe(403);
  const open = (machineId: string) => fetch("http://localhost/open", {
    unix: join(paths.home, `editor-${daemon.pid}.sock`),
    method: "POST", body: JSON.stringify({ machineId, root, path: root, editor: "custom" }),
  });
  expect((await open(signed)).status).toBe(204);
  expect((await open(legacy)).status).toBe(204);
  expect((await open("other-machine")).status).toBe(403);
});

test("daemon starts over a record whose pid was recycled by a lookalike (different start time)", async () => {
  const other = lookalike();
  let id = await processIdentity(other.pid);
  for (let i = 0; i < 50 && id === null; i++) {
    await Bun.sleep(20);
    id = await processIdentity(other.pid);
  }
  expect(id).not.toBeNull();
  const record = { pid: other.pid, exe: id?.exe, startedAt: `${id?.startedAt}-previous-boot`, nonce: "old" };
  await runsToCompletion(`${JSON.stringify(record)}\n`);
}, 30_000);

function operatorSignOut() {
  return Bun.spawn({
    cmd: [process.execPath, join(import.meta.dir, "cli.ts"), "sign-out"],
    env: { BOSUN_HOME: paths.home, HOME: root, PATH: "/usr/bin:/bin" },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test.skipIf(process.platform !== "linux")("a Linux staging daemon refuses a saved non-staging pairing before connecting", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const log = new SqliteEventLog(paths.stateDb);
    const list = f.client.list;
    persistMachinePair(log.db, { account: f.account, ckpt: list.checkpoint(), list, relay: relayUrl(f.relay.port!) });
    log.close();
    writeFileSync(join(paths.home, "machine-key.json"), JSON.stringify(exportDevice(f.machine)), { mode: 0o600 });
    const daemon = startDaemon({ BOSUN_STAGING_LOCAL: "1" });
    expect(await daemon.exited).toBe(1);
    expect(await new Response(daemon.stderr).text()).toContain("Linux staging requires a staging pairing");
    expect(existsSync(paths.pidFile)).toBe(false);
  } finally {
    await f.cleanup();
  }
});

test("operator sign-out closes the signed relay connection and removes only this enrollment", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const log = new SqliteEventLog(paths.stateDb);
    const list = f.client.list;
    persistMachinePair(log.db, { account: f.account, ckpt: list.checkpoint(), list, relay: relayUrl(f.relay.port!) });
    log.close();
    writeFileSync(join(paths.home, "machine-key.json"), JSON.stringify(exportDevice(f.machine)), { mode: 0o600 });
    for (const file of ["relay-token", "github-token", "projects.json", "editor-command.json"]) {
      writeFileSync(join(paths.home, file), "fixture", { mode: 0o600 });
    }
    writeFileSync(join(paths.home, "projects.json"), JSON.stringify({ projects: [] }));
    const sibling = join(root, "other-enrollment");
    writeFileSync(sibling, "preserve");
    const worktree = join(paths.home, "worktrees");
    mkdirSync(worktree);
    writeFileSync(join(worktree, "project.txt"), "preserve");

    const daemon = startDaemon();
    await waitForPidFile(daemon.pid);
    const hasPresence = (online: boolean) => f.client.inbox.some(message =>
      message.t === "presence" && message.device === f.machine.device && message.online === online);
    await until(() => hasPresence(true) || daemon.exitCode !== null, 3000, "signed machine connection");
    if (daemon.exitCode !== null) throw new Error(await new Response(daemon.stderr).text());
    const beforeDisconnect = f.client.inbox.length;
    const signOut = operatorSignOut();
    expect(await signOut.exited).toBe(0);
    expect(await new Response(signOut.stdout).text()).toBe("Local sign-out complete.\n");
    expect(await daemon.exited).toBe(0);
    await until(() => f.client.inbox.slice(beforeDisconnect).some(message =>
      message.t === "presence" && message.device === f.machine.device && message.online === false),
    3000, "relay disconnected machine");
    const head = await f.relay.store.devHead(f.account);
    expect(head && { account: f.account, seq: head.seq, hash: b64u(head.hash) }).toEqual(list.checkpoint());

    for (const file of ["state.db", "state.db-wal", "state.db-shm", "machine-key.json", "relay-token", "github-token",
      "editor-machine-id", "secrets", "runtime-attachments", "enrollment-wipe.json"]) {
      expect(existsSync(join(paths.home, file))).toBe(false);
    }
    for (const file of [sibling, paths.config, join(paths.home, "projects.json"), join(paths.home, "editor-command.json"),
      join(worktree, "project.txt")]) {
      expect(existsSync(file)).toBe(true);
    }
  } finally {
    await f.cleanup();
  }
}, 25_000);

test("a paired relay receives the first checked CLI while a second CLI is blocked, without import access", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const release = join(root, "release-probe");
  try {
    const log = new SqliteEventLog(paths.stateDb);
    const { client } = f;
    const list = client.list;
    persistMachinePair(log.db, { account: f.account, ckpt: list.checkpoint(), list, relay: relayUrl(f.relay.port!) });
    log.close();
    writeFileSync(join(paths.home, "machine-key.json"), JSON.stringify(exportDevice(f.machine)), { mode: 0o600 });
    await Bun.write(paths.config, JSON.stringify({
      version: 1, machineName: "Test machine", taskApprovalCap: "read_only",
      device: { id: f.machine.device, placeholder: false }, relay: null,
    }));
    writeFileSync(join(root, "claude"), "#!/bin/sh\necho 1.0.0\n", { mode: 0o700 });
    writeFileSync(join(root, "codex"), `#!/bin/sh
while [ -d "$HOME" ] && [ ! -e "$HOME/release-probe" ]; do sleep 0.05; done
exit 1
`, { mode: 0o700 });
    await client.fetchGrants();
    client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    const latest = () => {
      const msg = client.inbox.findLast(m => m.t === "disc" && m.author === f.machine.device);
      return msg && openDiscovery(msg, { list, accountKeys: client.keyrings.get(f.account)! }).inventory;
    };
    const daemon = startDaemon({ PATH: root + ":/usr/bin:/bin" });
    await until(() => latest()?.runtimes?.some(r => r.id === "claude") === true, 6500, "partial discovery over relay");
    expect(latest()?.runtimeScanPending).toBeTrue();
    expect(latest()?.runtimes?.some(r => r.id === "codex")).toBeFalse();
    expect(latest()?.usageImport).toBeUndefined();
    writeFileSync(release, "");
    daemon.kill("SIGTERM");
    await daemon.exited;
  } finally {
    if (!existsSync(release)) writeFileSync(release, "");
    await f.cleanup();
  }
}, 15_000);

test("signed machine Settings publishes revisions and clears an online revoked enrollment", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const log = new SqliteEventLog(paths.stateDb);
    const { client } = f;
    const list = client.list;
    persistMachinePair(log.db, { account: f.account, ckpt: list.checkpoint(), list, relay: relayUrl(f.relay.port!) });
    log.close();
    writeFileSync(join(paths.home, "machine-key.json"), JSON.stringify(exportDevice(f.machine)), { mode: 0o600 });
    await Bun.write(paths.config, JSON.stringify({
      version: 1, machineName: "Test machine", taskApprovalCap: "read_only",
      device: { id: f.machine.device, placeholder: false }, relay: null,
    }));
    const project = join(root, "keep-project.txt");
    await Bun.write(project, "keep");

    await client.fetchGrants();
    client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    const discoveries = () => client.inbox.filter(message => message.t === "disc" && message.author === f.machine.device);
    const inventory = () => openDiscovery(discoveries().at(-1), { list, accountKeys: client.keyrings.get(f.account)! }).inventory;
    const daemon = startDaemon();
    await until(() => discoveries().length > 0 || daemon.exitCode !== null, 5000, "verified Settings discovery");
    if (daemon.exitCode !== null) throw new Error("stage daemon exited before discovery");
    const initial = inventory().machineSettings!;
    expect(initial).toMatchObject({
      registeredProjects: 0, labelRevision: 0, nativeImportConsent: false,
      taskPolicy: { localCap: "read_only", cap: null },
    });

    const expiresAt = Date.now() + 60_000;
    expect(await client.call({ op: "machine_status_get", expiresAt })).toMatchObject({
      outcome: "accepted", machineStatus: { inventorySeq: expect.any(Number) },
    });
    expect(await client.call({ op: "machine_runtime_set", runtime: "codex", enabled: false, ifRevision: 0, expiresAt }))
      .toMatchObject({ outcome: "accepted" });
    await until(() => inventory().machineSettings?.runtimePreferences?.disabled.includes("codex") === true, 3000, "runtime toggle publication");
    expect(await client.call({ op: "thread_create", ...f.newThread(), runtime: "codex", project: "prj_test", mode: "approval_required" }))
      .toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    expect(await client.call({ op: "thread_runtime_switch", thread: f.newThread().thread, runtime: "codex", expectedRuntimeEpoch: 0 }))
      .toMatchObject({ outcome: "rejected", reason: "runtime_unavailable" });
    let tokens = 417;
    const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ data: { tokens } }) });
    try {
      expect(await client.call({ op: "machine_usage_source_add", url: http.url.href, runtime: "all", key: "", header: "",
        fields: { tokens: "data.tokens" }, expiresAt })).toMatchObject({outcome: "accepted"});
      await until(() => inventory().machineSettings?.usageSources?.[0]?.values.tokens === 417, 5000, "loopback usage publication");
      expect(inventory().machineSettings?.usageSourceActions).toBe(true);
      const sourceId = inventory().machineSettings!.usageSources![0]!.id;
      tokens++;
      expect(await client.call({ op: "machine_usage_source_refresh", sourceId, expiresAt })).toMatchObject({ outcome: "accepted" });
      await until(() => inventory().machineSettings?.usageSources?.[0]?.values.tokens === tokens, 5000, "single source refresh");
      expect(await client.call({ op: "machine_usage_source_remove", sourceId, expiresAt: Date.now() - 1 }))
        .toMatchObject({ outcome: "rejected", reason: "expired" });
      expect(await client.call({ op: "machine_usage_source_remove", sourceId, expiresAt })).toMatchObject({ outcome: "accepted" });
      await until(() => inventory().machineSettings?.usageSources?.length === 0, 5000, "source removal");
    } finally { http.stop(true); }
    const label = "Private Settings example";
    const rename = { op: "machine_rename", name: label, ifRevision: 0, expiresAt };
    const { id } = await client.call(rename);
    expect(await client.call(rename, { id })).toMatchObject({ outcome: "accepted" });
    await until(() => inventory().name === label, 3000, "sealed rename publication");
    expect(inventory().machineSettings!.labelRevision).toBe(1);
    expect(discoveries().every(envelope => !JSON.stringify(envelope).includes(label))).toBe(true);
    expect(await client.call({ ...rename, name: "Stale writer" })).toMatchObject({ outcome: "rejected", reason: "stale_revision" });
    expect(await client.call({ ...rename, ifRevision: 1, expiresAt: Date.now() - 1 })).toMatchObject({ outcome: "rejected", reason: "expired" });

    const revision = initial.taskPolicy!.revision;
    expect(await client.call({ op: "machine_task_policy_set", patch: { cap: "full_access" }, ifRevision: revision, expiresAt }))
      .toMatchObject({ outcome: "accepted", disposition: "applied" });
    await until(() => inventory().machineSettings?.taskPolicy?.revision === revision + 1, 3000, "revised task policy");
    expect(inventory().machineSettings?.taskPolicy).toMatchObject({ cap: "full_access", localCap: "read_only" });
    expect(await client.call({ op: "machine_task_policy_set", patch: { default: { projects: ["prj_unknown"] } },
      ifRevision: revision + 1, expiresAt })).toMatchObject({ outcome: "rejected", reason: "invalid" });

    await client.publish(list.append(revokeEntry(list, deviceSigner(client.keys), f.machine.device, Date.now())));
    expect(await daemon.exited).toBe(0);
    expect(existsSync(paths.stateDb)).toBe(false);
    expect(existsSync(join(paths.home, "machine-key.json"))).toBe(false);
    expect(await Bun.file(project).text()).toBe("keep");
    expect((await loadMachineKey(paths)).device).not.toBe(f.machine.device);
  } finally {
    await f.cleanup();
  }
}, 25_000);

test("an offline removal fences the daemon across restart without erasing enrollment", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const { client } = f;
    const list = client.list;
    const log = new SqliteEventLog(paths.stateDb);
    persistMachinePair(log.db, { account: f.account, ckpt: list.checkpoint(), list, relay: relayUrl(f.relay.port!) });
    log.close();
    writeFileSync(join(paths.home, "machine-key.json"), JSON.stringify(exportDevice(f.machine)), { mode: 0o600 });

    await client.publish(list.append(revokeEntry(list, deviceSigner(client.keys), f.machine.device, Date.now())));
    expect(await startDaemon().exited).toBe(0);
    expect(existsSync(paths.stateDb)).toBe(true);
    expect((await loadMachineKey(paths)).device).toBe(f.machine.device);
    const restarted = startDaemon();
    await waitForPidFile(restarted.pid);
    expect(restarted.exitCode).toBeNull();
    expect(await operatorSignOut().exited).toBe(0);
    expect(await restarted.exited).toBe(0);
    expect(existsSync(paths.stateDb)).toBe(false);
    expect((await loadMachineKey(paths)).device).not.toBe(f.machine.device);
  } finally {
    await f.cleanup();
  }
}, 25_000);

test("failed purge keeps its marker and startup retries before opening enrollment state", async () => {
  const machine = await loadMachineKey(paths);
  const log = new SqliteEventLog(paths.stateDb);
  const { keys: { account } } = createAccount();
  pinAccount(log.db, account);
  log.close();
  const blocked = join(paths.home, "usage.db");
  // A non-removable cache entry causes a failure after enrollment data has been partially erased.
  const marker = join(paths.home, "enrollment-wipe.json");
  mkdirSync(blocked);

  expect(await operatorSignOut().exited).toBe(1);
  expect(existsSync(marker)).toBe(true);
  expect(await Bun.file(marker).json()).toEqual({ version: 1, account, device: machine.device });
  expect(existsSync(paths.stateDb)).toBe(false);
  expect(await startDaemon().exited).toBe(1);
  expect(existsSync(marker)).toBe(true);

  rmSync(blocked, { recursive: true });
  const restarted = startDaemon();
  await waitForPidFile(restarted.pid);
  expect(existsSync(marker)).toBe(false);
  expect((await loadMachineKey(paths)).device).not.toBe(machine.device);
  restarted.kill("SIGTERM");
  expect(await restarted.exited).toBe(0);
});
