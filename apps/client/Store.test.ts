// Store-level tests: message routing and per-thread drafts, on the fake source without the UI.
//   nsh test Store.test.ts
import { expect, test } from "nsh/test";
import { resultCommandId, userMessageItemId, type CommandEnvelope, type MetaDraft, type PortBody } from "@bosun/protocol";
import { buildCommand, DeviceList, deviceSigner, openCommand, revokeEntry } from "@bosun/identity";
import { account, ACTIVE, fixtureEntries, mini, phone } from "../../packages/identity/src/fixture";
import { CommandClient, CommandNotSubmittedError, CommandOutcomeError } from "./src/commands/client";
import { StaleRunError } from "./src/data/source";
import { SignedCommandDataSource } from "./src/commands/data-source";
import { FakeDataSource } from "./testing/fixtures/fake";
import { memoryChatSettings } from "./src/data/chatSettings";
import { ComposerDraftJournal, type MessagePrepared } from "./src/data/composer-draft-journal";
import { LiveDevelopmentPorts } from "./src/data/live-development-ports";
import type { DevelopmentPorts, DevelopmentPortTarget, VerifiedServerSnapshot } from "./src/data/server-discovery";
import { referenceImageUri } from "./src/data/referenceImage";
import type { DataEvent, PendingAttachment, SubtaskItem } from "./src/data/types";
import type { NativeResume } from "./src/data/t3";
import { defaultDelivery, offeredDeliveries } from "./src/data/secrets";
import { Ledger } from "./src/data/ledger";
import { childrenOf } from "./src/data/children";
import { createStore, projectGroups, regresses, UnconfirmedComposerSend, withRegisteredProjects, type Store } from "./src/store";
import { createIsolatedLocalModeStore } from "./src/enrollment/local-session";
import { summarize } from "./src/data/record-view";

const until = async (cond: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
};

const start = async (thread = "t-sync"): Promise<Store> => {
  const store = createStore(new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400 }));
  await store.load();
  await store.select(thread);
  return store;
};

const subtask = (s: Store, id: string) => s.items().find((i): i is SubtaskItem => i.kind === "subtask" && i.id === id)!;
const userTexts = (s: Store) => s.items().flatMap((i) => (i.kind === "user" ? [i.md] : []));
const target = { subtaskId: "sync-st1", label: "回复子任务 · dev-vm · Codex", runtime: "Codex" };
const quote = { id: "sync-st1", label: "sign.py L90–92" };

test("server discovery follows the main thread without a mounted panel", async () => {
  type Watch = { target: DevelopmentPortTarget; publish: Parameters<DevelopmentPorts["watch"]>[1] };
  const watches: Watch[] = [];
  class PortSource extends FakeDataSource {
    readonly developmentPorts: DevelopmentPorts = {
      watch: (target, publish) => {
        const watch = { target, publish };
        watches.push(watch);
        return () => { watches.splice(watches.indexOf(watch), 1); };
      },
      preview: async () => "",
      stop: async () => {},
    };
  }

  const source = new PortSource({ connectDelayMs: 0 });
  const store = createStore(source);
  const right = createStore(source, undefined, store);
  const waitForWatch = async (thread: string) => {
    try { await until(() => watches[0]?.target.threadId === thread); }
    catch {
      throw new Error(`No watch for ${thread} with selection ${JSON.stringify(store.serverTarget())} and connection ${store.connection()}`);
    }
  };
  try {
    await store.load();
    await store.select("t-sync");
    await waitForWatch("t-sync");
    const selected = watches[0]!;
    expect(store.serverTarget()).toEqual({ threadId: "t-sync", machineId: "dev-vm" });

    const now = Date.now();
    const listener = { listener: "fixture-offer", port: 5173, expiresAt: now + 1_000 };
    const snapshot: VerifiedServerSnapshot = { ...selected.target, expiresAt: now + 5_000, listeners: [listener] };
    selected.publish(snapshot);
    expect(store.serverSnapshot()).toEqual(snapshot);
    expect(store.serverDiscovery(now)).toEqual({ state: "discovered", listeners: [listener] });
    expect(store.serverDiscovery(listener.expiresAt)).toEqual({ state: "stale" });

    await right.select("t-pay");
    expect(watches).toEqual([selected]);
    selected.publish({ ...snapshot, listeners: [] });
    expect(store.serverDiscovery(now)).toEqual({ state: "empty" });

    await store.select("t-pay");
    await waitForWatch("t-pay");
    expect(watches).toHaveLength(1);
    expect(store.serverSnapshot()).toBeUndefined();
    expect(store.serverTarget()).toEqual({ threadId: "t-pay", machineId: "mac-mini" });

    source.setConnection("offline");
    await until(() => !watches.length);
    expect(store.serverDiscovery(now)).toEqual({ state: "offline" });
    source.setConnection("connected");
    await waitForWatch("t-pay");
    expect(store.serverDiscovery(now)).toEqual({ state: "unavailable" });
  } finally {
    right.dispose();
    store.dispose();
  }
  expect(watches).toHaveLength(0);
});

test("server discovery shares a live selection between subscribers", async () => {
  const target = { threadId: "t-sync", machineId: "dev-vm" };
  const sent: string[] = [];
  let writerReady = true;
  const ports = new LiveDevelopmentPorts({
    current: () => writerReady,
    send: (_target, id) => { sent.push(id); return true; },
    open: async (packet) => ({ sender: target.machineId, body: (packet as { body: PortBody }).body }),
  });
  const main: (VerifiedServerSnapshot | undefined)[] = [];
  const panel: (VerifiedServerSnapshot | undefined)[] = [];
  const unwatchMain = ports.watch(target, snapshot => main.push(snapshot));
  const unwatchPanel = ports.watch(target, snapshot => panel.push(snapshot));
  try {
    expect(sent).toHaveLength(1);
    await ports.receive({
      cmd: { from: target.machineId },
      body: { op: "port_reply", thread: target.threadId, replyTo: sent[0], listeners: [] },
    });
    await until(() => main.at(-1) !== undefined);
    expect(panel.at(-1)).toEqual(main.at(-1));

    unwatchPanel();
    writerReady = false;
    ports.recheck();
    expect(main.at(-1)).toBeUndefined();
    expect(panel.at(-1)).toBeDefined();

    writerReady = true;
    ports.recheck();
    expect(sent).toHaveLength(2);
    await ports.receive({
      cmd: { from: target.machineId },
      body: { op: "port_reply", thread: target.threadId, replyTo: sent[1], listeners: [] },
    });
    await until(() => main.at(-1) !== undefined);
    expect(panel).toHaveLength(2);

    unwatchMain();
    writerReady = false;
    ports.recheck();
    writerReady = true;
    ports.recheck();
    expect(sent).toHaveLength(2);
  } finally {
    unwatchPanel();
    unwatchMain();
  }
});

class MetadataSource extends FakeDataSource {
  notify?: (event: DataEvent) => void;
  override subscribe(listener: (event: DataEvent) => void): () => void {
    this.notify = listener;
    return super.subscribe(listener);
  }
}

test("verified metadata overlays the live summary and leaves the local draft and imported history alone", async () => {
  const source = new MetadataSource({ connectDelayMs: 0 });
  const store = createStore(source);
  try {
    await store.load();
    await store.select("t-sync");
    const selected = store.summary()!;
    const [record] = await source.timeline(selected.id, 1);
    const resultAt = { ...record!.position, seq: record!.position.seq + 1 };
    source.notify?.({ type: "thread", summary: { ...selected, resultAt }, seq: 100 });
    const original = store.summary()!;
    const imported = store.threads().find(thread => thread.imported !== undefined)!;
    store.draft.set("Keep this local text");
    const metadata = {
      title: "Verified title", pinned: true, archived: true, readUpTo: record!.position,
      syncedDraft: { device: "设备 …example", text: "Other device text", refs: 0, attachments: 0 },
    };
    source.notify?.({ type: "thread-meta", threadId: original.id, metadata });
    source.notify?.({ type: "thread-meta", threadId: imported.id, metadata });
    expect(store.summary()).toMatchObject(metadata);
    expect(store.readThroughItem()).toBe(record!.item.id);
    expect(store.draft()).toBe("Keep this local text");
    expect(store.threads().find(thread => thread.id === imported.id)?.title).toBe(imported.title);
    // The verified archive flag moves the thread out of its project into 已归档; an imported row takes the archive and pin overlay only.
    expect(store.projects().some(project => project.threads.some(thread => thread.id === original.id))).toBe(false);
    expect(store.archivedThreads().map(thread => thread.id).sort()).toEqual([original.id, imported.id].sort());
    expect(store.threads().find(thread => thread.id === imported.id)).toMatchObject({ archived: true, pinned: true });

    source.setConnection("offline");
    expect(store.summary()?.title).toBe("Verified title");
    source.notify?.({ type: "thread-meta", threadId: original.id, metadata: null });
    expect(store.summary()).toEqual(original);
    expect(store.readThroughItem()).toBe(record!.item.id);
    expect(store.draft()).toBe("Keep this local text");
  } finally {
    store.dispose();
  }
});

test("the opted-in composer publishes draft saves and clears while the receiving composer keeps its local text", async () => {
  const threadId = "t-sync";
  const publications: { threadId: string; draft: MetaDraft | null }[] = [];
  const sender = Object.assign(new FakeDataSource({ connectDelayMs: 0 }), {
    async publishDraft(threadId: string, draft: MetaDraft | null) {
      publications.push({ threadId, draft });
    },
  });
  const receiver = new MetadataSource({ connectDelayMs: 0 });
  const editor = createStore(sender, undefined, undefined, memoryChatSettings());
  const reader = createStore(receiver);
  try {
    await Promise.all([editor.load(), reader.load(), editor.preferences.actions!.loaded]);
    await Promise.all([editor.select(threadId), reader.select(threadId)]);
    reader.draft.set("Unsent text on this device");

    expect(editor.preferences.state().value.account.syncDrafts).toBe(false);
    editor.draft.set("Unshared draft");
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(publications).toEqual([]);

    await editor.preferences.actions!.setAccount({ syncDrafts: true });
    editor.draft.set("Shared");
    await new Promise(resolve => setTimeout(resolve, 25));
    editor.draft.set("Shared draft");
    await until(() => publications.length > 0);
    expect(publications).toEqual([{ threadId, draft: { text: "Shared draft", refs: [], attachments: [] } }]);
    const preview = { device: "设备 …example", text: publications[0]!.draft!.text, refs: 0, attachments: 0 };
    receiver.notify?.({ type: "thread-meta", threadId, metadata: { syncedDraft: preview } });
    expect(reader.summary()?.syncedDraft).toEqual(preview);
    expect(reader.draft()).toBe("Unsent text on this device");

    receiver.setConnection("offline");
    editor.draft.set("");
    await until(() => publications.length > 1);
    expect(publications).toHaveLength(2);
    expect(publications[1]).toEqual({ threadId, draft: null });
    receiver.setConnection("connected");
    receiver.notify?.({ type: "thread-meta", threadId, metadata: null });
    expect(reader.summary()?.syncedDraft).toBeUndefined();
    expect(reader.draft()).toBe("Unsent text on this device");

    editor.draft.set("Pending draft");
    await editor.preferences.actions!.setAccount({ syncDrafts: false });
    editor.draft.set("Private draft");
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(publications).toHaveLength(2);
  } finally {
    editor.dispose();
    reader.dispose();
  }
});

test("the read marker waits for an applied assistant record, including a streaming checkpoint", async () => {
  class MarkerSource extends FakeDataSource {
    notify?: (event: DataEvent) => void;
    override subscribe(listener: (event: DataEvent) => void): () => void {
      this.notify = listener;
      return super.subscribe(listener);
    }
  }

  const threadId = "t-sync";
  const source = new MarkerSource({ connectDelayMs: 0 });
  const store = createStore(source);
  try {
    await store.load();
    await store.select(threadId);
    const [latest] = await source.timeline(threadId, 1);
    const position = { epoch: latest!.position.epoch, seq: latest!.position.seq + 1 };
    const resultAt = { ...position, seq: position.seq + 1 };
    source.notify?.({ type: "thread", summary: { ...store.summary()!, resultAt }, seq: 99 });
    source.notify?.({ type: "thread-meta", threadId, metadata: { readUpTo: position } });

    const item = { id: "streamed-reply", kind: "assistant" as const, md: "partial", streaming: true };
    source.notify?.({ type: "item", threadId, position, item, seq: 100, tentative: true });
    expect(store.items().find(candidate => candidate.id === item.id)).toBeDefined();
    expect(store.readThroughItem()).toBeUndefined();
    source.notify?.({ type: "item", threadId, position, item: { ...item, streaming: false }, seq: 101, tentative: true });
    expect(store.readThroughItem()).toBeUndefined();

    source.notify?.({ type: "item", threadId, position, item, seq: 102 });
    expect(store.readThroughItem()).toBe(item.id);
    source.notify?.({ type: "item", threadId, position, item: { ...item, streaming: false }, seq: 103 });
    expect(store.readThroughItem()).toBe(item.id);
  } finally {
    store.dispose();
  }
});

test("⌘Enter while idle sends a child reply to the subtask with its quotes", async () => {
  const s = await start();
  s.replyTarget.set(target);
  s.quotes.set([quote]);
  const before = s.items().length;
  await s.queueOrSend("就改这里");
  await until(() => (subtask(s, "sync-st1").replies ?? []).length > 0);
  expect(subtask(s, "sync-st1").replies).toMatchObject([{ text: "就改这里", refs: ["sign.py L90–92"], from: "这台 Mac" }]);
  expect(s.items().length).toBe(before); // nothing went to the main thread
  expect(s.replyTarget()).toBeNull();
  expect(s.quotes()).toEqual([]);
});

test("⌘Enter while generating queues the child reply with its target and quotes", async () => {
  const s = await start();
  await s.submit("先看日志");
  await until(() => s.generating());
  s.replyTarget.set(target);
  s.quotes.set([quote]);
  await s.queueOrSend("就改这里");
  expect(s.queued()).toHaveLength(1);
  expect(s.queued()[0]).toMatchObject({ text: "> sign.py L90–92\n\n就改这里", replyTo: target });
  expect(s.replyTarget()).toBeNull();
  expect(s.quotes()).toEqual([]);
  // The turn ends; the queued reply goes to the subtask, not to the main thread.
  await until(() => !s.generating() && s.queued().length === 0);
  await until(() => (subtask(s, "sync-st1").replies ?? []).length > 0);
  expect(subtask(s, "sync-st1").replies).toMatchObject([{ text: "就改这里", refs: ["sign.py L90–92"], from: "这台 Mac" }]);
  expect(userTexts(s)).toEqual(["同步一下 main，再看看今天新开的工单有没有和签名相关的。", "先看日志"]);
});

test("Enter while generating with a reply target goes to the subtask, not into the turn", async () => {
  const s = await start();
  await s.submit("先看日志");
  await until(() => s.generating());
  s.replyTarget.set(target);
  s.quotes.set([quote]);
  await s.submit("就改这里");
  await until(() => (subtask(s, "sync-st1").replies ?? []).length > 0);
  expect(subtask(s, "sync-st1").replies).toMatchObject([{ text: "就改这里", refs: ["sign.py L90–92"], from: "这台 Mac" }]);
  expect(s.items().some((i) => i.kind === "user" && i.steer)).toBe(false);
});

test("⌘Enter without a target still queues behind the turn and sends after it", async () => {
  const s = await start("t-pay");
  await s.submit("先看日志");
  await until(() => s.generating());
  await s.queueOrSend("再看截图");
  expect(s.queued()).toEqual([{ id: s.queued()[0]!.id, text: "再看截图" }]);
  await until(() => userTexts(s).includes("再看截图"));
});

test("drafts stay with their thread: text, reply target and quotes", async () => {
  const s = await start();
  s.draft.set("还没发的话");
  s.replyTarget.set(target);
  s.quotes.set([quote]);

  await s.select("t-pay");
  expect(s.draft()).toBe("");
  expect(s.replyTarget()).toBeNull();
  expect(s.quotes()).toEqual([]);
  expect(s.savedDraft("t-sync")).toEqual({ text: "还没发的话", replyTarget: target, quotes: [quote] });

  s.draft.set("另一个线程的草稿");
  await s.select("t-sync");
  expect(s.draft()).toBe("还没发的话");
  expect(s.replyTarget()).toEqual(target);
  expect(s.quotes()).toEqual([quote]);
  expect(s.savedDraft("t-pay")).toEqual({ text: "另一个线程的草稿", replyTarget: null, quotes: [] });
  expect(s.savedDraft("t-sync")).toBeNull();

  // Back and forward restore the same way; an empty draft leaves nothing behind.
  s.draft.set("");
  s.replyTarget.set(null);
  s.quotes.set([]);
  s.back();
  await until(() => s.selectedId() === "t-pay");
  expect(s.draft()).toBe("另一个线程的草稿");
  expect(s.savedDraft("t-sync")).toBeNull();
});

test("the split shares draft text and ignores a cold read and an older write after fresh edits", async () => {
  const disk = new Map<string, string>();
  const cold = deferred<string>();
  const blocked = deferred<void>();
  const started = deferred<void>();
  const source = Object.assign(new FakeDataSource({ connectDelayMs: 0 }), {
    composerDraftStorage: {
      read: (id: string) => id === "t-pay" ? cold.promise : Promise.resolve(""),
      async write(id: string, text: string) {
        if (text === "First edit") {
          started.resolve();
          await blocked.promise;
        }
        disk.set(id, text);
      },
    },
  });
  const main = createStore(source);
  const split = createStore(source, undefined, main);
  try {
    await main.select("t-sync");
    main.draft.set("Separate thread");
    await split.select("t-pay");
    split.draft.set("First edit");
    await started.promise;
    await main.select("t-pay");
    expect(main.draft()).toBe("First edit");
    main.draft.set("Latest edit");
    expect(split.draft()).toBe("Latest edit");
    cold.resolve("Stale disk text");
    blocked.resolve();
    await until(() => disk.get("t-pay") === "Latest edit");
    expect(split.draft()).toBe("Latest edit");
    await main.select("t-sync");
    expect(main.draft()).toBe("Separate thread");
    expect(disk.get("t-sync")).toBe("Separate thread");
  } finally {
    split.dispose();
    main.dispose();
  }
});

test("an in-flight send keeps the disk draft and cannot clear or revive text after a newer edit", async () => {
  const disk = new Map<string, string>();
  const newerWrite = deferred<void>();
  const writingNewer = deferred<void>();
  let send = deferred<void>();
  const source = Object.assign(new FakeDataSource({ connectDelayMs: 0 }), {
    sendMessage: () => send.promise,
    queue: () => send.promise,
    composerDraftStorage: {
      async read(id: string) { return disk.get(id) ?? ""; },
      async write(id: string, text: string) {
        if (text === "New draft") {
          writingNewer.resolve();
          await newerWrite.promise;
        }
        disk.set(id, text);
      },
    },
  });
  const main = createStore(source);
  const split = createStore(source, undefined, main);
  try {
    await main.select("t-pay");
    await split.select("t-pay");
    main.draft.set("Unsent text");
    await until(() => disk.get("t-pay") === "Unsent text");
    let returned = false;
    const accepted = main.submit("Unsent text").then(() => { returned = true; });
    expect(main.draft()).toBe("");
    expect(disk.get("t-pay")).toBe("Unsent text");
    await main.select("t-sync");
    split.draft.set("New draft");
    await writingNewer.promise;
    send.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(returned).toBe(false);
    newerWrite.resolve();
    await accepted;
    expect(disk.get("t-pay")).toBe("New draft");

    send = deferred<void>();
    const failed = split.submit("New draft").catch((error: unknown) => error);
    split.draft.set(" ");
    split.draft.set("");
    const refused = new Error("Unavailable fixture");
    send.reject(refused);
    expect(await failed).toBe(refused);
    await until(() => disk.get("t-pay") === "");
    expect(split.draft()).toBe("");
  } finally {
    split.dispose();
    main.dispose();
  }
});

test("an attachment-only send clears its raw whitespace draft", async () => {
  let saved = "";
  let sent: { text: string; attachments?: PendingAttachment[] } | undefined;
  const source = Object.assign(new FakeDataSource({ connectDelayMs: 0 }), {
    async sendMessage(_id: string, text: string, attachments?: PendingAttachment[]) {
      sent = { text, ...(attachments && { attachments }) };
    },
    composerDraftStorage: {
      async read() { return saved; },
      async write(_id: string, text: string) { saved = text; },
    },
  });
  const store = createStore(source);
  try {
    await store.select("t-pay");
    store.draft.set("  \n  ");
    await until(() => saved === "  \n  ");
    await store.addAttachments([{ id: "a", name: "fixture.txt", bytes: 1, kind: "file", status: "encrypted" }]);
    await store.submit("");
    expect(sent).toMatchObject({ text: "", attachments: [{ id: "a" }] });
    expect(store.draft()).toBe("");
    expect(saved).toBe("");
  } finally {
    store.dispose();
  }
});

function draftSendFixture(hooks: {
  writerLookup?: () => Promise<void>;
  beforeWrite?: (key: string, value: unknown) => Promise<void>;
} = {}) {
  const disk = new Map<string, unknown>();
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const faults = { refuseTransport: false, refuseBeforeEnqueue: false, failRewrite: false };
  const bridge = {
    async getSetting(owner: string | null, key: string) { return disk.get(JSON.stringify([owner, key])) ?? null; },
    async setSetting(owner: string | null, key: string, value: unknown) {
      await hooks.beforeWrite?.(key, value);
      if (faults.failRewrite && key === "composer.draft.v1:t-pay" && typeof value === "string") {
        throw new Error("Fixture refused the draft rewrite");
      }
      disk.set(JSON.stringify([owner, key]), value);
    },
  };
  const journal = new ComposerDraftJournal(bridge, account.account, phone.device);
  const submitted: CommandEnvelope[] = [];
  const attempted: CommandEnvelope[] = [];
  const listeners = new Set<(event: DataEvent) => void>();
  let projectedRun: string | undefined;
  const client = new CommandClient({
    account: account.account,
    deviceId: phone.device,
    signCommand: (to, id, body) => buildCommand({ list, from: phone, to, id, body }),
    async openCommand(raw, check) {
      const opened = openCommand(raw, { list, me: phone });
      check?.beforeCheckpoint(opened);
      list.acceptCheckpoint(opened.body.ckpt);
      return opened;
    },
    recordContext: () => ({ list }),
  }, {
    send(envelope) {
      attempted.push(envelope);
      if (faults.refuseTransport) { faults.failRewrite = true; return false; }
      if (faults.refuseBeforeEnqueue) {
        client.receiveMailbox({ v: 0, t: "error", code: "revoked", id: envelope.id, to: envelope.to }, false);
        return true;
      }
      submitted.push(envelope);
      return true;
    },
  }, 60_000, undefined, journal);
  const newStore = (storage = journal, signedSteer = false) => {
    const fake = new FakeDataSource({ connectDelayMs: 0 });
    const snapshot = fake.thread.bind(fake);
    const subscribe = fake.subscribe.bind(fake);
    const source = Object.assign(fake, {
      ...(signedSteer && { async thread(thread: string) {
        const state = await snapshot(thread);
        return { ...state, summary: { ...state.summary, location: { ...state.summary.location, machineId: mini.device } } };
      } }),
      subscribe(listener: (event: DataEvent) => void) {
        listeners.add(listener);
        const stop = subscribe(listener);
        return () => { listeners.delete(listener); stop(); };
      },
      composerDraftStorage: storage,
      async sendMessage(thread: string, text: string, _attachments?: PendingAttachment[], _refs?: unknown, prepared?: MessagePrepared) {
        await hooks.writerLookup?.();
        await client.send(mini.device, thread, { text }, { delivery: "new" }, prepared);
      },
    });
    if (signedSteer) {
      const signed = new SignedCommandDataSource(source, {
        async record() { return undefined; }, async reference() { return undefined; },
        async activeRun() { return projectedRun; },
      }, client);
      Object.assign(source, { steer: signed.steer.bind(signed), retryComposerSend: signed.retryComposerSend.bind(signed) });
    }
    return createStore(source);
  };
  const reject = (cmd: CommandEnvelope, thread: string, reason = "busy") => client.receiveResult(buildCommand({
    list, from: mini, to: phone.device, id: resultCommandId(cmd),
    body: { op: "command_result", replyTo: cmd.id, thread, outcome: "rejected", reason, at: 1 },
  }));
  const accept = (cmd: CommandEnvelope, thread: string) => client.receiveResult(buildCommand({
    list, from: mini, to: phone.device, id: resultCommandId(cmd),
    body: { op: "command_result", replyTo: cmd.id, thread, outcome: "accepted", disposition: "queued", item: userMessageItemId(cmd), at: 1 },
  }));
  return { newStore, client, faults, bridge, journal, attempted, submitted, reject, accept, list,
    projectRun(run: string | undefined, seq: number) {
      projectedRun = run;
      for (const emit of listeners) emit({ type: "turn", threadId: "t-pay", run: run ?? null, seq });
    },
    emit(event: DataEvent) { for (const emit of listeners) emit(event); },
  };
}

for (const retry of [false, true]) {
  test(`a signed refused steer keeps exactly one bubble with its attachments and references (retry=${retry})`, async () => {
    const f = draftSendFixture();
    const store = f.newStore(f.journal, true);
    const thread = "t-pay";
    const original = "Follow-up fixture with two inputs";
    const refs = [{ id: "fixture-ref", ref: "ref_fixture", label: "fixture ref" }];
    const media = [{ id: "fixture-attachment", name: "fixture.txt", kind: "file", status: "encrypted",
      bytes: 7, mime: "text/plain", committed: { size: 7, blob: "blob_fixture", fileKey: "fixture_key" } }] satisfies PendingAttachment[];
    try {
      await store.select(thread);
      await store.preferences.actions!.setAccount({ duringRun: "queue" });
      f.projectRun("run_original", 300);
      store.draft.set(original);
      store.quotes.set(refs);
      await store.addAttachments(media);
      const send = store.submitAlternate(original).catch((error: unknown) => error);
      await until(() => f.submitted.length === 1);
      const first = f.submitted[0]!;
      const receipt = resultCommandId(first);
      let completion = send;
      if (retry) {
        f.client.expire(first.id);
        expect((await send) instanceof UnconfirmedComposerSend).toBe(true);
        await until(() => store.canRetryUnresolvedDraft(receipt));
        completion = store.retryUnresolvedDraft(receipt);
        await until(() => f.submitted.length === 2);
        expect(f.submitted[1]).toEqual(first);
      }
      f.projectRun(retry ? undefined : "run_replacement", 301);
      expect(await f.reject(first, thread, "stale_run")).toBe("handled");
      await until(() => f.submitted.length === (retry ? 3 : 2));
      const last = f.submitted.at(-1)!;
      const payload = openCommand(last, { list: f.list, me: mini }).body;
      expect(last.id).not.toBe(first.id);
      expect(payload).toMatchObject({ text: original, delivery: retry ? "new" : "steer",
        ...(retry ? {} : { expectedRun: "run_replacement" }),
        attachments: [{ id: "fixture-attachment", fileKey: "fixture_key" }], refs: [{ ref: "ref_fixture" }] });
      const id = userMessageItemId(last);
      f.emit({ type: "item", threadId: thread, seq: 302, position: { epoch: 0, seq: 302 },
        item: { kind: "user", id, md: original, refs, attachments: [{ name: "fixture.txt", size: "7 B" }] } });
      expect(await f.accept(last, thread)).toBe("handled");
      expect(await completion).toBeUndefined();
      await until(() => store.unresolvedDrafts().length === 0);
      const bubbles = store.items().filter(item => item.kind === "user" && item.md === original);
      expect(bubbles).toHaveLength(1);
      expect(bubbles[0]).toMatchObject({ id, refs, attachments: [{ name: "fixture.txt", size: "7 B" }] });
    } finally {
      store.dispose();
      f.client.close();
    }
  });
}

test("settled, expired and retired-device sends have distinct retry behavior", async () => {
  const f = draftSendFixture();
  const original = "Pending enrolment fixture";
  const parts = (command: CommandEnvelope) => ({ ...command, op: "send" as const, thread: "t-pay" });
  const envelope = (id: string) => buildCommand({ list: f.list, from: phone, to: mini.device, id,
    body: { op: "send", thread: "t-pay", delivery: "new", text: original } });
  try {
    const pending = envelope("cmd_pending_fixture");
    const receipt = resultCommandId(pending);
    await f.journal.stage("t-pay", original, { ...parts(pending), replay: { envelope: pending, deadline: Date.now() + 20_000 } }, "editable");
    const newDevice = new ComposerDraftJournal(f.bridge, account.account, mini.device);
    expect(await newDevice.recoveryCopies("t-pay")).toEqual([{ receipt, text: original, retiredSender: true }]);
    expect(await newDevice.retry("t-pay", receipt)).toEqual({ kind: "retired_sender" });
    expect(await f.accept(pending, "t-pay")).toBe("handled");
    await f.client.retryComposerSend("t-pay", receipt);
    expect(f.attempted).toEqual([]);
    expect(await f.journal.recoveryCopies("t-pay")).toEqual([]);

    const expired = envelope("cmd_expired_fixture");
    const expiredReceipt = resultCommandId(expired);
    await f.journal.stage("t-pay", original, { ...parts(expired), replay: { envelope: expired, deadline: Date.now() - 1 } }, "editable");
    expect(await f.journal.retry("t-pay", expiredReceipt)).toEqual({ kind: "expired" });
    expect(await f.reject(expired, "t-pay")).toBe("handled");
    expect(await f.journal.retry("t-pay", expiredReceipt)).toEqual({ kind: "refused", reason: "busy" });
  } finally { f.client.close(); }
});

test("revoked-device message sends distinguish verified recipient, retired sender, and unsigned relay notices", async () => {
  const thread = "t-pay";
  const secretText = "private-revocation-draft-921";

  // 1. Unsigned relay `revoked_device` error preserves unknown state (never treated as verified recipient revocation).
  for (const relayMessage of [
    (env: CommandEnvelope) => ({ v: 0, t: "error", code: "revoked_device", id: env.id, to: env.to }),
    (env: CommandEnvelope) => ({ v: 0, t: "queued", id: env.id, to: env.to, duplicate: true, revoked: true }),
  ]) {
    const f = draftSendFixture();
    const origSend = f.client["connection"].send;
    let intercept = true;
    f.client["connection"].send = (envelope: CommandEnvelope & Record<string, unknown>) => {
      if (intercept) {
        f.attempted.push(envelope);
        f.client.receiveMailbox(relayMessage(envelope), false);
        return true;
      }
      return origSend(envelope);
    };
    const store = f.newStore(f.journal, true);
    try {
      await store.select(thread);
      store.draft.set(secretText);
      const err = await store.submit(secretText).catch((error: unknown) => error);
      expect(err instanceof UnconfirmedComposerSend).toBe(true);
      expect(err).toMatchObject({ code: "revoked" });
      expect(store.heldNotice()).toContain("中继");
      expect(store.heldNotice()).toContain("未验证");
      expect(store.heldNotice()).toContain("未知");
      expect(store.heldNotice()).toContain("复制");
      expect(store.heldNotice()).not.toContain(mini.device);
      expect(store.heldNotice()).not.toContain(phone.device);
      expect(store.heldNotice()).not.toContain(secretText);
      const cmd = f.attempted[0]!;
      const receipt = resultCommandId(cmd);
      expect((await f.journal.expected(receipt))?.outcome).toBeUndefined();
      await until(() => store.canRetryUnresolvedDraft(receipt));
      // Retrying once transport succeeds replays the exact same signed command ID.
      intercept = false;
      const retried = store.retryUnresolvedDraft(receipt);
      await until(() => f.submitted.length === 1);
      expect(f.submitted[0]).toEqual(cmd);
      expect(await f.accept(cmd, thread)).toBe("handled");
      await retried;
      await until(() => store.unresolvedDrafts().length === 0);
    } finally {
      store.dispose();
      f.client.close();
    }
  }

  // 2. Verified revoked recipient: fresh send is definitively refused; retry of earlier unconfirmed send preserves unknown.
  {
    const f = draftSendFixture();
    const store = f.newStore(f.journal, true);
    try {
      await store.select(thread);
      store.draft.set(secretText);
      const firstSend = store.submit(secretText).catch((error: unknown) => error);
      await until(() => f.submitted.length === 1);
      const firstCmd = f.submitted[0]!;
      const firstReceipt = resultCommandId(firstCmd);
      f.client.expire(firstCmd.id);
      expect((await firstSend) instanceof UnconfirmedComposerSend).toBe(true);
      await until(() => store.canRetryUnresolvedDraft(firstReceipt));

      // Verify signed revocation of the recipient machine in the device list.
      f.list.append(revokeEntry(f.list, deviceSigner(phone), mini.device, Date.now()));

      // Retrying the earlier unconfirmed send keeps outcome unknown and explains recipient revocation + copy.
      const retryErr = await store.retryUnresolvedDraft(firstReceipt).catch((error: unknown) => error);
      expect(retryErr).toMatchObject({ code: "recipient_revoked" });
      expect(retryErr instanceof CommandNotSubmittedError).toBe(false);
      expect((await f.journal.expected(firstReceipt))?.outcome).toBeUndefined();
      const unknownRecipientNotice = store.heldNotice()!;
      expect(unknownRecipientNotice).toContain("接收机器");
      expect(unknownRecipientNotice).toContain("未知");
      expect(unknownRecipientNotice).toContain("复制");
      expect(unknownRecipientNotice).not.toContain(mini.device);
      expect(unknownRecipientNotice).not.toContain(secretText);
      expect(await store.unresolvedDraftText(firstReceipt)).toBe(secretText);

      // Fresh send is definitively not submitted and restores the draft.
      store.draft.set(secretText);
      const freshErr = await store.submit(secretText).catch((error: unknown) => error);
      expect(freshErr instanceof CommandNotSubmittedError).toBe(true);
      expect(freshErr).toMatchObject({ code: "recipient_revoked" });
      expect(store.draft()).toBe(secretText);
      expect(store.heldNotice()).toContain("接收机器");
      expect(store.heldNotice()).toContain("未发送");
      expect(store.heldNotice()).toContain("复制");
      expect(store.heldNotice()).not.toContain(mini.device);
      expect(store.heldNotice()).not.toContain(secretText);
    } finally {
      store.dispose();
      f.client.close();
    }
  }

  // 3. Verified revoked/retired sending device: distinct from recipient revocation on fresh send, retry, and cold recovery.
  {
    const f = draftSendFixture();
    const store = f.newStore(f.journal, true);
    let replacementStore: Store | undefined;
    try {
      await store.select(thread);
      store.draft.set(secretText);
      const firstSend = store.submit(secretText).catch((error: unknown) => error);
      await until(() => f.submitted.length === 1);
      const firstCmd = f.submitted[0]!;
      const firstReceipt = resultCommandId(firstCmd);
      f.client.expire(firstCmd.id);
      expect((await firstSend) instanceof UnconfirmedComposerSend).toBe(true);
      await until(() => store.canRetryUnresolvedDraft(firstReceipt));

      // Verify signed revocation of THIS sending client device in the device list.
      f.list.append(revokeEntry(f.list, deviceSigner(phone), phone.device, Date.now()));

      // Retry preserves unknown outcome and blames this sending device, not the recipient.
      const retryErr = await store.retryUnresolvedDraft(firstReceipt).catch((error: unknown) => error);
      expect(retryErr).toMatchObject({ code: "sender_revoked" });
      expect(retryErr instanceof CommandNotSubmittedError).toBe(false);
      expect((await f.journal.expected(firstReceipt))?.outcome).toBeUndefined();
      expect(store.heldNotice()).toContain("当前设备");
      expect(store.heldNotice()).toContain("未知");
      expect(store.heldNotice()).toContain("复制");
      expect(store.heldNotice()).not.toContain("接收机器");
      expect(store.heldNotice()).not.toContain(phone.device);
      expect(store.heldNotice()).not.toContain(secretText);

      // Fresh send is definitively not submitted and blames this sending device.
      store.draft.set(secretText);
      const freshErr = await store.submit(secretText).catch((error: unknown) => error);
      expect(freshErr instanceof CommandNotSubmittedError).toBe(true);
      expect(freshErr).toMatchObject({ code: "sender_revoked" });
      expect(store.draft()).toBe(secretText);
      expect(store.heldNotice()).toContain("当前设备");
      expect(store.heldNotice()).toContain("未发送");
      expect(store.heldNotice()).toContain("复制");
      expect(store.heldNotice()).not.toContain("接收机器");
      expect(store.heldNotice()).not.toContain(phone.device);

      // Re-enrolled replacement device exposes the retired-sender copy as copy-only without retrying.
      const replacementJournal = new ComposerDraftJournal(f.bridge, account.account, mini.device);
      replacementStore = f.newStore(replacementJournal, true);
      await replacementStore.select(thread);
      await until(() => replacementStore!.unresolvedDrafts().includes(firstReceipt));
      expect(replacementStore.unresolvedDraftRetiredSender(firstReceipt)).toBe(true);
      expect(replacementStore.canRetryUnresolvedDraft(firstReceipt)).toBe(false);
      expect(await replacementStore.unresolvedDraftText(firstReceipt)).toBe(secretText);
    } finally {
      replacementStore?.dispose();
      store.dispose();
      f.client.close();
    }
  }
});

test("pending copies fill the recovery limit without evicting earlier text", async () => {
  const f = draftSendFixture();
  const thread = "t-pay";
  try {
    const stage = (index: number) => f.journal.stage(thread, `fixture ${index}`, {
      id: `cmd_fixture_${index}`, from: phone.device, to: mini.device, op: "send", thread,
    }, "recovery");
    for (let index = 0; index < 16; index++) await stage(index);
    await expect(stage(16)).rejects.toMatchObject({ code: "recovery_full" });
    expect((await f.journal.recoveryCopies(thread)).map(copy => copy.text)).toEqual(
      Array.from({ length: 16 }, (_, index) => `fixture ${index}`));
    const [first] = await f.journal.recoveryCopies(thread);
    await f.journal.dismiss(thread, first!.receipt);
    await stage(16);
    expect((await f.journal.recoveryCopies(thread)).at(-1)?.text).toBe("fixture 16");
  } finally { f.client.close(); }
});

test("a zero-enqueue relay refusal keeps a copy-only recovery across reopen and fresh edits", async () => {
  const f = draftSendFixture();
  f.faults.refuseBeforeEnqueue = true;
  const original = f.newStore();
  const reopened = f.newStore();
  try {
    await original.select("t-pay");
    const before = userTexts(original);
    original.draft.set("  Check before retrying \n");
    const failure = await original.submit(original.draft().trim()).catch((error: unknown) => error);
    expect(failure instanceof UnconfirmedComposerSend).toBe(true);
    expect(failure).toMatchObject({ code: "revoked" });
    expect(f.submitted).toHaveLength(0);
    expect(f.attempted).toHaveLength(1);
    expect(userTexts(original)).toEqual(before);
    expect(original.queuedEchoes()).toEqual([]);
    const cmd = f.attempted[0]!;
    const receipt = resultCommandId(cmd);
    expect((await f.journal.expected(receipt))?.outcome).toBeUndefined();
    await until(() => original.unresolvedDrafts().includes(receipt));
    original.dispose();

    await reopened.select("t-pay");
    await until(() => reopened.unresolvedDrafts().includes(receipt));
    expect(reopened.draft()).toBe("");
    expect(await reopened.unresolvedDraftText(receipt)).toBe("  Check before retrying \n");
    reopened.draft.set("New editable draft");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(await f.journal.read("t-pay")).toBe("New editable draft");
    expect(await reopened.unresolvedDraftText(receipt)).toBe("  Check before retrying \n");
    expect(await new ComposerDraftJournal(f.bridge, "other-account", phone.device).recoveryCopies("t-pay")).toEqual([]);
    await reopened.select("t-sync");
    expect(await reopened.unresolvedDraftText(receipt)).toBeUndefined();
    await reopened.select("t-pay");
    expect(await f.accept(cmd, "t-pay")).toBe("handled");
    await until(() => reopened.unresolvedDrafts().length === 0);
    expect(await reopened.unresolvedDraftText(receipt)).toBeUndefined();
    expect(reopened.draft()).toBe("New editable draft");
    expect(f.attempted).toHaveLength(1);
  } finally {
    original.dispose();
    reopened.dispose();
    f.client.close();
  }
});

test("the old draft is encrypted as a separate recovery before sending after a delayed writer lookup", async () => {
  const writer = deferred<void>();
  const checkpoint = deferred<void>();
  const writingCheckpoint = deferred<void>();
  const f = draftSendFixture({
    writerLookup: () => writer.promise,
    async beforeWrite(key, value) {
      if (key === "composer.draft.v1:t-pay" && (value as { recoveries?: unknown } | null)?.recoveries) {
        writingCheckpoint.resolve();
        await checkpoint.promise;
      }
    },
  });
  f.faults.refuseBeforeEnqueue = true;
  const store = f.newStore();
  let reopened: Store | undefined;
  const original = "  Original outgoing text \n";
  try {
    await store.select("t-pay");
    store.draft.set(original);
    const sent = store.submit(original.trim()).catch((error: unknown) => error);
    store.draft.set("New input during lookup");
    writer.resolve();
    await writingCheckpoint.promise;
    expect(f.attempted).toHaveLength(0);
    expect(await f.journal.read("t-pay")).toBe("New input during lookup");
    checkpoint.resolve();

    expect((await sent) instanceof UnconfirmedComposerSend).toBe(true);
    expect(f.attempted).toHaveLength(1);
    expect(f.submitted).toHaveLength(0);
    const command = f.attempted[0]!;
    const receipt = resultCommandId(command);
    expect(await f.bridge.getSetting(account.account, "composer.draft.v1:t-pay")).toEqual({
      text: "New input during lookup", recoveries: [{ text: original, receipt }],
    });
    expect(store.draft()).toBe("New input during lookup");
    expect(userTexts(store)).not.toContain(original.trim());
    store.dispose();

    reopened = f.newStore();
    await reopened.select("t-pay");
    await until(() => reopened!.unresolvedDrafts().includes(receipt));
    expect(reopened.draft()).toBe("New input during lookup");
    expect(await reopened.unresolvedDraftText(receipt)).toBe(original);
    expect(await f.reject(command, "t-pay")).toBe("handled");
    expect(reopened.draft()).toBe("New input during lookup");
    await until(() => reopened!.unresolvedDraftRefusal(receipt) !== null);
    expect(await reopened.unresolvedDraftText(receipt)).toBe(original);
    expect(reopened.canRetryUnresolvedDraft(receipt)).toBe(false);
    expect(await f.journal.read("t-pay")).toBe("New input during lookup");
    expect(f.attempted).toHaveLength(1);
  } finally {
    writer.resolve();
    checkpoint.resolve();
    reopened?.dispose();
    if (!reopened) store.dispose();
    f.client.close();
  }
});

test("a newer write that fails during staging prevents enqueue and records a local refusal", async () => {
  const checkpoint = deferred<void>();
  const writingCheckpoint = deferred<string>();
  const newer = deferred<void>();
  const writingNewer = deferred<void>();
  const f = draftSendFixture({
    async beforeWrite(key, value) {
      if (key !== "composer.draft.v1:t-pay") return;
      const saved = value as { receipt?: string; text?: string } | null;
      if (saved?.receipt) {
        writingCheckpoint.resolve(saved.receipt);
        await checkpoint.promise;
      }
      if (saved?.text === "Newer text" || value === "Newer text") {
        writingNewer.resolve();
        await newer.promise;
        throw new Error("Fixture refused the newer edit");
      }
    },
  });
  const store = f.newStore();
  try {
    await store.select("t-pay");
    store.draft.set("Original text");
    const sent = store.submit("Original text").catch((error: unknown) => error);
    const receipt = await writingCheckpoint.promise;
    store.draft.set("Newer text");
    checkpoint.resolve();
    await writingNewer.promise;
    expect(f.attempted).toHaveLength(0);
    newer.resolve();

    expect((await sent) instanceof CommandNotSubmittedError).toBe(true);
    expect(f.attempted).toHaveLength(0);
    expect(store.draft()).toBe("Newer text");
    expect((await f.journal.expected(receipt))?.outcome).toBe("not_submitted");
    expect(await f.journal.read("t-pay")).toBe("Original text");
  } finally {
    checkpoint.resolve();
    newer.resolve();
    store.dispose();
    f.client.close();
  }
});

test("a zero-submission refusal survives a failed draft rewrite and cold reopen", async () => {
  const f = draftSendFixture();
  f.faults.refuseTransport = true;
  const store = f.newStore();
  let reopened: Store | undefined;
  try {
    await store.select("t-pay");
    store.draft.set("Definitely unsent");
    const failure = await store.submit("Definitely unsent").catch((error: unknown) => error);
    expect(failure instanceof CommandNotSubmittedError).toBe(true);
    expect(f.submitted).toHaveLength(0);
    expect(f.attempted).toHaveLength(1);
    expect(store.draft()).toBe("Definitely unsent");
    const receipt = resultCommandId(f.attempted[0]!);
    expect((await f.journal.expected(receipt))?.outcome).toBe("not_submitted");
    expect(await f.bridge.getSetting(account.account, "composer.draft.v1:t-pay")).toEqual({ text: "Definitely unsent", receipt });
    expect(await f.bridge.getSetting("other-fixture-account", "composer.draft.v1:t-pay")).toBeNull();
    store.dispose();

    reopened = f.newStore(new ComposerDraftJournal(f.bridge, account.account, phone.device));
    await reopened.select("t-pay");
    await until(() => reopened!.draft() === "Definitely unsent");
    await reopened.select("t-sync");
    expect(reopened.draft()).toBe("");
    expect(f.attempted).toHaveLength(1);
  } finally {
    reopened?.dispose();
    if (!reopened) store.dispose();
    f.client.close();
  }
});

test("a late signed rejection restores only its unchanged composer", async () => {
  const f = draftSendFixture();
  const store = f.newStore();
  try {
    await store.select("t-pay");
    for (const newer of [undefined, "Newer edit", ""] as const) {
      const text = `Draft ${f.submitted.length + 1}`;
      store.draft.set(text);
      const next = f.submitted.length + 1;
      const failed = store.submit(text).catch((error: unknown) => error);
      await until(() => f.submitted.length === next);
      const cmd = f.submitted.at(-1)!;
      f.client.expire(cmd.id);
      expect(await failed).toMatchObject({ code: "expired" });
      expect(store.draft()).toBe("");
      expect(await f.journal.read("t-pay")).toBe("");
      if (newer !== undefined) store.draft.set(newer);
      expect(await f.reject(cmd, "t-sync")).toBe("drop");
      expect(store.draft()).toBe(newer ?? "");
      expect(await f.reject(cmd, "t-pay")).toBe("handled");
      expect(store.draft()).toBe(newer ?? text);
      expect(await f.journal.read("t-sync")).toBe("");
      expect(await f.journal.read("t-pay")).toBe(newer ?? text);
      expect(f.submitted).toHaveLength(next);
    }
  } finally {
    store.dispose();
    f.client.close();
  }
});

test("a provided secret's value is in no item, card state or event", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400 });
  const seen: string[] = [];
  source.subscribe((e) => seen.push(JSON.stringify(e)));
  const s = createStore(source);
  await s.load();
  await s.select("t-dsh");
  s.setCard("dsh-s1", { value: "sk-never-stored-42" });
  await s.provideSecret("dsh-s1", s.card<string>("dsh-s1", "value", ""), "use");
  s.clearCard("dsh-s1");
  await until(() => s.items().some((i) => i.kind === "secret" && i.id === "dsh-s1" && i.state === "saved"));
  const snapshot = await source.thread("t-dsh");
  for (const blob of [JSON.stringify(s.items()), JSON.stringify(s.cards()), JSON.stringify(snapshot), ...seen]) {
    expect(blob).not.toContain("sk-never-stored-42");
  }
});

test("typed secrets are forgotten on leaving the thread view and when the request resolves", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const s = createStore(source);
  await s.load();
  await s.select("t-dsh");
  s.setCard("dsh-s1", { value: "sk-typed" });
  s.view.set("usage");
  await until(() => s.card<string>("dsh-s1", "value", "") === "");
  await s.select("t-dsh");
  s.setCard("dsh-s1", { value: "sk-typed-again" });
  // Declined from another device: the request stops waiting, the typed value goes.
  await source.declineSecret("t-dsh", "dsh-s1");
  expect(s.card<string>("dsh-s1", "value", "")).toBe("");
});

test("a card command goes to the card's own thread, never while another thread loads", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const calls: string[] = [];
  let release!: () => void;
  let hold = false;
  const thread = source.thread.bind(source);
  const gated = Object.assign(Object.create(source) as FakeDataSource, {
    thread: async (id: string) => {
      if (hold) await new Promise<void>((r) => (release = r));
      return thread(id);
    },
    provideSecret: async (t: string, item: string, v: string, d: "use") => {
      calls.push(`${t}:${item}`);
      return source.provideSecret(t, item, v, d);
    },
    approve: async (t: string, item: string, d: "approve_once") => {
      calls.push(`${t}:${item}`);
      return source.approve(t, item, d);
    },
  });
  const s = createStore(gated);
  await s.load();
  await s.select("t-dsh");
  hold = true;
  const switching = s.select("t-pay"); // t-pay's snapshot is held back
  expect(s.selectedId()).toBe("t-pay");
  expect(s.loadedId()).toBeNull();
  // The old t-dsh card is still in memory, but its submission must not go anywhere.
  await s.provideSecret("dsh-s1", "sk-stale", "use");
  await s.approveWith("pay-ap1", "approve_once");
  expect(calls).toEqual([]);
  release();
  await switching;
  // Settled on t-pay: its own card works and is addressed to t-pay; a t-dsh item id does not.
  await s.provideSecret("dsh-s1", "sk-stale", "use");
  await s.approveWith("pay-ap1", "approve_once");
  expect(calls).toEqual(["t-pay:pay-ap1"]);
});

test("only offered deliveries reach the source, and the fake writer refuses the rest", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const s = createStore(source);
  await s.load();
  await s.select("t-dsh");
  const state = (id: string) => s.items().find((i) => i.id === id)?.kind === "secret" && (s.items().find((i) => i.id === id) as { state: string }).state;
  // dsh-s3 is file-only, dsh-s1 has no login: the store drops these before the source.
  await s.provideSecret("dsh-s3", "x", "use");
  await s.provideSecret("dsh-s3", "x", "runtime_login");
  await s.provideSecret("dsh-s1", "x", "runtime_login");
  expect([state("dsh-s3"), state("dsh-s1")]).toEqual(["waiting", "waiting"]);
  // The writer checks too, whatever a client sends.
  await source.provideSecret("t-dsh", "dsh-s3", "x", "use");
  await source.provideSecret("t-dsh", "dsh-s1", "x", "runtime_login");
  expect([state("dsh-s3"), state("dsh-s1")]).toEqual(["waiting", "waiting"]);
  // A runtime login cannot be deleted by Bosun.
  await s.provideSecret("dsh-s2", "x", "runtime_login");
  await until(() => state("dsh-s2") === "saved");
  await source.deleteSecret("t-dsh", "dsh-s2");
  expect(state("dsh-s2")).toBe("saved");
});

test("offered deliveries follow consumer and login", () => {
  const http = { kind: "http" as const, host: "h" };
  const login = { runtime: "Codex" };
  expect(offeredDeliveries({ consumer: null, login: null })).toEqual(["file"]);
  expect(offeredDeliveries({ consumer: http, login: null })).toEqual(["use", "file"]);
  expect(offeredDeliveries({ consumer: null, login })).toEqual(["runtime_login", "file"]);
  expect(offeredDeliveries({ consumer: http, login })).toEqual(["use", "runtime_login", "file"]);
  expect(defaultDelivery({ consumer: null, login })).toBeNull();
  // Reduced-isolation delivery requires an explicit choice, even for a file-only request.
  expect(defaultDelivery({ consumer: null, login: null })).toBeNull();
  expect(defaultDelivery({ consumer: http, login: null })).toBe("use");
  expect(defaultDelivery({ consumer: http, login })).toBe("use");
});

/** A source whose snapshots are held until released, in any order. */
function heldSource() {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const held: { id: string; release: () => void }[] = [];
  const handed: string[] = [];
  let holding = false;
  const real = source.thread.bind(source);
  const wrapped = Object.assign(Object.create(source) as FakeDataSource, {
    thread: async (id: string) => {
      const snap = await real(id); // taken now, delivered later
      if (holding) await new Promise<void>((release) => held.push({ id, release }));
      return snap;
    },
    provideSecret: async (t: string, item: string, v: string, d: "use") => {
      handed.push(`${t}:${item}`);
      return source.provideSecret(t, item, v, d);
    },
  });
  return { source, wrapped, held, handed, hold: (on: boolean) => (holding = on) };
}

test("A → B → A: a late snapshot of A cannot reopen a resolved secret", async () => {
  const h = heldSource();
  const s = createStore(h.wrapped);
  await s.load();
  await s.select("t-pay");
  h.hold(true);
  const first = s.select("t-dsh"); // snapshot 1 of t-dsh: dsh-s1 waiting, held
  const toPay = s.select("t-pay");
  await until(() => h.held.some((x) => x.id === "t-pay"));
  h.held.find((x) => x.id === "t-pay")!.release();
  await toPay;
  await h.source.declineSecret("t-dsh", "dsh-s1"); // resolved from another device meanwhile
  h.hold(false);
  await s.select("t-dsh"); // snapshot 3: declined
  expect(s.items().find((i) => i.id === "dsh-s1")).toMatchObject({ state: "declined" });
  h.held.find((x) => x.id === "t-dsh")!.release(); // snapshot 1 arrives last
  await first;
  expect(s.items().find((i) => i.id === "dsh-s1")).toMatchObject({ state: "declined" });
  await s.provideSecret("dsh-s1", "sk-late", "use");
  expect(h.handed).toEqual([]);
});

test("a snapshot older than an event cannot roll the item back", async () => {
  const h = heldSource();
  const s = createStore(h.wrapped);
  await s.load();
  await s.select("t-pay");
  h.hold(true);
  const opening = s.select("t-dsh"); // the snapshot is taken now (dsh-s1 waiting) and held
  await until(() => h.held.length === 1);
  await h.source.declineSecret("t-dsh", "dsh-s1"); // the event arrives first
  // Not settled yet: no card command goes anywhere.
  await s.provideSecret("dsh-s1", "sk-early", "use");
  h.held[0]!.release();
  await opening;
  expect(s.items().find((i) => i.id === "dsh-s1")).toMatchObject({ state: "declined" });
  await s.provideSecret("dsh-s1", "sk-late", "use");
  expect(h.handed).toEqual([]);
});

test("item status never moves back; stale versions are refused", () => {
  const sec = (state: string) => ({ kind: "secret", id: "x", state }) as never;
  expect(regresses(sec("declined"), sec("waiting"))).toBe(true);
  expect(regresses(sec("deleted"), sec("declined"))).toBe(true);
  expect(regresses(sec("waiting"), sec("declined"))).toBe(false);
  const l = new Ledger();
  // A snapshot at 10 shows the request declined; an older snapshot at 5 cannot reopen it.
  expect(l.snapshot("t", 10)).toBe(false);
  expect(l.read("t", sec("declined"), 10)).toEqual(sec("declined"));
  expect(l.snapshot("t", 5)).toBe(true);
  expect(l.read("t", sec("waiting"), 5)).toEqual(sec("declined"));
  // Events: only newer sequences apply.
  const sub = (state: string) => ({ kind: "subtask", id: "s", state }) as never;
  expect(l.event("t", sub("done"), 20)).toEqual(sub("done"));
  expect(l.event("t", sub("running"), 19)).toBeNull();
  expect(l.event("t", sub("running"), 21)).toEqual(sub("running")); // a newer run is fine
});

/** A source whose snapshots and events the test controls: `next` replaces the next snapshot of a
 * thread, `inject` delivers an event as if from the relay. */
function controlledSource() {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const handed: string[] = [];
  const next = new Map<string, Awaited<ReturnType<FakeDataSource["thread"]>>>();
  const held: { id: string; release: () => void }[] = [];
  let holding = false;
  let listener: ((e: import("./src/data/types").DataEvent) => void) | undefined;
  const real = source.thread.bind(source);
  const wrapped = Object.assign(Object.create(source) as FakeDataSource, {
    thread: async (id: string) => {
      const snap = next.get(id) ?? (await real(id));
      next.delete(id);
      if (holding) await new Promise<void>((release) => held.push({ id, release }));
      return snap;
    },
    subscribe: (l: (e: import("./src/data/types").DataEvent) => void) => {
      listener = l;
      return source.subscribe(l);
    },
    provideSecret: async (t: string, item: string, v: string, d: "use") => {
      handed.push(`${t}:${item}`);
      return source.provideSecret(t, item, v, d);
    },
  });
  return {
    source,
    wrapped,
    handed,
    next,
    held,
    hold: (on: boolean) => (holding = on),
    inject: (e: import("./src/data/types").DataEvent) => listener!(e),
  };
}

test("a request resolved in a snapshot cannot reopen from an older snapshot on a later load", async () => {
  const c = controlledSource();
  const old = await c.source.thread("t-dsh"); // dsh-s1 waiting
  await c.source.declineSecret("t-dsh", "dsh-s1"); // before the client listens: it only sees snapshots
  const s = createStore(c.wrapped);
  await s.load();
  await s.select("t-dsh"); // the current snapshot: declined
  expect(s.items().find((i) => i.id === "dsh-s1")).toMatchObject({ state: "declined" });
  await s.select("t-pay");
  c.next.set("t-dsh", old); // the next load gets the older snapshot
  await s.select("t-dsh");
  expect(s.items().find((i) => i.id === "dsh-s1")).toMatchObject({ state: "declined" });
  expect(s.settled()).toBe(false); // only older data arrived: the command gate stays closed
  await s.provideSecret("dsh-s1", "sk-late", "use");
  expect(c.handed).toEqual([]);
  // The retry fetches a current snapshot and settles.
  await until(() => s.settled());
  expect(s.items().find((i) => i.id === "dsh-s1")).toMatchObject({ state: "declined" });
});

test("a delayed snapshot and older events cannot change the composer’s turn and queue routing", async () => {
  const c = controlledSource();
  const calls: string[] = [];
  Object.assign(c.wrapped, {
    sendMessage: async () => { calls.push("send"); },
    steer: async (_id: string, _text: string, _list: PendingAttachment[], run: string) => { calls.push("steer:" + run); },
    queue: async () => { calls.push("queue"); },
  });
  const s = createStore(c.wrapped);
  await s.load();
  await s.select("t-sync");
  await s.select("t-pay");
  const threadId = "t-sync";
  const queued = [{ id: "q-new", text: "已排队" }];
  // A background thread starts running and queues a message before we reopen it.
  c.inject({ type: "turn", threadId, run: "current-run", seq: 12 });
  c.inject({ type: "queue", threadId, queued, seq: 13 });

  c.next.set(threadId, { ...(await c.source.thread(threadId)), run: "old-run", seq: 9 });
  c.hold(true);
  const opening = s.select(threadId);
  await until(() => c.held.length === 1);
  c.inject({ type: "turn", threadId, run: null, seq: 10 });
  c.inject({ type: "queue", threadId, queued: [], seq: 11 });
  c.held[0]!.release();
  await opening;

  await s.submit("插话");
  await s.queueOrSend("下一条");
  expect(calls).toEqual(["steer:current-run", "queue"]);
  expect(s.queued()).toEqual(queued);

  c.inject({ type: "turn", threadId, run: null, seq: 14 });
  c.inject({ type: "queue", threadId, queued: [], seq: 15 });
  expect(s.generating()).toBe(false);
  expect(s.queued()).toEqual([]);
});

test("sending while a first-opened thread loads is refused, keeps the draft, and never picks a delivery mode", async () => {
  const c = controlledSource();
  const calls: string[] = [];
  Object.assign(c.wrapped, {
    sendMessage: async () => { calls.push("send"); },
    steer: async (_id: string, _text: string, _list: PendingAttachment[], run: string) => { calls.push("steer:" + run); },
    queue: async () => { calls.push("queue"); },
  });
  const s = createStore(c.wrapped);
  await s.load();
  const threadId = "t-sync";
  // The snapshot, held while the user sends, shows a turn already running.
  c.next.set(threadId, { ...(await c.source.thread(threadId)), run: "live-run", seq: 5 });
  c.hold(true);
  const opening = s.select(threadId);
  await until(() => c.held.length === 1);
  expect(s.settled()).toBe(false);

  s.draft.set("加载时发送");
  await s.submit("加载时发送");
  await s.queueOrSend("加载时排队");
  expect(calls).toEqual([]);
  expect(s.draft()).toBe("加载时发送");
  expect(s.heldNotice()).toContain("正在加载");
  expect(s.refuseUnsettled()).toBe(true);

  c.held[0]!.release();
  await opening;
  expect(s.settled()).toBe(true);
  expect(s.heldNotice()).toBeNull();
  expect(s.draft()).toBe("加载时发送");

  await s.submit("加载时发送");
  expect(calls).toEqual(["steer:live-run"]);
});

test("retrying a stale snapshot refreshes the thread without leaving Usage", async () => {
  const c = controlledSource();
  const id = "t-dsh";
  const old = await c.source.thread(id);
  await c.source.declineSecret(id, "dsh-s1");
  const s = createStore(c.wrapped);
  await s.load();
  await s.select(id);
  c.next.set(id, old);
  await s.select(id);
  expect(s.settled()).toBe(false);
  s.view.set("usage");

  await until(() => s.settled());
  expect(s.view()).toBe("usage");
  expect(s.loadedId()).toBe(id);
});

test("a stale summary event cannot reopen a completed sidebar child from a snapshot", async () => {
  const c = controlledSource();
  const id = "t-sync";
  const old = await c.source.thread(id);
  const withChild = (state: "done" | "running") => ({
    ...old.summary,
    subtasks: old.summary.subtasks.map((child) =>
      child.id === "sync-st2" ? { ...child, state } : child),
  });
  const s = createStore(c.wrapped);
  await s.load();
  c.next.set(id, { ...old, summary: withChild("done"), seq: 20 });
  await s.select(id);
  await s.select("t-pay");
  c.inject({ type: "thread", summary: withChild("running"), seq: 19 });
  const sidebarChild = () => s.projects().flatMap((project) => project.threads)
    .find((thread) => thread.id === id)?.subtasks.find((child) => child.id === "sync-st2");
  expect(sidebarChild()?.state).toBe("done");
  c.inject({ type: "thread", summary: withChild("running"), seq: 21 });
  expect(sidebarChild()?.state).toBe("running");
});

test("a stale live event cannot roll back a subtask or its relationship badge", async () => {
  const c = controlledSource();
  const s = createStore(c.wrapped);
  await s.load();
  await s.select("t-sync");
  const st2 = s.items().find((i) => i.id === "sync-st2")!;
  const position = { epoch: 0, seq: s.items().indexOf(st2) };
  c.inject({ type: "item", threadId: "t-sync", position, item: { ...st2, state: "done" } as never, seq: 20 });
  c.inject({ type: "item", threadId: "t-sync", position, item: { ...st2, state: "running" } as never, seq: 19 });
  expect(s.items().find((i) => i.id === "sync-st2")).toMatchObject({ state: "done" });
  expect(s.relationships().find((x) => x.id === "sync-st2")).toMatchObject({ state: "done" });
  expect(childrenOf(s.items()).find((x) => x.id === "sync-st2")).toMatchObject({ state: "done" });
  // A thread summary older than the one shown is dropped as well (the sidebar's subtask rows).
  const summary = s.threads().find((t) => t.id === "t-sync")!;
  c.inject({ type: "thread", summary: { ...summary, title: "新标题" }, seq: 20 });
  c.inject({ type: "thread", summary: { ...summary, title: "旧标题" }, seq: 19 });
  expect(s.threads().find((t) => t.id === "t-sync")!.title).toBe("新标题");
});

test("while another thread loads, the relationships are not the previous thread's", async () => {
  const c = controlledSource();
  const s = createStore(c.wrapped);
  await s.load();
  await s.select("t-sign");
  expect(s.relationships().map((x) => x.id)).toEqual(["sign-st1", "sign-st2"]);
  c.hold(true);
  const switching = s.select("t-web"); // no children; its snapshot is held
  await until(() => c.held.length === 1);
  expect(s.loadedId()).toBeNull();
  expect(s.relationships()).toEqual([]);
  s.reveal("sign-st1"); // the old child's action does nothing
  expect(s.highlight()).toBeNull();
  c.held[0]!.release();
  await switching;
  expect(s.relationships()).toEqual([]);
});
test("a 5,000-item timeline loads the latest page and keeps a bounded window in both directions", async () => {
  const s = await start("t-long");
  expect(s.items()).toHaveLength(80);
  expect(s.items()[0]?.id).toBe("h4920");
  expect(s.items().at(-1)?.id).toBe("h4999");
  for (let i = 0; i < 6; i++) await s.page("older");
  expect(s.items()).toHaveLength(320);
  expect(s.items()[0]?.id).toBe("h4440");
  expect(s.items().at(-1)?.id).toBe("h4759");
  expect(s.hasNewer()).toBe(true);
  for (let i = 0; i < 3; i++) await s.page("newer");
  expect(s.items()).toHaveLength(320);
  expect(s.items()[0]?.id).toBe("h4680");
  expect(s.items().at(-1)?.id).toBe("h4999");
  expect(s.hasNewer()).toBe(false);

  await s.revealMatch({ threadId: "t-long", itemId: "h1", snippet: "" });
  expect(s.match()?.itemId).toBe("h1");
  expect(s.items()[0]?.id).toBe("h0");
  expect(s.hasOlder()).toBe(false);
  expect(s.hasNewer()).toBe(true);
});

test("switching threads discards a pending page from the previous view", async () => {
  const s = await start("t-long");
  const previous = s.page("older");
  await s.select("t-pay");
  await previous;
  expect(s.loadedId()).toBe("t-pay");
  expect(s.items().some((item) => item.id === "h4840")).toBe(false);
  expect(s.paging()).toBe(false);
});

test("PR merge refuses a moved head and checks that fail after confirmation", async () => {
  const s = await start("t-pay");
  await until(() => s.connection() === "connected");
  const pr = s.details()!.pullRequests[0]!;
  const moved = "9".repeat(40);
  s.details.update((d) => d && { ...d, pullRequests: [{ ...pr, headSha: moved }] });
  expect(await s.mergePullRequest("t-pay", pr, pr.headSha)).toBe(false);
  s.details.update((d) => d && {
    ...d,
    pullRequests: [{ ...pr, checks: [{ name: "Callback tests", state: "failed" }] }],
  });
  expect(await s.mergePullRequest("t-pay", pr, pr.headSha)).toBe(false);
  expect(s.pullRequest(pr)?.state).toBe("open");
});

test("a steer is sent with the run it was planned for, and a replaced run rejects it as stale_run", async () => {
  // The source swaps the run after the store's own check, as a relay could: the steer must carry
  // `expectedRun`, be rejected, and leave the draft, the quote and the reason behind.
  class Swapping extends FakeDataSource {
    seen: (string | null | undefined)[] = [];
    override async steer(threadId: string, text: string, attachments?: PendingAttachment[], expectedRun?: string | null) {
      this.seen.push(expectedRun);
      await this.interrupt(threadId);
      await this.sendMessage(threadId, "新的一轮");
      return super.steer(threadId, text, attachments, expectedRun);
    }
  }
  const source = new Swapping({ connectDelayMs: 0, tokensPerSecond: 400 });
  const s = createStore(source);
  await s.load();
  await s.select("t-sync");
  await s.submit("先看日志");
  await until(() => s.generating() && s.live() !== null);
  const run = s.live()!.id;
  s.quotes.set([quote]);
  s.draft.set("改一下");
  await s.submit("改一下");
  expect(source.seen).toEqual([run]);
  expect(s.heldNotice()).toBe("要插话的那一轮已经结束，消息没有发送");
  expect(s.draft()).toBe("改一下");
  expect(s.quotes()).toEqual([quote]);
  expect(userTexts(s)).not.toContain("> sign.py L90–92\n\n改一下");
  expect(s.items().some((i) => i.kind === "user" && i.steer)).toBe(false);
});

test("a steer from older history takes the run from the snapshot outside the timeline window", async () => {
  class Recording extends FakeDataSource {
    seen: (string | null | undefined)[] = [];
    override async threads() {
      const threads = await super.threads();
      return threads.sort((a, b) => Number(b.id === "t-pay") - Number(a.id === "t-pay"));
    }
    override async steer(threadId: string, text: string, attachments?: PendingAttachment[], expectedRun?: string | null) {
      this.seen.push(expectedRun);
      return super.steer(threadId, text, attachments, expectedRun);
    }
  }
  const source = new Recording({ connectDelayMs: 0, tokensPerSecond: 20 });
  // Start before subscribing so the run is known only from the snapshot of the search hit.
  await until(() => source.connection() === "connected");
  const continuation = await source.continueImportedThread("t-long", "native");
  if (!continuation.ok) throw new Error(continuation.reason);
  const { threadId } = continuation;
  await source.sendMessage(threadId, "开始一轮");
  const { run } = await source.thread(threadId);
  const s = createStore(source);
  await s.load();
  expect(s.loadedId()).toBe("t-pay");
  await s.revealMatch({ threadId, itemId: "h1", snippet: "" });
  expect(s.hasNewer()).toBe(true);
  expect(s.generating()).toBe(true);
  expect(s.items().some((i) => i.kind === "assistant" && i.streaming)).toBe(false);
  await s.submit("插一句");
  expect(typeof run).toBe("string");
  expect(source.seen).toEqual([run]);
  expect(s.heldNotice()).toBeNull();
  expect(s.draft()).toBe("");
});

test("jumping to the latest page keeps a held reply to a subtask outside the window", async () => {
  class Padded extends FakeDataSource {
    constructor() {
      super({ connectDelayMs: 0, tokensPerSecond: 400 });
      const items = this["items"](this["get"]("t-sync"));
      for (let i = 0; i < 300; i++) items.push({ kind: "user", id: `pad${i}`, md: `填充 ${i}` });
    }
  }
  const s = createStore(new Padded());
  await s.load();
  await s.select("t-sync");
  await s.revealMatch({ threadId: "t-sync", itemId: "sync-st1", snippet: "" });
  expect(s.hasNewer()).toBe(true);
  for (const a of s.attachments()) s.removeAttachment(a.id);
  await s.addAttachments([{ id: "shot", name: "shot.png", bytes: 1_000, kind: "image", status: "uploading", progress: 0 }]);
  s.replyTarget.set(target);
  s.draft.set("看这张");
  const sending = s.sendWhenUploaded("看这张", false);
  await s.select("t-sync"); // 回到最新消息: the subtask is no longer in the window
  expect(s.items().some((i) => i.id === "sync-st1")).toBe(false);
  await sending;
  await until(() => s.waitingSend() === null);
  expect(s.heldNotice()).toBeNull();
  await until(() => s.draft() === "" || s.heldNotice() !== null);
  expect(s.heldNotice()).toBeNull();
});

test("store routes live-only command actions through the data source with the selected thread", async () => {
  const calls: unknown[] = [];
  const track = async (...args: unknown[]) => { calls.push(args); };
  const source = Object.assign(new FakeDataSource({ connectDelayMs: 0 }), {
    commandActions: {
      createThread: async (input: unknown) => { await track(input); return "thr_created"; },
      promoteQueued: track,
      retryQueued: track,
      answer: track,
      provideSecret: track,
      declineSecret: track,
      deleteSecret: track,
    },
  });
  const store = createStore(source);
  await store.select("t-sync");
  const input = { machineId: "dev_demo", projectId: "prj_demo", runtime: "codex" };
  expect(await store.createThread(input)).toBe("thr_created");
  await store.provideSecret("itm_secret", "fixture", "file");
  await store.select("t-pay");
  await store.declineSecret("itm_other");
  expect(calls).toEqual([[input], ["t-sync", "itm_secret", "fixture", "file"], ["t-pay", "itm_other"]]);
});

test("an unverified subtask reply leaves its draft and exposes a visible failure", async () => {
  const failure = Object.assign(new Error("Unverified"), { code: "unverified_subtask" });
  const source = Object.assign(new FakeDataSource({ connectDelayMs: 0 }), {
    replyToSubtask: async () => { throw failure; },
  });
  const store = createStore(source);
  await store.select("t-sync");
  store.setReplyDraft(target.subtaskId, "待回复");
  const thrown = await store.replyToSubtask(target.subtaskId, "待回复").catch((error: unknown) => error);
  expect(thrown).toBe(failure);
  expect(store.replyDrafts()[target.subtaskId]).toBe("待回复");
  expect(store.subtaskReplyError()).toMatchObject({
    subtaskId: target.subtaskId, surface: "card", message: "无法验证子会话与此子任务的关联，回复未发送。",
  });
  await store.select("t-pay");
  expect(store.subtaskReplyError()).toBeNull();
});

test("keeps reference IDs and message text separate when a queued child reply carries a terminal snapshot", async () => {
  const s = await start();
  await s.submit("正在检查");
  s.replyTarget.set(target);
  expect(await s.addReference({ type: "terminal", sourceId: "terminal-output", range: [2, 3] })).toBe(true);
  const { ref, label } = s.quotes()[0]!;
  await s.queueOrSend("看这两行");
  expect(s.queued()[0]).toMatchObject({ text: "看这两行", refs: [{ ref, label }], replyTo: target });
  await until(() => (subtask(s, "sync-st1").replies ?? []).length > 0);
  const child = subtask(s, "sync-st1");
  expect(child.replies).toMatchObject([{ text: "看这两行", refs: [], links: [{ ref, label }] }]);
  expect(child.body).toContain("已收到 1 条引用快照");
  expect(await s.source.readRef({ ref: ref!, range: [3, 3] })).toMatchObject({ text: "✓ accepts UTF-8 signatures", range: [3, 3] });
});

test("quotes only the selected message and accepts a reference-only send", async () => {
  const s = await start();
  const message = s.items().find((item) => item.kind === "user")!;
  s.selectMessageText(message.id, "同步一下 main");
  await s.quoteMessage("another-item");
  expect(s.quotes()).toEqual([]);
  await s.quoteMessage(message.id);
  const { ref, label } = s.quotes()[0]!;
  await s.submit("");
  const sent = s.items().find((item) => item.kind === "user" && item.md === "");
  expect(sent).toMatchObject({ refs: [{ ref, label }] });
  expect(s.quotes()).toEqual([]);
  await s.openReference({ ref: ref!, label });
  expect(s.referencePreview()?.content).toEqual({ type: "message_text", text: "同步一下 main" });
  await s.select("t-pay");
  expect(s.referencePreview()).toBeNull();
});

test("opens previews on demand and an older read cannot overwrite a newer preview", async () => {
  const source = new FakeDataSource();
  const s = createStore(source);
  await s.load();
  const reads: string[] = [];
  const pending = new Map<string, (text: string) => void>();
  source.readRef = ({ ref }) => {
    reads.push(ref);
    return new Promise((resolve) => pending.set(ref, (text) => resolve({ type: "message_text", text })));
  };
  expect(reads).toEqual([]);
  const first = s.openReference({ ref: "first", label: "First" });
  const second = s.openReference({ ref: "second", label: "Second" });
  pending.get("second")!("newer");
  await second;
  pending.get("first")!("older");
  await first;
  expect(reads).toEqual(["first", "second"]);
  expect(s.referencePreview()?.content).toMatchObject({ text: "newer" });
});

test("blocks live reference picking in imported history and reads historical snapshots", async () => {
  const source = new FakeDataSource();
  const s = createStore(source);
  await s.load();
  let sourceReads = 0;
  let referenceWrites = 0;
  source.previewSource = async () => {
    sourceReads++;
    return { type: "file_range", text: "Historical attachment" };
  };
  source.createReference = async () => {
    referenceWrites++;
    return { ref: "unexpected", label: "Unexpected" };
  };
  source.readRef = async () => ({ type: "message_text", text: "Historical snapshot" });

  await s.select("t-imp-retry");
  s.openTerminal("bottom"); // An imported thread is read-only, so the dock stays closed.
  expect(s.terminalOpen()).toBe(false);
  s.openFiles();
  const message = s.items().find((item) => item.kind === "user")!;
  s.openSource("readme");
  s.selectMessageText(message.id, message.md);
  await s.quoteMessage(message.id);
  expect(await s.addReference({ type: "terminal", sourceId: "terminal-output", range: [1, 1] })).toBe(false);
  expect(s.messageSelection()).toBeNull();
  expect(s.quotes()).toEqual([]);
  expect([sourceReads, referenceWrites]).toEqual([0, 0]);

  s.openSource("readme", true);
  await until(() => !!s.referencePreview()?.content);
  expect(s.referencePreview()?.content).toEqual({ type: "file_range", text: "Historical attachment" });
  await s.openReference({ ref: "snapshot", label: "Saved reference" });
  expect(s.referencePreview()?.content).toEqual({ type: "message_text", text: "Historical snapshot" });
});

test("reference image previews accept bounded snapshot bytes and refuse network URLs", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8_x8AAwMCAO-jR3sAAAAASUVORK5CYII";
  expect(referenceImageUri({ type: "image", mime: "image/png", base64url: png })).toMatch(/^data:image\/png;base64,/);
  expect(referenceImageUri({ type: "image", mime: "image/png", base64url: "https://example.test/tracker.png" })).toBeNull();
  expect(referenceImageUri({ type: "image", mime: "image/webp", base64url: png })).toBeNull();
});

test("only sends the active native binding and preserves the archive on repeated resume", async () => {
  const requests: NativeResume[] = [];
  const source = new FakeDataSource({ connectDelayMs: 0, nativeSessionAvailable: (session) => {
    requests.push(session);
    return true;
  } });
  await until(() => source.connection() === "connected");
  const store = createStore(source);
  await store.load();
  await store.select("t-imp-retry");
  const original = store.items();
  await store.submit("this must not reach the archive");
  expect(store.items()).toEqual(original);
  await store.continueImported("native");
  expect(requests).toEqual([{
    machineId: "mac-mini", provider: "claude", nativeThreadId: "aaaaaaaa-0000-4000-8000-000000000003",
    cwd: "/Users/demo/work/pay-gateway/.worktrees/retry", fork: true,
  }]);
  const resumed = store.selectedId();
  expect(resumed).not.toBe("t-imp-retry");
  expect(store.readOnly()).toBe(false);
  await store.select("t-imp-retry");
  await store.continueImported("native");
  expect(store.selectedId()).toBe(resumed);
  expect(requests).toHaveLength(1);
  expect((await source.timeline("t-imp-retry", 80)).map(row => row.item).reverse()).toEqual(original);
});

test("missing native session permits explicit handoff with recent message context", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400, nativeSessionAvailable: () => false });
  await until(() => source.connection() === "connected");
  const store = createStore(source);
  await store.load();
  await store.select("t-imp-retry");
  await store.continueImported("native");
  expect(store.selectedId()).toBe("t-imp-retry");
  expect(store.continueError()?.reason).toBe("session-unavailable");
  await store.continueImported("context");
  expect(store.summary()?.continuedFrom).toEqual({ threadId: "t-imp-retry", method: "context" });
  await store.submit("上次的间隔？");
  await until(() => !store.generating());
  expect(store.items().at(-1)).toMatchObject({ md: "上次我们讨论过：按指数退避：1、2、4、8 分钟，最多 6 次，之后进死信队列人工处理。" });
});

test("counts a completed streaming reply and ignores an interrupted one", async () => {
  const s = await start("t-pay");
  try {
    await s.submit("Complete a reply");
    await until(() => !s.generating());
    expect(s.replyCompletion()).toBe(1);

    await s.submit("Interrupt a reply");
    await until(() => s.generating());
    await s.interrupt();
    await until(() => !s.generating());
    expect(s.replyCompletion()).toBe(1);
  } finally {
    s.dispose();
  }
});


test("a split can save a verified binary attachment from its own loaded thread", async () => {
  const bytes = new Uint8Array([0, 255, 10, 13]);
  class BinarySource extends FakeDataSource {
    readonly reads: string[][] = [];
    async readAttachment(...ids: [string, string, string]) {
      this.reads.push(ids);
      return { bytes, name: "capture.bin", mime: "application/octet-stream" };
    }
  }
  const source = new BinarySource({ connectDelayMs: 0 });
  const saved: unknown[][] = [];
  const main = createStore(source, undefined, undefined, undefined, async (name, data) => {
    saved.push([name, ...data]);
    return true;
  });
  const split = createStore(source, undefined, main);
  try {
    await main.load();
    await main.select("t-sync");
    await split.select("t-pay");
    expect(split.canExportAttachment).toBe(true);
    expect(await split.exportAttachment("item", "attachment")).toBe("saved");
    expect(source.reads).toEqual([["t-pay", "item", "attachment"]]);
    expect(saved).toEqual([["capture.bin", 0, 255, 10, 13]]);
  } finally {
    split.dispose();
    main.dispose();
  }
});

test("imported history joins the group of its project, ordered by its original time", async () => {
  const source = new FakeDataSource({ connectDelayMs: 0 });
  const threads = await source.threads();
  const groups = projectGroups(threads);
  expect(groups.some((group) => group.key.startsWith("t3:"))).toBe(false);
  const pay = groups.find((group) => group.key === "pay-gateway@mac-mini")!;
  expect(pay.name).toBe("pay-gateway");
  const known = ["t-pay", "t-sign", "t-long", "t-imp-claude", "t-imp-retry", "t-imp-refund", "t-imp-unbound"];
  expect(pay.threads.map((thread) => thread.id).filter((id) => known.includes(id))).toEqual(known);
  const core = groups.find((group) => group.key === "pay-core@dev-vm")!;
  expect(core.threads.map((thread) => thread.id).filter((id) => id === "t-sync" || id === "t-imp-codex")).toEqual(["t-sync", "t-imp-codex"]);
  // A thread without a project, imported or not, falls under its machine's 无项目.
  const claude = threads.find((thread) => thread.id === "t-imp-claude")!;
  const loose = projectGroups([{ ...claude, id: "t-loose", location: { ...claude.location, project: "", projectId: undefined } }]);
  expect(loose).toHaveLength(1);
  expect(loose[0]!.name).toBe("无项目");
  expect(loose[0]!.machineId).toBe("mac-mini");
  expect(loose[0]!.threads.map((thread) => thread.id)).toEqual(["t-loose"]);
  // Scratch threads (§5.2.1), summarized from real `project: null` headers, group per machine under 临时目录 with a key
  // that neither 无项目 (imported history without a project) nor a project literally named 临时目录 can share.
  const fromHeader = (id: string, project: unknown) => summarize(id, "mac-mini",
    [{ item: "itm_thread", kind: "thread", status: "completed", ts: 1, data: { runtime: "claude", project } }]);
  const named = fromHeader("t-named", { id: "prj_named", name: "临时目录", path: "/work/named" });
  const mixed = projectGroups([fromHeader("t-scratch-1", null), fromHeader("t-scratch-2", null), named,
    { ...claude, id: "t-loose", location: { ...claude.location, project: "", projectId: undefined } }]);
  expect(mixed.map(group => group.key).sort()).toEqual(["@mac-mini", "prj_named@mac-mini", "scratch:mac-mini"]);
  expect(mixed.find(group => group.key === "scratch:mac-mini")).toMatchObject({ name: "临时目录", machineId: "mac-mini" });
  expect(mixed.find(group => group.key === "scratch:mac-mini")!.threads.map(thread => thread.id).sort()).toEqual(["t-scratch-1", "t-scratch-2"]);
  expect(mixed.find(group => group.key === "@mac-mini")).toMatchObject({ name: "无项目" });
  expect(mixed.find(group => group.key === "@mac-mini")!.threads.map(thread => thread.id)).toEqual(["t-loose"]);
  // A registered project named 临时目录 still gets its own empty group next to the scratch one.
  const registered = withRegisteredProjects(projectGroups([fromHeader("t-scratch-1", null)]),
    [{ id: "prj_other", machineId: "mac-mini", name: "临时目录", remote: null, branch: null, runtimes: ["Claude Code"], lastUsedAt: null }]);
  expect(registered.map(group => group.key)).toEqual(["scratch:mac-mini", "临时目录@mac-mini"]);
  // An unknown original time sorts by the thread's own last activity.
  const undated = { ...claude, id: "t-unknown", updatedAt: Date.now(), imported: { ...claude.imported!, data: { ...claude.imported!.data, importedFrom: { ...claude.imported!.data.importedFrom, createdAt: 0, updatedAt: 0 } } } };
  const [first] = projectGroups([claude, undated as unknown as typeof claude]);
  expect(first!.threads.map((thread) => thread.id)).toEqual(["t-unknown", "t-imp-claude"]);
});

test("one guard per request: a request being decided is claimed once, by the card or by the batch", async () => {
  const s = await start("t-pay");
  expect(s.deciding("itm_x")).toBe(false);
  expect(s.claimDecision("itm_x")).toBe(true);
  expect(s.deciding("itm_x")).toBe(true);
  // A second claim (the batch while a card decides, or the card while the batch signs) is refused.
  expect(s.claimDecision("itm_x")).toBe(false);
  expect(s.claimDecision("itm_y")).toBe(true);
  s.releaseDecision("itm_x");
  expect(s.deciding("itm_x")).toBe(false);
  expect(s.claimDecision("itm_x")).toBe(true);
});

test("the bottom terminal opens only on request and closes for good when its thread is left", async () => {
  const s = createStore(new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400 }));
  await s.load();
  expect(s.terminalOpen()).toBe(false);
  await s.select("t-pay");
  // Selecting a thread, a terminal becoming available and a run starting leave it closed.
  expect(s.terminalEntry()).toBe(true);
  expect(s.terminalOpen()).toBe(false);
  expect(s.terminal()).toBeDefined();
  expect(s.terminalOpen()).toBe(false);
  s.toggleTerminal();
  expect(s.terminalOpen()).toBe(true);
  await s.select("t-berth");
  expect(s.terminalOpen()).toBe(false);
  await s.submit("跑一下回调测试");
  expect(s.terminalOpen()).toBe(false);
  // Back on the first thread: not reopened.
  await s.select("t-pay");
  expect(s.terminalOpen()).toBe(false);
  s.toggleTerminal();
  expect(s.terminalOpen()).toBe(true);
  // The new-thread page and back: not reopened.
  s.view.set("new");
  expect(s.terminalOpen()).toBe(false);
  s.view.set("thread");
  expect(s.terminalOpen()).toBe(false);
  s.toggleTerminal();
  expect(s.terminalOpen()).toBe(true);
  s.toggleTerminal();
  expect(s.terminalOpen()).toBe(false);
  // Any other screen closes it too.
  s.toggleTerminal();
  s.view.set("machines");
  s.view.set("thread");
  expect(s.terminalOpen()).toBe(false);
});

test("a search hit inside a closed warning row opens the row", async () => {
  const warning = (id: string, text: string) => ({ kind: "notice" as const, id, tone: "warning" as const, icon: "alert" as const, title: text, body: "", code: "configWarning" });
  const store = createStore(new FakeDataSource({
    connectDelayMs: 0,
    timelineFixture: (thread, items) => thread === "t-pay" ? [...items, warning("w-a", "Fixture warning A"), warning("w-b", "Fixture warning B")] : items,
  }));
  await store.load();
  await store.select("t-pay");
  await until(() => store.displayItems().some(row => row.kind === "warning_group"));
  const group = store.displayItems().find(row => row.kind === "warning_group")!;
  expect(group.id).toBe("warnings:w-a");
  expect(store.expanded().has(group.id)).toBe(false);
  // The hit is the second warning, not the row's own id: the row opens so the text is on screen.
  store.reveal("w-b");
  expect(store.expanded().has(group.id)).toBe(true);
  expect(store.highlight()).toBe("w-b");
  // A hit on a row that is already open does not close it.
  store.reveal("w-a");
  expect(store.expanded().has(group.id)).toBe(true);
});

test("C4: retryFailedMessage succeeds via detached recovery staging after user replaces or clears live draft, preserving the new draft intact", async () => {
  const f = draftSendFixture();
  const store = f.newStore(f.journal, false);
  const thread = "t-pay";
  const original = "Original message that failed";
  const replacement = "Brand new draft typed by user";
  try {
    await store.select(thread);
    store.draft.set(original);
    const firstSend = store.submit(original).catch((error: unknown) => error);
    await until(() => f.submitted.length === 1);
    const firstCmd = f.submitted[0]!;
    const failedItemId = userMessageItemId(firstCmd);
    // Server definitively rejects the first attempt -> failed echo row appears in timeline.
    expect(await f.reject(firstCmd, thread, "unavailable")).toBe("handled");
    expect((await firstSend) instanceof Error).toBe(true);
    await until(() => store.canRetryMessage(failedItemId));
    expect(store.draft()).toBe(original);

    // User types a completely different draft in the composer before clicking Retry on the failed row!
    store.draft.set(replacement);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await f.journal.read(thread)).toBe(replacement);

    // Retrying must NOT fail with `draft_unavailable` and must preserve `replacement` intact!
    const retryPromise = store.retryFailedMessage(failedItemId);
    await until(() => f.submitted.length === 2);
    const secondCmd = f.submitted[1]!;
    const secondBody = openCommand(secondCmd, { list: f.list, me: mini }).body;
    expect(secondBody).toMatchObject({ op: "send", thread, text: original });
    expect(store.draft()).toBe(replacement);
    expect(await f.journal.read(thread)).toBe(replacement);

    // Accept the retried command: retry returns true, recovery cleans up, and new draft remains untouched.
    expect(await f.accept(secondCmd, thread)).toBe("handled");
    expect(await retryPromise).toBe(true);
    await until(() => store.unresolvedDrafts().length === 0);
    expect(store.draft()).toBe(replacement);
    expect(await f.journal.read(thread)).toBe(replacement);
    expect(await f.journal.recoveryCopies(thread)).toEqual([]);
  } finally {
    store.dispose();
    f.client.close();
  }
});

test("C4: detached retry keeps recovery copy on unconfirmed timeout without mutating the user's new draft", async () => {
  const f = draftSendFixture();
  const store = f.newStore(f.journal, false);
  const thread = "t-pay";
  const original = "Retry message that times out";
  const replacement = "User kept typing here";
  try {
    await store.select(thread);
    store.draft.set(original);
    const firstSend = store.submit(original).catch((error: unknown) => error);
    await until(() => f.submitted.length === 1);
    const firstCmd = f.submitted[0]!;
    const failedItemId = userMessageItemId(firstCmd);
    expect(await f.reject(firstCmd, thread, "unavailable")).toBe("handled");
    await firstSend;
    await until(() => store.canRetryMessage(failedItemId));

    store.draft.set(replacement);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const retryPromise = store.retryFailedMessage(failedItemId);
    await until(() => f.submitted.length === 2);
    const secondCmd = f.submitted[1]!;
    const secondReceipt = resultCommandId(secondCmd);
    // Simulate unconfirmed delivery (timeout)
    f.client.expire(secondCmd.id);
    expect(await retryPromise).toBe(false);
    await until(() => store.unresolvedDrafts().includes(secondReceipt));
    expect(await store.unresolvedDraftText(secondReceipt)).toBe(original);
    expect(store.draft()).toBe(replacement);
    expect(await f.journal.read(thread)).toBe(replacement);
  } finally {
    store.dispose();
    f.client.close();
  }
});

test("pull and image-quote controls follow what the source can do", async () => {
  const fake = new FakeDataSource({ connectDelayMs: 0 });
  const full = createStore(fake);
  expect(full.canFetchFile).toBe(true);
  expect(full.canCreateImageReference).toBe(true);

  const source = new FakeDataSource({ connectDelayMs: 0 });
  Object.defineProperty(source, "fetchFile", { value: undefined });
  const live = createStore(Object.assign(source, { commandActions: {} }) as unknown as FakeDataSource);
  // A signed (live) source has no pull operation and no image capture: both controls are hidden, nothing throws.
  expect(live.canFetchFile).toBe(false);
  expect(live.canCreateImageReference).toBe(false);
  await live.select("t-media");
  await live.fetchFile("media-a1", "f-bin");
});

test("busy refusal on sendMessage automatically retries once via queue without bouncing the draft", async () => {
  const calls: string[] = [];
  const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400 });
  Object.assign(source, {
    sendMessage: async (_threadId: string, text: string) => {
      calls.push(`send:${text}`);
      throw new CommandOutcomeError({ replyTo: "cmd_busy", at: 1, outcome: "rejected", reason: "busy" });
    },
    queue: async (_threadId: string, text: string) => {
      calls.push(`queue:${text}`);
    },
  });
  const s = createStore(source);
  try {
    await s.load();
    await s.select("t-sync");
    s.draft.set("并发发送");
    await s.submit("并发发送");
    expect(calls).toEqual(["send:并发发送", "queue:并发发送"]);
    expect(s.draft()).toBe("");
    expect(s.heldNotice()).toBeNull();
    expect(s.queuedEchoes().map((q) => q.md)).toEqual(["并发发送"]);
  } finally {
    s.dispose();
  }
});

test("steer auto-recovers smoothly when the target run ends or is unmapped instead of bouncing the draft", async () => {
  // Case 1: target run ends milliseconds before steer reaches the source -> falls back to sendMessage.
  {
    const calls: string[] = [];
    const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400 });
    const realSend = source.sendMessage.bind(source);
    Object.assign(source, {
      steer: async (threadId: string, text: string) => {
        calls.push(`steer:${text}`);
        await source.interrupt(threadId);
        throw new StaleRunError();
      },
      sendMessage: async (threadId: string, text: string) => {
        calls.push(`send:${text}`);
        return realSend(threadId, text);
      },
    });
    const s = createStore(source);
    try {
      await s.load();
      await s.select("t-sync");
      await s.submit("第一轮");
      await until(() => s.generating());
      calls.length = 0;

      s.draft.set("紧接着发");
      await s.submit("紧接着发");
      expect(calls).toEqual(["steer:紧接着发", "send:紧接着发"]);
      expect(s.draft()).toBe("");
      expect(s.heldNotice()).toBeNull();
    } finally {
      s.dispose();
    }
  }

  // Case 2: active run is still present but unmapped (throws StaleRunError while generating) -> falls back to queue.
  {
    const calls: string[] = [];
    const source = new FakeDataSource({ connectDelayMs: 0, tokensPerSecond: 400 });
    Object.assign(source, {
      steer: async (_threadId: string, text: string) => {
        calls.push(`steer:${text}`);
        throw new StaleRunError();
      },
      queue: async (_threadId: string, text: string) => {
        calls.push(`queue:${text}`);
      },
    });
    const s = createStore(source);
    try {
      await s.load();
      await s.select("t-sync");
      await s.submit("仍在运行");
      await until(() => s.generating());
      calls.length = 0;

      s.draft.set("未拿到runId时插话");
      await s.submit("未拿到runId时插话");
      expect(calls).toEqual(["steer:未拿到runId时插话", "queue:未拿到runId时插话"]);
      expect(s.draft()).toBe("");
      expect(s.heldNotice()).toBeNull();
      expect(s.queuedEchoes().map((q) => q.md)).toEqual(["未拿到runId时插话"]);
    } finally {
      s.dispose();
    }
  }
});

test("createIsolatedLocalModeStore metaSync works in QuickJS without structuredClone", async () => {
  const settings = new Map<string, unknown>();
  const base = {
    getSetting: async (_acc: string | null, key: string) => settings.get(key) ?? null,
    setSetting: async (_acc: string | null, key: string, value: unknown) => {
      if (value === null) settings.delete(key);
      else settings.set(key, value);
    },
  };
  const store = createIsolatedLocalModeStore(base, "qjs-meta:");
  const acc = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const tid = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const key = `meta.resume.v0:${tid}`;
  expect(await store.getSetting(acc, key)).toBeNull();
  const s1 = { revision: 1, cursor: { seq: 0, hash: "" }, pending: [{ digest: "d1", text: "{}" }], receipts: [] };
  await store.applyProjection({ metaSync: [{ account: acc, thread: tid, revision: 0, value: s1 as never }] });
  const got = await store.getSetting(acc, key) as typeof s1;
  expect(got).toEqual(s1);
  // Returned copy is isolated from stored state
  got.pending.push({ digest: "d2", text: "{}" });
  expect((await store.getSetting(acc, key) as typeof s1).pending).toHaveLength(1);
});
