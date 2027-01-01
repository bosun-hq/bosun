// One account with its devices, behind a relay in memory, for tests of `WebLiveSession`.
import { expect } from "bun:test";
import { issueRelayAccessToken, sealBlob, sha256 } from "@bosun/crypto";
import {
  accountKey,
  addEntry,
  buildCommand,
  buildDiscovery,
  buildGrant,
  commitThreadKey,
  createAccount,
  createDevice,
  DeviceList,
  deviceSigner,
  genesisEntry,
  joinRequest,
  keyActiveEntry,
  Keyring,
  newKey,
  newThread,
  openCommand,
  openThreadRecord,
  revokeEntry,
  signThreadDeleted,
  type DeviceIdentity,
} from "@bosun/identity";
import {
  b64u,
  fromB64u,
  buildFrame,
  buildMeta,
  resultCommandId,
  buildRecord,
  genesisHash,
  SnapshotProjection,
  type FrameBody,
  type MetaEnvelope,
  type MetaUpdate,
  type OpenedRecord,
  type RecordBody,
} from "@bosun/protocol";
import { resultFrameId, type FileOperation } from "./file-results.ts";
import { MemoryDeviceKeyStore, MemoryLocalStore, saveDeviceKeys, WebLiveSession } from "./index.ts";

export type Wire = Record<string, unknown>;

const sessions: WebLiveSession[] = [];
export const closeSessions = () => {
  for (const session of sessions.splice(0)) session.close();
};

/** One account with two clients and a writer machine, behind a relay that stores and pages like `apps/api`. */
export async function createAccountHarness() {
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
  /** The latest `acct` row per slot and author. */
  const settings = new Map<string, Wire>();
  /** Grants of the account's own keys, which its clients made. */
  const accountGrants: Wire[] = [];
  const blobs = new Map<string, Uint8Array>();
  /** What the relay sent of the thread's log. */
  const delivered: { epoch: number; seq: number }[] = [];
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
          this.push({
            v: 0, t: "welcome", device: this.device.device, online: [this.device.device, machine.device], threadDelete: true,
            ...(h.liveRelay && { relayTransport: true, relayOrigin: h.liveRelay, minRelayTransportVersion: 1 }),
          });
          for (const envelope of mailbox.values()) if (envelope.to === this.device.device) this.push(envelope);
          return this.push({ v: 0, t: "mailbox_end", count: 0 });
        case "relay_token_request": {
          const at = Math.floor(Date.now() / 1000);
          return this.push({ v: 0, t: "relay_token", token: issueRelayAccessToken({
            iss: "http://127.0.0.1:49997", aud: h.liveRelay!, account: keys.account, device: this.device.device, role: this.device.role,
            pub: b64u(this.device.sign.publicKey), iat: at, exp: at + 120,
          }, "test", new Uint8Array(32).fill(1)) });
        }
        case "device_direct":
          return h.onDirect?.(msg, this);
        case "ack":
          mailbox.delete(String(msg.id));
          return;
        case "devs":
          for (const entry of list.entries) this.push(entry as unknown as Wire);
          return this.push({ v: 0, t: "devs_end", account: keys.account, head: list.checkpoint(), more: false });
        case "grants": {
          const after = msg.after as number;
          for (const material of grantedKeys.slice(after)) this.push(grantFor(material, this.device));
          for (const grant of accountGrants) if (grant.to === this.device.device) this.push(grant);
          return this.push({ v: 0, t: "grants_end", to: this.device.device, next: grantedKeys.length, more: false });
        }
        case "dev": {
          if (h.refuseAppend) return this.push({ v: 0, t: "rejected", code: h.refuseAppend });
          list.appendFromRelay(msg);
          this.push({ v: 0, t: "dev_appended", account: keys.account, seq: msg.seq });
          return broadcast(msg);
        }
        case "grant":
          accountGrants.push(msg);
          this.push({ v: 0, t: "granted", scope: msg.scope, key: msg.key, to: msg.to });
          return broadcast(msg);
        case "thread_deletions": {
          const after = msg.after as number;
          const entries = deletions.slice(after);
          return this.push({ v: 0, t: "thread_deletions_page", id: msg.id, after, next: after + entries.length, head: deletions.length, entries });
        }
        case "discs":
          return this.push({ v: 0, t: "discs_end", more: false });
        case "accts":
          for (const row of settings.values()) this.push(row);
          return this.push({ v: 0, t: "accts_end", account: keys.account, count: settings.size, next: "AAAAAAAAAAE", more: false });
        case "acct": {
          const id = `${msg.slot}/${msg.author}`;
          if (Number(settings.get(id)?.rev ?? 0) >= Number(msg.rev)) return this.push({ v: 0, t: "rejected", code: "stale" });
          settings.set(id, msg);
          for (const socket of sockets) if (socket !== this) socket.push(msg);
          return;
        }
        case "sub": {
          if (msg.epoch === undefined && h.needsEpoch) return this.push({ v: 0, t: "error", code: "invalid", thread: thr.thread });
          const from = { epoch: (msg.epoch as number) ?? epoch, seq: (msg.after as number) ?? 0 };
          const page = records.filter(r => r.epoch > from.epoch || (r.epoch === from.epoch && r.seq > from.seq));
          for (const record of page) {
            delivered.push({ epoch: record.epoch, seq: record.seq });
            this.push(record.raw);
          }
          this.push({ v: 0, t: "page_end", thread: thr.thread, more: false });
          for (const meta of metas) this.push(meta);
          return;
        }
        case "blob_get": {
          const { id, blob } = msg;
          return this.push(blobs.has(String(blob))
            ? { v: 0, t: "blob_get_url", id, blob, url: `http://127.0.0.1:49997/${blob}`, expiresAt: Date.now() + 60_000 }
            : { v: 0, t: "rejected", id, code: "not_found" });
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

  /** The separate relay for live messages. */
  class LiveRelaySocket extends RelaySocket {
    constructor(device: DeviceIdentity) {
      super(device);
      sockets.delete(this);
    }

    override push(payload: Wire) {
      queueMicrotask(() => super.push(payload));
    }

    override send(raw: string) {
      const msg = JSON.parse(raw) as Wire;
      received.push({ from: this.device.device, msg });
      if (msg.t === "hello") this.push({ v: 0, t: "challenge", nonce: b64u(new Uint8Array(32).fill(7)), relay: h.liveRelay, at: Date.now() });
      else if (msg.t === "auth") this.push({ v: 0, t: "welcome" });
      else if (msg.t === "direct_flow") this.push({ v: 0, t: "error", code: "unsupported_on_relay" });
      else if (msg.t === "device_direct") h.onDirect?.(msg, this);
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
    delivered,
    /** The account service names this separate relay for live messages. */
    liveRelay: undefined as string | undefined,
    /** Stands in for the storage when it must do more than answer with a blob. */
    fetchStorage: undefined as ((url: string, signal?: AbortSignal | null) => Promise<Response>) | undefined,
    onDirect: undefined as ((msg: Wire, socket: { push(payload: Wire): void }) => void) | undefined,
    blobs,
    /** A relay that wants an epoch in every subscription, so that a device reads the whole history. */
    needsEpoch: false,
    list,
    /** The relay turns down new entries of the device list, with this code. */
    refuseAppend: undefined as string | undefined,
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
    /** The writer opens the next epoch with the state of the thread so far. */
    async snapshot(options: { tamper?: (data: Record<string, unknown>) => void; maxEnvelopeBytes?: number } = {}) {
      const keyring = new Keyring(thr.thread);
      for (const material of grantedKeys) keyring.add(commitThreadKey(material, thr, machine));
      const projection = new SnapshotProjection(thr.thread);
      let opened: OpenedRecord | undefined;
      const open = (raw: Wire) => (opened = openThreadRecord(raw, { list, keyring }));
      for (const record of records) await projection.apply(open(record.raw), undefined, { replay: true });
      const written = await projection.prepare({
        writer: { deviceId: machine.device, signingSeed: machine.sign.seed },
        threadKey: { id: key.key, key: key.secret },
        now: Date.now(),
        meta: metas as unknown as MetaEnvelope[],
        ...(options.maxEnvelopeBytes && { maxEnvelopeBytes: options.maxEnvelopeBytes }),
        blobs: {
          upload: async bytes => {
            const { reference, ciphertext } = sealBlob(bytes);
            blobs.set(reference.blob, ciphertext);
            return reference;
          },
          download: () => Promise.reject(new Error("unused")),
        },
      });
      const { body } = open(written.envelope as unknown as Wire) as Extract<OpenedRecord, { supported: true }>;
      options.tamper?.(body.data);
      epoch += 1;
      seq = 0;
      broadcast(h.append(body));
      return body.data;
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
    /** The machine says what it is and can do, to devices that are connected. */
    announce(inventory: Wire) {
      const account = accountKey({ list, author: phone, at: Date.now(), signer: deviceSigner(phone) });
      list.append(account.entry);
      broadcast(account.entry as unknown as Wire);
      for (const grant of account.grants) broadcast(grant as unknown as Wire);
      broadcast(buildDiscovery({
        account: keys.account, author: machine, seq: 1, accountKey: account.material,
        inventory: { at: Date.now(), name: "machine", runtimes: [], projects: [], ...inventory } as never,
      }) as unknown as Wire);
    },
    settings,
    /** Gives connected devices an active account key. */
    activateAccountKey() {
      const account = accountKey({ list, author: phone, at: Date.now(), signer: deviceSigner(phone) });
      list.append(account.entry);
      const active = keyActiveEntry(list, deviceSigner(phone), account.material.key, Date.now());
      list.append(active);
      for (const entry of [account.entry, active]) broadcast(entry as unknown as Wire);
      for (const grant of account.grants) broadcast(grant as unknown as Wire);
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
    /** The machine's key for another thread. */
    grantThread: (thread: string, nonce: string) => {
      const material = commitThreadKey(newKey(thread), { account: keys.account, writer: machine.device, nonce }, machine);
      broadcast(buildGrant(material, { id: phone.device, box: phone.box.publicKey }, machine, list) as unknown as Wire);
    },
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
    /** Answers a file read the way the machine does: the content in frames, then the result. */
    replyFile(envelope: Wire, format: "tree" | "utf8" | "blob", content: Uint8Array, digest = b64u(sha256(content))) {
      const request = this.openBody(envelope);
      const command = { from: String(envelope.from), to: String(envelope.to), id: String(envelope.id) };
      const send = (id: string, body: Wire) => {
        const reply = buildCommand({ list, from: machine, to: command.from, id, body: { replyTo: command.id, ...body } as never });
        for (const socket of sockets) if (socket.device.device === command.from) socket.push(reply as unknown as Wire);
      };
      const count = Math.ceil(content.length / 65_536);
      for (let seq = 0; seq < count; seq++) {
        send(resultFrameId(command, request.op as FileOperation, seq), {
          op: "result_frame", seq, data: b64u(content.subarray(seq * 65_536, (seq + 1) * 65_536)),
        });
      }
      send(resultCommandId(command), {
        op: "command_result", outcome: "accepted", disposition: "applied", thread: request.thread, at: Date.now(),
        blob: { format, count, bytes: content.length, sha256: digest }, file: { truncated: false },
      });
    },
    /** Refuses a file read the way the machine does. */
    refuseFile(envelope: Wire, reason: string) {
      const command = { from: String(envelope.from), to: String(envelope.to), id: String(envelope.id) };
      const reply = buildCommand({ list, from: machine, to: command.from, id: resultCommandId(command),
        body: { op: "command_result", replyTo: command.id, outcome: "rejected", reason, at: Date.now() } as never });
      for (const socket of sockets) if (socket.device.device === command.from) socket.push(reply as unknown as Wire);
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
        openSocket: url => new (h.liveRelay && url.startsWith(h.liveRelay) ? LiveRelaySocket : RelaySocket)(device) as unknown as WebSocket,
        fetchImpl: async (input, init) => {
          if (h.fetchStorage) return await h.fetchStorage(String(input), init?.signal);
          const ciphertext = blobs.get(new URL(String(input)).pathname.slice(1));
          return new Response(ciphertext ? new Uint8Array(ciphertext) : null, { status: ciphertext ? 200 : 404 });
        },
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

export async function until(predicate: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(5);
  expect(predicate()).toBe(true);
}

export const settle = () => Bun.sleep(40);
