import { expect, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildCommand, buildTerminalMessage, Keyring, openCommand, openDiscovery, openTerminalMessage } from "@bosun/identity";
import { parseProjectRemoveResult, terminalEnvelopeId, terminalHandle, type TerminalRequest } from "@bosun/protocol";
import type { DiscoveryOptions } from "../inventory/discovery.ts";
import type { RelayMessage } from "../relay-client.ts";
import { fixture, until, type Fixture } from "../testing/e2e.ts";
import { addProject, FileProjectRegistry, projectsPath, StaticProjectRegistry } from "./registry.ts";
import { bosunPaths } from "../config.ts";
import { prepareImportContext } from "../native-history/continuation.ts";
import { terminalDirectory } from "../terminal/cwd.ts";
import { readLocalTerminalPolicy } from "../terminal/policy.ts";
import { ThreadWriter } from "../writer.ts";
import { writeSession } from "./testkit.ts";

const discovery: DiscoveryOptions = {
  name: "Retirement fixture",
  inventory: { refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
    quotaSink: () => () => {}, accountFor: () => "" },
};

function watchInventory(f: Fixture) {
  const keys = new Keyring(f.account);
  keys.add(f.accountMaterial);
  f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
  return () => {
    const row = f.client.inbox.findLast(message => message.t === "disc" && message.author === f.machine.device);
    return row && openDiscovery(row, { list: f.client.list, accountKeys: keys });
  };
}

test("a daemon without a durable project registry omits removal support", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const paths = bosunPaths(f.dir);
    mkdirSync(join(f.dir, "checkout"));
    const { id } = await addProject(paths, join(f.dir, "checkout"));
    const projects = new FileProjectRegistry(projectsPath(paths));
    await f.bosund({ projects: new StaticProjectRegistry([{ id, path: join(f.dir, "checkout") }]), discovery });
    expect(await f.client.call({ op: "project_remove", project: id, expiresAt: Date.now() + 60_000 }))
      .toMatchObject({ outcome: "rejected", reason: "unsupported_op" });
    const latest = watchInventory(f);
    await until(() => latest() !== undefined);
    expect(latest()?.inventory).not.toHaveProperty("projectRemoval");
    expect(projects.resolve(id)).toBeDefined();
    expect(projects.retirementSnapshot().retirement.entries).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("signed removal persists the exact receipt, fences new work, and retries a lost inventory acknowledgment", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const paths = bosunPaths(f.dir);
    const checkout = join(f.dir, "checkout");
    mkdirSync(checkout);
    const { id: project } = await addProject(paths, checkout);
    const projects = new FileProjectRegistry(projectsPath(paths));
    const opts = { projects, discovery } as const;
    let now = Date.now();
    const original = await f.bosund({ ...opts, now: () => now });
    const create = { op: "thread_create", ...f.newThread(), project, runtime: "fake", mode: "approval_required" };
    const created = await f.client.command(create);
    expect(await f.client.result(created)).toMatchObject({ outcome: "accepted" });

    const latest = watchInventory(f);
    await until(() => latest()?.inventory.projects?.some(row => row.id === project) === true);
    const before = latest()!.envelope.seq;
    const receiver = original.bosund as unknown as { onMessage(msg: RelayMessage): void };
    const receive = receiver.onMessage.bind(receiver);
    const delayed: RelayMessage[] = [];
    const hold = spyOn(receiver, "onMessage").mockImplementation(msg => {
      if (msg.t === "disc_stored") delayed.push(msg);
      else receive(msg);
    });
    const body = { op: "project_remove", project, expiresAt: now + 30_000 };
    const replyTo = await f.client.command(body);
    const reply = await f.client.result(replyTo);
    expect(reply).toMatchObject({ outcome: "accepted", project });
    const known = original.store.ledger(f.client.keys.device, replyTo)!;
    const opened = openCommand(JSON.parse(known.result!), { list: f.client.list, me: f.client.keys });
    expect(parseProjectRemoveResult(opened.body, { id: replyTo, project }))
      .toMatchObject({ outcome: "accepted", disposition: "applied", removed: true, already: false });
    expect(JSON.stringify(opened.body)).not.toContain(checkout);
    expect(original.store.thread(create.thread)?.project).toBe(project);
    expect(await f.client.call(create)).toMatchObject({ outcome: "rejected", reason: "project_removed" });
    expect(await f.client.call({ op: "thread_create", ...f.newThread(), project, runtime: "fake" }))
      .toMatchObject({ outcome: "rejected", reason: "project_removed" });
    await until(() => delayed.length > 0);
    expect(projects.retirementSnapshot().retirement.entries[0]).toMatchObject({ phase: "cleaned", publicationDue: true });
    receive({ v: 0, t: "disc_stored", account: f.account, author: f.machine.device, seq: before });
    expect(projects.retirementSnapshot().retirement.entries[0]).toMatchObject({ publicationDue: true });
    await until(() => (latest()?.envelope.seq ?? 0) > before, 3000, "post-removal signed inventory");
    expect(latest()?.inventory.projects ?? []).toEqual([]);
    expect(latest()?.inventory.projectRemoval).toBe(true);
    const firstRemoved = latest()!.envelope.seq;
    now += 30_000;
    original.bosund.projectsChanged();
    await until(() => (latest()?.envelope.seq ?? 0) > firstRemoved, 3000, "same-session inventory retry");
    expect(projects.retirementSnapshot().retirement.entries[0]).toMatchObject({ publicationDue: true });

    // The removal result replays after the original deadline. A different op cannot claim the same id.
    now += 31_000;
    const deliver = (operation: Record<string, unknown> & { op: string }) => original.bosund.handleCommand({ ...buildCommand({
      list: f.client.list, from: f.client.keys, to: f.machine.device, id: replyTo, body: operation,
    }) });
    await deliver({ ...create, ...f.newThread() });
    expect(f.logs.some(line => line.includes(`id=${replyTo} `) && line.includes("id_reused"))).toBe(true);
    await deliver(body);
    expect(original.store.ledger(f.client.keys.device, replyTo)?.result).toBe(known.result);

    hold.mockRestore();
    await original.bosund.stop();
    const withoutDiscovery = await f.bosund({ projects, now: () => now });
    expect(await f.client.call({ op: "send", thread: create.thread, text: "remain read-only", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "project_removed" });
    expect(await f.client.call({ op: "permission_mode_set", thread: create.thread, mode: "read_only" }))
      .toMatchObject({ outcome: "rejected", reason: "project_removed" });
    await withoutDiscovery.bosund.stop();
    await f.bosund({ ...opts, now: () => now });
    await until(() => {
      const receipt = projects.retirementSnapshot().retirement.entries[0];
      return receipt?.phase === "cleaned" && !receipt.publicationDue;
    }, 3000, "restarted discovery acknowledgment");
    const absent = await f.client.command({ ...body, expiresAt: now + 30_000 });
    await f.client.result(absent);
    expect(parseProjectRemoveResult(f.client.replies.get(absent)![0]!.body, { id: absent, project }))
      .toMatchObject({ removed: false, already: true });
    expect(f.client.alerts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("pending runtime work prevents removal and the retired thread stays read-only", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const paths = bosunPaths(f.dir);
    const checkout = join(f.dir, "checkout");
    mkdirSync(checkout);
    const { id: project } = await addProject(paths, checkout);
    const projects = new FileProjectRegistry(projectsPath(paths));
    const { store } = await f.bosund({ projects, discovery });
    const thread = await f.createThread("fake", { project });
    const run = (await f.client.call({ op: "send", thread, text: "hold on", delivery: "new" })).run!;
    const queued = await f.client.call({ op: "send", thread, text: "queued work", delivery: "queue" });
    expect(queued).toMatchObject({ outcome: "accepted", disposition: "queued" });
    const remove = () => f.client.call({ op: "project_remove", project, expiresAt: Date.now() + 30_000 });
    expect(await remove()).toMatchObject({ outcome: "rejected", reason: "busy" });
    expect(projects.resolve(project)?.path).toBe(checkout);
    await f.client.call({ op: "queue_edit", thread, queuedItem: queued.item, cancel: true });
    await f.client.call({ op: "interrupt", thread, run });
    await f.client.waitFor(thread, body => body.item === run && body.status === "interrupted");
    expect(await remove()).toMatchObject({ outcome: "accepted", project });
    expect(store.thread(thread)?.project).toBe(project);
    expect(await f.client.call({ op: "send", thread, text: "new work", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "project_removed" });
  } finally {
    await f.cleanup();
  }
});

test("legacy threads remain read-only when their project ID now names a different checkout", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const paths = bosunPaths(f.dir);
    const checkout = join(f.dir, "checkout");
    const changed = join(f.dir, "other-checkout");
    mkdirSync(checkout);
    mkdirSync(changed);
    const { id: project } = await addProject(paths, checkout);
    const projects = new FileProjectRegistry(projectsPath(paths));
    const first = await f.bosund({ projects, discovery });
    const thread = await f.createThread("fake", { project });
    await first.bosund.stop();
    projects.changeRetirements(rows => {
      rows.find(row => row.id === project)!.path = changed;
      return { changed: true, result: undefined };
    });
    await f.bosund({ projects });
    expect(await f.client.call({ op: "send", thread, text: "no project handoff", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "unavailable" });
    expect(f.adapters).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
});

async function regroupedImport(f: Fixture) {
  const checkout = join(f.dir, "checkout");
  const runtimeHome = join(f.dir, "runtime-home");
  mkdirSync(checkout);
  const settled = Date.now() - 15 * 60_000;
  writeSession(join(runtimeHome, ".claude", "projects", "fixture", "session.jsonl"), [{
    type: "user", sessionId: "fixture", cwd: checkout, timestamp: new Date(settled).toISOString(),
    message: { role: "user", content: "Fixture history" },
  }], settled);
  const env = { HOME: runtimeHome, BOSUN_HOME: join(f.dir, "state") };
  const projects = new FileProjectRegistry(projectsPath(bosunPaths(f.dir)), { env });
  const { bosund, store, identity } = await f.bosund({ projects, discovery, nativeHistoryEnv: env, nativeHistoryEnabled: true });
  await until(() => store.threads().length === 1, 5000, "native import");
  const sourceThread = store.threads()[0]!.thread;
  const registration = await projects.add(checkout);
  if (!registration.ok) throw new Error("Fixture project did not register");
  const project = registration.project.id;
  bosund.projectsChanged();
  await until(() => store.item(sourceThread, "itm_import_project_changed")?.data.project === project, 5000, "signed regroup");
  return { bosund, store, identity, checkout, projects, project, sourceThread };
}

test("a prepared import fences its verified source and the retired source cannot continue", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const { store, identity, checkout, projects, project, sourceThread } = await regroupedImport(f);
    const otherCheckout = join(f.dir, "other-checkout");
    mkdirSync(otherCheckout);
    const other = await projects.add(otherCheckout);
    if (!other.ok) throw new Error("Fixture destination did not register");
    const prepared = { ...f.newThread(), project: other.project.id };
    const writer = new ThreadWriter(sourceThread, store, identity, () => {});
    const pin = terminalDirectory(otherCheckout);
    if (!pin) throw new Error("Fixture destination did not pin");
    const continuation = prepareImportContext(store, identity, writer, {
      ...prepared, workspace: { cwd: pin, checkout: pin, registration: pin },
    });
    store.durable(() => store.prepareThread({ ...prepared, cwd: otherCheckout, runtime: "claude",
      mode: "read_only", model: null, createdAt: Date.now(), continuation }));
    expect(await f.client.call({ op: "project_remove", project, expiresAt: Date.now() + 30_000 }))
      .toMatchObject({ outcome: "rejected", reason: "busy" });
    expect(store.preparedThread(prepared.thread)?.continuation?.sourceThread).toBe(sourceThread);
    store.durable(() => store.clearThreadPrepare(prepared.thread));
    expect(await f.client.call({ op: "project_remove", project, expiresAt: Date.now() + 30_000 }))
      .toMatchObject({ outcome: "accepted", project });
    const destination = await projects.add(checkout);
    if (!destination.ok) throw new Error("Fixture project did not re-register");
    expect(destination.project.id).not.toBe(project);
    expect(await f.client.call({ op: "thread_continue_import", ...f.newThread(), sourceThread,
      project: destination.project.id, method: "context" }))
      .toMatchObject({ outcome: "rejected", reason: "project_removed" });
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("migration reserves absent registrations still referenced by a signed import group", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const { bosund, checkout, projects, project } = await regroupedImport(f);
    await bosund.stop();
    projects.changeRetirements(rows => {
      const position = rows.findIndex(row => row.id === project);
      rows.splice(position, 1);
      return { changed: true, result: undefined };
    });
    expect(projects.retirementSnapshot().retirement.reserved).toEqual([]);
    await f.bosund({ projects });
    expect(projects.retirementSnapshot().retirement.reserved).toContain(project);
    expect(await projects.add(checkout, { id: project })).toMatchObject({ ok: false, reason: "invalid_id" });
  } finally {
    await f.cleanup();
  }
}, 20_000);

test("startup repairs a missing genesis only for a legacy thread bound to the live checkout", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const paths = bosunPaths(f.dir);
    const checkout = join(f.dir, "checkout");
    const oldCheckout = join(f.dir, "old-checkout");
    mkdirSync(checkout);
    mkdirSync(oldCheckout);
    const { id: project } = await addProject(paths, checkout);
    const projects = new FileProjectRegistry(projectsPath(paths));
    const first = await f.bosund({ projects, discovery });
    const valid = f.newThread();
    const stale = f.newThread();
    first.store.durable(() => {
      for (const { binding, cwd } of [{ binding: valid, cwd: checkout }, { binding: stale, cwd: oldCheckout }]) {
        first.identity.createThreadKey(binding.thread, binding.nonce);
        first.store.createThread({ thread: binding.thread, runtime: "fake", project, cwd,
          mode: "read_only", model: null }, Date.now());
      }
    });
    expect(first.store.lastEnvelope(valid.thread)).toBeNull();
    await first.bosund.stop();
    const restarted = await f.bosund({ projects, discovery });
    await until(() => restarted.store.item(valid.thread, "itm_thread")?.kind === "thread", 5_000, "repaired genesis");
    expect(restarted.store.item(valid.thread, "itm_thread")?.data.project).toMatchObject({ id: project, path: checkout });
    expect(restarted.store.lastEnvelope(stale.thread)).toBeNull();
    expect(await f.client.call({ op: "send", thread: stale.thread, text: "requires a valid checkout", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "unavailable" });
  } finally {
    await f.cleanup();
  }
}, 20_000);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "a live terminal prevents project removal and a fresh open for its retired registration is refused",
  async () => {
    const f = await fixture({ signedRelay: true, activatedAccountKey: true });
    try {
      const paths = bosunPaths(f.dir);
      const checkout = join(f.dir, "checkout");
      mkdirSync(checkout);
      const { id: project } = await addProject(paths, checkout);
      const projects = new FileProjectRegistry(projectsPath(paths));
      await f.bosund({ projects, discovery,
        terminalAccess: () => readLocalTerminalPolicy(join(f.dir, "terminal-policy.json")) });
      const thread = await f.createThread("fake", { project });
      const latest = watchInventory(f);
      await until(() => latest()?.inventory.terminalInstance !== undefined, 5_000, "terminal inventory");
      const binding = { thread, project, machine: f.machine.device, epoch: 0,
        terminal: terminalHandle(), instance: latest()!.inventory.terminalInstance! };
      const send = (request: TerminalRequest) => {
        const id = terminalEnvelopeId();
        f.client.ws!.send(buildTerminalMessage(f.client.list, f.client.keys, f.machine.device, request, id));
        return id;
      };
      const frames = () => f.client.inbox.filter(row => row.t === "device_direct")
        .map(row => openTerminalMessage(row, f.client.list, f.client.keys).body);
      const reply = (id: string) => frames().find(body =>
        body.op === "terminal_output" && "replyTo" in body && body.replyTo === id);
      const open = (terminal: string) => send({ ...binding, terminal, op: "terminal_open",
        cols: 80, rows: 24, expiresAt: Date.now() + 9_000 });
      const id = open(binding.terminal);
      await until(() => reply(id) !== undefined, 5_000, "terminal open");
      const opened = reply(id);
      if (!opened || !("attachment" in opened)) throw new Error("Terminal did not attach");
      const remove = () => f.client.call({ op: "project_remove", project, expiresAt: Date.now() + 30_000 });
      expect(await remove()).toMatchObject({ outcome: "rejected", reason: "busy" });

      send({ ...binding, op: "terminal_close", attachment: opened.attachment, seq: 0, expiresAt: Date.now() + 9_000 });
      await until(() => frames().some(body => body.op === "terminal_exit"), 5_000, "terminal exit");
      expect(await remove()).toMatchObject({ outcome: "accepted", project });
      const retiredOpen = open(terminalHandle());
      await until(() => reply(retiredOpen) !== undefined, 5_000, "retired project terminal open");
      expect(reply(retiredOpen)).toMatchObject({ error: "project_removed" });
    } finally {
      await f.cleanup();
    }
  }, 30_000,
);

test("restart retries committed terminal cleanup without changing an acknowledged indeterminate result", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const paths = bosunPaths(f.dir);
    const checkout = join(f.dir, "checkout");
    mkdirSync(checkout);
    const { id: project } = await addProject(paths, checkout);
    const projects = new FileProjectRegistry(projectsPath(paths));
    const grants = join(paths.home, "terminal-access.json");
    writeFileSync(grants, "corrupt fixture", { mode: 0o600 });
    const opts = { projects, discovery } as const;
    let now = Date.now();
    const original = await f.bosund({ ...opts, now: () => now });
    const replyTo = await f.client.command({ op: "project_remove", project, expiresAt: now + 30_000 });
    expect(await f.client.result(replyTo)).toMatchObject({ outcome: "indeterminate", reason: "delivery_unknown" });
    expect(projects.resolve(project)).toBeUndefined();
    expect(await f.client.call({ op: "project_remove", project, expiresAt: now + 30_000 }))
      .toMatchObject({ reason: "busy" });
    const known = original.store.ledger(f.client.keys.device, replyTo)!.result;
    await original.bosund.stop();

    now += 31_000;
    writeFileSync(grants, JSON.stringify({ [project]: [f.client.keys.device] }));
    const restarted = await f.bosund({ ...opts, now: () => now });
    await until(() => projects.retirementSnapshot().retirement.entries[0]?.phase === "cleaned");
    expect(await Bun.file(grants).json()).toEqual({});
    expect(projects.retirementSnapshot().retirement.entries[0]).toMatchObject({ phase: "cleaned", result: "unknown" });
    expect(restarted.store.ledger(f.client.keys.device, replyTo)?.result).toBe(known);
  } finally {
    await f.cleanup();
  }
});

test("a failed sealed result write leaves the command recoverable from its durable receipt", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const paths = bosunPaths(f.dir);
    const checkout = join(f.dir, "checkout");
    mkdirSync(checkout);
    const { id: project } = await addProject(paths, checkout);
    const projects = new FileProjectRegistry(projectsPath(paths));
    const opts = { projects, discovery } as const;
    let now = Date.now();
    const original = await f.bosund({ ...opts, now: () => now });
    const fault = spyOn(original.store, "recordCommand").mockImplementation(() => {
      throw new Error("injected command ledger failure");
    });
    const replyTo = await f.client.command({ op: "project_remove", project, expiresAt: now + 30_000 });
    const sender = f.client.keys.device;
    await until(() => fault.mock.calls.length > 0, 3000, "failed durable write");
    expect(original.store.ledger(sender, replyTo)).toBeNull();
    expect(original.store.pendingCommand(sender, replyTo)?.progress).toMatchObject({
      kind: "final", result: { removed: true, already: false },
    });
    expect(f.client.results.has(replyTo)).toBe(false);
    expect(projects.resolve(project)).toBeUndefined();
    fault.mockRestore();
    await original.bosund.stop();

    now += 31_000;
    const restarted = await f.bosund({ ...opts, now: () => now });
    await f.client.result(replyTo);
    const { body } = openCommand(JSON.parse(restarted.store.ledger(sender, replyTo)!.result!), { list: f.client.list, me: f.client.keys });
    expect(parseProjectRemoveResult(body, { id: replyTo, project })).toMatchObject({ removed: true, already: false });
    expect(projects.retirementSnapshot().retirement.entries).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});
