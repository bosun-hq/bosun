import { describe, expect, test } from "bun:test";
import { DeviceList, Keyring, threadKey } from "@bosun/identity";
import { b64u, buildRecord, genesisHash, type MetaEnvelope, type RecordBody } from "@bosun/protocol";
import { Ledger, DEFAULT_MAX_IN_MEMORY_THREADS } from "../../apps/client/src/data/ledger";
import { LiveSession, DEFAULT_MAX_EAGER_FOLLOW_THREADS } from "../../apps/client/src/data/live-session";
import {
  DEFAULT_MAX_HOT_THREADS,
  RecordProjection,
  type ProjectionStore,
} from "../../apps/client/src/data/record-projection";
import { PR_SNAPSHOT_ITEM } from "../../apps/client/src/data/pull-requests";
import { comparePosition, type DataEvent, type Position, type ThreadSummary, type TimelineItem } from "../../apps/client/src/data/types";
import {
  createIsolatedLocalModeStore,
  DEFAULT_LOCAL_STORE_MAX_HOT_THREADS,
} from "../../apps/client/src/enrollment/local-session";
import type { ClientIdentityPort } from "../../apps/client/src/identity";
import { account, ACTIVE, fixtureEntries, mini } from "../../packages/identity/src/fixture";

type Batch = Parameters<ProjectionStore["applyProjection"]>[0];
type Row = NonNullable<Batch["records"]>[number];
type Head = NonNullable<Batch["cursors"]>[number];

class MemoryProjectionStore implements ProjectionStore {
  readonly headers = new Map<string, NonNullable<Batch["threads"]>[number]>();
  readonly records = new Map<string, Row>();
  readonly cursors = new Map<string, Head>();
  readonly metaEnvelopes = new Map<string, MetaEnvelope>();
  fail = false;
  timelineReads = 0;

  async applyProjection(batch: Batch) {
    if (this.fail) throw new Error("synthetic write failure");
    for (const header of batch.threads ?? []) this.headers.set(header.id, header);
    for (const row of batch.records ?? []) this.records.set(`${row.threadId}/${row.itemId}`, row);
    for (const cursor of batch.cursors ?? []) this.cursors.set(`${cursor.threadId}/${cursor.epoch}`, cursor);
    for (const envelope of batch.metaEnvelopes ?? []) this.metaEnvelopes.set(envelope.sig, envelope);
  }

  async listThreads() {
    return [...this.headers.values()];
  }

  async threadState(threadId: string) {
    return {
      cursors: [...this.cursors.values()].filter((cursor) => cursor.threadId === threadId),
    };
  }

  async timeline(id: string, before: Position | null, limit: number, visibleOnly = false) {
    this.timelineReads++;
    return [...this.records.values()]
      .filter(
        (row) =>
          row.threadId === id &&
          (!visibleOnly ||
            (!["thread", "run", "snapshot", "run_progress"].includes(row.item.kind) &&
              row.itemId !== PR_SNAPSHOT_ITEM)),
      )
      .filter((row) => !before || comparePosition(row, before) < 0)
      .sort((a, b) => comparePosition(b, a))
      .slice(0, limit);
  }

  async timelineAfter() {
    return [];
  }

  async timelineAround(id: string, itemId: string) {
    const item = this.records.get(`${id}/${itemId}`);
    return item?.threadId === id ? { item, older: [], newer: [] } : null;
  }

  async search() {
    return [];
  }

  async searchThread() {
    return [];
  }
}

function makeThreadContext(machine = mini) {
  const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
  const { thread, key } = threadKey({ list, writer: machine });
  const keyring = new Keyring(thread.thread);
  keyring.add(key);
  const context = { list, keyring };
  const writer = { deviceId: machine.device, signingSeed: machine.sign.seed };
  let seq = 0;
  let prev = genesisHash();
  const sign = (body: RecordBody) => {
    seq += 1;
    const envelope = buildRecord({
      thread: thread.thread,
      epoch: 0,
      seq,
      prev,
      body,
      threadKey: { id: key.key, key: key.secret },
      writer,
    });
    prev = envelope.hash;
    return envelope;
  };
  return { thread: thread.thread, machine, context, sign };
}

function makeMemorySettings() {
  const map = new Map<string, string>();
  return {
    getSetting: async (_scope: string | null, key: string) => map.get(key) ?? null,
    setSetting: async (_scope: string | null, key: string, value: string | null) => {
      if (value === null) map.delete(key);
      else map.set(key, value);
    },
  };
}

function threadHeaderBody(title: string, extraData: Record<string, unknown> = {}): RecordBody {
  return {
    item: "itm_thread",
    kind: "thread",
    status: "completed",
    ts: Date.now(),
    data: {
      machine: mini.device,
      title,
      runtime: "fake",
      project: { id: "prj_demo", path: "/tmp/demo", title: "demo" },
      cwd: "/tmp/demo",
      model: "fake-1",
      ...extraData,
    },
  };
}

describe("Client Memory Diet & RecordProjection Optimization", () => {
  test("RecordProjection enforces Top-5 hot-thread LRU eviction while preserving sidebar/status metadata and rehydrating cleanly with monotonic rev", async () => {
    expect(DEFAULT_MAX_HOT_THREADS).toBe(5);
    const store = new MemoryProjectionStore();
    const contexts = new Map<string, ReturnType<typeof makeThreadContext>>();
    const events: DataEvent[] = [];

    const projection = new RecordProjection(
      store,
      undefined,
      undefined,
      { maxHotThreads: 5 },
    );
    projection.subscribe((event) => events.push(event));

    const threadIds: string[] = [];
    for (let i = 0; i < 8; i++) {
      const ctx = makeThreadContext();
      contexts.set(ctx.thread, ctx);
      threadIds.push(ctx.thread);
      if (i === 0) projection.setActiveThread(ctx.thread);

      await projection.applyRecord(ctx.sign(threadHeaderBody(`Thread ${i}`)).envelope, ctx.context);
      await projection.applyRecord(
        ctx.sign({
          item: `itm_u_${i}`,
          kind: "user_message",
          status: "completed",
          ts: 1000 + i,
          data: { text: `prompt ${i}` },
        }).envelope,
        ctx.context,
      );
      if (i === 1) {
        // Make thread 1 actively running so we verify status() stays accurate even after eviction!
        await projection.applyRecord(
          ctx.sign({
            item: "itm_run_1",
            kind: "run",
            status: "running",
            ts: 2000,
            data: { run: "run_1", model: "fake-1" },
          }).envelope,
          ctx.context,
        );
      } else {
        await projection.applyRecord(
          ctx.sign({
            item: `itm_a_${i}`,
            kind: "assistant_message",
            status: "completed",
            ts: 1500 + i,
            data: { text: `answer ${i}` },
          }).envelope,
          ctx.context,
        );
      }
    }

    const activeId = threadIds[0]!;
    const runningId = threadIds[1]!;
    const coldIdleId = threadIds[2]!;

    // Hot set is strictly bounded to 5, pinning the active thread AND prioritizing the running thread over idle background threads!
    expect(projection.hotThreadCount()).toBe(5);
    expect(projection.isThreadHot(activeId)).toBe(true);
    expect(projection.isThreadHot(runningId)).toBe(true);
    expect(projection.isThreadHot(coldIdleId)).toBe(false);
    expect(projection.isThreadHot(threadIds[3]!)).toBe(false);
    expect(projection.isThreadHot(threadIds[4]!)).toBe(false);

    // Lightweight metadata for evicted threads remains 100% accurate without re-hydrating!
    const readsBeforeMetaCheck = store.timelineReads;
    const allThreads = await projection.threads();
    expect(allThreads).toHaveLength(8);
    expect(allThreads.find((t) => t.id === coldIdleId)?.title).toBe("Thread 2");
    expect(projection.committedWriter(coldIdleId)).toBe(mini.device);
    expect(projection.committedTerminalThread(coldIdleId)?.project).toBe("prj_demo");
    expect(projection.committedRecord(coldIdleId, "itm_thread")?.kind).toBe("thread");
    expect(projection.status().running.some((r) => r.threadId === runningId)).toBe(true);
    expect(store.timelineReads).toBe(readsBeforeMetaCheck);

    // Also verify Pass 2 eviction: even if 5 more threads become running (6 running total + 1 active),
    // hotThreadCount stays <= 5 and an evicted running thread STILL stays in status().running!
    for (let j = 3; j < 8; j++) {
      const rCtx = contexts.get(threadIds[j]!)!;
      await projection.applyRecord(
        rCtx.sign({
          item: `itm_run_${j}`,
          kind: "run",
          status: "running",
          ts: 3000 + j,
          data: { run: `run_${j}`, model: "fake-1" },
        }).envelope,
        rCtx.context,
      );
    }
    expect(projection.hotThreadCount()).toBe(5);
    expect(projection.isThreadHot(activeId)).toBe(true);
    expect(projection.isThreadHot(runningId)).toBe(false);
    expect(projection.status().running.some((r) => r.threadId === runningId)).toBe(true);

    // Record the last emitted seq for coldIdleId before re-selecting it
    const seqBeforeReload = Math.max(
      ...events
        .filter((e): e is Extract<DataEvent, { type: "thread" }> => e.type === "thread" && e.summary.id === coldIdleId)
        .map((e) => e.seq),
    );

    // Re-selecting / opening an evicted thread reloads cleanly from store and stays bounded at <= 5 hot threads
    projection.setActiveThread(coldIdleId);
    const snap = await projection.thread(coldIdleId);
    expect(snap.summary.id).toBe(coldIdleId);
    expect(snap.summary.title).toBe("Thread 2");
    expect(store.timelineReads).toBeGreaterThan(readsBeforeMetaCheck);
    expect(projection.isThreadHot(coldIdleId)).toBe(true);
    expect(projection.hotThreadCount()).toBe(5);
    // Monotonic rev: never regresses below previously emitted seq
    expect(snap.seq).toBeGreaterThanOrEqual(seqBeforeReload);

    // Committing a new record to the rehydrated thread advances seq strictly past seqBeforeReload
    const coldCtx = contexts.get(coldIdleId)!;
    await projection.applyRecord(
      coldCtx.sign({
        item: "itm_a_2_followup",
        kind: "assistant_message",
        status: "completed",
        ts: 9000,
        data: { text: "followup after reload" },
      }).envelope,
      coldCtx.context,
    );
    const seqAfterReload = Math.max(
      ...events
        .filter((e): e is Extract<DataEvent, { type: "thread" }> => e.type === "thread" && e.summary.id === coldIdleId)
        .map((e) => e.seq),
    );
    expect(seqAfterReload).toBeGreaterThan(seqBeforeReload);
    const page = await projection.timeline(coldIdleId, 20);
    expect(page.some((r) => r.item.id === "itm_a_2_followup")).toBe(true);
  });

  test("RecordProjection.commit incremental fast-path matches fresh hydration across 120+ records, updates, runs, notices, and rolls back cleanly on persistence error", async () => {
    const store = new MemoryProjectionStore();
    const ctx = makeThreadContext();
    const projection = new RecordProjection(store);

    await projection.applyRecord(ctx.sign(threadHeaderBody("Fast-Path Thread")).envelope, ctx.context);
    await projection.applyRecord(
      ctx.sign({
        item: "itm_run_1",
        kind: "run",
        status: "running",
        ts: 100,
        data: { run: "run_1", model: "model-a" },
      }).envelope,
      ctx.context,
    );

    // Commit 110 messages + in-place updates + settings_changed notice + run completion
    for (let i = 1; i <= 55; i++) {
      await projection.applyRecord(
        ctx.sign({
          item: `itm_u_${i}`,
          kind: "user_message",
          status: "completed",
          ts: 1000 + i * 2,
          data: { text: `user message ${i}` },
        }).envelope,
        ctx.context,
      );
      await projection.applyRecord(
        ctx.sign({
          item: `itm_a_${i}`,
          kind: "assistant_message",
          status: i % 10 === 0 ? "running" : "completed",
          ts: 1000 + i * 2 + 1,
          data: { text: `assistant message ${i}` },
        }).envelope,
        ctx.context,
      );
    }

    // Update earlier items in-place (exercises binary-search / non-tail patch path)
    await projection.applyRecord(
      ctx.sign({
        item: "itm_a_10",
        kind: "assistant_message",
        status: "completed",
        ts: 5000,
        data: { text: "assistant message 10 finalized" },
      }).envelope,
      ctx.context,
    );
    await projection.applyRecord(
      ctx.sign({
        item: "itm_notice_1",
        kind: "notice",
        status: "completed",
        ts: 5050,
        data: { kind: "settings_changed", model: "model-b", text: "Switched model" },
      }).envelope,
      ctx.context,
    );
    await projection.applyRecord(
      ctx.sign({
        item: "itm_run_1",
        kind: "run",
        status: "completed",
        ts: 5100,
        data: { run: "run_1", model: "model-b" },
      }).envelope,
      ctx.context,
    );

    // Compare live incrementally maintained projection against a brand-new RecordProjection loaded from disk/store
    const fresh = new RecordProjection(store);
    const liveSnap = await projection.thread(ctx.thread);
    const freshSnap = await fresh.thread(ctx.thread);
    expect(liveSnap.summary).toEqual(freshSnap.summary);
    expect(liveSnap.run).toEqual(freshSnap.run);

    const liveTimeline = await projection.timeline(ctx.thread, 200);
    const freshTimeline = await fresh.timeline(ctx.thread, 200);
    expect(liveTimeline.map((r) => [r.item.id, r.position])).toEqual(
      freshTimeline.map((r) => [r.item.id, r.position]),
    );

    // Transactional rollback when store.applyProjection fails: no full-Map clone, exact revert!
    const preFailTimeline = await projection.timeline(ctx.thread, 200);
    store.fail = true;
    await expect(
      projection.applyRecord(
        ctx.sign({
          item: "itm_should_rollback",
          kind: "assistant_message",
          status: "completed",
          ts: 9999,
          data: { text: "must not survive failure" },
        }).envelope,
        ctx.context,
      ),
    ).rejects.toThrow("synthetic write failure");
    store.fail = false;

    expect(projection.committedRecord(ctx.thread, "itm_should_rollback")).toBeUndefined();
    const postFailTimeline = await projection.timeline(ctx.thread, 200);
    expect(postFailTimeline.map((r) => r.item.id)).toEqual(preFailTimeline.map((r) => r.item.id));
  });

  test("Ledger bounds hot threads to Top-5, compacts cold threads while keeping interactive regression guards, and caps items per hot thread", () => {
    expect(DEFAULT_MAX_IN_MEMORY_THREADS).toBe(5);
    const ledger = new Ledger({ maxHotThreads: 5, maxItemsPerThread: 20 });

    const makeSummary = (id: string): ThreadSummary => ({
      id,
      title: `T-${id}`,
      location: { machineId: "m1", runtime: "Claude Code", project: "demo", path: "/tmp/demo", branch: "main", model: "fake-1", mode: "自动" },
      updatedAt: 1000,
      badge: null,
      messageCount: 1,
      waiting: [],
      subtasks: [],
    });

    // Pin t0 as active and push 25 non-interactive items + 1 interactive approval item
    ledger.setActiveThread("t0");
    const approval0 = {
      kind: "approval" as const,
      id: "apr_0",
      state: "approved" as const,
      type: "command" as const,
      who: "Claude Code",
      cwd: "/tmp/demo",
      reason: "run command",
      command: "echo hi",
    };
    expect(ledger.event("t0", approval0, 1)).toEqual(approval0);
    for (let i = 1; i <= 25; i++) {
      ledger.event("t0", { kind: "assistant", id: `msg_${i}`, md: `body ${i}`, streaming: false }, i + 1);
    }
    // Hot thread item cap enforced while interactive guard stays preserved
    expect(ledger.itemCount("t0")).toBeLessThanOrEqual(20);
    // Attempting to regress apr_0 back to pending must be refused
    expect(ledger.event("t0", { ...approval0, state: "pending" }, 999)).toBeNull();

    // Push non-interactive + interactive items across 7 more threads t1..t7
    for (let t = 1; t <= 7; t++) {
      const tid = `t${t}`;
      ledger.updateMetadata(tid, "summary", makeSummary(tid), 1);
      ledger.event(
        tid,
        { kind: "approval", id: `apr_${t}`, state: "approved", type: "command", who: "Claude Code", cwd: "/tmp/demo", reason: "run", command: "ls" },
        1,
      );
      for (let m = 0; m < 10; m++) {
        ledger.event(tid, { kind: "assistant", id: `m_${t}_${m}`, md: `text ${m}`, streaming: false }, m + 2);
      }
    }

    // Active t0 + 4 newest threads remain hot (total <= 5)
    expect(ledger.hotThreadCount()).toBeLessThanOrEqual(5);
    expect(ledger.itemCount("t0")).toBeGreaterThan(1);

    // Cold thread t1 dropped all 10 non-interactive messages, retaining only its 1 interactive approval guard & metadata!
    expect(ledger.itemCount("t1")).toBe(1);
    expect(ledger.metadata("t1", "summary")?.title).toBe("T-t1");
    expect(
      ledger.event(
        "t1",
        { kind: "approval", id: "apr_1", state: "pending", type: "command", who: "Claude Code", cwd: "/tmp/demo", reason: "run", command: "ls" },
        999,
      ),
    ).toBeNull();

    // retireThread drops all entries and metadata cleanly
    ledger.retireThread("t1");
    expect(ledger.itemCount("t1")).toBe(0);
    expect(ledger.metadata("t1", "summary")).toBeUndefined();
  });

  test("LiveSession defers following idle background threads past maxEagerFollowThreads on startup and follows on demand when selected", async () => {
    expect(DEFAULT_MAX_EAGER_FOLLOW_THREADS).toBe(12);
    const store = createIsolatedLocalModeStore(makeMemorySettings(), "live:", { maxHotThreads: 5 });

    // Prepare 5 cached threads in the local store:
    // - thr_urgent: running thread (must follow eagerly)
    // - thr_inbox: incoming_tasks inbox (must follow eagerly)
    // - thr_recent_1, thr_recent_2: 2 newest idle threads (within maxEagerFollowThreads: 2 -> follow eagerly)
    // - thr_old_idle: oldest idle background thread (must be deferred on startup, then followed on demand!)
    const tUrgent = makeThreadContext();
    const tInbox = makeThreadContext();
    const tRecent1 = makeThreadContext();
    const tRecent2 = makeThreadContext();
    const tOldIdle = makeThreadContext();
    const all = [tUrgent, tInbox, tRecent1, tRecent2, tOldIdle];
    const byId = new Map(all.map((c) => [c.thread, c]));

    const seedHeader = (
      id: string,
      updatedAt: number,
      extraHeader: Record<string, unknown> = {},
      cachedIndex: Record<string, unknown> = {},
    ) => ({
      id,
      machineId: mini.device,
      projectId: "prj_demo",
      header: {
        item: "itm_thread",
        kind: "thread",
        status: "completed",
        data: { title: id, runtime: "fake", project: "prj_demo", projectName: "demo", ...extraHeader },
        cachedIndex: { updatedAt, ...cachedIndex },
      },
      unread: 0,
      pinned: false,
      archived: false,
      preserveLocalFlags: false,
    });

    await store.applyProjection({
      threads: [
        seedHeader(tUrgent.thread, 100, {}, { status: { badge: "running", waiting: [], subtasks: [] } }),
        seedHeader(tInbox.thread, 50, { purpose: "incoming_tasks" }),
        seedHeader(tRecent1.thread, 500),
        seedHeader(tRecent2.thread, 400),
        seedHeader(tOldIdle.thread, 10),
      ],
      records: [
        {
          threadId: tOldIdle.thread,
          itemId: "itm_thread",
          epoch: 1,
          seq: 1,
          item: threadHeaderBody("Old Idle Thread"),
          searchable: "Old Idle Thread",
        },
      ],
      cursors: all.map((c) => ({ threadId: c.thread, epoch: 0, seq: 1, headHash: b64u(genesisHash()) })),
    });

    const list = DeviceList.verify(fixtureEntries().entries.slice(0, ACTIVE), { account: account.account });
    const fakeIdentity = {
      status: "ready",
      account: account.account,
      deviceId: mini.device,
      checkpoint: () => list.checkpoint(),
      subscribe: () => () => {},
      pause: () => {},
      syncDeviceList: async () => {},
      connectToken: () => "tok_test",
      discoveryDirectory: () => ({ key: "k0", machines: [mini.device] }),
      grantCursor: () => 5,
      hydratedThreads: () => all.map((c) => c.thread),
      writerRevocation: () => undefined,
      recordContext: (thread: string) => byId.get(thread)!.context,
      cachedMetaContext: (thread: string) => byId.get(thread)!.context,
      metaContext: (thread: string) => byId.get(thread)!.context,
      currentList: () => list,
      acceptGrant: async () => {},
      advanceGrantCursor: async () => {},
    } as unknown as ClientIdentityPort;

    const sent: Array<Record<string, unknown>> = [];

    const openSocket = (() => {
      const sock = {
        readyState: 0,
        bufferedAmount: 0,
        onopen: null as (() => void) | null,
        onmessage: null as ((ev: { data: string }) => void) | null,
        onerror: null as (() => void) | null,
        onclose: null as ((ev: { code: number; reason: string }) => void) | null,
        send(raw: string) {
          const msg = JSON.parse(raw) as Record<string, unknown>;
          sent.push(msg);
          const deliver = (payload: Record<string, unknown>) =>
            queueMicrotask(() => sock.onmessage?.({ data: JSON.stringify(payload) }));
          if (msg.t === "hello") {
            deliver({ v: 0, t: "welcome", account: account.account, device: mini.device, online: [mini.device] });
          } else if (msg.t === "grants") {
            deliver({ v: 0, t: "grants_end", to: mini.device, after: msg.after, count: 0, next: msg.after, more: false });
          } else if (msg.t === "discs") {
            deliver({ v: 0, t: "discs_end", account: account.account, count: 0, next: "", more: false });
          }
        },
        close() {
          sock.readyState = 3;
        },
      };
      queueMicrotask(() => {
        sock.readyState = 1;
        sock.onopen?.();
      });
      return sock as unknown as WebSocket;
    }) as NonNullable<ConstructorParameters<typeof LiveSession>[0]["openSocket"]>;

    const issues: unknown[] = [];
    const session = new LiveSession({
      identity: fakeIdentity,
      store,
      url: "ws://127.0.0.1:9",
      token: "tok_test",
      allowInsecureLoopback: true,
      openSocket,
      onIssue: (issue) => issues.push(issue),
      maxEagerFollowThreads: 4,
      maxHotThreads: 2,
    });

    try {
      session.start();
      // Wait for welcome + grants_end microtasks/async plan to complete
      await new Promise((r) => setTimeout(r, 40));
      expect(issues).toEqual([]);

      const followedOnStartup = new Set(
        sent.filter((m) => m.t === "sub" && typeof m.thread === "string").map((m) => m.thread as string),
      );
      expect(followedOnStartup.has(tUrgent.thread)).toBe(true);
      expect(followedOnStartup.has(tInbox.thread)).toBe(true);
      expect(followedOnStartup.has(tRecent1.thread)).toBe(true);
      expect(followedOnStartup.has(tRecent2.thread)).toBe(true);
      expect(followedOnStartup.has(tOldIdle.thread)).toBe(false);
      expect(session.isDeferredFollow(tOldIdle.thread)).toBe(true);
      expect(session.deferredFollowCount()).toBe(1);

      // Opening the deferred idle thread promotes it on demand!
      const snap = await session.source.thread(tOldIdle.thread);
      await new Promise((r) => setTimeout(r, 20));
      expect(snap.summary.id).toBe(tOldIdle.thread);
      expect(session.isDeferredFollow(tOldIdle.thread)).toBe(false);
      expect(session.deferredFollowCount()).toBe(0);
      expect(sent.some((m) => m.t === "sub" && m.thread === tOldIdle.thread)).toBe(true);
      // A cold start restores the visible conversation from disk before the
      // socket is ready. Its signed grant is last in the hydration order.
      session.stop();
      sent.length = 0;
      const second = new LiveSession({
        identity: fakeIdentity, store, url: "ws://127.0.0.1:9", token: "tok_test",
        allowInsecureLoopback: true, openSocket, maxEagerFollowThreads: 4,
        maxHotThreads: 2, onIssue: issue => issues.push(issue),
      });
      try {
        await second.source.thread(tOldIdle.thread);
        second.start();
        for (let i = 0; i < 100 && sent.filter(m => m.t === "sub").length < 4; i++)
          await new Promise(resolve => setTimeout(resolve, 5));
        const order = sent.filter(m => m.t === "sub").map(m => m.thread);
        expect(order[0]).toBe(tOldIdle.thread);
        expect(order.filter(id => id === tOldIdle.thread)).toHaveLength(1);
        expect(order).toContain(tInbox.thread);
        expect(order).toContain(tUrgent.thread);
        expect(issues).toEqual([]);
      } finally { second.stop(); }
    } finally {
      session.stop();
    }
  });

  test("createIsolatedLocalModeStore drops duplicate searchable text, bounds sortedCache to LRU cap, preserves pure in-memory data, and evicts cold records when evictable=true", async () => {
    expect(DEFAULT_LOCAL_STORE_MAX_HOT_THREADS).toBe(5);

    // 1. Default pure in-memory mode (evictable: false): never loses unrecoverable records,
    //    yet derives search lazily without storing duplicate searchable strings and bounds sortedCache to maxHotThreads.
    const inMem = createIsolatedLocalModeStore(makeMemorySettings(), "inmem:", { maxHotThreads: 3 });
    for (let i = 0; i < 6; i++) {
      const tid = `thr_mem_${i}`;
      await inMem.applyProjection({
        threads: [{ id: tid, machineId: "m1", projectId: "p1", header: { title: `T${i}` }, unread: 0, pinned: false, archived: false, preserveLocalFlags: false }],
        records: [
          {
            threadId: tid,
            itemId: `itm_${i}`,
            epoch: 1,
            seq: 1,
            item: {
              item: `itm_${i}`,
              kind: "assistant_message",
              status: "completed",
              ts: 1000 + i,
              data: { text: `needle-alpha-${i} unique payload` },
            },
            // Even when caller passes a searchable copy, RecordBody rows drop it and derive lazily
            searchable: `needle-alpha-${i} unique payload`,
          },
        ],
        cursors: [{ threadId: tid, epoch: 1, seq: 1, headHash: `h_${i}` }],
      });
    }

    // Search still works lazily across all 6 threads
    const hits = await inMem.search("needle-alpha-0", 10) as Array<{ threadId: string }>;
    expect(hits).toHaveLength(1);
    expect(hits[0]!.threadId).toBe("thr_mem_0");
    const threadHits = await inMem.searchThread("thr_mem_4", "needle-alpha-4", 10);
    expect(threadHits).toHaveLength(1);

    // Querying timeline on all 6 threads bounds sortedCache to 3 while preserving all 6 record maps
    for (let i = 0; i < 6; i++) {
      const rows = await inMem.timeline(`thr_mem_${i}`, null, 20);
      expect(rows).toHaveLength(1);
    }
    expect(inMem.sortedCacheCount()).toBe(3);
    expect(inMem.hotRecordThreadCount()).toBe(6);

    // 2. Evictable mode (evictable: true): evicts cold thread records beyond maxHotThreads while keeping lightweight headers
    const evicted: string[] = [];
    const bounded = createIsolatedLocalModeStore(makeMemorySettings(), "evict:", {
      maxHotThreads: 3,
      evictable: true,
      onEvictThread: (tid) => evicted.push(tid),
    });
    bounded.setActiveThread("thr_ev_0");

    for (let i = 0; i < 6; i++) {
      const tid = `thr_ev_${i}`;
      await bounded.applyProjection({
        threads: [{ id: tid, machineId: "m1", projectId: "p1", header: { title: `Ev${i}` }, unread: 0, pinned: false, archived: false, preserveLocalFlags: false }],
        records: [
          {
            threadId: tid,
            itemId: `itm_${i}`,
            epoch: 1,
            seq: 1,
            item: { item: `itm_${i}`, kind: "user_message", status: "completed", ts: 100 + i, data: { text: `msg ${i}` } },
            searchable: "",
          },
        ],
        cursors: [{ threadId: tid, epoch: 1, seq: 1, headHash: `he_${i}` }],
      });
    }

    expect(bounded.hotRecordThreadCount()).toBe(3);
    expect(bounded.recordCount("thr_ev_0")).toBe(1); // active thread pinned
    expect(evicted).toEqual(["thr_ev_1", "thr_ev_2", "thr_ev_3"]);
    expect(bounded.recordCount("thr_ev_1")).toBe(0);
    // All 6 lightweight thread headers remain intact for the sidebar!
    expect((await bounded.listThreads())).toHaveLength(6);

    // commitThreadDeletions cleans up headers, records, cursors, and sorted caches
    await bounded.commitThreadDeletions!("acc_test", {
      after: 0,
      next: 1,
      entries: [{ digest: "d0", marker: { thread: "thr_ev_0" } as never }],
    });
    expect(bounded.recordCount("thr_ev_0")).toBe(0);
    expect((await bounded.listThreads() as Array<{ id: string }>).some((h) => h.id === "thr_ev_0")).toBe(false);
  });

  test("createIsolatedLocalModeStore persists metaSync revisions, enforces CAS/replaceProofs, cleans up on delete, and resets cleanly on fresh instance", async () => {
    const sharedSettings = makeMemorySettings();
    const store = createIsolatedLocalModeStore(sharedSettings, "local-meta:");
    const account = "acc_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const thread = "thr_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const key = `meta.resume.v0:${thread}`;

    // Initially empty
    expect(await store.getSetting(account, key)).toBeNull();

    // Queue revision 0 -> 1 with pending proof (matches ThreadMetadataSync.queue)
    const state1 = {
      revision: 1,
      cursor: { seq: 0, hash: "" },
      pending: [{ digest: "d1", text: "{\"v\":0,\"t\":\"meta\"}" }],
      receipts: [],
    };
    await store.applyProjection({
      metaSync: [{ account, thread, revision: 0, value: state1 as never }],
    });
    expect(await store.getSetting(account, key)).toEqual(state1);

    // Revision conflict rejects atomically without mutating stored state or metaEnvelopes
    await expect(store.applyProjection({
      metaEnvelopes: [{ thread, sig: "sig_bad" } as never],
      metaSync: [{ account, thread, revision: 0, value: { ...state1, revision: 1 } as never }],
    })).rejects.toThrow();
    expect((await store.threadState(thread, true) as { metaEnvelopes: unknown[] }).metaEnvelopes).toHaveLength(0);

    // Revision 1 -> 2 commits metaEnvelope and advances cursor
    const state2 = {
      revision: 2,
      cursor: { seq: 1, hash: "h1" },
      pending: [],
      receipts: [],
    };
    await store.applyProjection({
      metaEnvelopes: [{ thread, sig: "sig_1" } as never],
      metaSync: [{ account, thread, revision: 1, value: state2 as never }],
    });
    expect(await store.getSetting(account, key)).toEqual(state2);
    expect((await store.threadState(thread, true) as { metaEnvelopes: unknown[] }).metaEnvelopes).toHaveLength(1);

    // replaceProofs wipes old metaEnvelopes before inserting replacements
    const state3 = {
      revision: 3,
      cursor: { seq: 2, hash: "h2" },
      pending: [],
      receipts: [],
    };
    await store.applyProjection({
      metaEnvelopes: [{ thread, sig: "sig_2" } as never],
      metaSync: [{ account, thread, revision: 2, value: state3 as never, replaceProofs: true }],
    });
    const afterReplace = (await store.threadState(thread, true) as { metaEnvelopes: Array<{ sig: string }> }).metaEnvelopes;
    expect(afterReplace.map((e) => e.sig)).toEqual(["sig_2"]);

    // Fresh store instance (simulating app restart) starts at empty cursor matching in-memory metaEnvelopes
    // so local-relay replays persisted local_relay_meta without hitting meta_recovery!
    const restarted = createIsolatedLocalModeStore(sharedSettings, "local-meta:");
    expect(await restarted.getSetting(account, key)).toBeNull();

    // Thread deletion removes metaSync state as well
    await store.commitThreadDeletions!(account, {
      after: 0,
      next: 1,
      entries: [{ digest: "del_1", marker: { thread } as never }],
    });
    expect(await store.getSetting(account, key)).toBeNull();
  });
});
