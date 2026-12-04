// Store-level rules of archive and delete: a queued edit is pending until the relay returns it, is sent once, failures
// are words, an archived thread that waits stays in 等你处理, and a deleted thread leaves the list. Fake source, no UI:
//   nsh test StoreArchive.test.ts
import { expect, test } from "nsh/test";
import { ProtocolError } from "@bosun/protocol";
import { FakeDataSource } from "./testing/fixtures/fake";
import type { ThreadDeleteOutcome } from "./src/data/thread-actions";
import type { ComposerDraftStorage } from "./src/data/source";
import type { DataEvent } from "./src/data/types";
import { createStore } from "./src/store";

class Source extends FakeDataSource {
  notify: ((event: DataEvent) => void) | undefined;
  /** Machines that advertise `threadDeletion: true` in their signed inventory; the fixture's t-sign runs on mac-mini. */
  advertising = new Set(["mac-mini", "dev-vm"]);
  override async machines() {
    return (await super.machines()).map((machine) => this.advertising.has(machine.id) ? { ...machine, threadDeletion: true as const } : machine);
  }
  override subscribe(listener: (event: DataEvent) => void): () => void {
    this.notify = listener;
    return super.subscribe(listener);
  }
}

const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const make = async (ports: {
  archive?: (thread: string, archived: boolean) => Promise<void>;
  remove?: (thread: string) => Promise<ThreadDeleteOutcome>;
  composerDraftStorage?: ComposerDraftStorage;
}) => {
  const fake = new Source({ connectDelayMs: 0 });
  const source = Object.assign(fake, {
    ...(ports.archive ? { setThreadArchived: ports.archive } : {}),
    ...(ports.remove ? { deleteThread: ports.remove } : {}),
    ...(ports.composerDraftStorage && { composerDraftStorage: ports.composerDraftStorage }),
  });
  const store = createStore(source);
  await store.load();
  return { fake, store };
};

test("a queued archive is pending until the relay returns it, goes out once, and is idempotent afterwards", async () => {
  const sent: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { fake, store } = await make({ archive: async (thread, archived) => { sent.push(`${thread} ${archived}`); await gate; } });
  try {
    expect(store.canArchive()).toBe(true);
    const first = store.setArchived("t-sign", true);
    // While the edit is being signed a second press is ignored.
    expect(await store.setArchived("t-sign", true)).toBe(false);
    release();
    expect(await first).toBe(true);
    expect(sent).toEqual(["t-sign true"]);
    // Queued, not applied: the thread still shows its old state and says it waits.
    expect(store.threads().find((t) => t.id === "t-sign")?.archived).toBeFalsy();
    expect(store.archiveWaitingFor("t-sign")).toBe(true);
    expect(await store.setArchived("t-sign", true)).toBe(false);
    expect(sent).toHaveLength(1);
    // The relay returns the verified edit.
    fake.notify?.({ type: "thread-meta", threadId: "t-sign", metadata: { archived: true } });
    expect(store.archiveWaitingFor("t-sign")).toBeUndefined();
    expect(store.archivedThreads().map((t) => t.id)).toContain("t-sign");
    expect(store.projects().some((group) => group.threads.some((t) => t.id === "t-sign"))).toBe(false);
    // Asking for the value it already has sends nothing; the opposite edit goes.
    expect(await store.setArchived("t-sign", true)).toBe(false);
    expect(await store.setArchived("t-sign", false)).toBe(true);
    expect(sent).toEqual(["t-sign true", "t-sign false"]);
  } finally {
    store.dispose();
  }
});

test("a refused edit is a message in words and leaves nothing pending", async () => {
  const { store } = await make({ archive: async () => { throw new ProtocolError("backpressure", "outbox full thr_secret"); } });
  try {
    expect(await store.setArchived("t-sign", true)).toBe(false);
    expect(store.threadFailure().get("t-sign")).toBe("待同步的修改太多，稍后重试。");
    expect(store.archiveWaitingFor("t-sign")).toBeUndefined();
    expect(store.threadBusy().has("t-sign")).toBe(false);
    store.clearThreadFailure("t-sign");
    expect(store.threadFailure().has("t-sign")).toBe(false);
  } finally {
    store.dispose();
  }
});

test("an edit the relay reports as unconfirmed stops waiting and says so", async () => {
  const { fake, store } = await make({ archive: async () => {} });
  try {
    expect(await store.setArchived("t-sign", true)).toBe(true);
    expect(store.archiveWaitingFor("t-sign")).toBe(true);
    fake.notify?.({ type: "metadata-outcome-unknown", threadId: "t-sign", digest: "digest" });
    expect(store.archiveWaitingFor("t-sign")).toBeUndefined();
    expect(store.threadFailure().get("t-sign")).toBe("不确定修改有没有送达，请再试一次。");
    // An echo that arrives later clears the message.
    expect(await store.setArchived("t-sign", true)).toBe(true);
    fake.notify?.({ type: "thread-meta", threadId: "t-sign", metadata: { archived: true } });
    expect(store.threadFailure().has("t-sign")).toBe(false);
  } finally {
    store.dispose();
  }
});

test("an archived thread that waits for the person stays in 等你处理, and archiving a parent does not hide the requests", async () => {
  const { fake, store } = await make({ archive: async () => {} });
  try {
    const before = store.waiting().map((entry) => entry.key);
    expect(before).toContain("t-sign");
    fake.notify?.({ type: "thread-meta", threadId: "t-sign", metadata: { archived: true } });
    expect(store.projects().some((group) => group.threads.some((t) => t.id === "t-sign"))).toBe(false);
    expect(store.waiting().map((entry) => entry.key)).toEqual(before);
  } finally {
    store.dispose();
  }
});

test("without the commands there is nothing to offer", async () => {
  const { store } = await make({});
  try {
    expect(store.canArchive()).toBe(false);
    expect(store.canDelete("t-sign")).toBe(false);
    expect(await store.setArchived("t-sign", true)).toBe(false);
    store.requestThreadDelete("t-sign");
    expect(store.threadDeleteRequest()).toBeNull();
    expect(await store.deleteThread("t-sign")).toEqual({ kind: "failed" });
  } finally {
    store.dispose();
  }
});

test("a delete request names the thread; only a deleted thread leaves the list (an uncertain answer keeps it), and the open one is closed", async () => {
  const answers: ThreadDeleteOutcome[] = [{ kind: "busy" }, { kind: "unknown" }, { kind: "deleted" }];
  const asked: string[] = [];
  const { store } = await make({ remove: async (thread) => { asked.push(thread); return answers.shift()!; } });
  try {
    await store.select("t-sign");
    store.requestThreadDelete("t-sign");
    expect(store.threadDeleteRequest()).toEqual({ id: "t-sign", name: "签名测试补全", imported: false, scratch: false, scratchManaged: false });
    expect(await store.deleteThread("t-sign")).toEqual({ kind: "busy" });
    expect(await store.deleteThread("t-sign")).toEqual({ kind: "unknown" });
    expect(store.threads().some((t) => t.id === "t-sign")).toBe(true);
    expect(store.selectedId()).toBe("t-sign");
    expect(await store.deleteThread("t-sign")).toEqual({ kind: "deleted" });
    expect(asked).toEqual(["t-sign", "t-sign", "t-sign"]);
    expect(store.threads().some((t) => t.id === "t-sign")).toBe(false);
    expect(store.selectedId()).toBeNull();
    expect(store.view()).toBe("new");
  } finally {
    store.dispose();
  }
});

test("a delete that fails to send is reported as not sent, and two at once do not both go", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const asked: string[] = [];
  const { store } = await make({ remove: async (thread) => { asked.push(thread); await gate; throw new Error("bad /tmp/x"); } });
  try {
    const first = store.deleteThread("t-sign");
    await until(() => asked.length === 1);
    expect(await store.deleteThread("t-sign")).toEqual({ kind: "busy" });
    release();
    expect(await first).toEqual({ kind: "not_sent" });
    expect(asked).toEqual(["t-sign"]);
    expect(store.threads().some((t) => t.id === "t-sign")).toBe(true);
  } finally {
    store.dispose();
  }
});

test("deletion is offered per thread: only where the writer machine advertises threadDeletion and the service allows it", async () => {
  const { fake, store } = await make({ remove: async () => ({ kind: "deleted" }) });
  try {
    expect(store.canDelete("t-sign")).toBe(true);
    expect(store.canDelete("missing")).toBe(false);
    // The writer's next signed inventory withdraws the capability: the entry goes and a request opens nothing.
    fake.advertising.clear();
    fake.notify?.({ type: "machines", machines: await fake.machines() });
    expect(store.canDelete("t-sign")).toBe(false);
    store.requestThreadDelete("t-sign");
    expect(store.threadDeleteRequest()).toBeNull();
  } finally {
    store.dispose();
  }
  const service = await make({ remove: async () => ({ kind: "deleted" }) });
  try {
    Object.assign(service.fake, { accountThreadDeletion: () => false });
    expect(service.store.canDelete("t-sign")).toBe(false);
  } finally {
    service.store.dispose();
  }
});

test("a bare unknown_thread from a port is a failure, and the thread stays", async () => {
  const { store } = await make({ remove: async () => ({ kind: "unknown_thread" } as never) });
  try {
    expect(await store.deleteThread("t-sign")).toEqual({ kind: "failed" });
    expect(store.threads().some((t) => t.id === "t-sign")).toBe(true);
  } finally {
    store.dispose();
  }
});

test("a verified tombstone drops the thread, its open view and pending work, and it is never recreated", async () => {
  const { fake, store } = await make({ remove: async () => ({ kind: "deleted" }) });
  try {
    await store.select("t-sign");
    expect(store.selectedId()).toBe("t-sign");
    fake.notify?.({ type: "thread-deleted", threadId: "t-sign" });
    expect(store.threads().some((t) => t.id === "t-sign")).toBe(false);
    expect(store.selectedId()).toBeNull();
    expect(store.view()).toBe("new");
    // Late events and replayed ciphertext for the id are ignored: no summary, no item, no metadata brings it back.
    const summary = (await fake.threads()).find((t) => t.id === "t-sign")!;
    fake.notify?.({ type: "thread", summary, seq: 999 });
    fake.notify?.({ type: "thread-meta", threadId: "t-sign", metadata: { archived: true } });
    expect(store.threads().some((t) => t.id === "t-sign")).toBe(false);
    expect(store.archivedThreads().some((t) => t.id === "t-sign")).toBe(false);
    expect(store.canDelete("t-sign")).toBe(false);
    // A stale link or history entry cannot open the retired thread either.
    await store.select("t-sign");
    expect(store.selectedId()).toBeNull();
  } finally {
    store.dispose();
  }
});

test("a verified tombstone clears the shared composer and prevents delayed reads or send refusals from restoring it", async () => {
  let finishRead!: (text: string) => void;
  const read = new Promise<string>(resolve => { finishRead = resolve; });
  const writes: string[] = [];
  const { fake, store } = await make({ composerDraftStorage: {
    read: () => read,
    async write(_thread, text) { writes.push(text); },
  } });
  try {
    await store.select("t-sign");
    const manager = store.composerDrafts!;
    const draft = manager.get("t-sign")!;
    const editor = {};
    await draft.set("Synthetic unsent text", editor);
    const pending = draft.take(editor);

    fake.notify?.({ type: "thread-deleted", threadId: "t-sign" });
    finishRead("Synthetic text from a late storage read");
    await pending.rejected();
    await draft.set("Synthetic edit from a stale editor", editor);
    manager.open("t-sign");
    expect(manager.get("t-sign")).toBeUndefined();
    expect(draft.state().text).toBe("");
    expect(writes).toEqual(["Synthetic unsent text"]);
  } finally {
    finishRead("");
    store.dispose();
  }
});
