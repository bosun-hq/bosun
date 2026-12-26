import { afterEach, describe, expect, test } from "bun:test";
import {
  accountKey, addEntry, buildCommand, buildDiscovery, buildGrant, commitThreadKey, createAccount, createDevice, DeviceList,
  deviceSigner, genesisEntry, joinRequest, newKey, newThread, openCommand, signThreadDeleted, type DeviceIdentity,
} from "@bosun/identity";
import { b64u, buildRecord, compareHlc, genesisHash, type ContextEdit, type Hlc, type RecordBody } from "@bosun/protocol";
import { applyContextEdits, linkedThreads, MemoryDeviceKeyStore, MemoryLocalStore, readProjectContext, saveDeviceKeys, shownContext, ThreadCreatedError, ThreadMovedError, unreadRuntimes, WebLiveSession, type MoveThreadInput, type ProjectContext } from "./index.ts";

type Wire = Record<string, unknown>;

const sessions: WebLiveSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
});

interface FakeThread {
  machine: DeviceIdentity;
  nonce: string;
  key: ReturnType<typeof newKey>;
  seq: number;
  prev: Uint8Array;
  records: Wire[];
  metas: Wire[];
  move?: { state: string; to: string };
  context?: ProjectContext;
}

/** Two clients and three machines that follow §7.3, behind a relay with mailboxes. */
async function createWorld() {
  const { keys } = createAccount();
  const [phone, laptop] = [createDevice("client"), createDevice("client")];
  const [mac, mini, box] = [createDevice("machine"), createDevice("machine"), createDevice("machine")];
  const machines = [mac, mini, box];
  const list = DeviceList.verify([genesisEntry(keys, joinRequest(phone, keys.account), Date.now())], { account: keys.account });
  for (const device of [laptop, ...machines]) {
    list.append(addEntry(list, deviceSigner(phone), joinRequest(device, keys.account), Date.now()));
  }
  const account = accountKey({ list, author: phone, at: Date.now(), signer: deviceSigner(phone) });
  list.append(account.entry);

  const online = new Set(machines.map(m => m.device));
  const threads = new Map<string, FakeThread>();
  const sockets = new Set<Socket>();
  const mailbox: Wire[] = [];
  const deletions: Wire[] = [];
  /** Every command a machine worked on, in order. */
  const handled: { machine: string; body: Wire }[] = [];
  let intercept: ((body: Wire, machine: DeviceIdentity) => Wire | "silent" | undefined) | null = null;

  const grants = (to: DeviceIdentity): Wire[] => [
    ...(account.grants as unknown as Wire[]).filter(g => g.to === to.device),
    ...[...threads].map(([id, t]) => grant(id, t, to)),
  ];
  const grant = (id: string, t: FakeThread, to: DeviceIdentity) =>
    buildGrant(
      commitThreadKey(t.key, { account: keys.account, writer: t.machine.device, nonce: t.nonce }, t.machine),
      { id: to.device, box: to.box.publicKey }, t.machine, list,
    ) as unknown as Wire & { scope: typeof id };
  const runtimes = [
    { id: "claude", version: "2.1.48", login: "unknown", accountCount: null, healthy: true, limits: [] },
    { id: "codex", version: "0.178.0", login: "unknown", accountCount: null, healthy: true, limits: [] },
    { id: "agy", version: "1.6.4", login: "unknown", loginProbeFailed: true, accountCount: null, healthy: true, limits: [] },
  ];
  const discovery = (m: DeviceIdentity, threadMove = true) => buildDiscovery({
    account: keys.account, author: m, seq: 1, accountKey: account.material,
    inventory: { at: Date.now(), name: `m${machines.indexOf(m)}`, runtimes, projects: [], projectContext: true, projectContextEdits: true, threadBrief: true, projectTickets: true, threadLinks: true, ...(threadMove ? { threadMove: true } : {}) } as never,
  }) as unknown as Wire;

  class Socket {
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
    close() {
      this.readyState = WebSocket.CLOSED;
      sockets.delete(this);
    }
    send(raw: string) {
      const msg = JSON.parse(raw) as Wire;
      switch (msg.t) {
        case "hello":
          return this.push({ v: 0, t: "challenge", nonce: b64u(new Uint8Array(32).fill(7)), relay: "ws://127.0.0.1:49997", at: Date.now() });
        case "auth":
          return this.push({ v: 0, t: "welcome", online: [this.device.device, ...online], threadDelete: true });
        case "devs":
          for (const entry of list.entries) this.push(entry as unknown as Wire);
          return this.push({ v: 0, t: "devs_end", more: false });
        case "grants":
          for (const g of grants(this.device)) this.push(g);
          return this.push({ v: 0, t: "grants_end", next: 0, more: false });
        case "discs":
          for (const m of machines) this.push(discovery(m));
          return this.push({ v: 0, t: "discs_end", more: false });
        case "thread_deletions": {
          const after = msg.after as number;
          return this.push({ v: 0, t: "thread_deletions_page", id: msg.id, after, next: deletions.length, head: deletions.length, entries: deletions.slice(after) });
        }
        case "sub": {
          const t = threads.get(String(msg.thread));
          for (const record of t?.records.slice(msg.after as number) ?? []) this.push(record);
          this.push({ v: 0, t: "page_end", thread: msg.thread, more: false });
          for (const meta of t?.metas ?? []) this.push(meta);
          return;
        }
        case "meta":
          threads.get(String(msg.thread))!.metas.push(msg);
          return broadcast(msg);
        case "cmd": {
          mailbox.push(msg);
          if (online.has(String(msg.to))) queueMicrotask(drain);
          else this.push({ v: 0, t: "queued", id: msg.id });
        }
      }
    }
  }

  const broadcast = (payload: Wire) => {
    for (const socket of [...sockets]) socket.push(payload);
  };
  const append = (id: string, body: Partial<Omit<RecordBody, "kind">> & { item: string; kind: string }) => {
    const t = threads.get(id)!;
    t.seq += 1;
    const built = buildRecord({
      thread: id, epoch: 0, seq: t.seq, prev: t.prev, threadKey: { id: t.key.key, key: t.key.secret },
      writer: { deviceId: t.machine.device, signingSeed: t.machine.sign.seed },
      body: { status: "completed", ts: Date.now(), data: {}, ...body } as RecordBody,
    });
    t.prev = built.hash;
    t.records.push(built.envelope as unknown as Wire);
    broadcast(built.envelope as unknown as Wire);
  };
  const open = (id: string, machine: DeviceIdentity, nonce: string, header: Wire) => {
    const t: FakeThread = { machine, nonce, key: newKey(id), seq: 0, prev: genesisHash(), records: [], metas: [] };
    threads.set(id, t);
    for (const socket of sockets) socket.push(grant(id, t, socket.device));
    append(id, { item: "itm_thread", kind: "thread", data: { machine: machine.device, runtime: "codex", mode: "auto_edit", project: null, createdAt: Date.now(), ...header } });
  };
  const saveContext = (id: string, context: ProjectContext) => {
    threads.get(id)!.context = context;
    append(id, { item: "itm_context", kind: "project_context", data: { ...context } });
  };
  const recordMove = (id: string, state: string, to: string) => {
    threads.get(id)!.move = { state, to };
    append(id, { item: "itm_moved", kind: "thread_moved", data: { state, to } });
  };

  const rejected = (reason: string, extra: Wire = {}) => ({ outcome: "rejected", reason, ...extra });
  const work = (body: Wire, machine: DeviceIdentity): Wire => {
    const id = String(body.thread);
    const t = threads.get(id);
    if (body.op === "thread_create") {
      if (t) return rejected("thread_exists");
      const { role, home, title, continues } = body;
      if (continues && !(Number(body.expiresAt) > Date.now())) return rejected("expired");
      open(id, machine, String(body.nonce), {
        ...(role ? { role } : {}), ...(home ? { home } : {}), ...(title ? { title } : {}),
        ...(continues ? { continues: (continues as Wire).thread } : {}),
      });
      if (body.context) saveContext(id, { rev: 1, ...(body.context as Omit<ProjectContext, "rev">) });
      return {};
    }
    if (!t || t.machine !== machine) return rejected("not_found");
    if (body.op === "thread_link") {
      const links = (body.links as Wire[]).map(({ thread, at, removed }) => ({ thread, at, ...(removed ? { removed } : {}) }));
      append(id, { item: "itm_links", kind: "thread_links", data: { links } });
      return {};
    }
    const { move } = t;
    if (body.op === "thread_move") {
      if (body.phase === "prepare") {
        if (move?.state === "moved") return rejected("closed", { to: move.to });
        if (move?.state !== "moving") recordMove(id, "moving", String(body.to));
        return { move: { to: t.move!.to, package: { blob: "b", fileKey: "k", size: 3 }, skipped: [".env"], schedules: 2, queued: 1 } };
      }
      if (move?.state === "moved") return move.to === body.to ? {} : rejected("closed", { to: move.to });
      recordMove(id, body.phase === "commit" ? "moved" : "cancelled", String(body.to));
      return {};
    }
    if (body.op === "project_context_edit") {
      if (move) return rejected(move.state === "moved" ? "closed" : "moving", { to: move.to });
      const before = readProjectContext(t.context) ?? { rev: 0, goal: "", rules: "", decisions: [] };
      const after = applyContextEdits(before, body.edits as ContextEdit[]);
      if (after !== before) saveContext(id, { ...after, rev: before.rev + 1 });
      return { rev: before.rev + 1 };
    }
    if (body.op === "send") {
      if (move?.state === "moved") return rejected("closed", { to: move.to });
      if (move?.state === "moving") return rejected("moving", { to: move.to });
      append(id, { item: `itm_${handled.length}`, kind: "user_message", data: { text: body.text } });
    }
    return {};
  };
  const execute = (envelope: Wire) => {
    const machine = machines.find(m => m.device === envelope.to)!;
    const body = openCommand(envelope, { list, me: machine }).body as Wire;
    handled.push({ machine: machine.device, body });
    const answer = intercept?.(body, machine) ?? work(body, machine);
    if (answer === "silent") return;
    const result = buildCommand({
      list, from: machine, to: String(envelope.from), id: `res_${String(envelope.id)}`,
      body: { op: "command_result", replyTo: envelope.id, outcome: "accepted", at: Date.now(), ...answer },
    }) as unknown as Wire;
    for (const socket of [...sockets]) if (socket.device.device === envelope.from) socket.push(result);
  };
  const drain = () => {
    // As §7.3 asks: whatever closes a thread goes before the other commands that waited with it.
    const due = mailbox.filter(m => online.has(String(m.to)));
    const clock = (m: Wire) => openCommand(m, { list, me: machines.find(x => x.device === m.to)! }).body.hlc as Hlc | undefined;
    for (const m of due) mailbox.splice(mailbox.indexOf(m), 1);
    const commits = due.filter(clock).sort((a, b) => compareHlc(clock(b)!, clock(a)!));
    for (const m of [...commits, ...due.filter(m => !clock(m))]) execute(m);
  };

  const { thread: old, nonce } = newThread(keys.account, mac.device);
  open(old, mac, nonce, { title: "修登录" });

  return {
    phone, laptop, mac, mini, box, old, threads, handled, append, open, saveContext,
    newId: (m: DeviceIdentity) => newThread(keys.account, m.device),
    ops: (m: DeviceIdentity) =>
      handled.filter(h => h.machine === m.device && ["thread_move", "thread_create", "send"].includes(String(h.body.op)))
        .map(h => String(h.body.phase ?? h.body.op)),
    /** Runs a command body again as if it had been on its way all along. */
    replay: (body: Wire, m: DeviceIdentity) => work(body, m),
    intercept(handler: typeof intercept) {
      intercept = handler;
    },
    setOnline(m: DeviceIdentity, on: boolean) {
      if (on) online.add(m.device);
      else online.delete(m.device);
      broadcast({ v: 0, t: "presence", device: m.device, online: on });
      if (on) drain();
    },
    deleteThread(id: string) {
      const t = threads.get(id)!;
      const marker = signThreadDeleted(list, t.machine, id, t.nonce, { epoch: 0, seq: t.seq, hash: b64u(t.prev) }) as unknown as Wire;
      deletions.push(marker);
      broadcast(marker);
    },
    async connect(device: DeviceIdentity, localStore = new MemoryLocalStore(), options: { ackMs?: number } = {}) {
      const keyStore = new MemoryDeviceKeyStore();
      await saveDeviceKeys(keyStore, device);
      const session = new WebLiveSession({
        relayUrl: "ws://127.0.0.1:49997/ws", accountId: keys.account, keyStore, localStore, allowInsecureLoopback: true,
        openSocket: () => new Socket(device) as unknown as WebSocket,
        commandAckTimeoutMs: options.ackMs ?? 2_000, moveAckTimeoutMs: options.ackMs ?? 2_000, moveRecoveryDelayMs: 20,
      });
      sessions.push(session);
      await session.start();
      await until(() => session.machines().length === 3 && session.threads().length > 0);
      return session;
    },
  };
}

async function until(predicate: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

const codeOf = (promise: Promise<unknown>) => promise.then(() => "ok", err => (err as { code?: string }).code);
const to = (m: DeviceIdentity): MoveThreadInput => ({ machineId: m.device, runtimeId: "codex", permissionMode: "auto_edit" });
const ids = (session: WebLiveSession) => session.threads().map(t => t.id);

describe("moving a thread whose machine is online", () => {
  test("the new thread takes over the conversation, package, name, pin and project, and the old one closes", async () => {
    const w = await createWorld();
    const chat = w.newId(w.mac);
    w.open(chat.thread, w.mac, chat.nonce, { title: "项目", role: "project" });
    w.append(w.old, { item: "u1", kind: "user_message", data: { text: "为什么登录失败" } });
    w.append(w.old, { item: "a1", kind: "assistant_message", data: { text: "时钟不准" } });
    const [phone, laptop] = [await w.connect(w.phone), await w.connect(w.laptop)];
    await until(() => (phone.thread(w.old)?.items.length ?? 0) === 2);
    await phone.setThreadPinned(w.old, true);

    const result = await phone.moveThread(w.old, to(w.mini));
    expect(result).toMatchObject({ skipped: [".env"], skippedMore: 0, schedules: 2, queued: 1, offline: false });
    expect(w.ops(w.mac)).toEqual(["prepare", "commit"]);
    const create = w.handled.find(h => h.body.op === "thread_create")!;
    expect(create.machine).toBe(w.mini.device);
    expect(create.body).toMatchObject({
      thread: result.threadId,
      project: null,
      continues: { thread: w.old, history: "User:\n为什么登录失败\n\nAssistant:\n时钟不准", package: { blob: "b", fileKey: "k", size: 3 } },
    });
    for (const session of [phone, laptop]) {
      await until(() => ids(session).includes(result.threadId) && !ids(session).includes(w.old));
      await until(() => session.threads().some(t => t.id === result.threadId && t.title === "修登录" && t.pinned === true));
      expect(session.threads().find(t => t.id === result.threadId)?.earlier?.map(t => t.id)).toEqual([w.old]);
      expect(session.threadMove(w.old)).toBeUndefined();
    }
    // An old link still writes to the thread that carries on.
    await laptop.sendMessage(w.old, "继续");
    expect(w.handled.at(-1)).toMatchObject({ machine: w.mini.device, body: { op: "send", thread: result.threadId } });
  });

  test("a main chat takes its context along, and its threads follow it", async () => {
    const w = await createWorld();
    const chat = w.newId(w.mac);
    w.open(chat.thread, w.mac, chat.nonce, { title: "项目", role: "project" });
    w.append(chat.thread, { item: "itm_context", kind: "project_context", data: { rev: 3, goal: "上线", rules: "写测试", decisions: [] } });
    const phone = await w.connect(w.phone);
    await until(() => phone.thread(chat.thread)?.summary.projectContext?.rev === 3);
    const { threadId } = await phone.moveThread(chat.thread, to(w.mini));
    expect(w.handled.find(h => h.body.op === "thread_create")!.body).toMatchObject({
      role: "project", title: "项目", context: { goal: "上线", rules: "写测试", decisions: [] },
    });
    // A Thread opened on a third machine needs a copy, also when the caller still names the old chat's successor.
    const child = await phone.createThread({ machineId: w.box.device, workspaceMode: "scratch", runtimeId: "codex", permissionMode: "auto_edit", home: threadId, title: "t", text: "" });
    expect(w.handled.find(h => h.body.thread === child)!.body).toMatchObject({ home: threadId, context: { goal: "上线" } });
  });

  test("an agent whose sign-in a machine could not read is known as such, and starts a thread", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone);
    const machine = () => phone.machines().find(m => m.id === w.box.device);
    await until(() => (machine()?.runtimes.length ?? 0) > 0);
    // Codex says the same before anybody signed in.
    expect(unreadRuntimes(machine()).map(row => row.id)).toEqual(["claude", "agy"]);
    const thread = await phone.createThread({ machineId: w.box.device, workspaceMode: "scratch", runtimeId: "claude", permissionMode: "auto_edit", title: "t", text: "" });
    expect(w.handled.find(h => h.body.thread === thread)!.body).toMatchObject({ op: "thread_create", runtime: "claude" });
  });

  test("a Thread takes its brief along, and a main chat its open tickets", async () => {
    const w = await createWorld();
    const chat = w.newId(w.mac);
    w.open(chat.thread, w.mac, chat.nonce, { title: "项目", role: "project" });
    const ticket = (id: string, state: string) =>
      w.append(chat.thread, { item: `itm_${id}`, kind: "project_ticket", data: { id, rev: 2, title: id, text: "为什么", state, by: "agent", createdAt: 7 } });
    ticket("tkt_open", "open");
    ticket("tkt_done", "closed");
    // Opened by the main chat's agent, so only its parent names the project.
    const child = w.newId(w.mac);
    w.open(child.thread, w.mac, child.nonce, { title: "子线程", parent: { thread: chat.thread } });
    w.append(child.thread, { item: "itm_brief", kind: "thread_brief", data: { rev: 5, text: "写清楚", by: "agent" } });
    const phone = await w.connect(w.phone);
    await until(() => phone.thread(chat.thread)?.summary.tickets?.length === 2 && phone.thread(child.thread)?.summary.brief?.rev === 5);

    await phone.moveThread(child.thread, to(w.mini));
    await phone.moveThread(chat.thread, to(w.mini));
    const [first, second] = w.handled.filter(h => h.body.op === "thread_create").map(h => h.body);
    expect(first).toMatchObject({ home: chat.thread, brief: { text: "写清楚", by: "agent" } });
    expect(second!.tickets).toEqual([{ id: "tkt_open", title: "tkt_open", text: "为什么", by: "agent", createdAt: 7 }]);
  });

  test("two devices at once end up with one new thread", async () => {
    const w = await createWorld();
    const [phone, laptop] = [await w.connect(w.phone), await w.connect(w.laptop)];
    const [first, second] = await Promise.allSettled([phone.moveThread(w.old, to(w.mini)), laptop.moveThread(w.old, to(w.box))]);
    const won = [first, second].filter(r => r.status === "fulfilled");
    expect(won.length).toBe(1);
    const winner = (won[0] as PromiseFulfilledResult<{ threadId: string }>).value.threadId;
    expect(([first, second].find(r => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "moving", to: winner });
    expect(w.handled.filter(h => h.body.op === "thread_create").length).toBe(1);
    for (const session of [phone, laptop]) await until(() => ids(session).join() === winner);
  });

  test("a machine that refuses to pack changes nothing", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone);
    w.intercept(body => (body.op === "thread_move" ? { outcome: "rejected", reason: "submodules" } : undefined));
    expect(await codeOf(phone.moveThread(w.old, to(w.mini)))).toBe("submodules");
    w.intercept(null);
    expect(w.ops(w.mini)).toEqual([]);
    expect(phone.threadMove(w.old)).toBeUndefined();
    await phone.sendMessage(w.old, "还在");
  });

  test("a new machine that refuses gives the thread back", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone);
    w.intercept(body => (body.op === "thread_create" ? { outcome: "rejected", reason: "package_unavailable" } : undefined));
    expect(await codeOf(phone.moveThread(w.old, to(w.mini)))).toBe("package_unavailable");
    expect(w.ops(w.mac)).toEqual(["prepare", "cancel"]);
    await until(() => phone.thread(w.old)?.summary.move?.state === "cancelled");
    expect(phone.threadMove(w.old)).toBeUndefined();
    await phone.sendMessage(w.old, "还在");
    expect(w.handled.at(-1)!.body.thread).toBe(w.old);
  });

  test("an unanswered freeze is taken back, since no new thread was asked for", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone, undefined, { ackMs: 60 });
    w.intercept((body, m) => {
      if (body.phase !== "prepare") return undefined;
      w.replay(body, m);
      return "silent";
    });
    expect(await codeOf(phone.moveThread(w.old, to(w.mini)))).toBe("delivery_unknown");
    expect(w.ops(w.mac)).toEqual(["prepare", "cancel"]);
    expect(w.ops(w.mini)).toEqual([]);
    expect(phone.threadMove(w.old)).toBeUndefined();
  });
});

describe("a move that stops halfway", () => {
  test("an unanswered creation is not a failure: the move completes when the new thread appears", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone, undefined, { ackMs: 60 });
    let late: Wire | undefined;
    w.intercept(body => {
      if (body.op !== "thread_create") return undefined;
      late = body;
      return "silent";
    });
    expect(await codeOf(phone.moveThread(w.old, to(w.mini)))).toBe("delivery_unknown");
    expect(w.ops(w.mac)).toEqual(["prepare"]);
    const status = phone.threadMove(w.old)!;
    expect(status).toMatchObject({ step: "stopped", machineId: w.mini.device, canFinish: true });
    expect(status.cancelAt).toBeGreaterThan(Date.now());
    expect(await codeOf(phone.cancelMove(w.old))).toBe("too_early");

    w.replay(late!, w.mini);
    await until(() => ids(phone).join() === String(late!.thread));
    await until(() => w.ops(w.mac).at(-1) === "commit");
  });

  test("the device that started it can go on after a restart, under the same ID", async () => {
    const w = await createWorld();
    const store = new MemoryLocalStore();
    const phone = await w.connect(w.phone, store);
    w.intercept(body => (body.op === "thread_create" ? "silent" : undefined));
    const lost = codeOf(phone.moveThread(w.old, to(w.mini)));
    await until(() => w.ops(w.mini).length === 1);
    phone.close();
    expect(await lost).toBe("delivery_unknown");
    w.intercept(null);

    const again = await w.connect(w.phone, store);
    await until(() => again.threadMove(w.old)?.canFinish === true);
    const { threadId } = await again.finishMove(w.old);
    const creates = w.handled.filter(h => h.body.op === "thread_create").map(h => h.body);
    expect(creates.map(c => c.thread)).toEqual([threadId, threadId]);
    // A later time would outlast the wait of a device that wants to cancel.
    expect(creates[1]!.expiresAt).toBe(creates[0]!.expiresAt);
    await until(() => ids(again).join() === threadId);
  });

  test("a creation that the new machine finds too late is refused, and the thread goes back", async () => {
    const w = await createWorld();
    const store = new MemoryLocalStore();
    const phone = await w.connect(w.phone, store, { ackMs: 60 });
    w.intercept(body => (body.op === "thread_create" ? "silent" : undefined));
    expect(await codeOf(phone.moveThread(w.old, to(w.mini)))).toBe("delivery_unknown");
    phone.close();
    w.intercept(null);
    const [job] = (await store.getSetting(phone.accountId!, "thread_moves.v0")) as { createExpiresAt: number }[];
    expect(job!.createExpiresAt).toBeGreaterThan(Date.now());
    const early = await w.connect(w.phone, store);
    await until(() => early.threadMove(w.old) !== undefined);
    // The machine may read the time on a clock that is behind by up to a minute.
    expect(early.threadMove(w.old)!.cancelAt).toBe(job!.createExpiresAt + 60_000);
    early.close();
    await store.setSetting(phone.accountId!, "thread_moves.v0", [{ ...job!, createExpiresAt: Date.now() - 1 }]);

    const again = await w.connect(w.phone, store);
    await until(() => again.threadMove(w.old)?.canFinish === true);
    expect(await codeOf(again.cancelMove(w.old))).toBe("too_early");
    expect(await codeOf(again.finishMove(w.old))).toBe("expired");
    expect(w.ops(w.mac).at(-1)).toBe("cancel");
    expect(again.threadMove(w.old)).toBeUndefined();
    await again.sendMessage(w.old, "还在");
  });

  test("another device sees a client that died after the freeze, waits, and then cancels", async () => {
    const w = await createWorld();
    const laptop = await w.connect(w.laptop);
    const gone = w.newId(w.mini).thread;
    w.replay({ op: "thread_move", phase: "prepare", thread: w.old, to: gone }, w.mac);
    await until(() => laptop.threadMove(w.old)?.step === "stopped");
    expect(laptop.threadMove(w.old)).toMatchObject({ canFinish: false });
    expect(await codeOf(laptop.sendMessage(w.old, "在吗"))).toBe("moving");
    expect(await codeOf(laptop.finishMove(w.old))).toBe("not_here");
    expect(await codeOf(laptop.cancelMove(w.old))).toBe("too_early");

    w.append(w.old, { item: "itm_moved", kind: "thread_moved", ts: Date.now() - 60 * 60_000, data: { state: "moving", to: gone } });
    await until(() => laptop.threadMove(w.old)!.cancelAt! < Date.now());
    await laptop.cancelMove(w.old);
    await until(() => laptop.threadMove(w.old) === undefined);
    await laptop.sendMessage(w.old, "在吗");
  });

  test("another device finishes a move whose client died before the last step", async () => {
    const w = await createWorld();
    const laptop = await w.connect(w.laptop);
    const next = w.newId(w.mini);
    w.replay({ op: "thread_move", phase: "prepare", thread: w.old, to: next.thread }, w.mac);
    w.open(next.thread, w.mini, next.nonce, { continues: w.old });
    await until(() => ids(laptop).join() === next.thread);
    await until(() => laptop.threads()[0]!.title === "修登录");
    expect(w.threads.get(w.old)!.move).toEqual({ state: "moved", to: next.thread });
  });

  test("a new thread that appears after a cancel does not take over", async () => {
    const w = await createWorld();
    const laptop = await w.connect(w.laptop);
    const next = w.newId(w.mini);
    w.replay({ op: "thread_move", phase: "prepare", thread: w.old, to: next.thread }, w.mac);
    w.replay({ op: "thread_move", phase: "cancel", thread: w.old, to: next.thread }, w.mac);
    await until(() => laptop.thread(w.old)?.summary.move?.state === "cancelled");
    w.open(next.thread, w.mini, next.nonce, { continues: w.old });
    await until(() => ids(laptop).length === 2);
    await Bun.sleep(80);
    expect(ids(laptop).sort()).toEqual([next.thread, w.old].sort());
    expect(w.ops(w.mac)).toEqual([]);
  });

  test("a device forgets its move once another one took it back", async () => {
    const w = await createWorld();
    const store = new MemoryLocalStore();
    const phone = await w.connect(w.phone, store, { ackMs: 60 });
    w.intercept(body => (body.op === "thread_create" ? "silent" : undefined));
    expect(await codeOf(phone.moveThread(w.old, to(w.mini)))).toBe("delivery_unknown");
    phone.close();
    const [job] = (await store.getSetting(phone.accountId!, "thread_moves.v0")) as { to: string }[];
    await store.setSetting(phone.accountId!, "thread_moves.v0", [{ ...job!, createExpiresAt: Date.now() - 120_000 }]);
    w.replay({ op: "thread_move", phase: "cancel", thread: w.old, to: job!.to }, w.mac);

    const again = await w.connect(w.phone, store);
    await until(() => again.thread(w.old)?.summary.move?.state === "cancelled");
    await until(() => again.threadMove(w.old) === undefined);
    await again.sendMessage(w.old, "还在");
  });

  test("a thread that only claims to continue another changes nothing", async () => {
    const w = await createWorld();
    const laptop = await w.connect(w.laptop);
    const next = w.newId(w.mini);
    w.open(next.thread, w.mini, next.nonce, { continues: w.old });
    await until(() => ids(laptop).includes(next.thread));
    await Bun.sleep(80);
    expect(ids(laptop)).toContain(w.old);
    expect(w.ops(w.mac)).toEqual([]);
  });
});

describe("moving a thread whose machine is offline", () => {
  test("the new thread starts without a package, and the old machine closes its own once it is back", async () => {
    const w = await createWorld();
    const [phone, laptop] = [await w.connect(w.phone), await w.connect(w.laptop)];
    w.setOnline(w.mac, false);
    await until(() => phone.machines().some(m => !m.online));
    await phone.sendMessage(w.old, "之前发的");
    expect(phone.waitingMessages(w.old).length).toBe(1);
    const { threadId, offline } = await phone.moveThread(w.old, to(w.mini));
    expect(offline).toBe(true);
    expect((w.handled.find(h => h.body.op === "thread_create")!.body.continues as Wire).package).toBeUndefined();
    for (const session of [phone, laptop]) await until(() => ids(session).join() === threadId);

    w.setOnline(w.mac, true);
    await until(() => w.threads.get(w.old)!.move?.state === "moved");
    // The old machine refused the message for good, so it was sent once more to the new thread.
    await until(() => w.handled.some(h => h.body.op === "send" && h.body.thread === threadId && h.body.text === "之前发的"));
    expect(phone.waitingMessages(w.old)).toEqual([]);
    expect(w.threads.get(w.old)!.records.length).toBe(2);
  });

  test("two devices at once agree on one, and the other stays as a thread", async () => {
    const w = await createWorld();
    const [phone, laptop] = [await w.connect(w.phone), await w.connect(w.laptop)];
    w.setOnline(w.mac, false);
    await until(() => [phone, laptop].every(s => s.machines().some(m => !m.online)));
    // Whoever hears of the other's choice in time is told, and nothing is lost either way.
    const move = (session: WebLiveSession, machine: DeviceIdentity) => session.moveThread(w.old, to(machine)).catch((err: unknown) => {
      expect(err).toBeInstanceOf(ThreadMovedError);
    });
    await Promise.all([move(phone, w.mini), move(laptop, w.box)]);
    for (const session of [phone, laptop]) await until(() => ids(session).length === 2 && !ids(session).includes(w.old));
    const chosen = () => [phone, laptop].map(s => s.threads().find(t => t.earlier)?.id);
    await until(() => new Set(chosen()).size === 1);

    w.setOnline(w.mac, true);
    await until(() => w.threads.get(w.old)!.move?.state === "moved");
    // The old machine picks what the metadata already said.
    const final = w.threads.get(w.old)!.move!.to;
    await until(() => chosen().every(id => id === final));
    for (const session of [phone, laptop]) expect(ids(session).length).toBe(2);
  });

  test("a commit names the newest choice and its clock", async () => {
    const w = await createWorld();
    const [phone, laptop] = [await w.connect(w.phone), await w.connect(w.laptop)];
    w.setOnline(w.mac, false);
    await until(() => phone.machines().some(m => !m.online));
    const { threadId } = await phone.moveThread(w.old, to(w.mini));
    await until(() => laptop.threads().some(t => t.earlier));
    expect(await codeOf(laptop.moveThread(w.old, to(w.box)))).toBe("moving");
    w.setOnline(w.mac, true);
    await until(() => w.threads.get(w.old)!.move?.state === "moved");
    for (const { body } of w.handled.filter(h => h.body.phase === "commit")) {
      expect(body).toMatchObject({ to: threadId, hlc: { dev: w.phone.device } });
    }
  });

  test("any device closes the old thread when its machine comes back without having heard of it", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone);
    w.setOnline(w.mac, false);
    await until(() => phone.machines().some(m => !m.online));
    const { threadId } = await phone.moveThread(w.old, to(w.mini));
    phone.close();
    // The mailbox kept the commit for 7 days only.
    w.intercept(body => (body.phase === "commit" ? "silent" : undefined));
    w.setOnline(w.mac, true);
    w.intercept(null);
    expect(w.threads.get(w.old)!.move).toBeUndefined();
    const laptop = await w.connect(w.laptop);
    await until(() => w.threads.get(w.old)!.move?.to === threadId);
    expect(ids(laptop)).toEqual([threadId]);
  });

  test("a machine that cannot hand threads over is refused before anything is sent", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone);
    for (const machine of phone.machines()) delete machine.supportsThreadMove;
    expect(await codeOf(phone.moveThread(w.old, to(w.mini)))).toBe("unsupported");
    expect(w.ops(w.mac)).toEqual([]);
  });
});

describe("messages to a thread that moved", () => {
  test("a clear refusal sends the message to the new thread, once", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone);
    const next = w.newId(w.mini);
    w.open(next.thread, w.mini, next.nonce, { continues: w.old });
    await until(() => ids(phone).length === 2);
    // This device has not heard of the move yet.
    w.intercept(body => (body.op === "send" && body.thread === w.old ? { outcome: "rejected", reason: "closed", to: next.thread } : undefined));
    await phone.sendMessage(w.old, "继续");
    expect(w.handled.filter(h => h.body.op === "send").map(h => h.body.thread)).toEqual([w.old, next.thread]);
  });

  test("a machine cannot send the message to a thread that has nothing to do with this one", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone);
    const other = w.newId(w.box);
    w.open(other.thread, w.box, other.nonce, {});
    await until(() => ids(phone).length === 2);
    w.intercept(body => (body.op === "send" && body.thread === w.old ? { outcome: "rejected", reason: "closed", to: other.thread } : undefined));
    expect(await codeOf(phone.sendMessage(w.old, "密码是 1234"))).toBe("closed");

    w.setOnline(w.mac, false);
    await until(() => phone.machines().some(m => !m.online));
    await phone.sendMessage(w.old, "密码是 1234");
    w.setOnline(w.mac, true);
    await until(() => phone.waitingMessages(w.old)[0]?.failed === true);
    expect(w.ops(w.box)).toEqual([]);
  });

  test("a waiting message whose second delivery is unknown is not called undelivered", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone, undefined, { ackMs: 60 });
    const next = w.newId(w.mini);
    w.open(next.thread, w.mini, next.nonce, { continues: w.old });
    w.setOnline(w.mac, false);
    await until(() => ids(phone).length === 2 && phone.machines().some(m => !m.online));
    await phone.sendMessage(w.old, "继续");
    w.intercept(body => (body.op !== "send" ? undefined : body.thread === w.old ? { outcome: "rejected", reason: "closed", to: next.thread } : "silent"));
    w.setOnline(w.mac, true);
    await until(() => phone.waitingMessages(next.thread).length === 1);
    expect(phone.waitingMessages(next.thread)[0]).toMatchObject({ text: "继续", unknown: true });
    expect(phone.waitingMessages(next.thread)[0]!.failed).toBeUndefined();
  });

  test("an unknown delivery is never sent again", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone, undefined, { ackMs: 60 });
    w.intercept(body => (body.op === "send" ? "silent" : undefined));
    expect(await codeOf(phone.sendMessage(w.old, "继续"))).toBe("delivery_unknown");
    await phone.moveThread(w.old, to(w.mini));
    await Bun.sleep(80);
    expect(w.handled.filter(h => h.body.op === "send").length).toBe(1);
  });

  test("a refusal that names a thread this device cannot read keeps the message here", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone);
    w.intercept(body => (body.op === "send" ? { outcome: "rejected", reason: "closed", to: w.newId(w.mini).thread } : undefined));
    expect(await codeOf(phone.sendMessage(w.old, "继续"))).toBe("closed");
  });
});

test("the chains are worked out once while a list is drawn, and again after a change", async () => {
  const w = await createWorld();
  const phone = await w.connect(w.phone);
  const list = phone.threads();
  phone.threadMove(w.old);
  expect(phone.threads()).toBe(list);
  const heard: (boolean | undefined)[] = [];
  phone.subscribe(() => heard.push(phone.threads()[0]!.pinned));
  await phone.setThreadPinned(w.old, true);
  expect(heard).toContain(true);
  expect(phone.threads()).not.toBe(list);
});

describe("the first message of a new thread", () => {
  const draft = (m: DeviceIdentity, more = {}) =>
    ({ machineId: m.device, workspaceMode: "scratch", runtimeId: "codex", permissionMode: "auto_edit", text: "开始", ...more }) as const;

  test("when it fails, the error names the thread that was created", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone, undefined, { ackMs: 60 });
    const failure = () => phone.createThread(draft(w.mini)).then(() => undefined, (err: unknown) => err as ThreadCreatedError);
    w.intercept(body => (body.op === "send" ? { outcome: "rejected", reason: "busy" } : undefined));
    const refused = (await failure())!;
    expect(refused).toBeInstanceOf(ThreadCreatedError);
    expect(refused).toMatchObject({ code: "busy", mayHaveArrived: false });
    expect(phone.thread(refused.threadId)).toBeDefined();

    w.intercept(body => (body.op === "send" ? "silent" : undefined));
    expect(await failure()).toMatchObject({ code: "delivery_unknown", mayHaveArrived: true });

    w.intercept(body => (body.op === "thread_create" ? { outcome: "rejected", reason: "unknown_project" } : undefined));
    expect(await failure()).not.toBeInstanceOf(ThreadCreatedError);
  });

  test("it leaves together with the thread, and once more only when it certainly got there first", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone, undefined, { ackMs: 60 });
    // The machine never answers about the thread, so nothing that waits for the answer could arrive.
    w.intercept(body => (body.op === "thread_create" ? "silent" : undefined));
    expect(await codeOf(phone.createThread(draft(w.mini)))).toBe("delivery_unknown");
    expect(w.ops(w.mini)).toEqual(["thread_create", "send"]);

    let refusals = 1;
    w.intercept(body => (body.op === "send" && refusals-- > 0 ? { outcome: "rejected", reason: "unknown_thread" } : undefined));
    const id = await phone.createThread(draft(w.box));
    expect(w.ops(w.box)).toEqual(["thread_create", "send", "send"]);
    await until(() => phone.thread(id)!.items.filter(i => i.kind === "user").length === 1);
  });

  test("a file that is too large creates nothing", async () => {
    const w = await createWorld();
    const phone = await w.connect(w.phone);
    const blob = Object.defineProperty(new Blob([]), "size", { value: 64 * 1024 * 1024 + 1 });
    const file = { id: "a", name: "大.zip", mime: "application/zip", kind: "file", bytes: 0, status: "pending", blob } as const;
    expect(await codeOf(phone.createThread(draft(w.mini, { attachments: [file] })))).toBe("too_large");
    expect(w.ops(w.mini)).toEqual([]);
  });
});

test("deleting the thread that carries on removes the whole chain", async () => {
  const w = await createWorld();
  const [phone, laptop] = [await w.connect(w.phone), await w.connect(w.laptop)];
  const { threadId } = await phone.moveThread(w.old, to(w.mini));
  await until(() => ids(laptop).join() === threadId);
  w.deleteThread(threadId);
  for (const session of [phone, laptop]) await until(() => ids(session).length === 0);
});

describe("a project's context while its main chat's machine is away", () => {
  const saved = { rev: 3, goal: "上线", rules: "", decisions: [{ id: "dec_1", text: "用 Redis", ts: 1 }] };
  async function project() {
    const w = await createWorld();
    const [chat, far] = [w.newId(w.mac), w.newId(w.mini)];
    w.open(chat.thread, w.mac, chat.nonce, { title: "项目", role: "project" });
    w.saveContext(chat.thread, saved);
    w.open(far.thread, w.mini, far.nonce, { title: "压测", home: chat.thread });
    w.append(far.thread, { item: "itm_context", kind: "project_context", data: { ...saved, rev: 1, from: { chat: chat.thread, earlier: [], rev: 2 } } });
    const [phone, laptop] = [await w.connect(w.phone), await w.connect(w.laptop)];
    const view = (session: WebLiveSession) => shownContext(session.threads().find(t => t.role === "project")!);
    for (const session of [phone, laptop]) await until(() => view(session).context.rev === 3 && Boolean(session.thread(far.thread)));
    const sent = () => w.handled.filter(h => h.body.op === "send").map(h => h.body.context as ProjectContext | undefined);
    return { w, chat: chat.thread, far: far.thread, phone, laptop, view, sent };
  }

  test("a message brings the newest version, and nothing when the Thread has it", async () => {
    const { w, chat, far, phone, sent } = await project();
    await phone.sendMessage(far, "一");
    expect(sent()).toMatchObject([{ goal: "上线", from: { chat, earlier: [], rev: 3 }, edits: [] }]);
    w.append(far, { item: "itm_context", kind: "project_context", data: { ...saved, rev: 2, from: { chat, earlier: [], rev: 3 } } });
    await until(() => phone.thread(far)?.summary.projectContext?.from?.rev === 3);
    await phone.sendMessage(far, "二");
    expect(sent()[1]).toBeUndefined();
  });

  test("an edit waits on every device, goes along with messages, and is saved once the machine is back", async () => {
    const { w, chat, far, phone, laptop, view, sent } = await project();
    w.setOnline(w.mac, false);
    await until(() => phone.machines().find(m => m.id === w.mac.device)?.online === false);
    const before = view(phone).context;
    await phone.editProjectContext(chat, before, { ...before, goal: "下周上线", decisions: [{ id: "dec_2", text: "用 k6", ts: 2 }] });
    for (const session of [phone, laptop]) {
      await until(() => view(session).waiting === 1 && view(session).context.goal === "下周上线");
      expect(view(session).context.decisions.map(d => d.text)).toEqual(["用 k6"]);
    }
    await laptop.sendMessage(far, "先做");
    expect(sent()[0]!.edits).toMatchObject([{ goal: { from: "上线", to: "下周上线" } }]);

    w.setOnline(w.mac, true);
    for (const session of [phone, laptop]) await until(() => view(session).waiting === 0 && view(session).context.goal === "下周上线");
    expect(w.threads.get(chat)!.context).toMatchObject({ goal: "下周上线", decisions: [{ id: "dec_2" }] });
    // The device takes its list back once it is saved.
    await until(() => phone.thread(chat)?.summary.contextEdits === undefined && laptop.thread(chat)?.summary.contextEdits === undefined);
    expect(w.threads.get(chat)!.context!.rev).toBe(4);
  });

  test("edits of two devices are merged, and the person decides what cannot be", async () => {
    const { w, chat, phone, laptop, view } = await project();
    w.setOnline(w.mac, false);
    await until(() => [phone, laptop].every(s => s.machines().find(m => m.id === w.mac.device)?.online === false));
    const before = view(phone).context;
    await Promise.all([
      phone.editProjectContext(chat, before, { ...before, goal: "手机的目标" }),
      laptop.editProjectContext(chat, before, { ...before, goal: "电脑的目标", decisions: [...before.decisions, { id: "dec_2", text: "用 k6", ts: 2 }] }),
    ]);
    // An agent decided something before the machine went away, and nobody had seen it.
    const { context } = w.threads.get(chat)!;
    w.saveContext(chat, { ...context!, rev: 4, decisions: [...context!.decisions, { id: "dec_3", text: "只支持 HTTP/2", ts: 3 }] });
    w.setOnline(w.mac, true);
    for (const session of [phone, laptop]) {
      await until(() => view(session).waiting === 0 && view(session).context.conflicts?.length === 1);
      expect(view(session).context.decisions.map(d => d.id).sort()).toEqual(["dec_1", "dec_2", "dec_3"]);
    }
    const now = view(laptop).context;
    const other = now.conflicts![0]!;
    expect([now.goal, other.goal!.to].sort()).toEqual(["手机的目标", "电脑的目标"]);
    await laptop.editProjectContext(chat, now, { ...now, goal: other.goal!.to }, [other.id]);
    await until(() => view(phone).context.goal === other.goal!.to && !view(phone).context.conflicts);
  });

  test("edits follow a main chat that moves while its machine is away", async () => {
    const { w, chat, far, phone, laptop, view, sent } = await project();
    w.setOnline(w.mac, false);
    await until(() => phone.machines().find(m => m.id === w.mac.device)?.online === false);
    const before = view(phone).context;
    await phone.editProjectContext(chat, before, { ...before, goal: "下周上线" });
    const { threadId } = await phone.moveThread(chat, to(w.box));
    for (const session of [phone, laptop]) await until(() => view(session).waiting === 0 && view(session).context.goal === "下周上线");
    expect(w.threads.get(threadId)!.context?.goal).toBe("下周上线");
    await phone.sendMessage(far, "继续");
    expect(sent()[0]).toMatchObject({ goal: "下周上线", from: { chat: threadId, earlier: [chat] } });
  });
});

describe("links between threads", () => {
  const shows = (session: WebLiveSession, id: string) => linkedThreads(session.threads(), id).map(t => t.id);
  const pair = async () => {
    const w = await createWorld();
    const { thread: other, nonce } = w.newId(w.mini);
    w.open(other, w.mini, nonce, { title: "查时钟" });
    const [phone, laptop] = [await w.connect(w.phone), await w.connect(w.laptop)];
    await until(() => [phone, laptop].every(s => s.threads().length === 2));
    return { w, other, phone, laptop };
  };

  test("both machines get their half, and every device shows the link until it is removed", async () => {
    const { w, other, phone, laptop } = await pair();
    await phone.linkThread(w.old, other, true);
    await until(() => w.handled.filter(h => h.body.op === "thread_link").length === 2);
    expect(w.handled.filter(h => h.body.op === "thread_link").map(h => [h.machine, h.body.thread])).toEqual([
      [w.mac.device, w.old], [w.mini.device, other]]);
    expect((w.handled.at(-1)!.body.links as Wire[])[0]).toMatchObject({ thread: w.old, title: "修登录", state: "not_started" });
    for (const session of [phone, laptop]) {
      await until(() => shows(session, w.old)[0] === other && shows(session, other)[0] === w.old);
    }
    await laptop.linkThread(other, w.old, false);
    for (const session of [phone, laptop]) await until(() => shows(session, w.old).length + shows(session, other).length === 0);
  });

  test("one machine is enough, and the other gets its half when it is back", async () => {
    const { w, other, phone, laptop } = await pair();
    w.setOnline(w.mini, false);
    await until(() => phone.machines().some(m => !m.online));
    await phone.linkThread(w.old, other, true);
    await until(() => shows(laptop, other)[0] === w.old);
    w.setOnline(w.mini, true);
    await until(() => w.handled.some(h => h.machine === w.mini.device && h.body.op === "thread_link"));
  });

  test("a link that both machines refuse goes away again, with the reason", async () => {
    const { w, other, phone } = await pair();
    w.intercept(body => (body.op === "thread_link" ? { outcome: "rejected", reason: "too_large" } : undefined));
    expect(await codeOf(phone.linkThread(w.old, other, true))).toBe("too_large");
    expect(shows(phone, w.old)).toEqual([]);
  });

  test("a link follows a thread that moves, and a new thread starts with its links", async () => {
    const { w, other, phone, laptop } = await pair();
    await phone.linkThread(w.old, other, true);
    const { threadId } = await phone.moveThread(w.old, to(w.box));
    const created = () => w.handled.filter(h => h.body.op === "thread_create").at(-1)!.body;
    expect(created().links).toMatchObject([{ thread: other, title: "查时钟" }]);
    await until(() => shows(laptop, other)[0] === threadId);
    const next = await phone.createThread({ machineId: w.mac.device, workspaceMode: "scratch", runtimeId: "codex", permissionMode: "auto_edit", text: "", links: [other] });
    expect(created().links).toMatchObject([{ thread: other }]);
    await until(() => shows(laptop, other).includes(next));
  });
});
