import { expect, test } from "bun:test";
import { buildGrant, committedAccountKey, deviceSigner, keyActiveEntry, Keyring, openDiscovery, readNativeImportReport, readProjectSummaries } from "@bosun/identity";
import { mkdir, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { FileProjectRegistry } from "../projects/registry.ts";
import { T3PublicationQueue } from "../t3/publication.ts";
import { fixture, until } from "../testing/e2e.ts";
import { stageNativeHistory } from "./staging.ts";
import { summarize } from "../../../client/src/data/record-view.ts";
import { summarizeCachedThread } from "../../../client/src/data/cached.ts";

test("live consent gates sealed native history publication and preserves grants through restart", async () => {
  const f = await fixture({ signedRelay: true });
  try {
    const home = join(f.dir, "fixture-home");
    const cwd = join(home, "working-copy");
    const project = join(home, ".claude", "projects", "working-copy");
    await mkdir(cwd, { recursive: true });
    await mkdir(project, { recursive: true });
    const transcript = join(project, "fixture.jsonl");
    const text = "Private fixture prompt for signed native history";
    const settled = (Date.now() - 11 * 60_000) / 1000;
    const write = async (content: string) => {
      await Bun.write(transcript, JSON.stringify({
        type: "user", sessionId: "fixture-native-session", cwd, timestamp: new Date().toISOString(),
        message: { role: "user", content },
      }) + "\n");
      await utimes(transcript, settled, settled);
    };
    await write(text);
    const env = { HOME: home, BOSUN_HOME: join(f.dir, "state") };
    const projects = new FileProjectRegistry(join(f.dir, "projects.json"), { env });
    expect(await projects.add(cwd)).toMatchObject({ ok: true });
    const { keys, list } = f.client;
    const material = committedAccountKey(f.account, f.accountMaterial);
    for (const recipient of [{ id: f.machine.device, box: f.machine.box.publicKey },
      { id: f.peer.device, box: f.peer.box.publicKey },
      { id: keys.device, box: keys.box.publicKey }, { id: f.account, box: list.accountKeys.rbox }]) {
      const grant = buildGrant(material, recipient, keys, list);
      f.client.ws!.send(JSON.stringify(grant));
      await until(() => f.client.inbox.some(message => message.t === "granted" && message.to === recipient.id), 3000, "account key grant");
    }
    const activation = keyActiveEntry(list, deviceSigner(keys), material.key, Date.now());
    list.append(activation);
    await f.client.publish(activation);
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    await until(() => f.client.inbox.some(message => message.t === "discs_end"), 3000, "discovery subscription");
    const options = { nativeHistoryEnv: env, nativeHistoryEnabled: false, projects, discovery: { name: "Import fixture", inventory: {
      refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
      quotaSink: () => () => {}, accountFor: () => "unknown",
    } } };
    const first = await f.bosund(options);
    await until(() => f.client.inbox.some(message => message.t === "disc" && message.author === f.machine.device),
      3000, "initial signed discovery without import");
    expect(first.store.threads()).toHaveLength(0);
    first.bosund.setNativeHistoryConsent(true);
    await until(() => first.store.threads().length === 1, 3000, "native history publication");
    const thread = first.store.threads()[0]!.thread;
    await f.follow(thread);
    await f.client.waitFor(thread, body => body.data.text === text, "sealed native transcript");
    expect(f.client.bodies(thread)[0]).toMatchObject({
      native: { provider: "claude", thread: "fixture-native-session" },
      data: { importedFrom: { source: "claude", sessionId: "fixture-native-session" }, mode: "read_only",
        readOnly: true, cwd, group: { kind: "project", id: "prj_working-copy" },
        project: { id: "prj_working-copy", path: cwd } },
    });
    expect(summarize(thread, f.machine.device, f.client.bodies(thread))).toMatchObject({
      imported: { data: { importedFrom: { source: "claude", sessionId: "fixture-native-session" },
        group: { kind: "project", id: "prj_working-copy" } } },
      location: { projectId: "prj_working-copy", mode: "只读" },
    });
    expect(summarize(thread, f.peer.device, f.client.bodies(thread)).imported).toBeNull();
    const canonical = f.client.bodies(thread)[0]!;
    const candidateHeader = { ...canonical, data: { ...canonical.data, project: null,
      group: { kind: "candidate", candidate: "cand_" + "a".repeat(26) } } };
    const cached = summarizeCachedThread({ id: thread, machineId: f.machine.device,
      projectId: "prj_working-copy", header: candidateHeader, archived: false });
    expect(cached.location).toMatchObject({ projectId: "prj_working-copy", project: "prj_working-copy" });
    expect(cached.updatedAt).toBe((canonical.data.importedFrom as { updatedAt: number }).updatedAt);
    const head = first.store.log.head(thread)!.seq;
    await until(() => first.store.uplink(thread).seq === head, 3000, "native history acknowledged");
    expect(JSON.stringify(first.store.envelopeAt(thread, 0, 2))).not.toContain(text);
    expect(await f.client.call({ op: "send", thread, text: "read-only", delivery: "new" }))
      .toMatchObject({ outcome: "rejected", reason: "read_only_thread" });
    expect(f.adapters).toHaveLength(0);
    expect(f.logs.join("\n")).not.toContain(text);
    const ring = new Keyring(f.account);
    ring.add(material);
    const report = () => f.client.inbox.filter(message => message.t === "disc" && message.author === f.machine.device)
      .map(envelope => readNativeImportReport(openDiscovery(envelope, { list, accountKeys: ring }).inventory.nativeImport))
      .find(value => value !== null);
    await until(() => report() !== undefined, 3000, "sealed discovery import report");
    expect(report()).toMatchObject({ groups: [{ project: "prj_working-copy", sessions: 1 }],
      skipped: 0, errors: 0, overflow: 0, candidateMatched: 0 });
    const discoveryCount = f.client.inbox.filter(message => message.t === "disc" && message.author === f.machine.device).length;
    first.bosund.setNativeHistoryConsent(false);
    await until(() => f.client.inbox.filter(message => message.t === "disc" && message.author === f.machine.device).length > discoveryCount,
      3000, "sealed discovery updated after revocation");
    const revocation = f.client.inbox.filter(message => message.t === "disc" && message.author === f.machine.device).at(-1)!;
    expect(openDiscovery(revocation, { list, accountKeys: ring }).inventory.nativeImport).toBeUndefined();
    await write("A rewritten source prefix stays outside the historical snapshot");
    const newTranscript = join(project, "new.jsonl");
    await Bun.write(newTranscript, JSON.stringify({
      type: "user", sessionId: "unregistered-session", cwd: join(home, "other"),
      timestamp: new Date().toISOString(), message: { role: "user", content: "New session" },
    }) + "\n");
    await utimes(newTranscript, settled, settled);
    // Simulate rows staged immediately before the daemon applied the local revocation.
    expect(await stageNativeHistory(first.store, { account: f.account, machine: f.machine.device,
      accountKey: material, projects, env, eligible: () => true })).toMatchObject({ sessions: 1, complete: true });
    await first.bosund.stop();
    first.store.close();
    const restarted = await f.bosund(options);
    expect(restarted.store.threads()).toHaveLength(1);
    await f.follow(thread);
    await f.client.waitFor(thread, body => body.data.text === text, "history remains available under existing grants");
    restarted.bosund.setNativeHistoryConsent(true);
    await until(() => restarted.store.threads().length === 2, 3000, "new native history after restart");
    const unregistered = restarted.store.threads().find(item => item.thread !== thread)!.thread;
    expect(restarted.store.item(unregistered, "itm_thread")?.data).toMatchObject({
      machine: f.machine.device, project: null, importedFrom: { sessionId: "unregistered-session" },
    });
    expect(restarted.store.log.head(thread)!.seq).toBe(head);
  } finally {
    await f.cleanup();
  }
});

test("published unassociated native history follows a later registration without its transcript", async () => {
  const f = await fixture({ signedRelay: true, activatedAccountKey: true });
  try {
    const home = join(f.dir, "fixture-home");
    const cwd = join(home, "working-copy");
    const history = join(home, ".claude", "projects", "working-copy");
    const transcript = join(history, "fixture.jsonl");
    await mkdir(cwd, { recursive: true });
    await mkdir(history, { recursive: true });
    const at = Date.now() - 15 * 60_000;
    const text = "History with no project at import time";
    await Bun.write(transcript, JSON.stringify({
      type: "user", sessionId: "late-registration", cwd, timestamp: new Date(at).toISOString(),
      message: { role: "user", content: text },
    }) + "\n");
    await utimes(transcript, at / 1000, at / 1000);

    const env = { HOME: home, BOSUN_HOME: join(f.dir, "state") };
    const projects = new FileProjectRegistry(join(f.dir, "projects.json"), { env });
    const options = { nativeHistoryEnv: env, projects, discovery: { name: "Import fixture", inventory: {
      refreshRuntimes: async () => [], inventory: () => [], rateLimits: () => [],
      quotaSink: () => () => {}, accountFor: () => "unknown",
    } } };
    const ring = new Keyring(f.account);
    ring.add(committedAccountKey(f.account, f.accountMaterial));
    const discovery = () => {
      const envelope = f.client.inbox.findLast(message => message.t === "disc" && message.author === f.machine.device);
      if (envelope) return openDiscovery(envelope, { list: f.client.list, accountKeys: ring }).inventory;
    };
    const report = () => readNativeImportReport(discovery()?.nativeImport);
    f.client.ws!.send(JSON.stringify({ v: 0, t: "discs", account: f.account }));
    await until(() => f.client.inbox.some(message => message.t === "discs_end"), 3000, "discovery subscription");
    const first = await f.bosund({ ...options, nativeHistoryEnabled: true });
    await until(() => first.store.threads().length === 1, 3000, "unassociated import created");
    const thread = first.store.threads()[0]!.thread;
    await f.follow(thread);
    await f.client.waitFor(thread, body => body.data.text === text, "unassociated history reached client");
    const header = f.client.bodies(thread)[0]!;
    expect(header).toMatchObject({ item: "itm_thread", status: "completed", data: {
      machine: f.machine.device, cwd, project: null, group: { kind: "none" }, readOnly: true,
    } });
    const original = first.store.envelopeAt(thread, 0, 1);
    const head = first.store.log.head(thread)!;
    await until(() => first.store.uplink(thread).seq === head.seq, 3000, "native history acknowledged");
    const queue = new T3PublicationQueue(first.store.log.db);
    const staged = queue.writerThreads().find(row => row.writer_thread === thread)!;
    expect(queue.records(staged.staged_thread, 0, 1)).toEqual([]);
    await until(() => report()?.groups.some(group => group.project === null) === true, 3000, "unassociated import report");
    expect(report()).toMatchObject({ groups: [{ project: null, sessions: 1 }], candidateMatched: 0 });
    await unlink(transcript);

    await first.bosund.stop();
    first.store.close();
    const restarted = await f.bosund({ ...options, nativeHistoryEnabled: false });
    const project = "prj_late_registration";
    expect(await projects.add(cwd, { id: project })).toMatchObject({ ok: true, project: { id: project } });
    await until(() => readProjectSummaries(discovery()?.projects).some(row => row.id === project), 5000, "signed registration inventory");
    expect(discovery()?.nativeImport).toBeUndefined();
    expect(restarted.store.log.head(thread)).toEqual(head);
    expect(restarted.store.item(thread, "itm_import_project_changed")).toBeNull();

    restarted.bosund.setNativeHistoryConsent(true);
    const notice = await f.client.waitFor(thread, body => body.item === "itm_import_project_changed", "sealed project reassociation");
    expect(notice).toMatchObject({ kind: "notice", status: "completed" });
    expect(notice.data).toEqual({ code: "import_project_changed", project });
    await until(() => report()?.groups.some(group => group.project === project) === true, 3000, "reassociated import report");
    expect(report()).toMatchObject({ groups: [{ project, sessions: 1 }], candidateMatched: 0 });
    expect(restarted.store.threads().map(item => item.thread)).toEqual([thread]);
    expect(restarted.store.envelopeAt(thread, 0, 1)).toEqual(original);
    expect(f.client.bodies(thread).filter(body => body.item === "itm_import_project_changed")).toHaveLength(1);
    expect(summarize(thread, f.machine.device, f.client.bodies(thread)).location.projectId).toBe(project);
    expect(f.adapters).toHaveLength(0);
  } finally {
    await f.cleanup();
  }
}, 12_000);
