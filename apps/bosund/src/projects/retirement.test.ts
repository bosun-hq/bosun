import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountKey, addEntry, buildCommand, buildGrant, committedAccountKey, createAccount, createDevice, DeviceList, deviceSigner,
  genesisEntry, joinRequest, Keyring, newThread, openCommand, openDiscovery, readDiscoveredProjects, revokeEntry, type DiscoveryEnvelope } from "@bosun/identity";
import { commandDigest, openRecord, parseProjectRemoveResult, ProtocolError, resultCommandId } from "@bosun/protocol";
import { bosunPaths } from "../config.ts";
import { SqliteEventLog } from "../eventlog.ts";
import { runArgv } from "../exec.ts";
import { MachineIdentity } from "../identity.ts";
import { InventoryPublisher } from "../inventory/discovery.ts";
import { DaemonStore } from "../store.ts";
import { changeTerminalAccess, loadTerminalAccess, readLocalTerminalPolicy, setLocalTerminalOverride, setLocalTerminalVeto } from "../terminal/policy.ts";
import { ThreadWriter } from "../writer.ts";
import { addProject, FileProjectRegistry, projectsPath } from "./registry.ts";
import { ProjectRetirement } from "./retirement.ts";
import { makeRepo } from "./testkit.ts";

const project = "prj_checkout";
const uncertain = { outcome: "indeterminate", reason: "delivery_unknown" } as const;
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()));

async function fixture(register = true) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "bosun-retirement-")));
  const paths = bosunPaths(home);
  const checkout = join(home, "checkout");
  await makeRepo(checkout, null);
  const registry = () => new FileProjectRegistry(projectsPath(paths), { env: { HOME: tmpdir() } });
  if (register) await addProject(paths, checkout, project);
  let store = new DaemonStore(new SqliteEventLog(paths.stateDb));
  cleanups.push(() => { store.close(); rmSync(home, { recursive: true, force: true }); });

  const { keys } = createAccount();
  const machine = createDevice("machine");
  const client = createDevice("client");
  const peer = createDevice("machine");
  let identity = new MachineIdentity(machine, keys.account, store.log.db);
  const list = identity.list;
  list.append(genesisEntry(keys, joinRequest(client, keys.account), 1));
  for (const [i, device] of [machine, peer].entries()) {
    list.append(addEntry(list, deviceSigner(client), joinRequest(device, keys.account), 2 + i));
  }
  const key = accountKey({ list, author: client, at: 4 });
  list.append(key.entry);
  identity.persist();
  const material = committedAccountKey(keys.account, key.material);
  const grant = buildGrant(material, { id: machine.device, box: machine.box.publicKey }, client, list);
  const keyring = new Keyring(keys.account);
  keyring.add(material);

  const control = {
    now: 10_000,
    busy: (_id: string): boolean => false,
    invalidate: (_id: string): void => {},
    writer: (): void => {},
  };
  const coordinator = () => new ProjectRetirement({
    paths, registry: registry(), identity, store,
    now: () => control.now,
    requireWriter: () => control.writer(),
    busy: id => control.busy(id),
    invalidateTerminal: id => control.invalidate(id),
  });
  const request = (id: string, extra: Record<string, unknown> = {}, from = client, to = machine) => buildCommand({
    list: identity.list, from, to: to.device, id, body: { op: "project_remove", project, expiresAt: control.now + 30_000, ...extra },
  });
  const revoke = () => {
    const current = identity.list;
    current.append(revokeEntry(current, deviceSigner(client), client.device, control.now));
    identity.persist();
  };
  const restart = () => {
    store.close();
    store = new DaemonStore(new SqliteEventLog(paths.stateDb));
    identity = new MachineIdentity(machine, keys.account, store.log.db);
    return coordinator();
  };
  return { checkout, paths, get store() { return store; }, client, peer, machine, get identity() { return identity; },
    registry, coordinator, request, control, revoke, grant, keyring, restart };
}

test("signed removal retires exactly the addressed registration and leaves verified history and files readable", async () => {
  const f = await fixture();
  const other = join(f.paths.home, "other");
  mkdirSync(other);
  await addProject(f.paths, other, "prj_other");
  const { thread, nonce } = newThread(f.identity.account, f.machine.device);
  f.store.createThread({ thread, runtime: "codex", project, cwd: f.checkout, model: null, mode: "read_only" }, f.control.now);
  f.identity.createThreadKey(thread, nonce);
  const writer = new ThreadWriter(thread, f.store, f.identity, () => {});
  const record = writer.write({ item: "itm_fixture", kind: "assistant_message", status: "completed", run: "run_fixture",
    ts: f.control.now, data: { text: "Preserved fixture history" } });
  await Bun.write(join(f.checkout, "tracked.fixture"), "keep");
  const worktree = join(f.paths.home, "retained-worktree.fixture");
  await Bun.write(worktree, "also keep");
  const policy = join(f.paths.home, "terminal-policy.json");
  const grants = join(f.paths.home, "terminal-access.json");
  changeTerminalAccess(grants, project, f.client.device, true);
  changeTerminalAccess(grants, "prj_other", f.client.device, true);
  setLocalTerminalOverride(policy, "disabled", "account");
  setLocalTerminalVeto(policy, project, f.client.device, true);
  expect(f.registry().terminalDirectory(project)).toBeDefined();
  const invalidate: string[] = [];
  f.control.invalidate = id => { invalidate.push(id); };

  const signed = f.request("remove");
  const manager = f.coordinator();
  const result = manager.apply(f.identity.authenticateCommand(signed));
  expect(result).toEqual({ outcome: "accepted", disposition: "applied", project, removed: true, already: false });
  const reply = buildCommand({ list: f.identity.list, from: f.machine, to: f.client.device,
    id: resultCommandId(signed), body: { op: "command_result", replyTo: signed.id, at: f.control.now, ...result } });
  const openedReply = openCommand(reply, { list: f.identity.list, me: f.client });
  expect(openedReply.envelope.from).toBe(f.machine.device);
  expect(parseProjectRemoveResult(openedReply.body, { id: signed.id, project })).toMatchObject(result!);
  expect(JSON.stringify(openedReply.body)).not.toContain(f.checkout);

  expect(f.registry().list().map(row => row.id)).toEqual(["prj_other"]);
  expect(f.registry().terminalDirectory(project)).toBeUndefined();
  expect(loadTerminalAccess(grants).has(project)).toBe(false);
  expect(loadTerminalAccess(grants).get("prj_other")?.has(f.client.device)).toBe(true);
  expect(readLocalTerminalPolicy(policy)).toMatchObject({ localOverride: "disabled", vetoes: new Map([[project, new Set([f.client.device])]]) });
  expect(invalidate).toEqual([project]);
  expect(await Bun.file(join(f.checkout, "tracked.fixture")).text()).toBe("keep");
  expect(await Bun.file(worktree).text()).toBe("also keep");
  expect(f.store.thread(thread)?.project).toBe(project);
  expect(f.store.envelopeAt(thread, 0, 1)).toEqual(record);
  const history = openRecord(record, { thread, writer: { deviceId: f.machine.device, publicKey: f.machine.sign.publicKey },
    threadKeys: key => f.identity.keyForRecord(thread, key, 0) });
  expect(history.supported && history.body.data.text).toBe("Preserved fixture history");

  f.control.now += 8 * 24 * 60 * 60_000;
  f.store.pruneCommands(f.control.now - 7 * 24 * 60 * 60_000);
  const restarted = f.restart();
  expect(restarted.apply(f.identity.authenticateCommand(signed))).toEqual(result);
  expect(restarted.apply(f.identity.authenticateCommand(f.request(signed.id, { project: "not-an-id" })))).toBeUndefined();
  expect(restarted.apply(f.identity.authenticateCommand(f.request("new-id")))).toMatchObject({ removed: false, already: true });
  expect(restarted.pendingPublications()).toEqual([project]);
  restarted.published(["prj_other"]);
  expect(restarted.pendingPublications()).toEqual([project]);
  restarted.published([project]);
  expect(f.coordinator().pendingPublications()).toEqual([]);

  for (const [use, code] of [
    ["runtime", "project_removed"], ["import", "project_removed"], ["terminal", "project_removed"], ["file", "not_found"],
    ["liveReference", "not_found"], ["preview", "not_found"], ["workspace", "unavailable"], ["child", "unknown_project"],
  ] as const) expect(() => restarted.reserve(project, use)).toThrow(expect.objectContaining({ code }));
  await expect(addProject(f.paths, f.checkout, project)).rejects.toThrow("project id is unavailable");
  expect(await addProject(f.paths, f.checkout)).toEqual({ id: "prj_checkout-2", path: f.checkout });
  expect(() => restarted.reserve(project, "runtime")).toThrow(expect.objectContaining({ code: "project_removed" }));
});

test("an asynchronous project reservation or durable activity wins before retirement", async () => {
  const f = await fixture();
  const manager = f.coordinator();
  const ready = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const activity = (async () => {
    using _reservation = manager.reserve(project, "file");
    ready.resolve();
    await finish.promise;
  })();
  await ready.promise;
  try {
    expect(() => manager.apply(f.identity.authenticateCommand(f.request("running")))).toThrow(expect.objectContaining({ code: "busy" }));
    expect(f.registry().retirementSnapshot().retirement.entries).toHaveLength(0);
  } finally {
    finish.resolve();
    await activity;
  }
  f.control.busy = () => true;
  expect(() => manager.apply(f.identity.authenticateCommand(f.request("queued")))).toThrow(expect.objectContaining({ code: "busy" }));
  f.control.busy = () => false;
  expect(manager.apply(f.identity.authenticateCommand(f.request("idle")))).toMatchObject({ removed: true });
});

test("restart restores a prepared fence, then expires it without removal and saves its refusal", async () => {
  const f = await fixture();
  let checks = 0;
  f.control.busy = () => {
    if (++checks === 2) throw new Error("interrupted after intent");
    return false;
  };
  const signed = f.request("prepared");
  expect(f.coordinator().apply(f.identity.authenticateCommand(signed))).toEqual(uncertain);
  expect(f.registry().retirementSnapshot().retirement.entries[0]?.phase).toBe("prepared");
  expect(f.registry().list(true).some(row => row.id === project)).toBe(false);
  const restarted = f.restart();
  expect(() => restarted.reserve(project, "terminal")).toThrow(expect.objectContaining({ code: "busy" }));
  expect(f.registry().withTerminalProject(project, () => { throw new Error("grant escaped fence"); })).toBe(false);
  await expect(addProject(f.paths, f.checkout, project)).rejects.toThrow("project id is unavailable");
  expect(() => restarted.apply(f.identity.authenticateCommand(f.request("new-attempt")))).toThrow(expect.objectContaining({ code: "busy" }));

  f.control.now += 30_000;
  restarted.recover();
  expect(f.registry().resolve(project)).toEqual({ id: project, path: f.checkout });
  expect(f.registry().list(true).some(row => row.id === project)).toBe(true);
  expect(f.store.pendingCommand(f.client.device, signed.id)?.progress).toEqual({
    kind: "final", result: { outcome: "rejected", reason: "expired" },
  });
  expect(f.registry().retirementSnapshot().retirement.entries).toHaveLength(0);
});

test("an indeterminate disposition can survive ledger pruning before recovery completes", async () => {
  const f = await fixture();
  const manager = f.coordinator();
  let checks = 0;
  f.control.busy = () => {
    if (++checks === 2) throw new Error("interrupted after intent");
    return false;
  };
  const signed = f.request("prepared-unknown");
  const opened = f.identity.authenticateCommand(signed);
  const { ckpt: _checkpoint, ...operation } = opened.body;
  expect(manager.apply(opened)).toEqual(uncertain);
  manager.recordIndeterminate(signed.from, signed.id, commandDigest(operation));

  const restarted = f.restart();
  restarted.recover();
  expect(f.registry().resolve(project)).toBeUndefined();
  expect(restarted.apply(f.identity.authenticateCommand(signed))).toEqual(uncertain);
  expect(f.registry().retirementSnapshot().retirement.entries[0]).toMatchObject({
    phase: "cleaned", result: "unknown", publicationDue: true,
  });
});

test("a prepared fence for an ambiguous or changed row stays unresolved", async () => {
  const f = await fixture();
  let checks = 0;
  f.control.busy = () => {
    if (++checks === 2) throw new Error("interrupted after intent");
    return false;
  };
  const signed = f.request("prepared");
  expect(f.coordinator().apply(f.identity.authenticateCommand(signed))).toEqual(uncertain);
  f.registry().changeRetirements(projects => {
    projects[0]!.addedAt = 999;
    return { changed: true, result: undefined };
  });
  f.coordinator().recover();
  expect(f.registry().retirementSnapshot().retirement.entries[0]?.phase).toBe("prepared");
  expect(f.coordinator().apply(f.identity.authenticateCommand(signed))).toEqual(uncertain);
});

test("restart finishes a committed receipt after expiry and revocation and keeps the original indeterminate result", async () => {
  const f = await fixture();
  const grants = join(f.paths.home, "terminal-access.json");
  // Failure before terminal cleanup. It must leave the commit and cleanup obligation durable.
  writeFileSync(grants, "corrupt fixture", { mode: 0o600 });
  const signed = f.request("cleanup");
  const opened = f.identity.authenticateCommand(signed);
  expect(f.coordinator().apply(opened)).toEqual(uncertain);
  expect(f.registry().resolve(project)).toBeUndefined();
  expect(f.registry().retirementSnapshot().retirement.entries[0]).toMatchObject({ phase: "committed", result: "unknown" });
  expect(() => f.coordinator().apply(f.identity.authenticateCommand(f.request("fresh")))).toThrow(expect.objectContaining({ code: "busy" }));
  f.control.now += 60_000;
  f.revoke();
  rmSync(grants);
  changeTerminalAccess(grants, project, f.client.device, true);
  f.restart().recover();
  expect(loadTerminalAccess(grants).has(project)).toBe(false);
  expect(f.registry().retirementSnapshot().retirement.entries[0]).toMatchObject({
    phase: "cleaned", result: "unknown", publicationDue: true,
  });
  expect(f.coordinator().apply(opened)).toEqual(uncertain);
  expect(() => f.identity.authenticateCommand(signed)).toThrow(expect.objectContaining({ code: "revoked_device" }));
});

test("signed role, exact target, checkpoint and ambiguous mapping checks precede mutation", async () => {
  const f = await fixture();
  const manager = f.coordinator();
  expect(() => manager.apply(f.identity.authenticateCommand(f.request("machine", {}, f.peer)))).toThrow(expect.objectContaining({ code: "not_client" }));
  expect(() => f.identity.authenticateCommand(f.request("foreign", {}, f.client, f.peer))).toThrow(expect.objectContaining({ code: "wrong_recipient" }));
  f.control.writer = () => { throw new ProtocolError("not_target", "fixture ineligible"); };
  expect(() => manager.apply(f.identity.authenticateCommand(f.request("ineligible")))).toThrow(expect.objectContaining({ code: "not_target" }));
  f.control.writer = () => {};
  const ahead = DeviceList.verify(f.identity.list.entries, { account: f.identity.account });
  ahead.append(addEntry(ahead, deviceSigner(f.client), joinRequest(createDevice("client"), ahead.account), 5));
  const waiting = buildCommand({ list: ahead, from: f.client, to: f.machine.device, id: "checkpoint",
    body: { op: "project_remove", project, expiresAt: f.control.now + 5_000 } });
  expect(() => manager.apply(f.identity.authenticateCommand(waiting)))
    .toThrow(expect.objectContaining({ code: "list_behind" }));
  expect(f.registry().retirementSnapshot().retirement.entries).toHaveLength(0);
  f.registry().changeRetirements(projects => {
    projects.push({ ...projects[0]!, id: "prj_alias" });
    return { changed: true, result: undefined };
  });
  const before = readFileSync(projectsPath(f.paths));
  expect(() => manager.apply(f.identity.authenticateCommand(f.request("ambiguous")))).toThrow(expect.objectContaining({ code: "unavailable" }));
  expect(readFileSync(projectsPath(f.paths))).toEqual(before);
});

test("reserve legacy absent IDs before allocation and retire a checkout whose directory is gone", async () => {
  const f = await fixture();
  f.registry().reserveAbsentProjects(["prj_old", project]);
  expect(() => f.coordinator().reserve("prj_old", "runtime")).toThrow(expect.objectContaining({ code: "project_removed" }));
  await expect(addProject(f.paths, f.checkout, "prj_old")).rejects.toThrow("project id is unavailable");
  rmSync(f.checkout, { recursive: true });
  expect(f.coordinator().apply(f.identity.authenticateCommand(f.request("missing-checkout")))).toMatchObject({ removed: true });
});

test("changing writer enrollment drops old preparations and keeps old committed IDs retired", async () => {
  const f = await fixture();
  const registry = f.registry();
  const retired = join(f.paths.home, "retired");
  mkdirSync(retired);
  await addProject(f.paths, retired, "prj_retired");
  const coordinator = f.coordinator();
  expect(coordinator.apply(f.identity.authenticateCommand(f.request("remove-former", { project: "prj_retired" }))))
    .toMatchObject({ outcome: "accepted", removed: true });
  const request = f.request("prepare-former");
  const { ckpt: _, ...body } = f.identity.authenticateCommand(request).body;
  registry.changeRetirements((projects, state) => {
    const row = projects.find(entry => entry.id === project)!;
    state.entries.push({ phase: "prepared", account: f.identity.account, project, path: row.path,
      addedAt: row.addedAt, request, digest: commandDigest(body) });
    return { changed: true, result: undefined };
  });
  registry.reserveAbsentProjects(["prj_missing"], { account: f.identity.account, machine: f.peer.device });
  expect(registry.retirementSnapshot().retirement).toEqual({ reserved: ["prj_retired", "prj_missing"], entries: [] });
  expect(registry.resolve(project)?.path).toBe(f.checkout);
  await expect(addProject(f.paths, retired, "prj_retired")).rejects.toThrow("project id is unavailable");
});

test("only a new signed discovery generation can register the retired root", async () => {
  const f = await fixture(false);
  const reg = f.registry();
  const candidate = { path: f.checkout, name: "Fixture", lastUsedAt: 1, runtimes: ["codex" as const], remote: null, branch: null };
  const sent: DiscoveryEnvelope[] = [];
  const publisher = () => {
    const p = new InventoryPublisher({
      name: "Fixture", allowLegacyAccountKey: true,
      inventory: { refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
        quotaSink: () => () => {}, accountFor: () => "" },
      projects: () => reg.list().map(row => ({ id: row.id, name: row.name })),
      registeredPaths: () => reg.list().map(row => row.path),
      candidates: async () => [candidate],
      candidateGeneration: path => reg.candidateGeneration(path),
    }, f.identity, f.store.log.db, envelope => { sent.push(envelope); return true; }, () => f.control.now);
    p.acceptGrant(f.grant);
    return p;
  };
  const publish = async (p: InventoryPublisher) => {
    await p.refreshProjects();
    const seq = p.publish()!.seq;
    p.stored(seq);
    return openDiscovery(sent.at(-1), { list: f.identity.list, accountKeys: f.keyring });
  };
  const inventory = publisher();
  const before = await publish(inventory);
  const old = readDiscoveredProjects(before.inventory.discovered)![0]!.candidate;
  expect(inventory.resolveProjectCandidate(old)).toBe(f.checkout);
  await addProject(f.paths, f.checkout, project);

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const slow = new FileProjectRegistry(projectsPath(f.paths), { env: { HOME: tmpdir() }, async run(argv, options) {
    started.resolve();
    await release.promise;
    return runArgv(argv, options);
  } });
  const adding = slow.addCandidate(f.checkout, () => {
    if (inventory.resolveProjectCandidate(old) !== f.checkout) throw new ProtocolError("unknown_candidate", "fixture stale candidate");
  });
  await started.promise;
  try {
    expect(f.coordinator().apply(f.identity.authenticateCommand(f.request("retire")))).toMatchObject({ removed: true });
    expect(inventory.resolveProjectCandidate(old)).toBeUndefined();
    expect(await inventory.nativeImportCandidates()).toEqual([]);
  } finally { release.resolve(); }
  await expect(adding).rejects.toMatchObject({ code: "unknown_candidate" });
  const restarted = publisher();
  const after = await publish(restarted);
  expect(after.envelope.seq).toBeGreaterThan(before.envelope.seq);
  expect(after.inventory.projects ?? []).toEqual([]);
  const fresh = readDiscoveredProjects(after.inventory.discovered)![0]!.candidate;
  expect(fresh).not.toBe(old);
  expect(restarted.resolveProjectCandidate(old)).toBeUndefined();
  expect(restarted.resolveProjectCandidate(fresh)).toBe(f.checkout);
  expect(await reg.addCandidate(f.checkout, () => {
    if (restarted.resolveProjectCandidate(fresh) !== f.checkout) throw new Error("unadvertised candidate");
  })).toEqual({ id: "prj_checkout-2", duplicate: false });
});
