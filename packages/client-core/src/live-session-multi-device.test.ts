import { afterEach, describe, expect, test } from "bun:test";
import {
  addEntry,
  buildCommand,
  buildGrant,
  commitThreadKey,
  createAccount,
  createDevice,
  DeviceList,
  deviceSigner,
  genesisEntry,
  joinRequest,
  newKey,
  newThread,
  openCommand,
  revokeEntry,
  signThreadDeleted,
  type DeviceIdentity,
} from "@bosun/identity";
import {
  b64u,
  fromB64u,
  buildFrame,
  buildMeta,
  buildRecord,
  genesisHash,
  type FrameBody,
  type MetaUpdate,
  type RecordBody,
} from "@bosun/protocol";
import { MemoryDeviceKeyStore, MemoryLocalStore, saveDeviceKeys, WebLiveSession } from "./index.ts";

type Wire = Record<string, unknown>;

const sessions: WebLiveSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

/** One account with two clients and a writer machine, behind a relay that stores and pages like `apps/api`. */
async function createAccountHarness() {
  const { keys } = createAccount();
  const phone = createDevice("client");
  const laptop = createDevice("client");
  const machine = createDevice("machine");
  const list = DeviceList.verify([genesisEntry(keys, joinRequest(phone, keys.account), Date.now())], {
    account: keys.account,
  });
  for (const device of [laptop, machine]) {
    list.append(addEntry(list, deviceSigner(phone), joinRequest(device, keys.account), Date.now()));
  }
  const thr = newThread(keys.account, machine.device);
  const k1 = newKey(thr.thread);
  const k2 = newKey(thr.thread, { key: "k2", fromEpoch: 1 });
  let key = k1;
  let epoch = 0;
  let seq = 0;
  let prev = genesisHash();
  let frameN = 0;
  const boot = b64u(new Uint8Array(16).fill(3));
  const records: { epoch: number; seq: number; raw: Wire }[] = [];
  const metas: Wire[] = [];
  const grantedKeys = [k1];
  const sockets = new Set<RelaySocket>();
  const received: { from: string; msg: Wire }[] = [];
  const mailbox = new Map<string, Wire>();
  const deletions: Wire[] = [];
  let onCommand: ((envelope: Wire, socket: RelaySocket) => void) | null = null;

  const grantFor = (material: typeof k1, to: DeviceIdentity) => {
    const sealer = list.isActive(machine.device) ? machine : laptop;
    return buildGrant(commitThreadKey(material, thr, machine), { id: to.device, box: to.box.publicKey }, sealer, list) as unknown as Wire;
  };

  class RelaySocket {
    readyState: number = WebSocket.OPEN;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;

    constructor(readonly device: DeviceIdentity) {
      sockets.add(this);
      queueMicrotask(() => this.onopen?.());
    }

    push(payload: Wire) {
      if (this.readyState === WebSocket.OPEN) this.onmessage?.({ data: JSON.stringify(payload) });
    }

    send(raw: string) {
      const msg = JSON.parse(raw) as Wire;
      received.push({ from: this.device.device, msg });
      switch (msg.t) {
        case "hello":
          return this.push({ v: 0, t: "challenge", nonce: b64u(new Uint8Array(32).fill(7)), relay: "ws://127.0.0.1:49997", at: Date.now() });
        case "auth":
          this.push({ v: 0, t: "welcome", online: [this.device.device, machine.device], threadDelete: true });
          for (const envelope of mailbox.values()) if (envelope.to === this.device.device) this.push(envelope);
          return;
        case "ack":
          mailbox.delete(String(msg.id));
          return;
        case "devs":
          for (const entry of list.entries) this.push(entry as unknown as Wire);
          return this.push({ v: 0, t: "devs_end", more: false });
        case "grants": {
          const after = msg.after as number;
          for (const material of grantedKeys.slice(after)) this.push(grantFor(material, this.device));
          return this.push({ v: 0, t: "grants_end", next: grantedKeys.length, more: false });
        }
        case "thread_deletions": {
          const after = msg.after as number;
          const entries = deletions.slice(after);
          return this.push({ v: 0, t: "thread_deletions_page", id: msg.id, after, next: after + entries.length, head: deletions.length, entries });
        }
        case "discs":
          return this.push({ v: 0, t: "discs_end", more: false });
        case "sub": {
          const from = { epoch: (msg.epoch as number) ?? 0, seq: (msg.after as number) ?? 0 };
          const page = records.filter(r => r.epoch > from.epoch || (r.epoch === from.epoch && r.seq > from.seq));
          for (const record of page) this.push(record.raw);
          this.push({ v: 0, t: "page_end", thread: thr.thread, more: false });
          for (const meta of metas) this.push(meta);
          return;
        }
        case "cmd":
          return onCommand?.(msg, this);
      }
    }

    drop() {
      this.readyState = WebSocket.CLOSED;
      sockets.delete(this);
      this.onclose?.({ code: 1006, reason: "network" });
    }

    close() {
      this.readyState = WebSocket.CLOSED;
      sockets.delete(this);
    }
  }

  const broadcast = (payload: Wire) => {
    for (const socket of [...sockets]) socket.push(payload);
  };

  const h = {
    thread: thr.thread,
    phone,
    laptop,
    machine,
    received,
    /** Appends to the relay log without delivering, as when the reader is offline or the delivery is lost. */
    append(body: Partial<RecordBody> & { item: string; kind: string }) {
      seq += 1;
      const built = buildRecord({
        thread: thr.thread,
        epoch,
        seq,
        prev,
        threadKey: { id: key.key, key: key.secret },
        writer: { deviceId: machine.device, signingSeed: machine.sign.seed },
        body: { status: "completed", ts: Date.now(), data: {}, ...body } as RecordBody,
      });
      prev = built.hash;
      const raw = built.envelope as unknown as Wire;
      records.push({ epoch, seq, raw });
      return raw;
    },
    publish(body: Partial<RecordBody> & { item: string; kind: string }) {
      const raw = h.append(body);
      broadcast(raw);
      return raw;
    },
    header(data: Wire = {}, ts = Date.now()) {
      return h.append({
        item: "itm_thread",
        kind: "thread",
        ts,
        data: { title: "记录标题", machine: machine.device, runtime: "codex", mode: "read_only", model: "gpt-5", project: { id: "prj_1", name: "bosun", path: "/p" }, ...data },
      });
    },
    text(item: string, text: string, status: RecordBody["status"] = "completed") {
      return { item, kind: "assistant_message", status, data: { text } } as const;
    },
    /** A device was revoked: the writer opens the next epoch under a new key. */
    rotate() {
      const headHash = b64u(prev);
      const upToSeq = seq;
      key = k2;
      epoch = 1;
      seq = 0;
      grantedKeys.push(k2);
      return h.append({
        item: "itm_snapshot_1",
        kind: "snapshot",
        data: { fromEpoch: 0, upToSeq, headHash, items: 0, state: { carry: true }, meta: { inline: [] } },
      });
    },
    frame(body: Wire) {
      broadcast(buildFrame({
        thread: thr.thread,
        key: { id: key.key, key: key.secret },
        author: { deviceId: machine.device, signingSeed: machine.sign.seed },
        body: { ...body, at: Date.now(), fctr: { boot, n: frameN++ } } as unknown as FrameBody,
      }) as unknown as Wire);
    },
    delta: (item: string, idx: number, text: string) => h.frame({ kind: "delta", item, part: "text", idx, text }),
    meta(field: string, value: unknown, author = laptop, wall = Date.now()) {
      const envelope = buildMeta({
        thread: thr.thread,
        key: { id: key.key, key: key.secret },
        author: { deviceId: author.device, signingSeed: author.sign.seed },
        update: { field, value, hlc: { wall, n: 0, dev: author.device } } as MetaUpdate,
      }) as unknown as Wire;
      metas.push(envelope);
      broadcast(envelope);
    },
    broadcast,
    /** The writer machine deletes the thread for good. */
    deleteThread() {
      const marker = signThreadDeleted(list, machine, thr.thread, thr.nonce, { epoch, seq, hash: b64u(prev) }) as unknown as Wire;
      deletions.push(marker);
      return marker;
    },
    /** The laptop removes the machine and vouches for the thread up to its current head, under these keys. */
    removeMachine(options: { cutoff?: boolean } = {}) {
      const known = epoch === 0 ? [k1] : [k1, k2];
      const cutoff = {
        thread: thr.thread, epoch, seq, hash: b64u(prev),
        keys: known.map(material => {
          const { commit, fromEpoch } = commitThreadKey(material, thr, machine);
          return { key: material.key, commit, fromEpoch };
        }),
      };
      const entry = revokeEntry(list, deviceSigner(laptop), machine.device, Date.now(), options.cutoff === false ? [] : [cutoff]);
      list.append(entry);
      return entry as unknown as Wire;
    },
    /** Signs another record in place of the last one, with the machine's own key. */
    rewriteLast(body: Partial<RecordBody> & { item: string; kind: string }) {
      prev = fromB64u(String(records.pop()!.raw.prev));
      seq -= 1;
      h.append(body);
    },
    /** Adds a device and grants it nothing. The entry is returned, not delivered. */
    addDevice(device: DeviceIdentity) {
      const entry = addEntry(list, deviceSigner(phone), joinRequest(device, keys.account), Date.now());
      list.append(entry);
      return entry as unknown as Wire;
    },
    /** The phone was never given the thread's first key. */
    forgetFirstKey: () => void grantedKeys.shift(),
    grantFirst: () => broadcast(grantFor(k1, phone)),
    grantLate: () => broadcast(grantFor(k2, phone)),
    onCommand(handler: typeof onCommand) {
      onCommand = handler;
    },
    reply(envelope: Wire, extra: Wire = {}) {
      const result = buildCommand({
        list,
        from: machine,
        to: String(envelope.from),
        id: `res_${String(envelope.id)}`,
        body: { op: "command_result", replyTo: envelope.id, outcome: "accepted", disposition: "applied", at: Date.now(), ...extra },
      }) as unknown as Wire;
      mailbox.set(String(result.id), result);
      for (const socket of sockets) if (socket.device.device === envelope.from) socket.push(result);
    },
    openBody: (envelope: Wire) => openCommand(envelope, { list, me: machine }).body as Wire,
    drop() {
      for (const socket of [...sockets]) socket.drop();
    },
    async connect(device: DeviceIdentity, localStore = new MemoryLocalStore(), options: { commandAckTimeoutMs?: number } = {}) {
      const keyStore = new MemoryDeviceKeyStore();
      await saveDeviceKeys(keyStore, device);
      const session = new WebLiveSession({
        relayUrl: "ws://127.0.0.1:49997/ws",
        accountId: keys.account,
        keyStore,
        localStore,
        allowInsecureLoopback: true,
        openSocket: () => new RelaySocket(device) as unknown as WebSocket,
        ...options,
      });
      sessions.push(session);
      await session.start();
      return session;
    },
    items: (session: WebLiveSession) => (session.thread(thr.thread)?.items ?? []).map(item => item.id),
    md(session: WebLiveSession, id: string) {
      const item = session.thread(thr.thread)?.items.find(entry => entry.id === id);
      return item && "md" in item ? item.md : undefined;
    },
  };
  return h;
}

async function until(predicate: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

const settle = () => Bun.sleep(40);

describe("record log across devices", () => {
  test("a device that was offline during a key rotation still gets every message", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "before"));
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("a1"));

    h.drop();
    h.rotate();
    h.append(h.text("a2", "written while the phone was offline"));
    await until(() => session.connection() === "connected");
    await until(() => h.items(session).includes("a2"));
    h.publish(h.text("a3", "live"));
    await until(() => h.items(session).includes("a3"));
    expect(h.items(session)).toEqual(["a1", "a2", "a3"]);
  });

  test("records that arrive before their new key are fetched once the grant lands", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    h.broadcast(h.rotate());
    h.publish(h.text("a1", "one"));
    h.publish(h.text("a2", "two"));
    await settle();
    h.grantLate();
    await until(() => h.items(session).includes("a2"));
    expect(h.items(session)).toEqual(["a1", "a2"]);
  });

  test("records under a key this device never got do not hide the ones it can read", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "unreadable here"));
    h.rotate();
    h.append(h.text("a2", "readable"));
    h.forgetFirstKey();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => h.items(session).includes("a2"));
    h.publish(h.text("a3", "live"));
    await until(() => h.items(session).includes("a3"));
    // The hole stays open in the store, so a later key can still fill it.
    expect((await store.threadState(h.thread)).cursor).toBeNull();
    h.grantFirst();
    await until(() => h.items(session).includes("a1"));
    expect(h.items(session)).toEqual(["a1", "a2", "a3"]);
  });

  test("a missing delivery is refetched instead of leaving a hole", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => h.items(session).includes("a1"));
    h.append(h.text("a2", "lost on the way"));
    h.publish(h.text("a3", "three"));
    await until(() => h.items(session).includes("a3"));
    expect(h.items(session)).toEqual(["a1", "a2", "a3"]);
    expect((await store.threadState(h.thread)).cursor).toMatchObject({ epoch: 0, seq: 4 });
  });

  test("a replayed older version never overwrites a newer one", async () => {
    const h = await createAccountHarness();
    h.header();
    const old = h.append(h.text("a1", "draft", "running"));
    h.append(h.text("a1", "final"));
    const session = await h.connect(h.phone);
    await until(() => h.md(session, "a1") === "final");
    h.broadcast(old);
    await settle();
    expect(h.md(session, "a1")).toBe("final");
  });

  test("two tabs sharing one local store both show messages sent while one was disconnected", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const first = await h.connect(h.phone, store);
    await until(() => first.thread(h.thread) !== undefined);
    h.drop();
    h.append(h.text("a1", "missed by the first tab"));
    const second = await h.connect(h.phone, store);
    await until(() => h.items(second).includes("a1"));
    await until(() => first.connection() === "connected");
    await until(() => h.items(first).includes("a1"));
  });

  test("a cache written by an older version, with a hole in it, repairs itself in order", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    h.append(h.text("a2", "skipped by the old version"));
    const last = h.append(h.text("a3", "three"));
    const store = new MemoryLocalStore();
    const seed = await h.connect(h.phone, store);
    await until(() => h.items(seed).includes("a3"));
    const { cursor, records, header } = await store.threadState(h.thread);
    seed.close();

    const { contiguous: _, ...legacyCursor } = cursor!;
    const old = new MemoryLocalStore();
    await old.applyProjection({ threads: [header!], records: records.filter(row => row.itemId !== "a2"), cursors: [legacyCursor] });
    const session = await h.connect(h.phone, old);
    expect(h.items(session)).toEqual(["a1", "a3"]);
    await until(() => h.items(session).includes("a2"));
    expect(h.items(session)).toEqual(["a1", "a2", "a3"]);
    await until(() => session.connection() === "connected");
    await settle();
    expect((await old.threadState(h.thread)).cursor).toMatchObject({ seq: last.seq, contiguous: true });
  });

  test("a cached head that is not in the relay's log is replaced by a full read", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const store = new MemoryLocalStore();
    const first = await h.connect(h.phone, store);
    await until(() => h.items(first).includes("a1"));
    const { cursor } = await store.threadState(h.thread);
    first.close();
    await store.applyProjection({ cursors: [{ ...cursor!, headHash: b64u(new Uint8Array(32).fill(9)) }] });
    h.append(h.text("a2", "two"));
    const second = await h.connect(h.phone, store);
    await until(() => h.items(second).includes("a2"));
    expect(h.items(second)).toEqual(["a1", "a2"]);
  });

  test("messages still show when local storage is full, and are fetched again after a restart", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => h.items(session).includes("a1"));
    await settle();
    const write = store.applyProjection.bind(store);
    const save = store.setSetting.bind(store);
    store.applyProjection = store.setSetting = async () => { throw new Error("QuotaExceededError"); };
    h.broadcast(h.rotate());
    h.publish(h.text("a2", "two"));
    h.grantLate();
    await until(() => h.items(session).includes("a2"));
    store.applyProjection = write;
    store.setSetting = save;
    h.publish(h.text("a3", "three"));
    await until(() => h.items(session).includes("a3"));
    session.close();
    const restarted = await h.connect(h.phone, store);
    await until(() => h.items(restarted).includes("a3"));
    expect(h.items(restarted)).toEqual(["a1", "a2", "a3"]);
  });
});

describe("what a device shows after a restart", () => {
  test("title, mode, model, parent and time come back from the cache without a relay", async () => {
    const h = await createAccountHarness();
    const ts = Date.now() - 86_400_000;
    h.header({ parentThread: "thr_parent" }, ts);
    const store = new MemoryLocalStore();
    const live = await h.connect(h.phone, store);
    await until(() => live.thread(h.thread)?.summary.location.model === "gpt-5");
    await settle();
    const before = live.thread(h.thread)!.summary;
    live.close();

    const cached = await h.connect(h.phone, store);
    const after = cached.thread(h.thread)!.summary;
    expect(after.location).toEqual(before.location);
    expect(after.parentThreadId).toBe("thr_parent");
    expect(after.updatedAt).toBe(ts);
  });

  test("an unnamed thread shows its first message as title, and its real workspace, on every device", async () => {
    const h = await createAccountHarness();
    h.header({ title: "" });
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    expect(session.thread(h.thread)?.summary.location.workspaceMode).toBe("main");
    h.publish({ item: "u1", kind: "user_message", ts: Date.now(), status: "completed", data: { text: "  你好  " } });
    h.publish({ item: "u2", kind: "user_message", ts: Date.now(), status: "completed", data: { text: "第二条" } });
    const workspace = (extra: Wire = {}) => h.publish({
      item: "itm_workspace",
      kind: "workspace",
      data: { id: h.thread, owner: h.machine.device, branch: `bosun/${h.thread}`, baseCommit: "a".repeat(40), pinned: false, state: "active", cleanAt: null, ...extra },
    });
    workspace();
    await until(() => session.thread(h.thread)?.summary.location.workspaceMode === "worktree");
    expect(session.thread(h.thread)?.summary.title).toBe("你好");
    expect(session.thread(h.thread)?.summary.localChanges).toBeUndefined();
    workspace({ dirty: false, unpushed: 2 });
    await until(() => session.thread(h.thread)?.summary.localChanges === true);
    workspace({ dirty: false, unpushed: 0 });
    await until(() => session.thread(h.thread)?.summary.localChanges === false);
  });

  test("a machine that goes away stops counting as running, and a message on its way starts to wait", async () => {
    const h = await createAccountHarness();
    h.header();
    h.publish({ item: "run_1", kind: "run", run: "run_1", status: "running", data: {} });
    const session = await h.connect(h.phone, new MemoryLocalStore());
    await until(() => session.thread(h.thread)?.summary.running === true);
    h.onCommand((envelope, socket) => socket.push({ v: 0, t: "queued", id: envelope.id }));
    const sent = session.sendMessage(h.thread, "还在吗");
    await settle();
    h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: false });
    await sent;
    expect(session.waitingMessages(h.thread).map(w => w.text)).toEqual(["还在吗"]);
    expect(session.thread(h.thread)?.summary).toMatchObject({ running: false, badge: null });
    h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: true });
    await until(() => session.thread(h.thread)?.summary.running === true);
  });

  test("a message for an offline machine waits, also over a restart, until the machine answers", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => session.thread(h.thread) !== undefined);
    const commands: Wire[] = [];
    h.onCommand((envelope, socket) => {
      commands.push(envelope);
      socket.push({ v: 0, t: "queued", id: envelope.id });
    });
    h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: false });
    await session.sendMessage(h.thread, "第一条");
    await session.sendMessage(h.thread, "第二条");
    expect(session.waitingMessages(h.thread).map(w => w.text)).toEqual(["第一条", "第二条"]);
    await settle();
    session.close();

    const restarted = await h.connect(h.phone, store);
    await until(() => restarted.thread(h.thread) !== undefined);
    expect(restarted.waitingMessages(h.thread)).toHaveLength(2);
    h.reply(commands[0]!);
    h.reply(commands[1]!, { outcome: "rejected", reason: "closed" });
    await until(() => restarted.waitingMessages(h.thread)[0]?.failed === true);
    const [refused, ...others] = restarted.waitingMessages(h.thread);
    expect([refused?.text, others.length]).toEqual(["第二条", 0]);
    await restarted.dismissWaitingMessage(h.thread, refused!.id);
    expect(restarted.waitingMessages(h.thread)).toEqual([]);

    // The machine cannot tell whether this one arrived.
    h.broadcast({ v: 0, t: "presence", device: h.machine.device, online: false });
    await restarted.sendMessage(h.thread, "第三条");
    h.reply(commands.at(-1)!, { outcome: "indeterminate", reason: "delivery_unknown" });
    await until(() => restarted.waitingMessages(h.thread)[0]?.unknown === true);
    const [unsure] = restarted.waitingMessages(h.thread);
    expect(unsure).not.toHaveProperty("failed");
    await restarted.dismissWaitingMessage(h.thread, unsure!.id);
    expect(restarted.waitingMessages(h.thread)).toEqual([]);
  });

  test("directory commands carry handles and an expiry, and are not sent again after a reconnect", async () => {
    const h = await createAccountHarness();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store, { commandAckTimeoutMs: 60 });
    await until(() => session.connection() === "connected");
    await settle();
    const machine = h.machine.device;
    const page = { folder: "A".repeat(24), names: ["work"], more: false, canAdd: false };
    const bodies: Wire[] = [];
    let reply: Wire = { projectFolders: page };
    h.onCommand(envelope => {
      const { ckpt: _, expiresAt, ...body } = h.openBody(envelope);
      if (expiresAt !== undefined) expect(Math.abs((expiresAt as number) - Date.now() - 30_000)).toBeLessThan(5_000);
      bodies.push({ ...body, expires: expiresAt !== undefined });
      // A clone is answered later than any other command is waited for.
      if (body.op === "project_clone") setTimeout(() => h.reply(envelope, reply), 120);
      else h.reply(envelope, reply);
    });
    expect(await session.browseFolders(machine)).toEqual(page);
    await session.browseFolders(machine, { folder: page.folder, child: 0 });
    reply = { projectFolders: { ...page, names: ["../etc"] } };
    await expect(session.browseFolders(machine, { folder: page.folder, next: true })).rejects.toMatchObject({ code: "invalid" });
    reply = { project: "prj_1" };
    expect(await session.addFolder(machine, page.folder)).toBe("prj_1");
    expect(await session.cloneProject(machine, { folder: page.folder, remote: "https://github.com/a/b.git", name: "b" })).toBe("prj_1");
    // An already registered directory is refused, and the refusal names its project.
    reply = { outcome: "rejected", reason: "duplicate", project: "prj_2" };
    expect(await session.addDiscovered(machine, "cand_x")).toBe("prj_2");
    reply = { outcome: "rejected", reason: "unknown_candidate" };
    await expect(session.addFolder(machine, page.folder)).rejects.toMatchObject({ code: "unknown_candidate" });
    expect(bodies.slice(0, 6)).toEqual([
      { op: "project_folders", expires: true },
      { op: "project_folders", folder: page.folder, child: 0, expires: true },
      { op: "project_folders", folder: page.folder, next: true, expires: true },
      { op: "project_folder_add", folder: page.folder, expires: true },
      { op: "project_clone", folder: page.folder, remote: "https://github.com/a/b.git", name: "b", expires: true },
      { op: "project_add", candidate: "cand_x", expires: false },
    ]);

    h.onCommand(null);
    const lost = session.addFolder(machine, page.folder).catch((err: { code: string }) => err.code);
    await settle();
    expect(await store.pendingCommands()).toEqual([]);
    expect(await lost).toBe("timeout");
  });

  test("a queued message sits where it was sent, in the same order on every device", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const live = await h.connect(h.phone, store);
    const user = (status: RecordBody["status"], text = "next") => ({
      item: "msg_q",
      kind: "user_message" as const,
      status,
      data: { text, origin: "user", delivery: "queue", ...(status === "completed" ? {} : { queue: { position: 1 } }) },
    });
    h.publish(user("pending"));
    await until(() => live.thread(h.thread)?.queued.length === 1);
    expect(h.items(live)).toEqual([]);
    h.publish(user("pending", "edited elsewhere"));
    await until(() => live.thread(h.thread)?.queued[0]?.text === "edited elsewhere");
    h.publish(h.text("a1", "previous answer"));
    h.publish(user("completed", "edited elsewhere"));
    h.publish(h.text("a2", "next answer"));
    await until(() => h.items(live).includes("a2"));
    expect(live.thread(h.thread)?.queued).toEqual([]);
    expect(h.items(live)).toEqual(["a1", "msg_q", "a2"]);

    const other = await h.connect(h.laptop);
    await until(() => h.items(other).includes("a2"));
    expect(h.items(other)).toEqual(["a1", "msg_q", "a2"]);
    live.close();
    const cached = await h.connect(h.phone, store);
    expect(h.items(cached)).toEqual(["a1", "msg_q", "a2"]);
  });

  test("a queued message removed on one device disappears from the others", async () => {
    const h = await createAccountHarness();
    h.header();
    const data = { text: "never mind", origin: "user", queue: { position: 1 } };
    h.append({ item: "msg_q", kind: "user_message", status: "pending", data });
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => session.thread(h.thread)?.queued.length === 1);
    h.publish({ item: "msg_q", kind: "user_message", status: "cancelled", data });
    await until(() => session.thread(h.thread)?.queued.length === 0);
    expect(h.items(session)).toEqual([]);
    session.close();
    const cached = await h.connect(h.phone, store);
    expect(cached.thread(h.thread)?.queued).toEqual([]);
    expect(h.items(cached)).toEqual([]);
  });
});

describe("streaming text on a second device", () => {
  test("a device that joins mid-reply follows it, and marks the text it missed", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "", "running"));
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("a1"));
    h.delta("a1", 5, "world");
    await settle();
    expect(h.md(session, "a1")).toBe("…world");
    h.frame({ kind: "delta_snapshot", item: "a1", part: "text", through: 5, text: "hello world" });
    h.delta("a1", 6, "!");
    await until(() => h.md(session, "a1") === "hello world!");
    // A snapshot behind the current text changes nothing.
    h.frame({ kind: "delta_snapshot", item: "a1", part: "text", through: 3, text: "hello" });
    await settle();
    expect(h.md(session, "a1")).toBe("hello world!");
    h.publish(h.text("a1", "hello world! Done."));
    await until(() => h.md(session, "a1") === "hello world! Done.");
  });

  test("two tabs of one device both show the whole reply", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "", "running"));
    const store = new MemoryLocalStore();
    const first = await h.connect(h.phone, store);
    const second = await h.connect(h.phone, store);
    await until(() => h.items(first).includes("a1") && h.items(second).includes("a1"));
    for (const [idx, text] of ["one ", "two ", "three"].entries()) h.delta("a1", idx, text);
    await until(() => h.md(first, "a1") === "one two three");
    await until(() => h.md(second, "a1") === "one two three");
  });

  test("a reconnect mid-reply keeps the text already shown", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "", "running"));
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("a1"));
    h.delta("a1", 0, "hello ");
    await until(() => h.md(session, "a1") === "hello ");
    h.drop();
    await until(() => session.connection() === "connected");
    await settle();
    h.delta("a1", 4, "tail");
    await settle();
    expect(h.md(session, "a1")).toBe("hello …tail");
  });
});

describe("metadata set on another device", () => {
  test("a rename shows here, survives a new thread header and a restart", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store);
    await until(() => session.thread(h.thread) !== undefined);
    h.meta("title", "在笔记本上改的名字");
    await until(() => session.thread(h.thread)?.summary.title === "在笔记本上改的名字");
    h.broadcast(h.header({ model: "gpt-6" }));
    await until(() => session.thread(h.thread)?.summary.location.model === "gpt-6");
    expect(session.thread(h.thread)?.summary.title).toBe("在笔记本上改的名字");
    session.close();
    const cached = await h.connect(h.phone, store);
    expect(cached.thread(h.thread)?.summary.title).toBe("在笔记本上改的名字");
    h.meta("title", null);
    await until(() => cached.thread(h.thread)?.summary.title === "记录标题");
  });

  test("a change sealed under a key this device receives later is applied once the key arrives", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    h.broadcast(h.rotate());
    h.meta("pinned", true);
    await settle();
    expect(session.thread(h.thread)?.summary.pinned).toBeFalsy();
    h.grantLate();
    await until(() => session.thread(h.thread)?.summary.pinned === true);
  });
});

describe("changes to the device list", () => {
  test("a rename by a device this one has not heard of yet is applied once its entry arrives", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    const tablet = createDevice("client");
    const entry = h.addDevice(tablet);
    h.meta("title", "平板改的名字", tablet);
    await settle();
    expect(session.thread(h.thread)?.summary.title).toBe("记录标题");
    h.broadcast(entry);
    await until(() => session.thread(h.thread)?.summary.title === "平板改的名字");
  });

  test("a key granted before the matching device entry arrives is kept", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    h.addDevice(createDevice("client"));
    h.broadcast(h.rotate());
    h.publish(h.text("a1", "after the rotation"));
    h.grantLate();
    await until(() => h.items(session).includes("a1"));
  });
});

describe("sending while the connection drops", () => {
  test("a send survives a reconnect under the same id, so it neither fails nor runs twice", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    const seen: Wire[] = [];
    h.onCommand((envelope, socket) => {
      seen.push(envelope);
      if (seen.length === 1) socket.drop();
      else h.reply(envelope, { disposition: "dispatched" });
    });
    await session.sendMessage(h.thread, "ship it");
    expect(seen.length).toBe(2);
    expect(seen[1]).toEqual(seen[0]!);
  });

  test("an unanswered send says the result is unknown instead of failed", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone, new MemoryLocalStore(), { commandAckTimeoutMs: 50 });
    await until(() => session.thread(h.thread) !== undefined);
    const error = await session.sendMessage(h.thread, "hi").catch(err => err as Error & { code?: string });
    expect(error).toMatchObject({ code: "delivery_unknown" });
  });

  test("a command the relay refuses fails at once with its reason and keeps the session", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    h.onCommand((envelope, socket) => socket.push({ v: 0, t: "error", code: "revoked_device", id: envelope.id }));
    const error = await session.sendMessage(h.thread, "hi").catch(err => err as Error & { code?: string });
    expect(error).toMatchObject({ code: "revoked_device" });
    expect(session.connection()).toBe("connected");
  });

  test("an answer does not wait behind a long catch-up", async () => {
    const h = await createAccountHarness();
    h.header();
    const store = new MemoryLocalStore();
    const session = await h.connect(h.phone, store, { commandAckTimeoutMs: 200 });
    await until(() => session.thread(h.thread) !== undefined);
    await settle();
    const write = store.applyProjection.bind(store);
    store.applyProjection = async batch => { await Bun.sleep(20); await write(batch); };
    h.onCommand(envelope => h.reply(envelope));
    for (let n = 0; n < 40; n++) h.publish(h.text(`b${n}`, "backlog"));
    await session.sendMessage(h.thread, "hi");
  });

  test("steering and sending a queued message now name the active run", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append({ item: "run_1", kind: "run", status: "running", run: "run_1" });
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread)?.summary.running === true);
    const bodies: Wire[] = [];
    h.onCommand(envelope => {
      bodies.push(h.openBody(envelope));
      h.reply(envelope);
    });
    await session.steer(h.thread, "also this");
    await session.promoteQueued(h.thread, "msg_q");
    expect(bodies[0]).toMatchObject({ op: "send", delivery: "steer", expectedRun: "run_1" });
    expect(bodies[1]).toMatchObject({ op: "queue_edit", queuedItem: "msg_q", promote: true, expectedRun: "run_1" });
  });
});

describe("threads that ended on another device", () => {
  test("a thread deleted for good disappears, live or on the next connection, and stays away", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const phoneStore = new MemoryLocalStore();
    const phone = await h.connect(h.phone, phoneStore);
    const laptopStore = new MemoryLocalStore();
    const laptop = await h.connect(h.laptop, laptopStore);
    await until(() => h.items(phone).length === 1 && h.items(laptop).length === 1);
    laptop.close();
    await settle();

    h.broadcast(h.deleteThread());
    await until(() => phone.thread(h.thread) === undefined);
    expect(phone.isThreadDeleted(h.thread)).toBe(true);
    h.publish(h.text("a2", "late"));
    await settle();
    expect(phone.threads()).toEqual([]);

    const back = await h.connect(h.laptop, laptopStore);
    await until(() => back.isThreadDeleted(h.thread));
    expect(back.threads()).toEqual([]);
    expect(await laptopStore.listThreads()).toEqual([]);
    expect((await laptopStore.threadState(h.thread)).records).toEqual([]);
    back.close();
    const again = await h.connect(h.laptop, laptopStore);
    expect(again.threads()).toEqual([]);
  });

  test("a deletion that does not verify removes nothing", async () => {
    const h = await createAccountHarness();
    h.header();
    const session = await h.connect(h.phone);
    await until(() => session.thread(h.thread) !== undefined);
    const marker = h.deleteThread();
    marker.sig = b64u(new Uint8Array(64).fill(1));
    h.broadcast(marker);
    h.broadcast({ v: 0, t: "error", code: "thread_deleted", thread: h.thread });
    h.drop();
    await Bun.sleep(1_500);
    expect(session.thread(h.thread)).toBeDefined();
    expect(session.isThreadDeleted(h.thread)).toBe(false);
  });

  test("a new device reads a removed machine's thread up to the signed cutoff, read-only", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    h.rotate();
    h.append(h.text("a2", "two"));
    h.removeMachine();
    h.append(h.text("a3", "written after the removal"));
    const session = await h.connect(h.phone);
    await until(() => h.items(session).length === 2);
    expect(h.items(session)).toEqual(["a1", "a2"]);
    const { location, running } = session.thread(h.thread)!.summary;
    expect(location.machineRemoved).toBe(true);
    expect(running).toBe(false);
  });

  test("without the first key, the part after it still shows, and the key fills in the rest", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    h.rotate();
    h.append(h.text("a2", "two"));
    h.removeMachine();
    h.forgetFirstKey();
    const session = await h.connect(h.phone);
    await until(() => h.items(session).includes("a2"));
    h.grantFirst();
    await until(() => h.items(session).includes("a1"));
    expect(h.items(session)).toEqual(["a1", "a2"]);
  });

  test("history that does not end at the cutoff record is never shown", async () => {
    const forged = await createAccountHarness();
    forged.header();
    forged.append(forged.text("a1", "one"));
    forged.append(forged.text("a2", "genuine"));
    forged.removeMachine();
    forged.rewriteLast(forged.text("a2", "rewritten"));
    const session = await forged.connect(forged.phone);
    await settle();
    expect(session.thread(forged.thread)).toBeUndefined();

    const uncovered = await createAccountHarness();
    uncovered.header();
    uncovered.removeMachine({ cutoff: false });
    const other = await uncovered.connect(uncovered.phone);
    await settle();
    expect(other.thread(uncovered.thread)).toBeUndefined();
  });

  test("a machine removed while a device is offline ends its thread there, without losing what was cached", async () => {
    const h = await createAccountHarness();
    h.header();
    h.append(h.text("a1", "one"));
    const store = new MemoryLocalStore();
    const before = await h.connect(h.phone, store);
    await until(() => h.items(before).length === 1);
    await settle();
    before.close();
    h.append(h.text("a2", "written later"));
    h.removeMachine();
    const after = await h.connect(h.phone, store);
    await until(() => h.items(after).length === 2);
    expect(after.thread(h.thread)?.summary.location.machineRemoved).toBe(true);
  });
});
