import { expect, test } from "nsh/test";
import { ProtocolError } from "@bosun/protocol";
import type { CommandActions, NewThread, ProjectThreadResult } from "./src/commands/types";
import { FakeDataSource } from "./testing/fixtures/fake";
import type { DataEvent, Location, PendingAttachment, ThreadSnapshot, TimelineRecord } from "./src/data/types";
import { createStore } from "./src/store";

const location: Location = { machineId: "mini", runtime: "Claude Code", project: "Fixture project",
  path: "/fixture/project", branch: "main", model: "Fixture model", mode: "需审批" };
const input: NewThread = { machineId: "mini", projectId: "prj_fixture", runtime: "claude" };
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 20));

class FirstMessageSource extends FakeDataSource {
  notify?: (event: DataEvent) => void;
  snapshots = new Map<string, ThreadSnapshot>();
  records = new Map<string, TimelineRecord[]>();
  reads: string[] = [];
  sends = 0;
  submissions: { input: NewThread; text: string; queued: () => void;
    prepared?: (identity: { thread: string; item: string }) => void;
    attachments?: readonly { id: string; name: string; mime: string }[];
    resolve: (result: ProjectThreadResult) => void; reject: (error: Error) => void }[] = [];
  commandActions: CommandActions = {
    createThread: async () => { throw new Error("unexpected create"); },
    promoteQueued: async () => {}, retryQueued: async () => {}, answer: async () => {},
    provideSecret: async () => {}, declineSecret: async () => {}, deleteSecret: async () => {},
    startProjectThread: (input: NewThread, text: string, queued: () => void,
      prepared?: (identity: { thread: string; item: string }) => void,
      attachments?: readonly { id: string; name: string; mime: string }[]) =>
      new Promise<ProjectThreadResult>((resolve, reject) => this.submissions.push({ input, text, queued, prepared, attachments, resolve, reject })),
  };
  override connection() { return "connected" as const; }
  override subscribe(listener: (event: DataEvent) => void) {
    this.notify = listener;
    return super.subscribe(listener);
  }
  override async thread(id: string) {
    this.reads.push(id);
    return this.snapshots.get(id) ?? super.thread(id);
  }
  override async timeline(id: string, count: number) {
    return this.records.get(id)?.slice().reverse() ?? super.timeline(id, count);
  }
  override async sendMessage() { this.sends++; }
  publish(thread: string, text?: string, item = "first-user") {
    const summary = { id: thread, title: "Verified thread", location, updatedAt: 1, badge: null,
      messageCount: text ? 1 : 0, waiting: [], subtasks: [] } as const;
    const snapshot: ThreadSnapshot = { summary: { ...summary, waiting: [], subtasks: [] }, run: null, queued: [], details: null, seq: 2 };
    this.snapshots.set(thread, snapshot);
    this.records.set(thread, text ? [{ threadId: thread, item: { id: item, kind: "user", md: text },
      position: { epoch: 0, seq: 2 }, seq: 2 }] : []);
    this.notify?.({ type: "thread", summary: snapshot.summary, seq: 2 });
  }
}

async function fixture() {
  const source = new FirstMessageSource({ connectDelayMs: 0 });
  const store = createStore(source);
  await store.load();
  store.view.set("new");
  return { source, store };
}

test("worktree preparation precedes thinking, including after local id binding", async () => {
  const { source, store } = await fixture();
  try {
    const sent = store.startProjectThread({ ...input, projectId: "prj_fixture", workspace: "worktree" }, "First task", location);
    const submission = source.submissions[0]!;
    expect(store.preparingWorktree()).toBe(true);
    submission.prepared?.({ thread: "canonical", item: "first-user" });
    submission.queued();
    expect(store.displayItems()).toMatchObject([{ kind: "user", md: "First task", meta: "正在准备新工作树…" }]);
    source.publish("canonical", "First task");
    submission.resolve({ thread: "canonical", message: "accepted" });
    await sent;
    expect(store.preparingWorktree()).toBe(false);
    expect(store.items()).toMatchObject([{ id: "first-user", kind: "user", md: "First task" }]);
  } finally { store.dispose(); }
});

test("first send synchronously opens a pending conversation, with no transport queue notice or fabricated acceptance", async () => {
  const { source, store } = await fixture();
  try {
    const sent = store.startProjectThread(input, "First task", location);
    const localId = store.selectedId()!;
    expect(store.view()).toBe("thread");
    expect(store.loadedId()).toBe(localId);
    expect(store.summary()?.location).toEqual(location);
    expect(store.items()).toMatchObject([{ kind: "user", md: "First task", deliveryStatus: "sending" }]);
    const pending = store.items()[0]!;
    expect(pending.kind === "user" ? pending.meta : undefined).toBeUndefined();
    expect(store.displayItems().at(-1)).toEqual({ kind: "working", id: "working" });
    expect(store.settled()).toBe(false);
    expect(store.generating()).toBe(false);
    expect(store.queued()).toEqual([]);
    expect(source.reads.includes(localId)).toBe(false);
    source.submissions[0]!.queued();
    expect(store.firstMessage()?.status).toBe("creating");
    expect(store.heldNotice()).toBeNull();
    await store.submit("Do not send to a temporary session");
    expect(source.sends).toBe(0);
    source.publish("canonical", "First task");
    source.submissions[0]!.resolve({ thread: "canonical", message: "accepted" });
    await sent;
    expect(store.selectedId()).toBe("canonical");
    expect(store.loadedId()).toBe("canonical");
    expect(store.firstMessage()).toBeNull();
    expect(store.items()).toMatchObject([{ id: "first-user", kind: "user", md: "First task" }]);
    expect(store.threads().filter(thread => thread.id === localId)).toEqual([]);
    expect(store.settled()).toBe(true);
    await store.select(localId);
    expect(store.selectedId()).toBe("canonical");
  } finally { store.dispose(); }
});

test("prepared identity reconciles the exact verified user item and streams before the final result", async () => {
  const { source, store } = await fixture();
  const originalFrame = globalThis.requestAnimationFrame;
  let frame: ((time: number) => void) | undefined;
  globalThis.requestAnimationFrame = callback => { frame = callback; return 1; };
  try {
    const sent = store.startProjectThread(input, "Identical text", location);
    source.submissions[0]!.prepared?.({ thread: "early", item: "expected-user" });
    expect(store.selectedId()).toBe("early");
    source.publish("early", "Identical text", "unrelated-user");
    await tick();
    expect(store.firstMessage()?.status).toBe("creating");
    expect(store.items()).toHaveLength(2);
    const record: TimelineRecord = { threadId: "early", item: { kind: "user", id: "expected-user", md: "Identical text" },
      position: { epoch: 0, seq: 3 }, seq: 3 };
    source.notify?.({ type: "item", ...record, tentative: true });
    expect(store.firstMessage()?.status).toBe("creating");
    source.records.get("early")!.push(record);
    source.snapshots.get("early")!.seq = 5;
    source.snapshots.get("early")!.run = "assistant";
    source.notify?.({ type: "item", ...record, seq: 4 });
    expect(store.firstMessage()).toBeNull();
    expect(store.items().filter(item => item.id === "expected-user")).toHaveLength(1);
    const assistant: TimelineRecord = { threadId: "early", item: { kind: "assistant", id: "assistant", md: "Hello", streaming: true },
      position: { epoch: 0, seq: 5 }, seq: 5 };
    source.records.get("early")!.push(assistant);
    source.notify?.({ type: "item", ...assistant });
    source.notify?.({ type: "turn", threadId: "early", run: "assistant", seq: 5 });
    source.notify?.({ type: "delta", threadId: "early", itemId: "assistant", text: " world" });
    frame?.(Date.now());
    expect(store.live()?.md).toBe("Hello world");
    source.submissions[0]!.resolve({ thread: "early", message: "accepted" });
    await sent;
    expect(store.firstMessage()).toBeNull();
  } finally { globalThis.requestAnimationFrame = originalFrame; store.dispose(); }
});

test("failure retains the first prompt and refreshing never creates or sends a duplicate", async () => {
  const { source, store } = await fixture();
  try {
    const sent = store.startProjectThread(input, "Keep this task", location).catch(() => null);
    const id = store.selectedId();
    source.submissions[0]!.reject(new Error("creation timeout"));
    await sent;
    expect(store.selectedId()).toBe(id);
    expect(store.firstMessage()).toMatchObject({ status: "failed", text: "Keep this task" });
    expect(store.items()).toMatchObject([{ kind: "user", md: "Keep this task" }]);
    // The prompt is back in the composer of the thread page.
    expect(store.view()).toBe("thread");
    expect(store.draft()).toBe("Keep this task");
    await store.refreshFirstMessage();
    expect(source.submissions).toHaveLength(1);
    expect(source.sends).toBe(0);
    expect(store.settled()).toBe(false);
  } finally { store.dispose(); }
});

test("Send on a failed first message starts it again as a new thread, never into the failed one", async () => {
  const { source, store } = await fixture();
  try {
    const sent = store.startProjectThread(input, "Retry this task", location).catch(() => null);
    const failedId = store.selectedId();
    source.submissions[0]!.reject(new Error("creation timeout"));
    await sent;
    store.draft.set("Retry this task, edited");
    const retry = store.submit(store.draft());
    await Promise.resolve();
    expect(source.sends).toBe(0);
    expect(source.submissions).toHaveLength(2);
    expect(source.submissions[1]).toMatchObject({ input, text: "Retry this task, edited" });
    expect(store.draft()).toBe("");
    expect(store.selectedId()).not.toBe(failedId);
    expect(store.firstMessage()).toMatchObject({ status: "creating", text: "Retry this task, edited" });
    expect(store.items()).toMatchObject([{ kind: "user", md: "Retry this task, edited", deliveryStatus: "sending" }]);
    const pending = store.items()[0]!;
    expect(pending.kind === "user" ? pending.meta : undefined).toBeUndefined();
    expect(store.displayItems().at(-1)).toEqual({ kind: "working", id: "working" });
    expect(store.threads().filter(thread => thread.id === failedId)).toEqual([]);
    source.submissions[1]!.reject(new Error("creation timeout"));
    await retry.catch(() => null);
  } finally { store.dispose(); }
});

test("a failure after the thread page was left puts the prompt back into that thread's saved draft", async () => {
  const { source, store } = await fixture();
  try {
    const sent = store.startProjectThread(input, "Saved task", location).catch(() => null);
    const localId = store.selectedId()!;
    store.view.set("new");
    await store.select("t-sync");
    source.submissions[0]!.reject(new Error("creation timeout"));
    await sent;
    expect(store.draft()).toBe("");
    await store.select(localId);
    expect(store.draft()).toBe("Saved task");
  } finally { store.dispose(); }
});

test("unconfirmed delivery preserves identity and text until verified history arrives", async () => {
  const { source, store } = await fixture();
  try {
    const sent = store.startProjectThread(input, "Keep unconfirmed task", location);
    source.publish("uncertain");
    source.submissions[0]!.resolve({ thread: "uncertain", message: "unconfirmed" });
    await sent;
    expect(store.firstMessage()).toMatchObject({ status: "unconfirmed", threadId: "uncertain", text: "Keep unconfirmed task" });
    expect(store.settled()).toBe(false);
    source.publish("uncertain", "Keep unconfirmed task");
    await store.refreshFirstMessage();
    expect(store.firstMessage()).toBeNull();
    expect(store.items()).toHaveLength(1);
    expect(source.submissions).toHaveLength(1);
  } finally { store.dispose(); }
});

test("out-of-order submissions do not steal focus and back navigation uses canonical identities", async () => {
  const { source, store } = await fixture();
  try {
    const first = store.startProjectThread(input, "Task one", location);
    const firstLocalId = store.selectedId()!;
    source.submissions[0]!.prepared?.({ thread: "first", item: "first-user" });
    store.draft.set("A follow-up draft");
    store.view.set("new");
    const second = store.startProjectThread(input, "Task two", location);
    const secondLocalId = store.selectedId()!;
    source.publish("first", "Task one");
    source.submissions[0]!.resolve({ thread: "first", message: "accepted" });
    await first;
    expect(store.selectedId()).toBe(secondLocalId);
    expect(store.items()).toMatchObject([{ md: "Task two" }]);
    store.view.set("new");
    source.publish("second", "Task two");
    source.submissions[1]!.resolve({ thread: "second", message: "accepted" });
    await second;
    expect(store.view()).toBe("new");
    store.back();
    await tick();
    expect(store.selectedId()).toBe("first");
    expect(store.draft()).toBe("A follow-up draft");
    store.forward();
    await tick();
    expect(store.selectedId()).toBe("second");
    expect(store.items()).toHaveLength(1);
    expect(source.reads.includes(firstLocalId)).toBe(false);
    expect(source.reads.includes(secondLocalId)).toBe(false);
  } finally { store.dispose(); }
});

test("disposing a store drops pending text and ignores late completion", async () => {
  const { source, store } = await fixture();
  const sent = store.startProjectThread(input, "Ephemeral text", location);
  const selected = store.selectedId();
  store.dispose();
  source.submissions[0]!.resolve({ thread: "after-dispose", message: "accepted" });
  await sent;
  expect(store.firstMessage()).toBeNull();
  expect(store.items()).toEqual([]);
  expect(store.selectedId()).toBe(selected);
  expect(source.reads.includes("after-dispose")).toBe(false);
});

const readyAttachment = (id: string, name: string): PendingAttachment => ({
  id,
  name,
  kind: "file",
  status: "encrypted",
  bytes: 12,
  mime: "text/plain",
  committed: { size: 12, blob: `blob_${id}`, fileKey: `key_${id}` },
});

test("R5-H1: row-level retry of failed FirstMessage uses its own pendingAttachments, preserves unrelated composer draft/attachments, and surfaces errors", async () => {
  const { source, store } = await fixture();
  const attA = readyAttachment("att_a", "original.txt");
  const attB = readyAttachment("att_b", "unrelated.txt");
  try {
    const sent = store.startProjectThread(input, "Original first task", location, [attA]).catch(() => null);
    const localId = store.selectedId()!;
    source.submissions[0]!.reject(new Error("creation timeout"));
    await sent;
    expect(store.firstMessage()?.status).toBe("failed");
    const failedItemId = `${localId}:message`;
    expect(store.canRetryMessage(failedItemId)).toBe(true);

    // User replaces composer draft and attaches an unrelated file
    store.draft.set("Unrelated composer text");
    store.attachments.set([attB]);

    // Row-level retry must send Original first task + attA (NOT attB) and keep unrelated draft/attachments!
    const retry1 = store.retryFailedMessage(failedItemId);
    await Promise.resolve();
    expect(source.submissions).toHaveLength(2);
    expect(source.submissions[1]!.text).toBe("Original first task");
    expect(source.submissions[1]!.attachments?.map((a) => a.id)).toEqual(["att_a"]);
    expect(store.draft()).toBe("Unrelated composer text");
    expect(store.attachments().map((a) => a.id)).toEqual(["att_b"]);

    // If startProjectThread rejects, retryFailedMessage must return false (not swallow error as true)
    source.submissions[1]!.reject(new Error("still unavailable"));
    expect(await retry1).toBe(false);
    expect(store.draft()).toBe("Unrelated composer text");
    expect(store.attachments().map((a) => a.id)).toEqual(["att_b"]);
  } finally { store.dispose(); }
});

test("R5-H1: unready attachments reject cleanly BEFORE deleting failed FirstMessage or mutating composer state", async () => {
  const { source, store } = await fixture();
  const attA = readyAttachment("att_a", "original.txt");
  const unready: PendingAttachment = {
    id: "att_uploading",
    name: "still-uploading.txt",
    kind: "file",
    status: "uploading",
    bytes: 12,
    mime: "text/plain",
  };
  try {
    const sent = store.startProjectThread(input, "Task with upload", location, [attA]).catch(() => null);
    const localId = store.selectedId()!;
    source.submissions[0]!.reject(new Error("creation timeout"));
    await sent;
    expect(store.firstMessage()?.localId).toBe(localId);

    // Replace composer attachments with an unready uploading attachment and submit from composer
    store.attachments.set([unready]);
    await expect(store.submit("Task with upload")).rejects.toThrow(ProtocolError);
    // Failed FirstMessage entry and composer state must remain intact (NOT deleted or cleared!)
    expect(store.firstMessage()?.localId).toBe(localId);
    expect(store.firstMessage()?.status).toBe("failed");
    expect(store.draft()).toBe("Task with upload");
    expect(store.attachments().map((a) => a.id)).toEqual(["att_uploading"]);
    expect(store.heldNotice()).toBe("附件尚未加密上传完成，消息没有发送");
  } finally { store.dispose(); }
});

test("R3-M3: removing a restored attachment clears failed FirstMessage pendingAttachments so composer retry never silently re-attaches it", async () => {
  const { source, store } = await fixture();
  const attA = readyAttachment("att_a", "secret.txt");
  try {
    const sent = store.startProjectThread(input, "Task with attachment", location, [attA]).catch(() => null);
    source.submissions[0]!.reject(new Error("creation timeout"));
    await sent;
    expect(store.attachments().map((a) => a.id)).toEqual(["att_a"]);
    expect(store.firstMessage()?.pendingAttachments?.map((a) => a.id)).toEqual(["att_a"]);

    // User explicitly deletes the restored attachment from composer
    store.removeAttachment("att_a");
    expect(store.attachments()).toEqual([]);
    expect(store.firstMessage()?.pendingAttachments).toBeUndefined();

    // Composer-triggered retry must send text WITHOUT silently re-attaching deleted att_a
    const retry = store.submit("Task without attachment");
    await Promise.resolve();
    expect(source.submissions).toHaveLength(2);
    expect(source.submissions[1]!.text).toBe("Task without attachment");
    expect(source.submissions[1]!.attachments).toBeUndefined();
    source.submissions[1]!.resolve({ thread: "thr_ok", message: "accepted" });
    await retry;
  } finally { store.dispose(); }
});
