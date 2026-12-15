import { describe, expect, test } from "bun:test";
import { openSealedBox, sha256 } from "@bosun/crypto";
import { buildCommand, buildDiscovery, DeviceList, Keyring, newThread, openCommand, openDiscovery, parseCheckpoint, threadIdOf } from "@bosun/identity";
import { b64u, commandDigest, fromB64u, MAX_TERMINAL_POLICY_TTL_MS, parseRecordBody, ProtocolError, sourceHash, terminalHandle, type CommandEnvelope, type DiffTokens, type RecordBody } from "@bosun/protocol";
import { fileChanges } from "../../apps/bosund/src/adapters/claude/map.ts";
import { CommandClient, type CommandConnection, type CommandIdentity, type ResultReceipt } from "../../apps/client/src/commands/client.ts";
import { SignedCommandDataSource } from "../../apps/client/src/commands/data-source.ts";
import { ImportContinuation } from "../../apps/client/src/commands/import-continuation.ts";
import { resultCommandId } from "../../apps/client/src/commands/result.ts";
import { ComposerDraftJournal } from "../../apps/client/src/data/composer-draft-journal.ts";
import { diffReplyText, reviewableChange, type LiveDiffReply } from "../../apps/client/src/data/live-diff-notes.ts";
import { MachineDirectory } from "../../apps/client/src/data/machine-directory.ts";
import { timelineItem } from "../../apps/client/src/data/record-view.ts";
import type { DataSource } from "../../apps/client/src/data/source.ts";
import type { DataEvent, ThreadSnapshot } from "../../apps/client/src/data/types.ts";

import { parseCommand, validText } from "../../apps/account/src/wire.ts";
import { account, ACCOUNT_KEY, ACTIVE, fixtureEntries, mac, mini, phone, vm } from "../../packages/identity/src/fixture.ts";

const THREAD = "thr_client";
const CHILD = "thr_child";
const RUN = "run_1";
const TASK = "tsk_1";
const ATTEMPT = "tsk_1.a2";
const CHILD_PARENT = { thread: THREAD, task: TASK, attempt: ATTEMPT };
const TASK_DATA = {
  state: "waiting_input", task: TASK, attempt: ATTEMPT, childThread: CHILD,
  target: { machine: vm.device }, pending: { question: "itm_q" },
};
const BIND = "test-bind";
const FUTURE = 4_000_000_000_000;

function record(item: string, kind: RecordBody["kind"], data: RecordBody["data"], status: RecordBody["status"] = "waiting") {
  return parseRecordBody({ item, kind, data, status, ts: 1, run: RUN });
}

function fixture(beforeRecord?: (thread: string, item: string) => Promise<void>, threadLive?: (thread: string) => boolean, clientTaskSend = true,
  directory?: MachineDirectory, waitForChildHeader?: (thread: string, writer: string) => Promise<RecordBody | undefined>) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const identity: CommandIdentity = {
    account: account.account,
    deviceId: phone.device,
    signCommand: (to, id, body) => {
      list.requireOpen();
      list.approver(phone.device);
      return buildCommand({ list, from: phone, to, id, body });
    },
    openCommand: async raw => {
      const command = openCommand(raw, { list, me: phone });
      list.acceptCheckpoint(command.body.ckpt);
      return command;
    },
    recordContext: thread => ({ list, keyring: { writer: thread === CHILD ? vm.device : mini.device } }),
  };
  const sent: CommandEnvelope[] = [];
  const records = new Map<string, RecordBody>();
  const versions = new Map<string, { sourceEpoch: number; sourceSeq: number }>();
  const readRefs: string[] = [];
  const subscribers = new Set<(event: DataEvent) => void>();
  const put = (body: RecordBody, thread = THREAD) => {
    records.set(`${thread}/${body.item}`, body);
    if (!subscribers.size) return;
    if (body.kind === "thread") for (const notify of subscribers) notify({
      type: "thread", summary: snapshot(thread).summary, seq: 1,
    });
    const item = timelineItem(body);
    if (item) for (const notify of subscribers) notify({
      type: "item", threadId: thread, item, position: { epoch: 0, seq: 1 }, seq: 1,
    });
  };
  const connection: CommandConnection = {
    send(envelope) {
      // Validate the exact compact envelope the relay accepts and forward only that envelope.
      const parsed = validText(JSON.stringify(envelope), parseCommand);
      if (!parsed) throw new Error("Invalid relay envelope");
      sent.push(parsed);
      return true;
    },
  };
  const client = new CommandClient(identity, connection, 1_000);
  const snapshot = (id: string): ThreadSnapshot => ({
    summary: {
      id, title: "Thread", messageCount: 0, updatedAt: 1, badge: null, waiting: [], subtasks: [],
      location: { machineId: id === CHILD ? vm.device : mini.device, project: "Demo", path: "/demo", runtime: "Codex", model: "", branch: "", mode: "需审批" },
    },
    queued: [], run: null, seq: 0, details: null,
  });
  const reads = {
    connection: () => "connected" as const,
    machines: async () => directory?.machines() ?? [{
      id: vm.device, name: "Fixture writer", online: true, lastSeen: "", runtimes: null,
      ...(clientTaskSend && { clientTaskSend: true as const }),
    }],
    threads: async () => [],
    thread: async (id: string) => snapshot(id),
    timeline: async () => [],
    around: async () => null,
    searchMessages: async () => [],
    listFiles: async () => [],
    readFile: async () => undefined,
    searchFiles: async () => [],
    openFileInEditor: async () => undefined,
    uploadAttachment: async () => {},
    fetchFile: async () => {},
    subscribe: (notify: (event: DataEvent) => void) => {
      subscribers.add(notify);
      return () => { subscribers.delete(notify); };
    },
    previewSource: async () => ({ type: "terminal" as const, text: "" }),
    createReference: async () => ({ ref: "ref_1", label: "x" }),
    limits: {
      now: () => 0, snapshot: () => ({ accounts: [], threads: {}, attempts: {}, bindings: {} }),
      subscribe: () => () => {},
    } as never,
  };
  const source: DataSource = new SignedCommandDataSource(reads, {
    record: async (thread, item) => {
      await beforeRecord?.(thread, item);
      return records.get(`${thread}/${item}`);
    },
    ...(threadLive && { threadLive }),
    ...(waitForChildHeader && { waitForChildHeader }),
    committedRecord: (thread, item) => records.get(`${thread}/${item}`),
    initialMessage: async (thread) => records.get(`${thread}/itm_initial`),
    activeRun: async () => RUN,
    timelineVersion: async (thread, item) => {
      const record = records.get(`${thread}/${item}`);
      return record && { record, machine: mini.device, epoch: 0, sourceEpoch: 0, sourceSeq: 2,
        ...versions.get(`${thread}/${item}`) };
    },
    waitForReference: async (thread, ref) => {
      const record = records.get(`${thread}/${ref}`);
      if (!record) throw new Error("Missing captured fixture record");
      return record;
    },
    reference: async (ref) => {
      readRefs.push(ref);
      for (const [thread, machine] of [[THREAD, mini.device], [CHILD, vm.device]] as const) {
        const record = records.get(`${thread}/${ref}`);
        if (record) return { thread, machine, record };
      }
    },
  }, client);

  function result(command: CommandEnvelope, patch: Record<string, unknown> = {}, signer = mini, id = resultCommandId(command)) {
    return buildCommand({
      list, from: signer, to: phone.device, id,
      body: { op: "command_result", replyTo: command.id, outcome: "accepted", at: 1,
        ...(patch.outcome === undefined || patch.outcome === "accepted" ? { disposition: "applied" } : {}), ...patch },
    });
  }

  async function next(index: number) {
    for (let n = 0; n < 80 && !sent[index]; n++) await Promise.resolve();
    const envelope = sent[index];
    if (!envelope) throw new Error("Expected signed command");
    const target = envelope.to === vm.device ? vm : mini;
    const { body: { ckpt, ...body }, sender } = openCommand(envelope, { me: target, list });
    expect(sender.device).toBe(phone.device);
    expect(parseCheckpoint(ckpt)).toEqual(list.checkpoint());
    return { envelope, body, target };
  }

  let read = 0;
  async function completes<T>(pending: Promise<T>) {
    // Track local failures before waiting for send.
    void pending.catch(() => {});
    const command = await next(read++);
    expect(await client.receiveResult(result(command.envelope, {}, command.target))).toBe("handled");
    return { ...command, value: await pending };
  }

  const take = () => next(read++);
  const drop = (thread: string, item: string) => records.delete(`${thread}/${item}`);
  return { client, source, list, put, drop, readRefs, sent, identity, connection, result, next, take, completes, versions };
}

test("a native answer is checkpointed before publish and replays the original request after restart", async () => {
  const f = fixture();
  const values = new Map<string, unknown>();
  const storage = {
    async getSetting(_account: string | null, key: string) { return values.get(key); },
    async setSetting(_account: string | null, key: string, value: unknown) { values.set(key, value); },
  };
  const sourceJournal = new ComposerDraftJournal(storage, account.account, phone.device);
  const connection: CommandConnection = { send(envelope) {
    expect(values.has(`composer.draft.receipt.v1:${resultCommandId(envelope)}`)).toBe(true);
    return f.connection.send(envelope);
  } };
  const first = new CommandClient(f.identity, connection, 1_000, undefined, sourceJournal);
  const answer = { q1: { selected: [], other: "Fixture reply", note: null } };
  const pending = first.answer(vm.device, CHILD, "itm_q", { request: "qst_1", bind: BIND }, answer);
  void pending.catch(() => {});
  const { envelope, body } = await f.next(0);
  first.close();
  await expect(pending).rejects.toMatchObject({ code: "closed" });
  expect(body).toMatchObject({ thread: CHILD, item: "itm_q", request: "qst_1", bind: BIND, answer });
  const receipt = resultCommandId(envelope);
  const journal = new ComposerDraftJournal(storage, account.account, phone.device);
  expect(await journal.recoveryCopies(CHILD)).toMatchObject([{ text: "Fixture reply", receipt }]);
  expect(await journal.retry(THREAD, receipt)).toEqual({ kind: "unavailable" });
  const restarted = new CommandClient(f.identity, f.connection, 1_000, undefined, journal);
  try {
    const retry = restarted.retryComposerSend(CHILD, receipt);
    void retry.catch(() => {});
    expect((await f.next(1)).envelope).toEqual(envelope);
    expect(await restarted.receiveResult(f.result(envelope, { thread: CHILD, item: "itm_other" }, vm))).toBe("drop");
    const reply = f.result(envelope, { thread: CHILD, item: "itm_q" }, vm);
    expect(await restarted.receiveResult(reply)).toBe("handled");
    await retry;
    expect(await restarted.receiveResult(reply)).toBe("handled");
    expect(await journal.recoveryCopies(CHILD)).toEqual([]);
  } finally { restarted.close(); }
});

test("a subtask reply keeps its attempt and settles a late signed refusal once after restart", async () => {
  const f = fixture();
  const settings = new Map<string, unknown>();
  const reopen = () => {
    const journal = new ComposerDraftJournal({
      async getSetting(_account, key) { return settings.get(key); },
      async setSetting(_account, key, value) { settings.set(key, value); },
    }, account.account, phone.device);
    return { journal, client: new CommandClient(f.identity, f.connection, 1_000, undefined, journal) };
  };
  const first = reopen();
  const send = first.client.sendTaskFollowUp(vm.device, THREAD, TASK, ATTEMPT, CHILD, "Fixture follow-up");
  void send.catch(() => {});
  const { envelope, body } = await f.next(0);
  first.client.close();
  await expect(send).rejects.toMatchObject({ code: "closed" });
  expect(body).toMatchObject({ op: "task_send", parentThread: THREAD, attempt: ATTEMPT, thread: CHILD });
  const receipt = resultCommandId(envelope);
  const { client, journal } = reopen();
  const outcomes: string[] = [];
  journal.subscribe((_thread, _receipt, outcome) => outcomes.push(outcome));
  try {
    expect(await journal.recoveryCopies(CHILD)).toEqual([]);
    expect(await journal.recoveryCopies(THREAD)).toMatchObject([{ receipt, text: "Fixture follow-up" }]);
    const reply = f.result(envelope, { outcome: "rejected", reason: "stale_attempt", thread: CHILD }, vm);
    expect(await client.receiveResult(reply)).toBe("handled");
    expect(await client.receiveResult(reply)).toBe("handled");
    expect(outcomes).toEqual(["rejected"]);
    await expect(client.retryComposerSend(THREAD, receipt)).rejects.toMatchObject({ code: "stale_attempt" });
    expect(f.sent).toHaveLength(1);
  } finally { client.close(); }
});

test("continuation resumes the same intent across restart and rejects replies for another destination", async () => {
  const f = fixture();
  const source = newThread(account.account, mini.device).thread;
  const header = record("itm_thread", "thread", {}, "completed");
  const values = new Map<string, unknown>();
  const storage = {
    async getSetting(_account: string | null, key: string) { return values.get(key); },
    async setSetting(_account: string | null, key: string, value: unknown) { values.set(key, value); },
  };
  let project = "prj_original";
  const continuation = (client: CommandClient) => new ImportContinuation(storage, { account: account.account, deviceId: phone.device },
    () => ({ header, machine: mini.device, project }), (_, id) => id === project, (writer, intent) => client.continueImport(writer, intent));
  const request = continuation(f.client);
  const first = request.continue(source, "context");
  expect(request.continue(source, "context")).toBe(first);
  void first.catch(() => {});
  const { body, envelope } = await f.next(0);
  const destination = threadIdOf({ account: account.account, writer: mini.device, nonce: body.nonce as string });
  expect(body).toEqual({ op: "thread_continue_import", sourceThread: source, project: "prj_original", method: "context",
    thread: destination, nonce: expect.any(String) });
  expect(await f.client.receiveResult(f.result(envelope, { thread: body.thread }, vm))).toBe("drop");
  f.client.close();
  await expect(first).rejects.toMatchObject({ code: "closed" });

  project = "prj_reassigned";
  const restarted = new CommandClient(f.identity, f.connection, 1_000);
  try {
    const resumed = continuation(restarted);
    const mismatches = [
      { thread: source },
      {},
      { thread: body.thread, disposition: "queued" },
      { thread: body.thread, native: "must-stay-local" },
      { outcome: "rejected", reason: "unavailable", thread: source },
      { outcome: "rejected", reason: "missing_checkpoint" },
    ];
    const commandIds = new Set([envelope.id]);
    for (const [index, patch] of mismatches.entries()) {
      const retry = resumed.continue(source, "context");
      void retry.catch(() => {});
      const next = await f.next(index + 1);
      expect(next.body).toEqual(body);
      expect(commandIds.has(next.envelope.id)).toBe(false);
      commandIds.add(next.envelope.id);
      const missingCheckpoint = patch.reason === "missing_checkpoint";
      expect(await restarted.receiveResult(f.result(next.envelope, patch))).toBe(missingCheckpoint ? "handled" : "drop");
      await expect(retry).rejects.toMatchObject({ code: missingCheckpoint ? patch.reason : "invalid" });
    }
    const retry = resumed.continue(source, "context");
    const next = await f.next(mismatches.length + 1);
    expect(next.body).toEqual(body);
    expect(await restarted.receiveResult(f.result(next.envelope, { thread: body.thread }))).toBe("handled");
    expect(await retry).toEqual({ ok: true, threadId: destination });
    expect([...values.values()]).toEqual([null]);
  } finally {
    restarted.close();
  }
});

function diffFixture() {
  const file = record("itm_change", "file_change", { changes: [
    { path: "src/sign.ts", diff: "@@ -12,2 +14,2 @@\n-old  \n+new\n keep\n" },
  ] }, "completed");
  const { index, hash, timestamp, run } = reviewableChange(file, 0)!;
  const oldLine = { side: "old", type: "del", number: 12, text: "old  " } as const;
  const newLine = { side: "new", type: "add", number: 14, text: "new" } as const;
  const reply: LiveDiffReply = {
    source: { thread: THREAD, item: file.item, index, hash, timestamp, run },
    recipient: { item: "itm_task", task: TASK, attempt: ATTEMPT, thread: CHILD, machine: vm.device },
    notes: [{ lines: [oldLine], text: "Keep the old check" }, { lines: [newLine], text: "就改这里\nLeave the next line alone." }],
  };
  const text = "> src/sign.ts\n> old L12 - old  \n> Keep the old check\n>\n" +
    "> src/sign.ts\n> new L14 + new\n> 就改这里\n> Leave the next line alone.";
  return { reply, file, text };
}

describe("signed client commands", () => {
  test("workspace listings and cleanup sign the project or workspace directly without a thread field", async () => {
    const f = fixture();
    const actions = f.source.commandActions!;
    try {
      const project = "prj_bosun-qa27";
      const head = "a".repeat(40);
      const branch = "refs/heads/main";
      const listing = {
        checkout: { branch, head, dirty: false, threads: [], threadCount: 0 },
        branches: [{ ref: branch, head, at: 1000 }], commits: [{ commit: head, subject: "Initial README", at: 1000 }],
        worktrees: [], retained: [], truncated: { worktrees: false, branches: false, commits: false, retained: false },
      };
      const pending = actions.projectWorkspaces!(mini.device, project);
      void pending.catch(() => {});
      const { envelope, body } = await f.take();
      expect(body).toEqual({ op: "project_workspaces", project });
      expect(await f.client.receiveResult(f.result(envelope, { projectWorkspaces: listing }))).toBe("handled");
      expect(await pending).toEqual(listing);
      expect((await f.completes(actions.workspaceCleanupSettings!(mini.device, "2h"))).body)
        .toEqual({ op: "workspace_cleanup_settings", after: "2h" });
      expect((await f.completes(actions.workspaceAction!(mini.device, { action: "pin", workspace: THREAD }))).body)
        .toEqual({ op: "workspace_action", action: "pin", workspace: THREAD });
      expect((await f.completes(actions.workspaceAction!(mini.device, { action: "clean_completed" }))).body)
        .toEqual({ op: "workspace_action", action: "clean_completed" });
      await expect(actions.projectWorkspaces!(mini.device, "../other")).rejects.toMatchObject({ code: "invalid" });
      await expect(actions.workspaceAction!(vm.device, { action: "pin", workspace: THREAD })).rejects.toMatchObject({ code: "not_target" });
      expect(f.sent).toHaveLength(4);
    } finally { f.client.close(); }
  });

  test("runtime and quota refresh sign machine commands while approvals still require a thread", async () => {
    const f = fixture();
    try {
      const runtime = await f.completes(f.source.commandActions!.refreshRuntimes!(vm.device));
      expect(runtime.target.device).toBe(vm.device);
      expect(runtime.body).toEqual({ op: "runtime_refresh" });
      const quota = await f.completes(f.source.refreshQuota!(vm.device));
      expect(quota.target.device).toBe(vm.device);
      expect(quota.body).toEqual({ op: "quota_refresh" });
      await expect(f.client.approve(vm.device, "", { request: "req_1", bind: BIND }, "approve_once", {}))
        .rejects.toMatchObject({ code: "invalid" });
      expect(f.sent).toHaveLength(2);
    } finally { f.client.close(); }
  });

  test("runtime billing follows verified discovery and accepts only closed signed results", async () => {
    const directory = new MachineDirectory();
    const f = fixture(undefined, undefined, true, directory);
    try {
      directory.sync({ key: ACCOUNT_KEY.key, machines: [vm.device] });
      const accountKeys = new Keyring(account.account);
      accountKeys.add(ACCOUNT_KEY);
      const advertise = (seq: number, revision: number, apiKeyAvailable: boolean, mode: "subscription" | "api_key" = "subscription") => {
        const envelope = buildDiscovery({ account: account.account, author: vm, seq, accountKey: ACCOUNT_KEY,
          inventory: { name: "Fixture", at: 1, runtimeBilling: { v: 1, claude: { mode, revision, apiKeyAvailable } } } });
        directory.apply(openDiscovery(envelope, { list: f.list, accountKeys }));
      };
      const set = f.source.commandActions!.setRuntimeBilling!;
      await expect(set(vm.device, "claude", "api_key", 7)).rejects.toMatchObject({ code: "unsupported_op" });
      advertise(1, 7, false);
      await expect(set(vm.device, "claude", "api_key", 6)).rejects.toMatchObject({ code: "stale_revision" });
      await expect(set(vm.device, "claude", "api_key", 7)).rejects.toMatchObject({ code: "unavailable" });
      await expect(set(vm.device, "codex", "subscription", 7)).rejects.toMatchObject({ code: "unsupported_op" });
      expect(f.sent).toHaveLength(0);

      advertise(2, 7, true);
      const { body } = await f.completes(set(vm.device, "claude", "api_key", 7));
      expect(body).toEqual({ op: "runtime_billing_set", runtime: "claude", mode: "api_key", ifRevision: 7, expiresAt: expect.any(Number) });
      expect(body.expiresAt as number).toBeLessThanOrEqual(Date.now() + 60_000);
      expect((await f.source.machines())[0]?.runtimeBilling?.claude?.mode).toBe("subscription");

      advertise(3, 8, false, "api_key");
      const pending = set(vm.device, "claude", "subscription", 8);
      void pending.catch(() => {});
      const closed = await f.take();
      expect(await f.client.receiveResult(f.result(closed.envelope, {
        outcome: "rejected", reason: "busy",
      }, vm))).toBe("handled");
      await expect(pending).rejects.toMatchObject({ code: "busy" });

      const forged = set(vm.device, "claude", "subscription", 8);
      void forged.catch(() => {});
      const malformed = await f.take();
      expect(await f.client.receiveResult(f.result(malformed.envelope, { thread: THREAD }, vm))).toBe("drop");
      await expect(forged).rejects.toMatchObject({ code: "invalid" });
    } finally { f.client.close(); }
  });

  test("terminal preferences require verified discovery, sign a machine-scoped deadline, and await discovery for state", async () => {
    const directory = new MachineDirectory();
    const f = fixture(undefined, undefined, true, directory);
    directory.sync({ key: ACCOUNT_KEY.key, machines: [vm.device] });
    const keyring = new Keyring(account.account);
    keyring.add(ACCOUNT_KEY);
    const instance = terminalHandle();
    const project = "prj_demo";
    function advertise(seq: number, fields: Record<string, unknown> = {}) {
      const envelope = buildDiscovery({
        account: account.account, author: vm, seq, accountKey: ACCOUNT_KEY,
        inventory: { name: "Fixture writer", at: 1, projects: [{ id: project, name: "Demo" }], terminalInstance: instance, ...fields },
      });
      directory.apply(openDiscovery(envelope, { list: f.list, accountKeys: keyring }));
    }
    const set = f.source.commandActions!.setTerminalPolicy!;
    await expect(set(vm.device, "disabled", 7)).rejects.toMatchObject({ code: "unsupported_op" });
    advertise(1);
    expect(await f.source.machines()).toMatchObject([{ terminalInstance: instance }]);
    await expect(set(vm.device, "disabled", 7)).rejects.toMatchObject({ code: "unsupported_op" });
    advertise(2, { terminalPolicy: { mode: "account", revision: 7, localOverride: null, extra: true } });
    expect((await f.source.machines())[0]?.terminalPolicy).toBeUndefined();
    await expect(set(vm.device, "disabled", 7)).rejects.toMatchObject({ code: "unsupported_op" });
    expect(f.sent).toHaveLength(0);

    const terminalPolicy = { mode: "account", revision: 7, localOverride: "disabled" } as const;
    advertise(3, { terminalPolicy });
    expect(await f.source.machines()).toMatchObject([{ terminalPolicy }]);
    expect((await f.source.machines())[0]?.terminalInstance).toBeUndefined();
    expect(directory.terminalProject(vm.device, project)).toBeNull();
    await expect(set(vm.device, "disabled", -1)).rejects.toMatchObject({ code: "invalid" });
    expect(f.sent).toHaveLength(0);

    const before = Date.now();
    const { body, envelope } = await f.completes(set(vm.device, "disabled", 7));
    const ttl = MAX_TERMINAL_POLICY_TTL_MS - 60_000;
    expect(envelope.to).toBe(vm.device);
    expect(body).toEqual({ op: "terminal_policy_set", mode: "disabled", ifRevision: 7, expiresAt: expect.any(Number) });
    expect(body.expiresAt).toBeGreaterThanOrEqual(before + ttl);
    expect(body.expiresAt).toBeLessThanOrEqual(Date.now() + ttl);
    expect((await f.source.machines())[0]?.terminalPolicy).toEqual(terminalPolicy);

    const pending = set(vm.device, "disabled", 7);
    void pending.catch(() => {});
    const queued = await f.take();
    expect(await f.client.receiveResult(f.result(queued.envelope, { disposition: "queued" }, queued.target))).toBe("drop");
    await expect(pending).rejects.toMatchObject({ code: "invalid" });

    const wrongScope = set(vm.device, "disabled", 7);
    void wrongScope.catch(() => {});
    const malformed = await f.take();
    expect(await f.client.receiveResult(f.result(malformed.envelope, { thread: THREAD }, malformed.target))).toBe("drop");
    await expect(wrongScope).rejects.toMatchObject({ code: "invalid" });

    advertise(4, { terminalPolicy: { mode: "disabled", revision: 8, localOverride: "account" } });
    expect(await f.source.machines()).toMatchObject([{ terminalInstance: instance, terminalPolicy: { revision: 8 } }]);
    expect(directory.terminalProject(vm.device, project)).toBe(instance);
  });

  test("runtime switch signs the closed body for the verified writer and fences stale client state", async () => {
    const f = fixture();
    const select = () => f.source.switchThreadRuntime!(THREAD, 2, "claude", { fast: false });
    await expect(select()).rejects.toMatchObject({ code: "unknown_thread" });
    f.put(record("itm_thread", "thread", { machine: mini.device, runtime: "codex", runtimeEpoch: 2 }, "completed"));
    const { envelope, body, target } = await f.completes(select());
    expect(target.device).toBe(mini.device);
    expect(body).toEqual({ op: "thread_runtime_switch", thread: THREAD, runtime: "claude", expectedRuntimeEpoch: 2, fast: false });
    expect(JSON.stringify(envelope)).not.toContain("claude");
    f.put(record("itm_thread", "thread", { machine: mini.device, runtime: "dsh", runtimeEpoch: 3 }, "completed"));
    await expect(select()).rejects.toMatchObject({ code: "stale_runtime" });
    expect(f.sent).toHaveLength(1);
  });

  test("a relay queue receipt cannot start a task, and expiry must match its target", async () => {
    const f = fixture();
    let queued = 0;
    const pending = f.client.startProjectThread({ machineId: mini.device, projectId: "prj_test", runtime: "codex" },
      "first task", () => queued++);
    void pending.catch(() => {});
    const { envelope } = await f.take();
    const notice = { v: 0, t: "queued", id: envelope.id, to: mini.device, duplicate: false };
    f.client.receiveMailbox({ ...notice, to: vm.device }, false);
    f.client.receiveMailbox({ ...notice, to: undefined }, false);
    expect(queued).toBe(0);
    f.client.receiveMailbox(notice, false);
    f.client.receiveMailbox(notice, false);
    expect(queued).toBe(1);
    f.client.receiveMailbox({ ...notice, t: "expired", to: vm.device }, false);
    expect(f.sent).toHaveLength(1);
    f.client.receiveMailbox({ ...notice, t: "expired" }, false);
    await expect(pending).rejects.toMatchObject({ code: "expired" });
    expect(f.sent).toHaveLength(1);
  });

  test("thread_create uses a project id and a thread id committed to its writer", async () => {
    const f = fixture();
    const input = { machineId: mini.device, projectId: "prj_1", runtime: "codex", model: "gpt-5" };
    const commands = f.source.commandActions!;
    const { body, value: thread } = await f.completes(commands.createThread(input));
    expect(body).toEqual({
      op: "thread_create", thread, nonce: expect.any(String), project: "prj_1", runtime: "codex", model: "gpt-5", mode: "approval_required",
    });
    expect(thread).toBe(threadIdOf({ account: account.account, writer: mini.device, nonce: String(body.nonce) }));
    await expect(commands.createThread({ ...input, projectId: "/home/path" })).rejects.toMatchObject({ code: "invalid" });
  });

  test("send supports new, queue and steer with the projected run id", async () => {
    const f = fixture();
    f.put(record("itm_streaming", "assistant_message", {}, "running"));
    for (const [delivery, pending] of [
      ["new", () => f.source.sendMessage(THREAD, "Hello")],
      ["queue", () => f.source.queue(THREAD, "Hello")],
      ["steer", () => f.source.steer(THREAD, "Hello", [], "itm_streaming")],
    ] as const) {
      const { body } = await f.completes(pending());
      expect(body).toEqual({
        op: "send", thread: THREAD, text: "Hello", delivery, ...(delivery === "steer" ? { expectedRun: RUN } : {}),
      });
    }
  });

  test("diff notes sign only the exact selected old and new lines to the chosen thread or verified attempt", async () => {
    const f = fixture();
    const { reply, file, text } = diffFixture();
    f.put(file);
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    const actions = f.source.commandActions!;
    for (const recipient of [null, reply.recipient]) {
      const { body, target } = await f.completes(actions.sendDiffNotes!({ ...reply, recipient }, () => true));
      expect(body).toEqual(recipient
        ? { op: "task_send", parentThread: THREAD, task: TASK, attempt: ATTEMPT, thread: CHILD,
          text, delivery: "queue", origin: "user" }
        : { op: "send", thread: THREAD, text, delivery: "queue" });
      expect(target.device).toBe(recipient?.machine ?? mini.device);
    }
  });

  test("diff notes never downgrade to ordinary send for an unsupported child writer", async () => {
    const f = fixture(undefined, undefined, false);
    const { reply, file } = diffFixture();
    f.put(file);
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    await expect(f.source.commandActions!.sendDiffNotes!(reply, () => true)).rejects.toMatchObject({ code: "unsupported_op" });
    expect(f.sent).toHaveLength(0);
  });

  test("diff notes fail closed if the selection, source or child binding changed", async () => {
    const f = fixture();
    const { reply, file } = diffFixture();
    const send = f.source.commandActions!.sendDiffNotes!.bind(f.source.commandActions);
    f.put(file);
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_thread", "thread", { parent: { ...CHILD_PARENT, attempt: "tsk_1.a1" } }, "completed"), CHILD);
    await expect(send(reply, () => true)).rejects.toMatchObject({ code: "unverified_subtask" });
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    f.put(record("itm_task", "task", { ...TASK_DATA, attempt: "tsk_1.a3" }));
    await expect(send(reply, () => true)).rejects.toMatchObject({ code: "unverified_subtask" });

    const modified = { ...reply, recipient: null, notes: [{ lines: [{ ...reply.notes[0]!.lines[0]!, side: "new" as const }], text: "" }] };
    await expect(send(modified, () => true)).rejects.toMatchObject({ code: "stale_diff" });
    f.put({ ...file, ts: file.ts + 1 });
    await expect(send({ ...reply, recipient: null }, () => true)).rejects.toMatchObject({ code: "stale_diff" });
    expect(f.sent).toHaveLength(0);
  });

  test("live diff projects both token palettes and word ranges onto the exact patch rows", () => {
    const patch = "diff --git a/sign.ts b/sign.ts\n--- a/sign.ts\n+++ b/sign.ts\n@@ -1,3 +1,3 @@\n- A😀BC\n-second\n+ A😀XY\n+replacement\n keep\n";
    const plain = ["#161616", "#e5dcd9", 0] as const;
    const syntax = ["#0f7480", "#4cc3cf", 3] as const;
    const tokens: DiffTokens = {
      v: 0, t: "diff", engine: "fixture", theme: "berth@1", hash: sourceHash(patch),
      base: { light: { fg: plain[0], bg: "#ffffff" }, dark: { fg: plain[1], bg: "#242321" } },
      styles: [[...plain], [...syntax]],
      files: [{
        name: "sign.ts", type: "change", lang: "typescript",
        hunks: [{
          old: [1, 3], new: [1, 3], before: 0,
          rows: [
            ["-", " A😀BC", [4, 0, 2, 1], [2, 3]],
            ["+", " A😀XY", [4, 0, 2, 1], [2, 3]],
            ["-", "second", [6, 0]], ["+", "replacement", [11, 0]], ["c", "keep", [4, 0]],
          ],
        }],
      }],
    };
    const body: RecordBody = { ...diffFixture().file, data: { changes: [{ path: "sign.ts", diff: patch, tokens }] } };
    expect(reviewableChange(body, 0)?.diff.lines).toMatchObject([
      { type: "del", oldLine: 1, text: " A😀BC" },
      { type: "del", oldLine: 2, text: "second" },
      { type: "add", newLine: 1, text: " A😀XY", spans: [
        { text: " A", color: plain[0], darkColor: plain[1], emphasis: false },
        { text: "😀", color: plain[0], darkColor: plain[1], emphasis: true },
        { text: "X", color: syntax[0], darkColor: syntax[1], emphasis: true, italic: true, bold: true },
        { text: "Y", color: syntax[0], darkColor: syntax[1], emphasis: false },
      ] },
      { type: "add", newLine: 2, text: "replacement" },
      { type: "context", oldLine: 3, newLine: 3, text: "keep" },
    ]);

    for (const invalid of [undefined, { ...tokens, v: 99 }, { ...tokens, hash: sourceHash("other patch") }]) {
      const change = { path: "sign.ts", diff: patch, tokens: invalid };
      expect(reviewableChange({ ...body, data: { changes: [change] } }, 0)?.diff.lines.map(row => row.spans))
        .toEqual([undefined, undefined, undefined, undefined, undefined]);
    }
  });

  test("Claude MultiEdit snippets use exact side coordinates relative to the excerpt", () => {
    const file = record("itm_claude_diff", "file_change", { changes: fileChanges("MultiEdit", {
      file_path: "/demo/src/sign.ts",
      edits: [{ old_string: "old A", new_string: "new A" }, { old_string: "old B", new_string: "new B" }],
    }, "/demo") }, "completed");
    const { diff, index, hash, timestamp, run, snippet } = reviewableChange(file, 0)!;
    expect(snippet).toBe(true);
    expect(diff.header).toBe("片段内行号");
    expect(diff.lines).toEqual([
      { type: "del", oldLine: 1, text: "old A" }, { type: "add", newLine: 1, text: "new A" },
      { type: "del", oldLine: 2, text: "old B" }, { type: "add", newLine: 2, text: "new B" },
    ]);
    expect(diffReplyText(file, { thread: THREAD, item: file.item, index, hash, timestamp, run }, [
      { lines: [{ side: "new", number: 2, text: "new B", type: "add" }], text: "就改这里" },
    ])).toBe("> src/sign.ts\n> Line numbers are relative to the diff excerpt.\n> new L2 + new B\n> 就改这里");
  });

  test("Claude snippet review preserves a tab in the recorded file path", () => {
    const file = record("itm_claude_diff", "file_change", { changes: fileChanges("Edit", {
      file_path: "/demo/src/a\tb.ts", old_string: "before", new_string: "after",
    }, "/demo") }, "completed");
    expect(reviewableChange(file, 0)?.diff).toMatchObject({
      file: "src/a\tb.ts", lines: [{ oldLine: 1, text: "before" }, { newLine: 1, text: "after" }],
    });
  });

  test("closing or switching diff review during an authenticated read cancels the pending send", async () => {
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const f = fixture(async (_, item) => { if (item === "itm_change") await barrier; });
    const { reply, file } = diffFixture();
    f.put(file);
    let current = true;
    const pending = f.source.commandActions!.sendDiffNotes!({ ...reply, recipient: null }, () => current);
    current = false;
    release();
    await expect(pending).rejects.toMatchObject({ code: "stale_diff" });
    expect(f.sent).toHaveLength(0);
  });

  test("choosing the parent still requires the child excerpt to belong to the current attempt", async () => {
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const f = fixture(async (_, item) => { if (item === "itm_change") { entered(); await barrier; } });
    const { reply, file } = diffFixture();
    f.put(file, CHILD);
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    const replyToParent = { ...reply, recipient: null,
      source: { ...reply.source, thread: CHILD, parent: { thread: THREAD, attempt: reply.recipient! } } };
    const pending = f.source.commandActions!.sendDiffNotes!(replyToParent, () => true);
    await reading;
    f.put(record("itm_task", "task", { ...TASK_DATA, state: "cancelled" }, "cancelled"));
    release();
    await expect(pending).rejects.toMatchObject({ code: "unverified_subtask" });
    expect(f.sent).toHaveLength(0);
  });

  test("a projected diff update after the child read invalidates the pending signed send", async () => {
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const f = fixture(async (_, item) => { if (item === "itm_task") { entered(); await barrier; } });
    const { reply, file } = diffFixture();
    f.put(file, CHILD);
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    const source = { ...reply.source, thread: CHILD, parent: { thread: THREAD, attempt: reply.recipient! } };
    const pending = f.source.commandActions!.sendDiffNotes!({ ...reply, source }, () => true);
    await reading;
    f.put({ ...file, ts: file.ts + 1 }, CHILD);
    release();
    await expect(pending).rejects.toMatchObject({ code: "stale_diff" });
    expect(f.sent).toHaveLength(0);
  });

  test("a projected child header update during a diff read cancels the signed send", async () => {
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const f = fixture(async (_, item) => { if (item === "itm_change") { entered(); await barrier; } });
    const { reply, file } = diffFixture();
    f.put(file);
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    const pending = f.source.commandActions!.sendDiffNotes!(reply, () => true);
    await reading;
    f.put(record("itm_thread", "thread", { parent: { ...CHILD_PARENT, thread: "thr_unrelated" } }, "completed"), CHILD);
    release();
    await expect(pending).rejects.toMatchObject({ code: "unverified_subtask" });
    expect(f.sent).toHaveLength(0);
  });

  test("refuses stale composer steers and uncommitted attachment deliveries without sending text", async () => {
    const f = fixture();
    await expect(f.source.steer(THREAD, "Hello", [], "itm_stale")).rejects.toMatchObject({ code: "stale_run" });
    await expect(f.source.sendMessage(THREAD, "Hello", [
      { id: "pa_1", name: "file.png", bytes: 4, kind: "image", status: "encrypted" },
    ])).rejects.toMatchObject({ code: "attachment_unavailable" });
    expect(f.sent).toHaveLength(0);
  });

  test("queue_edit emits exactly one edit, cancel, promote or retry", async () => {
    const f = fixture();
    const actions = f.source.commandActions!;
    const cases = [
      [{ text: "Updated" }, () => f.source.editQueued(THREAD, "msg_1", "Updated")],
      [{ cancel: true }, () => f.source.removeQueued(THREAD, "msg_1")],
      [{ promote: true, expectedRun: RUN }, () => actions.promoteQueued(THREAD, "msg_1")],
      [{ retry: true }, () => actions.retryQueued(THREAD, "msg_1")],
    ] as const;
    for (const [edit, pending] of cases) {
      const { body } = await f.completes(pending());
      expect(body).toEqual({ op: "queue_edit", thread: THREAD, queuedItem: "msg_1", ...edit });
    }
  });

  test("interrupt carries the active run and requested force flag", async () => {
    const f = fixture();
    const { body } = await f.completes(f.source.interrupt(THREAD, true));
    expect(body).toEqual({ op: "interrupt", thread: THREAD, run: RUN, force: true });
  });

  test("thread_settings carries the chosen reasoning effort to the writer as a next-turn patch", async () => {
    const f = fixture();
    const { body } = await f.completes(f.source.setThreadSettings!(THREAD, { model: "gpt-5", effort: "medium" }));
    expect(body).toEqual({ op: "thread_settings", thread: THREAD, model: "gpt-5", effort: "medium" });
    await expect(f.source.setThreadSettings!(THREAD, {})).rejects.toMatchObject({ code: "invalid" });
  });

  test("thread_create carries the selected reasoning effort", async () => {
    const f = fixture();
    const { body } = await f.completes(f.source.commandActions!.createThread({ machineId: mini.device, projectId: "prj_1", runtime: "claude", model: "opus", effort: "medium" }));
    expect(body).toMatchObject({ op: "thread_create", model: "opus", effort: "medium" });
  });

  test("approve uses the authenticated request, bind, decision and scope", async () => {
    const f = fixture();
    f.put(record("itm_approval", "approval_request", { request: "apr_1", bind: BIND, scope: ["once", "session"], choices: ["approve_once", "approve_session"] }));
    const { body } = await f.completes(f.source.approve(THREAD, "itm_approval", "approve_once"));
    expect(body).toEqual({ op: "approve", thread: THREAD, request: "apr_1", bind: BIND, decision: "approve_once", scope: "once" });
    const session = await f.completes(f.source.approve(THREAD, "itm_approval", "approve_session"));
    expect(session.body).toEqual({ ...body, decision: "approve_session", scope: "session" });
  });

  test("a reviewed approval cannot sign a replacement request or bind on the same item", async () => {
    const f = fixture();
    const active = { request: "apr_current", bind: BIND, scope: ["once"], choices: ["approve_once"] };
    f.put(record("itm_approval", "approval_request", active));
    for (const expectedBinding of [{ request: "apr_previous", bind: BIND }, { request: active.request, bind: "previous-bind" }]) {
      await expect(f.source.approve(THREAD, "itm_approval", "approve_once", { scope: "once", expectedBinding }))
        .rejects.toMatchObject({ code: "bind_mismatch" });
    }
    expect(f.sent).toHaveLength(0);
    const { body } = await f.completes(f.source.approve(THREAD, "itm_approval", "approve_once",
      { scope: "once", expectedBinding: { request: active.request, bind: BIND } }));
    expect(body).toEqual({ op: "approve", thread: THREAD, request: active.request, bind: BIND, decision: "approve_once", scope: "once" });
  });

  test("the signed source lets a child session decide its own approval, and signs exactly the child's request and bind", async () => {
    const f = fixture();
    expect(f.source.readOnlySubtasks).toBe(true);
    expect(f.source.canDecideChildApproval).toBe(true);
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    f.put(record("itm_child_ap", "approval_request", { request: "apr_child", bind: BIND, scope: ["once"], choices: ["approve_once", "decline"] }), CHILD);
    for (const expectedBinding of [{ request: "apr_old", bind: BIND }, { request: "apr_child", bind: "old-bind" }]) {
      await expect(f.source.approve(CHILD, "itm_child_ap", "approve_once", { scope: "once", expectedBinding }))
        .rejects.toMatchObject({ code: "bind_mismatch" });
    }
    expect(f.sent).toHaveLength(0);
    const { body } = await f.completes(f.source.approve(CHILD, "itm_child_ap", "approve_once",
      { scope: "once", expectedBinding: { request: "apr_child", bind: BIND } }));
    expect(body).toEqual({ op: "approve", thread: CHILD, request: "apr_child", bind: BIND, decision: "approve_once", scope: "once" });
  });

  test("a child's approval that is no longer waiting signs nothing: a late or duplicate press is refused", async () => {
    const f = fixture();
    f.put(record("itm_child_ap", "approval_request", { request: "apr_child", bind: BIND, scope: ["once"], choices: ["approve_once"] }, "completed"), CHILD);
    await expect(f.source.approve(CHILD, "itm_child_ap", "approve_once", { scope: "once", expectedBinding: { request: "apr_child", bind: BIND } }))
      .rejects.toMatchObject({ code: "unknown_request" });
    expect(f.sent).toHaveLength(0);
  });

  test("a confirmed scope that is no longer offered signs nothing, and never another scope", async () => {
    const f = fixture();
    const offered = { request: "apr_1", bind: BIND, choices: ["approve_once"] };
    f.put(record("itm_approval", "approval_request", { ...offered, scope: ["once", "machine"] }));
    // The person confirmed project; the request now offers machine only: project is refused and machine is not substituted.
    await expect(f.source.approve(THREAD, "itm_approval", "approve_once", { scope: "project", expectedBinding: { request: "apr_1", bind: BIND } }))
      .rejects.toMatchObject({ code: "scope_not_offered" });
    expect(f.sent).toHaveLength(0);
  });

  test.each(["decline", "cancel"] as const)("the child card signs an explicit %s choice", async decision => {
    const f = fixture();
    const approval = record("itm_approval", "approval_request", {
      request: "apr_1", bind: BIND, scope: ["once"],
      choices: ["approve_once", "cancel", ...(decision === "decline" ? ["decline"] : [])],
    });
    f.put(approval, CHILD);
    if (decision === "cancel") {
      await expect(f.source.approve(CHILD, approval.item, "decline")).rejects.toMatchObject({ code: "choice_not_offered" });
      expect(f.sent).toHaveLength(0);
    }
    const item = timelineItem(approval);
    expect(item).toMatchObject({ kind: "approval", canStopTurn: true,
      rejectDecision: decision === "decline" ? "decline" : null });
    const { body } = await f.completes(f.source.approve(CHILD, approval.item, decision));
    expect(body).toEqual({ op: "approve", thread: CHILD, request: "apr_1", bind: BIND, decision, scope: "once" });
  });

  test("a legacy daemon Bosun approval cannot sign after its exact parent run ended", async () => {
    const f = fixture();
    const approval = record("itm_legacy_delegate", "approval_request", {
      type: "tool", tool: "spawn_task", native: null, request: "apr_delegate", bind: BIND,
      scope: ["once"], choices: ["approve_once", "decline"],
      action: { server: "bosun", name: "spawn_task", input: { text: "Read fixture" } },
    });
    const parent = record(RUN, "run", {}, "completed");
    f.put(approval);
    f.put(parent);
    f.versions.set(`${THREAD}/${RUN}`, { sourceEpoch: 1, sourceSeq: 8 });
    const current = await f.completes(f.source.approve(THREAD, approval.item, "approve_once"));
    expect(current.body).toMatchObject({ op: "approve", request: "apr_delegate", decision: "approve_once" });

    f.versions.set(`${THREAD}/${RUN}`, { sourceEpoch: 0, sourceSeq: 8 });
    await expect(f.source.approve(THREAD, approval.item, "approve_once")).rejects.toMatchObject({ code: "expired" });
    expect(f.sent).toHaveLength(1);
  });

  test("native browser consent refuses unsupported feedback without settling the approval", async () => {
    const f = fixture();
    const approval = record("itm_native_browser", "approval_request", {
      type: "tool", actionKind: "mcp", tool: "mcp:chrome-devtools.new_page", request: "apr_browser", bind: BIND,
      scope: ["once"], choices: ["approve_once", "decline"],
      action: { server: "chrome-devtools", name: "new_page", input: { url: "https://example.test/" }, inputDigest: "A".repeat(43) },
    });
    f.put(approval);
    await expect(f.source.approve(THREAD, approval.item, "decline", { feedback: "Please stop here" }))
      .rejects.toMatchObject({ code: "feedback_unsupported" });
    expect(f.sent).toHaveLength(0);
    const declined = await f.completes(f.source.approve(THREAD, approval.item, "decline"));
    expect(declined.body).toEqual({
      op: "approve", thread: THREAD, request: "apr_browser", bind: BIND, decision: "decline", scope: "once",
    });
  });

  test.each(["command", "tool"] as const)("native Codex %s signs explicit next-turn decline feedback", async type => {
    const f = fixture();
    const native = { provider: "codex", thread: "native_thread", item: "native_item" };
    const data = {
      type, request: "apr_native_feedback", bind: BIND,
      tool: type === "tool" ? "mcp:chrome-devtools.new_page" : "Bash",
      scope: ["once"], choices: ["approve_once", "decline"],
      action: type === "tool" ? {
        server: "chrome-devtools", name: "new_page", inputDigest: "A".repeat(43),
        input: { url: "https://example.test/" }, declineFeedback: "next_turn",
      } : { command: { shell: "echo fixture" }, declineFeedback: "next_turn" },
    };
    const approval = { ...record("itm_native_feedback", "approval_request", data), native };
    f.put(approval);
    expect(timelineItem(approval)).toMatchObject({ declineFeedbackAsMessage: true });
    const feedback = "先检查测试结果";
    await expect(f.source.approve(THREAD, approval.item, "approve_once", { feedback }))
      .rejects.toMatchObject({ code: "feedback_unsupported" });
    await expect(f.source.approve(THREAD, approval.item, "decline", { feedback: "大".repeat(1366) }))
      .rejects.toMatchObject({ code: "invalid" });
    expect(f.sent).toHaveLength(0);
    const signed = await f.completes(f.source.approve(THREAD, approval.item, "decline", { feedback }));
    expect(signed.body).toEqual({
      op: "approve", thread: THREAD, request: "apr_native_feedback", bind: BIND,
      scope: "once", decision: "decline", feedback,
    });
    expect(JSON.stringify(signed.envelope)).not.toContain(feedback);

    const settled = { ...approval, status: "declined" as const, data: { ...data,
      resolution: { decision: "decline", feedback, feedbackDelivery: "queued" } } };
    expect(timelineItem(settled)).toMatchObject({ state: "declined", feedback });
    expect(timelineItem({ ...settled, native: {} })).not.toHaveProperty("feedback");
  });

  test("managed MCP translates approval scopes and signs decline feedback", async () => {
    const f = fixture();
    const data = {
      type: "tool", request: "apr_mcp", bind: BIND, scope: ["once", "machine", "server_readonly"],
      choices: ["approve_once", "decline"],
      action: { server: "lookup", registration: "srv_1", name: "read", risk: "read", input: { id: "a" } },
    };
    const approval = record("itm_mcp", "approval_request", data);
    f.put(approval);
    expect(timelineItem(approval)).toMatchObject({
      type: "tool", tool: { registration: "srv_1", risk: "read" }, scopes: ["machine", "server_readonly"],
    });
    const rule = await f.completes(f.source.approve(THREAD, "itm_mcp", "trust_server_readonly"));
    expect(rule.body).toEqual({
      op: "approve", thread: THREAD, request: "apr_mcp", bind: BIND, decision: "approve_once", scope: "server_readonly",
    });
    const decline = await f.completes(f.source.approve(THREAD, "itm_mcp", "decline", { feedback: "Use a different query" }));
    expect(decline.body).toMatchObject({ decision: "decline", scope: "once", feedback: "Use a different query" });
    f.put(record("itm_mcp", "approval_request", { ...data, action: { ...data.action, risk: "destructive" } }));
    await expect(f.source.approve(THREAD, "itm_mcp", "trust_server_readonly")).rejects.toMatchObject({ code: "scope_not_offered" });
  });

  test("OAuth callback is signed and the code is carried only inside sealed ciphertext", async () => {
    const f = fixture();
    const code = "fixture-code-plaintext-check";
    const { envelope, body } = await f.completes(f.source.commandActions!.completeMcpAuth!(
      mini.device, "srv_1", "req_1", "test-state", code,
    ));
    expect(body).toEqual({ op: "mcp_auth_callback", server: "srv_1", request: "req_1", state: "test-state", code });
    expect(JSON.stringify(envelope)).not.toContain(code);
  });

  test("plan_review approval signs its selected mode; decline signs feedback without a mode", async () => {
    const f = fixture();
    f.put(record("itm_plan", "plan_review", { request: "pln_1", bind: BIND, planHash: "digest", modes: ["read_only"] }));
    const approved = await f.completes(f.source.approve(THREAD, "itm_plan", "approve_once", { mode: "read_only" }));
    const declined = await f.completes(f.source.approve(THREAD, "itm_plan", "decline", { feedback: "Revise tests" }));
    const common = { op: "approve", thread: THREAD, request: "pln_1", bind: BIND, scope: "once", planHash: "digest" };
    expect(approved.body).toEqual({ ...common, decision: "approve_once", mode: "read_only" });
    expect(declined.body).toEqual({ ...common, decision: "decline", feedback: "Revise tests" });
    await expect(f.source.approve(THREAD, "itm_plan", "approve_once", { mode: "auto" })).rejects.toMatchObject({ code: "choice_not_offered" });
  });

  test.each([THREAD, CHILD])("a plan decision pins the displayed binding on %s", async thread => {
    const f = fixture();
    const expectedBinding = { request: "pln_reviewed", bind: BIND };
    const plan = { ...expectedBinding, planHash: "reviewed-digest", modes: ["approval_required", "auto"] };
    f.put(record("itm_plan", "plan_review", { ...plan, request: "pln_replacement", bind: "different" }), thread);
    await expect(f.source.approve(thread, "itm_plan", "approve_once", { expectedBinding, mode: "auto_edit" }))
      .rejects.toMatchObject({ code: "bind_mismatch" });
    expect(f.sent).toHaveLength(0);

    f.put(record("itm_plan", "plan_review", plan), thread);
    const accepted = await f.completes(f.source.approve(thread, "itm_plan", "approve_once", { expectedBinding, mode: "auto_edit" }));
    const revise = await f.completes(f.source.approve(thread, "itm_plan", "decline", { expectedBinding, feedback: "Check the cost" }));
    const common = { op: "approve", thread, ...expectedBinding, scope: "once", planHash: "reviewed-digest" };
    expect(accepted.body).toEqual({ ...common, decision: "approve_once", mode: "auto_edit" });
    expect(revise.body).toEqual({ ...common, decision: "decline", feedback: "Check the cost" });
    f.put(record("itm_plan", "plan_review", plan, "cancelled"), thread);
    await expect(f.source.approve(thread, "itm_plan", "decline", { expectedBinding }))
      .rejects.toMatchObject({ code: "unknown_request" });
  });

  test("subtask activity keeps parent progress and exposes only the verified child", async () => {
    const f = fixture();
    const read = () => f.source.subtaskActivity!(THREAD, "itm_task");
    f.put(record("itm_task", "task", { ...TASK_DATA, summary: "Waiting for input" }));
    await expect(read()).resolves.toMatchObject({
      card: { state: "waiting_input", body: "Waiting for input" }, progress: { summary: "Waiting for input" }, activity: [],
    });
    expect((await read())?.childThreadId).toBeUndefined();
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    await expect(read()).resolves.toMatchObject({ childThreadId: CHILD });
    f.put(record("itm_task", "task", { ...TASK_DATA, attempt: "tsk_1.a3", state: "running" }));
    expect((await read())?.childThreadId).toBeUndefined();
    expect((await read())?.card.state).toBe("running");
  });

  test("answer uses the child question, including when replying from the parent card", async () => {
    const f = fixture();
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    f.put(record("itm_q", "question", { request: "qst_1", bind: BIND, questions: [{ id: "q1", allowOther: true }] }), CHILD);
    await expect(f.source.resolveSubtaskThread!(THREAD, "itm_task")).resolves.toBe(CHILD);
    await expect(f.source.resolveSubtaskThread!(THREAD, CHILD)).resolves.toBeUndefined();
    const answer = { q1: { selected: [], other: "My answer", note: null } };
    const expected = { op: "answer", thread: CHILD, item: "itm_q", request: "qst_1", bind: BIND, answer, origin: "user" };
    for (const pending of [
      () => f.source.commandActions!.answer(CHILD, "itm_q", answer),
      () => f.source.replyToSubtask(THREAD, "itm_task", "My answer"),
    ]) {
      const { body, envelope } = await f.completes(pending());
      expect(envelope.to).toBe(vm.device);
      expect(body).toEqual(expected);
    }
  });

  test("a decline is a signed answer with no picks, and only for a card that offers it", async () => {
    const f = fixture();
    const data = { request: "qst_1", bind: BIND, questions: [{ id: "q1", allowOther: true }] };
    f.put(record("itm_q", "question", data), CHILD);
    await expect(f.source.commandActions!.declineQuestion!(CHILD, "itm_q")).rejects.toMatchObject({ code: "invalid_answer" });
    expect(f.sent).toEqual([]);
    f.put(record("itm_q", "question", { ...data, declinable: true }), CHILD);
    const { body, envelope } = await f.completes(f.source.commandActions!.declineQuestion!(CHILD, "itm_q"));
    expect(envelope.to).toBe(vm.device);
    expect(body).toEqual({ op: "answer", thread: CHILD, item: "itm_q", request: "qst_1", bind: BIND, answer: {}, origin: "user",
      decline: true });
  });

  test("the parent card signs a reviewed option and refuses a changed child question", async () => {
    const f = fixture();
    f.put(record("itm_task", "task", { ...TASK_DATA, run: RUN }));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    const data = { request: "qst_1", bind: BIND, questions: [
      { id: "q1", prompt: "Which version?", header: null, multiSelect: false, allowOther: false, options: [{ label: "Stable" }] },
    ] };
    f.put(record("itm_q", "question", data), CHILD);
    const reviewed = await f.source.subtaskQuestion!(THREAD, "itm_task");
    expect(reviewed?.item.questions[0]?.prompt).toBe("Which version?");
    expect(f.source.readOnlySubtasks).toBe(true);
    const answer = { q1: { selected: ["Stable"], other: null } };
    const send = () => f.source.answerSubtaskQuestion!(THREAD, "itm_task", reviewed!, answer);
    f.put(record("itm_q", "question", { ...data, bind: "changed" }), CHILD);
    await expect(send()).rejects.toMatchObject({ code: "stale_question" });
    expect(f.sent).toHaveLength(0);
    f.put(record("itm_q", "question", data), CHILD);
    const { body, envelope } = await f.completes(send());
    expect(envelope.to).toBe(vm.device);
    expect(body).toEqual({ op: "answer", thread: CHILD, item: "itm_q", request: "qst_1", bind: BIND,
      answer: { q1: { ...answer.q1, note: null } }, origin: "user" });
  });

  test("the parent card signs an exact native child approval only after parent catch-up", async () => {
    let parentLive = false;
    const f = fixture(undefined, thread => thread !== THREAD || parentLive);
    const pendingTask = { ...TASK_DATA, state: "waiting_approval", pending: { approval: "itm_approval" } };
    f.put(record("itm_task", "task", pendingTask));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    const approvalData = { request: "appr_1", bind: BIND, scope: ["once"], choices: ["approve_once", "decline"],
      action: { shell: "git status" } };
    f.put(record("itm_approval", "approval_request", approvalData), CHILD);
    const reviewed = (await f.source.subtaskApproval!(THREAD, "itm_task"))!;
    expect(reviewed).toMatchObject({ kind: "approval_request", detail: expect.stringContaining("git status") });
    const send = (choice: "approve_once" | "decline") => f.source.decideSubtaskApproval!(THREAD, "itm_task", reviewed, choice);
    await expect(send("approve_once")).rejects.toMatchObject({ code: "unknown_request" });
    parentLive = true;
    f.put(record("itm_approval", "approval_request", { ...approvalData, bind: "changed" }), CHILD);
    await expect(send("decline")).rejects.toMatchObject({ code: "unknown_request" });
    expect(f.sent).toHaveLength(0);
    f.put(record("itm_approval", "approval_request", approvalData), CHILD);
    for (const decision of ["approve_once", "decline"] as const) {
      const { body, envelope } = await f.completes(send(decision));
      expect(envelope.to).toBe(vm.device);
      expect(body).toEqual({ op: "approve", thread: CHILD, request: "appr_1", bind: BIND, decision, scope: "once" });
    }
  });

  test("the parent card exposes verified Claude file patches before approval while preserving the signed binding", async () => {
    const f = fixture();
    const pendingTask = { ...TASK_DATA, state: "waiting_approval", pending: { approval: "itm_file_ap" } };
    f.put(record("itm_task", "task", pendingTask));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    const patch = "--- a/apps/client/src/ui/mobile/usageLimitsModel.ts\n+++ b/apps/client/src/ui/mobile/usageLimitsModel.ts\n@@ -1,2 +1,2 @@\n const keep = true;\n-const oldValue = 1;\n+const newValue = 2;\n";
    const approvalData = {
      request: "appr_file_1", bind: BIND, type: "file_change", tool: "Edit", cwd: "/work/bosun",
      scope: ["once"], choices: ["approve_once", "decline"],
      action: { path: "apps/client/src/ui/mobile/usageLimitsModel.ts", kind: "update", diffSha256: "abc123" },
      changes: [{ path: "apps/client/src/ui/mobile/usageLimitsModel.ts", kind: "update", additions: 1, deletions: 1, diff: patch }],
    };
    f.put(record("itm_file_ap", "approval_request", approvalData), CHILD);
    const reviewed = (await f.source.subtaskApproval!(THREAD, "itm_task"))!;
    expect(reviewed.kind).toBe("approval_request");
    if (reviewed.kind !== "approval_request") throw new Error("expected approval_request");
    expect(reviewed.fileChange?.summary).toBe("编辑 apps/client/src/ui/mobile/usageLimitsModel.ts");
    expect(reviewed.fileChange?.counts).toEqual({ added: 1, removed: 1 });
    expect(reviewed.fileChange?.diff?.file).toBe("apps/client/src/ui/mobile/usageLimitsModel.ts");
    expect(reviewed.fileChange?.diff?.lines.map((l) => [l.type, l.text])).toEqual([
      ["context", "const keep = true;"],
      ["del", "const oldValue = 1;"],
      ["add", "const newValue = 2;"],
    ]);
    expect(reviewed.detail).toContain("-const oldValue = 1;");
    expect(reviewed.detail).toContain("+const newValue = 2;");
    const { body, envelope } = await f.completes(f.source.decideSubtaskApproval!(THREAD, "itm_task", reviewed, "approve_once"));
    expect(envelope.to).toBe(vm.device);
    expect(body).toEqual({ op: "approve", thread: CHILD, request: "appr_file_1", bind: BIND, decision: "approve_once", scope: "once" });
  });

  test("the parent plan signs only the verified item, hash and offered mode after both streams commit", async () => {
    let childLive = true;
    let beforePlanRead: (() => void) | undefined;
    const f = fixture(async (thread, item) => {
      if (thread === CHILD && item === "itm_plan") beforePlanRead?.();
    }, thread => thread !== CHILD || childLive);
    const task = { ...TASK_DATA, state: "waiting_approval", run: RUN, pending: { approval: "itm_plan" } };
    f.put(record("itm_task", "task", task));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    const markdown = "# Verified plan\nConfirm the test.";
    const planHash = b64u(sha256(new TextEncoder().encode(markdown)));
    const data = { request: "pln_1", bind: BIND, markdown, planHash, modes: ["read_only", "approval_required"] };
    f.put(record("itm_plan", "plan_review", data), CHILD);
    const reviewed = await f.source.subtaskApproval!(THREAD, "itm_task");
    expect(reviewed).toMatchObject({ kind: "plan_review", markdown, planHash, modes: data.modes, item: "itm_plan" });
    if (reviewed?.kind !== "plan_review") throw new Error("expected a plan");
    const send = (decision: "approve_once" | "decline", options: Parameters<NonNullable<DataSource["decideSubtaskApproval"]>>[4]) =>
      f.source.decideSubtaskApproval!(THREAD, "itm_task", reviewed, decision, options);

    await expect(send("approve_once", { mode: "auto" })).rejects.toMatchObject({ code: "choice_not_offered" });
    await expect(send("decline", { mode: "read_only" })).rejects.toMatchObject({ code: "choice_not_offered" });
    await expect(f.source.decideSubtaskApproval!(THREAD, "itm_task", { ...reviewed, planHash: BIND },
      "approve_once", { mode: "read_only" })).rejects.toMatchObject({ code: "unknown_request" });
    f.put(record("itm_plan", "plan_review", { ...data, markdown: "Unbound text" }), CHILD);
    await expect(f.source.subtaskApproval!(THREAD, "itm_task")).resolves.toBeUndefined();
    await expect(send("decline", { feedback: "Change the test" })).rejects.toMatchObject({ code: "unknown_request" });
    f.put(record("itm_plan", "plan_review", { ...data, modes: ["read_only"] }), CHILD);
    await expect(send("approve_once", { mode: "read_only" })).rejects.toMatchObject({ code: "unknown_request" });
    f.put(record("itm_plan", "plan_review", data), CHILD);
    f.put(record("itm_task", "task", { ...task, pending: { approval: "itm_next" } }));
    await expect(send("approve_once", { mode: "read_only" })).rejects.toMatchObject({ code: "unknown_request" });
    f.put(record("itm_task", "task", task));
    beforePlanRead = () => f.put(record("itm_task", "task", { ...task, pending: { approval: "itm_next" } }));
    await expect(send("approve_once", { mode: "read_only" })).rejects.toMatchObject({ code: "unknown_request" });
    beforePlanRead = undefined;
    f.put(record("itm_task", "task", task));
    childLive = false;
    await expect(send("approve_once", { mode: "read_only" })).rejects.toMatchObject({ code: "unknown_request" });
    expect(f.sent).toHaveLength(0);

    childLive = true;
    const accepted = await f.completes(send("approve_once", { mode: "approval_required" }));
    const declined = await f.completes(send("decline", { feedback: "Change the test" }));
    const expected = { op: "approve", thread: CHILD, request: "pln_1", bind: BIND, scope: "once", planHash };
    expect(accepted.envelope.to).toBe(vm.device);
    expect(accepted.body).toEqual({ ...expected, decision: "approve_once", mode: "approval_required" });
    expect(declined.body).toEqual({ ...expected, decision: "decline", feedback: "Change the test" });
  });

  test("a parent attempt changed during the child read prevents a signed answer", async () => {
    let supersede: (() => void) | undefined;
    const f = fixture(async (thread, item) => {
      if (thread === CHILD && item === "itm_q") supersede?.();
    });
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    f.put(record("itm_q", "question", { request: "qst_1", bind: BIND, questions: [
      { id: "q1", prompt: "Approve the version?", multiSelect: false, allowOther: true, options: [] },
    ] }), CHILD);
    const reviewed = (await f.source.subtaskQuestion!(THREAD, "itm_task"))!;
    supersede = () => f.put(record("itm_task", "task", { ...TASK_DATA, state: "blocked", attempt: "tsk_1.a3", supersedes: ATTEMPT }));
    await expect(f.source.answerSubtaskQuestion!(THREAD, "itm_task", reviewed,
      { q1: { selected: [], other: "Yes" } })).rejects.toMatchObject({ code: "stale_question" });
    expect(f.sent).toHaveLength(0);
  });

  test("context comes from the verified current child’s accepted initial message", async () => {
    const f = fixture();
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    const context = { text: "Exact task text", attachments: [{ name: "example.log" }], refs: [{ ref: "ref_1" }], origin: "agent", from: THREAD };
    const read = () => f.source.subtaskContext!(THREAD, "itm_task");
    f.put(record("itm_initial", "user_message", context, "pending"), CHILD);
    expect(await read()).toBeUndefined();
    f.put(record("itm_initial", "user_message", context, "completed"), CHILD);
    expect(await read()).toEqual({ text: context.text, attachments: ["example.log"], refs: ["ref_1"] });
    const sourceRef = (thread: string, machine: string, selected: string) => record("ref_1", "ref", {
      type: "file_range", machine, uri: `bosun://thread/${thread}/ref/1`, path: "test.log",
      snapshot: selected, lines: [2, 2], contentHash: b64u(sha256(new TextEncoder().encode(`Before\n${selected}\nAfter`))),
    }, "completed");
    f.put(sourceRef(THREAD, mini.device, "Original selected line"));
    f.put(sourceRef(CHILD, vm.device, "Another writer's selected line"), CHILD);
    expect(await read()).toEqual({ text: context.text, attachments: ["example.log"], refs: ["ref_1"] });
    f.drop(THREAD, "ref_1");
    expect(await read()).toEqual({ text: context.text, attachments: ["example.log"], refs: ["ref_1"] });
    expect(f.readRefs).toEqual([]);
    expect(f.sent).toHaveLength(0);
    f.put(record("itm_task", "task", { ...TASK_DATA, attempt: "tsk_1.a3", state: "blocked", supersedes: ATTEMPT }));
    expect(await read()).toBeUndefined();
    expect(await f.source.resolveSubtaskThread!(THREAD, "itm_task")).toBeUndefined();
  });

  test("refuses to sign a parent-card reply for an unrelated or unverified child attempt", async () => {
    const f = fixture();
    f.put(record("itm_task", "task", TASK_DATA));
    f.put(record("itm_q", "question", { request: "qst_1", bind: BIND, questions: [{ id: "q1", allowOther: true }] }), CHILD);

    const resolve = () => f.source.resolveSubtaskThread!(THREAD, "itm_task");
    const reply = () => f.source.replyToSubtask(THREAD, "itm_task", "Private reply");
    await expect(resolve()).resolves.toBeUndefined();
    await expect(reply()).rejects.toMatchObject({ code: "unverified_subtask" }); // No authenticated header.
    for (const parent of [
      { ...CHILD_PARENT, thread: "thr_unrelated" },
      { ...CHILD_PARENT, task: "tsk_unrelated" },
      { ...CHILD_PARENT, attempt: "tsk_1.a1" },
      { thread: THREAD, task: TASK },
    ]) {
      f.put(record("itm_thread", "thread", { parent }, "completed"), CHILD);
      await expect(resolve()).resolves.toBeUndefined();
      await expect(reply()).rejects.toMatchObject({ code: "unverified_subtask" });
    }

    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    f.put(record("itm_task", "task", { ...TASK_DATA, target: { machine: mini.device } }));
    await expect(resolve()).resolves.toBeUndefined();
    await expect(reply()).rejects.toMatchObject({ code: "unverified_subtask" });
    expect(f.sent).toHaveLength(0);
  });

  test("opening a completed child waits for its authenticated header while ordinary reads stay cold", async () => {
    const checks: [string, string][] = [];
    const f = fixture(undefined, undefined, true, undefined, async (thread, writer) => {
      checks.push([thread, writer]);
      return record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed");
    });
    f.put(record("itm_task", "task", { ...TASK_DATA, state: "done" }, "completed"));
    expect(await f.source.resolveSubtaskThread!(THREAD, "itm_task")).toBeUndefined();
    expect(checks).toEqual([]);
    expect(await f.source.resolveSubtaskThread!(THREAD, "itm_task", { hydrate: true })).toBe(CHILD);
    expect(checks).toEqual([[CHILD, vm.device]]);
    expect(f.sent).toHaveLength(0);
  });

  test("a retry during child history sync cannot open the old attempt", async () => {
    let started!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    let ready!: (body: RecordBody) => void;
    const header = new Promise<RecordBody>(resolve => { ready = resolve; });
    const f = fixture(undefined, undefined, true, undefined, () => { started(); return header; });
    f.put(record("itm_task", "task", { ...TASK_DATA, state: "done" }, "completed"));
    const opening = f.source.resolveSubtaskThread!(THREAD, "itm_task", { hydrate: true });
    await pending;
    f.put(record("itm_task", "task", { ...TASK_DATA, attempt: "tsk_1.a3", childThread: "thr_new", state: "running" }));
    ready(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"));
    expect(await opening).toBeUndefined();
    expect(f.sent).toHaveLength(0);
  });

  test("opens an older signed child without an attempt on either side and still requires an attempt to reply", async () => {
    const f = fixture();
    const { attempt: _attempt, ...oldTask } = TASK_DATA;
    f.put(record("itm_task", "task", oldTask));
    const resolve = () => f.source.resolveSubtaskThread!(THREAD, "itm_task");
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    await expect(resolve()).resolves.toBeUndefined();
    f.put(record("itm_thread", "thread", { parent: { thread: THREAD, task: TASK } }, "completed"), CHILD);
    await expect(resolve()).resolves.toBe(CHILD);
    await expect(f.source.replyToSubtask(THREAD, "itm_task", "Private reply")).rejects.toMatchObject({ code: "unverified_subtask" });
    expect(f.sent).toHaveLength(0);
  });

  const secretData = { request: "sec_1", bind: BIND, target: mini.device, expiresAt: FUTURE, consumer: null, login: null };
  const secretFields = { thread: THREAD, item: "itm_secret", request: "sec_1", bind: BIND, origin: "user" };
  const childBinding = { request: "sec_1", bind: BIND, runtimeGen: "gen_child" };
  const childSecret = { ...secretData, ...childBinding, target: vm.device };

  test("a delegated child's provide and decline go only to the verified child writer", async () => {
    const f = fixture();
    const actions = f.source.commandActions!;
    const canResolve = () => actions.canResolveChildSecret!(CHILD, "itm_secret", childBinding);
    f.put(record("itm_task", "task", { ...TASK_DATA, pending: { secret: "itm_secret" } }));
    f.put(record("itm_secret", "secret_request", childSecret), CHILD);
    expect(canResolve()).toBe(false);
    f.put(record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed"), CHILD);
    expect(canResolve()).toBe(true);
    await expect(actions.resolveChildSecret!(CHILD, "itm_secret", childBinding, { value: "fixture", delivery: "use" }))
      .rejects.toMatchObject({ code: "delivery_not_offered" });
    await expect(actions.declineSecret(CHILD, "itm_secret")).rejects.toMatchObject({ code: "unsupported_op" });
    expect(f.sent).toHaveLength(0);
    const value = "fixture credential for the child";
    const command = await f.completes(actions.resolveChildSecret!(CHILD, "itm_secret", childBinding,
      { value, delivery: "file" }));
    const fields = { ...secretFields, thread: CHILD };
    expect(command.envelope.to).toBe(vm.device);
    expect(command.body).toEqual({ ...fields, op: "secret_provide", delivery: "file", sealed: expect.any(String) });
    const sealed = fromB64u(String(command.body.sealed));
    expect(JSON.parse(new TextDecoder().decode(openSealedBox(vm.box.secretKey, sealed)))).toEqual({
      request: childBinding.request, bind: childBinding.bind, value,
    });
    expect(() => openSealedBox(mini.box.secretKey, sealed)).toThrow();
    expect(JSON.stringify(f.sent)).not.toContain(value);

    f.put(record("itm_secret", "secret_request", { ...childSecret, request: "sec_next", bind: "next-bind" }), CHILD);
    const { envelope, body } = await f.completes(actions.resolveChildSecret!(CHILD, "itm_secret",
      { ...childBinding, request: "sec_next", bind: "next-bind" }, { decline: true }));
    expect(envelope.to).toBe(vm.device);
    expect(body).toEqual({ ...fields, op: "secret_decline", request: "sec_next", bind: "next-bind" });
  });

  test("delegated child secret authorization is checked again before signing", async () => {
    const f = fixture();
    const actions = f.source.commandActions!;
    const canResolve = () => actions.canResolveChildSecret!(CHILD, "itm_secret", childBinding);
    const refuse = async () => {
      expect(canResolve()).toBe(false);
      await expect(actions.resolveChildSecret!(CHILD, "itm_secret", childBinding, { decline: true })).rejects.toBeInstanceOf(ProtocolError);
      await expect(actions.resolveChildSecret!(CHILD, "itm_secret", childBinding, { value: "fixture", delivery: "file" }))
        .rejects.toBeInstanceOf(ProtocolError);
      expect(f.sent).toHaveLength(0);
    };
    const header = record("itm_thread", "thread", { parent: CHILD_PARENT }, "completed");
    const setSecret = (data: RecordBody["data"], status: RecordBody["status"] = "waiting") =>
      f.put(record("itm_secret", "secret_request", { ...childSecret, ...data }, status), CHILD);
    f.put(header, CHILD);
    setSecret({});
    expect(canResolve()).toBe(true);
    for (const patch of [
      { bind: "replacement" }, { request: "sec_replacement" }, { runtimeGen: "gen_restarted" }, { runtimeEpoch: 1 },
      { target: mini.device }, { target: phone.device }, { expiresAt: 1 }, { expiresAt: undefined },
    ]) {
      setSecret(patch);
      await refuse();
    }
    setSecret({}, "declined");
    await refuse();
    setSecret({});
    f.drop(CHILD, "itm_thread");
    await refuse();
    f.put(record("itm_thread", "thread", { parent: { thread: THREAD } }, "completed"), CHILD);
    await refuse();
    f.put(header, CHILD);
    f.drop(CHILD, "itm_secret");
    await refuse();
    setSecret({});
    const current = f.identity.recordContext;
    f.identity.recordContext = thread => ({ ...current(thread), keyring: { writer: mini.device } });
    await refuse();
    for (const revoked of [vm.device, phone.device]) {
      f.identity.recordContext = thread => ({ ...current(thread), list: {
        requireActive: (id, role) => {
          if (id === revoked) throw new ProtocolError("revoked_device", "Fixture revoked");
          return f.list.requireActive(id, role);
        },
      } });
      await refuse();
    }
  });

  test("secret_provide seals request, bind and value to the verified machine key for each offered delivery", async () => {
    const f = fixture();
    f.put(record("itm_secret", "secret_request", { ...secretData, consumer: { kind: "http" }, login: { runtime: "codex" } }));
    const value = "fixture credential";
    for (const delivery of ["use", "runtime_login", "file"] as const) {
      const { body } = await f.completes(f.source.commandActions!.provideSecret(THREAD, "itm_secret", value, delivery));
      expect(body).toEqual({ op: "secret_provide", ...secretFields, delivery, sealed: expect.any(String) });
      const sealed = fromB64u(String(body.sealed));
      const plaintext = openSealedBox(mini.box.secretKey, sealed);
      expect(new TextDecoder().decode(plaintext)).toBe(JSON.stringify({ bind: BIND, request: "sec_1", value }));
      expect(() => openSealedBox(vm.box.secretKey, sealed)).toThrow();
      expect(JSON.stringify(body)).not.toContain(value);
    }
  });

  test("secret_provide refuses unoffered deliveries and a target other than the writer", async () => {
    const f = fixture();
    f.put(record("itm_secret", "secret_request", secretData));
    for (const delivery of ["use", "runtime_login"] as const) {
      await expect(f.source.commandActions!.provideSecret(THREAD, "itm_secret", "fixture", delivery))
        .rejects.toMatchObject({ code: "delivery_not_offered" });
    }
    f.put(record("itm_secret", "secret_request", { ...secretData, target: vm.device }));
    await expect(f.source.commandActions!.provideSecret(THREAD, "itm_secret", "fixture", "file"))
      .rejects.toMatchObject({ code: "not_target" });
    expect(f.sent).toHaveLength(0);
  });

  test("secret_decline signs the identity of the waiting request", async () => {
    const f = fixture();
    f.put(record("itm_secret", "secret_request", secretData));
    const { body } = await f.completes(f.source.commandActions!.declineSecret(THREAD, "itm_secret"));
    expect(body).toEqual({ op: "secret_decline", ...secretFields });
  });

  test("secret_delete signs the identity of the completed request", async () => {
    const f = fixture();
    f.put(record("itm_secret", "secret_request", { ...secretData, resolution: { deleteAt: FUTURE } }, "completed"));
    const { body } = await f.completes(f.source.commandActions!.deleteSecret(THREAD, "itm_secret"));
    expect(body).toEqual({ op: "secret_delete", ...secretFields });
  });

  test("only a verified result from the target with the derived id correlates to a pending command", async () => {
    const f = fixture();
    expect(resultCommandId({ from: "dev_client", to: "dev_machine", id: "cmd_1" })).toBe("res_t4hqw3ppjcrcgx66vyrqqioh7b");
    const first = f.source.sendMessage(THREAD, "first");
    const second = f.source.sendMessage(THREAD, "second");
    const { envelope: a } = await f.next(0);
    const { envelope: b } = await f.next(1);
    const commandResult = f.result(a);
    expect(await f.client.receiveResult({ ...commandResult, sig: b.sig })).toBe("drop");
    expect(await f.client.receiveResult(f.result(a, {}, mac))).toBe("drop");
    expect(await f.client.receiveResult(f.result(a, {}, vm, resultCommandId({ ...a, to: vm.device })))).toBe("drop");
    expect(await f.client.receiveResult(f.result(a, {}, mini, "res_wrong"))).toBe("drop");
    expect(await f.client.receiveResult(f.result(a, { replyTo: b.id }))).toBe("drop");
    expect(await f.client.receiveResult(f.result(a, { reason: "invalid" }))).toBe("drop");
    expect(await f.client.receiveResult(f.result(a, { blob: {} }))).toBe("drop");
    expect(await f.client.receiveResult(f.result(a, { op: "task_ack" }))).toBe("not_a_result");
    expect(await f.client.receiveResult(commandResult)).toBe("handled");
    await first;

    expect(await f.client.receiveResult(f.result(b, { outcome: "rejected", reason: "stale_run" }))).toBe("handled");
    await expect(second).rejects.toMatchObject({ code: "stale_run", result: { replyTo: b.id, outcome: "rejected" } });
    expect(await f.client.receiveResult(commandResult)).toBe("drop"); // ACK a redelivery for a closed request.
  });

  test("a reply waits for the device list and maps unknown rejection codes to internal_error", async () => {
    const f = fixture();
    const pending = f.source.sendMessage(THREAD, "Message");
    const { envelope } = await f.next(0);
    const raw = f.result(envelope, { outcome: "rejected", reason: "unknown_future_reason" });
    const open = f.identity.openCommand;
    f.identity.openCommand = async () => { throw new ProtocolError("list_behind", "Need more device list entries"); };
    await expect(f.client.receiveResult(raw)).rejects.toMatchObject({ code: "list_behind" });
    f.identity.openCommand = open;
    expect(await f.client.receiveResult(raw)).toBe("handled");
    await expect(pending).rejects.toMatchObject({ code: "internal_error" });
  });

  test("cold device-list sync longer than the short write window signs and submits exactly once", async () => {
    const f = fixture();
    const sign = f.identity.signCommand;
    const ids: string[] = [];
    f.identity.signCommand = (to, id, body) => {
      ids.push(id);
      if (ids.length <= 6) throw new ProtocolError("list_behind", "startup");
      return sign(to, id, body);
    };
    const submitted: string[] = [];
    f.connection.send = command => {
      submitted.push(command.id);
      void f.client.receiveResult(f.result(command));
      return true;
    };
    await f.source.sendMessage(THREAD, "Cold launch");
    expect(ids).toHaveLength(7);
    expect([...new Set(ids)]).toEqual(submitted);
    expect(submitted).toHaveLength(1);
  });

  test("a verified history conflict stops a pending cold send before another signing attempt", async () => {
    for (const initial of [true, false]) {
      const f = fixture();
      let blocked = initial;
      let signatures = 0;
      f.connection.recoveryPending = () => blocked;
      f.identity.signCommand = () => {
        signatures++;
        blocked = true;
        throw new ProtocolError("list_behind", "startup");
      };
      await expect(f.source.sendMessage(THREAD, "No replay")).rejects.toMatchObject({ code: "needs_recovery" });
      expect(signatures).toBe(initial ? 0 : 1);
      expect(f.sent).toHaveLength(0);
    }
  });

  test("a closed session or a device fork during cold sync never sends", async () => {
    for (const code of ["closed", "fork"] as const) {
      const f = fixture();
      let attempts = 0;
      f.identity.signCommand = () => {
        if (++attempts === 1) {
          if (code === "closed") f.client.close();
          throw new ProtocolError("list_behind", "startup");
        }
        throw new ProtocolError("fork", "conflicting checkpoint");
      };
      await expect(f.source.sendMessage(THREAD, "Never submit")).rejects.toMatchObject({ code });
      expect(attempts).toBe(code === "closed" ? 1 : 2);
      expect(f.sent).toHaveLength(0);
    }
  });

  test("a result can arrive before a relay acknowledgement", async () => {
    const f = fixture();
    let received: Promise<ResultReceipt> | undefined;
    f.connection.send = command => {
      received = f.client.receiveResult(f.result(command));
      return true;
    };
    await f.source.sendMessage(THREAD, "Immediate result");
    expect(await received).toBe("handled");
  });

  test("a relay that cannot send releases the pending action immediately", async () => {
    const f = fixture();
    f.connection.send = () => false;
    await expect(f.source.sendMessage(THREAD, "Can't reach the relay")).rejects.toMatchObject({ code: "not_sent" });
  });

  test("send carries only ref ids, and queue while limited is a plain queue send", async () => {
    const f = fixture();
    const refs = [{ ref: "ref_7", label: "L1-3" }];
    const { body } = await f.completes(f.source.queue(THREAD, "Hello", undefined, [], refs));
    expect(body).toEqual({ op: "send", thread: THREAD, text: "Hello", delivery: "queue", refs: [{ ref: "ref_7" }] });
    await expect(f.source.replyToSubtask(THREAD, "itm_t", "x", [], refs)).rejects.toMatchObject({ code: "unsupported_op" });
  });

  test("limit_resume signs the closed §5.2 body for the waiting pause of a run or an attempt", async () => {
    const f = fixture();
    const pause = (extra: Record<string, unknown> = {}) => ({ pauseId: "pause_1", account: "a", ...extra });
    f.put({ ...record("itm_limit", "limit", pause()), run: "run_9" });
    const a = await f.completes(f.source.limits.limitResume(THREAD, { run: "run_9" }, true));
    expect(a.body).toEqual({ op: "limit_resume", thread: THREAD, pauseId: "pause_1", run: "run_9", enabled: true, origin: "user" });
    const off = await f.completes(f.source.limits.limitResume(THREAD, { run: "run_9" }, false));
    expect(off.body).toMatchObject({ enabled: false });
    expect("now" in off.body).toBe(false);
    const now = f.source.limits.retryNow(THREAD, { run: "run_9" });
    void now.catch(() => {});
    const cmd = await f.take();
    expect(cmd.body).toEqual({ op: "limit_resume", thread: THREAD, pauseId: "pause_1", run: "run_9", enabled: true, now: true, origin: "user" });
    expect(await f.client.receiveResult(f.result(cmd.envelope, { disposition: "dispatched", run: "run_10" }, cmd.target))).toBe("handled");
    expect(await now).toBe(true);

    f.put({ ...record("itm_limit", "limit", pause({ attempt: "tsk_1.a1" })), run: "run_c" }, CHILD);
    const child = await f.completes(f.source.limits.limitResume(CHILD, { attempt: "tsk_1.a1" }, true));
    expect(child.envelope.to).toBe(vm.device);
    expect(child.body).toEqual({ op: "limit_resume", thread: CHILD, pauseId: "pause_1", attempt: "tsk_1.a1", enabled: true, origin: "user" });

    await expect(f.source.limits.limitResume(THREAD, { run: "run_old" }, true)).rejects.toMatchObject({ code: "not_limited" });
    await expect(f.source.limits.limitResume(THREAD, { attempt: "tsk_1.a1" }, true)).rejects.toMatchObject({ code: "not_limited" });
  });

  test("capture refuses a signed result whose projected ref has the wrong URI or type-specific provenance", async () => {
    const f = fixture();
    const source = { item: "itm_command", sourceEpoch: 0, sourceSeq: 2 };
    const snapshot = "exact line";
    const ref = "ref_terminal";
    f.put(record(source.item, "command", { output: snapshot }, "completed"));
    const data = {
      machine: mini.device, type: "terminal", uri: `bosun://thread/${THREAD}/ref/terminal`,
      contentHash: b64u(sha256(new TextEncoder().encode(snapshot))), snapshot, lines: [1, 1], source,
    };
    for (const patch of [
      { uri: `bosun://thread/${CHILD}/ref/terminal` },
      { source: { ...source, selection: [0, snapshot.length] } },
    ]) {
      f.put(record(ref, "ref", { ...data, ...patch }, "completed"));
      const pending = f.source.createReference(THREAD, { type: "terminal", sourceId: source.item, source, range: [1, 1] });
      void pending.catch(() => {});
      const { envelope, target } = await f.take();
      expect(await f.client.receiveResult(f.result(envelope, { thread: THREAD, item: ref }, target))).toBe("handled");
      await expect(pending).rejects.toMatchObject({ code: "invalid" });
    }
  });

  test("read_ref goes to the source machine with a closed body and checks the private result", async () => {
    const f = fixture();
    const bytes = new Uint8Array([1, 2, 3]);
    const png = (item: string, data: Record<string, unknown>) => ({ item, kind: "ref", status: "completed", ts: 5, data } as unknown as RecordBody);
    f.put(png("ref_t", { type: "terminal", snapshot: "a\nb" }));
    f.put(png("ref_i", { type: "image", mime: "image/png", contentHash: b64u(sha256(bytes)), snapshot: b64u(bytes) }));

    const ranged = f.source.readRef({ ref: "ref_t", range: [2, 2] });
    void ranged.catch(() => {});
    const first = await f.take();
    expect(first.envelope.to).toBe(mini.device);
    expect(first.body).toEqual({ op: "read_ref", ref: "ref_t", range: [2, 2] });
    // A result without its `reference` fails closed.
    expect(await f.client.receiveResult(f.result(first.envelope, {}, first.target))).toBe("handled");
    await expect(ranged).rejects.toMatchObject({ code: "invalid" });

    const ok = f.source.readRef({ ref: "ref_t" });
    const cmd = await f.take();
    expect(cmd.body).toEqual({ op: "read_ref", ref: "ref_t" });
    const reference = { type: "terminal", ref: "ref_t", capturedAt: 5, source: "snapshot", text: "a\nb", lines: [1, 2] };
    expect(await f.client.receiveResult(f.result(cmd.envelope, { reference }, cmd.target))).toBe("handled");
    expect(await ok).toEqual({ type: "terminal", text: "a\nb", range: [1, 2] });

    const bad = f.source.readRef({ ref: "ref_i" });
    void bad.catch(() => {});
    const imageCmd = await f.take();
    const image = { type: "image", ref: "ref_i", capturedAt: 5, source: "snapshot", mime: "image/png", base64url: b64u(new Uint8Array([9])) };
    expect(await f.client.receiveResult(f.result(imageCmd.envelope, { reference: image }, imageCmd.target))).toBe("handled");
    await expect(bad).rejects.toMatchObject({ code: "invalid" });
    await expect(f.source.readRef({ ref: "ref_missing" })).rejects.toMatchObject({ code: "not_found" });
  });
});

test("the incoming task card signs its exact binding and correlates a stale rejection", async () => {
  const f = fixture();
  const request = "req_task";
  const binding = { target: vm.device, task: TASK, attempt: ATTEMPT, request, spawnDigest: commandDigest("spawn") };
  const pending = f.client.decideTask(binding, "accept", true);
  void pending.catch(() => {});
  const { envelope, body } = await f.next(0);
  expect(envelope.to).toBe(vm.device);
  expect(body).toEqual({
    op: "task_decide", task: TASK, attempt: ATTEMPT, request,
    spawnDigest: binding.spawnDigest, decision: "accept", remember: true,
  });
  expect(await f.client.receiveResult(f.result(envelope, { outcome: "rejected", reason: "stale_task" }, vm))).toBe("handled");
  await expect(pending).rejects.toMatchObject({ code: "stale_task" });
});

test("a policy edit signs its effective revision precondition without a thread id", async () => {
  const f = fixture();
  const rule = { decision: "ask", maxMode: "approval_required", projects: "all", runtimes: "all" } as const;
  const pending = f.client.setTaskPolicy(vm.device, "default", rule, 0);
  const { envelope, body } = await f.next(0);
  expect(envelope.to).toBe(vm.device);
  expect(body).toEqual({ op: "policy_set", source: "default", ...rule, ifRevision: 0 });
  expect(await f.client.receiveResult(f.result(envelope, { revision: 1 }, vm))).toBe("handled");
  expect(await pending).toMatchObject({ disposition: "applied", revision: 1 });
});

test("policy results reject an open or mismatched accepted disposition", async () => {
  const f = fixture();
  const binding = { target: vm.device, task: TASK, attempt: ATTEMPT, request: "req_task", spawnDigest: commandDigest("spawn") };
  for (const [index, details] of [
    { revision: 1, attempt: "tsk_1.a3", state: "accepted" },
    { revision: 1, attempt: ATTEMPT, state: "accepted", thread: THREAD },
    { revision: 1, attempt: ATTEMPT, state: "accepted", rememberSkipped: false },
    {},
  ].entries()) {
    const pending = f.client.decideTask(binding, "accept");
    void pending.catch(() => {});
    const { envelope } = await f.next(index);
    expect(await f.client.receiveResult(f.result(envelope, details, vm))).toBe("handled");
    await expect(pending).rejects.toMatchObject({ code: "invalid" });
  }
});

test("signed PR detail is confined to the tracked PR, its writer and its response thread", async () => {
  const f = fixture();
  const ref = { repo: "demo/project", number: 71 };
  const snapshot = {
    ...ref, url: "https://github.com/demo/project/pull/71", title: "Thread PR", draft: false,
    state: "OPEN", headBranch: "feature", baseBranch: "main", headSha: "a".repeat(40), checks: [], reviews: [],
  };
  f.put(record("itm_pr_snapshot", "notice", { code: "pr_snapshot", snapshot }, "completed"));
  await expect(f.source.readPullRequest!(CHILD, ref)).rejects.toMatchObject({ code: "not_found" });
  await expect(f.source.readPullRequest!(THREAD, { ...ref, number: 72 })).rejects.toMatchObject({ code: "not_found" });
  expect(f.sent).toHaveLength(0);

  const rejected = f.source.readPullRequest!(THREAD, ref);
  void rejected.catch(() => {});
  const wrong = await f.take();
  expect(wrong.body).toEqual({ op: "pr.detail", thread: THREAD });
  expect(wrong.target).toBe(mini);
  expect(await f.client.receiveResult(f.result(wrong.envelope, { thread: CHILD, pr: snapshot }))).toBe("handled");
  await expect(rejected).rejects.toMatchObject({ code: "invalid" });

  const accepted = f.source.readPullRequest!(THREAD, ref);
  const read = await f.take();
  expect(await f.client.receiveResult(f.result(read.envelope, { thread: THREAD, pr: snapshot }, vm))).toBe("drop");
  expect(await f.client.receiveResult(f.result(read.envelope, {
    thread: THREAD, pr: { ...snapshot, state: "MERGED", title: "Updated from the writer" },
  }))).toBe("handled");
  expect(await accepted).toMatchObject({ ...ref, state: "merged", title: "Updated from the writer", reviewDecision: "unknown",
    snapshot: { source: "query", syncFailed: false }, files: [] });
});

test("signed merge refuses a mismatched challenge or invalidated confirmation before mutation", async () => {
  const f = fixture();
  const ref = { repo: "demo/project", number: 71 };
  const expectedHeadSha = "a".repeat(40);
  const snapshot = {
    ...ref, url: "https://github.com/demo/project/pull/71", title: "Thread PR", draft: false,
    state: "OPEN", headBranch: "feature", baseBranch: "main", headSha: expectedHeadSha, checks: [], reviews: [],
  };
  f.put(record("itm_pr_snapshot", "notice", { code: "pr_snapshot", snapshot }, "completed"));
  const target = {
    op: "pr.merge", thread: THREAD, ...ref, method: "squash", expectedHeadSha, challenge: "3efb3ca0-0613-4db2-bcbb-dcd633f7c47b",
  };
  let selected = true;
  const confirm = () => f.source.mergePullRequest(THREAD, { ...ref, expectedHeadSha, method: "squash" }, () => selected);
  for (const change of [
    { thread: CHILD }, { repo: "other/project" }, { number: 72 }, { method: "merge" },
    { expectedHeadSha: "b".repeat(40) }, { challenge: "invalid" }, { extra: "unexpected" },
  ]) {
    const pending = confirm();
    const request = await f.take();
    expect(request.body).toEqual({ op: "pr.mergeTarget", thread: THREAD });
    expect(await f.client.receiveResult(f.result(request.envelope, { thread: THREAD, pr: { ...target, ...change } }))).toBe("handled");
    expect(await pending).toBeFalse();
  }
  const pending = confirm();
  const request = await f.take();
  selected = false;
  expect(await f.client.receiveResult(f.result(request.envelope, { thread: THREAD, pr: target }))).toBe("handled");
  expect(await pending).toBeFalse();
  expect(f.sent).toHaveLength(8);
});

test("signed PR diff binds the writer, exact reply and current projected head", async () => {
  const f = fixture();
  const ref = { repo: "demo/project", number: 71 };
  const expectedHeadSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const snapshot = {
    ...ref, url: "https://github.com/demo/project/pull/71", title: "Thread PR", draft: false,
    state: "OPEN", headBranch: "feature", baseBranch: "main", headSha: expectedHeadSha, checks: [], reviews: [],
  };
  const show = (headSha: string) => f.put(record("itm_pr_snapshot", "notice",
    { code: "pr_snapshot", snapshot: { ...snapshot, headSha } }, "completed"));
  show(expectedHeadSha);
  const target = { ...ref, expectedHeadSha };
  const patch = "diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n";
  const pr = { ...ref, headSha: expectedHeadSha, baseSha, diff: patch };
  const result = { thread: THREAD, pr };
  const read = () => f.source.readPullRequestDiff!(THREAD, target);
  await expect(f.source.readPullRequestDiff!(CHILD, target)).rejects.toMatchObject({ code: "not_found" });
  await expect(f.source.readPullRequestDiff!(THREAD, { ...target, expectedHeadSha: baseSha })).rejects.toMatchObject({ code: "stale" });
  expect(f.sent).toHaveLength(0);

  for (const changed of [
    { ...result, thread: CHILD }, { ...result, pr: { ...pr, repo: "other/project" } },
    { ...result, pr: { ...pr, headSha: baseSha } }, { ...result, pr: { ...pr, number: 72 } },
    { ...result, pr: { ...pr, extra: true } }, { ...result, pr: { ...pr, diff: patch.split("+new")[0] } },
    { ...result, reference: {} },
  ]) {
    const pending = read();
    void pending.catch(() => {});
    const request = await f.take();
    expect(request.body).toEqual({ op: "pr.diff", thread: THREAD, ...target });
    expect(await f.client.receiveResult(f.result(request.envelope, changed))).toBe("handled");
    await expect(pending).rejects.toMatchObject({ code: "invalid" });
  }

  const accepted = read();
  const matching = await f.take();
  expect(await f.client.receiveResult(f.result(matching.envelope, result, vm))).toBe("drop");
  expect(await f.client.receiveResult(f.result(matching.envelope, result))).toBe("handled");
  expect(await accepted).toEqual(pr);

  const late = read();
  void late.catch(() => {});
  const older = await f.take();
  show(baseSha);
  expect(await f.client.receiveResult(f.result(older.envelope, result))).toBe("handled");
  await expect(late).rejects.toMatchObject({ code: "stale" });
});

test("a PR checkout refusal or an indeterminate result reaches the caller as its reason, never as a success", async () => {
  const reasons = ["invalid", "unsupported_op", "not_client", "expired", "unknown_project", "read_only_thread", "not_found", "busy", "conflict",
    "stale", "unavailable", "gh_missing", "gh_not_logged_in", "github_no_access"];
  for (const reason of [...reasons, "delivery_unknown"]) {
    const f = fixture();
    try {
      const thread = newThread(account.account, mini.device).thread;
      const target = { repo: "fixture/repo", number: 7, expectedHeadSha: "a".repeat(40) };
      const pending = f.source.checkoutPullRequest!(thread, target, async () => true);
      void pending.catch(() => {});
      const { envelope } = await f.take();
      const body = reason === "delivery_unknown" ? { outcome: "indeterminate", reason, thread } : { outcome: "rejected", reason };
      expect(await f.client.receiveResult(f.result(envelope, body))).toBe("handled");
      await expect(pending).rejects.toMatchObject({ code: reason });
    } finally { f.client.close(); }
  }
});

test("PR checkout signs only a freshly confirmed writer and exact PR revision", async () => {
  const f = fixture();
  try {
    const thread = newThread(account.account, mini.device).thread;
    const target = { repo: "fixture/repo", number: 7, expectedHeadSha: "a".repeat(40) };
    const checkout = f.source.checkoutPullRequest!.bind(f.source);
    expect(await checkout(thread, target, async () => false)).toBeUndefined();
    expect(f.sent).toHaveLength(0);
    const started = Date.now();
    const pending = checkout(thread, target, async binding => {
      expect(binding).toEqual({ ...target, thread, writer: mini.device });
      expect(f.sent).toHaveLength(0);
      return true;
    });
    void pending.catch(() => {});
    const { body, envelope } = await f.take();
    expect(body).toEqual({ ...target, op: "pr.checkout", origin: "user", thread, expiresAt: expect.any(Number) });
    expect(body.expiresAt as number).toBeGreaterThanOrEqual(started);
    expect(body.expiresAt as number).toBeLessThanOrEqual(Date.now() + 90_000);
    const prCheckout = { repo: target.repo, number: target.number, headSha: target.expectedHeadSha };
    expect(await f.client.receiveResult(f.result(envelope, { thread, prCheckout }, vm))).toBe("drop");
    expect(await f.client.receiveResult(f.result(envelope, { thread, prCheckout }))).toBe("handled");
    expect(await pending).toEqual(prCheckout);
  } finally { f.client.close(); }
});

test("PR checkout opts in only for the selected verified writer and carries its refusal detail", async () => {
  const directory = new MachineDirectory();
  const f = fixture(undefined, undefined, true, directory);
  try {
    directory.sync({ key: ACCOUNT_KEY.key, machines: [mini.device, vm.device] });
    const accountKeys = new Keyring(account.account);
    accountKeys.add(ACCOUNT_KEY);
    const advertise = (author: typeof mini) => directory.apply(openDiscovery(buildDiscovery({
      account: account.account, author, seq: 1, accountKey: ACCOUNT_KEY,
      inventory: { name: "Fixture", at: 1, prCheckoutRefusalDetails: true },
    }), { list: f.list, accountKeys }));
    const thread = newThread(account.account, mini.device).thread;
    const target = { repo: "fixture/repo", number: 7, expectedHeadSha: "a".repeat(40) };
    const refusal = { outcome: "rejected", reason: "unavailable", detail: "partial_clone" };
    advertise(vm);
    const base = f.source.checkoutPullRequest!(thread, target, async () => true);
    void base.catch(() => {});
    const first = await f.take();
    expect(first.body).not.toHaveProperty("refusalDetails");
    expect(await f.client.receiveResult(f.result(first.envelope, refusal))).toBe("drop");
    await expect(base).rejects.toMatchObject({ code: "invalid" });

    advertise(mini);
    const optedIn = f.source.checkoutPullRequest!(thread, target, async () => true);
    void optedIn.catch(() => {});
    const second = await f.take();
    expect(second.body.refusalDetails).toBe(true);
    expect(await f.client.receiveResult(f.result(second.envelope, refusal))).toBe("handled");
    await expect(optedIn).rejects.toMatchObject({ code: "unavailable", detail: "partial_clone" });
  } finally { f.client.close(); }
});
