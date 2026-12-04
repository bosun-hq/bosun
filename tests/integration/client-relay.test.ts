import { afterEach, expect, mock, test } from "bun:test";
import { canonicalBytes, sealBlob } from "@bosun/crypto";
import { BlobTransfer } from "@bosun/crypto/blob-transfer";
import {
  addEntry, createAccount, createDevice, DeviceList, deviceSigner, genesisEntry, joinRequest, Keyring, threadKey as makeThreadKey,
} from "../../packages/identity/src/index.ts";
import {
  b64u, buildRecord, FrameSender, genesisHash, openFrame, openRecord, SnapshotProjection, ThreadCursor, type RecordBody,
} from "@bosun/protocol";
import { ClientIdentity, type ClientIdentityPort } from "../../apps/client/src/identity/index.ts";
import { RelayConnection, type RelayIdentity, type RelayProjection } from "../../apps/client/src/net/relay-connection.ts";
import { CommandClient } from "../../apps/client/src/commands/client.ts";
import { LiveIncomingTasks } from "../../apps/client/src/data/live-incoming-tasks.ts";
import { incomingTaskRecord } from "../../apps/client/src/data/incoming-tasks.ts";
import type { DataEvent } from "../../apps/client/src/data/types.ts";
import { startRelay } from "../../apps/account/src/server.ts";

const token = "relay-test-fixture";
const thread = "thr_client_test";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const stop of cleanup.splice(0).reverse()) stop(); });

async function until(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for " + label);
    await Bun.sleep(2);
  }
}

async function peer(port: number, device: string) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  cleanup.push(() => socket.close());
  const inbox: Record<string, unknown>[] = [];
  socket.onmessage = (event) => inbox.push(JSON.parse(String(event.data)));
  await until(() => socket.readyState === WebSocket.OPEN, "peer socket");
  async function send(envelope: unknown, reply?: string) {
    inbox.length = 0;
    socket.send(JSON.stringify(envelope));
    if (reply) await until(() => inbox.some(message => message.t === reply), reply);
  }
  await send({ v: 0, t: "hello", device, token }, "mailbox_end");
  return send;
}

test("real relay syncs the verified device list, drains the mailbox, pages epochs, and catches up after reconnect", async () => {
  const pause = Promise.withResolvers<void>();
  const relay = startRelay({ devToken: token, dbPath: ":memory:", pageSize: 1, catchUpPause: () => pause.promise });
  cleanup.push(relay.stop, pause.resolve);
  const { keys } = createAccount();
  const reader = createDevice("client");
  const machine = createDevice("machine");
  const sendReader = await peer(relay.port!, reader.device);
  const sendWriter = await peer(relay.port!, machine.device);
  const list = new DeviceList(keys.account);
  const genesis = genesisEntry(keys, joinRequest(reader, keys.account), 1);
  list.append(genesis);
  await sendReader(genesis, "dev_appended");
  const machineEntry = addEntry(list, deviceSigner(reader), joinRequest(machine, keys.account), 2);
  list.append(machineEntry);
  await sendReader(machineEntry, "dev_appended");
  const writer = { deviceId: machine.device, signingSeed: machine.sign.seed };
  const threadKey = { id: "k1", key: new Uint8Array(32).fill(2) };
  const cursor = new ThreadCursor(0);
  const received: string[] = [];
  const ports: DataEvent[] = [];
  const projectionListeners = new Set<(event: DataEvent) => void>();
  const wire: string[] = [];
  const requests: Record<string, unknown>[] = [];
  const issues: unknown[] = [];
  const firstWrite = Promise.withResolvers<void>();
  const deviceCommit = Promise.withResolvers<void>();
  const commitCancellation = Promise.withResolvers<void>();
  const commitOther = Promise.withResolvers<void>();
  cleanup.push(firstWrite.resolve, deviceCommit.resolve, commitCancellation.resolve, commitOther.resolve);
  const other = "thr_client_other";
  const otherCursor = new ThreadCursor(0);
  let otherCommitting = false;
  let cancellationArrived = false;
  let committedParent: RecordBody | undefined;
  const deviceKeys = new Map([
    ["device-signing-key", b64u(reader.sign.seed)],
    ["device-encryption-key", b64u(reader.box.secretKey)],
  ]);
  let persistedIdentity: string | null = null;
  let writingIdentity = false;
  let holdIdentityWrite = false;
  const identity: ClientIdentityPort = await ClientIdentity.load({
    devJoin: { enabled: true, account: keys.account },
    secureStore: {
      async get(slot) { return deviceKeys.get(slot) ?? null; },
      async set(slot, value) { deviceKeys.set(slot, value); },
    },
    localStore: {
      async getSetting() { return persistedIdentity; },
      async acceptFrame() { throw new Error("Unexpected frame verification"); },
      async setSetting(_account, _key, value) {
        writingIdentity = true;
        if (holdIdentityWrite) await deviceCommit.promise;
        persistedIdentity = value;
      },
    },
  });
  writingIdentity = false;
  holdIdentityWrite = true;
  const position = (stream = cursor) => ({ epoch: stream.epoch, seq: stream.lastAppliedSeq, headHash: b64u(stream.headHash) });
  const author = { deviceId: machine.device, publicKey: machine.sign.publicKey };
  const openContext = { thread, writer: author, threadKeys: () => threadKey.key };
  let activeSocket: WebSocket | undefined;
  const projection: RelayProjection = {
    verifyRecord: () => { throw new Error("Unexpected chain-break evidence"); },
    cursor: (id) => position(id === other ? otherCursor : cursor),
    async applyRecord(record) {
      expect(identity.status).toBe("ready");
      expect(identity.checkpoint()?.seq).toBe(2);
      if (record.thread === other) {
        const opened = openRecord(record, { ...openContext, thread: other });
        otherCommitting = true;
        await commitOther.promise;
        otherCursor.applied(record.seq, opened.hash);
        return position(otherCursor);
      }
      wire.push(`rec:${record.epoch}/${record.seq}`);
      if (record.seq === 1 && record.epoch === 0) await firstWrite.promise;
      const opened = openRecord(record, openContext);
      if (record.epoch === 1 && record.seq === 5) await commitCancellation.promise;
      if (opened.supported && opened.body.kind === "task") committedParent = opened.body;
      if (record.epoch !== cursor.epoch) expect(cursor.enterEpoch(opened).entered).toBe(true);
      else cursor.applied(record.seq, opened.hash);
      received.push(`${record.epoch}/${record.seq}`);
      for (const listener of projectionListeners) listener({ type: "turn", threadId: thread, run: null, seq: record.seq });
      return position();
    },
    applyFrame(frame) {
      expect(openFrame(frame, { thread, author, frameKeys: () => threadKey.key }).body.kind).toBe("delta");
      wire.push("frame");
    },
    clearFrames() { wire.push("clear"); },
    async threads() { return []; },
    async thread() { throw new Error("Unused by fixture"); },
    subscribe(listener) {
      projectionListeners.add(listener);
      return () => projectionListeners.delete(listener);
    },
  };
  const connection = new RelayConnection({
    url: `ws://127.0.0.1:${relay.port}`,
    token,
    allowInsecureLoopback: true,
    identity,
    projection,
    openSocket(url) {
      const socket = new WebSocket(url);
      activeSocket = socket;
      socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.t === "rec" && message.thread === thread && message.epoch === 1 && message.seq === 5) cancellationArrived = true;
      });
      const send = socket.send.bind(socket);
      socket.send = (data) => { requests.push(JSON.parse(String(data))); send(data); };
      return socket;
    },
    onMessage(message) {
      expect(identity.status).toBe("ready");
      expect(identity.checkpoint()?.seq).toBe(2);
      wire.push(message.t);
    },
    onIssue: (issue) => issues.push(issue),
    minRetryMs: 100,
  });
  cleanup.push(() => connection.stop());
  connection.subscribe(event => ports.push(event));

  const record = async (epoch: number, seq: number, prev: Uint8Array, body?: RecordBody) => {
    const { envelope, hash } = buildRecord({
      thread, epoch, seq, prev, threadKey, writer,
      body: body ?? {
        item: `item_${epoch}_${seq}`, status: "completed", ts: seq,
        kind: epoch === 1 && seq === 1 ? "snapshot" : "assistant_message",
        data: { fromEpoch: 0, upToSeq: 2, headHash: b64u(prev) },
      },
    });
    await sendWriter(envelope, "appended");
    return hash;
  };

  const one = await record(0, 1, cursor.headHash);
  const two = await record(0, 2, one);
  const frame = new FrameSender().build({
    thread, key: threadKey, author: writer,
    body: { kind: "delta", item: "item_1_2", part: "text", idx: 0, text: "test" },
  });
  await sendWriter({
    v: 0, t: "cmd", from: machine.device, to: reader.device, id: "cmd_fixture",
    nonce: b64u(new Uint8Array(24)), ct: b64u(new Uint8Array(16)), sig: b64u(new Uint8Array(64)),
  }, "queued");

  connection.follow(thread);
  connection.start();
  await until(() => writingIdentity, "identity verifying and storing the fetched pages");
  expect(identity.status).toBe("list_behind");
  expect(() => identity.signCommand(machine.device, "cmd_paused", { op: "interrupt" })).toThrow();
  expect(connection.connection()).toBe("connecting");
  expect(wire).toEqual([]);
  expect(requests.map(request => request.t)).toEqual(["hello", "devs", "devs"]);
  deviceCommit.resolve();
  await until(() => wire.includes("rec:0/1"), "first catch-up record");
  expect(identity.status).toBe("ready");
  expect(identity.signCommand(machine.device, "cmd_ready", { op: "interrupt" }).from).toBe(reader.device);
  expect(wire.indexOf("cmd")).toBeLessThan(wire.indexOf("mailbox_end"));
  expect(wire.indexOf("mailbox_end")).toBeLessThan(wire.indexOf("rec:0/1"));
  expect(received).toEqual([]);
  firstWrite.resolve();
  await until(() => received.length === 1, "first committed record");
  // Disconnect while the relay is between pages and append across an epoch before the retry.
  activeSocket?.close(4001);
  await until(() => connection.connection() === "reconnecting", "network retry");
  expect(identity.status).toBe("list_behind");
  const snapshot = await record(1, 1, two);
  const live = await record(1, 2, snapshot);
  pause.resolve();
  await until(() => received.length === 4, "catch-up through the next epoch");
  const three = await record(1, 3, live);
  await until(() => received.length === 5, "first live record");
  await sendWriter(frame);
  await until(() => wire.includes("frame"), "live ephemeral frame");
  expect(issues).toEqual([]);
  expect(received).toEqual(["0/1", "0/2", "1/1", "1/2", "1/3"]);
  expect(requests.filter(message => message.t === "devs").map(message => message.after)).toEqual([0, 1, 1]);
  expect(requests.filter(message => message.t === "sub").map(message => [message.epoch, message.after])).toEqual([[0, 0], [0, 1]]);
  expect(ports.filter(event => event.type === "connection").map(event => event.state)).toEqual([
    "connecting", "connected", "reconnecting", "connected",
  ]);
  expect(ports.filter(event => event.type === "turn")).toHaveLength(5);
  expect(wire.filter(event => event === "cmd")).toHaveLength(2); // no durable ACK from Part D

  const parent = { kind: "task", item: "itm_parent", ts: 1, status: "waiting",
    data: { task: "tsk_1", attempt: "tsk_1.a1", state: "pending_policy", target: { machine: machine.device } } } as const;
  const four = await record(1, 4, three, parent);
  await until(() => !!committedParent && connection.threadLive(thread), "committed pending task");
  const inboxKey = makeThreadKey({ list, writer: machine });
  const keyring = new Keyring(inboxKey.thread.thread);
  keyring.add(inboxKey.key);
  const inbox = incomingTaskRecord({ thread: keyring.scope, target: machine.device },
    { kind: "task_request", item: "req_1", status: "pending", ts: 1, data: {
      request: "req_1", source: machine.device, task: "tsk_1", attempt: "tsk_1.a1",
      spawnDigest: "A".repeat(43), project: "prj_1", runtime: "codex", mode: "read_only",
      textPreview: "Synthetic task", expiresAt: Date.now() + 60_000, policyRevision: 1,
    } })!;
  let signed = 0;
  const command = Object.assign(new CommandClient(identity, connection), {
    async decideTask() {
      signed++;
      return { replyTo: "cmd_fixture", outcome: "accepted", disposition: "applied", at: 1,
        attempt: "tsk_1.a1", state: "accepted", revision: 2 } as const;
    },
  });
  const adapter = new LiveIncomingTasks({
    async incomingTasks() { return [inbox]; },
    committedRecord: () => committedParent,
    committedWriter: () => machine.device,
  }, { status: "ready", deviceId: reader.device, recordContext: () => ({ list, keyring }) },
  command, () => true, id => connection.threadLive(id));
  const focus = { parentThread: thread, itemId: parent.item, source: machine.device, target: machine.device,
    task: parent.data.task, attempt: parent.data.attempt };
  expect(adapter.focusReady(focus)).toBe(true);
  const otherRecord = buildRecord({ thread: other, epoch: 0, seq: 1, prev: otherCursor.headHash, threadKey, writer,
    body: { item: "itm_other", kind: "assistant_message", status: "completed", ts: 1, data: { text: "Other stream" } } });
  await sendWriter(otherRecord.envelope, "appended");
  connection.follow(other);
  await until(() => otherCommitting, "other thread holds the serialized commit queue");
  expect(connection.threadLive(thread)).toBe(true);
  await record(1, 5, four, { ...parent, data: { ...parent.data, state: "cancelling" } });
  await until(() => cancellationArrived, "cancellation queued behind the other thread");
  expect(wire.includes("rec:1/5")).toBe(false);
  expect(connection.threadLive(thread)).toBe(false);
  expect(await adapter.decide({ request: inbox.request, focus, decision: "accept", remember: true })).toBe("not_sent");
  expect(signed).toBe(0);
  commitOther.resolve();
  await until(() => wire.includes("rec:1/5"), "received cancellation held before projection commit");
  expect(committedParent?.data.state).toBe("pending_policy");
  expect(connection.threadLive(thread)).toBe(false);
  expect(await adapter.decide({ request: inbox.request, focus, decision: "accept", remember: true })).toBe("not_sent");
  expect(signed).toBe(0);
  commitCancellation.resolve();
  await until(() => committedParent?.data.state === "cancelling" && connection.threadLive(thread), "committed cancellation");
  expect(adapter.focusReady(focus)).toBe(false);

  const peerEntry = addEntry(list, deviceSigner(reader), joinRequest(createDevice("machine"), keys.account), 3);
  await sendReader(peerEntry, "dev_appended");
  await until(() => identity.checkpoint()?.seq === 3, "live device list entry");
  expect(identity.status).toBe("ready");
  connection.stop();
  expect(identity.status).toBe("list_behind");
});

function idleIdentity(account: string): RelayIdentity {
  return {
    account,
    deviceId: "dev_test",
    signRelayChallenge: () => { throw new Error("unexpected challenge on a dev connection"); },
    checkpoint: () => null,
    pause() {},
    async syncDeviceList(fetch) { await fetch(account, 0); },
    async applyDeviceEntry() { throw new Error("No entries in fixture"); },
  };
}

const idleProjection: RelayProjection = {
  cursor: () => { throw new Error("No threads in fixture"); },
  verifyRecord: () => { throw new Error("No records in fixture"); },
  applyRecord: () => { throw new Error("No records in fixture"); },
  applyFrame: () => { throw new Error("No frames in fixture"); },
  clearFrames() {},
  async threads() { return []; },
  async thread() { throw new Error("Unused by fixture"); },
  subscribe() { return () => {}; },
};

test("real relay rejects bad auth before invoking identity or projection", async () => {
  const relay = startRelay({ devToken: token, dbPath: ":memory:" });
  cleanup.push(relay.stop);
  const { keys } = createAccount();
  const issues: string[] = [];
  const connection = new RelayConnection({
    url: `ws://127.0.0.1:${relay.port}`,
    token: "incorrect",
    allowInsecureLoopback: true,
    identity: {
      ...idleIdentity(keys.account),
      async syncDeviceList() { throw new Error("identity called before auth"); },
    },
    projection: idleProjection,
    onIssue: ({ code }) => issues.push(code),
  });
  cleanup.push(() => connection.stop());
  connection.start();
  await until(() => connection.connection() === "reconnecting", "auth retry");
  expect(issues).toEqual(["unauthorized"]);
});

test("backs off for a server 1013 and accepts work on the next authenticated socket", async () => {
  let sockets = 0;
  let pressure = 0;
  const issues: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request, server) {
      return server.upgrade(request, { data: ++sockets }) ? undefined : new Response(null, { status: 400 });
    },
    websocket: {
      data: 0 as number,
      message(socket, raw) {
        const message = JSON.parse(String(raw));
        if (message.t === "hello") {
          socket.send(JSON.stringify({ v: 0, t: "welcome", device: message.device, online: [] }));
        } else if (message.t === "devs" && socket.data === 1) {
          socket.close(1013, "backpressure");
        } else if (message.t === "devs") {
          socket.send(JSON.stringify({
            v: 0, t: "devs_end", account: message.account, count: 0, next: 0, after: 0, head: null, more: false,
          }));
        }
      },
    },
  });
  cleanup.push(() => { server.stop(true); });
  const { keys } = createAccount();
  const connection = new RelayConnection({
    url: `ws://127.0.0.1:${server.port}/ws`,
    token,
    allowInsecureLoopback: true,
    identity: idleIdentity(keys.account),
    projection: idleProjection,
    openSocket(url) {
      const socket = new WebSocket(url);
      Object.defineProperty(socket, "bufferedAmount", { get: () => pressure });
      return socket;
    },
    minRetryMs: 50,
    onIssue: issue => issues.push(issue),
  });
  cleanup.push(() => connection.stop());
  connection.start();
  await until(() => connection.connection() === "reconnecting", "1013 retry");
  expect(sockets).toBe(1);
  expect(connection.send({ v: 0, t: "ack", id: "cmd_test" })).toBe(false);
  expect(issues).toEqual([{ code: "backpressure", closeCode: 1013 }]);
  await until(() => connection.connection() === "connected", "second session identity sync");
  expect(sockets).toBe(2);
  pressure = 256 * 1024;
  expect(connection.send({ v: 0, t: "ack", id: "cmd_test" })).toBe(false);
  pressure = 0;
  expect(connection.send({ v: 0, t: "ack", id: "cmd_test" })).toBe(true);
});

test("a persistent chain break requires recovery after one retry", async () => {
  const relay = startRelay({ devToken: token, dbPath: ":memory:" });
  cleanup.push(relay.stop);
  const { keys } = createAccount();
  const issues: string[] = [];
  const states: string[] = [];
  let sockets = 0;
  let saved = { epoch: 0, seq: 1, headHash: b64u(new Uint8Array(32).fill(42)) };
  const connection = new RelayConnection({
    url: `ws://127.0.0.1:${relay.port}`,
    token,
    allowInsecureLoopback: true,
    identity: idleIdentity(keys.account),
    projection: { ...idleProjection, cursor: () => saved },
    openSocket(url) { sockets++; return new WebSocket(url); },
    onIssue: ({ code }) => issues.push(code),
    minRetryMs: 10,
    maxRetryMs: 20,
  });
  cleanup.push(() => connection.stop());
  connection.subscribe(event => { if (event.type === "connection") states.push(event.state); });
  connection.follow(thread);
  connection.start();
  await until(() => connection.connection() === "needs_recovery", "bounded recovery state");
  expect(issues).toEqual(["chain_break", "chain_break"]);
  expect(states.at(-1)).toBe("needs_recovery");
  await Bun.sleep(50);
  expect(sockets).toBe(2);
  expect(saved.seq).toBe(1);
  saved = { epoch: 0, seq: 0, headHash: b64u(new Uint8Array(32)) };
  connection.start();
  await until(() => connection.connection() === "connected", "manual restart after recovery");
});

test("a successful catch-up resets the chain-break retry budget", async () => {
  const relay = startRelay({ devToken: token, dbPath: ":memory:" });
  cleanup.push(relay.stop);
  const { keys } = createAccount();
  const sockets: WebSocket[] = [];
  const issues: string[] = [];
  const emptyCursor = { epoch: 0, seq: 0, headHash: b64u(new Uint8Array(32)) };
  const staleCursor = { epoch: 0, seq: 1, headHash: b64u(new Uint8Array(32).fill(42)) };
  let saved = staleCursor;
  let caughtUp = 0;
  const connection = new RelayConnection({
    url: `ws://127.0.0.1:${relay.port}`,
    token,
    allowInsecureLoopback: true,
    identity: idleIdentity(keys.account),
    projection: { ...idleProjection, cursor: () => saved },
    openSocket(url) {
      const socket = new WebSocket(url);
      sockets.push(socket);
      socket.addEventListener("message", ({ data }) => {
        const message = JSON.parse(String(data));
        if (message.t === "page_end" && message.after === 0 && message.more === false) caughtUp++;
      });
      return socket;
    },
    onIssue({ code }) {
      issues.push(code);
      saved = emptyCursor;
    },
    minRetryMs: 10,
    maxRetryMs: 20,
  });
  cleanup.push(() => connection.stop());
  connection.follow(thread);
  connection.start();
  await until(() => caughtUp === 1, "first successful catch-up");
  expect(issues).toEqual(["chain_break"]);

  // A later session encounters a new break after the preceding session caught up.
  saved = staleCursor;
  sockets.at(-1)?.close(4001);
  await until(() => caughtUp === 2, "catch-up after the later chain break");
  expect(issues).toEqual(["chain_break", "chain_break"]);
  expect(sockets).toHaveLength(4);
  expect(connection.connection()).toBe("connected");
});

test("requires TLS except for explicitly enabled loopback relays", () => {
  const options = { token, identity: idleIdentity("acc_fixture"), projection: idleProjection };
  expect(() => new RelayConnection({ ...options, url: "ws://127.0.0.1" })).toThrow();
  expect(() => new RelayConnection({ ...options, url: "ws://relay.example.com", allowInsecureLoopback: true })).toThrow();
  expect(() => new RelayConnection({ ...options, url: "ws://localhost.evil.example", allowInsecureLoopback: true })).toThrow();
  expect(() => new RelayConnection({ ...options, url: "ws://127.evil.example", allowInsecureLoopback: true })).toThrow();
  expect(new RelayConnection({ ...options, url: "ws://[::1]", allowInsecureLoopback: true }).connection()).toBe("offline");
  expect(new RelayConnection({ ...options, url: "wss://relay.example.com" }).connection()).toBe("offline");
});

test.each(["missing", "slow"] as const)("snapshot catch-up falls back for a %s part", async failure => {
  const { keys } = createAccount();
  const machine = createDevice("machine");
  const writer = { deviceId: machine.device, signingSeed: machine.sign.seed };
  const threadKey = { id: "k1", key: new Uint8Array(32).fill(2) };
  const base: RecordBody = { kind: "assistant_message", item: "base", status: "completed", ts: 1, data: { text: "earlier" } };
  const tail: RecordBody = { ...base, item: "tail", data: { text: "latest" } };
  let prev = genesisHash();
  const make = (epoch: number, seq: number, body: RecordBody) => {
    const built = buildRecord({ thread, writer, threadKey, epoch, seq, prev, body });
    prev = built.hash;
    return built.envelope;
  };
  const snapshot = (epoch: number, upToSeq: number, items: number, state: unknown, meta: unknown) =>
    make(epoch, 1, { kind: "snapshot", item: `snapshot:${epoch}`, status: "completed", ts: 1, data: {
      fromEpoch: epoch - 1, upToSeq, headHash: b64u(prev), items, state, meta,
    } });
  const expired = sealBlob(canonicalBytes([])).reference;
  const genesis = make(0, 1, base);
  const prior = snapshot(1, 1, 1, { inline: [base] }, { inline: [] });
  const opener = snapshot(2, 1, 1, { inline: [base] }, { parts: [expired] });
  const backlog = Array.from({ length: 24 }, (_, i) =>
    ({ ...base, item: `backlog_${i}`, data: { text: "synthetic".repeat(80) } }));
  const epochTwo = [opener, ...backlog.map((body, i) => make(2, i + 2, body))];
  const groups = [
    [genesis],
    [prior],
    epochTwo,
    [snapshot(3, epochTwo.length, 1 + backlog.length, { carry: true }, { inline: [] }), make(3, 2, tail)],
  ];
  const head = { epoch: 3, seq: 2, hash: b64u(prev) };
  const subscriptions: (number | undefined)[] = [];
  let deadlineAborted = false;
  const blobRequests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request, socket) {
      return socket.upgrade(request, { data: null }) ? undefined : new Response(null, { status: 400 });
    },
    websocket: {
      data: null as null,
      message(socket, raw) {
        const message = JSON.parse(String(raw));
        const send = (value: unknown) => socket.send(JSON.stringify(value));
        if (message.t === "hello") send({ v: 0, t: "welcome", device: message.device, online: [] });
        else if (message.t === "devs") {
          send({ v: 0, t: "devs_end", account: message.account, count: 0, next: 0, after: 0, head: null, more: false });
        } else if (message.t === "sub") {
          subscriptions.push(message.epoch);
          if (message.epoch === 2) {
            send(opener);
            return;
          }
          void (async () => {
            for (let epoch = message.epoch ?? 3; epoch <= 3; epoch++) {
              const records = groups[epoch]!;
              for (const rec of records) {
                await Bun.sleep(2);
                send(rec);
              }
              send({ v: 0, t: "page_end", thread, epoch, after: 0, count: records.length, more: epoch !== 3, head });
            }
          })();
        } else if (message.t === "blob_get") {
          blobRequests.push(message.blob);
          if (failure === "missing") {
            send({ v: 0, t: "rejected", id: message.id, code: "not_found" });
            return;
          }
          send({ v: 0, t: "blob_get_url", id: message.id, blob: message.blob,
            url: "https://relay.test/synthetic", expiresAt: Date.now() + 10_000 });
          // The signed tail fills the deliberately small queue before the part's deadline.
          for (const rec of epochTwo.slice(1)) send(rec);
          send({ v: 0, t: "page_end", thread, epoch: 2, after: 0, count: epochTwo.length, more: true, head });
        }
      },
    },
  });
  cleanup.push(() => { server.stop(true); });
  const url = `ws://127.0.0.1:${server.port}`;
  const projection = new SnapshotProjection(thread);
  const openContext = { thread, writer: { deviceId: machine.device, publicKey: machine.sign.publicKey }, threadKeys: () => threadKey.key };
  const blobs: BlobTransfer = new BlobTransfer(url, message => connection.send(message), mock(async (_url: RequestInfo | URL, options?: RequestInit) => {
    const signal = options?.signal;
    if (!signal) throw new Error("Expected the snapshot download deadline");
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        deadlineAborted = true;
        reject(signal.reason);
      }, { once: true });
    });
  }) as unknown as typeof fetch);
  const issues: string[] = [];
  const applied: string[] = [];
  const connection = new RelayConnection({
    url, token, allowInsecureLoopback: true, bootstrapSnapshots: true, maxPendingChars: 4_096,
    minRetryMs: 2, maxRetryMs: 5, identity: idleIdentity(keys.account),
    onTransferReply: message => blobs.receive(message),
    onIssue: issue => issues.push(issue.code),
    projection: {
      ...idleProjection,
      cursor: () => projection.position(),
      verifyRecord: record => { openRecord(record, openContext); },
      async applyRecord(record) {
        const deadline = AbortSignal.timeout(200);
        await projection.apply(openRecord(record, openContext), {
          upload: bytes => blobs.upload(bytes),
          download: reference => blobs.download(reference, deadline),
        }, { replay: projection.position().seq > 0 });
        applied.push(`${record.epoch}/${record.seq}`);
        return projection.position();
      },
    },
  });
  cleanup.push(() => { connection.stop(); blobs.disconnect(); });
  connection.follow(thread);
  connection.start();

  await until(() => projection.position().headHash === head.hash, "earlier snapshot and tail");
  expect(subscriptions).toEqual([undefined, 2, 1]);
  expect(blobRequests).toEqual([expired.blob]);
  expect(deadlineAborted).toBe(failure === "slow");
  expect(applied).toEqual(["1/1", ...epochTwo.map(rec => `2/${rec.seq}`), "3/1", "3/2"]);
  expect(projection.items()).toEqual([base, ...backlog, tail]);
  expect(issues).toEqual([]);
});
