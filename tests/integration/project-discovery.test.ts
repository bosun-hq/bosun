import { expect, test } from "bun:test";
import { hmacSha256 } from "@bosun/crypto";
import { base32, buildCommand, buildDiscovery, buildGrant, committedAccountKey, deviceSigner, Keyring, keyActiveEntry, openCommand, openDiscovery } from "@bosun/identity";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runtimeAdapterFactory } from "../../apps/bosund/src/adapters/factory.ts";
import { FileProjectRegistry } from "../../apps/bosund/src/projects/registry.ts";
import { folderProbeRoot } from "../../apps/bosund/src/projects/folder-probe.ts";
import { probeTerminalDirectory } from "../../apps/bosund/src/terminal/cwd.ts";
import type { ProjectCandidate } from "../../apps/bosund/src/projects/discover.ts";
import { fixture, until } from "../../apps/bosund/src/testing/e2e.ts";
import type { RuntimeInventory } from "../../apps/bosund/src/inventory/types.ts";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory.ts";
import { CommandClient } from "../../apps/client/src/commands/client.ts";
import { runtimeCatalogs } from "../../apps/client/src/models.ts";

test("an unresponsive project folder cannot prevent connection or block another project", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const discovery = Promise.withResolvers<ProjectCandidate[]>();
  const unlock = Promise.withResolvers<void>();
  try {
    const slow = join(f.dir, "Desktop", "blocked-project");
    const healthy = join(f.dir, "healthy-project");
    const file = join(f.dir, "projects.json");
    mkdirSync(slow, { recursive: true });
    mkdirSync(healthy);
    await Bun.write(file, JSON.stringify({ projects: [
      { id: "prj_blocked", path: slow }, { id: f.project.id, path: healthy },
    ] }));
    let opens = 0;
    let blockFolder = false;
    let discoveryStarted = false;
    const projects = new class extends FileProjectRegistry {
      override suggestions() {
        discoveryStarted = true;
        return discovery.promise;
      }
    }(file, {
      env: { HOME: f.dir, BOSUN_HOME: join(f.dir, "state") },
      probeDirectory: path => probeTerminalDirectory(path, blockFolder && path === slow ? () => {
        opens++;
        return unlock.promise.then(() => { throw Object.assign(new Error(), { code: "EACCES" }); });
      } : undefined, folderProbeRoot(path, f.dir, join(f.dir, "state"))),
    });
    const { bosund } = await f.bosund({ projects, discovery: {
      name: "Folder access fixture",
      inventory: { refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
        quotaSink: () => () => {}, accountFor: () => "unknown" },
    } });
    expect(bosund.relayConnected).toBe(true);
    await until(() => f.client.inbox.some(message =>
      message.t === "presence" && message.device === f.machine.device && message.online === true), 3_000, "relay presence");
    await until(() => discoveryStarted, 3_000, "blocked discovery started");
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    await until(() => f.client.inbox.some(message => message.t === "disc" && message.author === f.machine.device),
      3_000, "inventory while discovery is blocked");
    expect(opens).toBe(0);

    const firstMessageThread = await f.createThread("fake", { project: "prj_blocked" });
    // Wait for the initial background folder check before injecting the denial.
    expect((await projects.folderAccess(slow)).status).toBe("ready");
    blockFolder = true;
    const blocked = projects.pinLegacyTerminalProject("prj_blocked");
    await projects.pinLegacyTerminalProject(f.project.id);
    expect(projects.terminalDirectory(f.project.id)?.path).toBe(healthy);
    const thread = await f.createThread("fake");
    expect(await f.client.call({ op: "send", thread, text: "fixture", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });
    expect(await projects.folderAccess(slow)).toEqual({ status: "folder_access" });
    await blocked;
    expect(await f.client.call({ op: "thread_create", ...f.newThread(),
      project: "prj_blocked", runtime: "fake", mode: "approval_required" }))
      .toMatchObject({ outcome: "rejected", reason: "not_readable" });
    expect(await f.client.call({ op: "send", thread: firstMessageThread, text: "first message", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "not_readable" });
    expect(projects.get("prj_blocked")?.terminalIdentity).toBeUndefined();
    expect(opens).toBe(1);
  } finally {
    unlock.resolve();
    discovery.resolve([]);
    await f.cleanup();
  }
}, 10_000);

test("only an advertised project candidate can be registered by a client", async () => {
  const f = await fixture({ signedRelay: true });
  let commands: CommandClient | undefined;
  try {
    const material = committedAccountKey(f.account, f.accountMaterial);
    const { list, keys } = f.client;
    for (const recipient of [keys, f.machine, f.peer].map(device => ({ id: device.device, box: device.box.publicKey })).concat(
      { id: f.account, box: list.accountKeys.rbox },
    )) {
      const grant = buildGrant(material, recipient, keys, list);
      f.client.ws!.send(JSON.stringify(grant));
      await until(() => f.client.inbox.some(message => message.t === "granted" && message.to === recipient.id), 3000, "account key grant");
    }
    const activation = keyActiveEntry(list, deviceSigner(keys), material.key, Date.now());
    list.append(activation);
    await f.client.publish(activation);
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    await until(() => f.client.inbox.some(message => message.t === "discs_end"), 3000, "discovery subscription");

    const checkout = join(f.dir, "candidate-checkout");
    const guessed = join(f.dir, "unadvertised-checkout");
    for (const path of [checkout, guessed]) {
      mkdirSync(path);
      expect(Bun.spawnSync(["git", "-C", path, "init", "-q"]).exitCode).toBe(0);
    }
    const claude = join(f.dir, "fixtures", "claude");
    const history = join(claude, "projects", "fixture");
    mkdirSync(history, { recursive: true });
    await Bun.write(join(history, "session.jsonl"), JSON.stringify({ cwd: checkout }) + "\n");
    const projects = new FileProjectRegistry(join(f.dir, "registry.json"), { env: { ...process.env, CLAUDE_CONFIG_DIR: claude,
      CODEX_HOME: join(f.dir, "fixtures", "codex"), BOSUN_HOME: join(f.dir, "state") } });
    const runtimes: RuntimeInventory[] = [{ id: "claude", name: "Claude", installed: true, version: "2.1.0",
      path: null, login: "logged_in", accounts: [], health: { ok: true, checkedAt: Date.now(), failure: null },
      models: [{ id: "fixture-live-model", label: "Live model", default: true, efforts: ["low", "high"], fast: true }] },
      { id: "codex", name: "Codex", installed: true, version: "0.172.0", path: null, login: "logged_in",
        accounts: [], health: { ok: true, checkedAt: Date.now(), failure: null }, models: [] }];
    const daemon = await f.bosund({
      openAdapter: runtimeAdapterFactory({ modeCap: "auto_edit" }),
      projects: {
        resolve: id => projects.resolve(id), list: () => projects.list(),
        suggestions: () => projects.suggestions({ ignoreRoots: [], requireGit: true }),
        addCandidate: (path, authorize) => projects.addCandidate(path, authorize),
      },
      discovery: { name: "Candidate writer", homeDirectory: f.dir, inventory: {
        refreshRuntimes: async () => runtimes, inventory: () => runtimes, rateLimits: () => [],
        quotaSink: () => () => {}, accountFor: () => "unknown",
      } },
    });
    const candidateId = (path: string) => "cand_" + base32(hmacSha256(material.secret,
      new TextEncoder().encode("bosun/project-candidate/v0\0" + path))).slice(0, 26);
    const candidate = candidateId(checkout);
    await until(() => !!daemon.store.log.db.query("SELECT 1 FROM bosun_advertised_projects WHERE candidate = ?").get(candidate),
      3000, "relay acknowledgment for candidate");
    const ring = new Keyring(f.account);
    ring.add(material);
    const inventories = () => f.client.inbox.filter(message => message.t === "disc" && message.author === f.machine.device)
      .map(envelope => openDiscovery(envelope, { list, accountKeys: ring }));
    await until(() => inventories().some(({ inventory }) => Array.isArray(inventory.discovered) && inventory.discovered.length &&
      inventory.runtimes?.[0]?.models), 3000, "signed catalog and candidate");
    const socket = f.client.ws!;
    commands = new CommandClient({
      account: f.account,
      signCommand: (to, id, body) => buildCommand({ list, from: keys, to, id, body }),
      openCommand: async raw => openCommand(raw, { list, me: keys }),
      recordContext: () => ({ list }),
    }, { send(envelope) {
      const body = openCommand(envelope, { list, me: f.machine }).body;
      expect(body).toEqual(body.op === "permission_rule_list"
        ? { op: "permission_rule_list", ckpt: list.checkpoint() }
        : { op: "project_add", candidate, ckpt: list.checkpoint() });
      socket.send(JSON.stringify(envelope));
      return true;
    } }, 3_000);
    socket.addEventListener("message", event => {
      const envelope = JSON.parse(String(event.data));
      if (envelope.t === "cmd") void commands?.receiveResult(envelope);
    });
    const directory = new MachineDirectory((target, advertised) => commands!.addProjectCandidate(target, advertised));
    directory.sync({ key: material.key, machines: [f.machine.device] });
    directory.welcome([f.machine.device]);
    for (const inventory of inventories()) directory.apply(inventory);
    const permissionCaps = {
      claude: { modes: ["read_only", "approval_required", "auto_edit"], cap: "auto_edit", scopes: ["once", "session", "project", "machine"], rules: true },
      codex: { modes: ["read_only", "approval_required", "auto_edit"], cap: "auto_edit", scopes: ["once", "session", "project", "machine"], rules: false },
    };
    expect(inventories().at(-1)?.inventory.permissionCaps).toEqual(permissionCaps);
    expect(directory.machines()[0]).toMatchObject({ permissionCaps });
    expect(JSON.stringify(f.client.inbox.filter(message => message.t === "disc"))).not.toContain("permissionCaps");
    const latest = inventories().at(-1)!;
    const invalidRegistries = [
      { claude: { ...permissionCaps.claude, rules: "true" } },
      { claude: { ...permissionCaps.claude, modes: ["auto_edit", "auto_edit"] } },
      { claude: { ...permissionCaps.claude, modes: ["full_access"] } },
      { claude: { ...permissionCaps.claude, scopes: ["once", "everywhere"] } },
      { claude: { ...permissionCaps.claude, extra: true } },
      { ...permissionCaps, dsh: permissionCaps.claude },
      { ...permissionCaps, unexpectedRuntime: permissionCaps.claude },
    ];
    for (const [offset, invalid] of invalidRegistries.entries()) {
      const malformed = buildDiscovery({
        account: f.account, author: f.machine, seq: latest.envelope.seq + offset + 1,
        accountKey: material, inventory: { ...latest.inventory, permissionCaps: invalid },
      });
      directory.apply(openDiscovery(malformed, { list, accountKeys: ring }));
      expect(directory.machines()[0]?.permissionCaps).toBeUndefined();
    }
    directory.apply(latest);
    expect(directory.machines()[0]?.permissionCaps).toBeUndefined();
    expect(runtimeCatalogs(directory.machines()[0], ["Claude Code"])[0]).toMatchObject({
      defaultModel: "fixture-live-model", models: [{ id: "fixture-live-model", name: "Live model", fastOutput: true }],
    });
    expect(await directory.discovered()).toEqual([{ machineId: f.machine.device, name: "candidate-checkout", path: "~/candidate-checkout" }]);
    expect(await f.client.call({ op: "project_add", candidate: candidateId(guessed) })).toMatchObject({
      outcome: "rejected", reason: "unknown_candidate",
    });
    expect(await f.client.call({ op: "project_add", candidate, path: checkout })).toMatchObject({
      outcome: "rejected", reason: "invalid",
    });
    expect(await directory.addDiscovered(f.machine.device, "~/candidate-checkout")).toMatchObject({
      ok: true, project: { id: "prj_candidate-checkout", machineId: f.machine.device },
    });
    expect(f.logs.some(line => line.includes("op=project_add") && line.includes("outcome=accepted"))).toBe(true);
    expect(await f.client.call({ op: "project_add", candidate })).toMatchObject({
      outcome: "rejected", reason: "duplicate", project: "prj_candidate-checkout",
    });
    expect(projects.list().map(project => project.path)).toEqual([checkout]);
    expect(await commands.permission(f.machine.device, { op: "permission_rule_list" }))
      .toEqual({ rules: [], next: null });
  } finally {
    commands?.close();
    await f.cleanup();
  }
});


test.each(["denied", "granted"])("daemon startup authenticates and publishes presence before any registered project or worktree folder access (%s)", async access => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  const unlock = Promise.withResolvers<void>();
  try {
    const blockedDesktop = join(f.dir, "Desktop", "locked-project");
    const healthy = join(f.dir, "healthy-project");
    mkdirSync(blockedDesktop, { recursive: true });
    mkdirSync(healthy);
    for (const repo of [blockedDesktop, healthy]) {
      expect(Bun.spawnSync(["git", "-C", repo, "init", "-q", "-b", "main"]).exitCode).toBe(0);
      expect(Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
        "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "init"]).exitCode).toBe(0);
    }

    const file = join(f.dir, "projects.json");
    let blockDesktop = false;
    const events: string[] = [];
    const probeDirectory = async (path: string) => {
      if (blockDesktop && path === blockedDesktop) {
        events.push("folder_open_started");
        await unlock.promise;
        if (access === "denied") return { status: "folder_access" as const };
      }
      return probeTerminalDirectory(path, undefined, folderProbeRoot(path, f.dir, join(f.dir, "state")));
    };
    const projects = new FileProjectRegistry(file, {
      env: { ...process.env, HOME: f.dir, BOSUN_HOME: join(f.dir, "state") },
      probeDirectory,
    });
    expect(await projects.add(blockedDesktop, { id: "prj_locked" })).toMatchObject({ ok: true });
    expect(await projects.add(healthy, { id: f.project.id })).toMatchObject({ ok: true });

    const discovery = {
      name: "Startup ordering fixture",
      inventory: {
        refreshRuntimes: async () => [],
        inventory: () => [],
        rateLimits: () => [],
        quotaSink: () => () => {},
        accountFor: () => "unknown",
      },
    };

    // Provision an isolated worktree thread on the Desktop project and a normal thread on the healthy project.
    const first = await f.bosund({ projects, discovery });
    const blockedWorktreeThread = await f.createThread("fake", { project: "prj_locked", workspace: "worktree", base: "main" });
    const healthyThread = await f.createThread("fake", { project: f.project.id });
    await first.bosund.stop();
    first.store.close();

    // Restart with the Desktop folder blocked as if macOS TCC held it while the screen was locked.
    f.client.inbox.length = 0;
    blockDesktop = true;
    const restarted = await f.bosund({
      projects: new FileProjectRegistry(file, {
        env: { ...process.env, HOME: f.dir, BOSUN_HOME: join(f.dir, "state") },
        probeDirectory,
      }),
      discovery,
      onRelayReady: () => { events.push("relay_ready"); },
    });
    expect(restarted.bosund.relayConnected).toBe(true);
    await until(() => f.client.inbox.some(message =>
      message.t === "presence" && message.device === f.machine.device && message.online === true),
      3_000, "online presence before folder access");
    // Relay authentication and readiness must occur strictly before any blocked Desktop open begins.
    expect(events[0]).toBe("relay_ready");

    // Encrypted discovery publishes and the healthy project stays responsive while the Desktop worktree check is blocked.
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    await until(() => f.client.inbox.some(message => message.t === "disc" && message.author === f.machine.device),
      3_000, "discovery inventory while Desktop worktree is blocked");
    await until(() => events.includes("folder_open_started"), 3_000, "deferred Desktop worktree probe");
    // Hold the probe until the healthy reply. Its normal two-second timeout must not mask a queue stall.
    expect(await f.client.call({ op: "send", thread: healthyThread, text: "healthy turn", delivery: "new" }))
      .toMatchObject({ outcome: "accepted" });

    // A late success must trigger a fresh check without a command to wake this thread.
    unlock.resolve();
    if (access === "granted") {
      await until(() => events.filter(e => e === "folder_open_started").length >= 2, 3_000, "fresh worktree check");
    }
    const result = await f.client.call({ op: "send", thread: blockedWorktreeThread, text: "locked turn", delivery: "new" });
    expect(result).toMatchObject(access === "granted" ? { outcome: "accepted" } : { outcome: "rejected", reason: "not_readable" });
  } finally {
    unlock.resolve();
    await f.cleanup();
  }
}, 15_000);
