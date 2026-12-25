import { expect, test } from "bun:test";
import { join } from "node:path";
import { canonicalBytes, openBlob, sealBlob, sha256, type BlobReference } from "@bosun/crypto";
import { buildThreadMeta, commitThreadKey, cutoffFor, DeviceList, deviceSigner, Keyring, newKey, openThreadFrame, revokeEntry, threadKey } from "@bosun/identity";
import { b64u, buildMeta, buildRecord, FrameSender, genesisHash, ITEM_KINDS, LIMIT_ITEM, META_FUTURE_MS, RUN_PROGRESS_BLOCKERS, type FrameEnvelope, type ItemKind, type MetaEnvelope, type RecordBody } from "@bosun/protocol";
import { computePlanBind, planHash } from "../../apps/bosund/src/adapters/bind";
import { fileChanges as codexFileChanges } from "../../apps/bosund/src/adapters/codex/records";
import { runtimeAdapterFactory } from "../../apps/bosund/src/adapters/factory";
import { secretBind } from "../../apps/bosund/src/secrets/index";
import { fixture as bosunFixture } from "../../apps/bosund/src/testing/e2e";
import { CachedDataSource } from "../../apps/client/src/data/cached";
import { attention } from "../../apps/client/src/data/pending-approvals";
import { diffReplyText, reviewableChange } from "../../apps/client/src/data/live-diff-notes";
import { PR_SNAPSHOT_ITEM, pullRequestLink } from "../../apps/client/src/data/pull-requests";
import { RecordProjection, type ProjectionStore } from "../../apps/client/src/data/record-projection";
import { firstPoint, labelAt, type RunLabel } from "../../apps/client/src/data/run-labels";
import { taskBoard } from "../../apps/client/src/data/task-board";
import { timelineItem } from "../../apps/client/src/data/record-view";
import { isImported, resolveT3Resume, type NativeImportHeader, type T3ThreadHeader } from "../../apps/client/src/data/t3";
import { comparePosition, type DataEvent, type Position } from "../../apps/client/src/data/types";
import { account, ACTIVE, AT, fixtureEntries, mac, mini, phone, vm } from "../../packages/identity/src/fixture";
import { testFrameReplayStore } from "../../packages/identity/src/frame-replay.fixture";

type Batch = Parameters<ProjectionStore["applyProjection"]>[0];
type Row = NonNullable<Batch["records"]>[number];
type Head = NonNullable<Batch["cursors"]>[number];

test("a signed Codex new-file approval projects the exact proposed line before the client decides", async () => {
  const f = await bosunFixture();
  try {
    const server = join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts");
    await f.bosund({ openAdapter: runtimeAdapterFactory({ discover: async () => [], codex: { argv: [process.execPath, server, "add-approval"] } }) });
    const thread = await f.createThread("codex");
    expect(await f.client.call({ op: "send", thread, text: "propose a file", delivery: "new" })).toMatchObject({ outcome: "accepted" });
    const offer = await f.client.waitFor(thread, b => b.kind === "approval_request" && b.status === "waiting", "new-file approval");
    expect(offer.data.action).toMatchObject({ changes: [{
      path: "new-fixture.txt", kind: "add", diffSha256: b64u(sha256(new TextEncoder().encode("synthetic addition\n"))),
    }] });
    expect(timelineItem(offer)).toMatchObject({
      kind: "approval", state: "pending", type: "file_change", command: "新建 new-fixture.txt",
      counts: { added: 1, removed: 0 }, offeredScopes: ["once"],
      diff: { file: "new-fixture.txt", lines: [{ type: "add", newLine: 1, text: "synthetic addition" }] },
    });
    expect(JSON.stringify(f.client.inbox)).not.toContain("synthetic addition");
    expect(f.logs.join("\n")).not.toContain("synthetic addition");

    expect(await f.client.call({
      op: "approve", thread, request: offer.data.request, bind: offer.data.bind, decision: "approve_once", scope: "once",
    })).toMatchObject({ outcome: "accepted", disposition: "applied" });
    const resolved = await f.client.waitFor(thread, b => b.item === offer.item && b.status === "completed", "signed decision");
    expect(resolved.data.resolution).toMatchObject({ decision: "approve_once", by: f.client.keys.device });
    expect(f.client.alerts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test.each(["mixed", "two"])("a signed %s-file Codex approval includes each available diff", async variant => {
  const f = await bosunFixture();
  try {
    const server = join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts");
    await f.bosund({ openAdapter: runtimeAdapterFactory({ discover: async () => [], codex: { argv: [process.execPath, server, "add-approval", variant] } }) });
    const thread = await f.createThread("codex");
    await f.client.call({ op: "send", thread, text: "propose fixture changes", delivery: "new" });
    const offer = await f.client.waitFor(thread, b => b.kind === "approval_request" && b.status === "waiting", "file approval");
    const card = timelineItem(offer);
    if (card?.kind !== "approval") throw new Error("Expected a projected approval card");
    expect(card.diffs?.map(change => [change.index, change.diff.file])).toEqual(
      variant === "mixed" ? [[0, "old-fixture.txt"], [1, "new-fixture.txt"]] : [[0, "new-fixture.txt"], [1, "escaping.txt"]],
    );
    if (variant === "mixed") {
      expect(card.diffs?.[0]?.diff.lines.map(line => [line.type, line.text]))
        .toEqual([["del", "old"], ["add", "new"]]);
    }
    if (variant === "two") {
      expect(card.diffs?.[1]?.diff.lines.map(line => line.text))
        .toEqual([String.raw`literal \\u{9}`, String.raw`actual \u{9}`]);
    }
    expect(await f.client.call({ op: "approve", thread, request: offer.data.request, bind: offer.data.bind,
      decision: "approve_once", scope: "once" })).toMatchObject({ outcome: "accepted" });
    await f.client.waitFor(thread, b => b.item === offer.item && b.status === "completed", "signed decision");
  } finally {
    await f.cleanup();
  }
});

test.each(["oversize", "near-cap"])("a refused %s file approval declines the native request", async variant => {
  const f = await bosunFixture();
  try {
    const server = join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts");
    await f.bosund({
      openAdapter: runtimeAdapterFactory({ discover: async () => [], codex: { argv: [process.execPath, server, "add-approval", variant] } }),
      ...(variant === "near-cap" && { maxRecordBytes: 1671 }),
    });
    const thread = await f.createThread("codex");
    await f.client.call({ op: "send", thread, text: "propose an oversized fixture", delivery: "new" });
    const refusal = await f.client.waitFor(thread, b => b.kind === "approval_request" && b.status === "cancelled", "publication refused");
    expect(refusal.data.reason).toBe("record_too_large");
    expect(refusal.data.bind).toBeUndefined();
    expect(f.client.bodies(thread).some(body => body.kind === "approval_request" && body.status === "waiting")).toBe(false);
    await f.client.waitFor(thread, b => b.kind === "run" && b.status === "completed", "native decline settled the turn");
  } finally {
    await f.cleanup();
  }
});

test("a signed Codex addition without a final newline keeps its marker and line count", async () => {
  const f = await bosunFixture();
  try {
    const server = join(import.meta.dir, "../../apps/bosund/src/adapters/codex/fake-app-server.ts");
    await f.bosund({ openAdapter: runtimeAdapterFactory({ discover: async () => [], codex: { argv: [process.execPath, server, "add-approval", "no-eol"] } }) });
    const thread = await f.createThread("codex");
    await f.client.call({ op: "send", thread, text: "propose an addition without a newline", delivery: "new" });
    const offer = await f.client.waitFor(thread, b => b.kind === "approval_request" && b.status === "waiting", "file approval");
    expect(timelineItem(offer)).toMatchObject({
      counts: { added: 1, removed: 0 },
      diff: { file: "new-fixture.txt", header: "文件末尾无换行",
        lines: [{ type: "add", newLine: 1, text: "synthetic addition" }] },
    });
  } finally {
    await f.cleanup();
  }
});

class Store implements ProjectionStore {
  readonly headers = new Map<string, NonNullable<Batch["threads"]>[number]>();
  readonly records = new Map<string, Row>();
  readonly cursors = new Map<string, Head>();
  readonly metaEnvelopes = new Map<string, MetaEnvelope>();
  readonly searchArchives = new Map<string, boolean>();
  private readonly stages = new Map<string, Batch>();
  fail = false;
  writes = 0;
  timelineReads = 0;

  async applyProjection(batch: Batch) {
    if (this.fail) throw new Error("write failed");
    this.writes++;
    const stage = batch.historyStage;
    if (stage?.operation.kind === "append") {
      const pending = this.stages.get(stage.id);
      this.stages.set(stage.id, {
        records: [...pending?.records ?? [], ...batch.records ?? []],
        cursors: [...pending?.cursors ?? [], ...batch.cursors ?? []],
        metaEnvelopes: [...pending?.metaEnvelopes ?? [], ...batch.metaEnvelopes ?? []],
      });
      return;
    }
    if (stage) {
      const pending = this.stages.get(stage.id);
      this.stages.delete(stage.id);
      if (stage.operation.kind === "discard") return;
      for (const [id, row] of this.records) if (row.threadId === stage.thread) this.records.delete(id);
      for (const [id, row] of this.cursors) if (row.threadId === stage.thread) this.cursors.delete(id);
      batch = { ...pending, ...(batch.threads && { threads: batch.threads }) };
    }
    for (const header of batch.threads ?? []) this.headers.set(header.id, header);
    for (const row of batch.records ?? []) this.records.set(`${row.threadId}/${row.itemId}`, row);
    for (const cursor of batch.cursors ?? []) this.cursors.set(`${cursor.threadId}/${cursor.epoch}`, cursor);
    for (const envelope of batch.metaEnvelopes ?? []) this.metaEnvelopes.set(envelope.sig, envelope);
    for (const { thread, archived } of batch.searchArchives ?? []) {
      if (archived === null) this.searchArchives.delete(thread);
      else this.searchArchives.set(thread, archived);
    }
  }

  async listThreads() { return [...this.headers.values()]; }
  async threadState(threadId: string, includeMetaProofs = false) {
    return {
      cursors: [...this.cursors.values()].filter(cursor => cursor.threadId === threadId),
      ...(includeMetaProofs ? {
        metaEnvelopes: [...this.metaEnvelopes.values()].filter(proof => proof.thread === threadId),
        searchArchive: this.searchArchives.get(threadId) ?? null,
      } : {}),
    };
  }
  async timeline(id: string, before: Position | null, limit: number, visibleOnly = false) {
    this.timelineReads++;
    return [...this.records.values()]
      .filter(row => row.threadId === id && (!visibleOnly ||
        (!["thread", "run", "snapshot", "run_progress"].includes(row.item.kind) && row.itemId !== PR_SNAPSHOT_ITEM)))
      .filter(row => !before || comparePosition(row, before) < 0)
      .sort((a, b) => comparePosition(b, a)).slice(0, limit);
  }
  async timelineAfter() { return []; }
  async timelineAround(id: string, itemId: string) {
    const item = this.records.get(`${id}/${itemId}`);
    return item?.threadId === id ? { item, older: [], newer: [] } : null;
  }
  async search() { return []; }
  async searchThread() { return []; }
}

const body = (item: string, kind: RecordBody["kind"], status: RecordBody["status"], data = {}): RecordBody =>
  ({ item, kind, status, data, ts: 1 });

function fixture(machine = mini) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const { thread, key } = threadKey({ list, writer: machine });
  const keyring = new Keyring(thread.thread);
  keyring.add(key);
  const context = { list, keyring };
  const writer = { deviceId: machine.device, signingSeed: machine.sign.seed };
  let prev = genesisHash();
  let seq = 0;
  let current = key;
  let epoch = 0;
  const rec = (body: RecordBody) => {
    const sealed = buildRecord({ thread: thread.thread, epoch, seq: ++seq, prev, body,
      threadKey: { id: current.key, key: current.secret }, writer });
    prev = sealed.hash;
    return sealed;
  };
  const snapshot = (items: RecordBody[] | "carry", meta?: unknown, state?: unknown) => {
    const data = {
      fromEpoch: epoch, upToSeq: seq, headHash: b64u(prev),
      ...(items === "carry" ? { items: 2, state: { carry: true }, meta: { inline: [] } }
        : state === undefined ? { items } : { items: items.length, state }),
      ...(meta !== undefined ? { meta } : {}),
    };
    epoch++;
    seq = 0;
    current = commitThreadKey(newKey(thread.thread, { key: `k${epoch + 1}`, fromEpoch: epoch }), thread, machine);
    keyring.add(current);
    return rec(body("snapshot", "snapshot", "completed", data));
  };
  const sender = new FrameSender();
  const acceptFrame = testFrameReplayStore();
  const frame = (idx: number, text: string, author = writer, under = current, item = "reply", part = "text") =>
    sender.build({ thread: thread.thread, author, key: { id: under.key, key: under.secret },
      body: { kind: "delta", item, part, idx, text } });
  const deltaSnapshot = (through: number, text: string, author = writer) =>
    sender.build({ thread: thread.thread, author, key: { id: current.key, key: current.secret },
      body: { kind: "delta_snapshot", item: "reply", part: "text", through, text } });
  const header = body("header", "thread", "completed", { machine: machine.device, runtime: "codex",
    project: { id: "project", path: "/fixture" } });
  const applyFrame = (projection: RecordProjection, frame: FrameEnvelope) => projection.applyFrame(
    thread.thread, (appliedEpoch, appliedKey) => openThreadFrame(frame, { ...context, appliedEpoch, appliedKey, acceptFrame }),
  );
  return { context, thread, id: thread.thread, rec, frame, deltaSnapshot, applyFrame, acceptFrame, snapshot, header, originalKey: key };
}

const importedHeader: T3ThreadHeader = {
  item: "itm_thread", kind: "thread", ts: 10, status: "completed",
  native: { provider: "codex", thread: "native-session" },
  data: {
    machine: mini.device, runtime: "codex", model: null, mode: "approval-required", title: "Imported history",
    cwd: "/fixture", project: { id: "project", path: "/fixture", title: "Fixture project" }, archived: false,
    importedFrom: { source: "t3", threadId: "old-thread", projectId: "old-project", createdAt: 10, updatedAt: 20 },
    nativeSessions: [{ id: "native-session", provider: "codex", cwd: "/fixture/worktree", active: true }],
  },
};


for (const [wire, runtime] of [["claude", "Claude Code"], ["codex", "Codex"]] as const) {
  for (const child of [false, true]) {
    test(`a signed ${runtime} secret request projects in a ${child ? "child" : "top-level"} thread`, async () => {
      const f = fixture(child ? vm : mini);
      const writer = child ? vm.device : mini.device;
      const disk = new Store();
      const projection = new RecordProjection(disk);
      const events: DataEvent[] = [];
      projection.subscribe(event => events.push(event));
      const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
      await apply(body("itm_thread", "thread", "completed", {
        ...f.header.data, runtime: wire,
        ...(child && { parent: { thread: fixture().id, task: "tsk_work", attempt: "tsk_work.a1" } }),
      }));
      const make = (item: string, consumer: Parameters<typeof secretBind>[0]["consumer"], target = writer, expiresAt = Date.now() + 60_000) => {
        const fields = {
          request: `sec_${item}`, label: "Fixture credential", consumer, login: wire === "codex" ? { runtime: "codex" } : null,
          ttlSec: 3_600, target, expiresAt, runtimeGen: "gen_fixture",
        };
        return { ...body(item, "secret_request", "waiting", { ...fields, bind: secretBind(fields), reason: "Use a fixture service" }), run: "run_fixture" };
      };
      const http = { kind: "http", host: "api.example.test", header: "Authorization", scheme: "Bearer" } as const;
      const broker = make("itm_http", http);
      const file = make("itm_file", null);
      const foreign = make("itm_untrusted", http, child ? mini.device : vm.device);
      const overdue = make("itm_overdue", null, writer, Date.now() - 1_000);
      const saved = make("itm_saved", null);
      for (const offer of [broker, file, foreign, overdue, saved]) await apply(offer);
      const binding = { request: file.data.request, bind: file.data.bind, runtimeGen: file.data.runtimeGen };
      const loaded = (view: RecordProjection, item: string) =>
        view.timeline(f.id, 20).then(rows => rows.find(row => row.item.id === item)?.item);
      const card = { kind: "secret", machine: writer, runtime, label: "Fixture credential", reason: "Use a fixture service", ttlHours: 1 };
      expect(events.find(event => event.type === "item" && event.item.id === file.item))
        .toMatchObject({ type: "item", threadId: f.id, item: { ...card, state: "waiting", consumer: null, binding } });
      expect(await loaded(projection, broker.item)).toMatchObject({ ...card, consumer: { kind: "http", host: http.host }, state: "waiting" });
      expect(await loaded(new RecordProjection(disk), file.item)).toMatchObject({ ...card, consumer: null, state: "waiting", binding });
      const foreignEvent = events.find(event => event.type === "item" && event.item.id === foreign.item);
      if (child) {
        const unavailable = { ...card, state: "waiting", unavailable: true };
        expect(foreignEvent).toMatchObject({ type: "item", item: unavailable });
        expect(await loaded(new RecordProjection(disk), foreign.item)).toMatchObject(unavailable);
        expect(await loaded(projection, foreign.item)).not.toHaveProperty("binding");
      } else {
        expect(foreignEvent).toBeUndefined();
        expect(await loaded(projection, foreign.item)).toBeUndefined();
      }
      expect(await loaded(projection, overdue.item)).toMatchObject({ state: "expired" });
      expect(await loaded(projection, overdue.item)).not.toHaveProperty("binding");
      await apply({ ...broker, status: "declined" });
      await apply({ ...file, status: "cancelled", data: { ...file.data, reason: "runtime_restarted" } });
      expect(await loaded(projection, broker.item)).toMatchObject({ state: "declined" });
      expect(await loaded(new RecordProjection(disk), file.item)).toMatchObject({ state: "cancelled", cancelReason: "runtime_restarted" });
      expect(await loaded(new RecordProjection(disk), file.item)).not.toHaveProperty("binding");
      const completion = { ...saved, status: "completed" as const, data: { ...saved.data,
        resolution: { by: phone.device, delivery: "file", at: Date.now(), deleteAt: Date.now() + 3_600_000 } } };
      await apply(completion);
      expect(await loaded(new RecordProjection(disk), saved.item)).toMatchObject({
        ...card, state: "saved", provided: { delivery: "file", deleteAt: completion.data.resolution.deleteAt },
      });
      await apply({ ...completion, status: "cancelled", data: { ...completion.data, reason: "deleted" } });
      expect(await loaded(projection, saved.item)).toMatchObject({ state: "deleted" });
    });
  }
}

for (const [provider, runtime] of [["claude", "Claude Code"], ["codex", "Codex"]] as const) {
  for (const child of [false, true]) {
    test(`a signed ${runtime} plan review projects the whole plan in a ${child ? "child" : "top-level"} thread`, async () => {
      const writer = child ? vm : mini;
      const f = fixture(writer);
      const disk = new Store();
      const projection = new RecordProjection(disk);
      const events: DataEvent[] = [];
      projection.subscribe(event => events.push(event));
      const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
      await apply(body("itm_thread", "thread", "completed", {
        ...f.header.data, runtime: provider,
        ...(child && { parent: { thread: fixture().id, task: "tsk_review", attempt: "tsk_review.a1" } }),
      }));

      const markdown = "# Verify the rollout\n\nKeep these paragraphs, links and code exactly.\n\n```sh\nbun test\n```";
      const modes = ["read_only", "approval_required", "auto_edit"] as const;
      const fields = { request: "pln_fixture", planHash: planHash(markdown), modes: [...modes], runtimeGen: "gen_fixture" };
      const bind = computePlanBind(fields);
      const offer: RecordBody = { ...body("itm_review", "plan_review", "waiting", {
        ...fields, markdown, bind, currentMode: "approval_required",
      }), run: "run_fixture", native: { provider } };
      await apply(offer);

      const cached = (item: string) => new RecordProjection(disk).timeline(f.id, 20)
        .then(rows => rows.find(row => row.item.id === item)?.item);
      const card = { kind: "plan_review", id: offer.item, machine: writer.device, runtime, markdown, state: "waiting",
        modes: ["只读", "需审批", "自动编辑"], currentMode: "需审批",
        decisionBinding: { request: fields.request, bind } };
      expect(events.find(event => event.type === "item" && event.item.id === offer.item))
        .toMatchObject({ type: "item", item: card });
      expect(await cached(offer.item)).toMatchObject(card);
      expect((await projection.thread(f.id)).summary.waiting).toContain("plan");

      await apply({ ...offer, status: "cancelled", data: { ...offer.data, reason: "superseded" } });
      expect(await cached(offer.item)).toMatchObject({ state: "cancelled", cancelReason: "superseded" });
      const wrongHash = { ...offer, item: "itm_bad_plan", data: { ...offer.data, markdown: "different markdown" } };
      await apply(wrongHash);
      expect(await cached(wrongHash.item)).toBeUndefined();
      const revised = { ...offer, item: "itm_revised", data: { ...offer.data, request: "pln_revised",
        bind: computePlanBind({ ...fields, request: "pln_revised" }) } };
      await apply(revised);
      await apply({ ...revised, status: "completed", data: { ...revised.data,
        resolution: { decision: "approve_once", by: phone.device, at: 3, mode: "auto_edit", effectiveMode: "approval_required" } } });
      expect(await cached(revised.item)).toMatchObject({ state: "approved", resolution: expect.stringContaining("需审批") });
    });
  }
}

test("every person-blocking record kind has a live surface", async () => {
  // Keep the audit exhaustive as the protocol adds kinds. Device joins arrive on
  // the account socket, and task admission decisions use the incoming-task inbox.
  const surface = {
    thread: "state", run: "state", user_message: "composer", assistant_message: "timeline",
    reasoning: "timeline", command: "timeline", file_change: "timeline", tool_call: "timeline",
    approval_request: "decision", question: "decision", secret_request: "decision", plan_review: "decision",
    plan: "timeline", subagent: "timeline", task: "delegation", notice: "timeline", error: "timeline",
    compaction: "timeline", usage: "state", ref: "state", snapshot: "state", limit: "composer",
    task_request: "inbox", task_output: "delegation", workspace: "state", workspace_attachment: "state",
    run_progress: "state", artifact: "timeline", project_context: "state", thread_result: "timeline",
    thread_brief: "state", project_ticket: "state",
    thread_moved: "state", thread_links: "state",
  } as const satisfies Record<ItemKind, string>;
  expect(Object.keys(surface).sort()).toEqual([...ITEM_KINDS].sort());
  expect(Object.entries(surface).filter(([, route]) => route === "decision").map(([kind]) => kind).sort())
    .toEqual(Object.keys(RUN_PROGRESS_BLOCKERS).sort());

  const f = fixture();
  const projection = new RecordProjection(new Store());
  const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
  await apply(f.header);
  const request = { request: "fixture_request", bind: "fixture_bind", runtimeGen: "gen_fixture" };
  const choices = ["approve_once", "decline"];
  const scope = ["once"];
  const markdown = "# Fixture plan";
  const plans = { request: "pln_fixture", planHash: planHash(markdown), modes: ["approval_required" as const], runtimeGen: request.runtimeGen };
  const secret = { label: "Fixture key", request: "sec_fixture", consumer: null, login: null,
    target: mini.device, expiresAt: Date.now() + 60_000, ttlSec: 3600, runtimeGen: request.runtimeGen };
  const cases = {
    approval_request: { kind: "approval", data: { ...request, choices, scope, type: "command",
      action: { command: ["git", "status"], cwd: "/fixture" } } },
    question: { kind: "question", data: { ...request, questions: [{ id: "q1", header: "Database",
      prompt: "Which fixture?", multiSelect: false, allowOther: false, options: [{ label: "Local" }] }] } },
    plan_review: { kind: "plan_review", data: { ...plans, markdown, bind: computePlanBind(plans), currentMode: "approval_required" } },
    secret_request: { kind: "secret", data: { ...secret, bind: secretBind(secret) } },
  } as const satisfies Record<keyof typeof RUN_PROGRESS_BLOCKERS, { kind: string; data: Record<string, unknown> }>;
  for (const kind of Object.keys(RUN_PROGRESS_BLOCKERS) as (keyof typeof RUN_PROGRESS_BLOCKERS)[]) {
    await apply({ ...body(`itm_${kind}`, kind, "waiting", cases[kind].data), run: "run_fixture" });
  }
  await apply({ ...body("itm_mcp", "approval_request", "waiting", { ...request, choices, scope, type: "tool",
    action: { server: "fixture", registration: "srv_1", name: "read", risk: "read", input: {} } }), run: "run_fixture" });
  await apply({ ...body("itm_task", "task", "waiting", { task: "tsk_fixture", attempt: "tsk_fixture.a1",
    state: "waiting_approval", pending: { approval: "itm_child_plan" }, childThread: "thr_fixture",
    target: { machine: vm.device, runtime: "claude" } }), run: "run_fixture" });
  const items = new Map((await projection.timeline(f.id, 20)).map(row => [row.item.id, row.item]));
  for (const [kind, expected] of Object.entries(cases)) {
    expect(items.get(`itm_${kind}`)).toMatchObject({ kind: expected.kind, state: kind === "approval_request" ? "pending" : "waiting" });
  }
  expect(items.get("itm_mcp")).toMatchObject({ kind: "approval", type: "tool", state: "pending", tool: { registration: "srv_1" } });
  expect(items.get("itm_task")).toMatchObject({ kind: "subtask", state: "waiting_approval", childThreadId: "thr_fixture" });
  expect((await projection.thread(f.id)).summary.waiting.toSorted()).toEqual(["approval", "plan", "question", "secret"]);
});

test("a verified tool image does not wait behind unrelated startup work, or bypass revocation", async () => {
  const f = fixture();
  let revoked = false;
  const disk = new Store();
  const projection = new RecordProjection(disk, undefined, () => revoked ? { cutoff: undefined } : undefined);
  const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
  await apply(f.header);
  const image = body("itm_preview", "tool_call", "completed", {
    server: "codex", name: "imageGeneration", input: {}, output: "[image]",
    attachments: [{ id: "att_poster", name: "poster.png", mime: "image/png",
      size: 100, blob: "A".repeat(43), fileKey: "B".repeat(43) }],
  });
  await apply(image);
  const blocked = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const list = disk.listThreads.bind(disk);
  disk.listThreads = async () => { started.resolve(); await blocked.promise; return list(); };
  const task = projection.refreshRevocations();
  await started.promise;
  try {
    const fast = await Promise.race([projection.attachmentRecord(f.id, image.item, "att_poster"), Promise.resolve("stalled")]);
    expect(fast).toMatchObject({ item: image.item, kind: "tool_call" });
    const other = await Promise.race([projection.attachmentRecord(f.id, image.item, "att_wrong"), Promise.resolve("queued")]);
    expect(other).toBe("queued");
  } finally {
    blocked.resolve();
    await task;
  }
  revoked = true;
  expect(await projection.attachmentRecord(f.id, image.item, "att_poster")).toBeUndefined();
});

test("an attachment record is thread state, not a timeline row", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
  await apply(f.header);
  await apply(body("itm_workspace_attachment", "workspace_attachment", "completed",
    { workspace: "thr_owner", source: "managed", owner: "thr_owner", branch: null, state: "attached" }));
  expect((await projection.timeline(f.id, 20)).map(row => row.item.id)).not.toContain("itm_workspace_attachment");
});

test("signed Codex additions project bare content and bind notes to the native path and source lines", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
  await apply(f.header);
  const path = "/fixture/src/new file.ts";
  const content = "export const x = 1\r\n@@\r\n\r\n+literal";
  const changes = codexFileChanges([{ kind: { type: "add" }, path, diff: content }])!;
  const change = changes[0]!;
  const file: RecordBody = { ...body("codex:patch", "file_change", "completed", { changes }), run: "run_1",
    native: { provider: "codex", thread: "native-thread", turn: "native-turn", item: "patch" } };
  await apply(file);
  const record = projection.committedRecord(f.id, file.item)!;
  expect(record).toEqual(file);
  const projected = (await projection.timeline(f.id, 20)).find(({ item }) => item.id === file.item)?.item;
  expect(projected).toMatchObject({ kind: "worklog", files: [{ path, added: 4, removed: 0, diff: { diff: { file: path } } }] });
  const { index, hash, timestamp, run, diff } = reviewableChange(record, 0)!;
  expect(diff.lines).toEqual(["export const x = 1", "@@", "", "+literal"].map((text, i) => ({
    type: "add", newLine: i + 1, text,
  })));
  const source = { thread: f.id, item: file.item, index, hash, timestamp, run };
  const line = { side: "new", number: 4, text: "+literal", type: "add" } as const;
  const note = { lines: [line], text: "Keep this line" };
  expect(diffReplyText(record, source, [note])).toBe(`> ${path}\n> new L4 + +literal\n> Keep this line`);
  expect(() => diffReplyText(record, source, [{ ...note, lines: [{ ...line, number: 3 }] }])).toThrow("The selected diff lines changed");

  const revised = (patch: Record<string, unknown>): RecordBody => ({ ...record, data: { changes: [{ ...change, ...patch }] } });
  for (const other of [revised({ path: "/fixture/new file.ts" }), revised({ diff: content + "\n" })]) {
    expect(() => diffReplyText(other, source, [note])).toThrow("The source diff changed");
  }
  const addPatch = `--- /dev/null\n+++ ${path}\n@@ -0,0 +1 @@\n+from patch\n`;
  const legacyPatch = { ...revised({ diff: addPatch }), native: { provider: "claude" } };
  expect(reviewableChange(legacyPatch, 0)?.diff.lines).toEqual([{ type: "add", newLine: 1, text: "from patch" }]);
  for (const content of ["@@ -1 +1 @@\n-old\n+new\n", "Index: literal\nfirst line\n", addPatch]) {
    expect(reviewableChange(revised({ diff: content }), 0)?.diff.lines).toEqual(
      content.trimEnd().split("\n").map((text, i) => ({ type: "add", newLine: i + 1, text })),
    );
  }
  expect(reviewableChange(revised({ diff: "+++ first line\n" }), 0)?.diff.lines)
    .toEqual([{ type: "add", newLine: 1, text: "+++ first line" }]);
  expect(reviewableChange(revised({ diff: "" }), 0)).toBeUndefined();
  for (const unsupported of [
    revised({ path: "/fixture/../outside.ts" }), revised({ kind: "update" }), revised({ diffTruncated: true }),
    revised({ movePath: "/fixture/moved.ts" }),
    { ...revised({ diff: addPatch.replace(path, "/fixture/other.ts") }), native: { provider: "claude" } },
    { ...record, native: { provider: "claude" } }, { ...record, status: "running" } as const,
  ]) {
    expect(reviewableChange(unsupported, 0)).toBeUndefined();
  }

  for (const status of ["running", "failed"] as const) {
    const unfinished: RecordBody = { ...file, item: `codex:${status}-add`, status, data: {
      changes: [{ ...change, diff: "@@ -1 +1 @@\r\n-old\r\n+new\r\n" }],
    } };
    await apply(unfinished);
    const item = (await projection.timeline(f.id, 20)).find(entry => entry.item.id === unfinished.item)?.item;
    expect(item).toMatchObject({ kind: "worklog", files: [{ path, added: 3, removed: 0 }] });
    expect(reviewableChange(projection.committedRecord(f.id, unfinished.item)!, 0)).toBeUndefined();
  }

  const partialCases = [
    { field: "diff", change: { ...change, diff: "export const x = 1\n…" } },
    { field: "path", change: { ...change, path: "/fixture/src/new…", diff: "@@ -1 +1 @@\n-old\n+new\n" } },
  ];
  for (const partial of partialCases) {
    const truncated: RecordBody = { ...record, data: {
      changes: [partial.change, { ...change, path: "/fixture/complete.ts" }],
      truncated: { originalBytes: 100_000, fields: [`changes.0.${partial.field}`] },
    } };
    await apply(truncated);
    const bounded = projection.committedRecord(f.id, truncated.item)!;
    const row = (await projection.timeline(f.id, 20)).find(({ item }) => item.id === file.item)?.item;
    expect(row).toMatchObject({ kind: "worklog", files: [{ path: partial.change.path }, { path: "/fixture/complete.ts", added: 4 }] });
    if (row?.kind !== "worklog") throw new Error("Expected a file-change row");
    expect(row.files?.[0]).not.toHaveProperty("added");
    expect(row.files?.[0]).not.toHaveProperty("removed");
    expect(row.files?.[0]).not.toHaveProperty("diff");
    if (partial.field === "path") expect(row.files?.[0]).not.toHaveProperty("previewPath");
    expect(reviewableChange(bounded, 0)).toBeUndefined();
    expect(reviewableChange(bounded, 1)?.diff.lines).toHaveLength(4);
    expect(() => diffReplyText(bounded, source, [note])).toThrow("The source diff changed");
  }
});

test.each([
  { wire: "claude", runtime: "Claude Code", model: "haiku" },
  { wire: "codex", runtime: "Codex", model: "gpt-6.2-sol" },
] as const)("projects $wire effort through signed creation, updates and reopen", async ({ wire, runtime, model }) => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  const low = { runtime, model, effort: "low" };
  const high = { ...low, effort: "high" };
  await apply(body("itm_thread", "thread", "completed", { ...f.header.data, runtime: wire, model, effort: "low", fast: false }));
  expect(events.find(event => event.type === "thread")).toMatchObject({ summary: { writerSettings: { current: low } } });
  expect((await new RecordProjection(disk).thread(f.id)).summary.writerSettings?.current).toEqual(low);

  await apply(body("run_first", "run", "running"));
  await apply(body("ntc_settings", "notice", "completed", { code: "settings_changed", model, effort: "high",
    fast: false, after: "run_first" }));
  const pending = { record: "ntc_settings", current: low, nextTurn: high };
  expect(events.findLast(event => event.type === "thread")).toMatchObject({ summary: { writerSettings: pending } });
  expect((await new RecordProjection(disk).thread(f.id)).summary.writerSettings).toEqual(pending);

  await apply(body("run_first", "run", "completed"));
  const settled = { record: "ntc_settings", current: high };
  const reopened = new RecordProjection(disk);
  expect((await reopened.threads())[0]?.writerSettings).toEqual(settled);
  expect((await reopened.thread(f.id)).summary.writerSettings).toEqual(settled);
  await apply(body("run_second", "run", "running"));
  expect((await projection.thread(f.id)).summary.writerSettings).toEqual(settled);
});

test("old model-only headers stay compatible and notices are scoped to the selected runtime", async () => {
  const f = fixture();
  const disk = new Store();
  let projection = new RecordProjection(disk);
  const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
  const header = body("itm_thread", "thread", "completed", { ...f.header.data, model: "gpt-6.2-sol" });
  await apply(header);
  expect((await projection.thread(f.id)).summary.writerSettings).toBeUndefined();
  await apply(body("ntc_codex", "notice", "completed", { code: "settings_changed", model: "gpt-6.2-sol",
    effort: "high", fast: true, after: null }));
  expect((await projection.thread(f.id)).summary.writerSettings?.current.fast).toBe(true);
  const switched = { ...header, data: { ...header.data, runtime: "claude", runtimeEpoch: 1,
    model: "haiku", effort: "medium", fast: false } };
  await apply(switched);
  expect((await projection.thread(f.id)).summary.writerSettings?.current).toEqual(
    { runtime: "Claude Code", model: "haiku", effort: "medium" });
  await apply(body("ntc_claude", "notice", "completed", { code: "settings_changed", model: "haiku",
    effort: "low", fast: false, after: null }));
  projection = new RecordProjection(disk);
  await apply({ ...switched, data: { ...switched.data, mode: "auto_edit" }, ts: 30 });
  const revised = (await new RecordProjection(disk).thread(f.id)).summary;
  expect(revised.location.permissionMode).toBe("auto_edit");
  expect(revised.writerSettings?.current).toEqual({ runtime: "Claude Code", model: "haiku", effort: "low" });
});

test.each([false, true])("a signed snapshot after a runtime switch scopes settings to the current runtime (handoff: %s)", async (handedOff) => {
  const f = fixture();
  const header = body("itm_thread", "thread", "completed", { ...f.header.data, model: "gpt-6.2-sol", effort: "medium" });
  const switched = { ...header, data: { ...header.data, runtime: "claude", runtimeEpoch: 1,
    model: "haiku", effort: "low", fast: false } };
  const old = body("ntc_codex", "notice", "completed", { code: "settings_changed", model: "gpt-6.2-sol",
    effort: "high", fast: true, after: null });
  const handoff = body("ntc_handoff", "notice", "completed", { code: "runtime_handoff", level: "info",
    runtimeEpoch: 1, method: "native", workspace: "same" });
  const changed = body("ntc_claude", "notice", "completed", { code: "settings_changed", model: "haiku",
    effort: "medium", fast: false, after: null });

  for (const row of [header, old, switched, ...(handedOff ? [handoff, changed] : [])]) f.rec(row);
  // Compaction keeps the latest header in its original first-appearance slot.
  const snapshot = f.snapshot([switched, old, ...(handedOff ? [handoff, changed] : [])]);
  const disk = new Store();
  const projection = new RecordProjection(disk);
  await projection.applyHistory([snapshot.envelope], f.context);
  const expected = { runtime: "Claude Code" as const, model: "haiku", effort: handedOff ? "medium" : "low" };
  expect((await projection.thread(f.id)).summary.writerSettings?.current).toEqual(expected);
  expect((await new RecordProjection(disk).thread(f.id)).summary.writerSettings?.current).toEqual(expected);

  await projection.applyRecord(f.rec({ ...changed, item: "ntc_live", data: { ...changed.data, effort: "high" } }).envelope, f.context);
  expect((await projection.thread(f.id)).summary.writerSettings?.current).toEqual({ ...expected, effort: "high" });
});

test("an upgraded cache recovers the runtime boundary after a same-epoch header rewrite", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const apply = (record: RecordBody) => projection.applyRecord(f.rec(record).envelope, f.context);
  const settings = { model: "haiku", effort: "medium", fast: false };
  const switched = body("itm_thread", "thread", "completed", { ...f.header.data, ...settings, runtime: "claude", runtimeEpoch: 1 });
  await apply(body("itm_thread", "thread", "completed", f.header.data));
  await apply(switched);
  await apply(body("ntc_handoff", "notice", "completed", { code: "runtime_handoff", level: "info",
    runtimeEpoch: 1, method: "native", workspace: "same" }));
  await apply(body("ntc_claude", "notice", "completed", { ...settings, code: "settings_changed", effort: "low", after: null }));
  const rewritten = { ...switched, data: { ...switched.data, mode: "auto_edit" } };
  await apply(rewritten);

  const stored = disk.headers.get(f.id)!;
  disk.headers.set(f.id, { ...stored, header: rewritten });
  const summary = (await new RecordProjection(disk).thread(f.id)).summary;
  const expected = { runtime: "Claude Code", model: "haiku", effort: "low" } as const;
  expect(summary.location.permissionMode).toBe("auto_edit");
  expect(summary.writerSettings?.current).toEqual(expected);

  const upgraded = new RecordProjection(disk);
  await upgraded.applyRecord(f.rec({ ...rewritten, data: { ...rewritten.data, mode: "approval_required" } }).envelope, f.context);
  expect((await upgraded.thread(f.id)).summary.writerSettings?.current).toEqual(expected);
  expect((await new RecordProjection(disk).thread(f.id)).summary.writerSettings?.current).toEqual(expected);
});

test("task admission streams never become chats, even after a legacy misdirected message, eviction and cold restart", async () => {
  const inbox = fixture(vm), chat = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk, undefined, undefined, { maxHotThreads: 1 });
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  const write = (record: RecordBody) => projection.applyRecord(inbox.rec(record).envelope, inbox.context);
  await write(body("itm_thread", "thread", "completed", {
    machine: vm.device, purpose: "incoming_tasks", runtime: "bosun", mode: "read_only", project: { id: "incoming_tasks", path: "" },
  }));
  const request = { request: "req_1", source: mini.device, task: "tsk_1", attempt: "tsk_1.a1",
    spawnDigest: "A".repeat(43), project: "prj_1", runtime: "codex", mode: "approval_required",
    textPreview: "Review the diff", expiresAt: Date.now() + 60_000, policyRevision: 0 };
  await write(body("req_1", "task_request", "pending", request));
  expect(await projection.incomingTasks(inbox.id)).toMatchObject([{ state: "pending", request: { thread: inbox.id } }]);
  await write(body("req_1", "task_request", "completed", { ...request, decision: "accept", decidedBy: phone.device, at: Date.now() }));
  await write(body("msg_misrouted", "user_message", "completed", { text: "compare" }));
  await write(body("run_1", "run", "running", { runtime: "codex" }));
  expect(projection.status().running).toEqual([]);
  await write(body("run_1", "run", "failed", { runtime: "codex", error: "os error 2" }));
  expect(events).toEqual([]);
  expect(await projection.threads()).toEqual([]);
  // A real project with the same display name must still work.
  await projection.applyRecord(chat.rec(body("itm_thread", "thread", "completed", {
    ...chat.header.data, project: { id: "prj_real", title: "incoming_tasks", path: "/fixture" },
  })).envelope, chat.context);
  await projection.applyRecord(chat.rec(body("msg_ok", "user_message", "completed", { text: "compare" })).envelope, chat.context);
  expect(events.some(e => e.type === "thread" && e.summary.id === chat.id)).toBe(true);
  expect(projection.isThreadHot(inbox.id)).toBe(false);
  const hits = [...disk.records.values()].filter(r => r.item.kind === "user_message");
  Object.assign(disk, { search: async () => hits, searchThread: async () => hits.slice(0, 1) });
  for (const source of [projection, new RecordProjection(disk), await CachedDataSource.open(disk)]) {
    expect(await source.timeline(inbox.id, 10)).toEqual([]);
    expect(await source.around(inbox.id, "msg_misrouted", 1)).toBeNull();
    expect((await source.threads()).map(t => t.id)).toEqual([chat.id]);
    expect((await source.searchMessages("compare", null, 20)).map(h => h.threadId)).toEqual([chat.id]);
    expect(await source.searchMessages("compare", inbox.id, 20)).toEqual([]);
    await expect(source.thread(inbox.id)).rejects.toThrow();
    expect((await source.thread(chat.id)).summary.location.runtime).toBe("Codex");
  }
  const cold = new RecordProjection(disk);
  expect((await cold.recoveryThreadIds()).sort()).toEqual([inbox.id, chat.id].sort());
  expect(await cold.incomingTasks(inbox.id)).toMatchObject([{ state: "resolved", decision: "accept" }]);
  expect(await cold.cursor(inbox.id)).toMatchObject({ seq: 6 });
  expect((await cold.record(inbox.id, "msg_misrouted"))?.data.text).toBe("compare");
});

test("a signed project-less header projects as 临时目录 on every read: event, list, hydration and a cold reopen (§5.2.1)", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  await projection.applyRecord(f.rec(body("itm_thread", "thread", "completed", { machine: mini.device, runtime: "claude", project: null })).envelope, f.context);
  const scratch = { project: "临时目录", scratch: true, path: "" };
  expect(events.findLast(event => event.type === "thread")).toMatchObject({ summary: { location: scratch } });
  const [listed] = await projection.threads();
  expect(listed?.location).toMatchObject(scratch);
  expect(listed?.location.projectId).toBeUndefined();
  expect((await projection.thread(f.id)).summary.location).toMatchObject(scratch);
  // A cold start reads the persisted index, not the records.
  const reopened = new RecordProjection(disk);
  expect((await reopened.threads())[0]?.location).toMatchObject(scratch);
  expect((await reopened.thread(f.id)).summary.location).toMatchObject(scratch);
});

test("authenticated imports remain T3 history across events, cold index and thread hydration", async () => {
  const examples = [
    { header: importedHeader, expected: importedHeader },
    { header: { ...importedHeader, data: { ...importedHeader.data, nativeSessions: [null] } }, expected: null },
  ];
  for (const { header, expected } of examples) {
    const f = fixture();
    const disk = new Store();
    const projection = new RecordProjection(disk);
    const events: DataEvent[] = [];
    projection.subscribe(event => events.push(event));
    await projection.applyRecord(f.rec(header).envelope, f.context);
    expect(events.find(event => event.type === "thread")?.summary.imported).toEqual(expected);
    expect((await projection.thread(f.id)).summary.imported).toEqual(expected);

    const restarted = new RecordProjection(disk);
    const [index] = await restarted.threads();
    expect(isImported(index)).toBe(true);
    expect(index?.imported).toEqual(expected);
    expect((await restarted.thread(f.id)).summary.imported).toEqual(expected);
    expect((await restarted.threads())[0]?.imported).toEqual(expected);
  }
});

test("legacy data-only import indexes preserve provenance while recovering the binding from the record", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const header = f.rec(importedHeader);
  const message = f.rec({ ...body("message", "user_message", "completed", { text: "A historical message" }), ts: 25 });
  await projection.applyHistory([header.envelope, message.envelope], f.context);
  disk.headers.set(f.id, { ...disk.headers.get(f.id)!, header: importedHeader.data });

  const restarted = new RecordProjection(disk);
  const [index] = await restarted.threads();
  expect(index).toMatchObject({
    location: { project: "Fixture project" }, updatedAt: 20,
    imported: { data: { importedFrom: importedHeader.data.importedFrom } },
  });
  expect(resolveT3Resume(index?.imported)).toEqual({ reason: "unbound" });
  expect((await restarted.thread(f.id)).summary.imported).toEqual(importedHeader);

  disk.records.delete(`${f.id}/${importedHeader.item}`);
  const indexOnly = await new RecordProjection(disk).thread(f.id);
  expect(isImported(indexOnly.summary)).toBe(true);
  expect(resolveT3Resume(indexOnly.summary.imported)).toEqual({ reason: "unbound" });
  expect(indexOnly.summary).toMatchObject({ title: "Imported history", messageCount: 1, updatedAt: 25 });
});

test.each(["native", "context"] as const)("signed %s continuation lineage survives live projection and cold history reads", async method => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  const sourceThread = fixture().id;
  const header = body("itm_thread", "thread", "completed", {
    machine: mini.device, runtime: "codex", continuedFrom: { sourceThread, method },
    ...(method === "context" && { continuationContext: { head: "opaque", first: 1, last: 2, digest: "opaque" } }),
  });
  const lineage = { threadId: sourceThread, method };
  await projection.applyRecord(f.rec(header).envelope, f.context);
  expect(events.find(event => event.type === "thread")?.summary.continuedFrom).toEqual(lineage);
  expect((await projection.thread(f.id)).summary.continuedFrom).toEqual(lineage);

  const reopened = new RecordProjection(disk);
  expect((await reopened.threads())[0]?.continuedFrom).toEqual(lineage);
  expect((await reopened.thread(f.id)).summary.continuedFrom).toEqual(lineage);
  expect((await (await CachedDataSource.open(disk))!.threads())[0]?.continuedFrom).toEqual(lineage);

  const saved = disk.headers.get(f.id)!;
  disk.headers.set(f.id, { ...saved, header: header.data });
  expect((await new RecordProjection(disk).threads())[0]?.continuedFrom).toEqual(lineage);
  disk.records.delete(`${f.id}/${header.item}`);
  expect((await new RecordProjection(disk).threads())[0]?.continuedFrom).toBeUndefined();
  disk.headers.set(f.id, saved);
  expect((await new RecordProjection(disk).thread(f.id)).summary.continuedFrom).toEqual(lineage);
});

test("only a completed canonical header bound to the writer can project continuation lineage", async () => {
  const sourceThread = fixture().id;
  const base = body("itm_thread", "thread", "completed", {
    machine: mini.device, runtime: "codex", continuedFrom: { sourceThread, method: "native" },
  });
  for (const invalid of [
    { ...base, item: "noncanonical" },
    { ...base, kind: "notice" as const },
    { ...base, status: "pending" as const },
    { ...base, data: { ...base.data, machine: mac.device } },
    { ...base, data: { ...base.data, importedFrom: { source: "codex" } } },
    ...[
      { threadId: sourceThread, method: "native" },
      { sourceThread: "old-id", method: "native" },
      { sourceThread, method: "unverified" },
      { sourceThread, method: "context", extra: "unexpected" },
    ].map(continuedFrom => ({ ...base, data: { ...base.data, continuedFrom } })),
  ]) {
    const f = fixture();
    const disk = new Store();
    const projection = new RecordProjection(disk);
    await projection.applyRecord(f.rec(invalid).envelope, f.context);
    expect((await projection.thread(f.id)).summary.continuedFrom).toBeUndefined();
    expect((await new RecordProjection(disk).threads())[0]?.continuedFrom).toBeUndefined();
  }
});

test("native import command routing uses the latest completed project assignment", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const header: NativeImportHeader<"codex"> = {
    item: "itm_thread", kind: "thread", status: "completed", ts: 10,
    data: {
      machine: mini.device, runtime: "codex", model: null, mode: "read_only", readOnly: true,
      title: "Native history", cwd: "/fixture", group: { kind: "candidate", candidate: "candidate" }, project: null,
      importedFrom: { source: "codex", sessionId: "native-session", createdAt: 10, updatedAt: 20 }, nativeSessions: [],
    },
  };
  const apply = (item: RecordBody) => projection.applyRecord(f.rec(item).envelope, f.context);
  await apply(header);
  expect(projection.committedImportThread(f.id)).toEqual({ header, machine: mini.device, epoch: 0, project: null });
  await apply(body("itm_import_project_changed", "notice", "completed", {
    code: "import_project_changed", project: "prj_current",
  }));
  await apply(body("other-notice", "notice", "pending", {
    code: "import_project_changed", project: "prj_pending",
  }));
  expect(projection.committedImportThread(f.id)).toEqual({ header, machine: mini.device, epoch: 0, project: "prj_current" });
  expect((await projection.thread(f.id)).summary.location.projectId).toBe("prj_current");
  const reopened = new RecordProjection(disk);
  expect((await reopened.threads())[0]?.location.projectId).toBe("prj_current");
  await reopened.thread(f.id);
  expect(reopened.committedImportThread(f.id)?.project).toBe("prj_current");

  await apply({ ...header, data: { ...header.data, machine: mac.device } });
  expect(projection.committedImportThread(f.id)).toBeUndefined();
});

test("native resume requires a single exactly active session, matching binding and usable working directory", () => {
  const [active] = importedHeader.data.nativeSessions;
  const withSessions = (nativeSessions: unknown) => ({ ...importedHeader, data: { ...importedHeader.data, nativeSessions } });
  expect(resolveT3Resume(importedHeader)).toEqual({ session: {
    machineId: mini.device, provider: "codex", nativeThreadId: "native-session", cwd: "/fixture/worktree", fork: true,
  } });
  for (const sessions of [
    undefined, null, {}, [null], [active, null],
    [{ ...active, active: 1 }], [{ ...active, active: "true" }], [{ ...active, active: false }],
    [{ ...active, id: "another-session" }], [{ ...active, provider: "claude" }],
  ]) {
    expect(resolveT3Resume(withSessions(sessions))).toEqual({ reason: "unbound" });
  }
  expect(resolveT3Resume({ ...importedHeader, data: { ...importedHeader.data, runtime: "claude" } })).toEqual({ reason: "unbound" });
  expect(resolveT3Resume(withSessions([active, active]))).toEqual({ reason: "ambiguous" });
  expect(resolveT3Resume({ ...withSessions([active, active]), native: { provider: "codex", thread: "" } })).toEqual({ reason: "ambiguous" });
  for (const cwd of [null, "", "   ", "./relative", "/fixture\0broken", "/fixture\nbroken"]) {
    expect(resolveT3Resume(withSessions([{ ...active, cwd }]))).toEqual({ reason: "missing-cwd" });
  }
});

test("M04 signed desktop queue survives cold restart, edit, cancel, promotion and native steering", async () => {
  const f = fixture();
  const disk = new Store();
  let projection = new RecordProjection(disk);
  const send = (id: string, text: string, position: number) => body(id, "user_message", "pending",
    { origin: "user", from: mac.device, text, delivery: "queue", queue: { position } });
  const initial = [
    f.header, body("q0", "user_message", "completed", { text: "Q0", delivery: "new" }),
    body("run_0", "run", "running", { runtime: "codex" }), body("request", "approval_request", "waiting"),
    send("q1", "Q1", 2), send("q2", "Q2", 3), send("q3", "Q3", 4),
  ];
  await projection.applyHistory(initial.map(b => f.rec(b).envelope), f.context);
  const queue = async () => (await projection.thread(f.id)).queued;
  const users = async () => (await projection.timeline(f.id, 40)).filter(row => row.item.kind === "user").map(row => row.item.id);
  expect(await queue()).toEqual([{ id: "q1", text: "Q1" }, { id: "q2", text: "Q2" }, { id: "q3", text: "Q3" }]);
  expect(await users()).toEqual(["q0"]);
  projection = new RecordProjection(disk);
  expect(await projection.activeRun(f.id)).toBe("run_0");
  expect(await queue()).toHaveLength(3);
  const apply = async (b: RecordBody) => projection.applyRecord(f.rec(b).envelope, f.context);
  await apply(send("q1", "Q1 edited", 2));
  await apply({ ...send("q2", "Q2", 3), status: "cancelled" });
  expect(await queue()).toEqual([{ id: "q1", text: "Q1 edited" }, { id: "q3", text: "Q3" }]);
  for (const id of ["q3", "q4"]) {
    await apply({ ...body(id, "user_message", "completed", { text: id.toUpperCase(), delivery: "steer" }), run: "run_0" });
  }
  expect(await projection.activeRun(f.id)).toBe("run_0");
  expect(await queue()).toEqual([{ id: "q1", text: "Q1 edited" }]);
  await apply(body("run_0", "run", "completed"));
  await apply(body("q1", "user_message", "completed", { text: "Q1 edited", delivery: "queue" }));
  projection = new RecordProjection(disk);
  expect(await queue()).toEqual([]);
  expect((await users()).sort()).toEqual(["q0", "q1", "q3", "q4"]);
});

test("authenticated batches atomically index records and persist the resume head", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const header = f.rec(f.header);
  const queued = f.rec(body("user", "user_message", "pending", { text: "你好世界", queue: { position: 1 } }));
  const sent = f.rec(body("user", "user_message", "completed", { text: "你好世界" }));
  await expect(projection.applyRecord(sent.envelope, f.context)).rejects.toMatchObject({ code: "record_gap" });
  expect(disk.writes).toBe(0);

  await projection.applyHistory([header.envelope, queued.envelope], f.context);
  expect((await projection.thread(f.id)).queued).toEqual([{ id: "user", text: "你好世界" }]);
  disk.fail = true;
  await expect(projection.applyRecord(sent.envelope, f.context)).rejects.toThrow("write failed");
  expect((await projection.cursor(f.id)).seq).toBe(2);
  disk.fail = false;
  await projection.applyRecord(sent.envelope, f.context);
  expect(disk.records.get(`${f.id}/user`)?.searchable).toBe("你好世界");
  const restarted = new RecordProjection(disk);
  const timelineReads = disk.timelineReads;
  const index = { id: f.id, title: "你好世界", messageCount: 1, updatedAt: 1 };
  expect(await restarted.threads()).toMatchObject([index]);
  expect(await (await CachedDataSource.open(disk))!.threads()).toMatchObject([index]);
  expect(await restarted.cursor(f.id)).toEqual({ epoch: 0, seq: 3, headHash: b64u(sent.hash) });
  expect(disk.timelineReads).toBe(timelineReads);
  expect((await restarted.timeline(f.id, 20)).map(row => row.item).reverse()).toMatchObject([{ id: "user", kind: "user", md: "你好世界" }]);
});

test("the first position survives a coalesced update and a large-history restart", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const request = body("approval", "approval_request", "waiting", { command: ["pwd"] });
  const after = Array.from({ length: 250 }, (_, index) => body(`message-${index}`, "user_message", "completed", { text: `message ${index}` }));
  const records = [f.header, request, ...after, { ...request, status: "completed" as const }];
  await projection.applyHistory(records.map(record => f.rec(record).envelope), f.context);
  const cold = new RecordProjection(disk);
  const reads = disk.timelineReads;
  expect(await cold.threads()).toMatchObject([{ id: f.id, messageCount: 250 }]);
  expect(disk.timelineReads).toBe(reads);

  const recent = await cold.timeline(f.id, 200);
  expect(recent[0]?.item.id).toBe("message-249");
  const older = await cold.timeline(f.id, 200, { before: recent.at(-1)!.position });
  expect(older.at(-1)).toMatchObject({ item: { id: "approval", state: "approved" },
    position: { epoch: 0, seq: 253, firstEpoch: 0, firstSeq: 2 } });
  expect(new Set([...recent, ...older].map(row => row.item.id)).size).toBe(251);
  await cold.thread(f.id);
  expect((await cold.record(f.id, "approval"))?.status).toBe("completed");
});

test("cold sidebar exposes persisted status and unread without loading history", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const request = body("approval", "approval_request", "waiting", { command: ["pwd"] });
  await projection.applyHistory([f.header, request].map(row => f.rec(row).envelope), f.context);
  disk.headers.get(f.id)!.unread = 3;

  const reads = disk.timelineReads;
  const waiting = { id: f.id, badge: "waiting_approval", waiting: ["approval"], unread: 3 };
  expect(await new RecordProjection(disk).threads()).toMatchObject([waiting]);
  expect(await (await CachedDataSource.open(disk))!.threads()).toMatchObject([waiting]);
  expect(disk.timelineReads).toBe(reads);

  await projection.applyRecord(f.rec({ ...request, status: "completed" }).envelope, f.context);
  expect(await new RecordProjection(disk).threads()).toMatchObject([{ id: f.id, badge: null, waiting: [] }]);
});

test("the latest completed assistant result has a log position, live and in the cold index (unread dot)", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const answer = body("itm_a1", "assistant_message", "completed", { text: "完成" });
  const streaming = body("itm_a2", "assistant_message", "running", { text: "进行中" });
  await projection.applyHistory([f.header, answer, streaming].map(row => f.rec(row).envelope), f.context);
  const [live] = await projection.threads();
  expect(live?.resultAt).toEqual({ epoch: 0, seq: 2 });
  expect((await new RecordProjection(disk).threads())[0]?.resultAt).toEqual({ epoch: 0, seq: 2 });
  expect((await (await CachedDataSource.open(disk))!.threads())[0]?.resultAt).toEqual({ epoch: 0, seq: 2 });

  // The streamed message completes later in the log: the position moves to it.
  await projection.applyRecord(f.rec({ ...streaming, status: "completed" }).envelope, f.context);
  expect((await new RecordProjection(disk).threads())[0]?.resultAt).toEqual({ epoch: 0, seq: 4 });
});

test("a seeded item retains its snapshot array slot after a later signed update", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const request = body("z-first", "approval_request", "waiting", { command: ["pwd"] });
  const message = body("a-second", "user_message", "completed", { text: "next" });
  f.rec(f.header);
  const snapshot = f.snapshot([f.header, request, message]);
  await projection.applyHistory([snapshot.envelope], f.context);
  await projection.applyRecord(f.rec({ ...request, status: "completed" }).envelope, f.context);

  const restarted = new RecordProjection(disk);
  const [newest] = await restarted.timeline(f.id, 1);
  expect(newest?.item.id).toBe(message.item);
  const [earlier] = await restarted.timeline(f.id, 1, { before: newest!.position });
  expect(earlier).toMatchObject({ item: { id: request.item, state: "approved" },
    position: { epoch: 1, seq: 2, firstEpoch: 1, firstSeq: 1, seedOrder: 2 } });
});

test("a signed quota pause survives a restart with a pre-usage cached index", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const pause = { ...body(LIMIT_ITEM, "limit", "waiting", {
    pauseId: "pause_fixture", account: "acct_fixture", window: { kind: "weekly" },
    resetAt: AT + 60_000, autoResume: false, resumeAt: null, postponed: 0,
  }), run: "run_fixture" };
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  await projection.applyRecord(f.rec(pause).envelope, f.context);
  const header = disk.headers.get(f.id)!;
  const cached = header.header as { cachedIndex: { usageLimits?: number; status: { usagePause?: unknown } } };
  delete cached.cachedIndex.usageLimits;
  delete cached.cachedIndex.status.usagePause;

  const restarted = new RecordProjection(disk);
  const reads = disk.timelineReads;
  await restarted.threads();
  expect(restarted.limits().threads[f.id]).toMatchObject({ pauseId: "pause_fixture", run: "run_fixture", window: "weekly" });
  expect(disk.timelineReads).toBe(reads);
});

test("a thread not open after an upgrade is read again when an older build cached its subtasks in the old shape", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const queued = { ...body("tsk_queued", "task", "pending", {
    task: "tsk_queued", attempt: "tsk_queued.a1", state: "queued", queue: { reason: "fan_out", position: 1, limit: 4 },
    title: "Fix the callback", target: { machine: vm.device, runtime: "codex" },
  }), run: "run_fixture" };
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  await projection.applyRecord(f.rec(queued).envelope, f.context);
  // A cache written by this build carries the marker and is trusted as it is, without reading the timeline.
  const current = new RecordProjection(disk);
  const reads = disk.timelineReads;
  const first = await current.threads();
  expect(first[0]?.subtasks).toMatchObject([{ id: queued.item, state: "queued" }]);
  expect((await current.threads())[0]?.subtasks).toEqual(first[0]?.subtasks);
  expect(current.status().running).toEqual([]);
  expect(disk.timelineReads).toBe(reads);
  // An older build cached the same subtask as running, named by its task id, without a breaker or the marker.
  const cached = (disk.headers.get(f.id)!.header as { cachedIndex: { subtaskView?: number; status: { subtasks: Record<string, unknown>[] } } }).cachedIndex;
  cached.status.subtasks = [{ id: "tsk_queued", title: "tsk_queued", state: "running", machine: vm.device, runtime: "Codex", task: "tsk_queued", attempt: "tsk_queued.a1" }];
  const trusted = new RecordProjection(disk);
  await trusted.threads();
  expect(trusted.status().running).toMatchObject([{ title: "tsk_queued" }]);
  // Without the marker the cache is not trusted: the timeline is read again and the queued subtask is not running.
  delete cached.subtaskView;
  const upgraded = new RecordProjection(disk);
  await upgraded.threads();
  expect(upgraded.status().running).toEqual([]);
  expect(disk.timelineReads).toBeGreaterThan(reads);
});

test.each(["codex", "claude"] as const)("cold %s receipt and child project one completed card, despite a delayed parent", async runtime => {
  const parent = fixture(mini), child = fixture(vm), inbox = fixture(vm);
  const disk = new Store();
  const projection = new RecordProjection(disk, undefined, undefined, { maxHotThreads: 1 });
  const task = "tsk_1", attempt = task + ".a1", now = Date.now();
  const request = { request: "req_1", source: mini.device, task, attempt, spawnDigest: "A".repeat(43),
    project: "prj_1", runtime, mode: "approval_required", textPreview: "Review the diff", expiresAt: now + 60_000, policyRevision: 0 };
  const apply = (f: ReturnType<typeof fixture>, record: RecordBody) =>
    projection.applyRecord(f.rec(record).envelope, f.context);
  await apply(inbox, body("itm_thread", "thread", "completed", {
    machine: vm.device, purpose: "incoming_tasks", runtime: "bosun", mode: "read_only", project: { id: "incoming_tasks", path: "" },
  }));
  await apply(inbox, body("req_1", "task_request", "pending", request));
  await apply(inbox, body("req_1", "task_request", "completed", { ...request, decision: "accept", decidedBy: phone.device, at: now }));
  const coldBoard = async () => {
    const cold = new RecordProjection(disk);
    const threads = await cold.threads();
    const incoming = (await cold.incomingTasks(inbox.id)).map(entry => ({
      ...entry, availability: "ready" as const, canRemember: false,
    }));
    return taskBoard({ threads, incoming, now });
  };
  expect((await coldBoard()).ended).toMatchObject([{ label: "已接单", state: null }]);
  await apply(child, body("itm_thread", "thread", "completed", {
    ...child.header.data, runtime, parent: { thread: parent.id, task, attempt },
  }));
  await apply(child, body("itm_brief", "user_message", "completed", { origin: "agent", from: parent.id, text: "Review the diff" }));
  await apply(child, body("run_1", "run", "running", { runtime }));
  expect((await coldBoard()).active).toMatchObject([{ state: "running", childThreadId: child.id }]);
  await apply(child, body("run_1", "run", "completed", { runtime }));
  expect((await coldBoard()).ended).toMatchObject([{ state: "done", childThreadId: child.id }]);
  await apply(parent, { ...parent.header, item: "itm_thread" });
  const data = { task, attempt, target: { machine: vm.device, runtime, project: "prj_1" },
    title: "Test dispatch", state: "accepted", childThread: child.id };
  await apply(parent, body("itm_task", "task", "pending", data));
  const delayed = await coldBoard();
  await apply(parent, body("itm_task", "task", "completed", { ...data, state: "done" }));
  const complete = await coldBoard();
  expect(complete.pending).toEqual([]);
  expect(complete.ended).toMatchObject([{ state: "done", childThreadId: child.id, parent: { threadId: parent.id } }]);
  expect(delayed.pending).toEqual([]);
  expect(delayed.ended).toMatchObject([{ state: "done", childThreadId: child.id, parent: { threadId: parent.id } }]);
});

test("a signed terminal child reaches the cold index across a legacy-cache restart", async () => {
  const parent = fixture();
  const child = fixture(vm);
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const parentRef = { thread: parent.id, task: "tsk_remote", attempt: "tsk_remote.a1" };
  const childHeader = { ...child.header, item: "itm_thread", data: { ...child.header.data, parent: parentRef } };
  const run = body("run_remote", "run", "completed", { runtime: "codex" });
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  await projection.applyRecord(child.rec(childHeader).envelope, child.context);
  await projection.applyRecord(child.rec(body("itm_brief", "user_message", "completed", {
    origin: "agent", from: parent.id, text: "Read the fixture",
  })).envelope, child.context);
  await projection.applyRecord(child.rec(run).envelope, child.context);
  expect(events).toContainEqual(expect.objectContaining({ type: "thread", summary: expect.objectContaining({
    id: child.id, delegatedRun: { status: "completed", at: run.ts },
  }) }));
  const current = new RecordProjection(disk);
  const [indexed] = await current.threads();
  expect(indexed?.delegatedRun).toEqual({ status: "completed", at: run.ts });
  const stored = disk.headers.get(child.id)!.header as { cachedIndex: { delegatedRun?: unknown; activityLastRun?: unknown } };
  expect(stored.cachedIndex.activityLastRun).toBeNull(); // The Rust terminal record has no startedAt.
  delete stored.cachedIndex.delegatedRun;
  const restarted = new RecordProjection(disk);
  const reads = disk.timelineReads;
  const [cold] = await restarted.threads();
  expect(cold).toMatchObject({ id: child.id, relationshipHeader: { parent: parentRef },
    delegatedRun: { status: "completed", at: run.ts } });
  expect(disk.timelineReads).toBe(reads + 1);
});

test("signed projection keeps card, task, child thread and parent identities distinct", async () => {
  const parent = fixture();
  const child = fixture(vm);
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const card = body("itm_card", "task", "running", {
    task: "tsk_work", attempt: "tsk_work.a1", childThread: child.id, state: "running",
    title: "Verify the build", target: { machine: vm.device, runtime: "codex" },
  });
  const childHeader = { ...child.header, item: "itm_thread", data: {
    ...child.header.data, parent: { thread: parent.id, task: "tsk_work", attempt: "tsk_work.a1" },
  } };
  const events: DataEvent[] = [];
  projection.subscribe((event) => events.push(event));
  await projection.applyRecord(parent.rec(parent.header).envelope, parent.context);
  await projection.applyRecord(parent.rec(card).envelope, parent.context);
  await projection.applyRecord(child.rec(childHeader).envelope, child.context);
  expect(projection.status().running).toEqual([{
    threadId: child.id, parentThreadId: parent.id, subtaskItemId: card.item,
    title: "Verify the build", runtime: "Codex", machineId: vm.device, since: card.ts,
  }]);
  const restartedStatus = new RecordProjection(disk);
  await restartedStatus.threads();
  expect(restartedStatus.status().running).toEqual(projection.status().running);
  const pending = { ...card, status: "waiting" as const, data: { ...card.data, state: "pending_policy" } };
  await projection.applyRecord(parent.rec(pending).envelope, parent.context);
  expect(projection.status().running).toEqual([]);
  expect(projection.status().waiting).toContainEqual(expect.objectContaining({
    threadId: parent.id, itemId: card.item, parentThreadId: parent.id, subtaskItemId: card.item, waitingFor: "permission",
  }));
  await projection.applyRecord(parent.rec(card).envelope, parent.context);
  const initial = body("itm_initial", "user_message", "completed", {
    text: "Verify the build", origin: "agent", from: parent.id,
    refs: [{ ref: "ref_notes" }], attachments: [{ name: "build.txt", size: 42 }],
  });
  const followUp = body("itm_follow_up", "user_message", "completed", {
    text: "Check the logs too", origin: "agent", from: parent.id,
  });
  for (const message of [initial, followUp]) await projection.applyRecord(child.rec(message).envelope, child.context);

  expect(events).toContainEqual(expect.objectContaining({
    type: "item", threadId: parent.id, item: expect.objectContaining({ id: card.item, childThreadId: child.id }),
  }));
  const brief = { kind: "brief" as const, id: initial.item, md: "Verify the build", source: parent.id,
    at: expect.stringMatching(/^\d\d:\d\d$/), refs: [{ ref: "ref_notes", label: "引用" }],
    attachments: [{ name: "build.txt", size: "42 B", bytes: 42 }] };
  expect(events).toContainEqual(expect.objectContaining({ type: "item", threadId: child.id, item: brief }));
  expect(events).toContainEqual(expect.objectContaining({
    type: "item", threadId: child.id, item: expect.objectContaining({ kind: "user", id: followUp.item }),
  }));
  const restarted = new RecordProjection(disk);
  const index = await restarted.threads();
  expect(index.find(({ id }) => id === child.id)).toMatchObject({ parentThreadId: parent.id });
  const [latest] = await restarted.timeline(child.id, 1);
  expect(latest?.item).toMatchObject({ kind: "user", id: followUp.item });
  expect((await restarted.timeline(child.id, 1, { before: latest!.position }))[0]?.item).toEqual(brief);
  expect((await new RecordProjection(disk).around(child.id, initial.item, 1))?.item.item).toEqual(brief);
  const snapshot = await restarted.thread(parent.id);
  expect(snapshot.seq).toBeGreaterThan(index.find(({ id }) => id === parent.id)!.seq);
  expect(snapshot.summary.subtasks).toMatchObject([{ id: card.item, childThreadId: child.id }]);
  expect((await restarted.timeline(parent.id, 20))[0]?.item).toMatchObject({ id: card.item, childThreadId: child.id });
  expect((await restarted.thread(child.id)).summary).toMatchObject({ parentThreadId: parent.id, location: { machineId: vm.device } });

  const approval = body("itm_approval", "approval_request", "waiting", { command: ["pwd"] });
  await projection.applyRecord(child.rec(approval).envelope, child.context);
  expect(projection.status().running).toEqual([]);
  expect(projection.status().waiting).toEqual([expect.objectContaining({
    threadId: child.id, parentThreadId: parent.id, subtaskItemId: card.item, waitingFor: "approval",
  })]);

  const legacyChild = fixture(vm);
  const legacyHeader = { ...legacyChild.header, item: "itm_thread", data: {
    ...legacyChild.header.data, parent: { thread: parent.id, task: "tsk_work" },
  } };
  await projection.applyRecord(legacyChild.rec(legacyHeader).envelope, legacyChild.context);
  const invalidAttempt = { ...card, data: { ...card.data, childThread: legacyChild.id, attempt: "wrong.a1" } };
  await projection.applyRecord(parent.rec(invalidAttempt).envelope, parent.context);
  expect(projection.status().running).toEqual([expect.objectContaining({
    threadId: parent.id, itemId: card.item, parentThreadId: parent.id, subtaskItemId: card.item,
  })]);

  const fresh = new RecordProjection(new Store());
  const checkpoint = child.snapshot([childHeader, initial, followUp], { inline: [] }, { inline: [childHeader, initial, followUp] });
  await fresh.applyRecord(checkpoint.envelope, child.context);
  expect((await fresh.timeline(child.id, 20)).map(row => row.item)).toEqual([
    expect.objectContaining({ id: followUp.item, kind: "user" }), brief,
  ]);
});

test("old snapshots and replay never reopen a resolved approval", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const pending = body("approval", "approval_request", "waiting", { command: ["pwd"] });
  const resolved = body("approval", "approval_request", "completed", { command: ["pwd"] });
  const header = f.rec(f.header);
  const request = f.rec(pending);
  const approval = f.rec(resolved);
  await projection.applyHistory([header.envelope, request.envelope, approval.envelope], f.context);
  const snapshot = f.snapshot([f.header, pending, body("missing", "notice", "completed", { text: "seeded" })]);
  await projection.applyRecord(snapshot.envelope, f.context);
  await projection.applyRecord(request.envelope, f.context);
  expect((await projection.timeline(f.id, 20)).map(row => row.item).reverse()).toMatchObject([
    { id: "approval", state: "approved" }, { id: "missing", kind: "notice", title: "seeded" },
  ]);
  expect((await projection.record(f.id, "approval"))?.status).toBe("completed");
  expect(disk.records.get(`${f.id}/approval`)?.seq).toBe(3);

  const fresh = new RecordProjection(new Store());
  await fresh.applyHistory([snapshot.envelope], f.context);
  expect((await fresh.timeline(f.id, 20)).map(row => row.item).reverse()).toHaveLength(2);
  expect((await fresh.cursor(f.id)).epoch).toBe(1);
});

test("interleaved item parts retain independent offsets and signed records replace previews", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  await projection.applyRecord(f.rec(body("run", "run", "running")).envelope, f.context);
  await f.applyFrame(projection, f.frame(0, "draft "));
  await f.applyFrame(projection, f.frame(0, "thinking ", undefined, undefined, "thought", "reasoning"));
  await projection.applyRecord(f.rec(body("thought", "reasoning", "running", { summary: [], text: null })).envelope, f.context);
  await f.applyFrame(projection, f.frame(1, "continued", undefined, undefined, "thought", "reasoning"));
  await f.applyFrame(projection, f.frame(0, "other", undefined, undefined, "reply2"));
  await f.applyFrame(projection, f.frame(1, "text"));
  await f.applyFrame(projection, f.frame(3, "gap", undefined, undefined, "thought", "reasoning"));
  expect(await projection.workLogActivity(f.id, "thought")).toMatchObject({ text: "thinking continued", status: "running" });
  expect((await projection.timeline(f.id, 20)).map(row => row.item)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "reply", md: "draft text", streaming: true }),
    expect.objectContaining({ id: "reply2", md: "other", streaming: true }),
  ]));
  await projection.applyRecord(f.rec(body("thought", "reasoning", "completed", { summary: ["summary"], text: null, durationMs: 1250 })).envelope, f.context);
  await projection.applyRecord(f.rec(body("reply", "assistant_message", "completed", { text: "corrected" })).envelope, f.context);
  expect(await projection.workLogActivity(f.id, "thought")).toMatchObject({ text: null, summary: ["summary"], status: "completed" });
  expect(events.filter(event => event.type === "reasoning").map(event => [event.text, event.streaming, event.ms]))
    .toEqual([["thinking ", true, undefined], ["thinking continued", true, undefined], ["summary", false, 1250]]);
  expect((await projection.timeline(f.id, 20)).find(row => row.item.id === "reply")?.item)
    .toMatchObject({ md: "corrected", streaming: false });
});

test("a signed render snapshot fills a delta gap and preserves the durable prefix and final value", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const content = async () => (await projection.timeline(f.id, 20)).find(row => row.item.id === "reply")?.item;
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  await projection.applyRecord(f.rec(body("reply", "assistant_message", "running", { text: "prefix" })).envelope, f.context);
  await f.applyFrame(projection, f.frame(0, "prefix"));
  await f.applyFrame(projection, f.frame(2, " (gap)"));
  await expect(f.applyFrame(projection, f.deltaSnapshot(2, "prefix forged", {
    deviceId: vm.device, signingSeed: vm.sign.seed,
  }))).rejects.toMatchObject({ code: "wrong_writer" });
  await f.applyFrame(projection, f.deltaSnapshot(2, "different prefix"));
  expect(await content()).toMatchObject({ md: "prefix" });
  await f.applyFrame(projection, f.deltaSnapshot(2, "prefix repaired"));
  await f.applyFrame(projection, f.frame(3, " tail"));
  await f.applyFrame(projection, f.deltaSnapshot(1, "prefix older"));
  expect(await content()).toMatchObject({ md: "prefix repaired tail", streaming: true });
  await projection.applyRecord(f.rec(body("reply", "assistant_message", "completed", { text: "final" })).envelope, f.context);
  await f.applyFrame(projection, f.deltaSnapshot(4, "final forged"));
  expect(await content()).toMatchObject({ md: "final", streaming: false });
});

test("verified live deltas are ephemeral, suppress retries and wait for a final record after a gap", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  await projection.applyRecord(f.rec(body("run", "run", "running")).envelope, f.context);
  expect(await projection.activeRun(f.id)).toBe("run");
  const outsider = { deviceId: vm.device, signingSeed: vm.sign.seed };
  await expect(f.applyFrame(projection, f.frame(0, "forged", outsider))).rejects.toMatchObject({ code: "wrong_writer" });
  const first = f.frame(0, "你");
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const pending = projection.applyFrame(f.id, (appliedEpoch, appliedKey) => openThreadFrame(first, {
    ...f.context, appliedEpoch, appliedKey, async acceptFrame(input) {
      started.resolve();
      await gate.promise;
      return f.acceptFrame(input);
    },
  }));
  await started.promise;
  expect(events.some(e => e.type === "delta")).toBe(false);
  gate.resolve();
  await pending;
  await expect(f.applyFrame(projection, first)).rejects.toMatchObject({ code: "replay" });
  const outOfOrder = f.frame(1, "好");
  await f.applyFrame(projection, f.frame(2, "later"));
  await expect(f.applyFrame(projection, outOfOrder)).rejects.toMatchObject({ code: "replay" });
  expect(events.filter(e => e.type === "delta")).toEqual([{ type: "delta", threadId: f.id, itemId: "reply", text: "你" }]);
  expect(disk.records.has("reply")).toBe(false);
  expect((await projection.timeline(f.id, 20)).map(row => row.item).reverse()).toEqual([{ id: "reply", kind: "assistant", md: "你", streaming: true }]);
  await projection.applyRecord(f.rec(body("reply", "assistant_message", "completed", { text: "你好世界" })).envelope, f.context);
  expect(events.findLast(event => event.type === "item")).toMatchObject({ replyCompleted: true, item: { id: "reply", streaming: false } });
  const final = events.length;
  await f.applyFrame(projection, f.frame(0, "late"));
  expect(events).toHaveLength(final);
  expect(disk.records.get(`${f.id}/reply`)?.searchable).toBe("你好世界");
  expect((await projection.timeline(f.id, 20)).map(row => row.item).reverse()[0]).toMatchObject({ md: "你好世界", streaming: false });
});

test("applied snapshot, its key and the replay high-water govern frames after projection reload", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  await projection.applyRecord(f.rec(body("run", "run", "running")).envelope, f.context);
  const snapshot = f.snapshot([]);
  const nextFrame = f.frame(0, "new key");
  const currentFrame = f.frame(0, "current key", undefined, f.originalKey);

  await expect(f.applyFrame(projection, nextFrame)).rejects.toMatchObject({ code: "missing_key" });
  await f.applyFrame(projection, currentFrame);
  disk.fail = true;
  await expect(projection.applyRecord(snapshot.envelope, f.context)).rejects.toThrow("write failed");
  await f.applyFrame(projection, f.frame(1, " still current", undefined, f.originalKey));
  disk.fail = false;
  await projection.applyRecord(snapshot.envelope, f.context);
  expect(disk.cursors.get(`${f.id}/1`)?.frameKey).toBe("k2");

  const restarted = new RecordProjection(disk);
  await expect(f.applyFrame(restarted, f.frame(0, "old key", undefined, f.originalKey)))
    .rejects.toMatchObject({ code: "missing_key" });
  await f.applyFrame(restarted, f.frame(0, "fresh"));
});

test("a legacy cursor is usable for catch-up before it has a verified frame key", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  delete disk.cursors.get(`${f.id}/0`)!.frameKey;
  const restarted = new RecordProjection(disk);
  expect((await restarted.cursor(f.id)).seq).toBe(1);
  await restarted.applyFrame(f.id, async () => { throw new Error("frame opened without a verified key"); });
  await restarted.applyRecord(f.rec(body("run", "run", "running")).envelope, f.context);
  expect(disk.cursors.get(`${f.id}/0`)?.frameKey).toBe("k1");
});

test("revoked writer requires a range anchored at its signed cutoff", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const record = f.rec(f.header);
  const { list, keyring } = f.context;
  const cutoff = cutoffFor(keyring, { epoch: 0, seq: 1, hash: record.hash });
  list.append(revokeEntry(list, deviceSigner(mac), mini.device, AT + 10, [cutoff]));
  await expect(projection.applyRecord(record.envelope, f.context)).rejects.toMatchObject({ code: "unanchored" });
  expect((await projection.applyHistory([record.envelope], f.context)).seq).toBe(1);
});

test("a live assistant row uses a tentative position only until its first record is applied", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  await projection.applyRecord(f.rec(body("run", "run", "running")).envelope, f.context);

  await f.applyFrame(projection, f.frame(0, "hello"));
  const draft = events.findLast(event => event.type === "item");
  expect(draft).toMatchObject({ tentative: true, item: { id: "reply", streaming: true } });
  expect((await projection.timeline(f.id, 20)).find(row => row.item.id === "reply")).toMatchObject({ tentative: true });

  const checkpoint = f.rec(body("reply", "assistant_message", "running", { text: "hello" })).envelope;
  await projection.applyRecord(checkpoint, f.context);
  await f.applyFrame(projection, f.frame(1, " world"));
  const streaming = (await projection.timeline(f.id, 20)).find(row => row.item.id === "reply");
  const applied = events.findLast(event => event.type === "item");
  for (const row of [streaming, applied]) {
    expect(row).toMatchObject({ position: { epoch: checkpoint.epoch, seq: checkpoint.seq }, item: { streaming: true } });
    expect(row?.tentative).toBeUndefined();
  }

  const completed = f.rec(body("reply", "assistant_message", "completed", { text: "hello world" })).envelope;
  await projection.applyRecord(completed, f.context);
  const final = events.findLast(event => event.type === "item");
  expect(final).toMatchObject({ position: { epoch: completed.epoch, seq: completed.seq }, item: { streaming: false } });
  expect(final?.tentative).toBeUndefined();
});

test("disconnect keeps the partial preview and waits for the durable item", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  await projection.applyRecord(f.rec(body("run", "run", "running")).envelope, f.context);
  await f.applyFrame(projection, f.frame(0, "partial"));
  const before = events.length;

  await projection.clearFrames();
  await f.applyFrame(projection, f.frame(1, " ignored"));
  expect(events).toHaveLength(before);
  expect((await projection.timeline(f.id, 20)).map(row => row.item).reverse()).toEqual([
    { id: "reply", kind: "assistant", md: "partial", streaming: true },
  ]);

  await projection.applyRecord(f.rec(body("reply", "assistant_message", "completed", { text: "final" })).envelope, f.context);
  expect((await projection.timeline(f.id, 20)).map(row => row.item).reverse()[0]).toMatchObject({
    md: "final", streaming: false, interrupted: false,
  });
});

test("a daemon restart cancellation does not signal a completed reply", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  await projection.applyRecord(f.rec(body("run", "run", "running")).envelope, f.context);
  await f.applyFrame(projection, f.frame(0, "partial"));

  events.length = 0;
  await projection.applyRecord(f.rec(body("run", "run", "cancelled", { reason: "server_restarted" })).envelope, f.context);
  const stopped = events.find(event => event.type === "item");
  expect(stopped).toMatchObject({ tentative: true, item: { id: "reply", md: "partial", streaming: false } });
  expect(stopped?.replyCompleted).toBeUndefined();
});

test("a fresh client rejects an empty snapshot and can still recover older history", async () => {
  const f = fixture();
  const old = f.rec(f.header);
  const snapshot = f.snapshot([]);
  const disk = new Store();
  const projection = new RecordProjection(disk);
  await expect(projection.applyHistory([snapshot.envelope], f.context)).rejects.toMatchObject({ code: "bad_snapshot" });
  expect((await projection.cursor(f.id)).seq).toBe(0);
  expect(disk.writes).toBe(0);

  await projection.applyRecord(old.envelope, f.context);
  expect(await projection.applyRecord(snapshot.envelope, f.context)).toMatchObject({ epoch: 1, seq: 1 });
});

test("snapshot metadata requires independently signed proofs and commits them with the cursor", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const original = f.rec(f.header);
  const old = f.context.keyring.current!;
  const title = (author: typeof mac, value: string, wall: number) => buildThreadMeta({
    field: "title", value, hlc: { dev: author.device, wall, n: 0 },
  }, { ...f.context, author, headEpoch: 0 });
  const accepted = title(mac, "Client title", AT);
  const pending = title(phone, "Later client title", AT + META_FUTURE_MS + 1);
  const unauthorized = buildMeta({
    thread: f.id, key: { id: old.key, key: old.secret },
    author: { deviceId: mini.device, signingSeed: mini.sign.seed },
    update: { field: "title", value: "Machine title", hlc: { dev: mini.device, wall: AT + 10, n: 0 } },
  });
  await projection.applyRecord(original.envelope, f.context);
  const folded = { title: { value: "Folded title", hlc: { dev: mac.device, wall: AT + 20, n: 0 } } };
  const v0 = f.snapshot([f.header], folded);
  await projection.applyRecord(v0.envelope, f.context);
  expect((await projection.threadMeta(f.context, AT)).fields).toEqual({});
  const proofs = [folded, accepted, pending, unauthorized, { ...accepted, sig: unauthorized.sig }];
  const replayDisk = new Store();
  await new RecordProjection(replayDisk).applyRecord(original.envelope, f.context);
  const replay = new RecordProjection(replayDisk);
  for (const proof of proofs) await replay.applyMeta(proof, f.context);
  const snapshot = f.snapshot([f.header], { inline: proofs });
  disk.fail = true;
  await expect(projection.applyRecord(snapshot.envelope, f.context)).rejects.toThrow("write failed");
  expect(disk.metaEnvelopes.size).toBe(0);
  expect(disk.cursors.has(`${f.id}/2`)).toBe(false);
  expect((await projection.cursor(f.id)).epoch).toBe(1);
  disk.fail = false;
  await projection.applyRecord(snapshot.envelope, f.context);
  expect([...disk.metaEnvelopes.values()]).toEqual([accepted, pending]);
  expect(disk.cursors.get(`${f.id}/2`)?.frameKey).toBe("k3");
  expect((await projection.threadMeta(f.context, AT)).fields.title?.value).toBe("Client title");
  const restarted = new RecordProjection(disk);
  await expect(f.applyFrame(restarted, f.frame(0, "old key", undefined, f.originalKey)))
    .rejects.toMatchObject({ code: "missing_key" });
  const currentFrame = f.frame(0, "applied key");
  await f.applyFrame(restarted, currentFrame);
  await expect(f.applyFrame(restarted, currentFrame)).rejects.toMatchObject({ code: "replay" });
  expect(await restarted.threadMeta(f.context, AT)).toEqual(await replay.threadMeta(f.context, AT));
  const beforeRevoke = await restarted.threadMeta(f.context, AT + 1);
  expect(beforeRevoke.fields.title?.value).toBe("Later client title");
  expect(beforeRevoke).toEqual(await replay.threadMeta(f.context, AT + 1));
  f.context.list.append(revokeEntry(f.context.list, deviceSigner(mac), phone.device, AT + 21));
  const afterRevoke = await restarted.threadMeta(f.context, AT + 1);
  expect(afterRevoke.fields.title?.value).toBe("Client title");
  expect(afterRevoke).toEqual(await replay.threadMeta(f.context, AT + 1));
  expect(await restarted.cursor(f.id)).toMatchObject({ epoch: 2, seq: 1 });

  const freshKeyring = new Keyring(f.id);
  freshKeyring.add(commitThreadKey(f.context.keyring.current!, f.thread, mini));
  const fresh = new RecordProjection(new Store());
  const context = { ...f.context, keyring: freshKeyring };
  await fresh.applyRecord(snapshot.envelope, context);
  expect((await fresh.threadMeta(context, AT + 1)).fields).toEqual({});
  freshKeyring.add(old);
  expect((await fresh.threadMeta(context, AT + 1)).fields.title?.value).toBe("Client title");
});

test("projects the verified archive edit for search and removes an obsolete search flag", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  const update = (value: boolean, n: number) => buildThreadMeta({
    field: "archived", value, hlc: { dev: mac.device, wall: AT, n },
  }, { ...f.context, author: mac, headEpoch: 0 });

  await projection.applyMeta(update(true, 0), f.context);
  expect((await projection.threadMeta(f.context, AT)).fields.archived?.value).toBe(true);
  expect(disk.searchArchives.get(f.id)).toBe(true);

  const restarted = new RecordProjection(disk);
  const writes = disk.writes;
  await restarted.threadMeta(f.context, AT);
  expect(disk.writes).toBe(writes);
  await restarted.applyMeta(update(false, 1), f.context);
  expect((await restarted.threadMeta(f.context, AT)).fields.archived?.value).toBe(false);
  expect(disk.searchArchives.get(f.id)).toBe(false);

  disk.metaEnvelopes.clear();
  await restarted.threadMeta(f.context, AT);
  expect(disk.searchArchives.has(f.id)).toBe(false);
});

test("multipart state and only verified meta proofs reach the native projection in one batch", async () => {
  const f = fixture();
  const before = f.rec(f.header);
  const old = f.context.keyring.current!;
  const title = buildThreadMeta({
    field: "title", value: "Verified title", hlc: { dev: mac.device, wall: AT, n: 0 },
  }, { ...f.context, author: mac, headEpoch: 0 });
  const forged = buildMeta({
    thread: f.id, key: { id: old.key, key: old.secret },
    author: { deviceId: mini.device, signingSeed: mini.sign.seed },
    update: { field: "title", value: "Writer title", hlc: { dev: mini.device, wall: AT + 1, n: 0 } },
  });
  const firstItem = body("z-historical", "assistant_message", "completed", { text: "From the first part" });
  const item = body("a-historical", "assistant_message", "completed", { text: "From the last part" });
  const objects = new Map<string, Uint8Array>();
  const part = (values: unknown[]) => {
    const { reference, ciphertext } = sealBlob(canonicalBytes(values));
    objects.set(reference.blob, ciphertext);
    return reference;
  };
  const parts = [part([f.header, firstItem]), part([item])];
  const signedPart = part([title]);
  const last = part([forged]);
  const snapshot = f.snapshot([f.header, firstItem, item], { parts: [signedPart, last] }, {
    parts, items: 3, bytes: parts.reduce((total, entry) => total + entry.size, 0),
  });
  const disk = new Store();
  const projection = new RecordProjection(disk, thread => ({
    async download(ref: BlobReference) {
      expect(thread).toBe(f.id);
      const bytes = objects.get(ref.blob);
      if (!bytes) throw new Error("expired");
      return openBlob(ref, bytes);
    },
  }));

  const lastCiphertext = objects.get(last.blob)!;
  objects.delete(last.blob);
  await expect(projection.applyRecord(snapshot.envelope, f.context)).rejects.toMatchObject({ code: "snapshot_unavailable" });
  expect(disk.writes).toBe(0);
  expect(disk.records.size).toBe(0);
  expect(disk.metaEnvelopes.size).toBe(0);
  expect(await projection.cursor(f.id)).toMatchObject({ epoch: 0, seq: 0 });

  objects.set(last.blob, lastCiphertext);
  disk.fail = true;
  await expect(projection.applyRecord(snapshot.envelope, f.context)).rejects.toThrow("write failed");
  expect(await projection.cursor(f.id)).toMatchObject({ epoch: 0, seq: 0 });
  expect(disk.cursors.size).toBe(0);
  expect(disk.records.size).toBe(0);
  expect(disk.metaEnvelopes.size).toBe(0);
  disk.fail = false;
  await projection.applyRecord(snapshot.envelope, f.context);
  expect(disk.writes).toBe(1);
  expect([...disk.records.values()].map(row => [row.item.item, row.seedOrder])).toEqual([
    [f.header.item, 1], [firstItem.item, 2], [item.item, 3],
  ]);
  const [latest] = await projection.timeline(f.id, 1);
  expect(latest?.position).toMatchObject({ itemId: item.item, seedOrder: 3 });
  const older = await projection.timeline(f.id, 1, { before: latest!.position });
  expect(older[0]?.position).toMatchObject({ itemId: firstItem.item, seedOrder: 2 });
  expect([...disk.metaEnvelopes.values()]).toEqual([title]);
  expect(await projection.cursor(f.id)).toMatchObject({ epoch: 1, seq: 1, headHash: b64u(snapshot.hash) });
  expect(disk.cursors.get(`${f.id}/1`)?.frameKey).toBe(snapshot.envelope.key);
  expect((await projection.threadMeta(f.context, AT)).fields.title?.value).toBe("Verified title");

  objects.delete(last.blob);
  const replay = new RecordProjection(new Store());
  await replay.applyRecord(before.envelope, f.context);
  expect(await replay.applyRecord(snapshot.envelope, f.context)).toMatchObject({ epoch: 1, seq: 1 });
  expect(await replay.record(f.id, f.header.item)).toEqual(f.header);
  expect(await replay.record(f.id, item.item)).toBeUndefined();
});

test("legacy snapshot arrays still admit original signed metadata envelopes", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  const title = buildThreadMeta({
    field: "title", value: "Verified source", hlc: { dev: mac.device, wall: AT, n: 0 },
  }, { ...f.context, author: mac, headEpoch: 0 });
  await projection.applyRecord(f.snapshot([f.header], [title]).envelope, f.context);
  expect((await projection.threadMeta(f.context, AT)).fields.title?.value).toBe("Verified source");
});

test("a carry checkpoint preserves replayed history and gates frames on the applied epoch", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const fresh = new RecordProjection(new Store());
  const head = f.rec(f.header);
  const reply = f.rec(body("reply", "assistant_message", "running", { text: "old" }));
  const oldFrame = f.frame(0, "old overlay");
  const carry = f.snapshot("carry");
  const newFrame = f.frame(0, "old after cutover");
  await projection.applyHistory([head.envelope, reply.envelope], f.context);
  await expect(f.applyFrame(projection, newFrame)).rejects.toMatchObject({ code: "missing_key" });
  await f.applyFrame(projection, oldFrame);
  expect((await projection.timeline(f.id, 10))[0]?.item).toMatchObject({ md: "old overlay" });
  await expect(projection.applyRecord(carry.envelope, f.context)).resolves.toMatchObject({ epoch: 1, seq: 1 });
  expect((await projection.timeline(f.id, 10))[0]?.item).toMatchObject({ md: "old" });
  await expect(f.applyFrame(projection, oldFrame)).rejects.toMatchObject({ code: "missing_key" });
  await f.applyFrame(projection, newFrame);
  expect((await projection.timeline(f.id, 10))[0]?.item).toMatchObject({ md: "old after cutover" });

  await expect(fresh.applyRecord(carry.envelope, f.context)).rejects.toMatchObject({ code: "snapshot_carry" });
  await expect(fresh.applyHistory([head.envelope, reply.envelope, carry.envelope], f.context))
    .resolves.toMatchObject({ epoch: 1, seq: 1 });
  expect((await fresh.timeline(f.id, 10))[0]?.item).toMatchObject({ md: "old" });
});

test("revocation drops live overlays and exposes only history at the exact signed cutoff", async () => {
  const f = fixture();
  const { list, keyring } = f.context;
  const store = new Store();
  const projection = new RecordProjection(store, undefined, (thread, writer) => writer === mini.device && list.get(writer)?.revokedSeq
    ? { cutoff: list.cutoff(writer, thread) } : undefined);
  const aheadStore = new Store();
  const ahead = new RecordProjection(aheadStore, undefined, (thread, writer) => writer === mini.device && list.get(writer)?.revokedSeq
    ? { cutoff: list.cutoff(writer, thread) } : undefined);
  const record = f.rec(f.header);
  const saved = f.rec(body("reply", "assistant_message", "running", { text: "checkpoint" }));
  const unanchored = f.rec(body("reply", "assistant_message", "completed", { text: "unanchored tail" }));
  await projection.applyHistory([record.envelope, saved.envelope], f.context);
  await ahead.applyHistory([record.envelope, saved.envelope, unanchored.envelope], f.context);
  await f.applyFrame(projection, f.frame(0, "checkpoint plus ephemeral text"));
  expect((await projection.timeline(f.id, 10))[0]?.item).toMatchObject({ md: "checkpoint plus ephemeral text", streaming: true });

  const cutoff = cutoffFor(keyring, { epoch: 0, seq: 2, hash: saved.hash });
  list.append(revokeEntry(list, deviceSigner(mac), mini.device, AT + 10, [cutoff]));
  await projection.refreshRevocations();
  expect((await projection.thread(f.id)).summary).toMatchObject({ writerRevoked: true });
  expect((await projection.timeline(f.id, 10))[0]?.item).toMatchObject({ md: "checkpoint", streaming: false });
  const cold = new RecordProjection(aheadStore, undefined, (thread, writer) => writer === mini.device
    ? { cutoff: list.cutoff(writer, thread) } : undefined);
  const historyReads = aheadStore.timelineReads;
  await cold.refreshRevocations();
  expect(await cold.threads()).toMatchObject([{ id: f.id, writerRevoked: true, historyUnavailable: true, messageCount: 0 }]);
  expect(aheadStore.timelineReads).toBe(historyReads);
  expect((await ahead.thread(f.id)).summary).toMatchObject({ writerRevoked: true, historyUnavailable: true });
  expect(await ahead.timeline(f.id, 10)).toEqual([]);
  expect(await ahead.record(f.id, "reply")).toBeUndefined();
  await projection.applyFrame(f.id, async () => {
    throw new Error("revoked writer reached the live-frame opener");
  });

  const competing = fixture();
  const stage = await ahead.beginRevokedHistory(f.context);
  await expect(stage.append(unanchored.envelope)).rejects.toMatchObject({ code: "unanchored" });
  await expect(stage.append(competing.rec(competing.header).envelope)).rejects.toMatchObject({ code: "wrong_thread" });
  await stage.append(record.envelope);
  await stage.flush();
  await expect(stage.install()).rejects.toMatchObject({ code: "unanchored" });
  await stage.append(saved.envelope);
  await stage.flush();
  aheadStore.fail = true;
  await expect(stage.install()).rejects.toThrow("write failed");
  expect((await ahead.cursor(f.id)).seq).toBe(3);
  expect(await ahead.timeline(f.id, 10)).toEqual([]);
  aheadStore.fail = false;
  await expect(stage.install()).resolves.toMatchObject({ seq: 2, headHash: cutoff.hash });
  expect((await ahead.thread(f.id)).summary.historyUnavailable).toBeUndefined();
  expect((await ahead.timeline(f.id, 10))[0]?.item).toMatchObject({ md: "checkpoint" });
});

test("sealed PR notices update the selected thread and reopen from the offline projection", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const events: DataEvent[] = [];
  projection.subscribe(event => events.push(event));
  await projection.applyRecord(f.rec(f.header).envelope, f.context);
  const snapshot = {
    repo: "demo/project", number: 71, url: "https://github.com/demo/project/pull/71", title: "Private PR title",
    state: "OPEN", draft: false, headBranch: "feature", baseBranch: "main", headSha: "a".repeat(40),
    checks: [{ name: "build", state: "SUCCESS" }, { name: "new check", state: "UNKNOWN" }],
    reviewDecision: "APPROVED", reviews: [{ author: "demo", state: "APPROVED" }],
  };
  const notice = (value: unknown, syncError: string | null = null) =>
    f.rec(body(PR_SNAPSHOT_ITEM, "notice", "completed", { code: "pr_snapshot", snapshot: value, syncError }));
  const sealed = notice(snapshot);
  expect(JSON.stringify(sealed.envelope)).not.toContain(snapshot.title);
  await projection.applyRecord(sealed.envelope, f.context);
  expect(events).toContainEqual(expect.objectContaining({ type: "pull-requests", threadId: f.id,
    pullRequests: [expect.objectContaining({ title: snapshot.title, checks: [
      { name: "build", state: "passed" }, { name: "new check", state: "pending" },
    ] })],
  }));
  expect(await projection.timeline(f.id, 20)).toHaveLength(0);

  await projection.applyRecord(notice({ ...snapshot, state: "MERGED" }, "unavailable").envelope, f.context);
  const offline = await CachedDataSource.open(disk);
  expect(offline?.connection()).toBe("offline");
  expect((await offline?.thread(f.id))?.details?.pullRequests).toMatchObject([{
    state: "merged", snapshot: { source: "record", syncFailed: true }, files: [],
  }]);
  expect((await new RecordProjection(disk).thread(f.id)).details?.pullRequests[0]?.state).toBe("merged");

  await projection.applyRecord(notice(null).envelope, f.context);
  expect(events.findLast(event => event.type === "pull-requests")).toMatchObject({ pullRequests: [] });
  expect((await offline?.thread(f.id))?.details).toBeNull();
  expect(await projection.timeline(f.id, 20)).toHaveLength(0);
});

test("matches canonical GitHub PR links without accepting lookalike hosts or paths", () => {
  expect(pullRequestLink("https://github.com/Demo/Project/pull/71/files#diff-a")).toEqual({ repo: "demo/project", number: 71 });
  for (const url of [
    "https://github.com.evil.example/demo/project/pull/71",
    "https://github.com@evil.example/demo/project/pull/71",
    "https://github.com/demo/project/issues/71",
    "https://github.com/demo/project/pull/9007199254740993",
  ]) expect(pullRequestLink(url)).toBeUndefined();
});

const progressBody = (item: string, status: RecordBody["status"], data: Record<string, unknown>): RecordBody =>
  ({ ...body(item, "run_progress", status, data), run: "run" });

test("verified progress projects safe child data, hides invalid versions and preserves terminal outcomes after reload", async () => {
  const f = fixture();
  const disk = new Store();
  let projection = new RecordProjection(disk);
  const apply = (...rows: RecordBody[]) => projection.applyHistory(rows.map(row => f.rec(row).envelope), f.context);
  const run = body("run", "run", "running", { startedAt: 100 });
  await apply(f.header, run,
    progressBody("turn", "waiting", { type: "turn", startedAt: 100, waitingFor: "secret_request" }),
    body("child-card", "subagent", "running"), body("wrong-card", "command", "running"),
    progressBody("child", "pending", { type: "subagent", spawnedAt: 105, title: "Unsafe\u202e", childItem: "wrong-card" }),
    progressBody("job", "running", { type: "background", startedAt: 110, name: "Monitor" }));
  expect((await projection.thread(f.id)).progress).toMatchObject({
    runId: "run", status: "waiting", startedAt: 100, waitingFor: "secret_request",
    subagents: [{ id: "child", state: "pending", title: "Subagent", spawnedAt: 105 }],
    background: [{ id: "job", state: "running", title: "Monitor", startedAt: 110 }],
  });
  expect((await projection.thread(f.id)).progress?.subagents?.[0]).not.toHaveProperty("childItem");
  await apply(
    progressBody("child", "running", { type: "subagent", spawnedAt: 110, startedAt: 115, childItem: "child-card" }),
    progressBody("child", "completed", { type: "subagent", endedAt: 125 }),
    progressBody("child", "unrecognized" as RecordBody["status"], { type: "subagent", startedAt: 126 }),
    progressBody("job", "running", { type: "background", startedAt: 110, name: "x".repeat(4100) }));
  expect((await projection.thread(f.id)).progress?.subagents).toBeUndefined();
  expect((await projection.thread(f.id)).progress?.background).toBeUndefined();
  expect((await projection.cursor(f.id)).seq).toBe(11);
  projection = new RecordProjection(disk);
  expect((await projection.thread(f.id)).progress?.subagents).toBeUndefined();

  await apply(progressBody("child", "failed", { type: "subagent", endedAt: 140, title: "Agent" }));
  expect((await projection.thread(f.id)).progress?.subagents).toEqual([
    { id: "child", state: "done", startedAt: 115, spawnedAt: 105, endedAt: 125, title: "Agent", childItem: "child-card" },
  ]);
  await apply(progressBody("turn", "waiting", { type: "turn", startedAt: 100, waitingFor: "unsupported" }));
  expect((await projection.thread(f.id)).progress).toBeNull();
  await apply(progressBody("turn", "running", { type: "turn", startedAt: 100 }));
  expect((await projection.thread(f.id)).progress?.status).toBe("running");
  // Canonical termination is authoritative even with an otherwise active progress turn.
  await apply({ ...run, status: "failed", data: { startedAt: 100, endedAt: 160 } });
  expect((await projection.thread(f.id)).progress).toBeNull();
});

test("the projection keeps the latest verified subagent record; the card's latch is applied to what is shown", async () => {
  const f = fixture();
  const disk = new Store();
  let projection = new RecordProjection(disk);
  const apply = (...rows: RecordBody[]) => projection.applyHistory(rows.map(row => f.rec(row).envelope), f.context);
  const card = async () => {
    const items = await projection.timeline(f.id, 20);
    return items.map(entry => entry.item).find(item => item.kind === "subagent" && item.id === "agent");
  };
  const agent = (status: RecordBody["status"], data: Record<string, unknown>): RecordBody =>
    ({ ...body("agent", "subagent", status, { origin: "native", title: "Explore", startedAt: 100, ...data }), run: "run" });
  await apply(f.header, agent("running", { lastActivity: "Read 3 files" }));
  expect(await card()).toMatchObject({ state: "running", body: "Read 3 files", run: "run" });
  await apply(agent("completed", { result: "The check lives in sign.py", endedAt: 160, usage: { total_tokens: 900 } }));
  expect(await card()).toMatchObject({ state: "done", body: "The check lives in sign.py", endedAt: 160, tokens: 900 });
  // No later record is dropped (a stop or cancel confirmation must always arrive): the row is the latest one, also after a
  // reload. The client's store latches what it shows (store.items, ./data/subagent latchSubagents).
  await apply(agent("running", { lastActivity: "Grep" }));
  expect(await card()).toMatchObject({ state: "running", body: "Grep" });
  projection = new RecordProjection(disk);
  expect(await card()).toMatchObject({ state: "running", body: "Grep" });
  await apply(agent("cancelled", { endedAt: 170 }), agent("failed", { endedAt: 180 }));
  expect(await card()).toMatchObject({ state: "failed", endedAt: 180 });
});

test("snapshots admit child progress in verified order and combine both child types under one cap", async () => {
  const f = fixture();
  f.rec(f.header);
  const items = [
    f.header, body("run", "run", "running", { startedAt: 100 }),
    progressBody("turn", "running", { type: "turn", startedAt: 100 }),
    progressBody("oversize", "running", { type: "subagent", childItem: "x".repeat(4096), startedAt: 100 }),
    ...Array.from({ length: 65 }, (_, i) => i % 2
      ? progressBody(`child-${i}`, "running", { type: "background", startedAt: 101 })
      : progressBody(`child-${i}`, "running", { type: "subagent", startedAt: 101 })),
  ];
  const snapshot = f.snapshot(items, { inline: [] }, { inline: items });
  const disk = new Store();
  const projection = new RecordProjection(disk);
  await projection.applyRecord(snapshot.envelope, f.context);
  const progress = (await projection.thread(f.id)).progress;
  expect(progress?.subagents).toHaveLength(32);
  expect(progress?.background).toHaveLength(32);
  expect(disk.records.has(`${f.id}/oversize`)).toBe(false);
  expect(progress?.subagents?.at(-1)?.id).toBe("child-62");
  const update = f.rec(progressBody("child-62", "completed", { type: "subagent", endedAt: 112 }));
  await projection.applyRecord(update.envelope, f.context);
  const reopened = (await new RecordProjection(disk).thread(f.id)).progress;
  expect(reopened?.subagents?.at(-1)).toMatchObject({ id: "child-62", state: "done", endedAt: 112 });
});

test("a signed Codex notFound observation clears stale liveness in the card and relationship", async () => {
  const f = fixture();
  const projection = new RecordProjection(new Store());
  const apply = (record: RecordBody) => projection.applyRecord(f.rec(record).envelope, f.context);
  await apply(f.header);
  const card = { ...body("worker_card", "subagent", "running", {
    origin: "native", nativeChild: "worker", parent: "native_session",
  }), native: { provider: "codex", thread: "native_session" } } as const;
  await apply(card);
  await apply({ ...card, data: { ...card.data, agentsStates: { worker: { status: "notFound" } } } });
  expect((await projection.timeline(f.id, 20)).find(row => row.item.id === card.item)?.item)
    .toMatchObject({ kind: "subagent", state: "unknown" });
  expect((await projection.thread(f.id)).summary.childRelationships).toMatchObject([{ state: "状态未知" }]);
});

test("a message keeps the runtime, model and effort of its own run through 换 agent, a streaming reply, the newest epoch and a cold reopen (#302)", async () => {
  const f = fixture();
  const disk = new Store();
  let projection = new RecordProjection(disk);
  const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
  const claude = { runtime: "Claude Code", model: "opus", effort: "medium" } satisfies RunLabel;
  const codex = { runtime: "Codex", model: "gpt-6.2-sol", effort: "high" } satisfies RunLabel;
  const header = (runtime: string, epoch: number, model: string, effort: string, extra = {}) =>
    body("itm_thread", "thread", "completed", { ...f.header.data, runtime, runtimeEpoch: epoch, model, effort, fast: false, ...extra });
  const turn = async (n: number, text: string) => {
    await apply(body(`u${n}`, "user_message", "completed", { text: `ask ${n}`, origin: "user" }));
    await apply(body(`run${n}`, "run", "running", { startedAt: 10 * n }));
    await apply({ ...body(`a${n}`, "assistant_message", "completed", { text, phase: "final" }), run: `run${n}` });
    await apply(body(`run${n}`, "run", "completed", { startedAt: 10 * n, endedAt: 10 * n + 5 }));
  };
  /** What each assistant message of the thread says it ran with, read the way the store reads it: first position against the labels. */
  const labels = async (read: RecordProjection = projection) => {
    const { summary } = await read.thread(f.id);
    const rows = await read.timeline(f.id, 50);
    return Object.fromEntries(rows.filter(row => row.item.kind === "assistant")
      .map(row => [row.item.id, labelAt(summary.runLabels, firstPoint(row.position))])) as Record<string, RunLabel>;
  };

  await apply(header("claude", 0, "opus", "medium"));
  await apply(body("task_1", "task", "running", { task: "tsk_1", attempt: "tsk_1.a1", state: "running", target: { machine: "dev_vm", runtime: "codex", project: "p" }, title: "check" }));
  await turn(1, "from claude");
  expect(await labels()).toEqual({ a1: claude });

  // 换 agent: the writer rewrites the header with the next epoch and the target's settings. The thread now says Codex.
  await apply(header("codex", 1, "gpt-6.2-sol", "high"));
  expect((await projection.thread(f.id)).summary.location.runtime).toBe("Codex");
  expect(await labels()).toEqual({ a1: claude });
  await apply(body("ntc_handoff", "notice", "completed", { code: "runtime_handoff", level: "info", runtimeEpoch: 1, method: "native", workspace: "same" }));
  expect(await labels()).toEqual({ a1: claude });

  await turn(2, "from codex");
  expect(await labels()).toEqual({ a1: claude, a2: codex });
  // A rewrite for another reason (permissions) neither starts a runtime nor moves a message.
  await apply({ ...header("codex", 1, "gpt-6.2-sol", "high", { mode: "auto_edit" }), ts: 30 });
  expect(await labels()).toEqual({ a1: claude, a2: codex });
  // An edit of an old message moves its seq, not where it began.
  await apply({ ...body("a1", "assistant_message", "completed", { text: "from claude, edited", phase: "final" }), run: "run1" });
  expect(await labels()).toEqual({ a1: claude, a2: codex });

  // Back to Claude, and a Claude turn after: the header is now the newest epoch and every message still has its own run's labels.
  await apply(header("claude", 2, "opus", "medium"));
  expect(await labels()).toEqual({ a1: claude, a2: codex });
  await apply(body("run3", "run", "running", { startedAt: 30 }));
  await f.applyFrame(projection, f.frame(0, "streaming ", undefined, undefined, "a3"));
  const streaming = (await projection.timeline(f.id, 50)).find(row => row.item.id === "a3");
  expect(streaming).toMatchObject({ tentative: true, item: { streaming: true } });
  expect(labelAt((await projection.thread(f.id)).summary.runLabels, firstPoint(streaming!.position))).toEqual(claude);
  await apply(body("u3", "user_message", "completed", { text: "ask 3", origin: "user" }));
  await apply({ ...body("a3", "assistant_message", "completed", { text: "from claude again", phase: "final" }), run: "run3" });
  await apply(body("run3", "run", "completed", { startedAt: 30, endedAt: 35 }));
  const settled = { a1: claude, a2: codex, a3: claude };
  expect(await labels()).toEqual(settled);

  const live = await projection.thread(f.id);
  expect(live.summary.runtimeEpoch).toBe(2);
  expect(live.summary.runLabels?.map(({ runtime, model, effort }) => ({ runtime, model, effort }))).toEqual([claude, codex, claude]);
  // The run that just ended ran on Claude, and the task sent in the first Claude turn was dispatched by Claude.
  expect(live.lastRun).toMatchObject({ runId: "run3", runtime: "Claude Code" });
  expect(live.summary.subtasks[0]).toMatchObject({ id: "task_1", dispatchedBy: "Claude Code" });

  // A cold start: the same labels from the stored rows and header, and the index (header only) already has the three runtimes.
  projection = new RecordProjection(disk);
  expect((await projection.threads())[0]?.runLabels?.map(({ runtime }) => runtime)).toEqual(["Claude Code", "Codex", "Claude Code"]);
  expect(await labels(projection)).toEqual(settled);
  expect((await projection.thread(f.id)).lastRun).toMatchObject({ runtime: "Claude Code" });
});

test("a thread read through an epoch snapshot labels only what the snapshot's header can vouch for", async () => {
  // Never switched (epoch 0): the header's runtime covers the whole history the snapshot carries.
  const plain = fixture();
  const items = [
    body("itm_thread", "thread", "completed", { ...plain.header.data, runtime: "claude", model: "opus" }),
    body("u1", "user_message", "completed", { text: "ask" }),
    { ...body("a1", "assistant_message", "completed", { text: "old", phase: "final" }), run: "run1" },
    body("run1", "run", "completed", { startedAt: 1, endedAt: 2 }),
  ];
  const first = new RecordProjection(new Store());
  plain.rec(items[0]!);
  await first.applyHistory([plain.snapshot(items).envelope], plain.context);
  /** Newest reply first, as `timeline` reads. */
  const read = async (projection: RecordProjection, id: string) => {
    const { summary } = await projection.thread(id);
    return (await projection.timeline(id, 50)).filter(row => row.item.kind === "assistant")
      .map(row => labelAt(summary.runLabels, firstPoint(row.position)));
  };
  expect(await read(first, plain.id)).toEqual([{ runtime: "Claude Code", model: "opus" }]);

  // Switched twice before the snapshot: its header is the latest epoch and no earlier version is in it, so what came before has no label
  // (not the current one), and what is recorded after it does.
  const f = fixture();
  const moved = [{ ...items[0]!, data: { ...items[0]!.data, runtime: "codex", runtimeEpoch: 2, model: "gpt-6.2-sol", effort: "high" } }, ...items.slice(1)];
  const disk = new Store();
  const projection = new RecordProjection(disk);
  f.rec(moved[0]!);
  await projection.applyHistory([f.snapshot(moved).envelope], f.context);
  expect(await read(projection, f.id)).toEqual([{}]);
  await projection.applyRecord(f.rec(body("u2", "user_message", "completed", { text: "next" })).envelope, f.context);
  await projection.applyRecord(f.rec(body("run2", "run", "running", { startedAt: 3 })).envelope, f.context);
  await projection.applyRecord(f.rec({ ...body("a2", "assistant_message", "completed", { text: "new", phase: "final" }), run: "run2" }).envelope, f.context);
  expect(await read(projection, f.id)).toEqual([{ runtime: "Codex", model: "gpt-6.2-sol", effort: "high" }, {}]);
  expect(await read(new RecordProjection(disk), f.id)).toEqual([{ runtime: "Codex", model: "gpt-6.2-sol", effort: "high" }, {}]);
});

test("a settings change made before a 换 agent does not reach the first run after it, and one made before a run does", async () => {
  const f = fixture();
  const disk = new Store();
  const projection = new RecordProjection(disk);
  const apply = (row: RecordBody) => projection.applyRecord(f.rec(row).envelope, f.context);
  const header = (runtime: string, epoch: number, model: string, effort: string) =>
    body("itm_thread", "thread", "completed", { ...f.header.data, runtime, runtimeEpoch: epoch, model, effort, fast: false });
  /** The label where a run began: runs are not timeline rows, so read the stored row. */
  const labelOfRun = async (run: string) => {
    const { summary } = await projection.thread(f.id);
    return labelAt(summary.runLabels, firstPoint([...disk.records.values()].find(row => row.itemId === run)!));
  };
  await apply(header("claude", 0, "opus", "medium"));
  await apply(body("run1", "run", "running", { startedAt: 1 }));
  await apply(body("run1", "run", "completed", { startedAt: 1, endedAt: 2 }));
  // Change made while idle, then a switch before any turn: the change was for Claude.
  await apply(body("ntc_a", "notice", "completed", { code: "settings_changed", model: "haiku", effort: "low", fast: false, after: "run1" }));
  await apply(header("codex", 1, "gpt-6.2-sol", "high"));
  await apply(body("run2", "run", "running", { startedAt: 3 }));
  await apply(body("run2", "run", "completed", { startedAt: 3, endedAt: 4 }));
  expect(await labelOfRun("run1")).toEqual({ runtime: "Claude Code", model: "opus", effort: "medium" });
  expect(await labelOfRun("run2")).toEqual({ runtime: "Codex", model: "gpt-6.2-sol", effort: "high" });
  // Two changes before one run, then the run.
  await apply(body("ntc_b", "notice", "completed", { code: "settings_changed", model: "gpt-6.2-sol", effort: "low", fast: false, after: "run2" }));
  await apply(body("ntc_c", "notice", "completed", { code: "settings_changed", model: "gpt-6.2-luna", effort: "low", fast: false, after: "run2" }));
  await apply(body("run3", "run", "running", { startedAt: 5 }));
  expect(await labelOfRun("run3")).toEqual({ runtime: "Codex", model: "gpt-6.2-luna", effort: "low" });
  expect(await labelOfRun("run2")).toEqual({ runtime: "Codex", model: "gpt-6.2-sol", effort: "high" });
});

test("Stop this turn on an approval is a user stop live and offline, without hiding the receipt or masking failures", async () => {
  const f = fixture();
  const disk = new Store();
  const live = new RecordProjection(disk);
  const resolution = { decision: "cancel", by: phone.device, at: 4 };
  const cases = [
    { id: "choice", approval: { resolution }, expected: "stopped" },
    { id: "expired", approval: { reason: "turn_ended" }, expected: "interrupted" },
    { id: "unsigned", approval: { resolution: { decision: "cancel" } }, expected: "interrupted" },
    { id: "other_run", approval: {}, expected: "interrupted" },
    { id: "child", approval: { resolution, subagent: "child-agent" }, expected: "interrupted" },
    { id: "declined", approval: { resolution: { ...resolution, decision: "decline" } }, expected: "interrupted" },
    { id: "offline", approval: { resolution }, reason: "machine_offline", expected: "interrupted" },
  ];
  const records = cases.flatMap(({ id, approval, reason }) => [
    { ...body("req_" + id, "approval_request", "cancelled", { type: "command", choices: ["cancel"], ...approval }), run: id },
    { ...body(id, "run", "interrupted", { startedAt: 1000, endedAt: 6000, ...(reason && { reason }) }), run: id },
  ]);
  await live.applyHistory([f.header, ...records].map(row => f.rec(row).envelope), f.context);
  for (const source of [live, new RecordProjection(disk), await CachedDataSource.open(disk)]) {
    const events = (await source.thread(f.id)).summary.threadEvents!;
    expect(events.map(event => [event.id, event.event])).toEqual(cases.map(row => [row.id, row.expected]));
    expect(events[0]).toMatchObject({ label: "你停止了这一轮", note: "已运行 5 秒" });
    expect(events[0]?.replaces).toBeUndefined();
    expect(events.at(-1)?.note).toBe("机器已离线");
    expect((await source.timeline(f.id, 30)).some(row => row.item.id === "req_choice")).toBe(true);
  }
});

test("a withdrawn Bosun delegation replaces its waiting card in live and cached history", async () => {
  const f = fixture();
  const disk = new Store();
  const live = new RecordProjection(disk);
  const apply = (row: RecordBody) => live.applyRecord(f.rec(row).envelope, f.context);
  await apply(f.header);
  const cases = [
    ["aborted", "委派工具调用已结束，审批请求已撤回"],
    ["approval_timeout", "等待批准超时，请求已撤回"],
    ["interrupted", "发起委派的运行已停止，审批请求已撤回"],
  ] as const;
  for (const [reason, cancellation] of cases) {
    const id = `itm_bosun_${reason}`;
    const data = {
      type: "tool", native: null, tool: "spawn_task", request: `apr_${reason}`,
      bind: `bind_${reason}`, scope: ["once"], choices: ["approve_once", "decline"],
      action: { server: "bosun", name: "spawn_task", input: { text: "Read a fixture" } },
    };
    await apply(body(id, "approval_request", "waiting", data));
    expect((await live.timeline(f.id, 30)).find(row => row.item.id === id)?.item)
      .toMatchObject({ kind: "approval", state: "pending" });
    await apply(body(id, "approval_request", "cancelled", { ...data, reason }));
    for (const source of [live, new RecordProjection(disk), await CachedDataSource.open(disk)]) {
      const rows = (await source.timeline(f.id, 30)).filter(row => row.item.id === id);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.item).toMatchObject({ kind: "approval", state: "cancelled", cancellation });
    }
  }
});

test("old daemon delegation is withdrawn by the later signed terminal record for its own run", async () => {
  const f = fixture();
  const disk = new Store();
  const live = new RecordProjection(disk);
  const events: DataEvent[] = [];
  const unsubscribe = live.subscribe(event => events.push(event));
  const apply = (row: RecordBody) => live.applyRecord(f.rec(row).envelope, f.context);
  const run = (id: string, status: RecordBody["status"]) => ({ ...body(id, "run", status, {}), run: id });
  const parent = "run_legacy_bosun";
  const approval: RecordBody = { ...body("itm_legacy_bosun", "approval_request", "waiting", {
    type: "tool", tool: "spawn_task", request: "apr_legacy", bind: "fixture-bind", native: null,
    scope: ["once"], choices: ["approve_once", "decline"],
    action: { server: "bosun", name: "spawn_task", input: { text: "Read fixture" } },
  }), run: parent };
  const isApproval = (event: DataEvent) => event.type === "item" && event.item.id === approval.item;
  await apply(f.header);
  await apply(run(parent, "running"));
  await apply(approval);
  await apply(run("run_unrelated", "completed"));
  expect((await live.thread(f.id)).summary.waiting).toEqual(["approval"]);
  expect(events.findLast(isApproval)).toMatchObject({ item: { state: "pending" } });
  await apply(run(parent, "completed"));

  expect((await live.thread(f.id)).summary.waiting).toEqual([]);
  expect(events.findLast(isApproval)).toMatchObject({
    item: { state: "cancelled", cancellation: "发起审批的运行已结束，请求已撤回" },
  });
  expect(await live.record(f.id, approval.item)).toMatchObject({ status: "waiting" });
  expect(await live.record(f.id, approval.item)).not.toHaveProperty("data.resolution");

  for (const source of [live, new RecordProjection(disk), await CachedDataSource.open(disk)]) {
    const page = await source.timeline(f.id, 1);
    expect(page[0]?.item).toMatchObject({ id: approval.item, state: "cancelled" });
    expect((await source.around(f.id, approval.item, 0))?.item.item).toMatchObject({ state: "cancelled" });
  }

  // A provider's own invocation and a request with a missing or earlier
  // execution end have no evidence that their approval was withdrawn.
  await apply({ ...approval, item: "itm_native_lookalike", native: { provider: "codex", item: "tool_fixture" } });
  await apply({ ...approval, item: "itm_missing_parent", run: "run_missing" });
  await apply({ ...approval, item: "itm_earlier_parent" });
  const page = await live.timeline(f.id, 30);
  for (const id of ["itm_native_lookalike", "itm_missing_parent", "itm_earlier_parent"]) {
    expect(page.find(row => row.item.id === id)?.item).toMatchObject({ state: "pending" });
  }
  unsubscribe();
});

test.each(["only-ended", "with-question", "with-live-approval"] as const)(
  "cold sidebar repairs an old Bosun approval index without opening the thread (%s)", async variant => {
    const f = fixture();
    const disk = new Store();
    const writer = new RecordProjection(disk);
    const parent = "run_legacy_badge";
    const start = { ...body(parent, "run", "running", {}), run: parent };
    const approval = { ...body("itm_legacy_badge", "approval_request", "waiting", {
      type: "tool", tool: "spawn_task", native: null, request: "apr_legacy_badge", bind: "fixture",
      choices: ["approve_once", "decline"], scope: ["once"],
      action: { server: "bosun", name: "spawn_task", input: { text: "Read fixture" } },
    }), run: parent };
    const waiting = variant === "only-ended" ? [] : variant === "with-question" ? ["question"] : ["approval"];
    const oldWaiting = variant === "with-question" ? ["approval", "question"] : ["approval"];
    const cold = new RecordProjection(disk);
    const write = (row: RecordBody) => writer.applyRecord(f.rec(row).envelope, f.context);

    await writer.applyHistory([f.header, start, approval].map(row => f.rec(row).envelope), f.context);
    expect(await cold.threads()).toMatchObject([{ id: f.id, waiting: ["approval"] }]);
    expect(cold.status().waiting).toHaveLength(1);

    // Old transport acknowledged completion but did not finish the daemon
    // approval. Fill beyond one page so neither piece can be inferred from
    // only the latest visible conversation entries.
    const terminal = f.rec({ ...start, status: "completed" }).envelope;
    await writer.applyRecord(terminal, f.context);
    if (variant === "with-question") await write(body("q_still_open", "question", "waiting", {}));
    if (variant === "with-live-approval") {
      await write(body("itm_live_approval", "approval_request", "waiting", { type: "command" }));
    }
    const after = Array.from({ length: 205 }, (_, index) =>
      f.rec(body(`msg_badge_${index}`, "user_message", "completed", { text: String(index) })).envelope);
    await writer.applyHistory(after, f.context);

    const header = disk.headers.get(f.id)!;
    header.unread = 4;
    const old = (header.header as { cachedIndex: { delegationApprovalView?: number; badge: string; status: {
      badge: string; waiting: string[];
    } } }).cachedIndex;
    delete old.delegationApprovalView;
    old.badge = old.status.badge = "waiting_approval";
    old.status.waiting = oldWaiting;
    // A reconnect whose signed head is already in the cache has no new
    // records with which to refresh the old header.
    const restarted = new RecordProjection(disk);
    expect(await restarted.cursor(f.id)).toMatchObject({ epoch: 0, seq: after.at(-1)!.seq });
    const before = disk.writes;
    const reads = disk.timelineReads;

    const rows = await restarted.threads();
    const expectedBadge = waiting.length ? "waiting_approval" : null;
    expect(rows).toMatchObject([{ id: f.id, badge: expectedBadge, waiting, unread: 4 }]);
    expect(attention(rows, () => "Mini")).toHaveLength(waiting.length);
    const [status] = restarted.status().waiting;
    if (waiting.length) expect(status).toMatchObject({ threadId: f.id, waitingFor: waiting[0] });
    else expect(status).toBeUndefined();
    expect(await cold.threads()).toMatchObject([{ id: f.id, badge: expectedBadge, waiting }]);
    expect(cold.status().waiting).toHaveLength(waiting.length);
    expect(await (await CachedDataSource.open(disk)).threads()).toMatchObject([
      { id: f.id, badge: expectedBadge, waiting, unread: 4 },
    ]);
    expect(disk.timelineReads - reads).toBeGreaterThanOrEqual(2);
    expect(disk.writes).toBe(before);
    expect(disk.records.get(`${f.id}/${approval.item}`)?.item.status).toBe("waiting");
  },
);
